// 이 판의 본문을 읽는 엄격한 스키마 도구. 모든 객체는 닫혀 있다: 모르는 칸과 빠진 칸을 거절한다. 값이 없을 수 있는 칸은 null로 싣는다.
// v1의 같은 도구(src/contract/v1/schema.ts)는 공개 면 밖이라 import하지 않고, 이 판이 쓰는 것만 같은 규칙으로 둔다.
export type SchemaFault = "malformed" | "unknown";

export class SchemaError extends Error {
  constructor(
    readonly fault: SchemaFault,
    readonly path: string,
  ) {
    super(`${fault} at ${path}`);
  }
}

export type Parser<T> = (value: unknown, path: string) => T;

const fail = (path: string): never => {
  throw new SchemaError("malformed", path);
};

export function pattern(re: RegExp): Parser<string> {
  return (value, path) => (typeof value === "string" && re.test(value) ? value : fail(path));
}

export const uuid = pattern(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
export const sha256 = pattern(/^[0-9a-f]{64}$/);

export function int(min: number, max = Number.MAX_SAFE_INTEGER): Parser<number> {
  return (value, path) => (Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max ? (value as number) : fail(path));
}
// 시각은 Unix epoch 밀리초 정수다.
export const time = int(1);

export function literal<const T extends string>(expected: T): Parser<T> {
  return (value, path) => (value === expected ? expected : fail(path));
}

export function oneOf<const T extends string>(values: readonly T[]): Parser<T> {
  return (value, path) => (typeof value === "string" && (values as readonly string[]).includes(value) ? (value as T) : fail(path));
}

export function nullable<T>(inner: Parser<T>): Parser<T | null> {
  return (value, path) => (value === null ? null : inner(value, path));
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

type Shape = Record<string, Parser<unknown>>;
export type Parsed<S extends Shape> = { [K in keyof S]: S[K] extends Parser<infer T> ? T : never };

export function object<S extends Shape>(shape: S): Parser<Parsed<S>> & { readonly fields: readonly string[] } {
  const parse = (value: unknown, path: string) => {
    if (!isPlainObject(value)) return fail(path);
    for (const key of Object.keys(value)) {
      if (!Object.hasOwn(shape, key)) throw new SchemaError("unknown", `${path}.${key}`);
    }
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(shape)) {
      if (!Object.hasOwn(value, key)) return fail(`${path}.${key}`);
      out[key] = shape[key]!(value[key], `${path}.${key}`);
    }
    return out as Parsed<S>;
  };
  return Object.assign(parse, { fields: Object.freeze(Object.keys(shape)) });
}
