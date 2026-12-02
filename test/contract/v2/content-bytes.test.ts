// 내용 바이트 벡터(contracts/fixtures/v2/content/)의 독립 재현과 B-F05·B-F04 바이트 규칙의 경계(v2.md "입력·취소·이벤트"의
// B-F05·공통 바이트 규칙, "후보 내용 조회"의 B-F04). 직렬화기와 검사기는 이 파일 안에만 둔다: 다른 구현(현관)도 같은 벡터를
// 자기 코드로 대조하므로, 이 시험이 제품 코드나 JSON.stringify 한 줄에 기대면 문서 규칙이 아니라 그 구현을 고정하게 된다.
// 검사기는 JSON.parse를 쓰지 않는다: 중복 키를 조용히 하나로 합쳐 받아 버린다.
import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { CANDIDATE_CHUNK_MAX_BYTES, CANDIDATE_MAX_BYTES } from "../../../src/contract/v2/limits.ts";
import { list, readText } from "../../files.ts";
import { REPLY_CONTENT, REPLY_CONTENT_DIGEST } from "./cases-candidates.ts";
import { FIXTURE_DIR } from "./cases.ts";

const CONTENT_DIR = "contracts/fixtures/v2/content";
const INPUT_MAX_BYTES = 65_536;
const QUOTED_MAX = 2_000;

type Input = { v: 1; request: string; quoted: string[] };
type Reply = { v: 1; text: string };
type Verdict<T> = { ok: true; value: T } | { ok: false; reason: string };

const utf8 = (s: string) => new TextEncoder().encode(s);
const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const cat = (...parts: Uint8Array[]) => Uint8Array.from(parts.flatMap((p) => [...p]));

class Refused extends Error {}

// ---- 직렬화기: 문서의 이스케이프 표를 글자 단위로 옮긴 것 ----
const SHORT: Record<number, string> = { 0x22: '\\"', 0x5c: "\\\\", 0x08: "\\b", 0x09: "\\t", 0x0a: "\\n", 0x0c: "\\f", 0x0d: "\\r" };

function quote(s: unknown): string {
  if (typeof s !== "string") throw new Refused("not_string");
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const d = s.charCodeAt(i + 1);
      if (!(d >= 0xdc00 && d <= 0xdfff)) throw new Refused("lone_surrogate");
      out += s.slice(i, i + 2);
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) throw new Refused("lone_surrogate");
    else if (SHORT[c] !== undefined) out += SHORT[c];
    else if (c < 0x20) out += "\\u" + c.toString(16).padStart(4, "0");
    else out += s[i];
  }
  return out + '"';
}

function exactKeys(value: unknown, keys: string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Refused("not_object");
  if (Object.keys(value).sort().join() !== [...keys].sort().join()) throw new Refused("keys");
  const record = value as Record<string, unknown>;
  if (record.v !== 1) throw new Refused("version");
  return record;
}

function encodeInput(value: unknown): Uint8Array {
  const r = exactKeys(value, ["v", "request", "quoted"]);
  const quoted = r.quoted;
  if (!Array.isArray(quoted)) throw new Refused("not_array");
  if (quoted.length > QUOTED_MAX) throw new Refused("too_many_quoted");
  const items: string[] = [];
  for (let i = 0; i < quoted.length; i++) {
    if (!(i in quoted)) throw new Refused("sparse");
    items.push(quote(quoted[i]));
  }
  const bytes = utf8('{"v":1,"request":' + quote(r.request) + ',"quoted":[' + items.join(",") + "]}");
  if (bytes.length > INPUT_MAX_BYTES) throw new Refused("too_large");
  return bytes;
}

function encodeReply(value: unknown): Uint8Array {
  const r = exactKeys(value, ["v", "text"]);
  if (typeof r.text === "string" && r.text.length === 0) throw new Refused("empty_text");
  const bytes = utf8('{"v":1,"text":' + quote(r.text) + "}");
  if (bytes.length > CANDIDATE_MAX_BYTES) throw new Refused("too_large");
  return bytes;
}

const refusal = (f: () => unknown) => {
  try {
    f();
    return "accepted";
  } catch (e) {
    if (e instanceof Refused) return e.message;
    throw e;
  }
};

