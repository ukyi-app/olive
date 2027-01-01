// 지식 글 조회(knowledge_fetch·knowledge_chunk)의 표본 밖 경계와, 이 쌍을 모르는 앞 판의 상대와 섞였을 때의 동작.
import { expect, test } from "bun:test";
import { canonicalJson } from "../../../src/contract/v1/index.ts";
import {
  BASE_BUNDLE,
  CANDIDATE_BUNDLE,
  COMMON_BUNDLE,
  EFFECTS_BUNDLE,
  type Envelope,
  EVENT_BUNDLE,
  FORBIDDEN_FIELD_NAMES,
  FRONTDOOR_CONTRACT,
  INPUT_BUNDLE,
  KNOWLEDGE_BUNDLE,
  KNOWLEDGE_FIELD_NAMES,
  KNOWLEDGE_UNAVAILABLE_REASONS,
  limits,
  OBSERVATION_BUNDLE,
  PULL_BUNDLE,
  SOURCE_BUNDLE,
  STOP_BUNDLE,
  SUPERVISOR_FORBIDDEN_FIELD_NAMES,
} from "../../../src/contract/v2/index.ts";
import { type Awaited } from "../../../src/contract/v2/actions.ts";
import { type Contract, defineContract } from "../../../src/contract/v2/contract.ts";
import { list, readText } from "../../files.ts";
import { FIXTURE_DIR } from "./cases.ts";
import { FULL_KNOWLEDGE, KNOWLEDGE_COMMIT, knowledgePiece, SMALL_KNOWLEDGE } from "./cases-knowledge.ts";
import { baseContext, type CaseContext, contextOf, envelope, freshKeys, id, nonceOf, trustedRaw } from "./support.ts";

const CHUNK = 32_768;
const MAX = 262_144;
const keys = freshKeys();
const FIRST = { commit: null, offset: 0 };
const NEXT = { commit: KNOWLEDGE_COMMIT, offset: CHUNK };
// 이 쌍을 더하기 전의 계약. 앞 판의 봇과 감독이 쓰는 표다.
const BUNDLES_BEFORE = [COMMON_BUNDLE, STOP_BUNDLE, INPUT_BUNDLE, EVENT_BUNDLE, EFFECTS_BUNDLE, CANDIDATE_BUNDLE, OBSERVATION_BUNDLE, SOURCE_BUNDLE, BASE_BUNDLE, PULL_BUNDLE];
const BEFORE = defineContract(BUNDLES_BEFORE);
// 이 쌍까지 더한 판. 뒤에 다른 묶음이 더해져도 이 쌍의 앞뒤만 견준다.
const WITH_PAIR = defineContract([...BUNDLES_BEFORE, KNOWLEDGE_BUNDLE]);

let n = 0x1000;
const fetchMessage = (body: unknown) => envelope(keys, { sender: "supervisor", recipient: "front-door", action: "knowledge_fetch", request_id: id(++n), nonce: nonceOf(n) }, body);
const chunkMessage = (body: unknown) => envelope(keys, { sender: "front-door", recipient: "supervisor", action: "knowledge_chunk", request_id: id(++n), nonce: nonceOf(n) }, body);
async function verdict(message: Envelope, receiver: "front-door" | "supervisor", over: Partial<CaseContext> = {}, contract: Contract = FRONTDOOR_CONTRACT): Promise<string> {
  const got = await contract.verify(message, contextOf(trustedRaw(keys, receiver), baseContext(receiver, { handshake: "agreed", ...over })));
  return got.ok ? "ok" : got.reason;
}
const askWith = (body: unknown) => verdict(fetchMessage(body), "front-door");
type Asked = { commit: string | null; offset: number };
const replyBody = (piece: unknown, asked: Asked) => ({ in_reply_to: id(1), asked_commit: asked.commit, offset: asked.offset, piece });
const answerWith = (piece: unknown, asked: Asked = FIRST, awaited: Partial<Awaited> = {}) => {
  const waiting: Awaited = { action: "knowledge_fetch", job: null, body: asked, ...awaited };
  return verdict(chunkMessage(replyBody(piece, asked)), "supervisor", { awaiting: { [id(1)]: waiting } });
};
const bytesOf = (length: number) => Buffer.alloc(length, 0x61).toString("base64url");

