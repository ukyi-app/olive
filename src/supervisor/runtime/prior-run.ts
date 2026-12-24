// 배정 전 사실 "앞 실행의 종료 미확인"을 장부에서 읽는 자리. 시험 배정 값(test-assign.ts)과 진단 배정(diagnosis-assign.ts)이 함께 쓴다.
// 부탁 내용과 무관한 장부 사실이라 부탁마다 새로 읽는다(dispatch/pick.md "뒤 조각이 지킬 것"). 파일·환경·시계·난수를 읽지 않는다.
import { LEDGER_RUN_STATES, type Ledger, type LedgerRunState } from "../../ledger/index.ts";
import type { PreAssignFacts } from "../dispatch/pick.ts";

// 지시를 낸 뒤 종료 영수증이 아직 적히지 않은 작업자 실행의 상태(ledger/states.ts). checking부터는 종료 확인 영수증이 적힌 뒤이고,
// queued는 아직 시작하지 않았고, not_started·finalized는 끝났다.
export const END_UNCONFIRMED: readonly LedgerRunState[] = Object.freeze(["preparing", "running", "stopping", "unknown_running"]);

export type PriorRunLedger = Pick<Ledger, "listRuns" | "slotHolds">;

// 읽지 못했다는 답. 부르는 쪽은 이 객체와 같은지로 모름을 가른다.
export const UNKNOWN_FACTS: PreAssignFacts = Object.freeze({});
const KINDS: readonly unknown[] = ["worker", "session"];
export const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

// 읽기 답의 값 목록. known이 불리언 true이고 값이 배열이며 원소가 모두 객체일 때만 낸다. 길이는 한 번 읽고 그 수만큼 칸을 본다:
// 길이가 정수가 아닌 목록을 "줄 없음"으로 읽지 않는다. 빈 자리는 undefined라 객체 검사에 걸린다.
function rowsOf(read: () => unknown): readonly Record<string, unknown>[] | null {
  const answer: unknown = read();
  if (!isObject(answer) || answer.known !== true) return null;
  const value: unknown = answer.value;
  if (!Array.isArray(value)) return null;
  const length: unknown = value.length;
  if (!Number.isSafeInteger(length)) return null;
  const rows: Record<string, unknown>[] = [];
  for (let i = 0; i < (length as number); i += 1) {
    const row: unknown = value[i];
    if (!isObject(row)) return null;
    rows.push(row);
  }
  return rows;
}

// 앞 실행의 종료 미확인. 작업자 실행 가운데 종료가 확인되지 않은 것이 있거나 재시작 복원이 남긴 작업자 자리의 점유 관측이 있으면 true,
// 둘 다 없음을 끝까지 읽었으면 false다. 읽기가 모름·던짐이거나 줄의 종류·상태·점유 칸이 장부의 값이 아니면 칸을 비운다(모름).
// 세션 실행은 보지 않는다: 작업자 자리와 세션 자리는 따로다(B-07, scheduler/queue.ts의 종류별 자리).
export function priorRunFacts(ledger: PriorRunLedger): PreAssignFacts {
  try {
    const runs = rowsOf(() => ledger.listRuns());
    if (runs === null) return UNKNOWN_FACTS;
    const holds = rowsOf(() => ledger.slotHolds());
    if (holds === null) return UNKNOWN_FACTS;
    let unconfirmed = false;
    for (const run of runs) {
      const kind: unknown = run.kind;
      const state: unknown = run.state;
      if (!KINDS.includes(kind) || !(LEDGER_RUN_STATES as readonly unknown[]).includes(state)) return UNKNOWN_FACTS;
      if (kind === "worker" && END_UNCONFIRMED.includes(state as LedgerRunState)) unconfirmed = true;
    }
    for (const hold of holds) {
      const kind: unknown = hold.kind;
      const holdsSlot: unknown = hold.holdsSlot;
      if (!KINDS.includes(kind) || typeof holdsSlot !== "boolean") return UNKNOWN_FACTS;
      if (kind === "worker" && holdsSlot) unconfirmed = true;
    }
    return Object.freeze({ prior_run_end_unconfirmed: unconfirmed });
  } catch {
    return UNKNOWN_FACTS;
  }
}
