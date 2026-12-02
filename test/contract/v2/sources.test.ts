// 입력 원문 묶음(src/contract/v2/sources.ts, D-232)의 규칙: 상한과 끝 표시, 묻기와 답의 대조, 원문 칸이 조각 답 한 자리뿐인지,
// B-F05 엄격 검사, 표본의 원문이 공용 벡터와 같은지. 새 효과·확정 결과·세대 예외가 없다는 것도 본다.
import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { canonicalJson, limits as v1Limits } from "../../../src/contract/v1/index.ts";
import {
  EFFECTS_DURING_POLICY_MISMATCH,
  EFFECTS_WITHOUT_GENERATIONS,
  FORBIDDEN_FIELD_NAMES,
  FRONTDOOR_CONTRACT,
  isInputContent,
  limits,
  SOURCE_CONTENT_FIELD,
  SOURCE_FIELD_NAMES,
  SUPERVISOR_FORBIDDEN_FIELD_NAMES,
  sourceDigestOf,
  sourcePieceOf,
} from "../../../src/contract/v2/index.ts";
import { readText } from "../../files.ts";
import { INPUT_JOB, SOURCE_CONTENT, SOURCE_REF_EXAMPLE } from "./cases-inputs.ts";
import { FULL_SOURCE } from "./cases-sources.ts";
import { baseContext, type CaseContext, contextOf, envelope, freshKeys, id, nonceOf, trustedRaw } from "./support.ts";

const keys = freshKeys();
const utf8 = (s: string) => new TextEncoder().encode(s);
const fetchBody = (offset = 0, content: Uint8Array = SOURCE_CONTENT) => ({ input_job_id: INPUT_JOB, source_ref: SOURCE_REF_EXAMPLE.ref, source_digest: sourceDigestOf(content), offset });
let n = 0x300;
const ask = (body: Record<string, unknown>) =>
  envelope(keys, { sender: "supervisor", recipient: "front-door", action: "source_fetch", request_id: id(++n), nonce: nonceOf(n) }, body);
const answer = (asked: ReturnType<typeof ask>, piece: unknown, over: Record<string, unknown> = {}) =>
  envelope(
    keys,
    { sender: "front-door", recipient: "supervisor", action: "source_chunk", request_id: id(++n), nonce: nonceOf(n) },
    { in_reply_to: asked.header.request_id, ...(asked.body as Record<string, unknown>), piece, ...over },
  );
const atSupervisor = (asked: ReturnType<typeof ask>, over: Partial<CaseContext> = {}) =>
  contextOf(trustedRaw(keys, "supervisor"), baseContext("supervisor", { handshake: "agreed", intake_open: true, awaiting: { [asked.header.request_id]: { action: "source_fetch", job: null, body: asked.body } }, ...over }));
const verdict = async (message: ReturnType<typeof ask>, asked: ReturnType<typeof ask>) => {
  const got = await FRONTDOOR_CONTRACT.verify(message, atSupervisor(asked));
  return got.ok ? "ok" : got.reason;
};

test("표본의 짧은 원문은 B-F05 공용 벡터의 바이트이고, 입력 제출 표본의 원문 digest가 그 SHA-256이다", async () => {
  const vector = JSON.parse(await readText("contracts/fixtures/v2/content/b-f05-input-v1.json")) as { bytes_b64url: string; sha256: string; byte_length: number };
  expect(Buffer.from(SOURCE_CONTENT).toString("base64url")).toBe(vector.bytes_b64url);
  expect(SOURCE_CONTENT.length).toBe(vector.byte_length);
  expect(createHash("sha256").update(SOURCE_CONTENT).digest("hex")).toBe(vector.sha256);
  expect(SOURCE_REF_EXAMPLE.digest).toBe(vector.sha256);
  expect(sourceDigestOf(SOURCE_CONTENT)).toBe(vector.sha256);
});