// ---- 검사기: 원바이트 → 값. 지문 → 크기 → BOM → UTF-8 → 정확한 글자 차례 ----
class Reader {
  pos = 0;
  constructor(readonly text: string) {}
  lit(s: string) {
    if (!this.text.startsWith(s, this.pos)) throw new Refused("shape");
    this.pos += s.length;
  }
  peek() {
    return this.text[this.pos];
  }
  str(): string {
    this.lit('"');
    let out = "";
    for (;;) {
      const c = this.text[this.pos++];
      if (c === undefined) throw new Refused("shape");
      if (c === '"') return out;
      if (c.charCodeAt(0) < 0x20) throw new Refused("raw_control");
      if (c !== "\\") {
        out += c;
        continue;
      }
      const e = this.text[this.pos++];
      const short = Object.entries(SHORT).find(([, v]) => v === "\\" + e);
      if (short) out += String.fromCharCode(Number(short[0]));
      else if (e === "u") {
        const hex = this.text.slice(this.pos, this.pos + 4);
        this.pos += 4;
        const code = /^00[01][0-9a-f]$/.test(hex) ? parseInt(hex, 16) : -1;
        // 짧은 꼴이 있는 제어 문자, 대문자 16진, 0x20 이상(서로게이트 포함)의 \u 표기는 비정규 표기다.
        if (code < 0 || SHORT[code] !== undefined) throw new Refused("noncanonical_escape");
        out += String.fromCharCode(code);
      } else throw new Refused("noncanonical_escape");
    }
  }
  end() {
    if (this.pos !== this.text.length) throw new Refused("trailing");
  }
}

function open(bytes: Uint8Array, max: number, digest?: string): Reader {
  if (digest !== undefined && sha256(bytes) !== digest) throw new Refused("digest_mismatch");
  if (bytes.length > max) throw new Refused("too_large");
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) throw new Refused("bom");
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Refused("bad_utf8");
  }
  return new Reader(text);
}

function verdict<T>(f: () => T): Verdict<T> {
  try {
    return { ok: true, value: f() };
  } catch (e) {
    if (e instanceof Refused) return { ok: false, reason: e.message };
    throw e;
  }
}

function checkInput(bytes: Uint8Array, digest?: string): Verdict<Input> {
  return verdict(() => {
    const r = open(bytes, INPUT_MAX_BYTES, digest);
    r.lit('{"v":1,"request":');
    const request = r.str();
    r.lit(',"quoted":[');
    const quoted: string[] = [];
    if (r.peek() !== "]") {
      for (;;) {
        quoted.push(r.str());
        if (quoted.length > QUOTED_MAX) throw new Refused("too_many_quoted");
        if (r.peek() !== ",") break;
        r.lit(",");
      }
    }
    r.lit("]}");
    r.end();
    return { v: 1 as const, request, quoted };
  });
}

function checkReply(bytes: Uint8Array, digest?: string): Verdict<Reply> {
  return verdict(() => {
    const r = open(bytes, CANDIDATE_MAX_BYTES, digest);
    r.lit('{"v":1,"text":');
    const text = r.str();
    r.lit("}");
    r.end();
    if (text.length === 0) throw new Refused("empty_text");
    return { v: 1 as const, text };
  });
}

const reasonOf = (v: Verdict<unknown>) => (v.ok ? "accepted" : v.reason);

// ---- 벡터 파일 ----
type VectorFile = { vector: string; status: string; description: string; value: unknown; bytes_b64url: string; byte_length: number; sha256: string };
const readVector = async (name: string) => JSON.parse(await readText(CONTENT_DIR + "/" + name)) as VectorFile;
const bytesOf = (v: VectorFile) => new Uint8Array(Buffer.from(v.bytes_b64url, "base64url"));

