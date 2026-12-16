// request_reply 처리기 후보(reply-tool.ts) 시험: 실제 장부·파일 결과 보관소·현관 링크 위에서 거절 갈래(세션 문맥 모름, 문맥 꼴, 정지·정지 모름,
// 인자 꼴 밖, 지난 세션, 남의 입력)는 장부를 한 번도 부르지 않고, 같은 호출 ID는 같은 job_id이며, 정지 중 계속(접수 닫힘)에서는 출력이
// 나가지 않고, 다시 열리면 다시 내기 루프가 같은 job_id로 낸다. 현관 쪽은 계약 공개 면으로 봉한 봉투로 흉내 낸다. ID·시각은 지어낸 값이다.
import { expect, test } from "bun:test";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { type Envelope, FRONTDOOR_CONTRACT, type JobStatus } from "../../../src/contract/v2/index.ts";
import type { Ledger } from "../../../src/ledger/index.ts";
import { ledgerAnswers } from "../../../src/supervisor/frontdoor/answers.ts";
import { ledgerCandidates } from "../../../src/supervisor/frontdoor/candidates.ts";
import { type IntakeGate, ledgerAuthority } from "../../../src/supervisor/frontdoor/effects.ts";
import { createFrontDoorLink, createNonceBook, type FrontDoorLink } from "../../../src/supervisor/frontdoor/link.ts";
import { CLOSED_REPLY_SESSION, createRequestReply, type ReplyCallContext, type ReplySessionPort, type ReplyStop, type ReplyToolRefusal } from "../../../src/supervisor/frontdoor/reply-tool.ts";
import { createFileResultBackend } from "../../../src/supervisor/scheduler/result-store-file.ts";
import { digest, id, must, NOW, open, ready, tempDir, tempPath } from "../../ledger/helpers.ts";

const POLICY = "policy-7";
const HOUR = 3_600_000;
const CONFIRMED: JobStatus = { state: "confirmed", result: { outcome: "posted" } };
const SESSION = { id: "session-a", generation: 3 };

async function world(sessionPort?: (ctx: ReplyCallContext) => ReplySessionPort) {
  const real = ready(open(tempPath()));
  // 처리기가 장부를 부른 수. 거절 갈래는 0이어야 한다.
  const calls: string[] = [];
  const ledger = new Proxy(real, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? (...args: unknown[]) => (calls.push(String(prop)), value.apply(target, args)) : value;
    },
  }) as Ledger;
  const made = createFileResultBackend({ dir: tempDir(), maxRecordBytes: 64 * 1024 });
  if (made.status !== "ok") throw new Error("backend");
  const backend = made.backend;
  const supervisor = generateKeyPairSync("ed25519");
  const front = generateKeyPairSync("ed25519");
  const sent: Envelope[] = [];
  const gate = { open: true, stop: 0 };
  const respond = { effect: (): JobStatus | null => CONFIRMED, lookup: (): JobStatus | null => ({ state: "unknown" }) };
  const intake: IntakeGate = { intakeOpen: () => gate.open, stopGeneration: () => gate.stop };
  const fromFront = (action: string, body: unknown): Envelope =>
    FRONTDOOR_CONTRACT.seal({ sender: "front-door", recipient: "supervisor", action, request_id: id(), issued_at: NOW, nonce: randomBytes(16).toString("hex"), body }, front.privateKey);
  let link!: FrontDoorLink;
  link = createFrontDoorLink({
    now: () => NOW,
    frontDoorKey: () => front.publicKey,
    seal: (input) => FRONTDOOR_CONTRACT.seal(input, supervisor.privateKey),
    random: { bytes: (n) => new Uint8Array(randomBytes(n)) },
    policyRevision: POLICY,
    // 송신기의 gate와 같은 객체다(runtime/boot.md 정한 것 12).
    authority: ledgerAuthority(real, intake),
    nonces: createNonceBook(() => NOW),
    send: (envelope) => {
      sent.push(envelope);
      const action = envelope.header.action;
      if (action === "handshake_reply" || action === "candidate_chunk") return;
      const body = envelope.body as { job_id: string; action?: string; request_digest?: string };
      const isLookup = action === "job_lookup";
      const job = isLookup ? { job_id: body.job_id, action: body.action as string, request_digest: body.request_digest as string } : { job_id: body.job_id, action, request_digest: envelope.header.body_digest };
      const status = (isLookup ? respond.lookup : respond.effect)();
      if (status === null) return;
      queueMicrotask(() => void link.receive(fromFront("job_status", { in_reply_to: envelope.header.request_id, ...job, status })));
    },
    answers: ledgerAnswers(real),
    effects: { apply: () => ({ state: "unknown" }) },
    candidates: ledgerCandidates({ ledger: real, backend, gate: intake, now: () => NOW, observe: () => undefined }),
    setTimer: (ms, fire) => {
      const t = setTimeout(fire, ms);
      return () => clearTimeout(t);
    },
    replyWaitMs: 20,
  });
  await link.receive(fromFront("handshake", { policy_revision: POLICY }));
  sent.length = 0;
  const inputJobId = id();
  expect(
    must(
      real.applyFrontDoorInput({
        sender: "front-door",
        jobId: inputJobId,
        requestDigest: digest(`input_submit ${inputJobId}`),
        stopGeneration: 0,
        source: "admin",
        sourceRef: { ref: `source-store/${id()}`, digest: digest(`source ${inputJobId}`), expiresAt: NOW + HOUR },
        now: NOW,
      }),
    ).job.outcome,
  ).toBe("queued");
  const ctx: ReplyCallContext = { session: SESSION, inputJobId, callId: id() };
  const stop: { value: () => ReplyStop } = { value: () => ({ known: true, stopped: false }) };
  const port = sessionPort?.(ctx) ?? {
    context: () => ({ known: true, value: ctx }),
    liveSession: () => ({ known: true, value: SESSION }),
    processingInput: () => ({ known: true, value: inputJobId }),
  };
  const tool = createRequestReply({
    session: port,
    stop: () => stop.value(),
    replies: { ledger, gate: intake, current: () => link, now: () => NOW, random: { bytes: (n) => new Uint8Array(randomBytes(n)) }, backend },
  });
  const replySends = () => sent.filter((e) => e.header.action === "reply_candidate").length;
  return { ledger: real, calls, sent, gate, respond, ctx, stop, tool, replySends };
}

