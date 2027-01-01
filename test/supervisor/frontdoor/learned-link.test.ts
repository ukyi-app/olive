// 배운 문장 조회에 답하는 길(link.ts의 learned 포트) 시험. 실제 연결과 계약을 지나게 하고, 현관은 이 시험이 봉한 봉투로 흉내 낸다.
import { expect, test } from "bun:test";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { type Envelope, FRONTDOOR_CONTRACT, type LearnedFetch, type LearnedPiece } from "../../../src/contract/v2/index.ts";
import type { AnswerLearned } from "../../../src/supervisor/learned/bundle.ts";
import { createFrontDoorLink, createNonceBook } from "../../../src/supervisor/frontdoor/link.ts";
import { learnedBytes, learnedPiece } from "../../contract/v2/cases-learned.ts";

const NOW = 1_795_046_400_000;
const POLICY = "policy-7";
const [FIRST, SECOND, THIRD] = ["1", "2", "3"].map((n) => `00000000-0000-4000-8000-${n.padStart(12, "0")}`) as [string, string, string];
const ASKED: LearnedFetch = { rejected: [FIRST], ask: [SECOND, THIRD] };
const CHUNK = learnedPiece(learnedBytes([], [THIRD])) as LearnedPiece;
const HELD: LearnedPiece = { state: "unavailable", reason: "held" };

async function linked({ learned, theirs = POLICY }: { learned?: AnswerLearned; theirs?: string | null } = {}) {
  const [front, supervisor] = [generateKeyPairSync("ed25519"), generateKeyPairSync("ed25519")];
  const sent: Envelope[] = [];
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
    setTimer: () => () => {},
    answers: { jobStatus: () => ({ state: "unknown" }), executionGeneration: () => 4 },
    effects: { apply: () => Promise.reject(new Error("no_effects")) },
    ...(learned === undefined ? {} : { learned }),
    replyWaitMs: 5_000,
  });
  const say = (action: string, body: unknown) => {
    const envelope = FRONTDOOR_CONTRACT.seal({ sender: "front-door", recipient: "supervisor", action, request_id: crypto.randomUUID(), issued_at: NOW - 1_000, nonce: randomBytes(16).toString("hex"), body }, front.privateKey);
    return link.receive(envelope).then((result) => ({ result, requestId: envelope.header.request_id }));
  };
  if (theirs !== null) await say("handshake", { policy_revision: theirs });
  sent.length = 0;
  // 그 묻기 하나를 기다리는 현관이 이 봉투를 받는가.
  const acceptedBy = (requestId: string, envelope: Envelope) =>
    FRONTDOOR_CONTRACT.verify(envelope, {
      now: NOW,
      expectedRecipient: "front-door",
      publicKeyFor: (sender) => (sender === "supervisor" ? supervisor.publicKey : undefined),
      handshake: "agreed",
      intakeOpen: true,
      generations: { stop: { known: false }, execution: { known: false } },
      awaiting: (asked) => (asked === requestId ? { action: "learned_fetch", job: null } : undefined),
      nonces: createNonceBook(() => NOW),
    });
  return { sent, say, acceptedBy };
}

test("받은 두 목록을 그대로 넘기고 조각이나 held를 learned_chunk로 싣는다. 현관의 검증기가 그 묻기의 답으로 받고, 포트가 더 준 칸은 싣지 않는다", async () => {
  for (const piece of [CHUNK, HELD]) {
    const asked: unknown[] = [];
    const h = await linked({ learned: (body) => (asked.push(body), Object.assign({ sentence: "새면 안 되는 글" }, piece)) });
    const { result, requestId } = await h.say("learned_fetch", ASKED);
    expect([result, asked]).toEqual([{ kind: "replied", action: "learned_fetch", sent: true }, [ASKED]]);
    expect(h.sent.map(({ header, body }) => [header.action, body])).toEqual([["learned_chunk", { in_reply_to: requestId, piece }]]);
    expect((await h.acceptedBy(requestId, h.sent[0]!)).ok).toBe(true);
  }
});

test("포트가 null이거나 던지거나 꼴이 틀린 조각을 주면 아무것도 싣지 않고, 다음 조회에는 그대로 답한다", async () => {
  const bad = { state: "chunk", bundle_digest: "e".repeat(63), chunk_b64url: "YQ" } as LearnedPiece;
  const ports: AnswerLearned[] = [() => null, () => { throw new Error("고장"); }, () => bad];
  for (const learned of ports) {
    const h = await linked({ learned });
    expect((await h.say("learned_fetch", ASKED)).result).toEqual({ kind: "replied", action: "learned_fetch", sent: false });
    expect(h.sent).toEqual([]);
    expect((await h.say("execution_generation_lookup", {})).result).toMatchObject({ kind: "replied", sent: true });
  }
});

test("포트가 없는 감독은 답하지 않는다. 정책이 어긋났거나 인사 전이면 포트를 부르지 않는다", async () => {
  const off = await linked();
  expect((await off.say("learned_fetch", ASKED)).result).toEqual({ kind: "unhandled", action: "learned_fetch", job: null });
  expect(off.sent).toEqual([]);
  for (const [theirs, reason] of [["policy-8", "policy_mismatch"], [null, "handshake_required"]] as const) {
    let calls = 0;
    const h = await linked({ theirs, learned: () => ((calls += 1), HELD) });
    expect((await h.say("learned_fetch", ASKED)).result).toEqual({ kind: "rejected", reason });
    expect([calls, h.sent]).toEqual([0, []]);
  }
});
