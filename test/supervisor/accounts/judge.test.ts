import { describe, expect, test } from "bun:test";
import { SYNTHETIC_MODEL as STREAM_SYNTHETIC_MODEL } from "../../../src/author/claude-stream.ts";
import { STOP_FAILURE_ERRORS } from "../../../src/contract/v1/index.ts";
import { type FailureSignal, judgeFailure, SYNTHETIC_MODEL, type Verdict } from "../../../src/supervisor/accounts/judge.ts";

type Json = Record<string, unknown>;
// 비식별 표본의 칸. 시각은 지어낸 값이다.
const RESET = 1_900_000_000;
const WINDOWS = { five_hour: { status: "allowed_warning", resetsAt: RESET + 900 }, seven_day: { status: "rejected", resetsAt: RESET } };
const rejected = (over: Json = {}) => ({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: RESET, rateLimitType: "seven_day", overageStatus: "rejected", unifiedWindows: WINDOWS, ...over } });
const failed = (over: Json) => ({ type: "result", subtype: "success", is_error: true, terminal_reason: "api_error", ...over });
const synthetic = (over: Json) => ({ type: "assistant", message: { model: "<synthetic>" }, is_api_error_message: true, ...over });
const headless = (last: unknown, assistant: unknown = null, rateLimit: unknown = null, exit: "running" | "ok" | "failed" = "failed"): FailureSignal => ({ tool: "headless", exit, last, assistant, rateLimit });

const WEEKLY = {
  assistant: synthetic({ error: "rate_limit", api_error_status: 429, api_error: "usage_limit_reached", api_error_type: "rate_limit_error" }) as Json,
  result: failed({ api_error_status: 429, api_error: "usage_limit_reached" }) as Json,
};
const BAD_KEY = {
  assistant: synthetic({ error: "authentication_failed", api_error_status: 401, api_error_type: "authentication_error" }) as Json,
  result: failed({ api_error_status: 401, result: "Invalid API key · Fix external API key" }) as Json,
};
const PHRASE = "You have reached your specified workspace API usage limits. You will regain access on 2030-02-01 at 00:00 UTC.";
const SPEND = {
  assistant: synthetic({ error: "unknown", api_error_status: 400, api_error_type: "invalid_request_error" }) as Json,
  result: failed({ api_error_status: 400, api_error_type: "invalid_request_error", result: `API Error: 400 ${PHRASE}` }) as Json,
};
const openCode = (error: Json, exit: "running" | "ok" | "failed" = "failed"): FailureSignal => ({ tool: "opencode", exit, event: { type: "error", error } });
const body = (type: string, message: string) => ({ body: JSON.stringify({ type: "error", error: { type, message }, request_id: "req" }) });
const OC_BAD_KEY = { type: "provider.auth", message: "invalid x-api-key", status: 401, response: body("authentication_error", "invalid x-api-key") };
const OC_SPEND = { type: "provider.invalid-request", message: PHRASE, status: 400, response: body("invalid_request_error", PHRASE) };

const brief = ({ cause, kind, place, advance }: Verdict): unknown[] => [cause, kind, place, advance];
const UNRECOGNIZED = ["unrecognized", "unknown", "none", false];
const UNCLEAR_400 = ["unclear_400", "unknown", "none", false];
const UNCLEAR_429 = ["unclear_429", "unknown", "none", false];
const HELD = ["api_billing_unclear", "unknown", "api", true];

