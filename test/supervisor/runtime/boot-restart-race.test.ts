// 감독 재시작과 실행기 재접속이 겹치는 사건 순서의 대조 묶음(D-182 불변식 (i)~(v)). 순서마다 접수(5단계), 작업자 슬롯(slotFree),
// 다른 시작의 거절 사유(startRun), slot_holds 줄을 단언한다. 이름 앞의 F·R·G는 순서의 이름표다(PR 본문의 대조 표와 같다).
// 세계는 restart-race.ts다. 시험끼리 장부·시계를 나누지 않는다.
import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { parsePrincipal, type RunStatus } from "../../../src/contract/v1/index.ts";
import type { Ledger } from "../../../src/ledger/index.ts";
import { digest, id, must, NOW, open, ready, session, startedWorker, worker } from "../../ledger/helpers.ts";
import { FRONT_ROWS, WALL, world } from "./boot-world.ts";
import { arrange, EXECUTOR, executorOf, GHOST, holdRows, type Race } from "./restart-race.ts";

const FAST = { beatEveryMs: 100, beatWaitMs: 1000, restoreStepWaitMs: 30000, startupWaitMs: 1000, stopWaitMs: 1000 };
const SLOW = { beatEveryMs: 1000, beatWaitMs: 5000, restoreStepWaitMs: 30000, startupWaitMs: 10000, stopWaitMs: 10000 };
const OPEN = { step: 5, intakeMayOpen: true, closedBecause: "" };
const CLOSED_PEER = { step: 5, intakeMayOpen: false, closedBecause: "peer_unconfirmed,occupancy_unconfirmed" };
const FREE = { known: true as const, value: true };
const BUSY = { known: true as const, value: false };

function known<T>(read: { known: true; value: T } | { known: false; reason: string }): T {
  if (!read.known) throw new Error(`장부를 읽지 못함: ${read.reason}`);
  return read.value;
}

async function boot(t: Race) {
  const result = await t.w.boot();
  if (!result.ok) throw new Error("기동 실패");
  await t.w.time.flush();
  return result.running;
}

const startBar = (ledger: Ledger, runId: string) => known(ledger.queueView()).runs.find((run) => run.runId === runId)?.startBar;
const tryStart = (ledger: Ledger, runId: string) => {
  const result = ledger.startRun({ runId, requestId: id(), stopGeneration: 0, now: NOW });
  return result.ok ? "started" : result.reason;
};
const marks = (path: string) => holdRows(path).map((row) => [row.why, row.holds_slot]);

// ---- F1: 연결을 유지한 실행기의 종료·정리 영수증 뒤에 슬롯을 다시 막지 않는다 (iv) ----

for (const cleanAt of ["before", "after"] as const) {
  test(`F1 연결을 유지한 A의 종료 영수증과 B의 합류(정리 ${cleanAt})`, async () => {
    const t = arrange(2, FAST);
    const initial = open(t.w.ledgerPath);
    const job = startedWorker(initial);
    const startId = randomUUID();
    must(initial.applyReceipt({ action: "receipt_started", receiptId: startId, instructionRequestId: job.requestId, runId: job.runId, bodyDigest: digest("start"), now: WALL }, job.from));
    initial.close();
    const running = await boot(t);
    const a = await t.greet(0, [{ run_id: job.runId, run_generation: job.from.runGeneration, state: "running", last_receipt_id: startId }]);
    await t.w.time.advance(120);
    await t.greet(1, []);
    t.open();
    await t.w.time.flush();
    t.w.wall += 150;
    const stopId = randomUUID();
    const stopped = await t.say(a, 0, "receipt_stopped", { receipt_id: stopId, run_id: job.runId, remaining_processes: 0, stopped_at: t.w.wall, exit: "failed" }, job.from.runGeneration);
    expect(stopped.map((out) => out.kind)).toEqual(["forward"]);
    const ledger = t.w.opened!;
    expect(known(ledger.getRun(job.runId))?.stopReceiptId).toBe(stopId);
    const clean = async () => {
      const requestId = randomUUID();
      must(ledger.recordFinalizeInstruction({ runId: job.runId, requestId, stopGeneration: 0, now: t.w.wall }));
      await t.say(a, 0, "receipt_cleaned", { receipt_id: randomUUID(), run_id: job.runId, instruction_request_id: requestId, cleaned_at: t.w.wall }, job.from.runGeneration);
      expect(known(ledger.getRun(job.runId))?.state).toBe("finalized");
    };
    if (cleanAt === "before") await clean();
    await t.w.time.advance(1000);
    expect(t.judged(5)).toEqual(OPEN);
    if (cleanAt === "after") await clean();
    const free = ledger.slotFree("worker");
    expect(await running.stop()).toBe(0);
    expect([free, holdRows(t.w.ledgerPath)]).toEqual([FREE, []]);
  });
}

