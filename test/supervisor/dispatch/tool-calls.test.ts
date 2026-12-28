// 도구 호출 모듈(tool-calls.ts)의 갈래를 가짜 서버(쓰기 기록)와 대역 장부로 본다. 실제 연결·장부 위의 한 바퀴는 tool-calls-loopback.test.ts다.
// 기대값은 세션 입출력 판(src/contract/session-io.md "값 틀과 원문"·"구현이 지킬 것")과 tool-calls.ts의 거절 표에서 정한다.
import { expect, test } from "bun:test";
import { generateKeyPairSync, getRandomValues } from "node:crypto";
import { sealSessionEnvelope, valueDigestOf, type Verified, verifySessionEnvelope } from "../../../src/contract/session-io/index.ts";
import { INSERT_WAIT_MS } from "../../../src/session/input.ts";
import { TOOL_WAIT_MS } from "../../../src/session/tools.ts";
import { createToolCalls, PENDING_CALLS_MAX, RECEIPT_WAIT_MS, type ToolCallNote, type ToolHandler } from "../../../src/supervisor/dispatch/tool-calls.ts";
import { SUPERVISOR_ENV, settingsFromEnv } from "../../../src/main/supervisor.ts";
import { PUBLICATION_HOLD_MS } from "../../../src/supervisor/frontdoor/publication-tool.ts";
import { FRONT_REPLY_MARGIN_MS } from "../../../src/supervisor/runtime/boot.ts";
import { id, NOW, SESSION_EXECUTOR } from "../../ledger/helpers.ts";

const keys = generateKeyPairSync("ed25519");
const supervisorKeys = generateKeyPairSync("ed25519");
const RUN = id();
const SESSION = { sessionId: id(), generation: 2, runId: RUN };
const nonce = () => Buffer.from(getRandomValues(new Uint8Array(16))).toString("hex");

async function verifiedCall(args: Uint8Array, callId: string = id(), at = NOW, tool = "echo"): Promise<Verified> {
  const envelope = sealSessionEnvelope(
    {
      sender: SESSION_EXECUTOR,
      recipient: "supervisor",
      action: "tool_call",
      request_id: id(),
      stop_generation: 0,
      run_generation: 1,
      issued_at: at,
      nonce: nonce(),
      body: { call_id: callId, run_id: RUN, input_job_id: id(), tool, value_digest: valueDigestOf(args), value_length: args.length },
    },
    keys.privateKey,
  );
  const verified = await verifySessionEnvelope(envelope, {
    now: at,
    expectedRecipient: "supervisor",
    publicKeyFor: () => keys.publicKey,
    stopGeneration: 0,
    stopSyncChallenge: null,
    runGeneration: () => 1,
    nonces: { consume: () => true },
  });
  if (!verified.ok) throw new Error(verified.reason);
  return verified;
}

function world(handler: ToolHandler = async (_facts, args) => ({ outcome: "ok", echoed: args }), live: { sessionId: string; generation: number; runId: string } | null = SESSION) {
  const clock = { now: NOW };
  const writes: { connection: number; frame: Uint8Array }[] = [];
  const notes: ToolCallNote[] = [];
  const wire = { recognized: { value: 7 as number | null } };
  const session = { value: live };
  // 영수증 흉내: waiting이면 기다릴 전달이 있다. watching은 영수증이 왔을 때 부를 함수, timers는 건 상한이다.
  const receipts = { waiting: false, watching: new Set<() => void>(), timers: [] as { ms: number; fire: () => void }[], timerThrows: false };
  const calls = createToolCalls({
    ledger: { liveSession: () => ({ known: true, value: session.value }) },
    gate: { stopGeneration: () => 0 },
    signer: { seal: (input) => sealSessionEnvelope(input, supervisorKeys.privateKey) },
    wire: {
      recognized: () => wire.recognized.value,
      writeFrame: (connection, _principal, frame, options) => {
        const refusal = options.lastCheck();
        if (refusal !== null) return { kind: "not_written", reason: "refused", refusal };
        writes.push({ connection, frame: frame.slice() });
        options.settled("flushed");
        return { kind: "written" };
      },
    },
    clock: { now: () => clock.now },
    random: { bytes: (n) => getRandomValues(new Uint8Array(n)) },
    handlers: { echo: handler, start_worker: handler, worker_status: handler },
    watchReceipt: (_runId, _inputJobId, done) => {
      if (!receipts.waiting) return null;
      receipts.watching.add(done);
      return () => void receipts.watching.delete(done);
    },
    setTimer: (ms, fire) => {
      if (receipts.timerThrows) throw new Error("타이머");
      receipts.timers.push({ ms, fire });
      return () => {};
    },
    observe: (note) => notes.push(note),
  });
  return { clock, writes, notes, wire, session, receipts, calls };
}

