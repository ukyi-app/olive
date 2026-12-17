// 본체의 MCP 연결기(stdio MCP 서버, 설계 2.1·2.5): Claude가 관리 설정(config/claude/managed-mcp.json)으로 인자·환경 없이 띄운다.
// 도구 목록(src/session/tool-wire.ts의 TOOLS)을 내고, 호출마다 중계 폴더의 도구 소켓에 붙어 제어에 넘기고 답을 돌려준다.
// 감독·자격·저장소를 모른다. 실행·세대·처리 중 입력은 제어가 붙인다(모델 인자에서 오지 않는다).
//
// 프로토콜은 MCP 명세(modelcontextprotocol.io, 판 2025-06-18의 basic/lifecycle·basic/utilities/ping·server/tools·basic/transports의 stdio)에서
// 이 연결기에 필요한 가장 작은 부분만 따른다: 줄 하나에 JSON-RPC 2.0 메시지 하나, initialize·ping·tools/list·tools/call. 알림(id 없음)은
// 모두 받고 무시한다. 묶음(배열)·resources·prompts·로그·진행 알림·목록 바뀜 알림은 두지 않는다. 저장소에 MCP 구현·시험이 없어 이 명세가 근거다.
// - initialize: 요청한 판이 PROTOCOL_VERSIONS에 있으면 그 판, 없으면 첫째(가장 새 판)로 답한다(명세의 판 협상).
// - tools/call: 모르는 도구·객체가 아닌 인자는 JSON-RPC 오류 -32602(명세 "Error Handling"의 protocol error). 그 밖의 실패는 도구 오류
//   결과(isError true, 글은 {"error":<TOOL_ERRORS 이름>})이고 감독의 답은 그 JSON 그대로 글 하나다. 감독의 답이 거절·모름 꼴
//   (SUPERVISOR_FAILURES)이면 같은 글을 isError true로 싣는다(명세 "Error Handling"의 tool execution error).
// - 함정: 표준 출력은 MCP 메시지만 싣는다. 기록은 부른 쪽이 표준 오류로 보낸다. 인자·결과를 기록에 넣지 않는다.
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { VALUE_MAX_BYTES } from "../contract/session-io/index.ts";
import { RUN_NAME, TOOL_SOCKET } from "../session/relay-layout.ts";
import { encodeToolRequest, TOOL_NAMES, TOOLS, type ToolError, type ToolReply } from "../session/tool-wire.ts";
import { callTool } from "./socket.ts";

export const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;
export const SERVER_INFO = { name: "olive", version: "1" } as const;

// JSON-RPC 2.0의 오류 코드(명세 jsonrpc.org/specification).
export const RPC = { parse: -32700, invalid: -32600, method: -32601, params: -32602 } as const;

export interface McpDeps {
  call(name: string, args: Uint8Array): Promise<ToolReply>;
  // 표준 출력에 줄 하나(끝의 줄바꿈 없이).
  write(line: string): void;
  log(line: string): void;
}

type Id = string | number;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isId = (value: unknown): value is Id => typeof value === "string" || (typeof value === "number" && Number.isInteger(value));

const toolError = (code: ToolError) => ({ content: [{ type: "text", text: JSON.stringify({ error: code }) }], isError: true });

// 감독 처리기가 거절하거나 판단하지 못한 답의 outcome(src/supervisor/dispatch/tool-calls.md "거절의 꼴",
// src/supervisor/frontdoor/reply-tool.ts의 ReplyToolAnswer). 감독 쪽 이름과 갈라지면 test/body/mcp.test.ts가 실패한다.
export const SUPERVISOR_FAILURES = ["refused", "unknown"] as const;
export type SupervisorFailure = (typeof SUPERVISOR_FAILURES)[number];