test("F1 재시작 전에 확정한 실행의 정리 영수증을 같은 연결에서 받는다", async () => {
  const t = arrange(2, FAST);
  const initial = open(t.w.ledgerPath);
  const job = startedWorker(initial);
  const stopId = randomUUID();
  must(initial.applyReceipt({ action: "receipt_stopped", receiptId: stopId, runId: job.runId, exit: "failed", bodyDigest: digest("stopped"), now: WALL }, job.from));
  const finalize = randomUUID();
  must(initial.recordFinalizeInstruction({ runId: job.runId, requestId: finalize, stopGeneration: 0, now: WALL }));
  initial.close();
  const running = await boot(t);
  const a = await t.greet(0, [{ run_id: job.runId, run_generation: job.from.runGeneration, state: "cleanup_pending", last_receipt_id: stopId }]);
  await t.w.time.advance(120);
  await t.greet(1, []);
  t.open();
  await t.w.time.flush();
  t.w.wall += 120;
  const cleaned = await t.say(a, 0, "receipt_cleaned", { receipt_id: randomUUID(), run_id: job.runId, instruction_request_id: finalize, cleaned_at: t.w.wall }, job.from.runGeneration);
  expect(cleaned.map((out) => out.kind)).toEqual(["forward"]);
  const ledger = t.w.opened!;
  expect(known(ledger.getRun(job.runId))?.state).toBe("finalized");
  const immediately = ledger.slotFree("worker");
  await t.w.time.advance(1000);
  const free = ledger.slotFree("worker");
  const intake = t.judged(5);
  expect(await running.stop()).toBe(0);
  expect([intake, immediately, free, holdRows(t.w.ledgerPath)]).toEqual([OPEN, FREE, FREE, []]);
});

// ---- F2: 실행기가 끝났다고 보고한 대기 실행 ID를 시작 후보로 돌리지 않는다 (i) ----

test("F2 두 주기 사이에만 B가 인사를 마친 경우", async () => {
  const t = arrange(2, SLOW);
  const running = await boot(t);
  await t.greet(0, []);
  await t.w.time.advance(1200);
  const b = await t.greet(1, []);
  t.open();
  await t.w.time.flush();
  await t.w.time.advance(100);
  t.close(b);
  await t.w.time.advance(34000);
  const step5 = t.judged(5);
  expect(await running.stop()).toBe(0);
  expect(step5).toEqual(OPEN);
});

test("F2 장부에 대기 중인 실행을 첫 인사에서 이미 끝났다고 보고", async () => {
  const t = arrange(2, SLOW);
  const setup = ready(open(t.w.ledgerPath));
  const queued = must(setup.admitRun(worker())).run;
  setup.close();
  const running = await boot(t);
  const a = await t.greet(0, [{ ...GHOST, run_id: queued.runId, run_generation: queued.runGeneration, state: "finalized" }]);
  await t.w.time.advance(1200);
  await t.greet(1, []);
  t.open();
  await t.w.time.flush();
  t.close(a);
  await t.greet(0, []);
  await t.w.time.advance(7000);
  const ledger = t.w.opened!;
  const bar = startBar(ledger, queued.runId);
  const start = tryStart(ledger, queued.runId);
  const step5 = t.judged(5);
  expect(await running.stop()).toBe(0);
  expect([step5, bar, start, marks(t.w.ledgerPath)]).toEqual([OPEN, "run_blocked", "run_blocked", [["state", 0]]]);
});

