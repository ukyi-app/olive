import { expect, test } from "bun:test";
import { causeOf, ReviewStream, type StreamEnd } from "../../src/reviewer/codex-events.ts";
import { RESULT_MAX_BYTES } from "../../src/reviewer/instructions.ts";

const OPEN = [{ type: "thread.started", thread_id: "t" }, { type: "turn.started" }];
const DONE = { type: "turn.completed", usage: {} };
const item = (value: object, type = "item.completed") => ({ type, item: { id: "item_0", ...value } });
const answer = (text: string, phase = "final_answer") => item({ type: "agent_message", text, phase });

function end(events: readonly unknown[], exitedCleanly = true): StreamEnd | { kind: "finished"; text: string } {
  const stream = new ReviewStream();
  for (const event of events) stream.push(typeof event === "string" ? event : JSON.stringify(event));
  const result = stream.finish(exitedCleanly);
  return result.kind === "finished" ? { kind: "finished", text: new TextDecoder().decode(result.answer) } : result;
}
const failed = (reason: string) => ({ kind: "failed", reason }) as StreamEnd;

test("reviewer Codex 이벤트: 끝난 턴의 마지막 답만 받고, 생각과 경고와 도중의 말은 답이 아니다", () => {
  const warning = item({ type: "error", message: "x", severity: "warning" });
  expect(end([OPEN[0], warning, OPEN[1], item({ type: "reasoning", text: "생각" }), answer("앞"), answer("뒤"), answer("보는 중", "commentary"), DONE])).toEqual({ kind: "finished", text: "뒤" });
  // phase가 없는 답도 답이다.
  expect(end([...OPEN, item({ type: "agent_message", text: "답" }), DONE])).toEqual({ kind: "finished", text: "답" });
});

test("reviewer Codex 이벤트: 부분 답은 답이 아니고, 모르는 단계의 말은 버린다", () => {
  expect(end([...OPEN, answer("부분", "partial_answer"), DONE])).toEqual(failed("no_answer"));
  expect(end([...OPEN, answer("답"), answer("부분", "partial_answer"), DONE])).toEqual({ kind: "finished", text: "답" });
  for (const phase of ["새_단계", "", null, 1]) {
    for (const type of ["item.started", "item.completed"]) expect([phase, type, end([...OPEN, item({ type: "agent_message", text: "부분", phase }, type), answer("답"), DONE])]).toEqual([phase, type, failed("invalid_stream")]);
  }
});

test("reviewer Codex 이벤트: 턴 밖의 생각과 답, 턴이 끝난 뒤의 경고는 버린다", () => {
  const thought = item({ type: "reasoning", text: "생각" });
  const warning = item({ type: "error", message: "x", severity: "warning" });
  for (const events of [
    [OPEN[0], thought, OPEN[1], answer("답"), DONE],
    [...OPEN, answer("답"), DONE, thought],
    [...OPEN, answer("답"), DONE, answer("뒤")],
    [...OPEN, answer("답"), DONE, warning],
  ]) expect([events, end(events)]).toEqual([events, failed("invalid_stream")]);
  expect(end([...OPEN, answer("답"), DONE, item({ type: "tool_call" })])).toEqual(failed("tool_attempted"));
});

test("reviewer Codex 이벤트: 확인한 한도는 앞의 일반 오류보다 앞서고, 뒤의 일반 오류에 덮이지 않는다", () => {
  const quota = "Quota exceeded. Check your plan and billing details.";
  const usage = { kind: "limited", cause: "usage_limit" } as const;
  const error = (message: string) => ({ type: "error", message });
  const turnFailed = (message: string) => ({ type: "turn.failed", error: { message } });
  for (const events of [
    [...OPEN, error("first"), turnFailed(quota)],
    [...OPEN, error("first"), error(quota), turnFailed("first")],
    [...OPEN, error(quota), turnFailed("first")],
  ]) expect([events, end(events, false)]).toEqual([events, usage]);
  // 한도가 아니면 먼저 온 까닭이 남는다.
  expect(end([...OPEN, error("stream disconnected before completion: x"), turnFailed("first")], false)).toEqual(failed("disconnected"));
});

test("reviewer Codex 이벤트: 답이 없거나 상한을 넘으면 다른 이름으로 버린다", () => {
  expect(end([...OPEN, DONE])).toEqual(failed("no_answer"));
  expect(end([...OPEN, answer("보는 중", "commentary"), DONE])).toEqual(failed("no_answer"));
  expect(end([...OPEN, answer(" \n"), DONE])).toEqual(failed("no_answer"));
  expect(end([...OPEN, answer("a".repeat(RESULT_MAX_BYTES)), DONE]).kind).toBe("finished");
  // 글자 수가 아니라 바이트로 센다.
  expect(end([...OPEN, answer("가".repeat(RESULT_MAX_BYTES / 2)), DONE])).toEqual(failed("answer_too_long"));
});

