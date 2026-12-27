// 이 세션을 계속 써도 되는가. 그 세션의 말을 하나라도 잊었으면 끝낼 세션이다. 세션 박자는 그 세션을 새로 열고, 세션 입력 보내기는 그 세션에 더 넣지
// 않는다. 둘이 따로 판단하면 끝낼 세션에 말을 넣은 뒤 그 말의 턴을 끊는다.
// 잊은 말이 없으면 답은 늘 false이고, 두 쪽의 차례에는 아무것도 더해지지 않는다. 만료와 취소를 여기서 보지 않는 까닭이다: 그것으로 세션을 끝내거나 뒷말을
// 기다리게 하면, 잊기와 상관없는 말이 교체나 기다림 사이에 만료돼 답을 잃는다.
import type { Ledger } from "../../ledger/index.ts";

// 보냈고 답을 모르는 말은 본체에 들어 있을 수 있는데 장부의 처리 위치에는 잡히지 않는다. 그래서 보낸 쪽의 기억(outstanding, 순번)을 함께 읽는다.
// unknown은 장부를 읽지 못했거나 세션을 시작한 적이 없는 실행이거나 답의 꼴이 다르다는 뜻이다. 던지지 않는다.
export function sessionForgotten(ledger: Pick<Ledger, "sessionSource">, runId: string, outstanding: () => readonly number[]): boolean | "unknown" {
  try {
    const source = ledger.sessionSource({ runId, unsettled: outstanding() });
    if (!source.known || source.value === null || typeof source.value.forgotten !== "boolean") return "unknown";
    return source.value.forgotten;
  } catch {
    return "unknown";
  }
}
