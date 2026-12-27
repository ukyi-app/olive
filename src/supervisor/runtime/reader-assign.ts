// 격리 읽기 배정: 설정, 접수의 판단, 배정 전 사실. 파일·환경·시계·난수를 직접 읽지 않는다. 설명은 reader-assign.md다.
import { READER_LIMITS } from "../../reader/limits.ts";
import { readRequest, TARGET_KINDS } from "../../reader/request.ts";
import type { Ledger } from "../../ledger/index.ts";
import { selectAccount } from "../accounts/fixed.ts";
import type { AssignLoopPolicy, FactSource } from "../dispatch/assign-loop.ts";
import type { PreAssignFacts, RunPlan } from "../dispatch/pick.ts";
import type { BriefReadAnswer, BriefReadInput } from "../scheduler/result-store.ts";
import { READER_PURPOSE, READER_ROLE, type ToolReaderPort } from "../scheduler/tools.ts";
import { type AuthorSettings, originFor, pairFromEnv, slotBusy } from "./author-assign.ts";
import { type DiagnosisFactLedger, pinnedBrief, TOOLLESS_CLEAR } from "./diagnosis-assign.ts";
import { priorRunFacts, UNKNOWN_FACTS } from "./prior-run.ts";

// 읽는 환경. 둘 다 있거나 둘 다 비어야 한다. 차례는 README의 환경 표와 같다.
export const READER_ENV = ["OLIVE_READER_ASSIGN_DEADLINE_MS", "OLIVE_READER_RUN_TOKENS"] as const;
export type ReaderSettings = AuthorSettings;
// 수집 1분, 모델 5분, 끝내기 3초와 시작 대기, 보고의 여유(src/reader/role.md "띄우기"). 이보다 짧으면 끝까지 간 읽기의 결과를 실행기가 버린다.
export const READER_DEADLINE_MIN_MS = 7 * 60_000;

const deadlineFits = (ms: number): boolean => Number.isSafeInteger(ms) && ms >= READER_DEADLINE_MIN_MS;
// 역할은 이 예산을 받지 않고 제 고정 상한까지 쓴다. 그보다 작게 예약하면 장부의 합이 실제로 쓸 수 있는 양보다 적다.
const tokensFit = (tokens: number): boolean => Number.isSafeInteger(tokens) && tokens >= READER_LIMITS.tokens;

// 관리자 입력 하나가 읽기에 쓸 수 있는 예산. 종류마다 하나씩 맡길 수 있다(scheduler/tools.ts의 readKeyOf). 하나의 몫만 더하면 둘째 읽기가 접수된 채
// 배정되지 않는다.
export const readerTokens = ({ runTokens }: Pick<ReaderSettings, "runTokens">): number => runTokens * TARGET_KINDS.length;

// adminTokens는 읽기를 더하기 전의 관리자 요청 한도다.
export const readerSettingsFit = ({ assignDeadlineMs, runTokens }: ReaderSettings, adminTokens: number): boolean => deadlineFits(assignDeadlineMs) && tokensFit(runTokens) && Number.isSafeInteger(adminTokens + readerTokens({ runTokens }));
export function readerFromEnv(env: Readonly<Record<string, string | undefined>>): ReturnType<typeof pairFromEnv<(typeof READER_ENV)[number]>> {
  const read = pairFromEnv(READER_ENV, env, ({ assignDeadlineMs }) => deadlineFits(assignDeadlineMs));
  return read.ok && read.value !== null && !tokensFit(read.value.runTokens) ? { ok: false, name: READER_ENV[1], problem: "invalid" } : read;
}

// 실행 줄의 snapshot digest. 읽을 글은 역할이 도는 때에 모아 고정할 것이 없어 "snapshot 없음"의 표지 "olive-reader/no-snapshot"의 SHA-256이다.
export const READER_SNAPSHOT_DIGEST = "080e668a34400132f2c78430cf3f5d1501e2226bb4d525f4c0194e12ad36b486";

// 채워 둔 정책에 읽기의 실행 계획을 더한다. 관리자 입력 하나가 진단에 더해 읽기를 맡길 수 있어 요청 한도에 readerTokens를 더한다.
// 경보의 한도는 그대로다: 경보에서는 읽기를 맡기지 않는다.
export function withReader(base: AssignLoopPolicy, { assignDeadlineMs, runTokens }: ReaderSettings): AssignLoopPolicy {
  const plan: RunPlan = Object.freeze({ role: READER_ROLE, snapshotDigest: READER_SNAPSHOT_DIGEST, budgetLeft: runTokens, runDurationMs: assignDeadlineMs });
  const { admin, alert } = base.queue.requestBudget;
  return { ...base, plans: Object.freeze([...base.plans, plan]), queue: { ...base.queue, requestBudget: Object.freeze({ admin: admin + readerTokens({ runTokens }), alert }) } };
}

const known = <T>(value: T) => ({ known: true, value }) as const;

export function readerPort(ledger: Pick<Ledger, "changeRequestKey" | "listInputs" | "listRuns" | "slotHolds">, policy: Pick<AssignLoopPolicy, "originOf" | "accounts" | "selectAccount">): ToolReaderPort {
  return {
    changeRequested(owner) {
      const key = ledger.changeRequestKey({ owner });
      return key.known ? known(key.value !== null) : { known: false };
    },
    admit(owner) {
      const origin = originFor(ledger, policy.originOf, owner);
      if (origin === undefined) return { known: false };
      if (origin !== "admin") return known("origin_not_allowed");
      return known((policy.selectAccount ?? selectAccount)(READER_ROLE, policy.accounts).kind === "fixed" ? "allowed" : "account_not_allowed");
    },
    busy: () => slotBusy(ledger),
  };
}

// 읽기 부탁의 배정 전 사실. 저장한 부탁을 역할과 같은 함수로 다시 읽어 표의 저장소를 가리킬 때만 앞 실행 밖의 칸을 채운다. 역할의 모델에 도구가 없어
// (src/reader/role.md) 저장소를 고치거나 코드를 돌릴 길이 없다: 도구를 하나라도 주면 TOOLLESS_CLEAR를 쓰지 않는다.
export function readerFactSource(ledger: DiagnosisFactLedger & Pick<Ledger, "listInputs">, read: (query: BriefReadInput) => BriefReadAnswer, now: () => number, originOf: AssignLoopPolicy["originOf"]): FactSource {
  return {
    facts: (item): PreAssignFacts => {
      const prior = priorRunFacts(ledger);
      if (prior === UNKNOWN_FACTS) return UNKNOWN_FACTS;
      const bytes = pinnedBrief({ role: READER_ROLE, purpose: READER_PURPOSE }, ledger, read, now, item);
      if (bytes === null || !readRequest(bytes).ok) return prior;
      const origin = originFor(ledger, originOf, item.owner);
      return Object.freeze({ ...prior, ...TOOLLESS_CLEAR, self_fix_basis_closed: origin === undefined ? undefined : origin !== "admin" });
    },
  };
}