describe("대화형 훅", () => {
  const hook = (error: unknown, event: unknown = "StopFailure"): FailureSignal => ({ tool: "interactive", event, error });
  test("열두 이름이 판정표의 줄로 간다", () => {
    const expected: Record<string, unknown[]> = {
      rate_limit: ["rate_limit", "next", "subscription", true],
      authentication_failed: ["subscription_auth_failed", "lock", "subscription", true],
      oauth_org_not_allowed: ["access_policy", "wait", "subscription", false],
      account_on_hold: ["access_policy", "wait", "subscription", false],
      billing_error: ["subscription_billing", "wait", "subscription", false],
      overloaded: ["service_error", "wait", "none", false],
      server_error: ["service_error", "wait", "none", false],
      invalid_request: ["request_error", "wait", "none", false],
      model_not_found: ["request_error", "wait", "none", false],
      max_output_tokens: ["request_error", "wait", "none", false],
      cloud_credential_error: UNRECOGNIZED,
      unknown: UNRECOGNIZED,
    };
    expect(Object.fromEntries(STOP_FAILURE_ERRORS.map((name) => [name, brief(judgeFailure("subscription", hook(name)))]))).toEqual(expected);
    expect(judgeFailure("subscription", hook("rate_limit")).opensAt).toBeNull();
  });

  test("새 이름과 다른 사건, API 키의 훅은 계정 상태를 바꾸지 않는다", () => {
    for (const error of ["usage_limit", "constructor", null, 429]) expect(brief(judgeFailure("subscription", hook(error))), String(error)).toEqual(UNRECOGNIZED);
    expect(brief(judgeFailure("subscription", hook(null, "Stop")))).toEqual(["completed", "none", "none", false]);
    expect(brief(judgeFailure("subscription", hook(null, "UserPromptSubmit")))).toEqual(["not_final", "none", "none", false]);
    expect(brief(judgeFailure("subscription", hook("rate_limit", "SessionEnd")))).toEqual(UNRECOGNIZED);
    expect(brief(judgeFailure("api_key", hook("authentication_failed")))).toEqual(UNRECOGNIZED);
  });
});

describe("헤드리스: 구독", () => {
  const judge = (over: { assistant?: Json; result?: Json; rateLimit?: unknown } = {}) =>
    judgeFailure("subscription", headless({ ...WEEKLY.result, ...over.result }, { ...WEEKLY.assistant, ...over.assistant }, "rateLimit" in over ? over.rateLimit : rejected()));

  test("주간 한도의 표본은 구독 한도이고 걸린 창의 리셋 시각을 안다", () => {
    expect(judge()).toEqual({ cause: "usage_limit_reached", kind: "next", place: "subscription", advance: true, opensAt: RESET * 1000 });
  });

  test("표본에서 칸 하나를 바꾸면 한도가 아니다", () => {
    expect(brief(judge({ assistant: { error: "unknown" } }))).toEqual(UNCLEAR_429);
    expect(brief(judge({ result: { api_error: "other" } }))).toEqual(UNCLEAR_429);
    expect(brief(judge({ result: { api_error: undefined } }))).toEqual(UNCLEAR_429);
    expect(brief(judge({ result: { is_error: "true" } }))).toEqual(UNRECOGNIZED);
    expect(brief(judgeFailure("api_key", headless(WEEKLY.result, WEEKLY.assistant, rejected())))).toEqual(UNCLEAR_429);
  });

  test("리셋 시각: 거절된 창 가운데 가장 늦은 것이고, 하나라도 모르면 모른다", () => {
    const opens = (rateLimit: unknown) => judge({ rateLimit }).opensAt;
    expect(opens(rejected({ unifiedWindows: { ...WINDOWS, five_hour: { status: "rejected", resetsAt: RESET + 900 } } }))).toBe((RESET + 900) * 1000);
    expect(opens(rejected({ unifiedWindows: undefined }))).toBe(RESET * 1000);
    expect(opens(rejected({ unifiedWindows: { ...WINDOWS, five_hour: { status: "rejected" } } }))).toBeNull();
    expect(opens(rejected({ resetsAt: String(RESET) }))).toBeNull();
    expect(opens(rejected({ status: "allowed_warning" }))).toBeNull();
    expect(opens(null)).toBeNull();
  });

  test("경고, 재시도 중, 거절 뒤 정상 완료는 넘어감이 아니다", () => {
    const warning = { type: "rate_limit_event", rate_limit_info: { status: "allowed_warning", resetsAt: RESET } };
    const retry = { type: "system", subtype: "api_retry", attempt: 1, max_retries: 10, error_status: 429, error: "rate_limit" };
    for (const last of [warning, rejected(), retry, WEEKLY.assistant, null]) {
      expect(brief(judgeFailure("subscription", headless(last, WEEKLY.assistant, rejected(), "running")))).toEqual(["not_final", "none", "none", false]);
      // 결과 없이 끝난 프로세스는 한도의 근거가 아니다.
      expect(brief(judgeFailure("subscription", headless(last, WEEKLY.assistant, rejected(), "failed")))).toEqual(["no_result", "unknown", "none", false]);
    }
    expect(brief(judge({ result: { is_error: false, terminal_reason: "completed" } }))).toEqual(["completed", "none", "none", false]);
  });

  test("인증 실패는 401일 때만 그 구독을 잠근다", () => {
    const auth = (result: Json) => brief(judgeFailure("subscription", headless({ ...BAD_KEY.result, ...result }, BAD_KEY.assistant)));
    expect(auth({})).toEqual(["subscription_auth_failed", "lock", "subscription", true]);
    expect(auth({ api_error_status: 403, api_error: "request_forbidden" })).toEqual(UNRECOGNIZED);
  });
});