test("F2 먼저 받은 종료 영수증 뒤 새로운 연결에서 running을 보고", async () => {
  const t = arrange(2, SLOW);
  const setup = open(t.w.ledgerPath);
  const job = startedWorker(setup);
  must(setup.applyReceipt({ action: "receipt_stopped", receiptId: randomUUID(), runId: job.runId, exit: "failed", bodyDigest: digest("stop"), now: WALL }, job.from));
  setup.close();
  const running = await boot(t);
  await t.greet(0, [{ ...GHOST, run_id: job.runId, run_generation: job.from.runGeneration, state: "running" }]);
  await t.greet(1, []);
  t.open();
  await t.w.time.advance(6000);
  const ledger = t.w.opened!;
  const free = ledger.slotFree("worker");
  const step5 = t.judged(5);
  expect(await running.stop()).toBe(0);
  expect([step5, free, marks(t.w.ledgerPath)]).toEqual([OPEN, BUSY, [["state", 1]]]);
});

// ---- R1: 대기 세션 ID의 옛 인사가 작업자 차단을 세션 종류로 옮기지 않는다 (ii) ----

function slots(ledger: Ledger) {
  return { worker: known(ledger.slotFree("worker")), session: known(ledger.slotFree("session")), kinds: known(ledger.slotHolds()).map((hold) => [hold.kind, hold.why]) };
}

for (const which of ["before-read", "after-read"] as const) {
  test(`R1 기존 worker 차단과 같은 열쇠인 대기 session의 과거 인사(${which})`, async () => {
    const first = arrange(2, FAST);
    const path = first.w.ledgerPath;
    const setup = ready(open(path));
    const queued = must(setup.admitRun(session())).run;
    setup.close();
    first.open();
    const one = await boot(first);
    const active = { ...GHOST, run_id: queued.runId, run_generation: queued.runGeneration, state: "running" as const };
    await first.greet(0, [active]);
    await first.greet(1, []);
    await first.w.time.advance(1000);
    expect([first.judged(5), slots(first.w.opened!)]).toEqual([OPEN, { worker: false, session: true, kinds: [["worker", "executor"]] }]);
    expect(await one.stop()).toBe(0);
    const t = arrange(2, FAST);
    t.w.settings = { ...t.w.settings, ledgerPath: path };
    const two = await boot(t);
    await t.greet(1, []);
    if (which === "before-read") {
      t.close(await t.greet(0, [{ ...active, state: "finalized" }]));
      await t.greet(0, []);
      t.open();
    } else {
      const a = await t.greet(0, []);
      await t.w.time.advance(100);
      t.close(a);
      const replacement = await t.begin(0);
      t.open();
      await Promise.resolve();
      await t.say(replacement, 0, "hello", t.hello([{ ...active, state: "finalized" }]));
    }
    await t.w.time.advance(1000);
    const ledger = t.w.opened!;
    const after = slots(ledger);
    const bar = startBar(ledger, queued.runId);
    const step5 = t.judged(5);
    // 접수가 열린 순서에서만 다른 작업자 실행을 시작해 본다(닫힌 순서는 intake_closed라 슬롯을 보지 못한다).
    const other = step5?.intakeMayOpen === true ? tryStart(ledger, must(ledger.admitRun(worker())).run.runId) : null;
    expect(await two.stop()).toBe(0);
    expect([after, bar]).toEqual([{ worker: false, session: true, kinds: [["worker", "executor"]] }, "run_blocked"]);
    expect([step5, other]).toEqual(which === "before-read" ? [OPEN, "slot_busy"] : [CLOSED_PEER, null]);
  });
}

// ---- R2: 점유 복사와 장부 읽기 사이의 정리·종료 영수증을 놓쳐 슬롯을 다시 막지 않는다 (iv) ----

