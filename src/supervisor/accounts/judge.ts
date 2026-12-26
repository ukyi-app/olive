// 한 턴이 실패했을 때의 신호를 닫힌 까닭 하나로 판정한다. 파일·시계·장부를 쓰지 않는다. 다음 후보를 고르는 일은 choose.ts다.
// - 표본을 본 모양과 설계가 처리를 정한 훅 이름만 아는 까닭이 된다. 나머지는 모두 미상이고, 미상은 잠그지 않는다(표본의 출처는 account-judge.md).
// - 정한 칸만 읽는다. 오류의 글은 지출 한도 문구의 접두어와 그 뒤의 날짜만 보고 판정에 싣지 않는다.
// - 신호가 어느 턴의 것인지는 부르는 쪽이 이미 확인한 것이어야 한다.
import { STOP_FAILURE_ERRORS } from "../../contract/v1/index.ts";
import type { AuthMethod } from "../roles/policy.ts";

export type Exit = "running" | "ok" | "failed";

// 도구가 낸 JSON을 읽은 값 그대로 받는다.
export type FailureSignal =
  // 대화형의 훅 보고. API 키는 대화형에 쓰지 않는다.
  | { readonly tool: "interactive"; readonly event: unknown; readonly error: unknown }
  // claude -p. last는 그 턴의 마지막 줄(끝났으면 result), assistant는 error 칸이 있는 마지막 assistant 줄,
  // rateLimit은 마지막 rejected rate_limit_event 줄이다. 없으면 null이다.
  | { readonly tool: "headless"; readonly exit: Exit; readonly last: unknown; readonly assistant: unknown; readonly rateLimit: unknown }
  // opencode run --format json의 최상위 오류 사건. 없으면 null이다.
  | { readonly tool: "opencode"; readonly exit: Exit; readonly event: unknown };

export type VerdictKind = "none" | "next" | "wait" | "lock" | "unknown";
// 상태가 걸리는 자리. api_workspace는 그 계정의 API 가운데 workspace의 지출 한도 범위다.
export type Place = "none" | "subscription" | "api" | "api_workspace";

// advance는 다음 후보로 넘어가는가이다. 거짓이면 같은 계정에서 기다린다. 같은 세션에 다시 넣어도 된다는 뜻은 아니다.
const rule = <K extends VerdictKind, P extends Place>(kind: K, place: P, advance: boolean) => ({ kind, place, advance }) as const;
export const RULES = {
  completed: rule("none", "none", false),
  not_final: rule("none", "none", false),
  // 훅의 이름만으로는 어느 창인지, 서버의 일시 제한인지 모른다.
  rate_limit: rule("next", "subscription", true),
  usage_limit_reached: rule("next", "subscription", true),
  workspace_spend_limit: rule("next", "api_workspace", true),
  subscription_auth_failed: rule("lock", "subscription", true),
  api_auth_failed: rule("lock", "api", true),
  access_policy: rule("wait", "subscription", false),
  subscription_billing: rule("wait", "subscription", false),
  // 취소와 로컬 상한처럼 API 오류가 아닌 까닭으로 멈춘 턴.
  stopped: rule("wait", "none", false),
  service_error: rule("wait", "none", false),
  request_error: rule("wait", "none", false),
  // 크레딧 소진인지 결제 장애인지 가르지 못했다. 미상 가운데 이것만 그 API를 보류하고 넘어간다.
  api_billing_unclear: rule("unknown", "api", true),
  unclear_400: rule("unknown", "none", false),
  unclear_429: rule("unknown", "none", false),
  no_result: rule("unknown", "none", false),
  unrecognized: rule("unknown", "none", false),
} as const;
export type Cause = keyof typeof RULES;

export interface Verdict {
  readonly cause: Cause;
  readonly kind: VerdictKind;
  readonly place: Place;
  readonly advance: boolean;
  // 한도가 풀리는 시각(ms). 모르면 null이다.
  readonly opensAt: number | null;
}

