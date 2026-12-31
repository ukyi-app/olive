import { expect, test } from "bun:test";
import { AuthorStream, parseOutput, type StreamEnd } from "../../src/author/claude-stream.ts";
import { AUTHOR_MODEL } from "../../src/author/model.ts";
import { ModelStream } from "../../src/diagnosis/model-stream.ts";
import { CREDITS_OFF, CREDITS_ON, limitEvent, placed } from "../claude/limit-infos.ts";
import { SESSION } from "./fake-claude.ts";
import FLOWS from "./fixtures/token-flows.json";
import { apiError, assistant, calls, init, OUTPUT, result } from "./stream-events.ts";

const S = "11111111-1111-4111-8111-111111111111";
const fresh = () => new AuthorStream({ model: AUTHOR_MODEL, version: "2.1.358", sessionId: S });
// 줄을 차례로 넣고 [곧바로 멈출 까닭, 끝]을 준다.
function judge(events: readonly (object | string)[], ok = true): { halt: StreamEnd | null; end: StreamEnd } {
  const stream = fresh();
  for (const event of events) stream.push(typeof event === "string" ? event : JSON.stringify(event));
  return { halt: stream.halt, end: stream.finish(ok) };
}
const mismatch = (what: string) => ({ kind: "mismatch", what });
const failed = (reason: string) => ({ kind: "failed", reason });

test("사용량은 도우미까지 더하고, 같은 응답의 여러 줄과 지어낸 오류 줄은 더 세지 않는다", () => {
  const stream = fresh();
  const main = { inputTokens: 10, cacheCreationInputTokens: 20, cacheReadInputTokens: 30, outputTokens: 40, thinkingTokens: 8 };
  const helper = { inputTokens: 1, cacheCreationInputTokens: 2, cacheReadInputTokens: 3, outputTokens: 4 };
  const totals = { usage: { input_tokens: 10, output_tokens: 40 }, modelUsage: { main, helper } };
  const lines = [init(S), assistant(S, { id: "a" }), assistant(S, { id: "a" }), assistant(S, { id: "b" }), ...apiError(S, "rate_limit", 429, totals)];
  for (const line of lines) stream.push(JSON.stringify(line));
  expect(stream.finish(false).kind).toBe("limited");
  expect(stream.usage()).toEqual({ used: 110, responses: 2, output: 44 });
});

test("사용량을 다 읽지 못해도 작성의 판정은 그대로이고 일부 모델만 합치지 않는다", () => {
  const main = { inputTokens: 1, cacheCreationInputTokens: 2, cacheReadInputTokens: 3, outputTokens: 4 };
  for (const modelUsage of [undefined, [], {}, { main, helper: null }, { main: { ...main, outputTokens: "4" } }, { main: { ...main, outputTokens: -1 } }]) {
    const stream = fresh();
    for (const line of [init(S), assistant(S, { id: "a" }), result(S, { modelUsage, usage: { input_tokens: 1, output_tokens: 4 } })]) stream.push(JSON.stringify(line));
    expect(stream.finish(true).kind).toBe("finished");
    expect(stream.usage()).toEqual({ used: null, responses: 1, output: null });
  }
  for (const cacheReadInputTokens of [undefined, -1, 0.1, "3", Number.MAX_SAFE_INTEGER]) {
    const stream = fresh();
    for (const line of [init(S), assistant(S), result(S, { modelUsage: { main, helper: { ...main, cacheReadInputTokens } } })]) stream.push(JSON.stringify(line));
    expect(stream.usage()).toEqual({ used: null, responses: null, output: 8 });
  }
  const cut = fresh();
  for (const line of [init(S), assistant(S, { id: "a" })]) cut.push(JSON.stringify(line));
  expect(cut.usage()).toBeNull();
});

test("도구 넷을 쓰고 출력을 내면 끝남이다", () => {
  const tools = ["Bash", "Read", "Edit", "Write", "StructuredOutput"].map((name) => calls(S, name));
  expect(judge([init(S), ...tools, { type: "user", session_id: S }, { type: "rate_limit_event", session_id: S, rate_limit_info: { status: "allowed" } }, result(S)])).toEqual({ halt: null, end: { kind: "finished", output: OUTPUT as never } });
});

