// 저장소 기준 조회(base_lookup·base_reply)의 표본 밖 경계와, 이 쌍을 모르는 앞 판의 상대와 섞였을 때의 동작.
import { expect, test } from "bun:test";
import {
  BASE_BUNDLE,
  BASE_FIELD_NAMES,
  BASE_REPOSITORY,
  BASE_UNAVAILABLE_REASONS,
  CANDIDATE_BUNDLE,
  COMMON_BUNDLE,
  EFFECTS_BUNDLE,
  type Envelope,
  EVENT_BUNDLE,
  FORBIDDEN_FIELD_NAMES,
  FRONTDOOR_CONTRACT,
  INPUT_BUNDLE,
  OBSERVATION_BUNDLE,
  SOURCE_BUNDLE,
  STOP_BUNDLE,
  SUPERVISOR_FORBIDDEN_FIELD_NAMES,
} from "../../../src/contract/v2/index.ts";
import { type Awaited } from "../../../src/contract/v2/actions.ts";
import { type Contract, defineContract } from "../../../src/contract/v2/contract.ts";
import { REPOSITORY } from "../../../src/github/get.ts";
import { baseContext, type CaseContext, contextOf, envelope, freshKeys, id, nonceOf, OTHER_POLICY, POLICY, trustedRaw } from "./support.ts";

const keys = freshKeys();
const ASKED = "example-org/example-app";
const PINNED = { state: "pinned", repository_id: 7, commit: "a".repeat(40), tree: "b".repeat(40) };
// 이 쌍을 더하기 전의 계약. 앞 판의 봇과 감독이 쓰는 표다.
const BEFORE = defineContract([COMMON_BUNDLE, STOP_BUNDLE, INPUT_BUNDLE, EVENT_BUNDLE, EFFECTS_BUNDLE, CANDIDATE_BUNDLE, OBSERVATION_BUNDLE, SOURCE_BUNDLE]);

let n = 0xf00;
const lookup = (body: unknown): Envelope => {
  n += 1;
  return envelope(keys, { sender: "supervisor", recipient: "front-door", action: "base_lookup", request_id: id(n), nonce: nonceOf(n) }, body);
};
const reply = (body: unknown): Envelope => {
  n += 1;
  return envelope(keys, { sender: "front-door", recipient: "supervisor", action: "base_reply", request_id: id(n), nonce: nonceOf(n) }, body);
};
async function verdict(message: Envelope, receiver: "front-door" | "supervisor", over: Partial<CaseContext> = {}, contract: Contract = FRONTDOOR_CONTRACT): Promise<string> {
  const got = await contract.verify(message, contextOf(trustedRaw(keys, receiver), baseContext(receiver, { handshake: "agreed", ...over })));
  return got.ok ? "ok" : got.reason;
}
const askWith = (repository: unknown) => verdict(lookup({ repository }), "front-door");
const answerWith = (base: unknown, awaited: Partial<Awaited> = {}) => {
  const waiting: Awaited = { action: "base_lookup", job: null, body: { repository: ASKED }, ...awaited };
  return verdict(reply({ in_reply_to: id(1), repository: ASKED, base }), "supervisor", { awaiting: { [id(1)]: waiting } });
};

test("저장소 이름: 소유 계정과 저장소 두 마디만 받고, 원본을 받는 쪽과 같은 꼴이다", async () => {
  for (const name of [ASKED, "a/b", `${"a".repeat(39)}/${"b".repeat(100)}`, "o/.github", "o/a_b.c-d"]) expect(await askWith(name), name).toBe("ok");
  for (const name of ["", "a", "a/", "/b", "a/b/c", "a/..", "a/.", "-a/b", "a_b/c", "a/b c", "a/b\n", "a/가", `${"a".repeat(40)}/b`, `a/${"b".repeat(101)}`, "a/b?ref=x", "a/b#c", "a/%2e%2e", null, 1, [ASKED]]) {
    expect(await askWith(name), JSON.stringify(name)).toBe("body_malformed");
  }
  expect([BASE_REPOSITORY.source, BASE_REPOSITORY.flags]).toEqual([REPOSITORY.source, REPOSITORY.flags]);
});

