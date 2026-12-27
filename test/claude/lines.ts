// Claude Code 2.1.358이 가짜 모델 API 앞에서 실제로 낸 줄에서 판정에 쓰는 칸만 옮겼다(test/reader/measure-claude.ts). 판을 올리면 다시 옮긴다.
import { MODEL } from "../../src/diagnosis/limits.ts";

export const init = (session: string, change: object = {}) => ({
  type: "system", subtype: "init", session_id: session, tools: [], mcp_servers: [], model: MODEL.name, permissionMode: "dontAsk", slash_commands: [],
  apiKeySource: "none", claude_code_version: "2.1.358", agents: ["claude", "Explore", "general-purpose", "Plan"], skills: [], plugins: [], ...change,
});
export const streamed = (session: string, event: object) => ({ type: "stream_event", session_id: session, parent_tool_use_id: null, event });
export const started = (session: string, usage: object = { input_tokens: 10, cache_creation_input_tokens: 2, cache_read_input_tokens: 3 }) =>
  streamed(session, { type: "message_start", message: { model: MODEL.name, usage } });
export const block = (session: string, content: object = { type: "text", text: "" }) => streamed(session, { type: "content_block_start", index: 0, content_block: content });
export const ended = (session: string, reason: string, usage: object = { output_tokens: 5 }) => streamed(session, { type: "message_delta", delta: { stop_reason: reason, stop_sequence: null }, usage });
export const assistant = (session: string, message: object = {}, change: object = {}) => ({
  type: "assistant", session_id: session, message: { model: MODEL.name, content: [{ type: "text", text: "{}" }], stop_reason: null, ...message }, ...change,
});
export const result = (session: string, text: unknown, change: object = {}) => ({
  type: "result", subtype: "success", is_error: false, api_error_status: null, stop_reason: "end_turn", terminal_reason: "completed", session_id: session, result: text, ...change,
});
// 답 하나를 끝까지 낸 실행의 줄.
export const answered = (session: string, text: string) => [
  init(session), started(session), block(session), assistant(session, { content: [{ type: "text", text }] }), ended(session, "end_turn"), streamed(session, { type: "message_stop" }),
  { type: "rate_limit_event", session_id: session, rate_limit_info: { status: "allowed" } }, result(session, text),
];
// API가 거절한 실행의 마지막 두 줄. error는 Claude Code가 붙인 오류의 종류다.
export const apiError = (session: string, error: string, status: number, code: object = {}) => [
  assistant(session, { model: "<synthetic>", stop_reason: "stop_sequence" }, { error, api_error_status: status, ...code }),
  result(session, "API Error", { is_error: true, api_error_status: status, stop_reason: "stop_sequence", terminal_reason: "api_error", ...code }),
];