const bytesOf = (text: string) => new TextEncoder().encode(text);
const answers = (notes: ToolCallNote[]) => notes.filter((n) => n.kind === "answer");
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test("짝지은 값만 처리기에 가고 답은 메타·값 두 틀로 그 연결에 실린다. 넘겨받은 값 바이트는 쓴 뒤 0으로 채운다", async () => {
  const w = world();
  const args = bytesOf(JSON.stringify({ x: 1 }));
  const call = await verifiedCall(args);
  w.calls.onCall(7, call);
  const value = { id: (call.body as { call_id: string }).call_id, digest: valueDigestOf(args), value: args.slice() };
  w.calls.onValue(7, value);
  await w.calls.stop();
  expect(value.value.every((b) => b === 0)).toBe(true);
  expect(w.writes.map((x) => x.connection)).toEqual([7, 7]);
  expect(answers(w.notes)).toEqual([{ kind: "answer", outcome: "written", reason: null, connection: 7, tool: "echo", answer: "ok" }]);
});

test("메타 없이 온 값, 다른 연결의 값은 처리기에 닿지 않고 0으로 채워 버린다(답 없음)", async () => {
  let handled = 0;
  const w = world(async () => ((handled += 1), {}));
  const args = bytesOf("{}");
  const call = await verifiedCall(args);
  const stray = { id: id(), digest: valueDigestOf(args), value: args.slice() };
  w.calls.onValue(7, stray);
  w.calls.onCall(7, call);
  const other = { id: (call.body as { call_id: string }).call_id, digest: valueDigestOf(args), value: args.slice() };
  w.calls.onValue(8, other);
  await w.calls.stop();
  expect(stray.value.every((b) => b === 0) && other.value.every((b) => b === 0)).toBe(true);
  expect(handled).toBe(0);
  expect(w.writes).toEqual([]);
  expect(w.notes.filter((n) => n.kind === "value")).toEqual([
    { kind: "value", outcome: "unmatched", connection: 7 },
    { kind: "value", outcome: "unmatched", connection: 8 },
  ]);
});

test("메타 봉투의 시한(정각 포함)이 지난 뒤 온 값은 value_missing으로 답하고 처리기를 부르지 않는다", async () => {
  let handled = 0;
  const w = world(async () => ((handled += 1), {}));
  const args = bytesOf("{}");
  const call = await verifiedCall(args);
  w.calls.onCall(7, call);
  w.clock.now = call.header.expires_at;
  w.calls.onValue(7, { id: (call.body as { call_id: string }).call_id, digest: valueDigestOf(args), value: args.slice() });
  await w.calls.stop();
  expect(handled).toBe(0);
  expect(answers(w.notes).map((n) => n.answer)).toEqual(["refused:value_missing"]);
});

test("끝나지 않은 호출은 시한이 남은 메타와 답을 싣기 전의 호출이다. 값이 오지 않은 메타는 시한 정각부터 세지 않는다", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const w = world(async () => (await gate, {}));
  const args = bytesOf("{}");
  expect(w.calls.unfinished(NOW)).toBe(false);
  const lost = await verifiedCall(args);
  w.calls.onCall(7, lost);
  const end = lost.header.expires_at;
  expect([w.calls.unfinished(end - 1), w.calls.unfinished(end)]).toEqual([true, false]);
  const call = await verifiedCall(args);
  w.calls.onCall(7, call);
  w.calls.onValue(7, { id: (call.body as { call_id: string }).call_id, digest: valueDigestOf(args), value: args.slice() });
  expect(w.calls.unfinished(end)).toBe(true);
  release();
  await settle();
  expect([answers(w.notes).length, w.calls.unfinished(end)]).toEqual([1, false]);
  await w.calls.stop();
});

