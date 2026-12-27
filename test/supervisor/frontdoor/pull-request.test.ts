// PR 고정 조회(link.ts의 lookupPullRequest) 시험. 실제 연결과 계약을 지나게 하고, 현관은 이 시험이 봉한 봉투로 흉내 낸다.
import { expect, test } from "bun:test";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { COMMON_BUNDLE, type Envelope, FRONTDOOR_CONTRACT, PULL_UNAVAILABLE_REASONS, STOP_BUNDLE } from "../../../src/contract/v2/index.ts";
import { defineContract } from "../../../src/contract/v2/contract.ts";
import { createFrontDoorLink, createNonceBook } from "../../../src/supervisor/frontdoor/link.ts";

const NOW = 1_795_046_400_000;
const POLICY = "policy-7";
const NAME = "example-org/example-app";
const ASKED = { repository: NAME, number: 42 };
const PINNED = { state: "pinned", repository_id: 7, draft: false, base: { commit: "a".repeat(40), tree: "b".repeat(40) }, head: { commit: "c".repeat(40), tree: "d".repeat(40) } };
const flush = () => Bun.sleep(0);

async function linked(theirs: string | null = POLICY) {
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
  if (theirs !== null) await say("handshake", { policy_revision: theirs });
  const lookups = () => sent.filter((e) => e.header.action === "pull_lookup");
  const reply = (pull: unknown, asked: Record<string, unknown> = ASKED) => say("pull_reply", { in_reply_to: lookups().at(-1)!.header.request_id, ...asked, pull });
  return { link, sent, timers, lookups, reply };
}

test("현관이 답한 두 커밋과 까닭 여덟을 그대로 돌려주고, 묻기에는 저장소 이름과 번호만 싣는다", async () => {
  const h = await linked();
  const pinned = h.link.lookupPullRequest(NAME, 42);
  await flush();
  expect(h.lookups().map((e) => e.body)).toEqual([ASKED]);
  expect(await h.reply(PINNED)).toEqual({ kind: "answered", action: "pull_reply" });
  expect(await pinned).toEqual({ answered: true, pull: PINNED } as never);
  for (const reason of PULL_UNAVAILABLE_REASONS) {
    const asked = h.link.lookupPullRequest(NAME, 42);
    await flush();
    await h.reply({ state: "unavailable", reason });
    expect(await asked).toEqual({ answered: true, pull: { state: "unavailable", reason } });
  }
});

test("다른 PR의 답은 거절되어 기다림을 끝내지 않고, 뒤에 온 바른 답을 받는다", async () => {
  const h = await linked();
  const asked = h.link.lookupPullRequest(NAME, 42);
  await flush();
  for (const other of [{ ...ASKED, number: 43 }, { ...ASKED, repository: "example-org/example-web" }]) {
    expect(await h.reply({ ...PINNED, repository_id: 9 }, other)).toEqual({ kind: "rejected", reason: "reply_mismatch" });
  }
  await h.reply(PINNED);
  expect(await asked).toMatchObject({ answered: true, pull: { repository_id: 7 } });
});

test("답이 없으면 현관이 정한 까닭이 아니라 모름이다: 시간 초과, 취소, 끊김, 인사 전, 정책이 어긋난 연결", async () => {
  const h = await linked();
  const late = h.link.lookupPullRequest(NAME, 42, { waitMs: 1_234 });
  await flush();
  expect(h.timers.at(-1)!.ms).toBe(1_234);
  h.timers.at(-1)!.fire();
  expect(await late).toEqual({ answered: false, cause: "timeout" });
  expect(await h.reply(PINNED)).toEqual({ kind: "rejected", reason: "reply_mismatch" });
  const stop = new AbortController();
  const cancelled = h.link.lookupPullRequest(NAME, 42, { signal: stop.signal });
  await flush();
  stop.abort();
  expect(await cancelled).toEqual({ answered: false, cause: "timeout" });
  const cut = h.link.lookupPullRequest(NAME, 42);
  await flush();
  h.link.close();
  expect(await cut).toEqual({ answered: false, cause: "disconnected" });
  for (const theirs of [null, "policy-8"]) {
    const other = await linked(theirs);
    expect(await other.link.lookupPullRequest(NAME, 42)).toEqual({ answered: false, cause: "disconnected" });
    expect(other.lookups()).toEqual([]);
  }
});

test("저장소 이름이나 번호의 꼴이 틀리면 싣지 않고 던진다", async () => {
  const h = await linked();
  for (const [name, number] of [["a/b/c", 42], [NAME, 0], [NAME, 1.5], [NAME, Number.NaN]] as const) {
    await expect(h.link.lookupPullRequest(name, number)).rejects.toThrow();
  }
  expect(h.lookups()).toEqual([]);
});

test("앞 판의 현관: 묻기를 버리므로 모름이고, 연결의 인사 상태는 그대로다", async () => {
  const h = await linked();
  const asked = h.link.lookupPullRequest(NAME, 42);
  await flush();
  // 앞 판의 표에는 이 동작이 없어 서명을 보기 전에 버린다.
  const got = await defineContract([COMMON_BUNDLE, STOP_BUNDLE]).verify(h.lookups()[0]!, {
    now: NOW, expectedRecipient: "front-door", publicKeyFor: () => undefined, handshake: "agreed", intakeOpen: true,
    generations: { stop: { known: false }, execution: { known: false } }, awaiting: () => undefined, nonces: createNonceBook(() => NOW),
  });
  expect(got).toEqual({ ok: false, reason: "unknown_action" });
  h.timers.at(-1)!.fire();
  expect(await asked).toEqual({ answered: false, cause: "timeout" });
  expect(h.link.handshake()).toBe("agreed");
});