const drifts: readonly [string, object][] = [
  ["tools", { tools: ["Bash", "Edit", "Read", "StructuredOutput"] }],
  ["tools", { tools: ["Bash", "Edit", "Read", "StructuredOutput", "Write", "WebFetch"] }],
  ["tools", { tools: ["Bash", "Edit", "Read", "Write", "WebFetch"] }],
  ["tools", { tools: undefined }],
  ["permission_mode", { permissionMode: "bypassPermissions" }],
  ["permission_mode", { permissionMode: "acceptEdits" }],
  ["permission_mode", { permissionMode: undefined }],
  ["sandbox", { sandbox_enabled: false }],
  ["sandbox", { sandbox_enabled: undefined }],
  ["mcp", { mcp_servers: [{ name: "x", status: "connected" }] }],
  ["skills", { skills: ["x"] }],
  ["plugins", { plugins: [{ name: "x" }] }],
  ["plugins", { plugins: undefined }],
  ["model", { model: "claude-sonnet-5-6" }],
  ["credential_source", { apiKeySource: "ANTHROPIC_API_KEY" }],
  ["version", { claude_code_version: "2.1.359" }],
  ["session", { session_id: "22222222-2222-4222-8222-222222222222" }],
];
for (const [what, change] of drifts) {
  test(`첫 줄이 다르면 곧바로 멈춘다: ${what} ${JSON.stringify(change)}`, () => {
    // 뒤에 정상 결과가 와도 뒤집히지 않는다.
    expect(judge([init(S, change), result(S)])).toEqual({ halt: mismatch(what) as never, end: mismatch(what) as never });
  });
}

const halts: readonly [string, readonly (object | string)[], object][] = [
  ["훅이 init 앞에 돌았다", [{ type: "system", subtype: "hook_started" }], mismatch("hooks")],
  ["정한 도구 밖을 불렀다", [init(S), calls(S, "WebFetch")], mismatch("tool_use")],
  ["서버 도구를 불렀다", [init(S), calls(S, "web_search", "server_tool_use")], mismatch("tool_use")],
  ["다른 모델이 답했다", [init(S), assistant(S, { model: "claude-sonnet-5-6" })], mismatch("model")],
  ["다른 모델로 넘어갔다(거절 뒤)", [init(S), { type: "system", subtype: "model_refusal_fallback", session_id: S }], mismatch("model_switched")],
  ["다른 모델로 넘어갔다", [init(S), { type: "system", subtype: "model_fallback", session_id: S }], mismatch("model_switched")],
  ["다른 세션의 줄", [init(S), assistant("22222222-2222-4222-8222-222222222222")], mismatch("session")],
  ["세션이 없는 결과", [init(S), result(S, { session_id: undefined })], mismatch("session")],
  ["init 앞의 모델 줄", [assistant(S)], failed("invalid_stream")],
  ["init이 둘", [init(S), init(S)], failed("invalid_stream")],
  ["init 앞의 다른 세션 결과", [result("22222222-2222-4222-8222-222222222222"), init(S)], failed("invalid_stream")],
  ["init 앞의 세션 없는 결과", [result(S, { session_id: undefined }), init(S)], failed("invalid_stream")],
  ["결과가 둘", [init(S), result(S), result(S)], failed("invalid_stream")],
  // 앞의 출력을 누가 썼는지는 그 앞의 줄만 말한다.
  ["결과 뒤에야 온 모델의 줄", [init(S), result(S), assistant(S)], failed("invalid_stream")],
  ["모델의 줄과 결과 뒤에 이어진 턴", [init(S), assistant(S), result(S), { type: "user", session_id: S }], failed("invalid_stream")],
  ["JSON이 아닌 줄", [init(S), "Error: x"], failed("invalid_stream")],
  ["객체가 아닌 줄", ["[]"], failed("invalid_stream")],
];
for (const [name, events, end] of halts) {
  test(`곧바로 멈춘다: ${name}`, () => {
    expect(judge(events)).toEqual({ halt: end as never, end: end as never });
  });
}

test("출력 도구로 끝난 결과는 끝남이다: 실제 2.1.358은 stop_reason에 tool_use를 적는다", () => {
  expect(judge([init(S), calls(S, "StructuredOutput"), result(S, { stop_reason: "tool_use", terminal_reason: "completed" })]).end.kind).toBe("finished");
});

test("날짜가 붙은 모델 이름은 같은 모델이고, 다른 꼬리는 아니다", () => {
  expect(judge([init(S), assistant(S, { model: `${AUTHOR_MODEL}-20261001` }), result(S)]).end.kind).toBe("finished");
  expect(judge([init(S), assistant(S, { model: `${AUTHOR_MODEL}-fast` }), result(S)]).end).toEqual(mismatch("model") as never);
});