test("값을 기다리는 호출이 연결에 상한만큼 있으면 다음 호출은 too_many_calls로 바로 답한다. 같은 call_id의 메타가 다시 오면 받지 않는다", async () => {
  const w = world();
  const args = bytesOf("{}");
  for (let i = 0; i < PENDING_CALLS_MAX; i += 1) w.calls.onCall(7, await verifiedCall(args));
  const extra = await verifiedCall(args);
  // 같은 call_id의 새 메타를 처리 중(답을 싣기 전)에 받는다.
  const repeat = await verifiedCall(args, (extra.body as { call_id: string }).call_id);
  w.calls.onCall(7, extra);
  w.calls.onCall(7, repeat);
  await settle();
  expect(answers(w.notes).map((n) => n.answer)).toEqual(["refused:too_many_calls"]);
  expect(w.notes.filter((n) => n.kind === "call").map((n) => n.outcome)).toEqual([...Array(PENDING_CALLS_MAX).fill("pending"), "too_many", "duplicate"]);
  await w.calls.stop();
});

test("처리기가 던지면 unknown으로 답한다. 그 주체가 다른 연결로 인정되면 답을 싣지 않는다(연결을 넘지 않는다)", async () => {
  const w = world(async () => {
    throw new Error("처리기");
  });
  const args = bytesOf("{}");
  const call = await verifiedCall(args);
  w.calls.onCall(7, call);
  w.calls.onValue(7, { id: (call.body as { call_id: string }).call_id, digest: valueDigestOf(args), value: args.slice() });
  await settle();
  const moved = await verifiedCall(args);
  w.calls.onCall(7, moved);
  w.wire.recognized.value = 9;
  w.calls.onValue(7, { id: (moved.body as { call_id: string }).call_id, digest: valueDigestOf(args), value: args.slice() });
  await w.calls.stop();
  expect(answers(w.notes).map((n) => [n.outcome, n.reason, n.answer])).toEqual([
    ["written", null, "unknown"],
    ["not_sent", "connection_changed", "unknown"],
  ]);
  expect(w.writes.length).toBe(2);
});

test("stop 뒤에는 새 호출·값을 받지 않고(값은 0으로 채움) 처리 중인 호출의 답이 끝나기를 기다린다", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const w = world(async () => (await gate, { outcome: "ok" }));
  const args = bytesOf("{}");
  const call = await verifiedCall(args);
  w.calls.onCall(7, call);
  w.calls.onValue(7, { id: (call.body as { call_id: string }).call_id, digest: valueDigestOf(args), value: args.slice() });
  let stopped = false;
  const stopping = w.calls.stop().then(() => (stopped = true));
  await settle();
  expect(stopped).toBe(false);
  const late = await verifiedCall(args);
  w.calls.onCall(7, late);
  const lateValue = { id: (late.body as { call_id: string }).call_id, digest: valueDigestOf(args), value: args.slice() };
  w.calls.onValue(7, lateValue);
  expect(lateValue.value.every((b) => b === 0)).toBe(true);
  release();
  await stopping;
  expect(answers(w.notes).map((n) => n.answer)).toEqual(["ok"]);
});

test("장부의 지금 세션이 다른 실행이면(바뀐 세션) 처리기를 부르지 않고 session_retired다. 세션이 같으면 세션·세대를 장부에서 채운다", async () => {
  const seen: unknown[] = [];
  const handler: ToolHandler = async (facts) => (seen.push(facts), { outcome: "ok" });
  const args = bytesOf("{}");
  const other = world(handler, { ...SESSION, runId: id() });
  const call = await verifiedCall(args);
  other.calls.onCall(7, call);
  other.calls.onValue(7, { id: (call.body as { call_id: string }).call_id, digest: valueDigestOf(args), value: args.slice() });
  await other.calls.stop();
  expect(seen).toEqual([]);
  expect(answers(other.notes).map((n) => n.answer)).toEqual(["refused:session_retired"]);
  const same = world(handler);
  const next = await verifiedCall(args);
  same.calls.onCall(7, next);
  same.calls.onValue(7, { id: (next.body as { call_id: string }).call_id, digest: valueDigestOf(args), value: args.slice() });
  await same.calls.stop();
  expect(seen).toEqual([{ runId: RUN, session: { id: SESSION.sessionId, generation: SESSION.generation }, inputJobId: (next.body as { input_job_id: string }).input_job_id, callId: (next.body as { call_id: string }).call_id, receivedAt: NOW }]);
});

