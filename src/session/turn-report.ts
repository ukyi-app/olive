// 본체의 MCP 연결기(src/body/mcp.ts)가 턴이 끝날 때마다 도구 소켓으로 제어에 내는 보고와, 턴을 끝낸 오류의 갈래.
// 두 쪽은 다른 컨테이너의 다른 실행 파일이라 이름·꼴·갈래를 사본 없이 이 한 파일에서 가져온다.
// - 보고의 이름은 도구 목록(tool-wire.ts의 TOOLS)에 없어 모델이 MCP로 부르면 연결기가 거절한다. 함정: 도구 소켓은 본체 uid의 모든 프로세스를 받으므로
//   장악된 본체는 보고를 지어낼 수 있다. 제어는 이 값을 자기 세션을 끝내거나 이어 받는 판단에만 쓴다.
// - 담는 것은 정한 오류 이름 하나뿐이다. 오류 원문과 모델의 글은 싣지 않는다.
import { STOP_FAILURE_ERRORS } from "../contract/v1/index.ts";

export const TURN_REPORT = "turn_report";
export type StopFailure = (typeof STOP_FAILURE_ERRORS)[number];

// 같은 세션이 다음 말을 받아도 되는 까닭. 서버 쪽의 일시 오류로 확인된 이름만 둔다: 사용 한도로 거절된 턴 뒤에는 화면에 선택 메뉴가 열릴 수 있고, 그때
// 넣은 글자는 메뉴 조작이 되며 선택지에 유료 크레딧으로 바꾸기가 있다. 여기 없는 이름과 새 이름의 세션에는 아무것도 넣지 않는다.
export const RESUMABLE_ERRORS: readonly StopFailure[] = ["overloaded", "server_error"];

// 사람에게 보내는 글과 새로 열기의 간격을 가르는 갈래. 이어 받을지는 RESUMABLE_ERRORS만 정한다.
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

// 답 없이 오류로 끝난 턴의 사람에게 보내는 글. 오류 이름·원문을 싣지 않는다. 연결기가 보내고, 연결기가 보내지 못한 턴에는 제어가 보낸다.
export const FAILURE_NOTICES: Readonly<Record<FailureKind, string>> = {
  login: "지금은 답하지 못했어요. 모델 로그인에 문제가 있어 관리자 확인이 필요해요.",
  account: "지금은 답하지 못했어요. 모델 계정에 문제가 있어 관리자 확인이 필요해요.",
  // rate_limit에는 계정의 사용 한도와 서버의 일시 제한이 함께 들어 있어(2.1.358 실측) 어느 쪽인지 말하지 않는다.
  limit: "지금은 답하지 못했어요. 모델 사용이 제한돼 있어요.",
  error: "지금은 답하지 못했어요. 모델을 쓰는 중에 오류가 났어요.",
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