test("답의 꼴: 커밋과 트리는 소문자 40자 전부, ID는 1 이상의 안전 정수이고, 두 갈래의 칸은 섞이지 않는다", async () => {
  expect(await answerWith(PINNED)).toBe("ok");
  for (const field of ["commit", "tree"]) {
    for (const value of ["A".repeat(40), "a".repeat(39), "a".repeat(41), "g".repeat(40), `${"a".repeat(40)}\n`, null]) expect(await answerWith({ ...PINNED, [field]: value }), `${field} ${JSON.stringify(value)}`).toBe("body_malformed");
  }
  for (const value of [-1, "7", null]) expect(await answerWith({ ...PINNED, repository_id: value }), JSON.stringify(value)).toBe("body_malformed");
  expect(await answerWith({ ...PINNED, reason: "read_failed" })).toBe("unknown_field");
  expect(await answerWith({ state: "unavailable", reason: "read_failed", commit: PINNED.commit })).toBe("unknown_field");
  // 감독은 까닭마다 다르게 움직인다. 늘리면 앞 판의 상대가 그 답을 통째로 버린다.
  expect([...BASE_UNAVAILABLE_REASONS]).toEqual(["repository_not_allowed", "not_configured", "read_failed"]);
  for (const base of [null, {}, { state: "unavailable" }, { state: "unknown" }, "read_failed"]) expect(await answerWith(base), JSON.stringify(base)).toBe("body_malformed");
});

test("대조: 물은 본문을 보관하지 않은 기다림과 다른 조회의 기다림에는 맞지 않는다. 대소문자만 다른 저장소도 다른 저장소다", async () => {
  expect(await answerWith(PINNED, { body: undefined })).toBe("reply_mismatch");
  expect(await answerWith({ state: "unavailable", reason: "read_failed" }, { body: undefined })).toBe("reply_mismatch");
  expect(await answerWith(PINNED, { body: { repository: ASKED.toUpperCase() } })).toBe("reply_mismatch");
  expect(await answerWith(PINNED, { action: "source_fetch" })).toBe("reply_mismatch");
});

test("칸 이름은 금지 이름과 겹치지 않고, 묶음의 두 동작에는 세대와 확정 결과가 없다", () => {
  const normalize = (name: string) => name.toLowerCase().replace(/[-_\s]/g, "");
  const forbidden = new Set([...FORBIDDEN_FIELD_NAMES, ...SUPERVISOR_FORBIDDEN_FIELD_NAMES].map(normalize));
  for (const name of BASE_FIELD_NAMES) expect(forbidden.has(normalize(name)), name).toBe(false);
  const rows = Object.entries(BASE_BUNDLE.actions).map(([name, s]) => [name, s.class, [...s.from].join(","), s.duringClosedIntake, s.duringPolicyMismatch, s.generations, s.parseResult]);
  expect(rows).toEqual([
    ["base_lookup", "query", "supervisor", true, false, undefined, undefined],
    ["base_reply", "query", "front-door", true, false, undefined, undefined],
  ]);
});

test("섞인 판: 이 쌍을 모르는 상대는 봉투를 unknown_action으로 버린다. 인사는 두 판이 서로 그대로 받는다", async () => {
  // 새 감독의 묻기를 앞 판의 현관이 받는다. 답이 없으므로 새 감독에는 모름이다.
  expect(await verdict(lookup({ repository: ASKED }), "front-door", {}, BEFORE)).toBe("unknown_action");
  // 앞 판의 감독은 묻지 않는다. 새 현관이 답을 잘못 보내도 버린다.
  expect(await verdict(reply({ in_reply_to: id(1), repository: ASKED, base: PINNED }), "supervisor", {}, BEFORE)).toBe("unknown_action");
  for (const [sender, receiver] of [[FRONTDOOR_CONTRACT, BEFORE], [BEFORE, FRONTDOOR_CONTRACT]] as const) {
    n += 1;
    const hello = sender.seal({ sender: "front-door", recipient: "supervisor", action: "handshake", request_id: id(n), issued_at: baseContext("supervisor").now, nonce: nonceOf(n), body: { policy_revision: POLICY } }, keys["front-door"].privateKey);
    expect(await verdict(hello, "supervisor", { handshake: "none" }, receiver)).toBe("ok");
    n += 1;
    const back = sender.seal({ sender: "supervisor", recipient: "front-door", action: "handshake_reply", request_id: id(n), issued_at: baseContext("supervisor").now, nonce: nonceOf(n), body: { in_reply_to: hello.header.request_id, policy_revision: OTHER_POLICY } }, keys.supervisor.privateKey);
    expect(await verdict(back, "front-door", { handshake: "none", awaiting: { [hello.header.request_id]: { action: "handshake", job: null } } }, receiver)).toBe("ok");
  }
  // 그 뒤에 더한 것은 조회 네 쌍뿐이고, 있던 동작의 행은 같은 객체 그대로다.
  const added = Object.keys(FRONTDOOR_CONTRACT.actions).filter((name) => !Object.hasOwn(BEFORE.actions, name));
  expect(added).toEqual(["base_lookup", "base_reply", "pull_lookup", "pull_reply", "knowledge_fetch", "knowledge_chunk", "learned_fetch", "learned_chunk"]);
  for (const [name, spec] of Object.entries(BEFORE.actions)) expect(FRONTDOOR_CONTRACT.actions[name], name).toEqual(spec);
});