// 실제 2.1.358이 상태 코드마다 낸 종류다.
const failures: readonly [string, readonly object[], object][] = [
  ["429", apiError(S, "rate_limit", 429), { kind: "limited", cause: "rate_limit", resetsAt: null }],
  ["429, 구독 한도", apiError(S, "rate_limit", 429, { api_error: "usage_limit_reached" }), { kind: "limited", cause: "rate_limit", resetsAt: null }],
  ["402", apiError(S, "unknown", 402), { kind: "limited", cause: "billing", resetsAt: null }],
  ["400, 잔액 부족", apiError(S, "billing_error", 400), { kind: "limited", cause: "billing", resetsAt: null }],
  ["401", apiError(S, "authentication_failed", 401), { kind: "login_failed" }],
  // 중계의 정책 거절도 이 꼴이다. 자격은 멀쩡할 수 있다.
  ["403, 정책 거절", apiError(S, "authentication_failed", 403, { api_error: "request_forbidden" }), failed("api_error")],
  ["529", apiError(S, "server_error", 529), failed("api_error")],
  ["이름에 credit이 든 credential", apiError(S, "invalid_request", 400, { api_error: "invalid_credential" }), failed("api_error")],
  ["거절", [{ type: "system", subtype: "model_refusal_no_fallback", session_id: S }, assistant(S, { model: "<synthetic>", stop_reason: "refusal" }, { error: "invalid_request" }), result(S, { is_error: true, stop_reason: "refusal", structured_output: undefined })], { kind: "refused" }],
  ["출력 없이 성공으로 끝난 거절", [result(S, { stop_reason: "refusal", structured_output: undefined })], { kind: "refused" }],
  ["출력을 낸 뒤의 거절", [calls(S, "StructuredOutput"), result(S, { stop_reason: "refusal" })], { kind: "refused" }],
  ["성공으로 끝났지만 한도를 적은 결과", [calls(S, "StructuredOutput"), result(S, { api_error_status: 429 })], { kind: "limited", cause: "rate_limit", resetsAt: null }],
  ["성공으로 끝났지만 오류의 이름만 적은 결과", [calls(S, "StructuredOutput"), result(S, { api_error: "overloaded" })], failed("api_error")],
  ["성공으로 끝났지만 안전 거절을 적은 결과", [calls(S, "StructuredOutput"), result(S, { api_error: "safety_monitor_blocked" })], { kind: "refused" }],
  ["출력을 낸 뒤의 출력 상한", [calls(S, "StructuredOutput"), result(S, { stop_reason: "max_tokens" })], failed("invalid_output")],
  ["성공으로 끝났지만 오류의 종류만 적은 결과", [calls(S, "StructuredOutput"), result(S, { api_error_type: "invalid_request_error" })], failed("api_error")],
  ["성공으로 끝났지만 중단을 적은 결과", [calls(S, "StructuredOutput"), result(S, { terminal_reason: "aborted_streaming" })], failed("execution_error")],
  ["어떻게 끝났는지 적지 않은 결과", [calls(S, "StructuredOutput"), result(S, { terminal_reason: undefined })], failed("execution_error")],
  ["모델이 스스로 끝내지 않은 출력", [calls(S, "StructuredOutput"), result(S, { stop_reason: "pause_turn" })], failed("invalid_output")],
  ["정한 틀과 다르다고 API가 적은 출력", [calls(S, "StructuredOutput"), result(S, { stop_reason: "schema_enforcement_failed" })], failed("invalid_output")],
  ["끝난 까닭이 없는 출력", [calls(S, "StructuredOutput"), result(S, { stop_reason: null })], failed("invalid_output")],
  ["모델의 줄이 없는 출력", [result(S)], mismatch("model")],
  ["지어낸 줄뿐인 출력", [assistant(S, { model: "<synthetic>" }), result(S)], mismatch("model")],
  ["턴 안의 오류", [result(S, { is_error: true, subtype: "error_during_execution", structured_output: undefined })], failed("execution_error")],
  ["결과 없음", [], failed("no_result")],
  ["출력 없음", [result(S, { structured_output: undefined })], failed("invalid_output")],
  ["틀린 출력", [result(S, { structured_output: { ...OUTPUT, extra: 1 } })], failed("invalid_output")],
];
for (const [name, events, end] of failures) {
  test(`끝난 까닭: ${name}`, () => {
    const ok = (events.at(-1) as { is_error?: boolean } | undefined)?.is_error === false;
    expect(judge([init(S), ...events], ok)).toEqual({ halt: null, end: end as never });
  });
}

