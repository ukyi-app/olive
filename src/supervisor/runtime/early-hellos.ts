// 복원 2단계를 받아들이기 전에 받은 전체 점유 답(인사, occupancy(full))을 메모리에 모은다(D-178). 2단계는 그 순간의 연결 표만
// 읽으므로, 기다리는 동안 끊겼다 다른 상태로 다시 인사한 실행기의 앞 인사(장부 밖 실행)를 보지 못한다. 그 앞 인사를 여기 붙들어
// 2단계가 장부를 읽은 뒤 장부 밖 실행의 점유 관측으로만 더하게 한다(restore.ts의 EarlierHellosPort).
// 같은 때까지 장부가 받은 종료·정리 영수증도 연결마다 붙들어, 2단계가 그 연결의 인사 가운데 영수증보다 낡은 항목을 가르게 한다(D-179).
// 장부·현관·시계를 읽지 않는다: 기다리는 동안 주기마다 장부를 읽으면 그 읽기의 일시 실패가 2단계 전에 장부 고장(96)이 된다.
import type { RunStatus } from "../../contract/v1/index.ts";
import type { EarlierHello, EarlierHellosPort, OccupancyAnswer } from "../../ledger/index.ts";
import type { ReceiptOutcome } from "../dispatch/receipts.ts";

// 실행기 하나에서 모으는 (실행 ID, 세대) 열쇠의 상한. 인사 하나는 실행을 최대 8개 싣고(계약 v1 STATUS_MAX_RUNS), 정직한 실행기는
// 슬롯을 쥔 기록이 있으면 새 시작을 거절하므로 기다리는 창(최대 25초) 안의 서로 다른 열쇠는 몇 개다. 64는 인사 여덟 번이 모두 다른
// 실행을 실어도 담는 값이다. 넘치면 더 모으지 않고 그 실행기를 넘침으로 표시해 2단계가 접수를 닫게 한다(버린 답으로 열지 않는다).
// 실행기 수는 등록표가 묶는다(맞춤은 등록된 주체만 받는다).
export const EARLY_HELLO_KEYS_MAX = 64;

// 연결 하나에서 붙드는 영수증 ID의 상한. 넘치면 더 붙들지 않는다: 2단계가 그 인사 항목을 낡았다고 보지 않아 더 막는 쪽으로 틀린다.
// 장부 줄의 종료·정리 증거는 실행마다 하나라 같은 실행의 다른 ID 영수증은 가르는 데 쓰이지 않는다.
export const EARLY_RECEIPTS_MAX = 64;

export interface EarlyHellos extends EarlierHellosPort {
  // 서버가 답 줄에 넘기는 점유 답 하나. partial(status_report)은 그 실행기가 쥔 것 전부가 아니라 모으지 않는다.
  note(answer: OccupancyAnswer): void;
  // 답 줄이 장부에 넘긴 영수증 하나의 결과. 장부가 이번에 처음 받은(new) 종료·정리 영수증만 그 연결의 것으로 붙든다(이미 받은 영수증의
  // 재전송은 그 연결의 인사보다 먼저 장부를 옮겼다). 연결 표는 인사 전의 영수증을 받지 않으므로 붙든 영수증은 늘 그 연결의 인사보다 늦다.
  receipt(connection: number, outcome: ReceiptOutcome): void;
  // 지금 연결 표의 full 답마다, 그 답을 낸 연결(connectionOf: 주체 → 지금 인정된 연결)에서 붙든 영수증 ID를 receiptsAfter로 붙인다.
  // 그 주체의 연결을 모르면(없음, 둘 이상) 붙이지 않는다: 2단계가 그 인사를 낡았다고 보지 않아 더 막는 쪽으로 틀린다.
  withReceipts(answers: readonly OccupancyAnswer[], connectionOf: (executorId: string) => number | null): OccupancyAnswer[];
}

export function createEarlyHellos(): EarlyHellos {
  // 실행기 → (실행 ID, 세대) 열쇠 → 받은 상태들. 같은 열쇠의 상태를 모두 남겨 2단계가 하나라도 활동 상태면 슬롯을 막게 한다:
  // 마지막 상태만 남기면 나중의 덜 활동적인 인사가 앞의 차단 근거를 지운다.
  const byExecutor = new Map<string, { keys: Map<string, { runId: string; generation: number | null; states: Set<RunStatus["state"]> }>; overflowed: boolean }>();
  // 연결 번호 → 그 연결에서 장부가 처음 받은 종료·정리 영수증 ID. 연결 번호는 다시 쓰이지 않는다.
  const receipts = new Map<number, Set<string>>();
  return {
    note(answer) {
      if (answer.coverage !== "full") return;
      let seen = byExecutor.get(answer.executorId);
      if (seen === undefined) {
        seen = { keys: new Map(), overflowed: false };
        byExecutor.set(answer.executorId, seen);
      }
      for (const status of answer.runs) {
        // not_known은 "기록이 없다"라 점유의 근거가 아니다.
        if (status.state === "not_known") continue;
        const key = JSON.stringify([status.run_id, status.run_generation]);
        const held = seen.keys.get(key);
        if (held !== undefined) {
          held.states.add(status.state);
          continue;
        }
        if (seen.keys.size >= EARLY_HELLO_KEYS_MAX) {
          seen.overflowed = true;
          continue;
        }
        seen.keys.set(key, { runId: status.run_id, generation: status.run_generation, states: new Set([status.state]) });
      }
    },
    receipt(connection, outcome) {
      if (outcome.outcome !== "ack" && outcome.outcome !== "applied_without_ack") return;
      if (outcome.delivery !== "new" || (outcome.action !== "receipt_stopped" && outcome.action !== "receipt_cleaned")) return;
      let ids = receipts.get(connection);
      if (ids === undefined) {
        ids = new Set();
        receipts.set(connection, ids);
      }
      if (ids.size < EARLY_RECEIPTS_MAX) ids.add(outcome.id);
    },
    withReceipts(answers, connectionOf) {
      return answers.map((answer) => {
        if (answer.coverage !== "full") return answer;
        const connection = connectionOf(answer.executorId);
        const ids = connection === null ? undefined : receipts.get(connection);
        return ids === undefined || ids.size === 0 ? answer : { ...answer, receiptsAfter: [...ids] };
      });
    },
    // 부를 때마다 새 사본이다: 복원기가 받은 배열을 바꿔도 모은 것은 그대로다.
    hellos(): EarlierHello[] {
      return [...byExecutor].map(([executorId, seen]) => ({
        executorId,
        runs: [...seen.keys.values()].flatMap((held) => [...held.states].map((state) => ({ run_id: held.runId, state, run_generation: held.generation }))),
        overflowed: seen.overflowed,
      }));
    },
  };
}
