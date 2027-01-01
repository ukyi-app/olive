// 오케스트레이터 도구 request_publication(작성 작업의 변경을 PR로 올리거나, 끝난 공개 PR 리뷰를 그 PR에 달아 달라고 현관에 부탁한다)을 받는 감독 쪽 처리기. 잇는 곳은 runtime/publication-tool-wiring.ts다.
// 인자, 답, 거절의 표와 켜는 차례는 publication-tool.md에 있다.
//
// 모델이 보내는 인자는 작업의 참조 하나({ ref })다. 승인, 영수증, 지문, 저장소, 제목, PR의 번호, 리뷰의 글을 받지 않는다: 모두 장부와 보관소에서 다시 읽는다.
// 순서: 문맥(request_reply와 같은 admit) → 인자 → 열린 입력 → 그 입력의 작업 → 이미 낸 후보 → 판정(변경은 publication-judge.ts, 리뷰는 pull-review-content.ts) → 다시 본 입력
// → 새 변경이면 관리자의 말(asked-publication.ts)을 읽고 문맥부터 판정까지 다시 → 송신기.
// 송신기를 부르기 전의 거절과 모름은 장부에 쓰지 않고 싣지 않는다. 송신기를 부른 뒤의 거절과 모름은 후보가 이미 적혔거나 나갔을 수 있다.
// 함정: 이미 낸 후보를 찾은 때부터 송신기의 장부 쓰기까지 await를 두지 않는다. 그 사이에 같은 작업의 다른 호출이 끼면 후보가 둘이 된다.
// 함정: 현관의 답을 기다린 뒤에는 게시 줄을 다시 읽는다. 기다리는 동안 게시 알림이나 다른 호출이 그 줄을 확정했을 수 있고, 확정은 늦게 온 답보다 앞선다.
import type { AuthorRequest } from "../../author/request.ts";
import type { Result } from "../../contract/v1/index.ts";
import type { Ledger, Publication } from "../../ledger/index.ts";
import { artifactClaim } from "../../transport/artifact.ts";
import type { ArtifactStore } from "../scheduler/artifact-store.ts";
import { PATTERNS } from "../scheduler/tools.ts";
import type { PublicationAsk } from "./asked-publication.ts";
import { createFrontDoorOutputs, type DeliverOptions, type OutputDeps, type OutputLedger, type OutputOutcome, type SelfOpen } from "./outputs.ts";
import { type JudgeRefusal, judgePublication } from "./publication-judge.ts";
import { issuedPublication, type PublicationKind, publicationFields } from "./publication-output.ts";
import type { PullReviewContent } from "./pull-review-content.ts";
import { type AdmitPorts, type AdmitRefusal, admit, type Answer, ask, isPlainObject } from "./reply-tool.ts";

export const REQUEST_PUBLICATION = "request_publication";
const FRONT_DOOR = "front-door";
// 호출 하나가 현관의 답을 기다리는 데 쓰는 시간의 상한. 세션 실행기가 도구의 답을 기다리는 시간(src/session/tools.ts의 TOOL_WAIT_MS)보다 짧고, 영수증을
// 가장 오래 기다린 호출(dispatch/tool-calls.ts의 RECEIPT_WAIT_MS)도 현관의 답을 한 번은 기다릴 수 있는 값이다. 시험이 두 관계를 본다.
export const PUBLICATION_HOLD_MS = 56_000;

export const PUBLICATION_TOOL_REFUSALS = [
  "unknown_field",
  "malformed_argument",
  // 이 입력이 닫혔다(취소, 잊음, 만료, 같은 세션의 다른 입력의 잊음).
  "input_closed",
  // 이 입력이 맡긴 작업이 아니다. 없는 작업과 다른 입력의 작업을 가르지 않는다.
  "not_found",
  "result_not_ready",
  // 판정이 나온 공개 PR 리뷰가 아니다.
  "not_reviewed",
  // 관리자의 지금 말에 PR로 올려 달라는 부탁이 없다. 그 변경의 후보를 낸 적이 없을 때만 나오므로 올라가지 않았다는 확정이다.
  "pr_not_asked",
  // 현관이 올리지 않기로 확정했다. 같은 작업을 다시 불러도 같은 답이다.
  "front_door_refused",
  // 후보를 낸 뒤 정지하거나 정지를 풀어 세대가 바뀌었고 현관은 그 후보를 모른다. 옛 후보를 새 세대에서 다시 내지 않는다.
  "generation_changed",
] as const;
export type PublicationRefusal = (typeof PUBLICATION_TOOL_REFUSALS)[number] | AdmitRefusal | JudgeRefusal;