test("상한: 원문 65,536바이트, 조각 32,768바이트, 위치 둘. 후보 내용의 1MiB·32조각(D-80)은 그대로이고, 가장 큰 조각의 봉투가 틀 안에 든다", async () => {
  expect([limits.SOURCE_MAX_BYTES, limits.SOURCE_CHUNK_MAX_BYTES, limits.SOURCE_MAX_CHUNKS, limits.SOURCE_QUOTED_MAX]).toEqual([65_536, 32_768, 2, 2_000]);
  expect([limits.CANDIDATE_MAX_BYTES, limits.CANDIDATE_MAX_CHUNKS]).toEqual([1_048_576, 32]);
  expect(limits.MAX_MESSAGE_BYTES).toBe(v1Limits.MAX_MESSAGE_BYTES);
  const asked = ask(fetchBody(0, FULL_SOURCE));
  const biggest = answer(asked, sourcePieceOf(FULL_SOURCE, 0));
  expect(await verdict(biggest, asked)).toBe("ok");
  const wire = Math.max(utf8(canonicalJson(biggest as never)).length, utf8(JSON.stringify(biggest)).length);
  expect(wire).toBeLessThanOrEqual(limits.MAX_MESSAGE_BYTES);
});

test("끝 표시는 offset + 길이 = total 하나다: 끝에 못 미치는 조각은 꽉 차야 하고, 넘치거나 last 칸이 있으면 거절한다. 두 조각이 다중 바이트 글자의 경계를 걸쳐도 이어 붙이면 원문이다", async () => {
  const first = ask(fetchBody(0, FULL_SOURCE));
  const second = ask(fetchBody(limits.SOURCE_CHUNK_MAX_BYTES, FULL_SOURCE));
  const a = sourcePieceOf(FULL_SOURCE, 0);
  const b = sourcePieceOf(FULL_SOURCE, limits.SOURCE_CHUNK_MAX_BYTES);
  expect(await verdict(answer(first, a), first)).toBe("ok");
  expect(await verdict(answer(second, b), second)).toBe("ok");
  const joined = Buffer.concat([Buffer.from(a.chunk_b64url, "base64url"), Buffer.from(b.chunk_b64url, "base64url")]);
  expect(sourceDigestOf(joined)).toBe(sourceDigestOf(FULL_SOURCE));
  // 첫 조각의 끝 바이트는 세 바이트 글자의 가운데다(UTF-8로 따로 풀 수 없다).
  expect(() => new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(a.chunk_b64url, "base64url"))).toThrow();
  const short = { state: "chunk", total: limits.SOURCE_MAX_BYTES, chunk_b64url: Buffer.from(FULL_SOURCE.subarray(0, limits.SOURCE_CHUNK_MAX_BYTES - 1)).toString("base64url") };
  expect(await verdict(answer(first, short), first)).toBe("body_malformed");
  expect(await verdict(answer(first, { ...a, last: false }), first)).toBe("unknown_field");
  expect(await verdict(answer(second, { ...b, total: limits.SOURCE_MAX_BYTES - 1 }), second)).toBe("body_malformed");
  expect(() => sourcePieceOf(FULL_SOURCE, limits.SOURCE_MAX_BYTES)).toThrow(RangeError);
  expect(() => sourcePieceOf(new Uint8Array(limits.SOURCE_MAX_BYTES + 1), 0)).toThrow(RangeError);
});

test("조회 둘은 감독이 묻고 현관이 답하며, 접수가 닫혀도 받고 정책이 어긋나면 받지 않는다. 세대·확정 결과가 없고 세대 없는 효과와 정책 예외 목록은 그대로다", () => {
  const fetch = FRONTDOOR_CONTRACT.actions.source_fetch!;
  const chunk = FRONTDOOR_CONTRACT.actions.source_chunk!;
  expect([fetch.class, [...fetch.from], fetch.duringClosedIntake, fetch.duringPolicyMismatch, fetch.generations, fetch.parseResult]).toEqual(["query", ["supervisor"], true, false, undefined, undefined]);
  expect([chunk.class, [...chunk.from], chunk.duringClosedIntake, chunk.duringPolicyMismatch, chunk.generations, chunk.parseResult]).toEqual(["query", ["front-door"], true, false, undefined, undefined]);
  expect(chunk.answers?.("source_fetch", FRONTDOOR_CONTRACT.actions)).toBe(true);
  expect(chunk.answers?.("candidate_fetch", FRONTDOOR_CONTRACT.actions)).toBe(false);
  expect([...EFFECTS_WITHOUT_GENERATIONS]).toEqual(["input_cancel", "publication_changed", "merge_observed", "source_forgotten"]);
  expect([...EFFECTS_DURING_POLICY_MISMATCH]).toEqual(["stop_prepare", "stop_commit"]);
});

