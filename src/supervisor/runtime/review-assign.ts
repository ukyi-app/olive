// 자체 리뷰 배정: 설정, 접수의 판단, 배정 전 사실, 리뷰와 작성 실행의 관계 읽기. 파일·환경·시계·난수를 직접 읽지 않는다. 설명은 review-assign.md다.
import { readRequest, targetOf } from "../../author/request.ts";
import { assignedRequestRef, type Ledger, type Run } from "../../ledger/index.ts";
import { readReviewRequest } from "../../reviewer/request.ts";
import { artifactClaim } from "../../transport/artifact.ts";
import { type AccountRef, selectAccount } from "../accounts/fixed.ts";
import type { AssignLoopPolicy, FactSource } from "../dispatch/assign-loop.ts";
import type { ReadBundle } from "../dispatch/bundle-send.ts";
import type { PreAssignFacts, RunPlan } from "../dispatch/pick.ts";
import type { ChangeWork, PublicationToolPorts } from "../frontdoor/publication-tool.ts";
import type { ArtifactStore } from "../scheduler/artifact-store.ts";
import type { BriefReadAnswer, BriefReadInput } from "../scheduler/result-store.ts";
import { type Answer, AUTHOR_ROLE, REVIEW_ATTEMPTS_MAX, REVIEW_PURPOSE, REVIEW_ROLE, reviewedRunOf, reviewKeyOf, type ToolLedgerPort, type ToolReviewPort } from "../scheduler/tools.ts";
import { type AuthorSettings, originFor, pairFromEnv, slotBusy } from "./author-assign.ts";
import { type DiagnosisFactLedger, pinnedBrief, TOOLLESS_CLEAR } from "./diagnosis-assign.ts";
import { priorRunFacts } from "./prior-run.ts";

// 읽는 환경. 둘 다 있거나 둘 다 비어야 한다. 차례는 README의 환경 표와 같다.
export const REVIEW_ENV = ["OLIVE_REVIEW_ASSIGN_DEADLINE_MS", "OLIVE_REVIEW_RUN_TOKENS"] as const;
export type ReviewSettings = AuthorSettings;
// 묶음 1분, 원본 2분, 리뷰 15분과 시작 대기, 보고의 여유. 이보다 짧으면 끝까지 간 리뷰의 결과를 실행기가 버린다.
export const REVIEW_DEADLINE_MIN_MS = 20 * 60_000;
// 자체 리뷰와 공개 PR 리뷰가 함께 쓰는 예산의 하한. 역할은 이 예산을 받지 않고 제 상한(src/reviewer/claude.ts의 REVIEW_LIMITS)까지 쓴다. 그보다 작게
// 예약하면 장부의 합이 실제로 쓸 수 있는 양보다 적다. 수의 근거는 review-assign.md "예산"이다.
export const REVIEW_RUN_TOKENS_MIN = 100_000;

const deadlineFits = (ms: number): boolean => Number.isSafeInteger(ms) && ms > REVIEW_DEADLINE_MIN_MS;
export const reviewTokensFit = (tokens: number): boolean => Number.isSafeInteger(tokens) && tokens >= REVIEW_RUN_TOKENS_MIN;
// adminTokens는 리뷰를 더하기 전의 관리자 요청 한도다.
export const reviewSettingsFit = ({ assignDeadlineMs, runTokens }: ReviewSettings, adminTokens: number): boolean => deadlineFits(assignDeadlineMs) && reviewTokensFit(runTokens) && Number.isSafeInteger(adminTokens + runTokens);
export const reviewFromEnv = (env: Readonly<Record<string, string | undefined>>) => pairFromEnv(REVIEW_ENV, env, ({ assignDeadlineMs }) => deadlineFits(assignDeadlineMs), REVIEW_RUN_TOKENS_MIN);

// 작성까지 채운 정책에 리뷰의 실행 계획을 더한다. 한도에는 리뷰 하나만큼만 더한다: 다시 맡길 수 있는 리뷰(not_started)는 장부가 예산을 잡지 않는다. 실행 줄의 snapshot digest는 리뷰마다 다른 묶음의 지문이라 배정 전 사실이 낸다.
export function withReview(base: AssignLoopPolicy, { assignDeadlineMs, runTokens }: ReviewSettings): AssignLoopPolicy {
  const plan: RunPlan = Object.freeze({ role: REVIEW_ROLE, snapshotDigest: null, budgetLeft: runTokens, runDurationMs: assignDeadlineMs });
  const { admin, alert } = base.queue.requestBudget;
  return { ...base, plans: Object.freeze([...base.plans, plan]), queue: { ...base.queue, requestBudget: Object.freeze({ admin: admin + runTokens, alert }) } };
}

