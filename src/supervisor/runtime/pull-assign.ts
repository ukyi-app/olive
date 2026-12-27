// 공개 PR 리뷰 배정: 설정, 접수의 판단, 배정 전 사실, 두 리뷰의 가름. 파일·환경·시계·난수를 직접 읽지 않는다. 설명은 pull-assign.md다.
import { assignedRequestRef, type Ledger, type Run } from "../../ledger/index.ts";
import { PULL_LIMITS } from "../../reviewer/pull-limits.ts";
import { changeDigest, readPullRequest } from "../../reviewer/pull-request.ts";
import { selectAccount } from "../accounts/fixed.ts";
import type { AssignLoopPolicy, FactSource } from "../dispatch/assign-loop.ts";
import type { PreAssignFacts, RunPlan } from "../dispatch/pick.ts";
import type { PublicationBytes } from "../frontdoor/candidates.ts";
import type { PublicationToolPorts } from "../frontdoor/publication-tool.ts";
import { pullReviewContent } from "../frontdoor/pull-review-content.ts";
import type { BriefReadAnswer, BriefReadInput } from "../scheduler/result-store.ts";
import { PULL_PURPOSE } from "../scheduler/pull-purpose.ts";
import { type Answer, REVIEW_ROLE, type ToolPullPort } from "../scheduler/tools.ts";
import { type AuthorSettings, originFor, pairFromEnv, slotBusy } from "./author-assign.ts";
import { type DiagnosisFactLedger, pinnedBrief, TOOLLESS_CLEAR } from "./diagnosis-assign.ts";
import { priorRunFacts, UNKNOWN_FACTS } from "./prior-run.ts";
import { REVIEW_RUN_TOKENS_MIN, reviewTokensFit } from "./review-assign.ts";
import type { PullReviewReader } from "./tools-adapter.ts";

// 읽는 환경. 둘 다 있거나 둘 다 비어야 한다. 차례는 README의 환경 표와 같다.
export const PULL_REVIEW_ENV = ["OLIVE_PULL_REVIEW_ASSIGN_DEADLINE_MS", "OLIVE_PULL_REVIEW_RUN_TOKENS"] as const;
export type PullReviewSettings = AuthorSettings;

const deadlineFits = (ms: number): boolean => Number.isSafeInteger(ms) && ms > PULL_LIMITS.totalMs;
// adminTokens는 PR 리뷰를 더하기 전의 관리자 요청 한도다.
export const pullReviewSettingsFit = ({ assignDeadlineMs, runTokens }: PullReviewSettings, adminTokens: number): boolean => deadlineFits(assignDeadlineMs) && reviewTokensFit(runTokens) && Number.isSafeInteger(adminTokens + runTokens);
export const pullReviewFromEnv = (env: Readonly<Record<string, string | undefined>>) => pairFromEnv(PULL_REVIEW_ENV, env, ({ assignDeadlineMs }) => deadlineFits(assignDeadlineMs), REVIEW_RUN_TOKENS_MIN);

// 채워 둔 정책에 PR 리뷰의 실행 계획을 더한다. 자체 리뷰와 역할이 같아 목적을 적는다. 경보의 한도는 그대로다: 경보에서는 리뷰를 맡기지 않는다.
export function withPullReview(base: AssignLoopPolicy, { assignDeadlineMs, runTokens }: PullReviewSettings): AssignLoopPolicy {
  const plan: RunPlan = Object.freeze({ role: REVIEW_ROLE, purpose: PULL_PURPOSE, snapshotDigest: null, budgetLeft: runTokens, runDurationMs: assignDeadlineMs });
  const { admin, alert } = base.queue.requestBudget;
  return { ...base, plans: Object.freeze([...base.plans, plan]), queue: { ...base.queue, requestBudget: Object.freeze({ admin: admin + runTokens, alert }) } };
}

type ReadBrief = (query: BriefReadInput) => BriefReadAnswer;
const UNKNOWN = { known: false } as const;
const known = <T>(value: T) => ({ known: true, value }) as const;

export function pullReviewPort(ledger: Pick<Ledger, "listInputs" | "listRuns" | "slotHolds">, read: ReadBrief, policy: Pick<AssignLoopPolicy, "originOf" | "accounts" | "selectAccount">): Omit<ToolPullPort, "pin"> {
  return {
    admit(owner) {
      const origin = originFor(ledger, policy.originOf, owner);
      if (origin === undefined) return UNKNOWN;
      if (origin !== "admin") return known("origin_not_allowed");
      return known((policy.selectAccount ?? selectAccount)(REVIEW_ROLE, policy.accounts).kind === "fixed" ? "allowed" : "account_not_allowed");
    },
    stored({ owner, content }, now) {
      const brief = read({ ref: content.sourceRef, owner, digest: content.inputDigest, now });
      if (brief.status === "unknown") return UNKNOWN;
      if (brief.status === "expired") return known("expired");
      const request = brief.status === "ok" && content.purpose === PULL_PURPOSE ? readPullRequest(brief.bytes) : null;
      return known(request?.ok === true ? request : null);
    },
    busy: () => slotBusy(ledger),
  };
}