test("성공한 결과라도 0이 아닌 값으로 끝나면 끝남이 아니다", () => {
  expect(judge([init(S), result(S)], false).end).toEqual(failed("exit_nonzero") as never);
});

test("init 없이 끝나면 샌드박스를 세우지 못한 끝까지 no_init이다", () => {
  expect(judge([], false)).toEqual({ halt: null, end: failed("no_init") as never });
  // socat이 없을 때 실제로 나온 한 줄.
  expect(judge([{ type: "result", subtype: "error_during_execution", is_error: true, session_id: S, errors: ["Sandbox required but unavailable"] }], false)).toEqual({ halt: null, end: failed("no_init") as never });
});

test("풀리는 시각은 막혔다는 마지막 줄의 것만 쓴다", () => {
  const seen = (...limits: object[]) => judge([init(S), ...limits.map((rate_limit_info) => ({ type: "rate_limit_event", session_id: S, rate_limit_info })), ...apiError(S, "rate_limit", 429)], false).end;
  const at = (status: string, resetsAt: unknown) => seen({ status, resetsAt });
  expect(at("rejected", 1_900_000_000)).toEqual({ kind: "limited", cause: "rate_limit", resetsAt: 1_900_000_000 });
  for (const [status, resetsAt] of [["allowed", 1_900_000_000], ["rejected", "1900000000"], ["rejected", -1]] as const) expect(at(status, resetsAt)).toEqual({ kind: "limited", cause: "rate_limit", resetsAt: null });
  const first = { status: "rejected", resetsAt: 1_900_000_000 };
  expect(seen(first, { status: "rejected" })).toEqual({ kind: "limited", cause: "rate_limit", resetsAt: null });
  expect(seen(first, { status: "rejected", resetsAt: 1_900_000_300 })).toEqual({ kind: "limited", cause: "rate_limit", resetsAt: 1_900_000_300 });
  expect(seen(first, { status: "allowed_warning", resetsAt: 1_900_000_300 })).toEqual({ kind: "limited", cause: "rate_limit", resetsAt: 1_900_000_000 });
});

test("풀리는 시각은 거절된 창 가운데 가장 늦은 것이고, 하나라도 모르면 모른다", () => {
  const [EARLY, LATE] = [1_900_000_000, 1_900_400_000];
  const seen = (...limits: object[]) => {
    const { end } = judge([init(S), ...limits.map((info) => limitEvent(info, S)), ...apiError(S, "rate_limit", 429)], false);
    return end.kind === "limited" ? end.resetsAt : end;
  };
  const info = (resetsAt: number, five_hour: object, seven_day: object) => ({ status: "rejected", resetsAt, rateLimitType: "five_hour", unifiedWindows: { five_hour, seven_day } });
  const at = (status: string, resetsAt?: unknown) => ({ status, resetsAt });
  const both = info(EARLY, at("rejected", EARLY), at("rejected", LATE));
  expect(seen(both)).toBe(LATE);
  for (const weekly of [EARLY, LATE]) expect([weekly, seen(info(LATE, at("rejected", EARLY), at("rejected", weekly)))]).toEqual([weekly, LATE]);
  for (const status of ["allowed", "allowed_warning"]) expect([status, seen(info(EARLY, at("rejected", EARLY), at(status, LATE)))]).toEqual([status, EARLY]);
  for (const resetsAt of [undefined, String(LATE), 0]) expect([resetsAt, seen(info(EARLY, at("rejected", EARLY), at("rejected", resetsAt)))]).toEqual([resetsAt, null]);
  // 뒤의 거절이 앞의 것을 대신하고, 거절이 아닌 줄은 대신하지 않는다.
  expect(seen(both, info(EARLY, at("rejected", EARLY), at("allowed", LATE)))).toBe(EARLY);
  for (const status of ["allowed", "allowed_warning"]) expect([status, seen(both, { ...both, status, unifiedWindows: { five_hour: at(status, EARLY + 60) } })]).toEqual([status, LATE]);
});

