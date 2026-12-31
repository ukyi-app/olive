// Claude Code 2.1.358이 가짜 모델 API 앞에서 실제로 낸 줄에서 판정에 쓰는 칸만 옮겼다(measure-claude.ts). 판을 올리면 다시 옮긴다.
import { AUTHOR_MODEL } from "../../src/author/model.ts";

export const OUTPUT = { status: "completed", summary: "고쳤다", question: "", options: [], checks: [{ text: "기본값은 3으로 봤다", path: "src/a.ts", line: 3 }], risks: [] };

export const init = (session: string, change: object = {}) => ({
  type: "system",
  subtype: "init",
  session_id: session,
  tools: ["Bash", "Edit", "Read", "StructuredOutput", "Write"],
  mcp_servers: [],
  model: AUTHOR_MODEL,
  permissionMode: "default",
  slash_commands: [],
  apiKeySource: "none",
  claude_code_version: "2.1.358",
  skills: [],
  plugins: [],
  sandbox_enabled: true,
  ...change,
});

export const assistant = (session: string, message: object = {}, change: object = {}) => ({
  type: "assistant",
  session_id: session,
  message: { model: AUTHOR_MODEL, content: [{ type: "text", text: "본다" }], stop_reason: null, ...message },
  ...change,
});

export const calls = (session: string, name: string, type = "tool_use") => assistant(session, { content: [{ type, id: "toolu_1", name, input: {} }] });

export const result = (session: string, change: object = {}) => ({
  type: "result",
  subtype: "success",
  is_error: false,
  api_error_status: null,
  stop_reason: "end_turn",
  terminal_reason: "completed",
  session_id: session,
  structured_output: OUTPUT,
  ...change,
});

// API가 거절한 실행의 마지막 두 줄. error는 Claude Code가 붙인 오류의 종류다.
export const apiError = (session: string, error: string, status: number, code: object = {}) => [
  assistant(session, { model: "<synthetic>", stop_reason: "stop_sequence" }, { error, api_error_status: status, ...code }),
  result(session, { is_error: true, api_error_status: status, stop_reason: "stop_sequence", terminal_reason: "api_error", structured_output: undefined, ...code }),
];