// 실행이 맡은 부탁의 목적. 실행 줄에는 역할만 있어 부탁의 줄에서 읽는다. 부탁이 없는 실행이면 null이다.
export function runPurpose(ledger: Pick<Ledger, "readToolRequest">): (run: Pick<Run, "inputRequestId" | "dedupeKey">) => Answer<string | null> {
  return ({ inputRequestId: owner, dedupeKey }) => {
    const ref = dedupeKey === null ? null : assignedRequestRef(dedupeKey);
    if (owner === null || ref === null) return known(null);
    const row = ledger.readToolRequest({ owner, ref });
    return row.known ? known(row.value?.purpose ?? null) : UNKNOWN;
  };
}

// 실행 ID로 같은 것을 묻는다. 다시 보내기와 묶음 보내기가 쓴다. 읽지 못했으면 null이다. 던지지 않는다.
export function pullRunOf(ledger: Pick<Ledger, "getRun" | "readToolRequest">): (runId: string) => boolean | null {
  const purposeOf = runPurpose(ledger);
  return (runId) => {
    try {
      const run = ledger.getRun(runId);
      if (!run.known) return null;
      if (run.value === null) return false;
      const purpose = purposeOf(run.value);
      return purpose.known ? purpose.value === PULL_PURPOSE : null;
    } catch {
      return null;
    }
  };
}

// 게시 도구가 볼 근거. 공개 PR 리뷰가 아닌 작업은 other가 답한다.
export function pullPublicationWork(read: PullReviewReader, now: () => number, other: PublicationToolPorts["work"]): PublicationToolPorts["work"] {
  return ({ owner, ref }) => {
    const found = read({ owner, ref, now: now() });
    if (!found.known) return UNKNOWN;
    const review = found.value;
    if (review.state === "other") return other({ owner, ref });
    if (review.state === "no_result") return known({ ref, owner, runId: null, content: null });
    return known({ ref, owner, runId: review.runId, content: pullReviewContent(review.released, review.request) });
  };
}

// 낸 리뷰 후보의 바이트. 따로 보관하지 않고 낼 때와 같은 결과와 부탁에서 다시 짓는다. 지문이 다르면(그 사이 감독이 짓는 법이 바뀐 것) 내주지 않는다.
// 같은 바이트를 다시 지을 수 없으면 까닭을 가르지 않고 missing이다: 만료를 적은 머리까지 손상될 수 있어 손상과 만료를 가를 근거가 없고, 다시 물어도 같다.
// unknown은 읽기 자체가 실패한 것뿐이다.
export function pullReviewBytes(ledger: Pick<Ledger, "getRun">, read: PullReviewReader, now: () => number): PublicationBytes {
  return {
    read(runId, digest) {
      try {
        const run = ledger.getRun(runId);
        if (!run.known) return { status: "unknown" };
        const owner = run.value?.inputRequestId ?? null;
        const ref = assignedRequestRef(run.value?.dedupeKey ?? "");
        if (owner === null || ref === null) return { status: "missing" };
        const found = read({ owner, ref, now: now() });
        if (!found.known) return { status: "unknown" };
        if (found.value.state !== "finished" || found.value.runId !== runId) return { status: "missing" };
        const { released, request, expiresAt } = found.value;
        const content = pullReviewContent(released, request);
        return content.ok && content.digest === digest ? { status: "ok", bytes: content.bytes, expiresAt } : { status: "missing" };
      } catch {
        return { status: "unknown" };
      }
    },
  };
}

// PR 리뷰 부탁의 배정 전 사실. 저장한 부탁을 역할과 같은 함수로 다시 읽었을 때만 앞 실행 밖의 칸을 채운다. 역할의 모델에 도구가 없어 받은 코드를 돌리거나
// 저장소를 고칠 길이 없다: 도구를 하나라도 주면 TOOLLESS_CLEAR를 쓰지 않는다. 역할이 같은 다른 부탁은 other가 답한다.
export function pullReviewFactSource(ledger: DiagnosisFactLedger & Pick<Ledger, "listInputs">, read: ReadBrief, now: () => number, originOf: AssignLoopPolicy["originOf"], other: FactSource): FactSource {
  return {
    facts: (item) => {
      const row = ledger.readToolRequest({ owner: item.owner, ref: item.ref });
      if (!row.known) return UNKNOWN_FACTS;
      if (row.value?.purpose !== PULL_PURPOSE) return other.facts(item);
      const prior = priorRunFacts(ledger);
      if (prior === UNKNOWN_FACTS) return UNKNOWN_FACTS;
      const bytes = pinnedBrief({ role: REVIEW_ROLE, purpose: PULL_PURPOSE }, ledger, read, now, item);
      const request = bytes === null ? null : readPullRequest(bytes);
      if (request?.ok !== true) return prior;
      const origin = originFor(ledger, originOf, item.owner);
      return Object.freeze({ ...prior, ...TOOLLESS_CLEAR, self_fix_basis_closed: origin === undefined ? undefined : origin !== "admin", snapshotDigest: changeDigest(request), purpose: PULL_PURPOSE } satisfies PreAssignFacts);
    },
  };
}