describe("헤드리스: API 키", () => {
  const judge = (sample: { assistant: Json; result: Json }, over: { assistant?: Json; result?: Json } = {}) =>
    judgeFailure("api_key", headless({ ...sample.result, ...over.result }, { ...sample.assistant, ...over.assistant }));

  test("틀린 키의 표본은 그 API만 잠그고, 칸 하나를 바꾸면 잠그지 않는다", () => {
    expect(brief(judge(BAD_KEY))).toEqual(["api_auth_failed", "lock", "api", true]);
    expect(brief(judge(BAD_KEY, { assistant: { error: "unknown" } }))).toEqual(UNRECOGNIZED);
    expect(brief(judge(BAD_KEY, { assistant: { api_error_type: "permission_error" } }))).toEqual(UNRECOGNIZED);
    expect(brief(judge(BAD_KEY, { result: { api_error_status: 403 } }))).toEqual(UNRECOGNIZED);
  });

  test("workspace 지출 한도의 표본은 그 한도 범위에만 걸리고 문구의 날짜에 풀린다", () => {
    expect(judge(SPEND)).toEqual({ cause: "workspace_spend_limit", kind: "next", place: "api_workspace", advance: true, opensAt: Date.UTC(2030, 1, 1) });
    for (const tail of ["", " You will regain access on 2030-02-01", ". You will regain access on Feb 1 at 00:00 UTC.", ". You will regain access on 2030-02-30 at 00:00 UTC."]) {
      const result = `API Error: 400 You have reached your specified workspace API usage limits${tail}`;
      expect(judge(SPEND, { result: { result } }), tail).toMatchObject({ cause: "workspace_spend_limit", opensAt: null });
    }
  });

  test("지출 한도의 표본에서 칸 하나를 바꾸면 미상이다", () => {
    for (const over of [
      { assistant: { message: { model: "claude-x" } } },
      { assistant: { is_api_error_message: false } },
      { result: { api_error_type: "other_error" } },
      { result: { result: PHRASE } },
      { result: { result: `API Error: 400 You have reached your specified API usage limits. You will regain access on 2030-02-01 at 00:00 UTC.` } },
      { result: { result: `Note: API Error: 400 ${PHRASE}` } },
      { result: { result: undefined } },
    ]) expect(brief(judge(SPEND, over)), JSON.stringify(over)).toEqual(UNCLEAR_400);
    expect(brief(judge(SPEND, { result: { api_error_status: 422 } }))).toEqual(UNRECOGNIZED);
    expect(brief(judgeFailure("subscription", headless(SPEND.result, SPEND.assistant)))).toEqual(UNCLEAR_400);
  });

  test("결제인지 소진인지 못 가른 것만 보류하고, 세부 원인 없는 429는 그대로 기다린다", () => {
    expect(brief(judge(SPEND, { assistant: { error: "billing_error" }, result: { api_error_status: 402, api_error_type: "billing_error" } }))).toEqual(HELD);
    expect(brief(judge(SPEND, { assistant: { error: "unknown" }, result: { api_error_status: 402 } }))).toEqual(HELD);
    // 도구가 결제 오류라고 이름 붙인 400은 일반 요청 오류가 아니다.
    expect(brief(judge(SPEND, { assistant: { error: "billing_error" }, result: { result: "API Error: 400 other" } }))).toEqual(HELD);
    expect(brief(judge(SPEND, { assistant: { error: "rate_limit" }, result: { api_error_status: 429, api_error_type: "rate_limit_error" } }))).toEqual(UNCLEAR_429);
  });
});

