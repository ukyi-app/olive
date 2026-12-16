// 이 판의 동작 다섯: 누가 누구에게 보내는지와 본문(서명된 메타)의 모양. 이 표에 없는 동작은 unknown_action이다.
// 원문(세션에 넣는 입력, 모델의 도구 인자, 도구 결과)은 어느 본문에도 싣지 않는다. 원문은 같은 연결의 값 틀(framing.ts 0x02)로 오고,
// 본문은 그 값의 SHA-256(value_digest)과 바이트 수(value_length), 식별자·만료만 싣는다. 장부는 지시 봉투를 적으므로 원문을 본문에
// 실으면 장부에 원문 사본이 생긴다(D-232). 그래서 본문의 글 칸은 모두 UUID·digest·닫힌 이름이고 자유 글 칸이 없다.
import type { BodyContext } from "./header.ts";
import { BodyReject } from "./header.ts";
import { VALUE_MAX_BYTES } from "./limits.ts";
import { int, nullable, object, oneOf, pattern, sha256, time, uuid } from "./schema.ts";

export const ACTIONS = ["session_input", "session_input_withdraw", "receipt_input", "tool_call", "tool_result"] as const;
export type Action = (typeof ACTIONS)[number];

export type PartyKind = "supervisor" | "session_executor";

const valueLength = int(1, VALUE_MAX_BYTES);

// 감독 → 세션 실행기: 입력 한 건을 세션에 넣어 달라. 값 틀(식별자 = input_id)에 B-F05 입력 바이트가 따라온다.
// input_id는 이 전달의 식별자다(같은 전달의 재전송은 같은 본문). input_job_id는 현관 입력의 job_id이고, 실행기는 넣은 뒤 그 입력을
// 처리 중인 입력으로 삼아 tool_call에 싣는다. expires_at은 입력의 절대 만료이고 실행기는 넣기 직전에 다시 본다.
const sessionInputShape = object({
  run_id: uuid,
  input_id: uuid,
  input_job_id: uuid,
  value_digest: sha256,
  value_length: valueLength,
  expires_at: time,
});
function parseSessionInput(value: unknown, path: string, ctx: BodyContext) {
  const body = sessionInputShape(value, path);
  // 발급할 때 이미 지난 입력은 감독 쪽 결함이다. 받을 때 지난 것은 거절하지 않는다: 실행기가 넣기 직전에 보고 refused(expired) 영수증으로 답한다.
  if (body.expires_at <= ctx.header.issued_at) throw new BodyReject("body_malformed");
  return body;
}

// 감독 → 세션 실행기: 아직 넣지 않았으면 그 입력을 넣지 말라(현관 취소·잊기). 이미 넣은 입력은 되돌리지 않는다.
// 따로 영수증이 없다. 결과는 그 입력의 receipt_input(withdrawn 또는 inserted)이다. 아직 받지 않은 input_id에도 보낼 수 있다.
const parseSessionInputWithdraw = object({ run_id: uuid, input_id: uuid });

// 넣지 않은 이유. 감독의 다음 동작이 갈린다: busy는 같은 입력을 새 전달로 다시 보낼 수 있고, value_*는 값 틀을 다시 보내는 새 전달이
// 필요하고(감독 쪽이나 전송의 결함), 나머지 셋은 다시 보내지 않는다.
export const INPUT_REFUSALS = [
  // 넣기 직전에 본 expires_at이 지났다(정각 포함).
  "expired",
  // 세션이 입력을 받을 수 없다(본체가 바쁨, 아직 시작 전).
  "busy",
  // 그 실행이 session_stop을 받았거나 깨짐을 보고했다. 그 세대는 다시 입력을 받지 않는다.
  "stopping",
  // 넣기 전에 session_input_withdraw를 받았다.
  "withdrawn",
  // 메타는 받았지만 그 봉투의 시한 안에 같은 연결로 값 틀이 오지 않았다.
  "value_missing",
  // 값 틀이 메타와 맞지 않았다(value.ts의 checkValue).
  "value_mismatch",
] as const;
export type InputRefusal = (typeof INPUT_REFUSALS)[number];