// 봇 쪽 사본과 뒤 작업이 이 값을 그대로 쓴다. 값·바이트를 함께 바꾸는 편집도 여기서 잡힌다.
const PINNED = {
  "b-f05-input-v1.json": { vector: "B-F05", byte_length: 53, sha256: "7b682c2aa6aeaeafe68efcbada04c2249d100f9e98a30c4f4652883eba2ff80c" },
  "b-f04-reply-v1.json": { vector: "B-F04", byte_length: 37, sha256: "1a5130123f736fbf77379b0c3599508b10336200b22e75ba9c0cada5cb7e8319" },
} as const;

test("content 벡터: 폴더에는 두 파일뿐이고 봉투 표본 폴더(frontdoor) 밖이라 표본 재생·생성기가 읽지 않는다", async () => {
  expect(await list(CONTENT_DIR + "/**/*")).toEqual(Object.keys(PINNED).sort().map((n) => CONTENT_DIR + "/" + n));
  expect(CONTENT_DIR.startsWith(FIXTURE_DIR + "/")).toBe(false);
  for (const file of await list(FIXTURE_DIR + "/**/*.json")) expect(file.startsWith(CONTENT_DIR + "/"), file).toBe(false);
});

test("content 벡터: 칸이 닫혀 있고, 바이트가 정규 base64url이며, 길이·SHA-256이 고정 값과 같다", async () => {
  for (const [name, pin] of Object.entries(PINNED)) {
    const v = await readVector(name);
    expect(Object.keys(v).sort(), name).toEqual(["byte_length", "bytes_b64url", "description", "sha256", "status", "value", "vector"]);
    expect([v.vector, v.status, v.byte_length, v.sha256], name).toEqual([pin.vector, "candidate", pin.byte_length, pin.sha256]);
    expect(v.bytes_b64url, name).toMatch(/^[A-Za-z0-9_-]+$/);
    const bytes = bytesOf(v);
    expect(Buffer.from(bytes).toString("base64url"), name).toBe(v.bytes_b64url);
    expect(bytes.length, name).toBe(v.byte_length);
    expect(sha256(bytes), name).toBe(v.sha256);
  }
});

test("content 벡터: 논리 값을 이 파일의 직렬화기로 쓴 바이트가 벡터와 바이트 단위로 같고, 검사기가 지문부터 대조해 같은 값으로 읽는다", async () => {
  const input = await readVector("b-f05-input-v1.json");
  expect(input.value).toEqual({ v: 1, request: "둘\n\"셋\"", quoted: ["A", "가"] });
  expect([...encodeInput(input.value)]).toEqual([...bytesOf(input)]);
  expect(checkInput(bytesOf(input), input.sha256)).toEqual({ ok: true, value: input.value as Input });

  const reply = await readVector("b-f04-reply-v1.json");
  expect(reply.value).toEqual({ v: 1, text: "시험 답입니다." });
  expect([...encodeReply(reply.value)]).toEqual([...bytesOf(reply)]);
  expect(checkReply(bytesOf(reply), reply.sha256)).toEqual({ ok: true, value: reply.value as Reply });
});

test("content 벡터: 한 바이트만 바뀌어도 지문 대조에서 거절된다(받는 쪽은 다시 직렬화해 맞추지 않는다)", async () => {
  for (const [name, check] of [
    ["b-f05-input-v1.json", checkInput],
    ["b-f04-reply-v1.json", checkReply],
  ] as const) {
    const v = await readVector(name);
    const bytes = bytesOf(v);
    for (const at of [0, bytes.length >> 1, bytes.length - 1]) {
      const bad = bytes.slice();
      bad[at]! ^= 0x01;
      expect(reasonOf(check(bad, v.sha256)), name + "@" + at).toBe("digest_mismatch");
    }
  }
});

// ---- 공통 바이트 규칙 ----
test("공통 규칙: 직렬화기의 문자열 이스케이프는 서로게이트 밖의 모든 UTF-16 코드 단위에서 ECMAScript JSON.stringify와 같다", () => {
  for (let c = 0; c <= 0xffff; c++) {
    if (c >= 0xd800 && c <= 0xdfff) continue;
    const s = String.fromCharCode(c);
    expect(quote(s), c.toString(16)).toBe(JSON.stringify(s));
  }
  expect(quote("😀")).toBe(JSON.stringify("😀"));
});