// 진단이 같은 상태 코드를 가르는 규칙과 갈라지면 실패한다.
test("상태 코드의 뜻이 진단의 판정과 같다", () => {
  const same: Record<string, string> = { login_failed: "model_refused", limited: "model_limited", failed: "model_unavailable" };
  for (const status of [401, 403, 429, 500, 529]) {
    const diagnosis = new ModelStream({ tokens: 1_000, outputTokens: 1_000, memoOutputTokens: 100 });
    diagnosis.push({ type: "result", subtype: "success", is_error: true, api_error_status: status });
    expect(same[judge([init(S), ...apiError(S, "unknown", status)], false).end.kind], String(status)).toBe(String(diagnosis.failure));
  }
});

test("출력: 묻는 끝에는 질문과 선택지 2~4개가 있어야 하고, 그 밖의 끝에는 질문이 없어야 한다", () => {
  const ask = { ...OUTPUT, status: "needs_input", question: "어느 쪽?", options: ["가", "나"] };
  expect(parseOutput(ask)).toMatchObject({ status: "needs_input", options: ["가", "나"] });
  for (const options of [[], ["가"], ["가", "나", "다", "라", "마"], ["가", " "], ["가", 1], ["가", "가"], ["가", "가 "], ["가", "나".repeat(101)]]) expect(parseOutput({ ...ask, options })).toBeNull();
  expect(parseOutput({ ...ask, options: ["가", "나".repeat(100)] })).toMatchObject({ options: ["가", "나".repeat(100)] });
  expect(parseOutput({ ...ask, question: " " })).toBeNull();
  // 결과에 적을 때 빈칸이 되거나 눈에 보이지 않는 글자뿐이거나, 그런 글자만 다르다.
  for (const change of [{ question: "\u202e" }, { question: "\u200b" }, { options: ["가", "\u2028"] }, { options: ["줄 바꿈", "줄\n바꿈"] }, { options: ["가", "\u202e가"] }, { options: ["가", "가\u200b"] }]) expect([change, parseOutput({ ...ask, ...change })]).toEqual([change, null]);
  // 원문은 그대로 둔다: 비밀 검사는 고치지 않은 글을 본다.
  expect(parseOutput({ ...ask, question: "어느\n쪽?\u202e" })).toMatchObject({ question: "어느\n쪽?\u202e" });
  expect(parseOutput({ ...OUTPUT, question: "남은 질문" })).toBeNull();
  expect(parseOutput({ ...OUTPUT, options: ["버린다"] })).toMatchObject({ options: [] });
});

test("출력: 칸이 틀리면 받지 않고, 선택지 밖에서 길이와 개수만 넘치면 자른다", () => {
  const { risks: _, ...short } = OUTPUT;
  for (const bad of [null, [], short, { ...OUTPUT, status: "done" }, { ...OUTPUT, summary: 1 }, { ...OUTPUT, checks: {} }, { ...OUTPUT, checks: [{ text: "가", path: "" }] }]) expect(parseOutput(bad)).toBeNull();
  const note = { text: "나".repeat(400), path: "a", line: -1 };
  const cut = parseOutput({ ...OUTPUT, summary: "😀".repeat(1_600), checks: [{ ...note, text: " " }, ...Array(12).fill(note)] })!;
  expect([[...cut.summary].length, cut.summary.isWellFormed(), cut.checks.length, cut.checks[0]!.text.length, cut.checks[0]!.line]).toEqual([1_500, true, 10, 300, 0]);
});

// 진짜 Claude Code 2.1.358이 가짜 API 앞에서 낸 흐름에서 판정에 쓰는 줄과 칸만 남겼다. 수는 가짜 API가 지어낸 것이다. 판을 올리면 다시 옮긴다.
type Flow = keyof typeof FLOWS;
const linesOf = (events: readonly object[]) => events.map((event) => JSON.stringify(event).replaceAll(SESSION, S).replaceAll("{MODEL}", AUTHOR_MODEL));
// 상한 아래에서 줄을 멈출 때까지 넣는다. at은 멈춘 줄의 차례이고 끝까지 갔으면 null이다.
function flow(name: Flow, stopTokens: number | null) {
  const stream = new AuthorStream({ model: AUTHOR_MODEL, version: "2.1.358", sessionId: S }, stopTokens);
  const lines = linesOf(FLOWS[name]);
  const at = lines.findIndex((line) => (stream.push(line), stream.halt !== null));
  return { at: at < 0 ? null : at, halt: stream.halt, usage: stream.usage(), end: stream.finish(true) };
}
const HUGE = Number.MAX_SAFE_INTEGER;

