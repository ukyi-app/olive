// 이 세션을 계속 써도 되는가. 그 세션의 말을 하나라도 잊었으면 끝낼 세션이다. 세션 박자는 그 세션을 새로 열고, 세션 입력 보내기는 그 세션에 더 넣지
// 않는다. 둘이 따로 판단하면 끝낼 세션에 말을 넣은 뒤 그 말의 턴을 끊는다.
// 만료와 취소를 여기서 보지 않는 까닭: 그것으로 세션을 끝내거나 뒷말을 기다리게 하면, 잊기와 상관없는 말이 교체나 기다림 사이에 만료돼 답을 잃는다.
import type { Ledger } from "../../ledger/index.ts";

// unsettled는 보냈고 답을 모르는 말의 순번이다. 본체에 들어 있을 수 있는데 장부의 처리 위치에는 잡히지 않아 보낸 쪽의 기억을 함께 읽는다.
// 읽지 못하면 잊은 말이 없는 것으로 본다. 모름을 따로 두고 기다리면 하루 교체와 뒷말이 밀려, 잊은 말이 없는 대화가 답을 잃는다. 잊은 말은 다음에 읽힐 때
// 처리한다.
export function sessionForgotten(ledger: Pick<Ledger, "sessionSource">, runId: string, unsettled: readonly number[]): boolean {
  try {
    const source = ledger.sessionSource({ runId, unsettled });
    return source.known && source.value?.forgotten === true;
  } catch {
    return false;
  }
}