type ReadBrief = (query: BriefReadInput) => BriefReadAnswer;
type Artifacts = Pick<ArtifactStore, "read">;
const UNKNOWN = { known: false } as const;
const known = <T>(value: T) => ({ known: true, value }) as const;

// 그 입력의 그 부탁에 이은 실행. 아직 잇지 않았으면 null이다.
function runFor(ledger: Pick<Ledger, "listRuns">, owner: string, ref: string): Answer<Run | null> {
  const runs = ledger.listRuns();
  if (!runs.known) return UNKNOWN;
  return known(runs.value.find((run) => run.inputRequestId === owner && run.dedupeKey !== null && assignedRequestRef(run.dedupeKey) === ref) ?? null);
}

// 리뷰의 부탁이 가리키는 작성 실행의 ID. 리뷰의 부탁이 아니면 null이다.
function reviewedBy(ledger: Pick<Ledger, "readToolRequest">, owner: string, ref: string): Answer<string | null> {
  const row = ledger.readToolRequest({ owner, ref });
  if (!row.known) return UNKNOWN;
  return known(row.value === null ? null : reviewedRunOf({ owner: row.value.owner, retryKey: row.value.dedupeKey, role: row.value.role }));
}

export function reviewPort(ledger: Pick<Ledger, "listInputs" | "listRuns" | "slotHolds">, read: ReadBrief, policy: Pick<AssignLoopPolicy, "originOf" | "accounts" | "selectAccount">): ToolReviewPort {
  const accounts: readonly AccountRef[] = policy.accounts;
  return {
    admit(owner) {
      const origin = originFor(ledger, policy.originOf, owner);
      if (origin === undefined) return UNKNOWN;
      if (origin !== "admin") return known("origin_not_allowed");
      return known((policy.selectAccount ?? selectAccount)(REVIEW_ROLE, accounts).kind === "fixed" ? "allowed" : "account_not_allowed");
    },
    source({ owner, ref, content }, now) {
      const run = runFor(ledger, owner, ref);
      if (!run.known || run.value === null) return UNKNOWN;
      const brief = read({ ref: content.sourceRef, owner, digest: content.inputDigest, now });
      if (brief.status === "unknown") return UNKNOWN;
      if (brief.status === "expired") return known("expired");
      const request = brief.status === "ok" ? readRequest(brief.bytes) : null;
      return known(request === null ? null : { runId: run.value.runId, request });
    },
    busy: () => slotBusy(ledger),
  };
}

// 리뷰 부탁의 배정 전 사실과 볼 묶음의 지문. 저장한 부탁, 부탁의 키, 보관한 묶음이 서로 맞을 때만 앞 실행 밖의 칸을 채운다. 역할에 도구가 없어
// (src/claude/ask.md) 저장소를 고치거나 코드를 돌릴 길이 없다: 도구를 하나라도 주면 TOOLLESS_CLEAR를 쓰지 않는다.
export function reviewFactSource(ledger: DiagnosisFactLedger & Pick<Ledger, "listInputs">, read: ReadBrief, now: () => number, originOf: AssignLoopPolicy["originOf"], artifacts: Artifacts): FactSource {
  return {
    facts: (item): PreAssignFacts => {
      const prior = priorRunFacts(ledger);
      // 앞 실행을 기다리는 동안에는 박자마다 묶음을 읽지 않는다.
      if (prior.prior_run_end_unconfirmed !== false) return prior;
      const bytes = pinnedBrief({ role: REVIEW_ROLE, purpose: REVIEW_PURPOSE }, ledger, read, now, item);
      const request = bytes === null ? null : readReviewRequest(bytes);
      const author = reviewedBy(ledger, item.owner, item.ref);
      if (request?.ok !== true || targetOf(request.repository) === null || !author.known || author.value === null) return prior;
      if (artifacts.read(author.value, request.bundle_digest).status !== "ok") return prior;
      const origin = originFor(ledger, originOf, item.owner);
      return Object.freeze({ ...prior, ...TOOLLESS_CLEAR, self_fix_basis_closed: origin === undefined ? undefined : origin !== "admin", snapshotDigest: request.bundle_digest });
    },
  };
}

