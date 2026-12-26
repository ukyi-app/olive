// 오케스트레이터 도구 request_publication(작성 작업의 변경을 PR로 올려 달라고 현관에 부탁한다)을 받는 감독 쪽 처리기. 후보이고 조립에 이어져 있지 않다.
// 인자, 답, 거절의 표와 이을 때 지킬 것은 publication-tool.md에 있다.
//
// 모델이 보내는 인자는 작업의 참조 하나({ ref })다. 승인, 영수증, 지문, 저장소, 제목을 받지 않는다: 모두 장부와 보관소에서 다시 읽는다.
// 순서: 문맥(request_reply와 같은 admit) → 인자 → 열린 입력 → 그 입력의 작업 → 이미 낸 후보 → 판정(publication-judge.ts) → 송신기.
// 거절과 모름은 장부에 쓰지 않고 싣지 않는다.
// 함정: 이미 낸 후보를 찾은 때부터 송신기의 장부 쓰기까지 await를 두지 않는다. 그 사이에 같은 작업의 다른 호출이 끼면 후보가 둘이 된다.
import type { AuthorRequest } from "../../author/request.ts";
import { digestOf, type Result } from "../../contract/v1/index.ts";
import type { Ledger, Publication } from "../../ledger/index.ts";
import { artifactClaim } from "../../transport/artifact.ts";
import type { ArtifactStore } from "../scheduler/artifact-store.ts";
import { PATTERNS } from "../scheduler/tools.ts";
import { createFrontDoorOutputs, type OutputAttempt, type OutputDeps, type OutputLedger, type OutputOutcome } from "./outputs.ts";
import { type JudgeRefusal, judgePublication } from "./publication-judge.ts";
import { type AdmitPorts, type AdmitRefusal, admit, type Answer, ask, isPlainObject } from "./reply-tool.ts";

export const REQUEST_PUBLICATION = "request_publication";
const FRONT_DOOR = "front-door";

