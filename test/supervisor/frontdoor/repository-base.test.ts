// 저장소 기준 조회(repository-base.ts) 시험. 실제 연결(link.ts)과 계약을 지나게 하고, 현관은 이 시험이 봉한 봉투로 흉내 낸다.
import { expect, test } from "bun:test";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { COMMON_BUNDLE, type Envelope, FRONTDOOR_CONTRACT, STOP_BUNDLE } from "../../../src/contract/v2/index.ts";
import { defineContract } from "../../../src/contract/v2/contract.ts";
import { createFrontDoorLink, createNonceBook, type FrontDoorLink } from "../../../src/supervisor/frontdoor/link.ts";
import { readRepositoryBase } from "../../../src/supervisor/frontdoor/repository-base.ts";

const NOW = 1_795_046_400_000;
const POLICY = "policy-7";
const ASKED = "example-org/example-app";
const PINNED = { state: "pinned", repository_id: 7, commit: "a".repeat(40), tree: "b".repeat(40) };
const flush = () => Bun.sleep(0);

async function linked(theirs = POLICY) {
  const front = generateKeyPairSync("ed25519");
  const supervisor = generateKeyPairSync("ed25519");
  const sent: Envelope[] = [];
  const timers: { ms: number; fire: () => void }[] = [];
  const link = createFrontDoorLink({
    now: () => NOW,
    frontDoorKey: () => front.publicKey,
    seal: (input) => FRONTDOOR_CONTRACT.seal(input, supervisor.privateKey),
    random: { bytes: (length) => new Uint8Array(randomBytes(length)) },
    policyRevision: POLICY,
    // 정지로 접수가 닫혔고 세대를 모르는 감독. 조회는 그래도 오간다.
    authority: () => ({ intakeOpen: false, generations: { stop: { known: false }, execution: { known: false } } }),
    nonces: createNonceBook(() => NOW),
    send: (envelope) => void sent.push(envelope),
    setTimer: (ms, fire) => {
      timers.push({ ms, fire });
      return () => {};
    },
    answers: { jobStatus: () => ({ state: "unknown" }), executionGeneration: () => undefined },
    effects: { apply: () => Promise.reject(new Error("no_effects")) },
    replyWaitMs: 5_000,
  });
  const say = (action: string, body: unknown) =>
    link.receive(FRONTDOOR_CONTRACT.seal({ sender: "front-door", recipient: "supervisor", action, request_id: crypto.randomUUID(), issued_at: NOW - 1_000, nonce: randomBytes(16).toString("hex"), body }, front.privateKey));
  await say("handshake", { policy_revision: theirs });
  const lookups = () => sent.filter((e) => e.header.action === "base_lookup");
  const reply = (base: unknown, repository = ASKED) => say("base_reply", { in_reply_to: lookups().at(-1)!.header.request_id, repository, base });
  return { link, sent, timers, lookups, reply };
}

test("현관이 답한 기준과 까닭 셋을 그대로 돌려주고, 묻기에는 저장소 이름 하나만 싣는다", async () => {
  const h = await linked();
  const pinned = readRepositoryBase(() => h.link, ASKED);
  await flush();
  expect(h.lookups().map((e) => e.body)).toEqual([{ repository: ASKED }]);
  expect(await h.reply(PINNED)).toEqual({ kind: "answered", action: "base_reply" });
  expect(await pinned).toEqual({ kind: "pinned", repository: ASKED, repositoryId: 7, commit: "a".repeat(40), tree: "b".repeat(40) });
  for (const reason of ["repository_not_allowed", "not_configured", "read_failed"] as const) {
    const asked = readRepositoryBase(() => h.link, ASKED);
    await flush();
    await h.reply({ state: "unavailable", reason });
    expect(await asked).toEqual({ kind: "unavailable", reason });
  }
});

