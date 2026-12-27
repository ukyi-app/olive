import { expect, test } from "bun:test";
import { type Failure, AskStream } from "../../src/claude/ask-stream.ts";
import { answered, apiError, assistant, block, ended, init, result, started, streamed } from "./lines.ts";
import { CREDITS_OFF, CREDITS_ON, limitEvent, placed } from "./limit-infos.ts";

const S = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
// 줄을 차례로 넣고 [곧바로 멈출 까닭, 끝]을 준다.
function judge(events: readonly (object | string)[], ok = true) {
  const stream = new AskStream({ model: "claude-sonnet-5-6", version: "2.1.358", sessionId: S, inputTokens: 100, outputTokens: 50 });
  for (const event of events) stream.push(typeof event === "string" ? event : JSON.stringify(event));
  return { halt: stream.halt, end: stream.finish(ok) };
}
const stopped = (reason: Failure, resetsAt: number | null = null) => ({ kind: "stopped", reason, resetsAt }) as const;
const FINE = answered(S, "답");
const [HEAD, TAIL] = [FINE.slice(0, -1), FINE.at(-1)!];

test("답 하나가 끝까지 오면 마지막 답의 글을 준다", () => {
  expect(judge(FINE)).toEqual({ halt: null, end: { kind: "answered", text: "답" } });
  // init 앞의 다른 system 줄, 빈 줄, 모르는 종류의 줄, 날짜가 붙은 모델 이름은 지나간다.
  const extra = [{ type: "system", subtype: "ui_invalidate", session_id: S }, "", ...HEAD, assistant(S, { model: "claude-sonnet-5-6-20261001" }), { type: "new_kind" }, TAIL];
  expect(judge(extra).end).toEqual({ kind: "answered", text: "답" });
});

test.each<[Failure, object]>([
  ["mismatch_tools", { tools: ["Read"] }],
  ["mismatch_tools", { tools: ["StructuredOutput"] }],
  ["mismatch_tools", { tools: undefined }],
  ["mismatch_mcp", { mcp_servers: [{ name: "x", status: "failed" }] }],
  ["mismatch_mcp", { mcp_servers: undefined }],
  ["mismatch_skills", { skills: ["x"] }],
  ["mismatch_plugins", { plugins: [{ name: "x" }] }],
  ["mismatch_permission_mode", { permissionMode: "bypassPermissions" }],
  ["mismatch_model", { model: "claude-opus-5-6" }],
  ["mismatch_credential_source", { apiKeySource: "ANTHROPIC_API_KEY" }],
  ["mismatch_version", { claude_code_version: "2.1.359" }],
  ["mismatch_session", { session_id: OTHER }],
])("첫 줄이 다르면 곧바로 멈추고, 뒤의 정상 답도 받지 않는다: %s %j", (reason, change) => {
  expect(judge([init(S, change)]).halt).toBe(reason);
  expect(judge([init(S, change), ...FINE.slice(1)]).end).toEqual(stopped(reason));
});

test.each<[string, Failure, readonly (object | string)[]]>([
  ["훅이 init 앞에 돌았다", "mismatch_hooks", [{ type: "system", subtype: "hook_started" }]],
  ["도구를 부르기 시작했다", "tool_use", [init(S), started(S), block(S, { type: "tool_use", id: "toolu_1", name: "Bash", input: {} })]],
  ["서버 도구를 불렀다", "tool_use", [init(S), started(S), assistant(S, { content: [{ type: "server_tool_use", name: "web_search" }] })]],
  ["도구를 부르며 끝났다", "tool_use", [init(S), started(S), ended(S, "tool_use")]],
  ["답 뒤에 다시 물었다", "asked_again", [...HEAD, started(S)]],
  // 입력은 따로 보면 둘 다 상한 안이다.
  ["끊긴 응답 뒤에 다시 물었다", "asked_again", [init(S), started(S, { input_tokens: 60 }), block(S), started(S, { input_tokens: 60 }), ...FINE.slice(2, -1)]],
  ["출력 상한에서 끊겼다", "output_tokens", [init(S), started(S), ended(S, "max_tokens")]],
  ["모델이 거절했다", "refused", [init(S), started(S), ended(S, "refusal")]],
  ["모르는 까닭으로 끝났다", "unfinished", [init(S), started(S), ended(S, "pause_turn")]],
  ["입력이 상한을 넘었다", "input_tokens", [init(S), started(S, { input_tokens: 1, cache_creation_input_tokens: 50, cache_read_input_tokens: 50 })]],
  ["입력의 수를 모른다", "usage_unknown", [init(S), started(S, {})]],
  ["시작을 보지 못한 응답이 끝났다", "usage_unknown", [init(S), ended(S, "end_turn")]],
  ["출력의 수를 모른다", "usage_unknown", [init(S), started(S), ended(S, "end_turn", {})]],
  ["출력이 상한을 넘었다", "output_tokens", [init(S), started(S), ended(S, "end_turn", { output_tokens: 51 })]],
  ["다른 모델이 답했다", "mismatch_model", [init(S), started(S), assistant(S, { model: "claude-opus-5-6" })]],
  ["다른 모델로 넘어갔다", "mismatch_model", [init(S), { type: "system", subtype: "model_refusal_fallback", session_id: S }]],
  ["다른 세션의 줄", "mismatch_session", [init(S), streamed(OTHER, { type: "message_stop" })]],
  ["세션이 없는 결과", "mismatch_session", [...HEAD, { ...TAIL, session_id: undefined }]],
  ["init 앞의 답", "no_init", [assistant(S)]],
  ["init이 둘", "invalid_stream", [init(S), init(S)]],
  ["결과가 둘", "invalid_stream", [...FINE, TAIL]],
  ["JSON이 아닌 줄", "invalid_stream", [init(S), "{"]],
  ["객체가 아닌 줄", "invalid_stream", [init(S), "[]"]],
])("곧바로 멈춘다: %s", (_, reason, events) => {
  expect(judge(events).halt).toBe(reason);
  // 뒤에 온 정상 결과로 뒤집히지 않는다.
  expect(judge([...events, result(S, "답")]).end).toEqual(stopped(reason));
});