test("원문 칸은 조각 답의 piece 하나뿐이다: 금지 이름과 겹치지 않고, unavailable·맨 위·묻기에 오면 unknown_field다", async () => {
  const normalize = (name: string) => name.toLowerCase().replace(/[-_\s]/g, "");
  const forbidden = new Set([...FORBIDDEN_FIELD_NAMES, ...SUPERVISOR_FORBIDDEN_FIELD_NAMES].map(normalize));
  expect(SOURCE_CONTENT_FIELD).toBe("chunk_b64url");
  for (const name of SOURCE_FIELD_NAMES) expect(forbidden.has(normalize(name)), name).toBe(false);
  const asked = ask(fetchBody());
  expect(await verdict(answer(asked, { state: "unavailable", chunk_b64url: "YQ" }), asked)).toBe("unknown_field");
  expect(await verdict(answer(asked, { state: "unavailable" }, { chunk_b64url: "YQ" }), asked)).toBe("unknown_field");
  const fetchWithContent = ask({ ...fetchBody(), chunk_b64url: "YQ" });
  const got = await FRONTDOOR_CONTRACT.verify(fetchWithContent, contextOf(trustedRaw(keys, "front-door"), baseContext("front-door", { handshake: "agreed" })));
  expect(got).toEqual({ ok: false, reason: "unknown_field" });
});

test("B-F05 엄격 검사: 공용 벡터·상한 원문·인용 2,000개는 받고, 다시 직렬화하면 바이트가 달라지는 것과 상한 밖은 받지 않는다", () => {
  const encode = (request: string, quoted: unknown[]) => utf8(JSON.stringify({ v: 1, request, quoted }));
  expect(isInputContent(SOURCE_CONTENT)).toBe(true);
  expect(isInputContent(FULL_SOURCE)).toBe(true);
  expect(isInputContent(encode("", []))).toBe(true);
  expect(isInputContent(encode("", Array.from({ length: limits.SOURCE_QUOTED_MAX }, () => "")))).toBe(true);
  const bad: [string, Uint8Array][] = [
    ["빈 바이트", new Uint8Array(0)],
    ["상한 +1", utf8(JSON.stringify({ v: 1, request: "a".repeat(limits.SOURCE_MAX_BYTES - 31), quoted: [] }))],
    ["인용 2,001개", encode("", Array.from({ length: limits.SOURCE_QUOTED_MAX + 1 }, () => ""))],
    ["중복 키", utf8('{"v":1,"request":"a","request":"b","quoted":[]}')],
    ["키 순서", utf8('{"request":"a","v":1,"quoted":[]}')],
    ["공백", utf8('{"v": 1,"request":"a","quoted":[]}')],
    ["끝 개행", utf8('{"v":1,"request":"a","quoted":[]}\n')],
    ["BOM", new Uint8Array([0xef, 0xbb, 0xbf, ...utf8('{"v":1,"request":"a","quoted":[]}')])],
    ["숫자 표기", utf8('{"v":1.0,"request":"a","quoted":[]}')],
    ["판 2", utf8('{"v":2,"request":"a","quoted":[]}')],
    ["비정규 이스케이프", utf8('{"v":1,"request":"\\u0061","quoted":[]}')],
    ["짝 없는 서로게이트", utf8('{"v":1,"request":"\\ud800","quoted":[]}')],
    ["null 인용", utf8('{"v":1,"request":"a","quoted":[null]}')],
    ["추가 칸", utf8('{"v":1,"request":"a","quoted":[],"author":"x"}')],
    ["칸 없음", utf8('{"v":1,"request":"a"}')],
    ["잘못된 UTF-8", new Uint8Array([...utf8('{"v":1,"request":"'), 0xff, ...utf8('","quoted":[]}')])],
    ["여분 데이터", utf8('{"v":1,"request":"a","quoted":[]}{}')],
  ];
  for (const [name, bytes] of bad) expect(isInputContent(bytes), name).toBe(false);
});
