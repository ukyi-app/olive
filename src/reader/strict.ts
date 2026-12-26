// 믿지 않는 JSON 바이트를 읽는 도구. 원문 묶음과 작업자의 결과가 함께 쓴다.
import { limits } from "../contract/v1/index.ts";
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

// 깨진 UTF-8이면 null. BOM을 벗기지 않는다: 벗기면 글의 바이트가 받은 것과 달라진다.
export function utf8Of(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

// 틀 하나보다 큰 JSON. 크기는 부르는 쪽이 받을 때 막는다. 중복 키, 깊이, UTF-8은 decodeJson처럼 거절한다.
// 십진 정수가 아닌 숫자는 NaN이 된다: 쓰는 칸이면 positive가 거절하고, 쓰지 않는 칸이면 지나간다.
export function decodeLargeJson(bytes: Uint8Array): unknown {
  const text = utf8Of(bytes);
  if (text === null) return refuseShape("not_json");
  // 해석기가 깊이만큼 자기를 부르므로 깊이를 먼저 본다.
  checkKeys(text);
  return parsed(text, (_, value: unknown, context?: { readonly source?: string }) => (typeof value === "number" && !/^-?[0-9]+$/.test(context?.source ?? "") ? Number.NaN : value));
}

function parsed(text: string, reviver?: (key: string, value: unknown) => unknown): unknown {
  try {
    return JSON.parse(text, reviver);
  } catch {
    return refuseShape("not_json");
  }
}

// 문법은 보지 않는다. 문법이 틀린 글은 뒤의 JSON.parse가 거절한다.
function checkKeys(text: string): void {
  const open: Set<string>[] = [];
  const colon = /[ \t\n\r]*:/y;
  const closing = /[ \t\n\r]*[\]}]/y;
  for (let at = 0; at < text.length; at++) {
    const character = text[at];
    if (character === "{" || character === "[") {
      closing.lastIndex = at + 1;
      // 상한은 값의 깊이다. 가장 깊은 값이 빈 배열이나 빈 객체면 괄호가 하나 더 있다.
      if (open.push(new Set()) > limits.MAX_DEPTH && !closing.test(text)) refuseShape("not_json");
    } else if (character === "}" || character === "]") open.pop();
    else if (character === '"') {
      const start = at++;
      while (at < text.length && text[at] !== '"') at += text[at] === "\\" ? 2 : 1;
      colon.lastIndex = at + 1;
      if (!colon.test(text)) continue;
      const key = parsed(text.slice(start, at + 1)) as string;
      if (open.at(-1)?.has(key)) refuseShape("duplicate_key");
      open.at(-1)?.add(key);
    }
  }
}

// names는 모두 있어야 하고, 그 밖의 칸은 있어도 된다.
export function pickOf<const N extends string>(value: unknown, names: readonly N[]): Readonly<Record<N, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return refuseShape("shape");
  if (names.some((name) => !Object.hasOwn(value, name))) return refuseShape("shape");
  return value as Record<N, unknown>;
}

// 칸이 정확히 names인 객체.
export function fieldsOf<const N extends string>(value: unknown, names: readonly N[]): Readonly<Record<N, unknown>> {
  if (typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).some((key) => !(names as readonly string[]).includes(key))) return refuseShape("unknown_field");
  return pickOf(value, names);
}

export const oneOf = <const T extends string>(value: unknown, values: readonly T[]): T => values.find((known) => known === value) ?? refuseShape("shape");
export const matching = (value: unknown, pattern: RegExp): string => (typeof value === "string" && pattern.test(value) ? value : refuseShape("shape"));
export const positive = (value: unknown): number => (Number.isSafeInteger(value) && (value as number) >= 1 ? (value as number) : refuseShape("shape"));
export const count = (value: unknown): number => (value === 0 ? 0 : positive(value));
export const stringOf = (value: unknown): string => (typeof value === "string" ? value : refuseShape("shape"));
export const listOf = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : refuseShape("shape"));