export type PublicationAnswer =
  // posted는 현관이 PR을 올렸다는 확정이고 pending은 받았고 아직 올리지 않았다는 답이다.
  | { readonly outcome: "ok"; readonly tool: typeof REQUEST_PUBLICATION; readonly job_id: string; readonly delivery: "posted"; readonly pr_number: number }
  | { readonly outcome: "ok"; readonly tool: typeof REQUEST_PUBLICATION; readonly job_id: string; readonly delivery: "pending" }
  // field는 모델이 보낸 칸의 이름, detail은 판정이 덧붙인 닫힌 이름이다.
  | { readonly outcome: "refused"; readonly tool: typeof REQUEST_PUBLICATION; readonly reason: PublicationRefusal; readonly field: string | null; readonly detail: string | null }
  | { readonly outcome: "unknown"; readonly tool: typeof REQUEST_PUBLICATION };

// 작업 하나를 게시할 근거. 잇는 쪽이 부를 때마다 장부와 결과 보관소에서 다시 읽는다. 결과는 모두 비밀 검사를 지난 것이다.
export type PublicationWork = ChangeWork | PullReviewWork;
export interface ChangeWork {
  readonly ref: string;
  // 그 작업을 맡긴 입력의 job_id.
  readonly owner: string;
  // 아직 배정되지 않았으면 null이다.
  readonly runId: string | null;
  readonly request: AuthorRequest | null;
  // 확정과 정리를 마치지 않았으면 null이다.
  readonly author: Result | null;
  // 장부가 이 작성 실행에 묶은 리뷰 실행의 결과.
  readonly review: Result | null;
}
// 공개 PR 리뷰. 칸의 뜻은 위와 같다.
export interface PullReviewWork {
  readonly ref: string;
  readonly owner: string;
  readonly runId: string | null;
  // 결과가 확정되지 않았으면 null이다. 정리는 기다리지 않는다: 확정된 결과는 바뀌지 않고, 본체는 결과를 받자마자 이 도구를 부른다.
  readonly content: PullReviewContent | null;
}

export interface PublicationToolPorts extends AdmitPorts {
  // 없는 작업이면 null이다.
  readonly work: (query: { readonly owner: string; readonly ref: string }) => Answer<PublicationWork | null>;
  // 없으면 변경은 묶음을 잃은 것(bundle_lost)으로 거절한다.
  readonly artifacts?: Pick<ArtifactStore, "read">;
  // 그 입력의 관리자가 PR을 부탁했는가. 원문을 읽지 못하면 unknown이다. waitMs를 넘겨 기다리지 않아야 한다. 새 변경 후보를 낼 때만 부른다:
  // 공개 PR 리뷰는 접수(pull-request.ts)가 이미 관리자의 말과 견줬다.
  readonly asked: (inputJobId: string, waitMs: number) => Promise<PublicationAsk>;
  // publication-judge.ts의 cardPaths.
  readonly cardPaths?: boolean;
  // gate는 링크의 authority와 같은 조립의 접수 문이어야 한다(runtime/boot.md 정한 것 12).
  readonly outputs: OutputDeps & { readonly ledger: OutputLedger & Pick<Ledger, "frontDoorInputSource" | "peekForgottenBesideStrict" | "publications" | "frontDoorSentOutput" | "frontDoorSentJob"> };
  // 링크가 물음 하나의 답을 기다리는 시간. 링크에 준 값과 같아야 한다: 짧게 주면 호출이 PUBLICATION_HOLD_MS를 넘긴다.
  readonly replyWaitMs: number;
  // 단조 시계(밀리초).
  readonly monoNow: () => number;
}

export interface PublicationTool {
  // 던지지 않는다. unknown이면 같은 ref로 다시 부른다: 낸 후보가 있으면 그것을 묻는다. waitedMs와 connected의 뜻은 dispatch/tool-calls.ts의 ToolHandler에 있다.
  call(handle: unknown, args: unknown, waitedMs?: number, connected?: () => boolean): Promise<PublicationAnswer>;
}