test("처리기는 메타를 받은 때부터 이미 쓴 시간을 받는다. 값 틀과 영수증을 기다린 시간이고, 영수증 뒤의 시각을 읽지 못하면 그 기다림의 상한으로 센다", async () => {
  const waited: unknown[] = [];
  const received: number[] = [];
  const handler: ToolHandler = async (facts, _args, waitedMs) => (waited.push(waitedMs), received.push(facts.receivedAt), { outcome: "ok" });
  const direct = world(handler);
  const args = bytesOf("{}");
  const call = await verifiedCall(args);
  direct.calls.onCall(7, call);
  direct.clock.now += 9_000;
  direct.calls.onValue(7, { id: (call.body as { call_id: string }).call_id, digest: valueDigestOf(args), value: args.slice() });
  await settle();
  const late = world(handler);
  await held(late, 9_000);
  late.clock.now += 12_000;
  for (const done of [...late.receipts.watching]) done();
  await settle();
  const blind = world(handler);
  await held(blind, 9_000);
  blind.clock.now = Number.NaN;
  for (const done of [...blind.receipts.watching]) done();
  await settle();
  expect(waited).toEqual([9_000, 21_000, 9_000 + RECEIPT_WAIT_MS]);
  // 받은 때는 얼마나 기다렸는지와 상관없이 메타를 받은 때다.
  expect(received).toEqual([NOW, NOW, NOW]);
});

test("처리기는 그 호출이 온 연결이 아직 인정되는지 기다린 뒤에도 물을 수 있다. 끊겼거나 다른 연결로 바뀌었으면 거짓이다", async () => {
  const seen: boolean[] = [];
  const w = world(async (_facts, _args, _waitedMs, connected) => {
    for (const now of [7, null, 9]) {
      w.wire.recognized.value = now;
      await settle();
      seen.push(connected());
    }
    return { outcome: "ok" };
  });
  const args = bytesOf("{}");
  const call = await verifiedCall(args);
  w.calls.onCall(7, call);
  w.calls.onValue(7, { id: (call.body as { call_id: string }).call_id, digest: valueDigestOf(args), value: args.slice() });
  await w.calls.stop();
  expect(seen).toEqual([true, false, false]);
});

// 영수증을 기다리는 호출 하나를 연다.
async function held(w: ReturnType<typeof world>, valueAfterMs = 0) {
  w.receipts.waiting = true;
  const args = bytesOf("{}");
  const call = await verifiedCall(args);
  w.calls.onCall(7, call);
  w.clock.now += valueAfterMs;
  w.calls.onValue(7, { id: (call.body as { call_id: string }).call_id, digest: valueDigestOf(args), value: args.slice() });
  await settle();
}
const receiptWaits = (notes: ToolCallNote[]) => notes.flatMap((n) => (n.kind === "receipt_wait" ? [n.outcome] : []));

test("영수증을 기다리는 사이 연결이 바뀌면 영수증이 와도 처리기를 부르지 않는다(실행기는 그 호출을 이미 실패로 답했다)", async () => {
  let handled = 0;
  const w = world(async () => ((handled += 1), {}));
  await held(w);
  w.wire.recognized.value = 9;
  for (const done of [...w.receipts.watching]) done();
  // stop도 처리기를 막으므로, 그 전에 기다림이 끝난 뒤의 갈래를 지나게 한다.
  await settle();
  expect(handled).toBe(0);
  expect(receiptWaits(w.notes)).toEqual(["received"]);
  expect(w.writes).toEqual([]);
});

test("영수증을 기다리는 사이 세션이 바뀌면 처리기를 부르지 않고 session_retired다", async () => {
  let handled = 0;
  const w = world(async () => ((handled += 1), {}));
  await held(w);
  w.session.value = { ...SESSION, runId: id() };
  for (const done of [...w.receipts.watching]) done();
  await settle();
  expect(handled).toBe(0);
  expect(answers(w.notes).map((n) => n.answer)).toEqual(["refused:session_retired"]);
});

test("stop은 영수증을 기다리는 호출을 상한까지 기다리지 않고 처리기 없이 unknown으로 끝낸다", async () => {
  let handled = 0;
  const w = world(async () => ((handled += 1), {}));
  await held(w);
  expect(answers(w.notes)).toEqual([]);
  await w.calls.stop();
  expect(handled).toBe(0);
  expect(receiptWaits(w.notes)).toEqual(["stopped"]);
  expect(answers(w.notes).map((n) => n.answer)).toEqual(["unknown"]);
  expect(w.receipts.watching.size).toBe(0);
});

test("영수증 기다림의 상한을 걸지 못하면 기다리지 않고 처리기의 판단에 맡긴다", async () => {
  const w = world();
  w.receipts.timerThrows = true;
  await held(w);
  expect(receiptWaits(w.notes)).toEqual(["lapsed"]);
  expect(answers(w.notes).map((n) => n.answer)).toEqual(["ok"]);
});

