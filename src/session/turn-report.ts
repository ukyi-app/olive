// 본체의 MCP 연결기(src/body/mcp.ts)가 턴이 끝날 때마다 도구 소켓으로 제어에 내는 보고와, 턴을 끝낸 오류의 갈래.
// 두 쪽은 다른 컨테이너의 다른 실행 파일이라 이름·꼴·갈래를 사본 없이 이 한 파일에서 가져온다.
// - 보고의 이름은 도구 목록(tool-wire.ts의 TOOLS)에 없다: 모델의 호출은 연결기가 모르는 도구로 거절하므로 연결기만 낼 수 있다.
// - 담는 것은 정한 오류 이름 하나뿐이다. 오류 원문과 모델의 글은 싣지 않는다.
import { STOP_FAILURE_ERRORS } from "../contract/v1/index.ts";

export const TURN_REPORT = "turn_report";
export type StopFailure = (typeof STOP_FAILURE_ERRORS)[number];

// login·account는 사람이 고칠 때까지 같은 세션에서 되풀이되고, limit·error는 같은 세션의 다음 턴에서 풀릴 수 있다.
export type FailureKind = "login" | "account" | "limit" | "error";
export const FAILURE_KINDS: Readonly<Record<StopFailure, FailureKind>> = {
  authentication_failed: "login",
  oauth_org_not_allowed: "login",
  cloud_credential_error: "login",
  account_on_hold: "account",
  billing_error: "account",
  // 계정의 사용 한도와 서버의 일시 제한이 함께 들어 있다(2.1.358 실측).
  rate_limit: "limit",
  overloaded: "error",
  server_error: "error",
  invalid_request: "error",
  model_not_found: "error",
  max_output_tokens: "error",
  unknown: "error",
};

// 턴 하나의 끝. error가 null이면 모델이 턴을 마쳤다.
export function encodeTurnReport(error: StopFailure | null): Uint8Array {
  return new TextEncoder().encode(JSON.stringify({ error }));
}

// 꼴이 틀리거나 모르는 이름이면 null이다.
export function parseTurnReport(bytes: Uint8Array): { readonly error: StopFailure | null } | null {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Object.keys(value).join() !== "error") return null;
  const { error } = value as { error: unknown };
  if (error === null) return { error };
  const known = STOP_FAILURE_ERRORS.find((name) => name === error);
  return known === undefined ? null : { error: known };
}
