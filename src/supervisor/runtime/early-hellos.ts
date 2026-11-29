// 복원 2단계를 받아들이기 전에 받은 전체 점유 답(인사, occupancy(full))을 메모리에 모은다(D-178). 2단계는 그 순간의 연결 표만
// 읽으므로, 기다리는 동안 끊겼다 다른 상태로 다시 인사한 실행기의 앞 인사(장부 밖 실행)를 보지 못한다. 그 앞 인사를 여기 붙들어
// 2단계가 장부를 읽은 뒤 장부 밖 실행의 점유 관측으로만 더하게 한다(restore.ts의 EarlierHellosPort).
// 장부·현관·시계를 읽지 않는다: 기다리는 동안 주기마다 장부를 읽으면 그 읽기의 일시 실패가 2단계 전에 장부 고장(96)이 된다.
import type { RunStatus } from "../../contract/v1/index.ts";
import type { EarlierHello, EarlierHellosPort, OccupancyAnswer } from "../../ledger/index.ts";

// 실행기 하나에서 모으는 (실행 ID, 세대) 열쇠의 상한. 인사 하나는 실행을 최대 8개 싣고(계약 v1 STATUS_MAX_RUNS), 정직한 실행기는
// 슬롯을 쥔 기록이 있으면 새 시작을 거절하므로 기다리는 창(최대 25초) 안의 서로 다른 열쇠는 몇 개다. 64는 인사 여덟 번이 모두 다른
// 실행을 실어도 담는 값이다. 넘치면 더 모으지 않고 그 실행기를 넘침으로 표시해 2단계가 접수를 닫게 한다(버린 답으로 열지 않는다).
// 실행기 수는 등록표가 묶는다(맞춤은 등록된 주체만 받는다).
export const EARLY_HELLO_KEYS_MAX = 64;

export interface EarlyHellos extends EarlierHellosPort {
  // 서버가 답 줄에 넘기는 점유 답 하나. partial(status_report)은 그 실행기가 쥔 것 전부가 아니라 모으지 않는다.
  note(answer: OccupancyAnswer): void;
}

export function createEarlyHellos(): EarlyHellos {
  // 실행기 → (실행 ID, 세대) 열쇠 → 받은 상태들. 같은 열쇠의 상태를 모두 남겨 2단계가 하나라도 활동 상태면 슬롯을 막게 한다:
  // 마지막 상태만 남기면 나중의 덜 활동적인 인사가 앞의 차단 근거를 지운다.
  const byExecutor = new Map<string, { keys: Map<string, { runId: string; generation: number | null; states: Set<RunStatus["state"]> }>; overflowed: boolean }>();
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