test("도는 동안 센 입력이 마지막 결과의 입력과 같다: 보통 흐름, 한 응답에서 도구 둘을 부른 흐름, 출력 도구의 부름에서 끝난 흐름", () => {
  const seen = (["plain", "parallel", "output_last"] as const).map((name) => flow(name, HUGE).usage);
  expect(seen).toEqual([
    { used: 83_177, responses: 7, output: 5_439, counted: 77_738 },
    { used: 58_441, responses: 5, output: 3_885, counted: 54_556 },
    { used: 83_177, responses: 7, output: 5_439, counted: 77_738 },
  ]);
});

// 마지막 결과의 입력을 more만큼 늘린 흐름. before는 그 줄을 넣기 직전에 센 입력이고, gap은 결과의 입력에서 센 입력을 뺀 값이다.
function tally(name: Flow, more: number) {
  const events = structuredClone(FLOWS[name]) as object[];
  const { modelUsage } = events.at(-1) as { modelUsage: Record<string, { inputTokens: number }> };
  modelUsage["{MODEL}"]!.inputTokens += more;
  const stream = new AuthorStream({ model: AUTHOR_MODEL, version: "2.1.358", sessionId: S }, HUGE);
  const lines = linesOf(events);
  for (const line of lines.slice(0, -1)) stream.push(line);
  const before = stream.usage()!.counted!;
  stream.push(lines.at(-1)!);
  const { used, output, counted } = stream.usage()!;
  return { before, counted, gap: used! - output! - before };
}

test.each([["plain", 77_738], ["parallel", 54_556], ["output_last", 77_738]] as const)("센 입력은 마지막 결과를 보기 전에 정해지고, 결과의 입력이 다르면 그 차이가 드러난다: %s", (name, before) => {
  expect(tally(name, 0)).toEqual({ before, counted: before, gap: 0 });
  expect(tally(name, 1)).toEqual({ before, counted: before, gap: 1 });
});

test("상한이 없으면 얼마를 쓰든 멈추지 않고, 센 수를 싣지 않는다", () => {
  expect(flow("parallel", null)).toMatchObject({ at: null, halt: null, end: { kind: "finished" } });
  expect(flow("parallel", null).usage).toEqual({ used: 58_441, responses: 5, output: 3_885 });
});

test("넘은 응답이 작업 도구를 부른 줄에서 멈춘다. 같으면 멈추지 않고, 출력 도구를 부른 응답은 넘어도 끝까지 둔다", () => {
  const stopped = (at: number, counted: number, responses: number) => ({ at, halt: failed("token_limit"), usage: { used: counted, responses, output: null, counted }, end: failed("token_limit") }) as never;
  // 응답마다의 누적: 8765, 17666, 29665, 42038, 54556. 마지막이 출력 도구다.
  expect(flow("parallel", 1)).toEqual(stopped(1, 8_765, 1));
  expect(flow("parallel", 8_764)).toEqual(stopped(1, 8_765, 1));
  expect(flow("parallel", 8_765)).toEqual(stopped(4, 17_666, 2));
  expect(flow("parallel", 42_037)).toEqual(stopped(12, 42_038, 4));
  expect(flow("parallel", 42_038)).toMatchObject({ at: null, usage: { counted: 54_556 }, end: { kind: "finished" } });
});

const spent = (id: string | undefined, name: string | null, usage: unknown = { input_tokens: 30, cache_creation_input_tokens: 20, cache_read_input_tokens: 10, output_tokens: 1 }) =>
  assistant(S, { id, usage, ...(name === null ? {} : { content: [{ type: "tool_use", id: `${id}-${name}`, name, input: {} }] }) });