async function receiptWindow(shift: number, cleanup: boolean) {
  const t = arrange(2, FAST);
  const initial = open(t.w.ledgerPath);
  const job = startedWorker(initial);
  const receiptId = id();
  const finalize = id();
  if (cleanup) {
    must(initial.applyReceipt({ action: "receipt_stopped", receiptId, runId: job.runId, exit: "failed", bodyDigest: digest("stop"), now: NOW }, job.from));
    must(initial.recordFinalizeInstruction({ runId: job.runId, requestId: finalize, stopGeneration: 0, now: NOW }));
  } else {
    must(initial.applyReceipt({ action: "receipt_started", receiptId, runId: job.runId, instructionRequestId: job.requestId, bodyDigest: digest("start"), now: NOW }, job.from));
  }
  initial.close();
  const running = await boot(t);
  const a = await t.greet(0, [{ run_id: job.runId, run_generation: job.from.runGeneration, state: cleanup ? "cleanup_pending" : "running", last_receipt_id: receiptId }]);
  await t.w.time.advance(120);
  await t.greet(1, []);
  t.open();
  await t.w.time.flush();
  const receipt = () =>
    cleanup
      ? t.say(a, 0, "receipt_cleaned", { receipt_id: id(), run_id: job.runId, instruction_request_id: finalize, cleaned_at: NOW }, job.from.runGeneration)
      : t.say(a, 0, "receipt_stopped", { receipt_id: id(), run_id: job.runId, remaining_processes: 0, stopped_at: NOW, exit: "failed" }, job.from.runGeneration);
  const tick = () => t.w.time.advance(80);
  const first = shift < 0 ? receipt() : tick();
  for (let i = 0; i < Math.abs(shift); i++) await Promise.resolve();
  const second = shift < 0 ? tick() : receipt();
  await Promise.all([first, second]);
  const ledger = t.w.opened!;
  expect(known(ledger.getRun(job.runId))?.state).toBe(cleanup ? "finalized" : "failed_stopped");
  await t.w.time.advance(1000);
  if (!cleanup) {
    const requestId = id();
    must(ledger.recordFinalizeInstruction({ runId: job.runId, requestId, stopGeneration: 0, now: NOW }));
    await t.say(a, 0, "receipt_cleaned", { receipt_id: id(), run_id: job.runId, instruction_request_id: requestId, cleaned_at: NOW }, job.from.runGeneration);
    expect(known(ledger.getRun(job.runId))?.state).toBe("finalized");
  }
  const free = ledger.slotFree("worker");
  const step5 = t.judged(5);
  expect(await running.stop()).toBe(0);
  expect([step5, free, holdRows(t.w.ledgerPath)]).toEqual([OPEN, FREE, []]);
}

for (let shift = -4; shift <= 8; shift++) test(`R2 정리 영수증이 다음 복원 주기의 점유 읽기와 겹침 ${shift}`, () => receiptWindow(shift, true));
for (const shift of [0, 1, 2]) test(`R2 종료 영수증이 다음 복원 주기의 점유 읽기와 겹침 ${shift}`, () => receiptWindow(shift, false));

// ---- R3: 2단계 수락 직후 같은 장부로 다시 떠도 수락 전에 받은 보고를 잃지 않는다 (i)·(ii) ----
// 2단계 수락 앞뒤 어느 차례에 온 인사든 받는 순간 장부에 적혀 다음 기동에도 남는다. 2단계의 읽기만으로는 이 인사를 보지 못한다
// (deliver 잇기를 끄면 다음 기동이 슬롯을 열고 대기 ID를 시작해 이 열 건이 실패한다).

async function acceptRestart(turns: number, queuedGhost: boolean) {
  const t = arrange(2, SLOW);
  const path = t.w.ledgerPath;
  if (queuedGhost) {
    const setup = ready(open(path));
    must(setup.admitRun(worker({ runId: GHOST.run_id })));
    setup.close();
  }
  const running = await boot(t);
  await t.greet(0, []);
  await t.w.time.advance(26000);
  const b = await t.begin(1);
  t.open();
  for (let i = 0; i < turns; i++) await Promise.resolve();
  await t.say(b, 1, "hello", t.hello([{ ...GHOST, state: queuedGhost ? "finalized" : "running" }]));
  await t.w.time.flush();
  expect(t.judged(2)).toBeDefined();
  expect(t.judged(3)).toBeUndefined();
  expect(await running.stop()).toBe(0);
  const afterAcceptance = marks(path);
  const next = arrange(2, SLOW);
  next.w.settings = { ...next.w.settings, ledgerPath: path };
  next.open();
  const again = await boot(next);
  await next.greet(0, []);
  await next.greet(1, []);
  await next.w.time.advance(7000);
  const ledger = next.w.opened!;
  const free = ledger.slotFree("worker");
  const bar = queuedGhost ? startBar(ledger, GHOST.run_id) : null;
  const start = queuedGhost ? tryStart(ledger, GHOST.run_id) : null;
  const step5 = next.judged(5);
  expect(await again.stop()).toBe(0);
  return { afterAcceptance, step5, free, bar, start };
}

