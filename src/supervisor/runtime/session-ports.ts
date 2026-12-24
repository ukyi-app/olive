// 도구 호출의 문맥을 장부로 채우는 읽기 둘. request_reply의 잇기 조각(reply-tool-wiring.ts)과 작업자 도구의 잇기 조각(worker-tool-wiring.ts)이
// 함께 쓴다: 어느 입력의 호출인지와 정지인지를 두 도구가 다르게 읽으면 한쪽만 통과한다. 지금 세션은 tools-adapter.ts의 liveSessionPort다.
import type { Ledger } from "../../ledger/index.ts";
import type { Answer, ReplyStop } from "../frontdoor/reply-tool.ts";

const known = <T>(value: T): Answer<T> => ({ known: true, value });
const UNKNOWN = { known: false } as const;

// 지금 처리 중인 입력(장부의 처리 위치). 처리 위치가 0이면 없음이다.
export function processingInputPort(ledger: Pick<Ledger, "queueView" | "listInputs">): () => Answer<string | null> {
  return () => {
    const view = ledger.queueView();
    if (!view.known) return UNKNOWN;
    const seq = view.value.inputs.processedSeq;
    if (seq === 0) return known(null);
    const inputs = ledger.listInputs();
    if (!inputs.known) return UNKNOWN;
    const entry = inputs.value.find((input) => input.seq === seq);
    // 처리 위치의 입력이 장부에 없으면 장부가 어긋났다. 없음이 아니라 모름이다.
    return entry === undefined ? UNKNOWN : known(entry.requestId);
  };
}

export function stopPort(ledger: Pick<Ledger, "readStop">): () => ReplyStop {
  return () => {
    const read = ledger.readStop();
    // 정지 기록이 없으면 정지 여부를 모른다. 없음을 "정지 아님"으로 바꾸지 않는다.
    if (!read.known || read.value === null) return { known: false };
    return { known: true, stopped: read.value.stopped };
  };
}
