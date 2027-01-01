// 배운 문장 조회(learned_fetch·learned_chunk)의 표본 밖 경계, 묶음의 크기와 표본의 내용, 이 쌍을 모르는 앞 판의 상대와 섞였을 때의 동작.
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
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
  LEARNED_FIELD_NAMES,
  type LearnedBundle,
  type LearnedFetch,
  limits,
  OBSERVATION_BUNDLE,
  PULL_BUNDLE,
  SOURCE_BUNDLE,
  STOP_BUNDLE,
  SUPERVISOR_FORBIDDEN_FIELD_NAMES,
} from "../../../src/contract/v2/index.ts";
import { type Awaited } from "../../../src/contract/v2/actions.ts";
import { type Contract, defineContract } from "../../../src/contract/v2/contract.ts";
import { readText } from "../../files.ts";
import { FIXTURE_DIR } from "./cases.ts";
import { learnedBytes, learnedPiece } from "./cases-learned.ts";
import { baseContext, type CaseContext, contextOf, envelope, freshKeys, id, nonceOf, NOW, trustedRaw } from "./support.ts";

const MAX = 32_768;
const KEPT_MS = 2_592_000_000;
const keys = freshKeys();
// 이 쌍을 더하기 전의 계약. 앞 판의 봇과 감독이 쓰는 표다.
const BEFORE = defineContract([COMMON_BUNDLE, STOP_BUNDLE, INPUT_BUNDLE, EVENT_BUNDLE, EFFECTS_BUNDLE, CANDIDATE_BUNDLE, OBSERVATION_BUNDLE, SOURCE_BUNDLE, BASE_BUNDLE, PULL_BUNDLE, KNOWLEDGE_BUNDLE]);

let n = 0x2000;
const fetchMessage = (body: unknown) => envelope(keys, { sender: "front-door", recipient: "supervisor", action: "learned_fetch", request_id: id(++n), nonce: nonceOf(n) }, body);
const chunkMessage = (piece: unknown) => envelope(keys, { sender: "supervisor", recipient: "front-door", action: "learned_chunk", request_id: id(++n), nonce: nonceOf(n) }, { in_reply_to: id(1), piece });
async function verdict(message: Envelope, receiver: "front-door" | "supervisor", over: Partial<CaseContext> = {}, contract: Contract = FRONTDOOR_CONTRACT): Promise<string> {
  const got = await contract.verify(message, contextOf(trustedRaw(keys, receiver), baseContext(receiver, { handshake: "agreed", ...over })));
  // 해석기가 칸을 바꿔 돌려주면 부르는 쪽이 다른 번호를 닫는다.
  if (got.ok) expect(got.body).toEqual(message.body);
  return got.ok ? "ok" : got.reason;
}
const askWith = (body: unknown) => verdict(fetchMessage(body), "supervisor");
const answerWith = (piece: unknown, waiting: Awaited = { action: "learned_fetch", job: null }) => verdict(chunkMessage(piece), "front-door", { awaiting: { [id(1)]: waiting } });
const ascending = (count: number) => Array.from({ length: count }, (_, at) => id(at + 1));

test("묻기의 꼴: 두 목록은 저마다 상한까지이고, 오름차순이며, 거듭되지 않는 소문자 UUID다", async () => {
  expect([limits.LEARNED_REJECTED_MAX, limits.LEARNED_ASK_MAX]).toEqual([20, 40]);
  expect(await askWith({ rejected: ascending(20), ask: ascending(40) })).toBe("ok");
  for (const [name, max] of [["rejected", 20], ["ask", 40]] as const) {
    const withList = (list: unknown) => askWith({ rejected: [], ask: [], [name]: list });
    expect(await withList([]), name).toBe("ok");
    expect(await withList(ascending(max + 1)), name).toBe("body_malformed");
    for (const list of [[id(2), id(1)], [id(1), id(3), id(2)], [id(1), id(1)], [id(1), id(2), id(1)]]) expect(await withList(list), `${name} ${list.join()}`).toBe("body_malformed");
    for (const bad of ["", "note-1", id(0xab).toUpperCase(), `${id(1)}\n`, id(1).replaceAll("-", ""), 1, null]) expect(await withList([bad]), `${name} ${JSON.stringify(bad)}`).toBe("body_malformed");
    for (const list of [null, id(1), { 0: id(1) }]) expect(await withList(list), `${name} ${JSON.stringify(list)}`).toBe("body_malformed");
    expect(await askWith(name === "ask" ? { rejected: [] } : { ask: [] }), name).toBe("body_malformed");
  }
});