type Refusal = Extract<PublicationAnswer, { outcome: "refused" | "unknown" }>;
type Finished = (ChangeWork & { readonly runId: string; readonly author: Result }) | (PullReviewWork & { readonly runId: string; readonly content: PullReviewContent });
const kindOf = (work: Finished): PublicationKind => ("content" in work ? "pull_request_review" : "pull_request");

const UNKNOWN = { outcome: "unknown", tool: REQUEST_PUBLICATION } as const;
const refuse = (reason: PublicationRefusal, { field = null, detail = null }: { field?: string | null; detail?: string | null } = {}): Refusal => ({ outcome: "refused", tool: REQUEST_PUBLICATION, reason, field, detail });
// 지금 낼 것. found는 이미 낸 후보의 줄이고, 없으면 digest가 새로 낼 후보의 지문이다.
type Plan = { readonly work: Finished; readonly kind: PublicationKind } & ({ readonly found: Publication } | { readonly found: null; readonly digest: string });
const isRefusal = (value: Finished | Plan | Refusal): value is Refusal => "outcome" in value;

const settled = (jobId: string, outcome: unknown, prNumber: unknown): PublicationAnswer => {
  if (outcome === "not_posted") return refuse("front_door_refused");
  if (outcome !== "posted" || !Number.isSafeInteger(prNumber)) return UNKNOWN;
  return { outcome: "ok", tool: REQUEST_PUBLICATION, job_id: jobId, delivery: "posted", pr_number: prNumber as number };
};

function toAnswer(outcome: OutputOutcome): PublicationAnswer {
  if (outcome.kind === "not_sent" && outcome.reason === "input_closed") return refuse("input_closed");
  if (outcome.kind !== "answered") return UNKNOWN;
  const { status, attempt, publication } = outcome;
  if (status.state === "pending") return { outcome: "ok", tool: REQUEST_PUBLICATION, job_id: attempt.job.job_id, delivery: "pending" };
  // 장부에 다른 결과가 먼저 확정돼 있다. 다음 호출이 장부의 결과를 답한다.
  if (status.state !== "confirmed" || publication?.kind === "already_confirmed") return UNKNOWN;
  const result = status.result as { readonly outcome?: unknown; readonly pr_number?: unknown };
  return settled(attempt.job.job_id, result.outcome, result.pr_number);
}

type InputLedger = Pick<Ledger, "frontDoorInputSource" | "peekForgottenBesideStrict">;

// 현관에 부탁을 낼 수 있는 입력인가. 열려 있으면 원문의 만료가 닫히는 시각이다.
function inputOpen(ledger: InputLedger, owner: string): SelfOpen {
  const input = ask(() => ledger.frontDoorInputSource({ sender: FRONT_DOOR, inputJobId: owner }));
  if (input === undefined) return { state: "unknown" };
  if (input.value === null) return { state: "closed" };
  // 후보에는 같은 세션의 다른 말이 옮겨져 있을 수 있다. 읽지 못한 것을 잊은 말이 없는 것으로 보지 않는다.
  const beside = ask(() => ledger.peekForgottenBesideStrict({ requestId: owner, countPassedOver: true }));
  if (beside === undefined) return { state: "unknown" };
  return beside.value ? { state: "closed" } : { state: "open", closesAt: input.value.expiresAt };
}

// 지우기 확인을 부탁하는 도구(erase-tool.ts)도 쓴다. open은 송신기가 장부에 적은 뒤 싣기 직전에 부른다. 적는 동안 답을 기다릴 시간이 모자라졌으면 싣지 않는다: 게시 도구는 다음 호출이 적힌 줄을 이어 묻는다.
export const conditions = (ledger: InputLedger, owner: string, room: () => boolean) =>
  ({
    open: () => {
      const input = inputOpen(ledger, owner);
      return input.state === "open" && !room() ? { state: "unknown" } : input;
    },
    mayLookup: room,
  }) satisfies DeliverOptions;

