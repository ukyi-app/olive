// 지우기 확인을 부탁하는 도구의 처리기(frontdoor/erase-tool.ts)를 세션 실행기의 도구 호출(dispatch/tool-calls.ts)에 잇는다. 그 처리기를 만드는 곳은 이 조각 하나다.
// 감독에는 끄는 값이 없다: 이 도구를 켜지 않은 본체의 연결기는 이름을 제어에 넘기지 않는다(src/body/mcp.ts).
import type { ToolCallFacts, ToolHandler } from "../dispatch/tool-calls.ts";
import { ASK_FORGET, createEraseTool, type EraseToolPorts, refuse } from "../frontdoor/erase-tool.ts";
import { type SessionPortLedger, sessionPort, stopPort } from "./session-ports.ts";

export interface EraseWiringDeps extends Omit<EraseToolPorts, "session" | "stop"> {
  // outputs.ledger와 같은 열기다.
  readonly ledger: SessionPortLedger;
}

export function createEraseWiring({ ledger, ...ports }: EraseWiringDeps): Readonly<Record<typeof ASK_FORGET, ToolHandler>> {
  const issued = new WeakSet<ToolCallFacts>();
  const tool = createEraseTool({ ...ports, session: sessionPort(ledger, issued), stop: stopPort(ledger) });
  const handler: ToolHandler = async (facts, args, waitedMs) => {
    if (facts.inputJobId === null) return refuse("not_own_input");
    issued.add(facts);
    return tool.call(facts, args, waitedMs);
  };
  return Object.freeze({ [ASK_FORGET]: handler });
}