test("공통 규칙: 제어 문자·따옴표·역슬래시는 이스케이프하고 /·U+007F·U+2028은 UTF-8 그대로 쓰며, 다른 표기는 비정규라 거절한다", () => {
  const request = Array.from({ length: 0x20 }, (_, c) => String.fromCharCode(c)).join("") + '"\\/\u007f\u2028';
  const bytes = encodeInput({ v: 1, request, quoted: [] });
  const text = new TextDecoder().decode(bytes);
  expect(text).toContain('\\u0000\\u0001');
  expect(text).toContain('\\b\\t\\n\\u000b\\f\\r\\u000e');
  expect(text).toContain('\\u001f\\"\\\\/\u007f\u2028"');
  expect(checkInput(bytes)).toEqual({ ok: true, value: { v: 1, request, quoted: [] } });

  const wrap = (inner: string) => utf8('{"v":1,"request":"' + inner + '","quoted":[]}');
  for (const inner of ["\\/", "\\u0041", "\\u000A", "\\u000a", "\\u0022", "\\ud800", "\\ud83d\\ude00", "\\x41", "\\"]) {
    expect(reasonOf(checkInput(wrap(inner))), inner).toBe(inner === "\\" ? "shape" : "noncanonical_escape");
  }
  expect(reasonOf(checkInput(wrap("a\nb")))).toBe("raw_control");
  expect(reasonOf(checkInput(wrap("a\tb")))).toBe("raw_control");
});

test("공통 규칙: 짧은 꼴이 없는 제어 문자 U+001F는 소문자 \\u001f만 받고, 대문자 \\u001F는 지문이 맞아도 비정규라 거절한다", () => {
  // \u000A처럼 짧은 꼴이 있는 글자는 짧은 꼴 규칙에도 걸려서, 16진 대소문자 규칙만 풀린 검사기를 가려내지 못한다.
  const wrap = (hex: string) => utf8('{"v":1,"request":"a\\u' + hex + 'b","quoted":[]}');
  const lower = wrap("001f");
  const upper = wrap("001F");
  expect([...encodeInput({ v: 1, request: "a\u001fb", quoted: [] })]).toEqual([...lower]);
  expect(checkInput(lower, sha256(lower))).toEqual({ ok: true, value: { v: 1, request: "a\u001fb", quoted: [] } });
  expect(reasonOf(checkInput(upper, sha256(upper)))).toBe("noncanonical_escape");
});

test("공통 규칙: LF·CRLF와 NFC·NFD를 바꾸지 않아 다른 바이트·다른 지문이 되고, 둘 다 받는다", () => {
  const lf = encodeInput({ v: 1, request: "a\nb", quoted: [] });
  const crlf = encodeInput({ v: 1, request: "a\r\nb", quoted: [] });
  const nfc = encodeInput({ v: 1, request: "é", quoted: [] });
  const nfd = encodeInput({ v: 1, request: "é", quoted: [] });
  expect(new Set([lf, crlf, nfc, nfd].map(sha256)).size).toBe(4);
  for (const b of [lf, crlf, nfc, nfd]) expect(checkInput(b).ok).toBe(true);
  expect(checkInput(crlf)).toEqual({ ok: true, value: { v: 1, request: "a\r\nb", quoted: [] } });
});

test("공통 규칙: 짝 없는 서로게이트는 쓰지 않고, 그 UTF-8 꼴(ED A0 80)과 잘못된 UTF-8은 받지 않는다", () => {
  for (const s of ["\ud800", "\udc00", "a\ud800", "\ud800a", "\udc00\ud800"]) {
    expect(refusal(() => encodeInput({ v: 1, request: s, quoted: [] })), JSON.stringify(s)).toBe("lone_surrogate");
    expect(refusal(() => encodeInput({ v: 1, request: "", quoted: [s] })), JSON.stringify(s)).toBe("lone_surrogate");
    expect(refusal(() => encodeReply({ v: 1, text: s }))).toBe("lone_surrogate");
  }
  const head = utf8('{"v":1,"request":"');
  const tail = utf8('","quoted":[]}');
  for (const bad of [[0xed, 0xa0, 0x80], [0xff], [0xc0, 0xaf], [0xea, 0xb0], [0x80]]) {
    expect(reasonOf(checkInput(cat(head, Uint8Array.from(bad), tail))), bad.join(",")).toBe("bad_utf8");
  }
});