test("답의 꼴: 묶음은 1바이트 이상 32,768바이트 이하의 정규 base64url이고, 줄 수 없는 까닭은 held 하나다", async () => {
  expect(limits.LEARNED_MAX_BYTES).toBe(MAX);
  const piece = learnedPiece(learnedBytes([], []));
  const withBytes = (length: number) => answerWith({ ...piece, chunk_b64url: Buffer.alloc(length, 0x61).toString("base64url") });
  expect([await withBytes(0), await withBytes(1), await withBytes(MAX), await withBytes(MAX + 1)]).toEqual(["body_malformed", "ok", "ok", "body_malformed"]);
  for (const chunk of ["YQ==", "a+b/", "YR", "Y Q", null]) expect(await answerWith({ ...piece, chunk_b64url: chunk }), JSON.stringify(chunk)).toBe("body_malformed");
  for (const digest of ["A".repeat(64), "a".repeat(65), `sha256:${"a".repeat(64)}`, null]) expect(await answerWith({ ...piece, bundle_digest: digest }), JSON.stringify(digest)).toBe("body_malformed");
  // 조각 하나가 전부라 위치와 전체 크기를 적는 칸이 없다. 두 갈래의 칸은 섞이지 않는다.
  for (const name of ["offset", "total", "reason", "ledger"]) expect(await answerWith({ ...piece, [name]: "held" }), name).toBe("unknown_field");
  for (const other of [null, [], "held", {}, { state: "empty" }, { state: "unavailable" }, { state: "chunk" }, { state: "unavailable", reason: null }]) expect(await answerWith(other), JSON.stringify(other)).toBe("body_malformed");
});

test("대조: 기다리는 것이 배운 문장 묻기일 때만 받는다. 감독이 답하는 다른 조회를 기다리는 자리면 조각이든 held든 버린다", async () => {
  for (const piece of [learnedPiece(learnedBytes([], [])), { state: "unavailable", reason: "held" }]) {
    expect(await answerWith(piece)).toBe("ok");
    for (const action of ["candidate_fetch", "execution_generation_lookup", "job_lookup", "knowledge_fetch"]) expect(await answerWith(piece, { action, job: null }), action).toBe("reply_mismatch");
  }
});

test("크기: 13자리 시각의 최대 묶음은 들어가고 16자리 시각으로 상한을 넘은 묶음은 거절하며, 상한을 채운 답의 봉투가 틀 안에 든다", async () => {
  const wide = "\u{1D11E}";
  // 지식 글의 경로는 정해진 세 폴더의 .md다. ASCII가 가장 적은 skills/가 120자에서 가장 많은 바이트가 된다.
  const path = `skills/${wide.repeat(110)}.md`;
  const sentence = wide.repeat(200);
  expect([[...path].length, [...sentence].length, Buffer.byteLength(sentence)]).toEqual([120, 200, 800]);
  // 칸마다 가장 긴 값. 바로잡는 문장의 등급은 늘 said다.
  const notes = Array.from({ length: limits.LEARNED_NOTES_MAX }, (_, at) => ({
    note_id: id(0x100 + at),
    input_job_ids: [id(1), id(2), id(3)],
    said_at: NOW + at,
    expires_at: NOW + at + KEPT_MS,
    kind: "preference",
    grade: "said",
    replaces: path,
    sentence,
  }));
  const bytes = learnedBytes(notes, ascending(limits.LEARNED_ASK_MAX));
  expect(notes).toHaveLength(20);
  expect(bytes.length).toBe(32_663);
  expect(await answerWith(learnedPiece(bytes))).toBe("ok");
  const later = notes.map((note, at) => {
    const said_at = 1_000_000_000_000_000 + at;
    return { ...note, said_at, expires_at: said_at + KEPT_MS };
  });
  const over = learnedBytes(later, ascending(limits.LEARNED_ASK_MAX));
  expect(over.length).toBe(32_783);
  expect(await answerWith(learnedPiece(over))).toBe("body_malformed");
  const biggest = chunkMessage(learnedPiece(new Uint8Array(MAX).fill(0x61)));
  expect(new TextEncoder().encode(canonicalJson(biggest as never)).length).toBeLessThanOrEqual(limits.MAX_MESSAGE_BYTES);
});