test("세션 문맥 모름(세션 계약 전의 닫힌 포트): unknown이고 장부 호출·송신이 0이다", async () => {
  const w = await world(() => CLOSED_REPLY_SESSION);
  expect((await w.tool.call({}, { text: "답" })).answer).toEqual({ outcome: "unknown", tool: "request_reply" });
  expect(w.calls).toEqual([]);
  expect(w.sent).toEqual([]);
});

test("문맥 꼴 밖·정지·정지 모름: 거절이고 장부 호출이 0이다", async () => {
  const bad = await world((ctx) => ({ ...CLOSED_REPLY_SESSION, context: () => ({ known: true, value: { ...ctx, callId: "not-a-uuid" } }) }));
  expect((await bad.tool.call({}, { text: "답" })).answer).toMatchObject({ outcome: "refused", reason: "context_invalid" });
  const w = await world();
  for (const [stop, reason] of [
    [() => ({ known: true, stopped: true }), "stopped"],
    [() => ({ known: false }), "stop_unknown"],
    [() => { throw new Error("정지 읽기"); }, "stop_unknown"],
    [() => ({ known: true, stopped: "no" }), "stop_unknown"],
  ] as [() => ReplyStop, ReplyToolRefusal][]) {
    w.stop.value = stop;
    expect((await w.tool.call({}, { text: "답" })).answer).toEqual({ outcome: "refused", tool: "request_reply", reason, field: null });
  }
  expect([...bad.calls, ...w.calls]).toEqual([]);
  expect(w.sent).toEqual([]);
});

test("인자 꼴 밖(텍스트 하나 밖의 칸, 텍스트가 아님, 빈 글, 상한 초과): 거절이고 장부 호출이 0이다", async () => {
  const w = await world();
  const cases: [unknown, ReplyToolRefusal, string | null][] = [
    [{ text: "답", channel: "c-1" }, "unknown_field", "channel"],
    [{ text: "답", url: "https://example.invalid" }, "unknown_field", "url"],
    [{ text: "답", input_job_id: w.ctx.inputJobId }, "unknown_field", "input_job_id"],
    [{ text: 7 }, "malformed_argument", "text"],
    [{}, "malformed_argument", "text"],
    ["답", "malformed_argument", null],
    [{ text: "" }, "malformed_argument", "text"],
    [{ text: "\ud800" }, "malformed_argument", "text"],
    [{ text: "가".repeat(100_000) }, "too_large", "text"],
  ];
  for (const [args, reason, field] of cases) {
    expect({ args: typeof args, answer: (await w.tool.call({}, args)).answer }).toEqual({ args: typeof args, answer: { outcome: "refused", tool: "request_reply", reason, field } });
  }
  expect(w.calls).toEqual([]);
  expect(w.sent).toEqual([]);
});