test("묻기의 꼴: 커밋(null이나 40자)과 위치 둘뿐이고, 커밋 없는 묻기는 0에서만 시작한다. 저장소·브랜치·경로를 실을 칸이 없다", async () => {
  for (const body of [FIRST, NEXT, { ...NEXT, offset: 0 }, { ...NEXT, offset: MAX - 1 }]) expect(await askWith(body), JSON.stringify(body)).toBe("ok");
  for (const offset of [1, CHUNK, MAX - 1]) expect(await askWith({ commit: null, offset }), String(offset)).toBe("body_malformed");
  for (const offset of [-1, MAX, "0", null]) expect(await askWith({ ...NEXT, offset }), JSON.stringify(offset)).toBe("body_malformed");
  for (const commit of ["", "main", "A".repeat(40), "a".repeat(39), "a".repeat(41), `${"a".repeat(40)}\n`, 0]) expect(await askWith({ ...NEXT, commit }), JSON.stringify(commit)).toBe("body_malformed");
  for (const body of [{ commit: null }, { offset: 0 }, {}]) expect(await askWith(body), JSON.stringify(body)).toBe("body_malformed");
  for (const field of ["repository", "branch", "ref", "path", "url", "digest"]) {
    for (const base of [FIRST, NEXT]) expect(await askWith({ ...base, [field]: "main" }), field).toBe("unknown_field");
  }
});

test("상한: 묶음 262,144바이트, 조각 32,768바이트. 바로 안은 받고 바로 밖은 거절하며, 가장 큰 조각의 봉투가 틀 안에 든다", async () => {
  expect([limits.KNOWLEDGE_MAX_BYTES, limits.KNOWLEDGE_CHUNK_MAX_BYTES]).toEqual([MAX, CHUNK]);
  expect(FULL_KNOWLEDGE.length).toBe(MAX);
  const full = knowledgePiece(FULL_KNOWLEDGE, 0);
  expect(await answerWith(full)).toBe("ok");
  expect(await answerWith({ ...full, total: MAX + 1 })).toBe("body_malformed");
  // 조각 길이: 꽉 찬 조각만 끝이 아닐 수 있고, 한 바이트라도 넘거나 모자라면 거절이다.
  for (const length of [CHUNK - 1, CHUNK + 1]) expect(await answerWith({ ...full, chunk_b64url: bytesOf(length) }), String(length)).toBe("body_malformed");
  // 끝 조각은 짧아도 되지만 total과 맞아야 한다. 꽉 찬 끝 조각도 받는다.
  expect(await answerWith({ ...full, total: CHUNK })).toBe("ok");
  expect(await answerWith({ ...full, total: CHUNK - 1 })).toBe("body_malformed");
  const tail = { ...full, chunk_b64url: bytesOf(1) };
  const atEnd = { commit: KNOWLEDGE_COMMIT, offset: MAX - 1 };
  expect(await answerWith(tail, atEnd)).toBe("ok");
  expect(await answerWith({ ...tail, chunk_b64url: bytesOf(2) }, atEnd)).toBe("body_malformed");
  for (const total of [0, -1, "1", null]) expect(await answerWith({ ...tail, total }), JSON.stringify(total)).toBe("body_malformed");
  const biggest = chunkMessage(replyBody(knowledgePiece(FULL_KNOWLEDGE, CHUNK), NEXT));
  expect(new TextEncoder().encode(canonicalJson(biggest as never)).length).toBeLessThanOrEqual(limits.MAX_MESSAGE_BYTES);
});

test("조각의 꼴: 커밋과 digest는 소문자 16진 전부, 내용은 패딩 없는 정규 base64url이고, 두 갈래의 칸은 섞이지 않는다", async () => {
  const piece = knowledgePiece(SMALL_KNOWLEDGE, 0);
  expect(await answerWith(piece)).toBe("ok");
  for (const commit of ["A".repeat(40), "a".repeat(39), `${"a".repeat(40)}\n`, null]) expect(await answerWith({ ...piece, commit }), JSON.stringify(commit)).toBe("body_malformed");
  for (const digest of ["A".repeat(64), "a".repeat(63), "a".repeat(65), `sha256:${"a".repeat(64)}`, null]) expect(await answerWith({ ...piece, bundle_digest: digest }), JSON.stringify(digest)).toBe("body_malformed");
  for (const chunk of ["", "YQ==", "a+b/", "YR", "Y Q", null]) expect(await answerWith({ ...piece, total: 1, chunk_b64url: chunk }), JSON.stringify(chunk)).toBe("body_malformed");
  for (const name of ["commit", "bundle_digest", "total", "chunk_b64url"]) expect(await answerWith(Object.fromEntries(Object.entries(piece).filter(([key]) => key !== name))), name).toBe("body_malformed");
  for (const name of ["last", "reason", "path", "repository"]) expect(await answerWith({ ...piece, [name]: "x" }), name).toBe("unknown_field");
  for (const name of ["commit", "total", "detail", "url"]) expect(await answerWith({ state: "unavailable", reason: "read_failed", [name]: "x" }), name).toBe("unknown_field");
  for (const other of [null, {}, { state: "unavailable" }, { state: "empty" }, "read_failed"]) expect(await answerWith(other), JSON.stringify(other)).toBe("body_malformed");
});