// 감독의 답 글이 거절·모름 꼴인지. JSON이 아니거나 객체가 아니거나 outcome 칸이 없으면 성공으로 둔다: 계약(olive-control/v3)은
// tool_result 값을 "모델에게 줄 결과의 JSON"으로만 정하고 오류 표시 칸이 없으므로, 연결기가 실패로 읽는 것은 감독이 정한 그 꼴뿐이다.
export function supervisorFailed(text: string): boolean {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return false;
  }
  return isRecord(value) && (SUPERVISOR_FAILURES as readonly unknown[]).includes(value.outcome);
}

export function createMcpServer(deps: McpDeps) {
  const answer = (id: Id | null, result: unknown) => deps.write(JSON.stringify({ jsonrpc: "2.0", id, result }));
  const error = (id: Id | null, code: number, message: string) => deps.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }));

  async function callTool(id: Id, params: Record<string, unknown>): Promise<void> {
    const name = params.name;
    if (typeof name !== "string" || !TOOL_NAMES.includes(name)) return error(id, RPC.params, "unknown tool");
    const args = params.arguments ?? {};
    if (!isRecord(args)) return error(id, RPC.params, "arguments must be an object");
    const bytes = new TextEncoder().encode(JSON.stringify(args));
    if (bytes.length > VALUE_MAX_BYTES) {
      bytes.fill(0);
      deps.log(`도구 ${name}: too_large`);
      return answer(id, toolError("too_large"));
    }
    const reply = await deps.call(name, bytes);
    if (reply.kind === "error") {
      deps.log(`도구 ${name}: ${reply.code}`);
      return answer(id, toolError(reply.code));
    }
    const text = new TextDecoder().decode(reply.value);
    reply.value.fill(0);
    answer(id, { content: [{ type: "text", text }], isError: supervisorFailed(text) });
  }

  // 받은 줄 하나. tools/call은 답을 기다리는 동안 다음 줄을 막지 않도록 부른 쪽이 기다리지 않아도 된다.
  async function handle(line: string): Promise<void> {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return error(null, RPC.parse, "parse error");
    }
    if (!isRecord(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
      return error(isRecord(message) && isId(message.id) ? message.id : null, RPC.invalid, "invalid request");
    }
    // 알림(id 없음): notifications/initialized·cancelled 등. 답하지 않는다.
    if (!Object.hasOwn(message, "id")) return;
    const id = message.id;
    if (!isId(id)) return error(null, RPC.invalid, "invalid request");
    const params = message.params ?? {};
    if (!isRecord(params)) return error(id, RPC.params, "params must be an object");
    switch (message.method) {
      case "initialize": {
        const asked = params.protocolVersion;
        const version = (PROTOCOL_VERSIONS as readonly unknown[]).includes(asked) ? asked : PROTOCOL_VERSIONS[0];
        return answer(id, { protocolVersion: version, capabilities: { tools: { listChanged: false } }, serverInfo: SERVER_INFO });
      }
      case "ping":
        return answer(id, {});
      case "tools/list":
        return answer(id, { tools: TOOLS });
      case "tools/call":
        return callTool(id, params);
      default:
        return error(id, RPC.method, "method not found");
    }
  }

  return { handle };
}

// 중계 폴더에서 도구 소켓 하나를 찾아 호출 하나를 넘긴다. 없거나 둘 이상이면 붙지 않는다(control_unavailable).
export async function callRelayTool(relayDir: string, name: string, args: Uint8Array): Promise<ToolReply> {
  const names = await readdir(relayDir).catch(() => [] as string[]);
  const found: string[] = [];
  for (const run of names) {
    if (!RUN_NAME.test(run)) continue;
    // 함정: Bun.file().exists()는 소켓 파일을 없는 것으로 본다.
    const path = join(relayDir, run, TOOL_SOCKET);
    if ((await stat(path).catch(() => null))?.isSocket() === true) found.push(path);
  }
  if (found.length !== 1) {
    args.fill(0);
    return { kind: "error", code: "control_unavailable" };
  }
  const request = encodeToolRequest(name, args);
  args.fill(0);
  return callTool(found[0]!, request);
}