export function createPublicationTool(ports: PublicationToolPorts): PublicationTool {
  const { ledger, gate } = ports.outputs;
  const outputs = createFrontDoorOutputs(ports.outputs);
  const elapsed = (): number => {
    try {
      return ports.monoNow();
    } catch {
      return Number.NaN;
    }
  };

  const inputRefusal = (owner: string): Refusal | null => {
    const { state } = inputOpen(ledger, owner);
    if (state === "open") return null;
    return state === "closed" ? refuse("input_closed") : UNKNOWN;
  };

  function finishedWork(owner: string, ref: string): Finished | Refusal {
    const closed = inputRefusal(owner);
    if (closed !== null) return closed;
    const found = ask(() => ports.work({ owner, ref }));
    if (found === undefined) return UNKNOWN;
    const work = found.value;
    if (work === null || work.owner !== owner || work.ref !== ref) return refuse("not_found");
    const { runId } = work;
    if ("content" in work) return runId === null || work.content === null ? refuse("result_not_ready") : { ...work, runId, content: work.content };
    return runId === null || work.author === null ? refuse("result_not_ready") : { ...work, runId, author: work.author };
  }

  // 지금 내도 되면 후보의 지문이다. 판정하는 사이 만료됐을 수 있어 입력을 마지막에 다시 본다.
  function judged(work: Finished): string | Refusal {
    const { runId, owner } = work;
    if ("content" in work) return work.content.ok ? (inputRefusal(owner) ?? work.content.digest) : refuse("not_reviewed", { detail: work.content.detail });
    const { request, author, review } = work;
    const claim = artifactClaim(author.refs);
    const bundle = claim === null || claim === "invalid" || ports.artifacts === undefined ? ({ status: "missing" } as const) : ports.artifacts.read(runId, claim.digest);
    const judgement = judgePublication({ runId, request, author, bundle, review, cardPaths: ports.cardPaths === true });
    if (judgement.verdict === "publish") return inputRefusal(owner) ?? judgement.digest;
    return judgement.verdict === "unknown" ? UNKNOWN : refuse(judgement.reason, { detail: judgement.detail });
  }

  // 그 실행의 게시 줄. 없으면 null, 읽지 못했거나 둘 이상이면 undefined다.
  function rowOf(runId: string): Publication | null | undefined {
    const listed = ask(() => ledger.publications());
    if (listed === undefined) return undefined;
    const [found = null, ...more] = listed.value.filter((row) => row.runId === runId);
    return more.length > 0 ? undefined : found;
  }

  // 확정된 게시 줄의 답. 올렸다는 알림에는 PR 번호가 없어(src/contract/v2.md의 publication_changed) 번호를 아직 모르면 unknown이다.
  function confirmed({ frontJobId, outcome }: Publication): PublicationAnswer {
    const output = ask(() => ledger.frontDoorSentOutput({ recipient: FRONT_DOOR, jobId: frontJobId }));
    return settled(frontJobId, outcome, output?.value?.prNumber);
  }

  // 낸 뒤의 답. 기다리는 동안 확정된 것이 있으면 그것만이 답이다: 번호를 몰라 unknown이어도 늦게 온 pending으로 되돌리지 않는다.
  function sentAnswer(outcome: OutputOutcome, runId: string): PublicationAnswer {
    const row = rowOf(runId);
    return row?.state === "confirmed" ? confirmed(row) : toAnswer(outcome);
  }

  // 이미 낸 후보의 지금 상태. 관리자의 말은 다시 읽지 않는다: 줄을 적기 전에 이미 봤다.
  // 함정: 재시작만으로는 세대가 바뀌지 않는다. 재시작 앞의 후보를 앞 세션이 이어 부르지 못하는 것은 복원이 그 세션의 호출권을 거두기 때문이다(ledger.ts의 liveSession).
  async function again(handle: unknown, found: Publication, { runId, owner, ref, kind }: { readonly runId: string; readonly owner: string; readonly ref: string; readonly kind: PublicationKind }, room: () => boolean): Promise<PublicationAnswer> {
    if (found.state === "confirmed") {
      const known = confirmed(found);
      if (known.outcome !== "unknown") return known;
    }
    const attempt = issuedPublication(ledger, found, runId, owner, kind);
    if (attempt === null || attempt === "unknown" || !room()) return UNKNOWN;
    const asked = await outputs.lookup(attempt);
    const row = rowOf(runId);
    if (row === null || row === undefined) return UNKNOWN;
    if (row.state === "confirmed") return confirmed(row);
    if (asked.kind !== "answered" || asked.status.state !== "unknown") return toAnswer(asked);

    // 현관이 그 후보를 모른다. 묻는 사이 정지, 취소, 정리가 왔을 수 있어 처음부터 다시 보고 같은 본문을 다시 싣는다.
    const admitted = admit(ports, handle);
    if ("refused" in admitted) return admissionRefusal(admitted.refused);
    const work = finishedWork(owner, ref);
    if (isRefusal(work)) return work;
    const digest = judged(work);
    if (typeof digest !== "string") return digest;
    const stop = gate.stopGeneration();
    const epoch = ask(() => ledger.runEpoch());
    if (digest !== found.candidateDigest || stop === null || epoch === undefined) return UNKNOWN;
    if (stop !== attempt.stopGeneration || epoch.value !== attempt.executionGeneration) return refuse("generation_changed");
    if (!room()) return UNKNOWN;
    return sentAnswer(await outputs.resend(attempt, conditions(ledger, owner, room)), runId);
  }

  function planOf(owner: string, ref: string): Plan | Refusal {
    const work = finishedWork(owner, ref);
    if (isRefusal(work)) return work;
    const kind = kindOf(work);
    const found = rowOf(work.runId);
    if (found === undefined) return UNKNOWN;
    if (found !== null) return { work, kind, found };
    const digest = judged(work);
    return typeof digest === "string" ? { work, kind, found, digest } : digest;
  }

  // spare는 현관의 답 하나를 끝까지 기다릴 시간을 뺀 나머지(밀리초)다.
  async function publish(handle: unknown, owner: string, ref: string, spare: () => number, connected: () => boolean): Promise<PublicationAnswer> {
    // 시각을 읽지 못해 수가 아니면 거짓이다.
    const room = () => spare() >= 0;
    let plan = planOf(owner, ref);
    if (isRefusal(plan)) return plan;
    if (plan.found === null && plan.kind === "pull_request") {
      if (!room()) return UNKNOWN;
      const asked = await ports.asked(owner, spare());
      // 원문을 기다리는 동안 정지, 취소, 다른 호출의 후보가 왔을 수 있다. 처음부터 다시 보고, 이미 낸 후보가 있으면 관리자의 말과 상관없이 그것을 답한다.
      const admitted = admit(ports, handle);
      if ("refused" in admitted) return admissionRefusal(admitted.refused);
      if (!connected()) return UNKNOWN;
      plan = planOf(owner, ref);
      if (isRefusal(plan)) return plan;
      if (plan.found === null && asked !== "asked") return asked === "not_asked" ? refuse("pr_not_asked") : UNKNOWN;
    }
    const { work, kind } = plan;
    const { runId } = work;
    if (plan.found !== null) return again(handle, plan.found, { runId, owner, ref, kind }, room);
    if (!room()) return UNKNOWN;
    return sentAnswer(await outputs.issue({ action: "publication_candidate", fields: publicationFields(runId, plan.digest, owner, kind) }, conditions(ledger, owner, room)), runId);
  }

  return {
    async call(handle, args, waitedMs = 0, connected = () => true) {
      // 문맥을 읽는 시간도 상한에 든다.
      const from = elapsed();
      const admitted = admit(ports, handle);
      if ("refused" in admitted) return admissionRefusal(admitted.refused);
      if (!isPlainObject(args)) return refuse("malformed_argument");
      const extra = Object.keys(args).find((key) => key !== "ref");
      if (extra !== undefined) return refuse("unknown_field", { field: extra });
      const { ref } = args;
      if (typeof ref !== "string" || !PATTERNS.uuid.test(ref)) return refuse("malformed_argument", { field: "ref" });
      try {
        // 음수면 현관의 답 하나를 끝까지 기다릴 수 없다. 시작하지 않고 unknown으로 답해 다음 호출이 잇는다.
        const spare = () => PUBLICATION_HOLD_MS - waitedMs - (elapsed() - from) - ports.replyWaitMs;
        return await publish(handle, admitted.ctx.inputJobId, ref, spare, connected);
      } catch {
        return UNKNOWN;
      }
    },
  };
}

const admissionRefusal = (refused: Extract<ReturnType<typeof admit>, { refused: unknown }>["refused"]): Refusal => (refused.outcome === "refused" ? refuse(refused.reason) : UNKNOWN);
