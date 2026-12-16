// 세션 입출력 판(후보, 판 이름은 limits.ts의 CONTRACT)의 공개 면. 감독·세션 실행기 구현은 이 파일만 import한다.
// 이 판은 v1을 바꾸지 않고 동작 다섯만 더한다. 인사·맞춤·세션 지시·영수증·ack는 v1 그대로다(src/contract/session-io.md).
export { ACTION_SPECS, ACTIONS, type Action, type ActionSpec, type Bodies, INPUT_REFUSALS, type InputRefusal, isAction, TOOL_NAME } from "./actions.ts";
export type { ReceiptInput, SessionInput, SessionInputWithdraw, ToolCall, ToolResult } from "./actions.ts";
export { type Envelope, type Rejected, sealSessionEnvelope, type SealInput, signingBytes, type Verified, verifySessionEnvelope } from "./envelope.ts";
export { HEADER_FIELDS, type Header } from "./header.ts";
export { CONTRACT, VALUE_MAX_BYTES } from "./limits.ts";
export { checkValue, type FramedValue, VALUE_FAULTS, type ValueAction, type ValueFault, valueDigestOf, type ValueMeta, valueMetaOf } from "./value.ts";