test("공통 규칙: BOM, 끝 개행, 구분자 공백, 잘림, 여분 데이터는 거절한다", () => {
  const good = encodeInput({ v: 1, request: "a", quoted: ["b"] });
  const text = new TextDecoder().decode(good);
  expect(reasonOf(checkInput(cat(Uint8Array.from([0xef, 0xbb, 0xbf]), good)))).toBe("bom");
  expect(reasonOf(checkInput(utf8(text + "\n")))).toBe("trailing");
  expect(reasonOf(checkInput(utf8(text + "\r\n")))).toBe("trailing");
  expect(reasonOf(checkInput(utf8(text + "{}")))).toBe("trailing");
  expect(reasonOf(checkInput(utf8(" " + text)))).toBe("shape");
  expect(reasonOf(checkInput(utf8('{"v": 1,"request":"a","quoted":["b"]}')))).toBe("shape");
  expect(reasonOf(checkInput(utf8('{"v":1,"request":"a","quoted":["b", "c"]}')))).toBe("shape");
  expect(reasonOf(checkInput(good.subarray(0, good.length - 1)))).toBe("shape");
  expect(reasonOf(checkInput(new Uint8Array()))).toBe("shape");
  const reply = new TextDecoder().decode(encodeReply({ v: 1, text: "x" }));
  expect(reasonOf(checkReply(utf8(reply + "\n")))).toBe("trailing");
  expect(reasonOf(checkReply(cat(Uint8Array.from([0xef, 0xbb, 0xbf]), utf8(reply))))).toBe("bom");
});

// ---- B-F05 ----
test("B-F05: 키 순서가 다르거나, 칸이 남거나 빠지거나, 키가 중복이거나, 판·타입이 다르면 거절한다", () => {
  const reject = [
    '{"v":1,"quoted":[],"request":""}',
    '{"request":"","v":1,"quoted":[]}',
    '{"v":1,"request":"","quoted":[],"x":1}',
    '{"v":1,"request":"","quoted":[],"v":1}',
    '{"v":1,"request":"a","request":"a","quoted":[]}',
    '{"v":1,"v":1,"request":"","quoted":[]}',
    '{"v":1,"request":""}',
    '{"request":"","quoted":[]}',
    '{"v":2,"request":"","quoted":[]}',
    '{"v":1.0,"request":"","quoted":[]}',
    '{"v":"1","request":"","quoted":[]}',
    '{"v":1,"request":null,"quoted":[]}',
    '{"v":1,"request":"","quoted":[null]}',
    '{"v":1,"request":"","quoted":[1]}',
    '{"v":1,"request":"","quoted":["a",]}',
    '{"v":1,"request":"","quoted":{}}',
    '["v",1]',
  ];
  for (const s of reject) expect(checkInput(utf8(s)).ok, s).toBe(false);
  // JSON.parse만으로는 중복 키가 보이지 않는다(뒤 값이 이긴다). 검사기가 따로 잡아야 하는 이유다.
  expect(JSON.parse('{"v":1,"request":"a","request":"b","quoted":[]}')).toEqual({ v: 1, request: "b", quoted: [] });
});

test("B-F05: 논리 값의 키 차례와 무관하게 한 바이트로 쓰고, 칸이 다르거나 문자열이 아니거나 희소 배열이면 쓰지 않는다", () => {
  const canonical = encodeInput({ v: 1, request: "둘\n\"셋\"", quoted: ["A", "가"] });
  expect([...encodeInput({ quoted: ["A", "가"], request: "둘\n\"셋\"", v: 1 })]).toEqual([...canonical]);
  expect(refusal(() => encodeInput({ v: 1, request: "", quoted: [], x: 1 }))).toBe("keys");
  expect(refusal(() => encodeInput({ request: "", quoted: [] }))).toBe("keys");
  expect(refusal(() => encodeInput({ v: 2, request: "", quoted: [] }))).toBe("version");
  expect(refusal(() => encodeInput({ v: 1, request: 1, quoted: [] }))).toBe("not_string");
  expect(refusal(() => encodeInput({ v: 1, request: "", quoted: "a" }))).toBe("not_array");
  expect(refusal(() => encodeInput({ v: 1, request: "", quoted: [null] }))).toBe("not_string");
  expect(refusal(() => encodeInput({ v: 1, request: "", quoted: [1] }))).toBe("not_string");
  // biome-ignore lint: 희소 배열을 일부러 만든다
  expect(refusal(() => encodeInput({ v: 1, request: "", quoted: [, "a"] }))).toBe("sparse");
});