test("표본의 묶음: 봇이 자기 판독기를 맞추는 바이트가 v2.md의 모양 그대로다", async () => {
  const read = async (name: string) => (JSON.parse(await readText(`${FIXTURE_DIR}/accept/${name}.json`)) as { message: { body: unknown } }).message.body;
  const textOf = async (name: string) => {
    const { piece } = (await read(name)) as { piece: { bundle_digest: string; chunk_b64url: string } };
    const bytes = Buffer.from(piece.chunk_b64url, "base64url");
    expect(piece.bundle_digest, name).toBe(createHash("sha256").update(bytes).digest("hex"));
    // BOM을 벗기지 않고 견준다. 벗기면 앞에 BOM이 붙은 묶음도 같은 글로 보인다.
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  };
  expect(await textOf("learned-chunk-empty")).toBe(`{"v":1,"ledger":"${"5e".repeat(32)}","notes":[],"erase":[]}`);
  const text = await textOf("learned-chunk");
  const bundle = JSON.parse(text) as LearnedBundle;
  expect(Object.keys(bundle)).toEqual(["v", "ledger", "notes", "erase"]);
  for (const note of bundle.notes) expect(Object.keys(note)).toEqual(["note_id", "input_job_ids", "said_at", "expires_at", "kind", "grade", "replaces", "sentence"]);
  expect(JSON.stringify(bundle)).toBe(text);
  expect(bundle.notes.map((note) => note.expires_at - note.said_at)).toEqual([KEPT_MS, KEPT_MS]);
  expect(bundle.notes[0]!.said_at).toBeLessThan(bundle.notes[1]!.said_at);
  // 지울 번호는 물은 것 가운데 하나이고, 기다리는 문장이 아니다.
  const { ask } = (await read("learned-fetch")) as LearnedFetch;
  expect(bundle.notes.map((note) => note.note_id)).toEqual([id(0x119), id(0x118)]);
  expect(bundle.erase).toEqual([ask[1]!]);
  expect(bundle.notes.some((note) => bundle.erase.includes(note.note_id))).toBe(false);
});

test("칸 이름은 금지 이름과 겹치지 않는다", () => {
  const normalize = (name: string) => name.toLowerCase().replace(/[-_\s]/g, "");
  const forbidden = new Set([...FORBIDDEN_FIELD_NAMES, ...SUPERVISOR_FORBIDDEN_FIELD_NAMES].map(normalize));
  for (const name of LEARNED_FIELD_NAMES) expect(forbidden.has(normalize(name)), name).toBe(false);
});

test("섞인 판: 이 쌍을 모르는 상대는 봉투를 unknown_action으로 버리고, 있던 동작의 행은 그대로다", async () => {
  // 새 현관의 묻기를 앞 판의 감독이 받는다. 답이 없으므로 새 현관에는 모름이다.
  expect(await verdict(fetchMessage({ rejected: [], ask: [] }), "supervisor", {}, BEFORE)).toBe("unknown_action");
  // 앞 판의 현관은 묻지 않는다. 새 감독이 답을 잘못 보내도 버린다.
  expect(await verdict(chunkMessage({ state: "unavailable", reason: "held" }), "front-door", {}, BEFORE)).toBe("unknown_action");
  const added = Object.keys(FRONTDOOR_CONTRACT.actions).filter((name) => !Object.hasOwn(BEFORE.actions, name));
  expect(added).toEqual(["learned_fetch", "learned_chunk"]);
  for (const [name, spec] of Object.entries(BEFORE.actions)) expect(FRONTDOOR_CONTRACT.actions[name], name).toEqual(spec);
});