const answered = (id: string, is_error?: boolean) => ({ type: "user", session_id: S, message: { content: [{ type: "tool_result", tool_use_id: id, is_error }] } });
function limited(stopTokens: number | null, events: readonly object[]) {
  const stream = new AuthorStream({ model: AUTHOR_MODEL, version: "2.1.358", sessionId: S }, stopTokens);
  const at = [init(S), ...events].findIndex((event) => (stream.push(JSON.stringify(event)), stream.halt !== null));
  return [at, stream.halt === null ? null : (stream.halt as { reason?: string }).reason];
}
const HALTS: readonly [string, readonly object[], number, string | null][] = [
  ["글만 있는 줄에서는 멈추지 않고 같은 응답의 도구에서 멈춘다", [spent("a", null), spent("a", "Edit")], 2, "token_limit"],
  ["출력 도구 뒤에 같은 응답이 작업 도구를 불러도 둔다", [spent("a", "StructuredOutput"), spent("a", "Edit")], -1, null],
  ["작업 도구가 먼저면 출력 도구를 보기 전에 멈춘다", [spent("a", "Edit"), spent("a", "StructuredOutput")], 1, "token_limit"],
  ["출력한 응답이 둘이어도 앞 응답의 작업 도구를 둔다", [spent("a", "StructuredOutput"), spent("b", "StructuredOutput"), spent("a", "Edit")], -1, null],
  ["출력 뒤에 말만 더한 응답은 둔다", [spent("a", "StructuredOutput"), answered("a-StructuredOutput"), spent("b", null)], -1, null],
  ["출력 도구가 거절되면 새 응답을 열기 전에 멈춘다", [spent("a", "StructuredOutput"), answered("a-StructuredOutput", true)], 2, "token_limit"],
  ["넘은 뒤에 다시 일하면 멈춘다", [spent("a", "StructuredOutput"), answered("a-StructuredOutput"), spent("b", "Bash")], 3, "token_limit"],
];
test.each(HALTS)("토큰 상한: %s", (_, events, at, reason) => {
  expect(limited(50, events)).toEqual([at, reason]);
  expect(limited(null, events)).toEqual([-1, null]);
});

test("넘지 않았으면 실패한 작업 도구와 거절된 출력 도구에서 멈추지 않는다", () => {
  expect(limited(180, [spent("a", "Bash"), answered("a-Bash", true), spent("b", "StructuredOutput"), answered("b-StructuredOutput", true), spent("c", "StructuredOutput")])).toEqual([-1, null]);
});

test("입력을 셀 수 없는 응답이 작업 도구를 부르면 상한이 있을 때만 멈추고, 출력 도구를 불렀으면 둔다", () => {
  const good = { input_tokens: 1, cache_creation_input_tokens: 1, cache_read_input_tokens: 1 };
  for (const usage of [undefined, null, [], {}, { ...good, input_tokens: "1" }, { ...good, cache_creation_input_tokens: -1 }, { ...good, cache_read_input_tokens: undefined }, { ...good, cache_read_input_tokens: 0.5 }]) {
    const line = (name: string) => spent("a", name, usage ?? null);
    expect([usage, limited(HUGE, [line("Bash")])]).toEqual([usage, [1, "usage_unknown"]]);
    expect([usage, limited(HUGE, [line("StructuredOutput")]), limited(null, [line("Bash")])]).toEqual([usage, [-1, null], [-1, null]]);
  }
  expect(limited(HUGE, [spent(undefined, "Bash")])).toEqual([1, "usage_unknown"]);
  // 뒤의 응답을 세더라도 앞의 것을 모르면 합도 모른다.
  expect(limited(HUGE, [spent("a", null, {}), spent("b", "Bash")])).toEqual([2, "usage_unknown"]);
});

const WORKED = [init(S), calls(S, "Edit"), assistant(S), result(S)];
test.each(CREDITS_OFF)("추가 과금이 켜졌다는 표시가 아니면 어느 자리에 몇 번 와도 끝이 그대로다: %s", (_, info) => {
  const refused = [init(S), limitEvent({ status: "rejected", resetsAt: 1_800_000_000 }, S), ...apiError(S, "rate_limit", 429)];
  for (const events of placed<object>(WORKED, limitEvent(info, S))) expect(judge(events)).toEqual({ halt: null, end: { kind: "finished", output: OUTPUT as never } });
  for (const events of placed<object>(refused, limitEvent(info, S))) expect(judge(events, false)).toEqual({ halt: null, end: { kind: "limited", cause: "rate_limit", resetsAt: 1_800_000_000 } });
});

test.each(CREDITS_ON)("추가 과금이 켜져 있으면 출력이 다 온 뒤에 알아도 버린다: %s", (_, info) => {
  const end = failed("usage_credits") as never;
  for (const events of placed<object>(WORKED, limitEvent(info, S))) expect(judge(events)).toEqual({ halt: end, end });
  expect(judge([init(S), limitEvent(info, S), limitEvent(CREDITS_OFF[0]![1], S), ...WORKED.slice(1)]).end).toEqual(end);
});