test("reviewer Codex 이벤트: 도구의 흔적은 시작만 보여도, 처음 보는 종류여도 뒤의 답까지 버린다", () => {
  for (const type of ["tool_call", "command_execution", "file_change", "mcp_tool_call", "web_search", "collab_tool_call", "todo_list", "function_call_output", "hook_prompt", "새로_생긴_도구"]) {
    for (const kind of ["item.started", "item.updated", "item.completed"]) expect([type, kind, end([...OPEN, item({ type }, kind), answer("답"), DONE])]).toEqual([type, kind, failed("tool_attempted")]);
  }
});

test("reviewer Codex 이벤트: 서버가 모델을 바꾸면 버린다", () => {
  expect(end([...OPEN, item({ type: "error", message: "model rerouted: a -> b (HighRiskCyberActivity)" }), answer("답"), DONE])).toEqual(failed("model_rerouted"));
  expect(end([...OPEN, item({ type: "error", message: "모르는 오류" }), answer("답"), DONE])).toEqual(failed("invalid_stream"));
});

test("reviewer Codex 이벤트: 오류 뒤의 답, 0이 아닌 종료 코드, 끝나지 않은 턴은 답으로 받지 않는다", () => {
  const error = { type: "error", message: "stream disconnected before completion: x" };
  expect(end([...OPEN, error, answer("답"), DONE])).toEqual(failed("disconnected"));
  expect(end([...OPEN, answer("절반"), { type: "turn.failed", error: { message: "stream disconnected before completion: x" } }], false)).toEqual(failed("disconnected"));
  expect(end([...OPEN, answer("답"), DONE], false)).toEqual(failed("exit_nonzero"));
  expect(end([], false)).toEqual(failed("exit_nonzero"));
  expect(end([...OPEN, answer("답")])).toEqual(failed("invalid_stream"));
  expect(end([])).toEqual(failed("invalid_stream"));
});

test("reviewer Codex 이벤트: 모르는 줄과 어긋난 차례는 버린다", () => {
  for (const events of [
    [...OPEN, "{", answer("답"), DONE],
    [...OPEN, "[]", answer("답"), DONE],
    [...OPEN, { type: "새 이벤트" }, answer("답"), DONE],
    [...OPEN, { type: "item.completed" }, answer("답"), DONE],
    [...OPEN, item({}), answer("답"), DONE],
    [...OPEN, item({ type: "agent_message", text: 1 }), answer("답"), DONE],
    [OPEN[1], answer("답"), DONE],
    [OPEN[0], answer("답"), OPEN[1], DONE],
    [...OPEN, answer("답"), DONE, DONE],
    [...OPEN, answer("답"), DONE, OPEN[1]],
  ]) expect([events, end(events)]).toEqual([events, failed("invalid_stream")]);
});

// 왼쪽은 실제 0.180.0을 가짜 서버에 붙여 받은 글이다(codex-measure.ts). 주소와 시각만 줄였다.
test("reviewer Codex 이벤트: 실제로 받은 오류의 글이 정한 이름으로 갈린다", () => {
  const usage = { kind: "limited", cause: "usage_limit" } as const;
  const rate = { kind: "limited", cause: "rate_limit" } as const;
  for (const [message, expected] of [
    ["You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at 1:00 AM.", usage],
    ["Quota exceeded. Check your plan and billing details.", usage],
    ["You've reached your spend limit. Contact your administrator for more access.", usage],
    ["Your API key has reached its spend limit.", usage],
    ["Your API project has reached its spend limit.", usage],
    ["Your API organization has reached its spend limit.", usage],
    ["exceeded retry limit, last status: 429 Too Many Requests. Try again later. If this keeps happening, check your provider's rate limits.", rate],
    ["rate limit exceeded: Rate limit reached for x. Please try again in 1s.", rate],
    ["To use Codex with your ChatGPT plan, upgrade to Plus: https://chatgpt.com/explore/plus.", { kind: "limited", cause: "not_in_plan" }],
    ["unexpected status 401 Unauthorized: x, url: http://127.0.0.1:1/backend-api/codex/responses", { kind: "login_failed" }],
    ['unexpected status 403 Forbidden: {"detail":"Forbidden"}, url: http://127.0.0.1:1/backend-api/codex/responses', failed("access_denied")],
    ["Selected model is at capacity. Please try a different model.", failed("overloaded")],
    ["We’re currently experiencing high demand, which may cause temporary errors.", failed("server_error")],
    ["stream disconnected before completion: stream closed before response.completed", failed("disconnected")],
    ["Connection failed: error sending request", failed("disconnected")],
    ["Incomplete response returned, reason: max_output_tokens", failed("answer_incomplete")],
    ["Codex ran out of room in the model's context window. Start a new thread or clear earlier history before retrying.", failed("context_exceeded")],
    // 서버가 넣은 글이 가운데에 한도의 글을 담아도 한도로 읽지 않는다.
    ["정책의 글: You’ve hit your usage limit", failed("turn_failed")],
    ["", failed("turn_failed")],
  ] as const) {
    expect([message, causeOf(message)]).toEqual([message, expected]);
    expect([message, end([...OPEN, { type: "error", message }, { type: "turn.failed", error: { message } }], false)]).toEqual([message, expected]);
    expect([message, end([...OPEN, { type: "turn.failed", error: { message } }], false)]).toEqual([message, expected]);
  }
});