describe("OpenCode", () => {
  const judge = (error: Json) => brief(judgeFailure("api_key", openCode(error)));

  test("본 두 표본: 틀린 키와 workspace 지출 한도", () => {
    expect(judge(OC_BAD_KEY)).toEqual(["api_auth_failed", "lock", "api", true]);
    expect(judgeFailure("api_key", openCode(OC_SPEND))).toEqual({ cause: "workspace_spend_limit", kind: "next", place: "api_workspace", advance: true, opensAt: Date.UTC(2030, 1, 1) });
  });

  test("표본에서 칸 하나를 바꾸면 미상이다", () => {
    expect(judge({ ...OC_BAD_KEY, status: 403 })).toEqual(UNRECOGNIZED);
    expect(judge({ ...OC_BAD_KEY, type: "provider.unknown" })).toEqual(UNRECOGNIZED);
    expect(judge({ ...OC_BAD_KEY, response: body("permission_error", "no") })).toEqual(UNRECOGNIZED);
    expect(judge({ ...OC_BAD_KEY, response: undefined })).toEqual(UNRECOGNIZED);
    expect(judge({ ...OC_SPEND, type: "provider.unknown" })).toEqual(UNCLEAR_400);
    expect(judge({ ...OC_SPEND, status: 422 })).toEqual(UNRECOGNIZED);
    expect(judge({ ...OC_SPEND, response: body("other_error", PHRASE) })).toEqual(UNCLEAR_400);
    // 사건의 message는 읽지 않는다. 근거는 API의 답 본문뿐이다.
    expect(judge({ ...OC_SPEND, response: body("invalid_request_error", "max_tokens is too large") })).toEqual(UNCLEAR_400);
    expect(judge({ ...OC_SPEND, response: { body: "{" } })).toEqual(UNCLEAR_400);
    expect(brief(judgeFailure("subscription", openCode(OC_BAD_KEY)))).toEqual(UNRECOGNIZED);
  });

  test("못 본 종류는 미상이고, quota와 402만 보류한다", () => {
    for (const type of ["provider.internal", "provider.transport", "provider.timeout", "provider.invalid-output", "provider.unknown", "aborted", "provider.content-filter", "provider.unsupported-operation", "provider.no-route", "permission.rejected", "tool.execution"]) {
      expect(judge({ type, message: "x" }), type).toEqual(UNRECOGNIZED);
    }
    expect(judge({ type: "provider.rate-limit", status: 429 })).toEqual(UNCLEAR_429);
    expect(judge({ type: "provider.quota", status: 429 })).toEqual(HELD);
    expect(judge({ type: "provider.unknown", status: 402 })).toEqual(HELD);
  });

  test("오류 사건이 없으면 끝난 모습으로만 가른다", () => {
    const quiet = (exit: "running" | "ok" | "failed") => judgeFailure("api_key", { tool: "opencode", exit, event: null }).cause;
    expect([quiet("running"), quiet("ok"), quiet("failed")]).toEqual(["not_final", "completed", "no_result"]);
  });
});

test("지어낸 모델 이름은 작성 실행이 쓰는 값과 같다", () => {
  expect(SYNTHETIC_MODEL).toBe(STREAM_SYNTHETIC_MODEL);
});