for (const turns of [0, 1, 2, 3, 4]) {
  test(`R3 장부 밖 running 보고 뒤 2단계 수락 직후 재시작 ${turns}`, async () => {
    expect(await acceptRestart(turns, false)).toEqual({ afterAcceptance: [["outside_ledger", 1]], step5: OPEN, free: BUSY, bar: null, start: null });
  });
  test(`R3 대기 ID의 끝남 보고 뒤 2단계 수락 직후 재시작 ${turns}`, async () => {
    expect(await acceptRestart(turns, true)).toEqual({ afterAcceptance: [["executor", 0]], step5: OPEN, free: FREE, bar: "run_blocked", start: "run_blocked" });
  });
}

// ---- G1: 한 기동에 많은 실행을 보고해도 대기 ID의 끝남 보고가 다음 기동까지 남는다 (i) ----

for (const filled of [63, 64]) {
  test(`G1 수락한 기동의 ${filled + 1}번째 대기 ID와 다음 기동의 시작`, async () => {
    const t = arrange(2, SLOW);
    const path = t.w.ledgerPath;
    const setup = ready(open(path));
    const queued = must(setup.admitRun(worker())).run;
    setup.close();
    const one = await boot(t);
    for (let at = 0; at < filled; at += 8) {
      const batch = Array.from({ length: Math.min(filled - at, 8) }, () => ({ ...GHOST, run_id: id(), state: "finalized" as const }));
      t.close(await t.greet(0, batch));
    }
    const a = await t.greet(0, [{ ...GHOST, run_id: queued.runId, run_generation: queued.runGeneration, state: "finalized" }]);
    await t.w.time.advance(1200);
    await t.greet(1, []);
    t.open();
    await t.w.time.flush();
    t.close(a);
    await t.greet(0, []);
    await t.w.time.advance(7000);
    const first = t.judged(5);
    expect(await one.stop()).toBe(0);
    const saved = holdRows(path).filter((row) => row.run_id === queued.runId).length;
    const u = arrange(2, SLOW);
    u.w.settings = { ...u.w.settings, ledgerPath: path };
    const two = await boot(u);
    await u.greet(0, []);
    await u.greet(1, []);
    u.open();
    await u.w.time.advance(7000);
    const second = u.judged(5);
    const start = tryStart(u.w.opened!, queued.runId);
    expect(await two.stop()).toBe(0);
    expect({ first, saved, second, start }).toEqual({ first: OPEN, saved: 1, second: OPEN, start: "run_blocked" });
  });
}

// ---- G2: 정리 영수증 뒤 새 연결의 running을 다시 재접속해도 슬롯이 열리지 않는다 (ii) ----

for (const last of ["keep", "empty", "finalized"] as const) {
  test(`G2 정리 증거 뒤 새 연결의 running과 다음 인사(${last})`, async () => {
    const t = arrange(2, SLOW);
    const setup = open(t.w.ledgerPath);
    const job = startedWorker(setup);
    const startId = id();
    const stopId = id();
    const finalize = id();
    const cleanId = id();
    must(setup.applyReceipt({ action: "receipt_started", receiptId: startId, instructionRequestId: job.requestId, runId: job.runId, bodyDigest: digest("start"), now: NOW }, job.from));
    must(setup.applyReceipt({ action: "receipt_stopped", receiptId: stopId, runId: job.runId, exit: "failed", bodyDigest: digest("stop"), now: NOW }, job.from));
    must(setup.recordFinalizeInstruction({ runId: job.runId, requestId: finalize, stopGeneration: 0, now: NOW }));
    setup.close();
    const running = await boot(t);
    const fact: RunStatus = { run_id: job.runId, run_generation: job.from.runGeneration, state: "running", last_receipt_id: startId };
    const original = await t.greet(0, [{ ...fact, state: "cleanup_pending", last_receipt_id: stopId }]);
    const forwarded = await t.say(original, 0, "receipt_cleaned", { receipt_id: cleanId, run_id: job.runId, instruction_request_id: finalize, cleaned_at: NOW }, job.from.runGeneration);
    expect(forwarded.map((out) => out.kind)).toEqual(["forward"]);
    const ledger = t.w.opened!;
    expect(known(ledger.getRun(job.runId))).toMatchObject({ state: "finalized", cleanedReceiptId: cleanId });
    t.close(original);
    const active = await t.greet(0, [fact]);
    await t.w.time.advance(1200);
    await t.greet(1, []);
    t.open();
    await t.w.time.flush();
    if (last !== "keep") {
      t.close(active);
      await t.greet(0, last === "empty" ? [] : [{ ...fact, state: "finalized", last_receipt_id: cleanId }]);
    }
    await t.w.time.advance(6000);
    const step5 = t.judged(5);
    const free = ledger.slotFree("worker");
    const other = tryStart(ledger, must(ledger.admitRun(worker({ executorId: executorOf(1) }))).run.runId);
    expect(await running.stop()).toBe(0);
    expect([step5, free, other, marks(t.w.ledgerPath)]).toEqual([OPEN, BUSY, "slot_busy", [["ended_in_ledger", 1]]]);
  });
}

