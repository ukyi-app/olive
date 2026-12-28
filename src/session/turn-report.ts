// 본체의 MCP 연결기(src/body/mcp.ts)가 턴이 시작할 때와 끝날 때 도구 소켓으로 제어에 내는 보고와, 턴을 끝낸 오류의 갈래.
// 두 쪽은 다른 컨테이너의 다른 실행 파일이라 이름·꼴·갈래를 사본 없이 이 한 파일에서 가져온다.
// - 보고의 이름은 도구 목록(tool-wire.ts의 TOOLS)에 없어 모델이 MCP로 부르면 연결기가 거절한다. 함정: 도구 소켓은 본체 uid의 모든 프로세스를 받으므로
//   장악된 본체는 보고를 지어낼 수 있다. 제어는 이 값을 자기 세션을 끝내거나 이어 받는 판단에만 쓴다.
// - 담는 것은 턴의 식별자와 정한 오류 이름 하나뿐이다. 오류 원문과 모델의 글은 싣지 않는다.
// - 식별자는 Claude Code가 훅에 주는 prompt_id 그대로다. 사람의 말이 연 턴마다 다르고 시작과 끝이 같다(2.1.348 실측). 다음 말을 여는 끝(opens)은 이것이
//   지금 말의 것과 맞을 때만 쓰고, 세션을 끝내는 끝은 어느 턴의 것이든 받는다.
import { STOP_FAILURE_ERRORS } from "../contract/v1/index.ts";
import type { Unheard } from "./word.ts";

export const TURN_REPORT = "turn_report";
// 감독이 답 글(request_reply)의 인자에서 실패한 턴의 까닭으로 읽는 칸. 연결기는 모델의 호출에 이 칸이 있으면 거절한다. 감독은 같은
// 이름을 src/supervisor/runtime/reply-tool-wiring.ts에 따로 둔다(tool-calls-loopback.test.ts가 대조한다).
// 함정: 이 칸을 모르는 감독은 글까지 게시 전에 거절한다. 제어가 그 거절을 받으면 칸 없이 한 번 더 내지만(runtime.ts의 reply), 거절이 제어에 닿기 전에
// 연결이 끊기면 사람이 받는 글이 없다. 그래서 감독을 먼저 올리고 나중에 되돌린다(README "본체와 제어의 판을 함께 올리고 함께 되돌린다").
export const TURN_FAILURE_FIELD = "turn_failure";
export type StopFailure = (typeof STOP_FAILURE_ERRORS)[number];

// 실패를 알리는 고정 글 하나의 인자. 연결기와 제어의 모든 고정 글이 이것을 지난다. 까닭을 모르거나 이미 실은 실패면 unknown을 싣는다: 감독은 unknown으로
// 계정 상태를 바꾸지 않고, 칸을 빼면 모델이 쓴 답과 가를 수 없다.
export const noticeArgs = (text: string, failure: StopFailure): Uint8Array => new TextEncoder().encode(JSON.stringify({ text, [TURN_FAILURE_FIELD]: failure }));

// 감독이 까닭 칸을 몰라 글을 게시 전에 거절한 답인가.
export function refusesFailureField(answer: string): boolean {
  const { outcome, reason, field } = (JSON.parse(answer) ?? {}) as { outcome?: unknown; reason?: unknown; field?: unknown };
  return outcome === "refused" && reason === "unknown_field" && field === TURN_FAILURE_FIELD;
}

// 같은 세션이 다음 말을 받아도 되는 까닭. 서버 쪽의 일시 오류로 확인된 이름만 둔다: 사용 한도로 거절된 턴 뒤에는 화면에 선택 메뉴가 열릴 수 있고, 그때
// 넣은 글자는 메뉴 조작이 되며 선택지에 유료 크레딧으로 바꾸기가 있다. 여기 없는 이름과 새 이름의 세션에는 아무것도 넣지 않는다.
export const RESUMABLE_ERRORS: readonly StopFailure[] = ["overloaded", "server_error"];
// 이 끝 뒤에 같은 세션이 다음 말을 받을 수 있는가. 감독도 이것으로 도는 세션을 끝내도 되는지 가른다(src/supervisor/accounts/record.ts).
export const opens = (error: StopFailure | null): boolean => error === null || RESUMABLE_ERRORS.includes(error);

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

// 답을 낸 뒤 실패한 말의 글에 붙는 끝. 맡긴 일의 결과는 다음 말에서 받을 수 없다: 감독은 부탁한 입력에만 결과를 준다. 붙이는 것은 제어(input.ts)이고, 감독은
// 이 글이 이미 나간 말을 알아본다(src/supervisor/frontdoor/blocked-notice.ts).
export const LEFT_NOTICES: Readonly<Record<Exclude<Unheard, "silent">, string>> = {
  work: "맡긴 일의 결과는 전해 드리지 못하니, 필요하면 다시 부탁해 주세요.",
  publication: "부탁한 PR이나 리뷰는 올라갔을 수 있으니, 다시 부탁하기 전에 GitHub에서 확인해 주세요.",
};

// end의 error가 null이면 모델이 턴을 마쳤다. turn이 null이면 식별자가 없거나 꼴이 틀렸다.
export type TurnReport = { readonly event: "start"; readonly turn: string | null } | { readonly event: "end"; readonly turn: string | null; readonly error: StopFailure | null };
export const turnIdOf = (value: unknown): string | null => (typeof value === "string" && /^[\x21-\x7e]{1,128}$/.test(value) ? value : null);

export function encodeTurnReport(report: TurnReport): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(report));
}

// 시작인지 끝인지 모르면 null이다. 끝의 모르는 이름은 unknown이다.
export function parseTurnReport(bytes: Uint8Array): TurnReport | null {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const { event, turn, error } = value as { event?: unknown; turn?: unknown; error?: unknown };
  if (event === "start") return { event, turn: turnIdOf(turn) };
  if (event !== "end") return null;
  return { event, turn: turnIdOf(turn), error: error === null ? null : (STOP_FAILURE_ERRORS.find((name) => name === error) ?? "unknown") };
}
