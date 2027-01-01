// PR 고정 조회(pull_lookup·pull_reply)의 표본 밖 경계와, 이 쌍을 모르는 앞 판의 상대와 섞였을 때의 동작.
import { expect, test } from "bun:test";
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
  OBSERVATION_BUNDLE,
  PULL_BUNDLE,
  PULL_FIELD_NAMES,
  PULL_UNAVAILABLE_REASONS,
  SOURCE_BUNDLE,
  STOP_BUNDLE,
  SUPERVISOR_FORBIDDEN_FIELD_NAMES,
} from "../../../src/contract/v2/index.ts";
import { type Awaited } from "../../../src/contract/v2/actions.ts";
import { type Contract, defineContract } from "../../../src/contract/v2/contract.ts";
import { baseContext, type CaseContext, contextOf, envelope, freshKeys, id, nonceOf, trustedRaw } from "./support.ts";

const keys = freshKeys();
const ASKED = { repository: "example-org/example-app", number: 42 };
const PINNED = { state: "pinned", repository_id: 7, draft: true, base: { commit: "a".repeat(40), tree: "b".repeat(40) }, head: { commit: "c".repeat(40), tree: "d".repeat(40) } };
// 이 쌍을 더하기 전의 계약. 앞 판의 봇과 감독이 쓰는 표다.
const BEFORE = defineContract([COMMON_BUNDLE, STOP_BUNDLE, INPUT_BUNDLE, EVENT_BUNDLE, EFFECTS_BUNDLE, CANDIDATE_BUNDLE, OBSERVATION_BUNDLE, SOURCE_BUNDLE, BASE_BUNDLE]);

let n = 0xf00;
const lookup = (body: unknown): Envelope => {
  n += 1;
  return envelope(keys, { sender: "supervisor", recipient: "front-door", action: "pull_lookup", request_id: id(n), nonce: nonceOf(n) }, body);
};
const reply = (body: unknown): Envelope => {
  n += 1;
  return envelope(keys, { sender: "front-door", recipient: "supervisor", action: "pull_reply", request_id: id(n), nonce: nonceOf(n) }, body);
};
async function verdict(message: Envelope, receiver: "front-door" | "supervisor", over: Partial<CaseContext> = {}, contract: Contract = FRONTDOOR_CONTRACT): Promise<string> {
  const got = await contract.verify(message, contextOf(trustedRaw(keys, receiver), baseContext(receiver, { handshake: "agreed", ...over })));
  return got.ok ? "ok" : got.reason;
}
const askWith = (body: unknown) => verdict(lookup(body), "front-door");
const answerWith = (pull: unknown, awaited: Partial<Awaited> = {}) => {
  const waiting: Awaited = { action: "pull_lookup", job: null, body: ASKED, ...awaited };
  return verdict(reply({ in_reply_to: id(1), ...ASKED, pull }), "supervisor", { awaiting: { [id(1)]: waiting } });
};

test("묻기의 꼴: 저장소 이름과 1 이상의 정수 번호 둘뿐이고 둘 다 있어야 한다", async () => {
  for (const number of [1, 42, Number.MAX_SAFE_INTEGER]) expect(await askWith({ ...ASKED, number }), String(number)).toBe("ok");
  for (const number of [0, -1, "42", null, true, [42]]) expect(await askWith({ ...ASKED, number }), JSON.stringify(number)).toBe("body_malformed");
  for (const repository of ["", "a", "a/b/c", "a/..", "a/b\n", `${ASKED.repository}#42`, null]) expect(await askWith({ ...ASKED, repository }), JSON.stringify(repository)).toBe("body_malformed");
  for (const missing of ["repository", "number"]) expect(await askWith(Object.fromEntries(Object.entries(ASKED).filter(([name]) => name !== missing))), missing).toBe("body_malformed");
  for (const field of ["head", "base", "commit", "branch", "url"]) expect(await askWith({ ...ASKED, [field]: "main" }), field).toBe("unknown_field");
});

test("답의 꼴: 두 커밋과 두 트리는 소문자 40자 전부, 초안은 참·거짓이고, 두 갈래의 칸은 섞이지 않는다", async () => {
  expect(await answerWith(PINNED)).toBe("ok");
  for (const side of ["base", "head"] as const) {
    for (const field of ["commit", "tree"]) {
      for (const value of ["A".repeat(40), "a".repeat(39), "a".repeat(64), `${"a".repeat(40)}\n`, null]) {
        expect(await answerWith({ ...PINNED, [side]: { ...PINNED[side], [field]: value } }), `${side}.${field} ${JSON.stringify(value)}`).toBe("body_malformed");
      }
    }
    expect(await answerWith({ ...PINNED, [side]: null }), side).toBe("body_malformed");
  }
  for (const draft of ["false", 0, null]) expect(await answerWith({ ...PINNED, draft }), JSON.stringify(draft)).toBe("body_malformed");
  for (const value of [0, -1, "7", null]) expect(await answerWith({ ...PINNED, repository_id: value }), JSON.stringify(value)).toBe("body_malformed");
  expect(await answerWith({ ...PINNED, reason: "read_failed" })).toBe("unknown_field");
  expect(await answerWith({ state: "unavailable", reason: "pull_changed", head: PINNED.head })).toBe("unknown_field");
  for (const pull of [null, {}, { state: "unavailable" }, { state: "open" }, "read_failed"]) expect(await answerWith(pull), JSON.stringify(pull)).toBe("body_malformed");
});