// ---- D-144: 필수 실행기 하나가 두 확인 사이에 끊겼다 다시 붙어도 장부 밖 실행의 슬롯을 막는다 (ii) ----
// 2단계는 다시 붙은 연결의 인사만 읽으므로 앞 연결의 장부 밖 실행은 받는 순간 판정만 적는다(deliver 잇기를 끄면 여섯 순서 모두
// 슬롯이 빈다). 접수는 열린다.

for (const readyAt of [1000, 1450, 2900]) {
  for (const second of ["empty", "not_started"] as const) {
    test(`D-144 한 실행기의 끊김과 재접속(현관 답 ${readyAt}, 다시 인사 ${second})`, async () => {
      const t = arrange(1, SLOW);
      const running = await boot(t);
      expect(t.w.events.filter((e) => e.event === "restore_step").map((e) => e.fields.step)).toEqual([1]);
      const ghost: RunStatus = { ...GHOST, state: "cleanup_pending" };
      let connection = 0;
      const changes = [
        { at: 1200, fn: async () => void (connection = await t.greet(0, [ghost])) },
        { at: 1600, fn: async () => t.close(connection) },
        { at: 2800, fn: async () => void (await t.greet(0, second === "empty" ? [] : [{ ...ghost, state: "not_started" }])) },
        { at: readyAt, fn: async () => t.open() },
      ].sort((a, b) => a.at - b.at);
      for (const change of changes) {
        await t.w.time.advance(change.at - t.at());
        await change.fn();
        await t.w.time.flush();
      }
      await t.w.time.advance(6000);
      const step5 = t.judged(5);
      const free = t.w.opened!.slotFree("worker");
      expect(await running.stop()).toBe(0);
      expect([step5, free, holdRows(t.w.ledgerPath)]).toEqual([OPEN, BUSY, [{ executor_id: EXECUTOR, run_id: GHOST.run_id, run_generation: 1, holds_slot: 1, why: "outside_ledger" }]]);
    });
  }
}

// ---- D-143: 필수 실행기가 둘이면 기다리지 않아 접수는 닫히지만 끊긴 연결의 장부 밖 실행은 막는다 (남는 한계) ----
// 연결 표를 흉내 낸다: 인사 출력(occupancy, full, 서명 시각)과 끊김(withdrawn)만 조립에 넘긴다.