test("지난 세션·남의 입력: 거절이고 장부 호출이 0이다. 세션 포트가 모르면 unknown이다", async () => {
  const variants: [(ctx: ReplyCallContext) => Partial<ReplySessionPort>, object][] = [
    [() => ({ liveSession: () => ({ known: true, value: { ...SESSION, generation: 4 } }) }), { outcome: "refused", reason: "session_retired" }],
    [() => ({ liveSession: () => ({ known: true, value: null }) }), { outcome: "refused", reason: "session_retired" }],
    [() => ({ processingInput: () => ({ known: true, value: id() }) }), { outcome: "refused", reason: "not_own_input" }],
    [() => ({ processingInput: () => ({ known: true, value: null }) }), { outcome: "refused", reason: "not_own_input" }],
    [() => ({ processingInput: () => ({ known: false }) }), { outcome: "unknown" }],
    [() => ({ liveSession: () => { throw new Error("세션"); } }), { outcome: "unknown" }],
  ];
  for (const [override, expected] of variants) {
    const w = await world((ctx) => ({
      context: () => ({ known: true, value: ctx }),
      liveSession: () => ({ known: true, value: SESSION }),
      processingInput: () => ({ known: true, value: ctx.inputJobId }),
      ...override(ctx),
    }));
    expect((await w.tool.call({}, { text: "답" })).answer).toMatchObject(expected);
    expect(w.calls).toEqual([]);
    expect(w.sent).toEqual([]);
  }
});

test("같은 호출 ID 두 번: 같은 job_id이고 답 글 출력은 한 번만 실린다. 같은 호출 ID에 다른 텍스트는 retry_conflict다", async () => {
  const w = await world();
  const first = await w.tool.call({}, { text: "답" });
  expect(first.answer).toMatchObject({ outcome: "ok", delivery: "confirmed" });
  w.respond.lookup = () => CONFIRMED;
  const second = await w.tool.call({}, { text: "답" });
  expect(second.answer).toEqual(first.answer);
  expect(w.replySends()).toBe(1);
  expect(w.sent.map((e) => e.header.action)).toEqual(["reply_candidate", "job_lookup"]);
  expect((await w.tool.call({}, { text: "다른 답" })).answer).toMatchObject({ outcome: "refused", reason: "retry_conflict" });
  expect(w.replySends()).toBe(1);
});

test("정지 중 계속(접수 닫힘, 세대 앎): 출력이 나가지 않고 루프는 쉼만 되풀이한다. 다시 열리면 루프가 같은 job_id로 낸다", async () => {
  const w = await world();
  w.gate.open = false;
  const result = await w.tool.call({}, { text: "답" });
  expect(result.answer).toEqual({ outcome: "unknown", tool: "request_reply" });
  expect(result.outcome).toMatchObject({ kind: "not_sent", reason: "intake_closed" });
  const recorded = (result.outcome as { attempt: { job: { job_id: string } } }).attempt.job.job_id;
  const steps: string[] = [];
  const out = await w.tool.follow(result, { pause: async (step, round) => (steps.push(step), round <= 3) });
  expect(out?.kind).toBe("paused_out");
  expect(steps).toEqual(["wait", "wait", "wait", "wait"]);
  expect(w.sent).toEqual([]);

  const end = await w.tool.follow(result, {
    pause: async () => {
      w.gate.open = true;
      return true;
    },
  });
  expect(end).toMatchObject({ kind: "done", last: { kind: "answered", attempt: { job: { job_id: recorded } } } });
  expect(w.replySends()).toBe(1);
});

test("follow: 내부 연산을 부르지 않은 결과(거절·모름)는 따라가지 않는다", async () => {
  const w = await world(() => CLOSED_REPLY_SESSION);
  const result = await w.tool.call({}, { text: "답" });
  expect(await w.tool.follow(result, { pause: async () => true })).toBeNull();
});