const verdict = (cause: Cause, opensAt: number | null = null): Verdict => ({ cause, ...RULES[cause], opensAt });

const HOOK_CAUSES: Readonly<Record<(typeof STOP_FAILURE_ERRORS)[number], Cause>> = {
  rate_limit: "rate_limit",
  authentication_failed: "subscription_auth_failed",
  oauth_org_not_allowed: "access_policy",
  account_on_hold: "access_policy",
  billing_error: "subscription_billing",
  overloaded: "service_error",
  server_error: "service_error",
  invalid_request: "request_error",
  model_not_found: "request_error",
  max_output_tokens: "request_error",
  cloud_credential_error: "unrecognized",
  unknown: "unrecognized",
};

// Claude Code가 API 오류를 알리려고 지어낸 assistant 줄의 모델 이름.
export const SYNTHETIC_MODEL = "<synthetic>";
const SPEND_LIMIT_TEXT = "You have reached your specified workspace API usage limits";
const REGAIN = /^\. You will regain access on (\d{4}-\d{2}-\d{2}) at 00:00 UTC(?:$|\.(?:\s|$))/;

type Json = Record<string, unknown>;
const record = (value: unknown): Json => (typeof value === "object" && value !== null ? (value as Json) : {});
// 다른 종류의 줄은 빈 줄로 본다. 재시도 줄(system/api_retry)에도 assistant 줄과 같은 이름의 error 칸이 있다.
const lineOf = (type: string, value: unknown): Json => (record(value).type === type ? record(value) : {});
// 장부가 받는 시각(src/ledger/input.ts의 time)과 같은 범위다.
export const isTime = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;

export function judgeFailure(method: AuthMethod, signal: FailureSignal): Verdict {
  // result나 오류 사건이 먼저 와도 훅과 종료가 남아 있다.
  if (signal.tool !== "interactive" && signal.exit === "running") return verdict("not_final");
  if (signal.tool === "headless") return judgeHeadless(method, signal);
  // 구독은 OpenCode에, API 키는 대화형에 쓰지 않는다. 어긋난 짝의 신호로 다른 자격을 잠그지 않는다.
  if (signal.tool === "opencode" && method === "api_key") return judgeOpenCode(signal);
  if (signal.tool === "interactive" && method === "subscription") return judgeHook(signal);
  return verdict("unrecognized");
}

function judgeHook({ event, error }: Extract<FailureSignal, { tool: "interactive" }>): Verdict {
  if (event === "Stop") return verdict("completed");
  if (event === "UserPromptSubmit") return verdict("not_final");
  return verdict(event === "StopFailure" ? hookCause(error) : "unrecognized");
}

function hookCause(error: unknown): Cause {
  const known = STOP_FAILURE_ERRORS.find((name) => name === error);
  return known === undefined ? "unrecognized" : HOOK_CAUSES[known];
}