// 세션 실행기 → 감독: 입력 한 건을 넣었거나 넣지 않았다. 같은 영수증의 재전송은 같은 receipt_id·같은 본문이다(v1 영수증과 같은 규칙,
// v1 ack로 받음을 확인한다).
const receiptInputShape = object({
  receipt_id: uuid,
  run_id: uuid,
  input_id: uuid,
  outcome: oneOf(["inserted", "refused"]),
  refusal: nullable(oneOf(INPUT_REFUSALS)),
  decided_at: time,
});
function parseReceiptInput(value: unknown, path: string) {
  const body = receiptInputShape(value, path);
  if ((body.outcome === "inserted") !== (body.refusal === null)) throw new BodyReject("body_malformed");
  return body;
}

// 도구 이름은 닫힌 목록이 아니라 꼴만 본다. 도구 면(src/supervisor/scheduler/tools.ts, reply-tool.ts)은 후보라 이 판에 굳히지 않고,
// 모르는 이름은 감독의 처리기가 거절한다(unknown_tool).
export const TOOL_NAME = /^[a-z][a-z0-9_]{0,63}$/;

// 세션 실행기 → 감독: 모델이 도구를 불렀다. 값 틀(식별자 = call_id)에 모델 인자의 JSON 바이트가 따라온다.
// input_job_id는 실행기가 지금 처리 중인 입력(넣은 session_input의 input_job_id)이고 없으면 null이다. 모델 인자에서 오지 않는다.
// 세션 ID·세대는 싣지 않는다: 감독이 연결의 주체와 장부의 지금 세션에서 채운다.
const parseToolCall = object({
  call_id: uuid,
  run_id: uuid,
  input_job_id: nullable(uuid),
  tool: pattern(TOOL_NAME),
  value_digest: sha256,
  value_length: valueLength,
});

// 감독 → 세션 실행기: 그 호출의 답. 값 틀(식별자 = call_id)에 모델에게 줄 결과의 JSON 바이트가 따라온다.
const parseToolResult = object({
  call_id: uuid,
  run_id: uuid,
  value_digest: sha256,
  value_length: valueLength,
});

export interface ActionSpec {
  class: "instruction" | "receipt" | "tool";
  from: PartyKind;
  to: PartyKind;
  // 값 틀이 따라오는 동작이면 그 틀의 식별자가 든 본문 칸.
  valueId: "input_id" | "call_id" | null;
  // 본문의 칸 이름. 시험이 원문 칸이 없음을 이 목록으로 본다.
  fields: readonly string[];
  parse(body: unknown, path: string, ctx: BodyContext): unknown;
}

// 다섯 모두 실행 하나에 묶인다(본문 run_id, 머리 run_generation은 받는 쪽이 아는 그 실행의 세대). 새 실행을 여는 동작은 없다.
// 정지 세대는 정확히 같아야 한다(올리는 동작이 없다).
export const ACTION_SPECS: Readonly<Record<Action, ActionSpec>> = Object.freeze({
  session_input: { class: "instruction", from: "supervisor", to: "session_executor", valueId: "input_id", fields: sessionInputShape.fields, parse: parseSessionInput },
  session_input_withdraw: {
    class: "instruction",
    from: "supervisor",
    to: "session_executor",
    valueId: null,
    fields: parseSessionInputWithdraw.fields,
    parse: (body, path) => parseSessionInputWithdraw(body, path),
  },
  receipt_input: { class: "receipt", from: "session_executor", to: "supervisor", valueId: null, fields: receiptInputShape.fields, parse: (body, path) => parseReceiptInput(body, path) },
  tool_call: { class: "tool", from: "session_executor", to: "supervisor", valueId: "call_id", fields: parseToolCall.fields, parse: (body, path) => parseToolCall(body, path) },
  tool_result: { class: "tool", from: "supervisor", to: "session_executor", valueId: "call_id", fields: parseToolResult.fields, parse: (body, path) => parseToolResult(body, path) },
} satisfies Record<Action, ActionSpec>);

export function isAction(value: unknown): value is Action {
  return typeof value === "string" && Object.hasOwn(ACTION_SPECS, value);
}

export type SessionInput = ReturnType<typeof sessionInputShape>;
export type SessionInputWithdraw = ReturnType<typeof parseSessionInputWithdraw>;
export type ReceiptInput = ReturnType<typeof receiptInputShape>;
export type ToolCall = ReturnType<typeof parseToolCall>;
export type ToolResult = ReturnType<typeof parseToolResult>;

export interface Bodies {
  session_input: SessionInput;
  session_input_withdraw: SessionInputWithdraw;
  receipt_input: ReceiptInput;
  tool_call: ToolCall;
  tool_result: ToolResult;
}
