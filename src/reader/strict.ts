// 믿지 않는 JSON 바이트를 읽는 도구. 원문 묶음과 작업자의 결과가 함께 쓴다.
import { createFrameDecoder, encodeFrame } from "../transport/framing.ts";

export type ShapeReason = "too_large" | "not_json" | "duplicate_key" | "unknown_field" | "shape";
export type Rejected<R extends string> = { readonly ok: false; readonly reason: R };

// 까닭의 이름만 싣는다. 칸 이름이나 값은 남이 고른 글이라 싣지 않는다.
class Refusal<R extends string> extends Error {
  constructor(readonly reason: R) {
    super(reason);
  }
}

const refuse = <R extends string>(reason: R): never => {
  throw new Refusal(reason);
};
const refuseShape: (reason: ShapeReason) => never = refuse;

export function settle<R extends string, T extends object>(run: (refuse: (reason: R) => never) => T): ({ readonly ok: true } & T) | Rejected<R> {
  try {
    return { ok: true, ...run(refuse) };
  } catch (error) {
    if (error instanceof Refusal) return { ok: false, reason: error.reason };
    throw error;
  }
}

// JSON.parse는 같은 키를 뒤의 값으로 조용히 덮는다. 연결의 틀 디코더는 덮기 전에 중복 키, 깊이, 깨진 UTF-8을 본다.
export function decodeJson(bytes: Uint8Array, maxBytes: number): unknown {
  if (bytes.length > maxBytes) return refuseShape("too_large");
  const framed = encodeFrame(bytes);
  if (!framed.ok) return refuseShape(framed.reason === "frame_too_large" ? "too_large" : "not_json");
  const { rejected } = createFrameDecoder().push(framed.frame);
  if (rejected !== null) return refuseShape(rejected === "frame_duplicate_key" ? "duplicate_key" : "not_json");
  // 해석한 값만 보면 0.99999999999999999가 1로 통과한다. 그래서 적힌 글자를 본다.
  return JSON.parse(new TextDecoder().decode(bytes), (_, value: unknown, context?: { readonly source?: string }) =>
    typeof value === "number" && !/^-?[0-9]+$/.test(context?.source ?? "") ? refuseShape("shape") : value,
  );
}

// 칸이 정확히 names인 객체.
export function fieldsOf<const N extends string>(value: unknown, names: readonly N[]): Readonly<Record<N, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return refuseShape("shape");
  if (Object.keys(value).some((key) => !(names as readonly string[]).includes(key))) return refuseShape("unknown_field");
  if (names.some((name) => !Object.hasOwn(value, name))) return refuseShape("shape");
  return value as Record<N, unknown>;
}

export const oneOf = <const T extends string>(value: unknown, values: readonly T[]): T => values.find((known) => known === value) ?? refuseShape("shape");
export const matching = (value: unknown, pattern: RegExp): string => (typeof value === "string" && pattern.test(value) ? value : refuseShape("shape"));
export const positive = (value: unknown): number => (Number.isSafeInteger(value) && (value as number) >= 1 ? (value as number) : refuseShape("shape"));
export const listOf = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : refuseShape("shape"));