for (const kind of ["empty", "not-started"] as const) {
  test(`D-143 두 실행기 가운데 하나가 재접속(${kind})`, async () => {
    const timing = { beatEveryMs: 100, beatWaitMs: 1000, restoreStepWaitMs: 30000, startupWaitMs: 500, stopWaitMs: 10000 };
    const w = world({ settings: { timing } });
    const { executorKey, FILES, registryDoc } = await import("./boot-world.ts");
    w.files.set(FILES.registry, async () => registryDoc([0, 1].map(() => ({ publicKeyRaw: executorKey().raw }))));
    w.front.peers = async () => FRONT_ROWS;
    const links = new Map<number, { who: string; runs: RunStatus[] }>();
    const server = w.fake.server as unknown as Record<string, unknown>;
    server.recognized = (who: string) => [...links].find(([, link]) => link.who === who)?.[0] ?? null;
    server.table = () => {
      const snap = [...links];
      return {
        candidates: () => snap.map(([connection, link]) => ({ connection, target: "reader", keyId: "key-1", principal: parsePrincipal(link.who), hello: { profile_revision: "", policy_revision: "policy-1" } })),
        greetedCounts: () => {
          const counts = new Map<string, number>();
          for (const [, link] of snap) counts.set(link.who, (counts.get(link.who) ?? 0) + 1);
          return counts;
        },
        occupancy: () => snap.map(([, link]) => ({ executorId: link.who, coverage: "full", runs: link.runs })),
        get: (connection: number) => {
          const link = snap.find(([at]) => at === connection)?.[1];
          return link && { id: connection, phase: "greeted", sync: { principal: link.who, generation: 0 }, greeting: { issued_at: WALL, runs: link.runs } };
        },
      };
    };
    const hello = (connection: number, who: string, runs: RunStatus[]) => {
      links.set(connection, { who, runs });
      w.fake.options!.deliver({ kind: "occupancy", connection, answer: { executorId: who, coverage: "full", runs }, issuedAt: WALL } as never);
    };
    const result = await w.boot();
    if (!result.ok) throw new Error("기동 실패");
    await w.time.flush();
    const ghost: RunStatus = { ...GHOST, state: kind === "empty" ? "cleanup_pending" : "preparing" };
    hello(1, EXECUTOR, [ghost]);
    await w.time.advance(200);
    links.delete(1);
    w.fake.options!.deliver({ kind: "withdrawn", connection: 1, principal: EXECUTOR } as never);
    hello(2, EXECUTOR, kind === "empty" ? [] : [{ ...ghost, state: "not_started" }]);
    hello(3, executorOf(1), []);
    await w.time.advance(2_000);
    const step5 = w.events.find((e) => e.event === "restore_step" && e.fields.step === 5)?.fields;
    const free = w.opened!.slotFree("worker");
    expect(await result.running.stop()).toBe(0);
    expect([step5, free, holdRows(w.ledgerPath)]).toEqual([CLOSED_PEER, BUSY, [{ executor_id: EXECUTOR, run_id: GHOST.run_id, run_generation: 1, holds_slot: 1, why: "outside_ledger" }]]);
  });
}

// ---- P2(함께 본 순서): 관리자 풀기, D-90, 2단계 기한 ----

// G4: 받는 순간 판정이 같은 열쇠를 다시 적어도(관측 번호·held_at이 바뀜) 그 뒤에 뜬 파드로 지금의 관측을 풀 수 있다.
for (const reported of [false, true]) {
  test(`G4 파드 교체 전의 ID 전용 인사와 점유 관측 풀기(보고 ${reported})`, async () => {
    const first = arrange(2, FAST);
    const path = first.w.ledgerPath;
    const initial = ready(open(path));
    const job = must(initial.admitRun(session())).run;
    initial.close();
    first.open();
    const one = await boot(first);
    const active = { ...GHOST, run_id: job.runId, run_generation: job.runGeneration, state: "running" as const };
    await first.greet(0, [active]);
    await first.greet(1, []);
    await first.w.time.advance(1000);
    const prior = known(first.w.opened!.slotHolds())[0]!;
    expect([prior.kind, prior.holdsSlot]).toEqual(["worker", true]);
    expect(await one.stop()).toBe(0);
    const t = arrange(2, FAST);
    t.w.settings = { ...t.w.settings, ledgerPath: path };
    t.w.wall = NOW + 1000;
    const two = await boot(t);
    t.close(await t.greet(0, reported ? [{ ...active, state: "finalized" }] : []));
    const podStartedAt = NOW + 1500;
    t.w.wall = NOW + 2000;
    await t.greet(0, []);
    await t.greet(1, []);
    t.open();
    await t.w.time.advance(1000);
    const ledger = t.w.opened!;
    const current = known(ledger.slotHolds())[0]!;
    const release = ledger.releaseSlotHold({ runId: job.runId, runGeneration: job.runGeneration, executorId: EXECUTOR, observation: current.observation, checkedBy: "pod_replaced", podName: "worker-replacement", podStartedAt, now: NOW + 3000 });
    const free = ledger.slotFree("worker");
    const bar = startBar(ledger, job.runId);
    expect(await two.stop()).toBe(0);
    expect([release.ok, free, bar, marks(path)]).toEqual([true, FREE, "run_blocked", [["executor", 0]]]);
  });
}