// 리뷰 실행이 볼 묶음. 보관소의 열쇠는 작성 실행의 ID와 지문이다.
export function reviewBundleReader(ledger: Pick<Ledger, "getRun" | "readToolRequest">, artifacts: Artifacts): ReadBundle {
  return ({ runId, digest }) => {
    const run = ledger.getRun(runId);
    if (!run.known) return { status: "unknown" };
    const { inputRequestId: owner = null, dedupeKey = null } = run.value ?? {};
    const ref = dedupeKey === null ? null : assignedRequestRef(dedupeKey);
    if (owner === null || ref === null) return { status: "missing" };
    const author = reviewedBy(ledger, owner, ref);
    if (!author.known) return { status: "unknown" };
    const stored = author.value === null ? null : artifacts.read(author.value, digest);
    if (stored?.status === "ok") return { status: "ok", bytes: stored.bytes };
    return { status: stored?.status === "unknown" ? "unknown" : "missing" };
  };
}

// 게시 도구의 work 포트. 작성 작업 하나와 그 작업의 리뷰를 짝지어 준다. 리뷰는 부탁의 키가 그 작성 실행을 가리키고, 정리까지 끝났고, 실행 줄의
// snapshot digest가 작성 결과의 묶음과 같을 때만 싣는다. readResult는 비밀 검사를 지난 결과만 내는 도구 어댑터의 것이다.
export function publicationWork(ledger: Pick<Ledger, "readToolRequest" | "findToolRequest" | "listRuns">, readResult: ToolLedgerPort["readResult"], read: ReadBrief, now: () => number): (query: Parameters<PublicationToolPorts["work"]>[0]) => Answer<ChangeWork | null> {
  // 정리까지 끝난 작업의 결과. 아직이거나 결과 없이 끝났으면 null이다.
  const resultOf = (owner: string, ref: string, phase: string) => {
    if (phase !== "finalized") return known(null);
    const view = readResult(ref, { owner, now: now() });
    if (!view.known) return UNKNOWN;
    return known(view.value.state === "settled" && view.value.valid && view.value.checksPassed && !view.value.cleanupPending ? view.value.result : null);
  };
  return ({ owner, ref }) => {
    try {
      const row = ledger.readToolRequest({ owner, ref });
      if (!row.known) return UNKNOWN;
      if (row.value === null || row.value.owner !== owner || row.value.role !== AUTHOR_ROLE) return known(null);
      const { sourceRef, inputDigest, phase } = row.value;
      const [run, brief] = [runFor(ledger, owner, ref), read({ ref: sourceRef, owner, digest: inputDigest, now: now() })];
      if (!run.known || brief.status === "unknown") return UNKNOWN;
      const author = resultOf(owner, ref, phase);
      if (!author.known) return UNKNOWN;
      const work = { ref, owner, runId: run.value?.runId ?? null, request: brief.status === "ok" ? readRequest(brief.bytes) : null, author: author.value };
      const claim = author.value === null ? null : artifactClaim(author.value.refs);
      if (work.runId === null || claim === null || claim === "invalid") return known({ ...work, review: null });
      for (let attempt = 1; attempt <= REVIEW_ATTEMPTS_MAX; attempt += 1) {
        const asked = ledger.findToolRequest({ owner, dedupeKey: reviewKeyOf(owner, work.runId, attempt) });
        if (!asked.known) return UNKNOWN;
        if (asked.value === null) break;
        if (asked.value.role !== REVIEW_ROLE) continue;
        const reviewed = runFor(ledger, owner, asked.value.ref);
        if (!reviewed.known) return UNKNOWN;
        if (reviewed.value?.role !== REVIEW_ROLE || reviewed.value.snapshotDigest !== claim.digest) continue;
        const review = resultOf(owner, asked.value.ref, asked.value.phase);
        if (!review.known) return UNKNOWN;
        if (review.value !== null) return known({ ...work, review: review.value });
      }
      return known({ ...work, review: null });
    } catch {
      return UNKNOWN;
    }
  };
}