test("입력과 출력의 상한은 꼭 맞는 수까지 받는다", () => {
  const usage = { input_tokens: 40, cache_creation_input_tokens: 30, cache_read_input_tokens: 30 };
  expect(judge([init(S), started(S, usage), ended(S, "end_turn", { output_tokens: 50 }), TAIL]).end.kind).toBe("answered");
});

const FORBIDDEN = { api_error: "request_forbidden", api_error_code: "request_forbidden" };
const rejected = { type: "rate_limit_event", session_id: S, rate_limit_info: { status: "rejected", resetsAt: 1_800_000_000 } };
test.each<[string, Failure, number | null, readonly object[]]>([
  ["한도", "rate_limit", 1_800_000_000, [init(S), rejected, ...apiError(S, "rate_limit", 429)]],
  ["풀리는 시각을 모르는 한도", "rate_limit", null, [init(S), ...apiError(S, "rate_limit", 429)]],
  ["결제", "billing", null, [init(S), ...apiError(S, "billing_error", 402)]],
  ["정책 거절", "request_forbidden", null, [init(S), ...apiError(S, "authentication_failed", 403, FORBIDDEN)]],
  ["로그인", "login_failed", null, [init(S), rejected, ...apiError(S, "authentication_failed", 401)]],
  ["서버 오류", "api_error", null, [init(S), ...apiError(S, "server_error", 500)]],
  ["턴의 상한", "execution_error", null, [init(S), result(S, undefined, { subtype: "error_max_turns", is_error: true })]],
])("API의 오류를 닫힌 이름으로 가른다: %s", (_, reason, resetsAt, events) => {
  expect(judge(events, false)).toEqual({ halt: null, end: stopped(reason, resetsAt) });
});

test("끝까지 오지 않은 흐름은 답이 아니다", () => {
  expect(judge([]).end).toEqual(stopped("no_init"));
  expect(judge(HEAD).end).toEqual(stopped("no_result"));
  expect(judge(FINE, false).end).toEqual(stopped("exit_nonzero"));
  // 응답이 시작된 적 없는 결과, 끝났다는 줄이 없는 결과, 글이 없는 결과.
  expect(judge([init(S), TAIL]).end).toEqual(stopped("usage_unknown"));
  expect(judge([init(S), started(S), TAIL]).end).toEqual(stopped("unfinished"));
  expect(judge([...HEAD, result(S, undefined)]).end).toEqual(stopped("unfinished"));
});

test.each(CREDITS_OFF)("추가 과금이 켜졌다는 표시가 아니면 어느 자리에 몇 번 와도 끝이 그대로다: %s", (_, info) => {
  const refused = [init(S), rejected, ...apiError(S, "rate_limit", 429)];
  for (const events of placed<object>(FINE, limitEvent(info, S))) expect(judge(events)).toEqual({ halt: null, end: { kind: "answered", text: "답" } });
  for (const events of placed<object>(refused, limitEvent(info, S))) expect(judge(events, false)).toEqual({ halt: null, end: stopped("rate_limit", 1_800_000_000) });
});

test.each(CREDITS_ON)("추가 과금이 켜져 있으면 답이 다 온 뒤에 알아도 버린다: %s", (_, info) => {
  for (const events of placed<object>(FINE, limitEvent(info, S))) expect(judge(events)).toEqual({ halt: "usage_credits", end: stopped("usage_credits") });
  // 뒤에 온 꺼짐 표시로 뒤집히지 않는다.
  expect(judge([init(S), limitEvent(info, S), limitEvent(CREDITS_OFF[0]![1], S), ...FINE.slice(1)]).end).toEqual(stopped("usage_credits"));
});