test("영수증 기다림의 상한은 실행기의 넣기 상한보다 짧지 않고, 운영의 현관 답 기다림을 더해도 실행기가 도구의 답을 기다리는 상한보다 짧다", () => {
  // 진입점의 값을 읽는다. 나머지 환경은 꼴만 맞춘 값이다.
  const env: Record<(typeof SUPERVISOR_ENV)[number], string> = {
    OLIVE_SUPERVISOR_PORT: "8443",
    OLIVE_LEDGER_DIR: "/l",
    OLIVE_SIGNING_KEY_DIR: "/s",
    OLIVE_ACCOUNTS_DIR: "/a",
    OLIVE_TLS_DIR: "/t",
    OLIVE_TRUST_DIR: "/u",
    OLIVE_REGISTRY_FILE: "/r.json",
    OLIVE_ENVIRONMENT: "home",
    OLIVE_TARGETS: JSON.stringify([{ target: "diagnosis", namespace: "olive-diagnosis", roles: ["diagnosis"] }]),
    OLIVE_POLICY_REVISION: "policy-1",
    OLIVE_RESULT_DIR: "/o",
  };
  const parsed = settingsFromEnv(env);
  if (!parsed.ok) throw new Error(`${parsed.name} ${parsed.problem}`);
  const frontReplyMs = parsed.settings.timing.restoreStepWaitMs - FRONT_REPLY_MARGIN_MS;
  expect(RECEIPT_WAIT_MS).toBeGreaterThanOrEqual(INSERT_WAIT_MS);
  expect(RECEIPT_WAIT_MS + frontReplyMs).toBeLessThan(TOOL_WAIT_MS);
  // 게시 도구는 이 상한 안에서만 현관의 답을 기다린다.
  expect(RECEIPT_WAIT_MS + frontReplyMs).toBeLessThanOrEqual(PUBLICATION_HOLD_MS);
  expect(PUBLICATION_HOLD_MS).toBeLessThan(TOOL_WAIT_MS);
});

test("본체가 받았다는 근거가 없는 부탁: start_worker의 답을 썼어도 같은 연결의 다음 호출이나 그 ref를 든 호출이 와야 빠진다. 쓰지 못한 답은 같은 연결의 다음 호출로도 빠지지 않는다", async () => {
  const REF = id();
  // 처리기의 답. 처리하는 동안 연결을 바꿀 수 있다.
  const flow = async (steps: readonly { readonly on?: number; readonly tool: string; readonly args?: object; readonly answer?: object; readonly loses?: boolean }[]) => {
    let step: (typeof steps)[number];
    const w = world(async () => {
      if (step.loses === true) w.wire.recognized.value = null;
      return step.answer ?? { outcome: "ok" };
    });
    const left: (readonly string[])[] = [];
    for (step of steps) {
      const on = step.on ?? 7;
      w.wire.recognized.value = on;
      const args = bytesOf(JSON.stringify(step.args ?? {}));
      const call = await verifiedCall(args, id(), NOW, step.tool);
      w.calls.onCall(on, call);
      w.calls.onValue(on, { id: (call.body as { call_id: string }).call_id, digest: valueDigestOf(args), value: args.slice() });
      await settle();
      left.push(w.calls.unheard());
    }
    return left;
  };
  const start = { tool: "start_worker", answer: { outcome: "ok", ref: REF } };
  expect(await flow([start, { tool: "echo" }])).toEqual([[REF], []]);
  expect(await flow([start, { on: 8, tool: "echo" }, { on: 8, tool: "worker_status", args: { ref: id() } }, { on: 8, tool: "worker_status", args: { ref: REF } }])).toEqual([[REF], [REF], [REF], []]);
  expect(await flow([{ ...start, loses: true }, { tool: "echo" }, start, { tool: "echo" }])).toEqual([[REF], [REF], [REF], []]);
  // 다시 불러 모름을 받은 것은 맡긴 것을 알려 주지 않는다.
  expect(await flow([start, { on: 8, tool: "start_worker", answer: { outcome: "unknown" } }, { on: 8, tool: "echo" }])).toEqual([[REF], [REF], [REF]]);
  expect(await flow([{ tool: "worker_status", args: { ref: REF }, answer: { outcome: "ok", ref: REF }, loses: true }, { tool: "start_worker", answer: { outcome: "refused", reason: "stopped" } }])).toEqual([[], []]);
});
