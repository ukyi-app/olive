// 게시 도구의 처리기(frontdoor/publication-tool.ts)를 세션 실행기의 도구 호출(dispatch/tool-calls.ts)에 잇는다. 게시 후보를 만드는 곳은 이 조각 하나다.
// 조립은 변경을 낼 수 있는 감독(작성과 자체 리뷰가 모두 켜짐)이나 공개 PR 리뷰를 맡는 감독에서만 부른다: 그 밖의 감독의 답은 늘 거절이다.
// 답을 따라가는 루프는 없다. 현관이 답하지 않은 후보는 같은 ref의 다음 호출이나, 감독이 다시 뜰 때의 복원이 묻는다.
import type { ToolCallFacts, ToolHandler } from "../dispatch/tool-calls.ts";
import { createPublicationTool, type PublicationAnswer, type PublicationToolPorts, REQUEST_PUBLICATION } from "../frontdoor/publication-tool.ts";
import { type SessionPortLedger, sessionPort, stopPort } from "./session-ports.ts";

export interface PublicationWiringDeps extends Omit<PublicationToolPorts, "session" | "stop"> {
  // outputs.ledger와 같은 열기다.
  readonly ledger: SessionPortLedger;
}

const NOT_OWN_INPUT: PublicationAnswer = Object.freeze({ outcome: "refused", tool: REQUEST_PUBLICATION, reason: "not_own_input", field: null, detail: null });

export function createPublicationWiring({ ledger, ...ports }: PublicationWiringDeps): Readonly<Record<typeof REQUEST_PUBLICATION, ToolHandler>> {
  const issued = new WeakSet<ToolCallFacts>();
  const tool = createPublicationTool({ ...ports, session: sessionPort(ledger, issued), stop: stopPort(ledger) });
  const handler: ToolHandler = async (facts, args, waitedMs, connected) => {
    if (facts.inputJobId === null) return NOT_OWN_INPUT;
    issued.add(facts);
    return tool.call(facts, args, waitedMs, connected);
  };
  return Object.freeze({ [REQUEST_PUBLICATION]: handler });
}
