// 이 세션을 계속 써도 되는가. 그 세션의 말을 하나라도 잊었으면 끝낼 세션이다. 세션 박자는 그 세션을 새로 열고, 세션 입력 보내기는 그 세션에 더 넣지
// 않는다. 둘이 따로 판단하면 끝낼 세션에 말을 넣은 뒤 그 말의 턴을 끊는다.
// 잊은 말이 없으면 답은 늘 false이고, 두 쪽의 차례에는 아무것도 더해지지 않는다. 만료와 취소를 여기서 보지 않는 까닭이다: 그것으로 세션을 끝내거나 뒷말을
// 기다리게 하면, 잊기와 상관없는 말이 교체나 기다림 사이에 만료돼 답을 잃는다.
import type { Ledger } from "../../ledger/index.ts";

// 잊은 말이 있는지 읽지 못한 채 잇달아 기다리는 박자의 수. 그 뒤의 박자는 읽힐 때까지 잊은 말이 없는 것으로 보고 이어 간다. 길게 기다리면 잊은 말이
// 없는 대화의 답이 늦고 만료가 가까운 말을 잃는다. 장부 전체의 고장은 여기에 닿기 전에 다른 읽기가 접수를 닫는다.
export const SOURCE_UNKNOWN_BEATS = 1;

type Outstanding = () => readonly number[];

// unknown은 장부를 읽지 못했거나 세션을 시작한 적이 없는 실행이거나 답의 꼴이 다르다는 뜻이다. 어느 것도 던지지 않는다.
// outstanding은 보냈고 답을 모르는 말의 순번이다. 본체에 들어 있을 수 있는데 장부의 처리 위치에는 잡히지 않아 보낸 쪽의 기억을 함께 읽는다.
export interface SessionForgotten {
  // 세션 박자가 박자마다 한 번 부른다. 못 읽은 박자는 여기서만 센다.
  beat(runId: string, outstanding: Outstanding): boolean | "unknown";
  // 세션 입력 보내기가 부른다. 박자가 기다림을 끝냈으면 못 읽어도 막지 않는다.
  beforeInput(runId: string, outstanding: Outstanding): boolean | "unknown";
}

// 감독에 하나만 만든다. 박자와 보내기가 서로 다른 것을 쥐면 박자가 이어 가기로 한 세션에 보내기가 말을 넣지 않는다.
export function createSessionForgotten(ledger: Pick<Ledger, "sessionSource">): SessionForgotten {
  let missed = 0;
  const look = (runId: string, outstanding: Outstanding): boolean | "unknown" => {
    try {
      const source = ledger.sessionSource({ runId, unsettled: outstanding() });
      if (!source.known || source.value === null || typeof source.value.forgotten !== "boolean") return "unknown";
      return source.value.forgotten;
    } catch {
      return "unknown";
    }
  };
  const settle = (seen: boolean | "unknown") => (seen === "unknown" && missed > SOURCE_UNKNOWN_BEATS ? false : seen);
  return {
    beat(runId, outstanding) {
      const seen = look(runId, outstanding);
      missed = seen === "unknown" ? missed + 1 : 0;
      return settle(seen);
    },
    beforeInput: (runId, outstanding) => settle(look(runId, outstanding)),
  };
}