test("B-F05: 빈 요청·빈 인용·빈 배열은 문자열·배열 그대로 보존해 받는다", () => {
  for (const value of [
    { v: 1, request: "", quoted: [] },
    { v: 1, request: "", quoted: [""] },
    { v: 1, request: "x", quoted: ["", ""] },
  ]) {
    const bytes = encodeInput(value);
    expect(checkInput(bytes), JSON.stringify(value)).toEqual({ ok: true, value: value as Input });
  }
  expect(new TextDecoder().decode(encodeInput({ v: 1, request: "", quoted: [] }))).toBe('{"v":1,"request":"","quoted":[]}');
});

test("B-F05: 완성된 바이트는 65,536까지 받고 65,537은 쓰지도 받지도 않는다(자르지 않는다)", () => {
  const empty = encodeInput({ v: 1, request: "", quoted: [] }).length;
  const at = (n: number) => ({ v: 1, request: "a".repeat(n - empty), quoted: [] });
  const exact = encodeInput(at(65_536));
  expect(exact.length).toBe(65_536);
  expect(checkInput(exact).ok).toBe(true);
  expect(refusal(() => encodeInput(at(65_537)))).toBe("too_large");
  const over = utf8('{"v":1,"request":"' + "a".repeat(65_537 - empty) + '","quoted":[]}');
  expect(over.length).toBe(65_537);
  expect(reasonOf(checkInput(over))).toBe("too_large");
  // 다중 바이트로 채워도 세는 것은 글자 수가 아니라 UTF-8 바이트다.
  const ko = { v: 1, request: "가".repeat(Math.floor((65_536 - empty) / 3)) + "a".repeat((65_536 - empty) % 3), quoted: [] };
  expect(encodeInput(ko).length).toBe(65_536);
  expect(refusal(() => encodeInput({ ...ko, request: ko.request + "a" }))).toBe("too_large");
});

test("B-F05: 인용은 2,000개까지 받고 2,001개는 크기 안이어도 쓰지도 받지도 않는다", () => {
  const exact = encodeInput({ v: 1, request: "", quoted: Array(2_000).fill("") });
  expect(checkInput(exact).ok).toBe(true);
  expect(refusal(() => encodeInput({ v: 1, request: "", quoted: Array(2_001).fill("") }))).toBe("too_many_quoted");
  const over = utf8('{"v":1,"request":"","quoted":[' + Array(2_001).fill('""').join(",") + "]}");
  expect(over.length).toBeLessThan(65_536);
  expect(reasonOf(checkInput(over))).toBe("too_many_quoted");
});

test("B-F05: 다중 바이트 글자가 32,768바이트 조각 경계를 걸쳐도 이은 바이트는 같은 지문으로 받고, 조각 하나만으로는 UTF-8로 읽히지 않는다", () => {
  expect(CANDIDATE_CHUNK_MAX_BYTES).toBe(32_768);
  const prefix = utf8('{"v":1,"request":"').length;
  for (const [ch, width, back] of [
    ["가", 3, 1],
    ["가", 3, 2],
    ["😀", 4, 1],
    ["😀", 4, 3],
  ] as const) {
    // 글자의 첫 바이트를 경계 앞 back 바이트에 둔다.
    const value = { v: 1, request: "a".repeat(32_768 - back - prefix) + ch + "b".repeat(100), quoted: ["끝"] };
    const bytes = encodeInput(value);
    expect(bytes.length).toBe(prefix + 32_768 - back - prefix + width + 100 + '","quoted":["끝"]}'.length + 2);
    const first = bytes.subarray(0, 32_768);
    const second = bytes.subarray(32_768);
    expect(() => new TextDecoder("utf-8", { fatal: true }).decode(first), ch + back).toThrow();
    const joined = cat(first, second);
    expect(sha256(joined)).toBe(sha256(bytes));
    expect(checkInput(joined, sha256(bytes)), ch + back).toEqual({ ok: true, value: value as Input });
  }
  // 상한 크기는 꽉 찬 조각 정확히 둘이다.
  expect(65_536 / CANDIDATE_CHUNK_MAX_BYTES).toBe(2);
});