// G5: 2단계 수락 뒤 다시 뜬 장부의 진행 작업은 D-90이 닫지 않고(양성 관측) 작업자 슬롯을 쥔 채다.
for (const sent of [false, true]) {
  test(`G5 2단계 수락 뒤 재시작한 장부 안 진행 작업과 D-90(앞 열기의 송신 표식 ${sent})`, async () => {
    const t = arrange(2, SLOW);
    const path = t.w.ledgerPath;
    const seed = open(path);
    const job = startedWorker(seed);
    if (sent) must(seed.markStartDispatch({ runId: job.runId, requestId: job.requestId, now: NOW }));
    seed.close();
    const one = await boot(t);
    const a = await t.greet(0, [{ ...GHOST, run_id: job.runId, run_generation: job.from.runGeneration, state: "preparing" }]);
    await t.w.time.advance(1200);
    await t.greet(1, []);
    t.open();
    await t.w.time.flush();
    t.close(a);
    await t.greet(0, []);
    await t.w.time.advance(800);
    expect(t.judged(2)).toBeDefined();
    expect(known(t.w.opened!.hasRunSighting(job.runId))).toBe(true);
    expect(await one.stop()).toBe(0);
    const u = arrange(2, SLOW);
    u.w.settings = { ...u.w.settings, ledgerPath: path };
    u.w.wall = NOW + 40000;
    const two = await boot(u);
    await u.greet(0, []);
    await u.greet(1, []);
    u.open();
    await u.w.time.advance(7000);
    const ledger = u.w.opened!;
    const step5 = u.judged(5);
    const state = known(ledger.getRun(job.runId))?.state;
    const free = ledger.slotFree("worker");
    const d90 = u.w.events.filter((e) => e.event === "beat").map((e) => e.fields.unreceivedOutcomes).filter(Boolean);
    const other = tryStart(ledger, must(ledger.admitRun(worker({ executorId: executorOf(1) }))).run.runId);
    expect(await two.stop()).toBe(0);
    expect([step5, state, free, other]).toEqual([OPEN, "unknown_running", BUSY, "slot_busy"]);
    expect(d90.length).toBeGreaterThan(0);
    expect(new Set(d90)).toEqual(new Set(["refused:run_sighted=1"]));
  });
}

// G3: 2단계의 동기 비용이 기한 정각에 걸치면 그 단계는 만료(restore_lapsed, 96)이고, 1ms 앞이면 받아들인다.
// initial은 2단계 자신의 점유 쓰기 비용이라 main과 같이 만료다. last는 2단계가 현관 답을 기다리는 동안 B의 장부 밖 인사가 와서 받는 순간
// 판정이 그 자리에서 점유 관측을 적는다. 그 판정에 쓴 시간은 그 단계의 기한을 늦추므로(D-184, 단계당 상한 5초) main처럼 받아들인다.
for (const phase of ["initial", "last"] as const) {
  for (const cost of [0, 1, 2]) {
    test(`G3 2단계 만료 1ms 전 ${phase} 쓰기 비용 ${cost}`, async () => {
      const t = arrange(2, SLOW);
      const running = await boot(t);
      await t.greet(0, phase === "initial" ? [GHOST] : []);
      const old = await t.greet(1, []);
      await t.w.time.advance(1000);
      expect(t.front).toEqual([1000]);
      const deadline = t.w.time.monoNow() + SLOW.restoreStepWaitMs;
      t.close(old);
      const b = await t.begin(1);
      const ledger = t.w.opened!;
      const hold = ledger.holdSlots.bind(ledger);
      ledger.holdSlots = (...args) => {
        const result = hold(...args);
        t.w.time.set(t.w.time.monoNow() + cost);
        return result;
      };
      t.w.time.set(deadline - 1);
      t.open();
      if (phase === "last") {
        await Promise.resolve();
        await t.say(b, 1, "hello", t.hello([GHOST]));
      }
      await t.w.time.flush();
      const at = t.w.time.monoNow() - deadline;
      const accepted = t.judged(2) !== undefined;
      const fatal = t.w.events.filter((e) => e.event === "fatal").map((e) => e.fields.reason);
      const end = await running.stop();
      const lapses = phase === "initial" && cost > 0;
      expect({ accepted, fatal, end }).toEqual(lapses ? { accepted: false, fatal: ["restore_lapsed"], end: 96 } : { accepted: true, fatal: [], end: 0 });
      // 받아들임은 기한 + 그 단계에서 받는 순간 판정에 쓴 시간(last의 cost, main은 그 판정이 없어 시각이 흐르지 않는다) 안일 때다.
      expect(at < (phase === "last" ? cost : 0)).toBe(accepted);
    });
  }
}
