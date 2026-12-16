// 서명된 메타와 값 틀(src/transport/framing.ts의 0x02)을 짝짓는다. 값 틀에는 서명·시한·nonce가 없다: 누가 보냈는지는 연결의 상호 TLS가,
// 어느 값을 쓸지는 검증을 지난 메타의 식별자·바이트 수·digest와의 대조가 정한다. 대조를 지난 값만 쓴다.
// 함정: 결과와 거절에는 값 바이트를 싣지 않는다. 쓰지 않는 값은 부르는 쪽이 0으로 채워 버린다.
import { createHash } from "node:crypto";
import { ACTION_SPECS, type Bodies } from "./actions.ts";

export type ValueAction = "session_input" | "tool_call" | "tool_result";

// 메타 하나가 기다리는 값. 식별자는 session_input이면 input_id, 도구 둘이면 call_id다.
export interface ValueMeta {
  readonly id: string;
  readonly digest: string;
  readonly length: number;
}

export function valueMetaOf<A extends ValueAction>(action: A, body: Bodies[A]): ValueMeta {
  const field = ACTION_SPECS[action].valueId;
  if (field === null) throw new TypeError(`${action}에는 값 틀이 없다`);
  const record = body as unknown as Record<string, unknown>;
  return { id: record[field] as string, digest: body.value_digest, length: body.value_length };
}

// 값의 digest: 값 바이트 그대로의 SHA-256(소문자 16진 64자). 정규화하지 않는다. 입력이면 장부의 원문 digest(B-F05 바이트)와 같은 값이다.
export function valueDigestOf(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

// 틀의 식별자가 메타의 것이 아니다(다른 전달의 값). 받는 쪽은 그 메타를 계속 기다리고 이 값은 버린다.
// 바이트 수·digest가 다르면 그 전달은 실패다(session_input이면 refused(value_mismatch)).
export const VALUE_FAULTS = ["value_id_mismatch", "value_length_mismatch", "value_digest_mismatch"] as const;
export type ValueFault = (typeof VALUE_FAULTS)[number];

export interface FramedValue {
  readonly id: string;
  readonly digest: string;
  readonly value: Uint8Array;
}

// 틀의 digest 칸만 믿지 않고 값 바이트의 digest를 다시 잰다.
export function checkValue(meta: ValueMeta, frame: FramedValue): { ok: true } | { ok: false; fault: ValueFault } {
  if (frame.id !== meta.id) return { ok: false, fault: "value_id_mismatch" };
  if (frame.value.length !== meta.length) return { ok: false, fault: "value_length_mismatch" };
  if (frame.digest !== meta.digest || valueDigestOf(frame.value) !== meta.digest) return { ok: false, fault: "value_digest_mismatch" };
  return { ok: true };
}