// ---- B-F04 ----
test("B-F04: 키 순서·추가·누락·중복 칸, 빈 답(후보), 판이 다르면 거절한다", () => {
  for (const s of [
    '{"text":"x","v":1}',
    '{"v":1,"text":"x","to":"y"}',
    '{"v":1,"text":"x","text":"x"}',
    '{"v":1}',
    '{"v":2,"text":"x"}',
    '{"v":1,"text":["x"]}',
    '{"v":1,"text":"x"} ',
  ]) {
    expect(checkReply(utf8(s)).ok, s).toBe(false);
  }
  expect(reasonOf(checkReply(utf8('{"v":1,"text":""}')))).toBe("empty_text");
  expect(refusal(() => encodeReply({ v: 1, text: "" }))).toBe("empty_text");
  expect(refusal(() => encodeReply({ v: 1, text: "x", to: "y" }))).toBe("keys");
  expect([...encodeReply({ text: "시험 답입니다.", v: 1 })]).toEqual([...encodeReply({ v: 1, text: "시험 답입니다." })]);
  // 유니코드 스칼라 한 개(서로게이트 쌍 하나)도 한 글자다.
  expect(checkReply(encodeReply({ v: 1, text: "😀" })).ok).toBe(true);
});

test("B-F04: 전송 상한(CANDIDATE_MAX_BYTES 1,048,576바이트)까지 받고 +1은 거절한다", () => {
  expect(CANDIDATE_MAX_BYTES).toBe(1_048_576);
  const empty = utf8('{"v":1,"text":""}').length;
  const exact = encodeReply({ v: 1, text: "a".repeat(1_048_576 - empty) });
  expect(exact.length).toBe(1_048_576);
  expect(checkReply(exact).ok).toBe(true);
  expect(refusal(() => encodeReply({ v: 1, text: "a".repeat(1_048_577 - empty) }))).toBe("too_large");
});

test("B-F04: 직렬화기를 거치지 않고 만든 1,048,577바이트 정규 답은 지문이 맞아도 받는 쪽이 too_large로 거절한다", () => {
  // 쓰는 쪽 거절만 보면 받는 쪽 상한이 풀려도 시험이 통과한다. 바이트는 리터럴로 직접 만든다.
  const empty = utf8('{"v":1,"text":""}').length;
  const over = utf8('{"v":1,"text":"' + "a".repeat(1_048_577 - empty) + '"}');
  expect(over.length).toBe(1_048_577);
  expect(reasonOf(checkReply(over, sha256(over)))).toBe("too_large");
});

test("B-F04: B-F12 전송 표본의 합성 평문은 전송 표본 그대로이고, B-F04 답 글로는 읽히지 않는다", async () => {
  const chunk = JSON.parse(await readText(FIXTURE_DIR + "/accept/candidate-chunk.json")) as {
    message: { body: { candidate_digest: string; piece: { chunk_b64url: string; total: number } } };
  };
  const body = chunk.message.body;
  const bytes = new Uint8Array(Buffer.from(body.piece.chunk_b64url, "base64url"));
  expect([...bytes]).toEqual([...REPLY_CONTENT]);
  expect([body.candidate_digest, body.piece.total]).toEqual([REPLY_CONTENT_DIGEST, REPLY_CONTENT.length]);
  expect(sha256(bytes)).toBe(REPLY_CONTENT_DIGEST);
  expect(reasonOf(checkReply(bytes))).toBe("shape");
  expect(reasonOf(checkInput(bytes))).toBe("shape");
});