export const PUBLICATION_TOOL_REFUSALS = [
  "unknown_field",
  "malformed_argument",
  // 이 입력이 닫혔다(취소, 잊음, 만료).
  "input_closed",
  // 이 입력이 맡긴 작업이 아니다. 없는 작업과 다른 입력의 작업을 가르지 않는다.
  "not_found",
  "result_not_ready",
  // 현관이 올리지 않기로 확정했다. 같은 작업을 다시 불러도 같은 답이다.
  "front_door_refused",
  // 후보를 낸 뒤 정지나 재시작으로 세대가 바뀌었고 현관은 그 후보를 모른다. 옛 후보를 새 세대에서 다시 내지 않는다.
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

// 작업 하나를 게시할 근거. 잇는 쪽이 부를 때마다 장부와 결과 보관소에서 다시 읽는다. 두 결과는 비밀 검사를 지난 것이다.
export interface PublicationWork {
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

export interface PublicationToolPorts extends AdmitPorts {
  // 없는 작업이면 null이다.
  readonly work: (query: { readonly owner: string; readonly ref: string }) => Answer<PublicationWork | null>;
  readonly artifacts: Pick<ArtifactStore, "read">;
  // gate는 링크의 authority와 같은 조립의 접수 문이어야 한다(runtime/boot.md 정한 것 12).
  readonly outputs: OutputDeps & { readonly ledger: OutputLedger & Pick<Ledger, "frontDoorInputSource" | "publications" | "frontDoorSentOutput" | "frontDoorSentJob"> };
}

export interface PublicationTool {
  // 던지지 않는다. unknown이면 같은 ref로 다시 부른다: 낸 후보가 있으면 그것을 묻는다.
  call(handle: unknown, args: unknown): Promise<PublicationAnswer>;
}

type Refusal = Extract<PublicationAnswer, { outcome: "refused" | "unknown" }>;
type Finished = PublicationWork & { readonly runId: string; readonly author: Result };

const UNKNOWN = { outcome: "unknown", tool: REQUEST_PUBLICATION } as const;
const refuse = (reason: PublicationRefusal, { field = null, detail = null }: { field?: string | null; detail?: string | null } = {}): Refusal => ({ outcome: "refused", tool: REQUEST_PUBLICATION, reason, field, detail });
const isRefusal = (value: Finished | Refusal | string): value is Refusal => typeof value === "object" && "outcome" in value;

const fieldsOf = (runId: string, digest: string, owner: string) => ({ kind: "pull_request", candidate_digest: digest, run_id: runId, input_job_id: owner }) as const;

const settled = (jobId: string, outcome: unknown, prNumber: unknown): PublicationAnswer => {
  if (outcome === "not_posted") return refuse("front_door_refused");
  if (outcome !== "posted" || !Number.isSafeInteger(prNumber)) return UNKNOWN;
  return { outcome: "ok", tool: REQUEST_PUBLICATION, job_id: jobId, delivery: "posted", pr_number: prNumber as number };
};

function toAnswer(outcome: OutputOutcome): PublicationAnswer {
  if (outcome.kind !== "answered") return UNKNOWN;
  const { status, attempt, publication } = outcome;
  if (status.state === "pending") return { outcome: "ok", tool: REQUEST_PUBLICATION, job_id: attempt.job.job_id, delivery: "pending" };
  // 장부에 다른 결과가 먼저 확정돼 있다. 다음 호출이 장부의 결과를 답한다.
  if (status.state !== "confirmed" || publication?.kind === "already_confirmed") return UNKNOWN;
  const result = status.result as { readonly outcome?: unknown; readonly pr_number?: unknown };
  return settled(attempt.job.job_id, result.outcome, result.pr_number);
}

export function createPublicationTool(ports: PublicationToolPorts): PublicationTool {
  const { ledger, gate } = ports.outputs;
  const outputs = createFrontDoorOutputs(ports.outputs);

  function finishedWork(owner: string, ref: string): Finished | Refusal {
    const input = ask(() => ledger.frontDoorInputSource({ sender: FRONT_DOOR, inputJobId: owner }));
    if (input === undefined) return UNKNOWN;
    if (input.value === null) return refuse("input_closed");
    const found = ask(() => ports.work({ owner, ref }));
    if (found === undefined) return UNKNOWN;
    const work = found.value;
    if (work === null || work.owner !== owner || work.ref !== ref) return refuse("not_found");
    const { runId, author } = work;
    return runId === null || author === null ? refuse("result_not_ready") : { ...work, runId, author };
  }

  // 내도 되면 후보의 지문이다.
  function judged({ runId, request, author, review }: Finished): string | Refusal {
    const claim = artifactClaim(author.refs);
    const bundle = claim === null || claim === "invalid" ? ({ status: "missing" } as const) : ports.artifacts.read(runId, claim.digest);
    const judgement = judgePublication({ runId, request, author, bundle, review });
    if (judgement.verdict === "publish") return judgement.digest;
    return judgement.verdict === "unknown" ? UNKNOWN : refuse(judgement.reason, { detail: judgement.detail });
  }

  // 장부에 적힌 후보의 본문을 다시 짓는다. 적을 때의 지문과 다르면 같은 작업이 아니므로 null이다.
  function attemptOf({ frontJobId, candidateDigest }: Publication, runId: string, owner: string): OutputAttempt | null {
    const query = { recipient: FRONT_DOOR, jobId: frontJobId };
    const output = ask(() => ledger.frontDoorSentOutput(query))?.value;
    const job = ask(() => ledger.frontDoorSentJob(query))?.value;
    if (output == null || job == null) return null;
    const { stopGeneration, executionGeneration } = output;
    const body = { ...fieldsOf(runId, candidateDigest, owner), job_id: frontJobId, stop_generation: stopGeneration, execution_generation: executionGeneration };
    if (digestOf(body) !== job.requestDigest) return null;
    return { job: { job_id: frontJobId, action: "publication_candidate", request_digest: job.requestDigest }, body, stopGeneration, executionGeneration };
  }

  async function again(handle: unknown, found: Publication, runId: string, owner: string, ref: string): Promise<PublicationAnswer> {
    if (found.state === "confirmed") {
      const output = ask(() => ledger.frontDoorSentOutput({ recipient: FRONT_DOOR, jobId: found.frontJobId }));
      return settled(found.frontJobId, found.outcome, output?.value?.prNumber);
    }
    const attempt = attemptOf(found, runId, owner);
    if (attempt === null) return UNKNOWN;
    const asked = await outputs.lookup(attempt);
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
    return toAnswer(await outputs.resend(attempt));
  }

  async function publish(handle: unknown, owner: string, ref: string): Promise<PublicationAnswer> {
    const work = finishedWork(owner, ref);
    if (isRefusal(work)) return work;
    const listed = ask(() => ledger.publications());
    if (listed === undefined) return UNKNOWN;
    const [found, ...more] = listed.value.filter(({ runId }) => runId === work.runId);
    if (more.length > 0) return UNKNOWN;
    if (found !== undefined) return again(handle, found, work.runId, owner, ref);
    const digest = judged(work);
    if (typeof digest !== "string") return digest;
    return toAnswer(await outputs.issue({ action: "publication_candidate", fields: fieldsOf(work.runId, digest, owner) }));
  }

  return {
    async call(handle, args) {
      const admitted = admit(ports, handle);
      if ("refused" in admitted) return admissionRefusal(admitted.refused);
      if (!isPlainObject(args)) return refuse("malformed_argument");
      const extra = Object.keys(args).find((key) => key !== "ref");
      if (extra !== undefined) return refuse("unknown_field", { field: extra });
      const { ref } = args;
      if (typeof ref !== "string" || !PATTERNS.uuid.test(ref)) return refuse("malformed_argument", { field: "ref" });
      try {
        return await publish(handle, admitted.ctx.inputJobId, ref);
      } catch {
        return UNKNOWN;
      }
    },
  };
}

const admissionRefusal = (refused: Extract<ReturnType<typeof admit>, { refused: unknown }>["refused"]): Refusal => (refused.outcome === "refused" ? refuse(refused.reason) : UNKNOWN);