test("남의 글이 실릴 칸이 없다: 제목·본문·작성자·브랜치·이름표·오류의 글은 답의 어느 자리에서도 거절된다", async () => {
  for (const name of ["title", "body", "user", "login", "ref", "label", "url", "detail"]) {
    expect(await answerWith({ ...PINNED, [name]: "x" }), `pinned.${name}`).toBe("unknown_field");
    for (const side of ["base", "head"] as const) expect(await answerWith({ ...PINNED, [side]: { ...PINNED[side], [name]: "x" } }), `${side}.${name}`).toBe("unknown_field");
    expect(await answerWith({ state: "unavailable", reason: "read_failed", [name]: "x" }), `unavailable.${name}`).toBe("unknown_field");
  }
});

test("까닭은 여덟이고, 까닭마다 통과한다", async () => {
  // 감독은 까닭마다 다르게 움직인다. 늘리면 앞 판의 상대가 그 답을 통째로 버린다.
  expect([...PULL_UNAVAILABLE_REASONS]).toEqual(["repository_not_allowed", "repository_not_public", "not_configured", "pull_not_found", "pull_closed", "pull_from_fork", "pull_changed", "read_failed"]);
  for (const reason of PULL_UNAVAILABLE_REASONS) expect(await answerWith({ state: "unavailable", reason }), reason).toBe("ok");
});

test("대조: 물은 본문을 보관하지 않은 기다림, 다른 조회의 기다림, 저장소나 번호가 다른 기다림에는 맞지 않는다", async () => {
  const awaited: Partial<Awaited>[] = [
    { body: undefined },
    { body: { repository: ASKED.repository } },
    { body: { ...ASKED, repository: ASKED.repository.toUpperCase() } },
    { body: { ...ASKED, number: 43 } },
    { body: { ...ASKED, number: "42" } },
    { action: "base_lookup" },
  ];
  for (const waiting of awaited) {
    expect(await answerWith(PINNED, waiting), JSON.stringify(waiting)).toBe("reply_mismatch");
    expect(await answerWith({ state: "unavailable", reason: "pull_closed" }, waiting), JSON.stringify(waiting)).toBe("reply_mismatch");
  }
});

test("칸 이름은 금지 이름과 겹치지 않고, 묶음의 두 동작에는 세대와 확정 결과가 없다", () => {
  const normalize = (name: string) => name.toLowerCase().replace(/[-_\s]/g, "");
  const forbidden = new Set([...FORBIDDEN_FIELD_NAMES, ...SUPERVISOR_FORBIDDEN_FIELD_NAMES].map(normalize));
  for (const name of PULL_FIELD_NAMES) expect(forbidden.has(normalize(name)), name).toBe(false);
  const rows = Object.entries(PULL_BUNDLE.actions).map(([name, s]) => [name, s.class, [...s.from].join(","), s.duringClosedIntake, s.duringPolicyMismatch, s.generations, s.parseResult]);
  expect(rows).toEqual([
    ["pull_lookup", "query", "supervisor", true, false, undefined, undefined],
    ["pull_reply", "query", "front-door", true, false, undefined, undefined],
  ]);
});

test("섞인 판: 이 쌍을 모르는 상대는 봉투를 unknown_action으로 버리고, 있던 동작의 행은 그대로다", async () => {
  // 새 감독의 묻기를 앞 판의 현관이 받는다. 답이 없으므로 새 감독에는 모름이다.
  expect(await verdict(lookup(ASKED), "front-door", {}, BEFORE)).toBe("unknown_action");
  // 앞 판의 감독은 묻지 않는다. 새 현관이 답을 잘못 보내도 버린다.
  expect(await verdict(reply({ in_reply_to: id(1), ...ASKED, pull: PINNED }), "supervisor", {}, BEFORE)).toBe("unknown_action");
  const added = Object.keys(FRONTDOOR_CONTRACT.actions).filter((name) => !Object.hasOwn(BEFORE.actions, name));
  expect(added).toEqual(["pull_lookup", "pull_reply", "knowledge_fetch", "knowledge_chunk", "learned_fetch", "learned_chunk"]);
  for (const [name, spec] of Object.entries(BEFORE.actions)) expect(FRONTDOOR_CONTRACT.actions[name], name).toEqual(spec);
});
