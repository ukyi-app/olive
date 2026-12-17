// request_reply 처리기 후보(reply-tool.ts) 시험: 실제 장부·파일 결과 보관소·현관 링크 위에서 거절 갈래(세션 문맥 모름, 문맥 꼴, 정지·정지 모름,
// 인자 꼴 밖, 지난 세션, 남의 입력)는 장부를 한 번도 부르지 않고, 같은 호출 ID는 새 처리기에서도 같은 job_id이며, 현관의 확정 거절은 성공과
// 다른 거절이고, 정지 중 계속(접수 닫힘)에서는 출력이 나가지 않고, 다시 열리면 다시 내기 루프가 같은 job_id로 낸다. 첫 호출이 장부 모름이면
// 루프의 처음 걸음이 세션·정지·입력을 다시 본다. 현관 쪽은 계약 공개 면으로 봉한 봉투로 흉내 낸다. ID·시각은 지어낸 값이다.
import { expect, test } from "bun:test";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { type Envelope, FRONTDOOR_CONTRACT, type JobStatus } from "../../../src/contract/v2/index.ts";
import type { Ledger } from "../../../src/ledger/index.ts";
import { ledgerAnswers } from "../../../src/supervisor/frontdoor/answers.ts";
import { ledgerCandidates } from "../../../src/supervisor/frontdoor/candidates.ts";
import { type IntakeGate, ledgerAuthority } from "../../../src/supervisor/frontdoor/effects.ts";
import { createFrontDoorLink, createNonceBook, type FrontDoorLink } from "../../../src/supervisor/frontdoor/link.ts";
import { CLOSED_REPLY_SESSION, createRequestReply, type ReplyCallContext, type ReplySession, type ReplySessionPort, type ReplyStop, type ReplyToolRefusal } from "../../../src/supervisor/frontdoor/reply-tool.ts";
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
  // once가 켜져 있으면 다음 등록 조회 한 번이 던진다(처리기가 장부 모름으로 끝나는 첫 호출).
  const fail = { once: false };
  const ledger = new Proxy(real, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (fail.once && prop === "frontDoorReplyCandidate") {
        return () => {
          fail.once = false;
          throw new Error("장부");
        };
      }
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
  const live: { session: ReplySession | null; input: string | null } = { session: SESSION, input: inputJobId };
  const port = sessionPort?.(ctx) ?? {
    context: () => ({ known: true, value: ctx }),
    liveSession: () => ({ known: true, value: live.session }),
    processingInput: () => ({ known: true, value: live.input }),
  };
  // 같은 장부·링크·포트 위의 새 처리기. 처리기가 상태를 갖지 않음을 보는 데 쓴다.
  const make = () =>
    createRequestReply({
      session: port,
      stop: () => stop.value(),
      replies: { ledger, gate: intake, current: () => link, now: () => NOW, random: { bytes: (n) => new Uint8Array(randomBytes(n)) }, backend },
    });
  const tool = make();
  const replySends = () => sent.filter((e) => e.header.action === "reply_candidate").length;
  return { ledger: real, calls, fail, sent, gate, respond, ctx, stop, live, tool, make, replySends };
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
  // 거절 갈래의 "장부 호출 0" 단언이 뜻을 갖는 근거: 성공 길에서는 같은 세는 장치가 센다.
  expect(w.calls.length).toBeGreaterThan(0);
  w.respond.lookup = () => CONFIRMED;
  // 새 처리기로 먼저 부른다: 같은 job_id의 근거는 처리기의 기억이 아니라 장부의 등록(생산자 tool, 키 = 호출 ID)이다.
  const second = await w.make().call({}, { text: "답" });
  expect(second.answer).toEqual(first.answer);
  expect((await w.tool.call({}, { text: "답" })).answer).toEqual(first.answer);
  expect(w.replySends()).toBe(1);
  expect(w.sent.map((e) => e.header.action)).toEqual(["reply_candidate", "job_lookup", "job_lookup"]);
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

test("현관이 답 글을 확정 거절(confirmed, 결과 refused): 성공이 아니라 front_door_refused 거절이고, 같은 호출 ID로 다시 불러도 같다", async () => {
  const w = await world();
  const refused: JobStatus = { state: "confirmed", result: { outcome: "refused" } };
  w.respond.effect = () => refused;
  const first = await w.tool.call({}, { text: "답" });
  expect(first.answer).toEqual({ outcome: "refused", tool: "request_reply", reason: "front_door_refused", field: null });
  w.respond.lookup = () => refused;
  expect((await w.tool.call({}, { text: "답" })).answer).toEqual(first.answer);
  // 현관이 확정한 결과라 루프는 다시 내지 않는다.
  expect(await w.tool.follow(first, { pause: async () => true })).toMatchObject({ kind: "done" });
  expect(w.replySends()).toBe(1);
});

test("follow의 처음 걸음(첫 호출이 장부 모름): 세션이 바뀌었거나 정지·남의 입력이면 새로 등록하지 않고 멈춘다. 그대로면 같은 호출로 낸다", async () => {
  const variants: [string, (w: Awaited<ReturnType<typeof world>>) => void, object][] = [
    ["그대로", () => undefined, { kind: "done" }],
    ["세션 세대 바뀜", (w) => (w.live.session = { ...SESSION, generation: 4 }), { kind: "halted", reason: "session_retired" }],
    ["정지", (w) => (w.stop.value = () => ({ known: true, stopped: true })), { kind: "halted", reason: "stopped" }],
    ["정지 모름", (w) => (w.stop.value = () => ({ known: false })), { kind: "halted", reason: "stop_unknown" }],
    ["처리 중 입력 바뀜", (w) => (w.live.input = id()), { kind: "halted", reason: "not_own_input" }],
  ];
  for (const [name, change, expected] of variants) {
    const w = await world();
    w.fail.once = true;
    const first = await w.tool.call({}, { text: "답" });
    expect(first.answer).toEqual({ outcome: "unknown", tool: "request_reply" });
    expect(first.outcome).toEqual({ kind: "unknown", stage: "ledger" });
    change(w);
    const end = await w.tool.follow(first, { pause: async (_step, round) => round <= 3 });
    expect({ name, end }).toMatchObject({ name, end: expected });
    expect({ name, sends: w.replySends() }).toEqual({ name, sends: name === "그대로" ? 1 : 0 });
  }
});

// follow의 처음 걸음에서 다시 거치는 admit의 두 갈래(reply-tool.ts의 fresh): 세션 포트가 모르면 끝내지 않고 기다렸다가 다시 보고,
// 다시 읽은 문맥이 첫 요청의 입력·호출 ID가 아니면 감독 쪽 결함이라 새로 등록하지 않고 끝낸다.
test("follow의 처음 걸음: 세션 포트 모름은 halt가 아니라 기다림(다시 봄)이고, 다시 읽은 문맥이 요청과 다르면 context_invalid로 끝난다", async () => {
  // 모름 → 기다림: 첫 쉼 뒤 포트가 돌아오면 같은 호출로 낸다.
  const w = await world();
  w.fail.once = true;
  const first = await w.tool.call({}, { text: "답" });
  expect(first.outcome).toEqual({ kind: "unknown", stage: "ledger" });
  let liveAnswers = 0;
  const unknownOnce = { on: true };
  const steps: string[] = [];
  const tool = createRequestReply({
    session: {
      context: () => ({ known: true, value: w.ctx }),
      liveSession: () => {
        liveAnswers += 1;
        if (unknownOnce.on) {
          unknownOnce.on = false;
          return { known: false };
        }
        return { known: true, value: SESSION };
      },
      processingInput: () => ({ known: true, value: w.ctx.inputJobId }),
    },
    stop: () => ({ known: true, stopped: false }),
    replies: { ledger: w.ledger, gate: { intakeOpen: () => true, stopGeneration: () => 0 }, current: () => undefined, now: () => NOW, random: { bytes: (n) => new Uint8Array(randomBytes(n)) }, backend: makeBackendFor() },
  });
  const end = await tool.follow(first, { pause: async (_step, round) => round <= 3, observe: (note) => void (note.kind === "step" && steps.push(`${note.step}:${note.outcome}:${note.reason}`)) });
  // 첫 걸음은 unknown(장부) → wait. 다시 본 admit이 세션 모름이면 unknown(session) → wait(halt가 아님). 그다음 admit이 지나 내부 연산으로 간다.
  expect(steps.slice(0, 2)).toEqual(["wait:unknown:ledger", "wait:unknown:session"]);
  expect(liveAnswers).toBeGreaterThanOrEqual(2);
  expect(end).not.toMatchObject({ kind: "halted" });

  // 문맥 바뀜 → context_invalid: 다시 읽은 문맥의 입력이나 호출 ID가 첫 요청과 다르면 끝낸다.
  for (const change of [(c: ReplyCallContext) => ({ ...c, inputJobId: id() }), (c: ReplyCallContext) => ({ ...c, callId: id() })]) {
    const v = await world();
    v.fail.once = true;
    const once = await v.tool.call({}, { text: "답" });
    expect(once.outcome).toEqual({ kind: "unknown", stage: "ledger" });
    const changed = change(v.ctx);
    v.live.input = changed.inputJobId;
    const moved = createRequestReply({
      session: { context: () => ({ known: true, value: changed }), liveSession: () => ({ known: true, value: SESSION }), processingInput: () => ({ known: true, value: changed.inputJobId }) },
      stop: () => ({ known: true, stopped: false }),
      replies: { ledger: v.ledger, gate: { intakeOpen: () => true, stopGeneration: () => 0 }, current: () => undefined, now: () => NOW, random: { bytes: (n) => new Uint8Array(randomBytes(n)) }, backend: makeBackendFor() },
    });
    expect(await moved.follow(once, { pause: async (_step, round) => round <= 3 })).toEqual({ kind: "halted", reason: "context_invalid" });
    expect(v.replySends()).toBe(0);
  }
});

function makeBackendFor() {
  const made = createFileResultBackend({ dir: tempDir(), maxRecordBytes: 64 * 1024 });
  if (made.status !== "ok") throw new Error("backend");
  return made.backend;
}