test("다른 저장소의 답은 거절되어 기다림을 끝내지 않고, 뒤에 온 바른 답을 받는다", async () => {
  const h = await linked();
  const asked = readRepositoryBase(() => h.link, ASKED);
  await flush();
  expect(await h.reply({ ...PINNED, commit: "c".repeat(40) }, "example-org/example-web")).toEqual({ kind: "rejected", reason: "reply_mismatch" });
  expect(await h.reply({ state: "unavailable", reason: "read_failed" }, "example-org/example-web")).toEqual({ kind: "rejected", reason: "reply_mismatch" });
  await h.reply(PINNED);
  expect(await asked).toMatchObject({ kind: "pinned", commit: "a".repeat(40) });
});

test("답이 없으면 unavailable이 아니라 unknown이다: 시간 초과, 취소, 끊김, 연결 없음, 정책이 어긋난 연결", async () => {
  const h = await linked();
  const late = readRepositoryBase(() => h.link, ASKED, { waitMs: 1_234 });
  await flush();
  expect(h.timers.at(-1)!.ms).toBe(1_234);
  h.timers.at(-1)!.fire();
  expect(await late).toEqual({ kind: "unknown", cause: "timeout" });
  expect(await h.reply(PINNED)).toEqual({ kind: "rejected", reason: "reply_mismatch" });
  const stop = new AbortController();
  const cancelled = readRepositoryBase(() => h.link, ASKED, { signal: stop.signal });
  await flush();
  stop.abort();
  expect(await cancelled).toEqual({ kind: "unknown", cause: "timeout" });
  const cut = readRepositoryBase(() => h.link, ASKED);
  await flush();
  h.link.close();
  expect(await cut).toEqual({ kind: "unknown", cause: "disconnected" });
  expect(await readRepositoryBase(() => undefined, ASKED)).toEqual({ kind: "unknown", cause: "disconnected" });
  const other = await linked("policy-8");
  expect(await readRepositoryBase(() => other.link, ASKED)).toEqual({ kind: "unknown", cause: "disconnected" });
  expect(other.lookups()).toEqual([]);
});

test("저장소 이름이 될 수 없는 글은 묻지 않고 repository_not_allowed다", async () => {
  const h = await linked();
  for (const name of ["", "example-app", "https://github.com/a/b", "a/b/c", "a/..", "a/b\n"]) {
    expect(await readRepositoryBase(() => h.link, name), JSON.stringify(name)).toEqual({ kind: "unavailable", reason: "repository_not_allowed" });
  }
  expect(h.lookups()).toEqual([]);
});

test("이 묻기를 넘기지 않는 감싸기는 모름으로 숨기지 않고 던진다", async () => {
  const h = await linked();
  const { lookupRepositoryBase: _dropped, ...wrapped } = h.link;
  await expect(readRepositoryBase(() => wrapped as FrontDoorLink, ASKED)).rejects.toThrow("lookupRepositoryBase");
});

test("앞 판의 현관: 묻기를 버리므로 모름이고, 그 연결의 다른 조회는 그대로 답을 받는다", async () => {
  const h = await linked();
  const asked = readRepositoryBase(() => h.link, ASKED);
  await flush();
  // 앞 판의 표에는 이 동작이 없어 서명을 보기 전에 버린다.
  const before = defineContract([COMMON_BUNDLE, STOP_BUNDLE]);
  const got = await before.verify(h.lookups()[0]!, {
    now: NOW, expectedRecipient: "front-door", publicKeyFor: () => undefined, handshake: "agreed", intakeOpen: true,
    generations: { stop: { known: false }, execution: { known: false } }, awaiting: () => undefined, nonces: createNonceBook(() => NOW),
  });
  expect(got).toEqual({ ok: false, reason: "unknown_action" });
  const record = h.link.readStopRecord();
  await flush();
  const stopLookup = h.sent.at(-1)!;
  expect(stopLookup.header.action).toBe("stop_record_lookup");
  expect(h.link.handshake()).toBe("agreed");
  h.timers.at(-2)!.fire();
  expect(await asked).toEqual({ kind: "unknown", cause: "timeout" });
  expect(h.link.handshake()).toBe("agreed");
  h.link.close();
  expect(await record).toEqual({ answered: false, cause: "disconnected" });
});