function judgeHeadless(method: AuthMethod, signal: Extract<FailureSignal, { tool: "headless" }>): Verdict {
  const last = record(signal.last);
  // 경고, 거절, 재시도(system/api_retry)는 result가 올 때까지 끝이 아니다.
  if (last.type !== "result") return verdict("no_result");
  const end = last.is_error === false ? "completed" : "api_error";
  // subtype은 API 오류로 실패한 턴에도 success다. 다른 끝이면 assistant 줄에 남은 오류는 그 턴을 끝낸 오류가 아니다.
  const { subtype = "success", terminal_reason: reason = end, api_error_status: status } = last;
  if (subtype !== "success" || reason !== end) return verdict("stopped");
  if (last.is_error === false) return verdict("completed");
  // API 오류로 끝나면 종료 코드가 0이 아니다. 부딪히면 어느 쪽이 맞는지 모른다.
  if (last.is_error !== true || signal.exit !== "failed") return verdict("unrecognized");
  const assistant = lineOf("assistant", signal.assistant);
  const authFailed = assistant.error === "authentication_failed" && status === 401;
  if (method === "subscription") {
    if (assistant.error === "rate_limit" && last.api_error === "usage_limit_reached") return verdict("usage_limit_reached", latestReset(signal.rateLimit));
    if (authFailed) return verdict("subscription_auth_failed");
    // 같은 이름이 훅으로도 온다. 어느 쪽으로 와도 그 역할이 기다린다.
    const cause = hookCause(assistant.error);
    return cause === "access_policy" || cause === "subscription_billing" ? verdict(cause) : unclear(status);
  }
  if (method !== "api_key") return verdict("unrecognized");
  if (authFailed && assistant.api_error_type === "authentication_error") return verdict("api_auth_failed");
  const synthetic = record(assistant.message).model === SYNTHETIC_MODEL && assistant.is_api_error_message === true;
  const spend = synthetic && status === 400 && last.api_error_type === "invalid_request_error" ? judgeSpendText(last.result, "API Error: 400 ") : null;
  if (spend !== null) return spend;
  if (status === 402 || (status === 400 && assistant.error === "billing_error")) return verdict("api_billing_unclear");
  return unclear(status);
}

function judgeOpenCode(signal: Extract<FailureSignal, { tool: "opencode" }>): Verdict {
  const event = record(signal.event);
  if (event.type !== "error") return verdict(signal.exit === "ok" ? "completed" : "no_result");
  const { type, status, response } = record(event.error);
  if (type === "aborted") return verdict("stopped");
  // provider.* 밖의 상태 코드는 이 계정의 API가 준 것이 아닐 수 있다.
  if (signal.exit !== "failed" || typeof type !== "string" || !type.startsWith("provider.")) return verdict("unrecognized");
  const body = record(record(parseJson(record(response).body)).error);
  if (type === "provider.auth" && status === 401 && body.type === "authentication_error") return verdict("api_auth_failed");
  const spend = type === "provider.invalid-request" && status === 400 && body.type === "invalid_request_error" ? judgeSpendText(body.message, "") : null;
  if (spend !== null) return spend;
  // provider.quota는 등급 상한의 429도 묶는 이름이라 결제의 근거가 아니다.
  if (status === 402 || (status === 400 && body.type === "billing_error")) return verdict("api_billing_unclear");
  return unclear(status);
}

const unclear = (status: unknown): Verdict => verdict(status === 400 ? "unclear_400" : status === 429 ? "unclear_429" : "unrecognized");

// 지출 한도의 400은 상태와 종류가 일반 요청 오류와 같아 문구의 접두어로만 갈린다.
function judgeSpendText(text: unknown, lead: string): Verdict | null {
  const prefix = lead + SPEND_LIMIT_TEXT;
  if (typeof text !== "string" || !text.startsWith(prefix)) return null;
  const day = REGAIN.exec(text.slice(prefix.length))?.[1];
  const at = Date.parse(`${day}T00:00:00Z`);
  // 달력에 없는 날(2월 30일)을 다음 달로 넘겨 읽는 해석기가 있어 되돌려 견준다.
  const real = isTime(at) && new Date(at).toISOString().slice(0, 10) === day;
  return verdict("workspace_spend_limit", real ? at : null);
}

// 거절된 창이 모두 풀리는 가장 늦은 시각(ms). 그 가운데 하나라도 모르면 모른다. 도구의 값은 unix 초다.
function latestReset(event: unknown): number | null {
  const info = record(lineOf("rate_limit_event", event).rate_limit_info);
  if (info.status !== "rejected") return null;
  const windows = Object.values(record(info.unifiedWindows)).map(record);
  const resets = [info, ...windows.filter(({ status }) => status === "rejected")].map(({ resetsAt }) => (isTime(resetsAt) ? resetsAt * 1000 : Number.NaN));
  return resets.every(isTime) ? Math.max(...resets) : null;
}

function parseJson(text: unknown): unknown {
  if (typeof text !== "string") return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
