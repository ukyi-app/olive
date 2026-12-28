// 지식 글 조회(link.ts의 fetchKnowledgePiece) 시험. 실제 연결과 계약을 지나게 하고, 현관은 이 시험이 봉한 봉투로 흉내 낸다.
import { expect, test } from "bun:test";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { COMMON_BUNDLE, type Envelope, FRONTDOOR_CONTRACT, KNOWLEDGE_UNAVAILABLE_REASONS, STOP_BUNDLE } from "../../../src/contract/v2/index.ts";
import { defineContract } from "../../../src/contract/v2/contract.ts";
import { createFrontDoorLink, createNonceBook } from "../../../src/supervisor/frontdoor/link.ts";

const NOW = 1_795_046_400_000;
const POLICY = "policy-7";
const COMMIT = "3c".repeat(20);
const FIRST = { commit: null, offset: 0 };
const NEXT = { commit: COMMIT, offset: 32_768 };
// 조각 둘로 나뉘는 묶음(40,000바이트)의 두 조각. 링크는 바이트를 해석하지 않는다.
const BYTES = Buffer.alloc(40_000, 0x61);
const pieceAt = (offset: number) => ({ state: "chunk", commit: COMMIT, bundle_digest: "e".repeat(64), total: BYTES.length, chunk_b64url: BYTES.subarray(offset, offset + 32_768).toString("base64url") });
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
  const fetches = () => sent.filter((e) => e.header.action === "knowledge_fetch");
  const reply = (piece: unknown, asked: { commit: string | null; offset: number } = FIRST) =>
    say("knowledge_chunk", { in_reply_to: fetches().at(-1)!.header.request_id, asked_commit: asked.commit, offset: asked.offset, piece });
  return { link, sent, timers, say, fetches, reply };
}

test("첫 묻기의 답에서 받은 커밋으로 다음 조각을 묻고, 까닭 넷을 그대로 돌려준다. 묻기에는 커밋과 위치만 싣는다", async () => {
  const h = await linked();
  const first = h.link.fetchKnowledgePiece(FIRST);
  await flush();
  expect(await h.reply(pieceAt(0))).toEqual({ kind: "answered", action: "knowledge_chunk" });
  const got = await first;
  expect(got).toEqual({ answered: true, piece: pieceAt(0) } as never);
  if (!got.answered || got.piece.state !== "chunk") throw new Error("조각이 아니다");
  const second = h.link.fetchKnowledgePiece({ commit: got.piece.commit, offset: 32_768 });
  await flush();
  await h.reply(pieceAt(32_768), NEXT);
  expect(await second).toEqual({ answered: true, piece: pieceAt(32_768) } as never);
  expect(h.fetches().map((e) => e.body)).toEqual([FIRST, NEXT]);
  for (const reason of KNOWLEDGE_UNAVAILABLE_REASONS) {
    const asked = h.link.fetchKnowledgePiece(NEXT);
    await flush();
    await h.reply({ state: "unavailable", reason }, NEXT);
    expect(await asked).toEqual({ answered: true, piece: { state: "unavailable", reason } });
  }
});

test("다른 커밋이나 위치의 답은 거절되어 기다림을 끝내지 않고, 뒤에 온 바른 답을 받는다. 부른 쪽이 객체를 바꿔도 대조는 실은 값으로 한다", async () => {
  const h = await linked();
  const mine: { commit: string | null; offset: number } = { ...NEXT };
  const asked = h.link.fetchKnowledgePiece(mine);
  await flush();
  const other = "4d".repeat(20);
  mine.commit = other;
  for (const echoed of [{ ...NEXT, commit: other }, { ...NEXT, offset: 65_536 }, FIRST]) {
    expect(await h.reply({ state: "unavailable", reason: "changed" }, echoed)).toEqual({ kind: "rejected", reason: "reply_mismatch" });
  }
  await h.reply(pieceAt(32_768), NEXT);
  expect(await asked).toMatchObject({ answered: true, piece: { commit: COMMIT } });
});

test("답이 없으면 현관이 정한 까닭이 아니라 모름이다: 시간 초과, 취소, 끊김, 인사 전, 정책이 어긋난 연결", async () => {
  const h = await linked();
  const late = h.link.fetchKnowledgePiece(FIRST, { waitMs: 1_234 });
  await flush();
  expect(h.timers.at(-1)!.ms).toBe(1_234);
  h.timers.at(-1)!.fire();
  expect(await late).toEqual({ answered: false, cause: "timeout" });
  expect(await h.reply(pieceAt(0))).toEqual({ kind: "rejected", reason: "reply_mismatch" });
  const stop = new AbortController();
  const cancelled = h.link.fetchKnowledgePiece(FIRST, { signal: stop.signal });
  await flush();
  stop.abort();
  expect(await cancelled).toEqual({ answered: false, cause: "timeout" });
  const cut = h.link.fetchKnowledgePiece(FIRST);
  await flush();
  h.link.close();
  expect(await cut).toEqual({ answered: false, cause: "disconnected" });
  const sent = h.fetches().length;
  expect(await h.link.fetchKnowledgePiece(FIRST)).toEqual({ answered: false, cause: "disconnected" });
  expect(h.fetches()).toHaveLength(sent);
  for (const theirs of [null, "policy-8"]) {
    const other = await linked(theirs);
    expect(await other.link.fetchKnowledgePiece(FIRST)).toEqual({ answered: false, cause: "disconnected" });
    expect(other.fetches()).toEqual([]);
  }
});

test("커밋이나 위치의 꼴이 틀리면 싣지 않고 던진다", async () => {
  const h = await linked();
  for (const asked of [{ commit: null, offset: 32_768 }, { commit: "main", offset: 0 }, { commit: COMMIT, offset: 262_144 }, { commit: COMMIT, offset: -1 }]) {
    // 실려 버린 묻기는 답도 시간 초과도 없어 끝나지 않는다. 기다리는 대신 그 상태를 값으로 본다.
    const ended = h.link.fetchKnowledgePiece(asked).then(() => "answered", () => "threw");
    expect(await Promise.race([ended, flush().then(() => "waiting")]), JSON.stringify(asked)).toBe("threw");
  }
  expect(h.fetches()).toEqual([]);
});

test("앞 판의 현관: 묻기를 버리므로 시간 초과이고, 연결은 남아 다음 조회가 그대로 오간다", async () => {
  const h = await linked();
  const asked = h.link.fetchKnowledgePiece(FIRST);
  await flush();
  // 앞 판의 표에는 이 동작이 없어 서명을 보기 전에 버린다.
  const got = await defineContract([COMMON_BUNDLE, STOP_BUNDLE]).verify(h.fetches()[0]!, {
    now: NOW, expectedRecipient: "front-door", publicKeyFor: () => undefined, handshake: "agreed", intakeOpen: true,
    generations: { stop: { known: false }, execution: { known: false } }, awaiting: () => undefined, nonces: createNonceBook(() => NOW),
  });
  expect(got).toEqual({ ok: false, reason: "unknown_action" });
  h.timers.at(-1)!.fire();
  expect(await asked).toEqual({ answered: false, cause: "timeout" });
  expect(h.link.handshake()).toBe("agreed");
  const record = h.link.readStopRecord();
  await flush();
  await h.say("stop_record", { in_reply_to: h.sent.at(-1)!.header.request_id, record: { state: "absent" } });
  expect(await record).toEqual({ answered: true, record: { state: "absent" } });
});
