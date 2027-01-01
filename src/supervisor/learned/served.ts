// 세션이 받아 간 배운 문장의 번호. 문장은 다른 대화의 말에서도 오므로, 그 말을 잊으면 세션에 넣은 말만 봐서는 바꿀 세션을 알 수 없다.
// 메모리에만 둔다: 감독이 다시 뜨면 세션도 새로 열린다(knowledge/knowledge.ts의 전제와 같다).
import type { Ledger } from "../../ledger/index.ts";
import type { ServeLearned } from "./types.ts";

export interface ServedLearned {
  readonly serve: ServeLearned;
  // 그 실행의 세션에 내준 문장 가운데 잊은 말에서 온 것이 있는가. 취소하거나 뺀 것은 세지 않는다.
  // 읽지 못하면 거짓이다. 모름으로 세션을 바꾸면 잊은 말이 없는 대화가 끊긴다(dispatch/session-source.ts). 잊은 말은 다음에 읽힐 때 처리한다.
  readonly forgotten: (runId: string) => boolean;
}

export function createServed(ledger: Pick<Ledger, "peekLearnedForgotten">): ServedLearned {
  // 도는 세션은 하나라 그 실행의 것만 쥔다.
  let held: { readonly runId: string; readonly noteIds: Set<string> } | null = null;
  return {
    serve(runId, noteIds) {
      if (held?.runId !== runId) held = { runId, noteIds: new Set() };
      for (const noteId of noteIds) held.noteIds.add(noteId);
    },
    forgotten(runId) {
      if (held?.runId !== runId || held.noteIds.size === 0) return false;
      const read = ledger.peekLearnedForgotten({ noteIds: [...held.noteIds] });
      return read.known && read.value;
    },
  };
}