test("까닭은 넷이고, 까닭마다 통과 표본이 하나씩 있다", async () => {
  expect([...KNOWLEDGE_UNAVAILABLE_REASONS]).toEqual(["not_configured", "read_failed", "too_large", "changed"]);
  for (const reason of KNOWLEDGE_UNAVAILABLE_REASONS) expect(await answerWith({ state: "unavailable", reason }), reason).toBe("ok");
  for (const reason of ["repository_not_found", "NOT_CONFIGURED", "", null]) expect(await answerWith({ state: "unavailable", reason }), JSON.stringify(reason)).toBe("body_malformed");
  // 봇은 이 표본의 사본을 재생한다. 까닭을 더하고 표본을 더하지 않으면 봇이 모르는 까닭이 조용히 생긴다.
  const sampled: unknown[] = [];
  for (const file of await list(`${FIXTURE_DIR}/accept/knowledge-chunk*.json`)) {
    const { piece } = (JSON.parse(await readText(file)) as { message: { body: { piece: { state: string; reason?: string } } } }).message.body;
    if (piece.state === "unavailable") sampled.push(piece.reason);
  }
  expect(sampled.sort()).toEqual([...KNOWLEDGE_UNAVAILABLE_REASONS].sort());
});

test("대조: 다른 커밋·다른 위치·다른 묻기를 기다리는 자리의 답은 조각이든 줄 수 없음이든 버린다", async () => {
  const piece = knowledgePiece(FULL_KNOWLEDGE, CHUNK);
  expect(await answerWith(piece, NEXT)).toBe("ok");
  const awaited: Partial<Awaited>[] = [
    { body: undefined },
    { body: { commit: KNOWLEDGE_COMMIT } },
    { body: { offset: CHUNK } },
    { body: { ...NEXT, commit: "4d".repeat(20) } },
    { body: { ...NEXT, commit: null } },
    { body: { ...NEXT, offset: CHUNK * 2 } },
    { action: "source_fetch" },
    { action: "base_lookup" },
  ];
  for (const waiting of awaited) {
    expect(await answerWith(piece, NEXT, waiting), JSON.stringify(waiting)).toBe("reply_mismatch");
    expect(await answerWith({ state: "unavailable", reason: "changed" }, NEXT, waiting), JSON.stringify(waiting)).toBe("reply_mismatch");
  }
  // 기다리는 요청의 ID가 아니면 본문이 모두 맞아도 다른 묻기의 답이다.
  expect(await verdict(chunkMessage({ ...replyBody(piece, NEXT), in_reply_to: id(2) }), "supervisor", { awaiting: { [id(1)]: { action: "knowledge_fetch", job: null, body: NEXT } } })).toBe("reply_mismatch");
});

test("칸 이름은 금지 이름과 겹치지 않는다", () => {
  const normalize = (name: string) => name.toLowerCase().replace(/[-_\s]/g, "");
  const forbidden = new Set([...FORBIDDEN_FIELD_NAMES, ...SUPERVISOR_FORBIDDEN_FIELD_NAMES].map(normalize));
  for (const name of KNOWLEDGE_FIELD_NAMES) expect(forbidden.has(normalize(name)), name).toBe(false);
});

test("섞인 판: 이 쌍을 모르는 상대는 봉투를 unknown_action으로 버리고, 있던 동작의 행은 그대로다", async () => {
  // 새 감독의 묻기를 앞 판의 현관이 받는다. 답이 없으므로 새 감독에는 모름이다.
  expect(await verdict(fetchMessage(FIRST), "front-door", {}, BEFORE)).toBe("unknown_action");
  // 앞 판의 감독은 묻지 않는다. 새 현관이 답을 잘못 보내도 버린다.
  expect(await verdict(chunkMessage(replyBody(knowledgePiece(SMALL_KNOWLEDGE, 0), FIRST)), "supervisor", {}, BEFORE)).toBe("unknown_action");
  const added = Object.keys(WITH_PAIR.actions).filter((name) => !Object.hasOwn(BEFORE.actions, name));
  expect(added).toEqual(["knowledge_fetch", "knowledge_chunk"]);
  for (const [name, spec] of Object.entries(BEFORE.actions)) expect(FRONTDOOR_CONTRACT.actions[name], name).toEqual(spec);
});
