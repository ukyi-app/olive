// 받는 순간 판정(D-182·D-184)과 감독 재시작이 겹치는 사건 순서의 main 대조 묶음. 순서마다 접수(5단계), 작업자 슬롯(slotFree), 다른
// 시작의 거절 사유(startRun), slot_holds·run_sightings 줄, 종료 코드를 단언한다. 값은 같은 순서에서 main(받는 순간 판정 없음)이 낸 값이다.
// 예외 둘은 main도 슬롯을 여는 순서라 main보다 더 막는 값이다: H1의 main 변형(held_at을 낮추지 않음)과 H4의 수락 전 순서.
// 이름 앞의 H·G는 순서의 이름표다(PR 본문의 대조 표와 같다. G3은 boot-restart-race.test.ts의 G3과 같은 기한 대조).
// 세계는 restart-race.ts다. 시험끼리 장부·시계를 나누지 않는다.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { type Ledger, openLedger, Restorer } from "../../../src/ledger/index.ts";
import { holdsHandler, releaseHandler } from "../../../src/supervisor/admin/release.ts";
import type { AdminReply } from "../../../src/supervisor/admin/protocol.ts";
import type { SupervisorDeps } from "../../../src/supervisor/runtime/boot.ts";
import { digest, id, must, NOW, open, ready, session, startedWorker, worker } from "../../ledger/helpers.ts";
import { arrange, EXECUTOR, executorOf, GHOST, holdRows, type Race } from "./restart-race.ts";

const FAST = { beatEveryMs: 100, beatWaitMs: 1000, restoreStepWaitMs: 30000, startupWaitMs: 1000, stopWaitMs: 1000 };
const SLOW = { beatEveryMs: 1000, beatWaitMs: 5000, restoreStepWaitMs: 30000, startupWaitMs: 10000, stopWaitMs: 10000 };
const OPEN = { step: 5, intakeMayOpen: true, closedBecause: "" };
const FREE = { known: true as const, value: true };
const BUSY = { known: true as const, value: false };

// 세계의 deps는 조립이 기동 때 받은 그 객체라, 시계·장부 열기를 바꾸는 시험은 그 객체를 고친다.
type Writable<T> = { -readonly [K in keyof T]: T[K] };
const depsOf = (t: Race) => t.w.deps as Writable<SupervisorDeps>;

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

// 같은 장부 파일로 다시 뜬 감독의 세계.
function restart(path: string, executors: number, wall: number): Race {
  const u = arrange(executors, SLOW);
  u.w.settings = { ...u.w.settings, ledgerPath: path };
  u.w.wall = wall;
  return u;
}

const tryStart = (ledger: Ledger, runId: string, now = NOW) => {
  const result = ledger.startRun({ runId, requestId: id(), stopGeneration: 0, now });
  return result.ok ? "started" : result.reason;
};
const marks = (path: string) => holdRows(path).map((row) => [row.why, row.holds_slot]);
const fatals = (t: Race) => t.w.events.filter((e) => e.event === "fatal").map((e) => e.fields.reason);
const replyOf = (reply: AdminReply) => (reply.kind === "release" ? reply.release.outcome : reply.kind === "refused" ? (reply.refusal ?? reply.reason) : reply.kind);

// 끝 차례가 장부를 닫은 뒤 그 실행의 양성 관측 줄을 읽는다.
function sightingRows(path: string, runId: string) {
  const db = new Database(path, { readonly: true });
  try {
    return db.query("SELECT executor_id, reported_state, answered_at, received_at, coverage FROM run_sightings WHERE run_id = ?").all(runId) as {
      executor_id: string;
      reported_state: string;
      answered_at: number | null;
      received_at: number;
      coverage: string;
    }[];
  } finally {
    db.close();
  }
}

// 장부를 열 때 오류 주입 지점을 건다(armed가 true인 동안만 point에서 던진다).
function faultAt(t: Race, point: string) {
  const state = { armed: false, triggered: 0 };
  depsOf(t).openLedger = (path, options) => {
    const result = openLedger(path, {
      ...options,
      faults: {
        at(at: string) {
          if (state.armed && at === point) {
            state.triggered++;
            throw new Error("disk I/O error");
          }
        },
      },
    });
    if (result.ok) t.w.opened = result.ledger;
    return result;
  };
  return state;
}

// ---- H1: 감독 시계가 후퇴한 재시작에서 같은 열쇠를 다시 적어도 풀기의 시각 하한(held_at)이 낮아지지 않는다 (ii) ----

// 앞 기동이 감독 시각 +8000ms에 적은 차단 1번. 그 뒤 감독이 +1000ms의 시계로 다시 떠 같은 열쇠의 보고를 받는다.
async function heldBefore(t: Race) {
  const setup = ready(open(t.w.ledgerPath));
  const job = must(setup.admitRun(session())).run;
  const fact = { ...GHOST, run_id: job.runId, run_generation: job.runGeneration, state: "running" as const };
  const recovery = new Restorer(
    setup,
    {
      stopAuthority: { latestStop: async () => null },
      peers: { contracts: async () => [{ peer: "front-door", contract: "olive-control/v2", policy: "match" }] },
      occupancy: { occupancy: async () => [{ executorId: EXECUTOR, coverage: "full", runs: [fact] }] },
      publications: { lookup: async () => ({ kind: "pending" }) },
    },
    () => NOW + 8000,
    { requiredPeers: ["front-door"] },
  );
  await recovery.step1();
  await recovery.step2();
  const prior = known(setup.peekHolds(10)).slotHolds[0];
  expect([prior?.heldAt, prior?.observation, prior?.kind]).toEqual([NOW + 8000, 1, "worker"]);
  setup.close();
  t.w.wall = NOW + 1000;
  return fact;
}

// 관리 통로로 지금 번호를 읽고, 그 차단을 적은 시각보다 먼저(+4000ms) 뜬 파드로 풀어 본다.
function releaseWithEarlyPod(t: Race, running: Awaited<ReturnType<typeof boot>>) {
  const view = holdsHandler(running.admin, running.release)({});
  if (view.kind !== "holds") throw new Error("관리 통로 읽기 실패");
  const row = view.holds.slotHolds[0];
  if (row === undefined) throw new Error("차단 없음");
  t.w.wall = NOW + 9000;
  const reply = releaseHandler("release-hold", running.admin, running.release)(
    { executorId: row.executorId, runId: row.runId, runGeneration: String(row.runGeneration), observation: String(row.observation), podName: "worker-replacement", podStartedAt: String(NOW + 4000) },
    t.w.time.monoNow() + 1000,
  );
  return { heldAt: row.heldAt, release: replyOf(reply) };
}

for (const report of ["finalized", "running"] as const) {
  test(`H1 시계가 후퇴한 재시작에서 같은 열쇠의 ${report} 인사가 2단계 전에 끊김`, async () => {
    const t = arrange(2, SLOW);
    const fact = await heldBefore(t);
    const running = await boot(t);
    t.close(await t.greet(0, [{ ...fact, state: report }]));
    await t.greet(0, []);
    await t.greet(1, []);
    t.open();
    await t.w.time.advance(6500);
    const ledger = t.w.opened!;
    const released = releaseWithEarlyPod(t, running);
    const free = ledger.slotFree("worker");
    const other = tryStart(ledger, must(ledger.admitRun(worker())).run.runId, t.w.wall);
    const end = await running.stop();
    expect({ step5: t.judged(5), released, free, other, end }).toEqual({
      step5: OPEN,
      released: { heldAt: NOW + 8000, release: "pod_started_too_early" },
      free: BUSY,
      other: "slot_busy",
      end: 0,
    });
    expect(marks(t.w.ledgerPath)).toEqual([["executor", 1]]);
  });
}

// main 변형: 같은 열쇠를 보고한 연결이 2단계까지 남으면 main의 2단계도 같은 #hold로 다시 적어 held_at을 낮추고 풀렸다(main 약점).
test("H1 시계가 후퇴한 재시작에서 같은 열쇠를 2단계까지 보고하는 연결(main 변형)", async () => {
  const t = arrange(2, SLOW);
  const fact = await heldBefore(t);
  const running = await boot(t);
  await t.greet(0, [fact]);
  await t.greet(1, []);
  t.open();
  await t.w.time.advance(6500);
  const ledger = t.w.opened!;
  const released = releaseWithEarlyPod(t, running);
  const free = ledger.slotFree("worker");
  const other = tryStart(ledger, must(ledger.admitRun(worker())).run.runId, t.w.wall);
  const end = await running.stop();
  expect({ step5: t.judged(5), released, free, other, end }).toEqual({
    step5: OPEN,
    released: { heldAt: NOW + 8000, release: "pod_started_too_early" },
    free: BUSY,
    other: "slot_busy",
    end: 0,
  });
  expect(marks(t.w.ledgerPath)).toEqual([["executor", 1]]);
});

// ---- H2: 받는 순간 판정의 비용·일시 오류가 2단계 전에 기동을 끝내 다음 기동의 근거를 잃게 하지 않는다 (i)·(ii)·(v) ----

// A의 cleanup_pending 인사 뒤 같은 연결의 정리 영수증이 장부를 finalized로 옮긴다. 2단계 기한 직전에 다른 실행기 셋이 인사하고, 장부의
// 실행 목록 읽기마다 1ms가 든다. main은 2단계가 연결 표의 옛 사본으로 A의 ended_in_ledger 차단을 적는다.
for (const busy of [false, true]) {
  test(`H2 기한 근처의 인사 셋과 같은 장부의 다음 기동(인사에 종료 ID ${busy})`, async () => {
    const t = arrange(4, SLOW);
    const path = t.w.ledgerPath;
    const setup = open(path);
    const job = startedWorker(setup);
    const stopId = id();
    const finalize = id();
    must(setup.applyReceipt({ action: "receipt_stopped", receiptId: stopId, runId: job.runId, exit: "failed", bodyDigest: digest("stop"), now: NOW }, job.from));
    must(setup.recordFinalizeInstruction({ runId: job.runId, requestId: finalize, stopGeneration: 0, now: NOW }));
    setup.close();
    const running = await boot(t);
    const a = await t.greet(0, [{ ...GHOST, run_id: job.runId, run_generation: job.from.runGeneration, state: "cleanup_pending", last_receipt_id: stopId }]);
    await t.w.time.advance(1000);
    expect(t.front).toEqual([1000]);
    const limit = t.w.time.monoNow() + SLOW.restoreStepWaitMs;
    const cleaned = await t.say(a, 0, "receipt_cleaned", { receipt_id: id(), run_id: job.runId, instruction_request_id: finalize, cleaned_at: NOW }, job.from.runGeneration);
    expect(cleaned.map((out) => out.kind)).toEqual(["forward"]);
    const ledger = t.w.opened!;
    expect(known(ledger.getRun(job.runId))?.state).toBe("finalized");
    await t.w.time.advance(limit - 10 - t.w.time.monoNow());
    t.w.wall = NOW + t.at();
    const links: number[] = [];
    for (let who = 1; who <= 3; who++) links.push(await t.begin(who));
    const list = ledger.listRuns.bind(ledger);
    ledger.listRuns = (options) => {
      const result = list(options);
      t.w.time.set(t.w.time.monoNow() + 1);
      return result;
    };
    t.w.time.set(limit - 3);
    for (let who = 1; who <= 3; who++) await t.say(links[who - 1]!, who, "hello", t.hello(busy ? [{ ...GHOST, state: "finalized" }] : []));
    // 현관 답은 기한 2ms 전에 오기로 정해져 있다. 앞의 콜백이 끝나야 그 답을 소비한다.
    t.w.time.set(Math.max(t.w.time.monoNow(), limit - 2));
    t.open();
    await t.w.time.flush();
    ledger.listRuns = list;
    const accepted = t.judged(2) !== undefined;
    const fatal = fatals(t);
    await t.w.time.advance(7000);
    const step5 = t.judged(5);
    const end = await running.stop();
    const rows = holdRows(path)
      .filter((row) => row.run_id === job.runId)
      .map((row) => [row.why, row.holds_slot]);
    expect({ accepted, fatal, step5, end, rows }).toEqual({ accepted: true, fatal: [], step5: OPEN, end: 0, rows: [["ended_in_ledger", 1]] });

    const u = restart(path, 4, t.w.wall + 8000);
    const again = await boot(u);
    for (let who = 0; who < 4; who++) await u.greet(who, []);
    u.open();
    await u.w.time.advance(7000);
    const live = u.w.opened!;
    const free = live.slotFree("worker");
    const other = tryStart(live, must(live.admitRun(worker({ executorId: executorOf(1) }))).run.runId);
    const end2 = await again.stop();
    expect({ step5: u.judged(5), free, other, end: end2 }).toEqual({ step5: OPEN, free: BUSY, other: "slot_busy", end: 0 });
  });
}

// 받는 순간의 점유 쓰기에서 한 번 SQLite 오류가 난다. 장부 고장이 아니라 붙든 관측을 뒤에서 다시 적고, 다음 기동은 main처럼 막는다.
for (const queued of [true, false]) {
  test(`H2 받는 순간 쓰기의 일시 SQLite 오류 뒤 같은 장부의 다음 기동(${queued ? "대기 ID" : "장부 밖 running"})`, async () => {
    const t = arrange(2, SLOW);
    const path = t.w.ledgerPath;
    const seed = ready(open(path));
    if (queued) must(seed.admitRun(worker({ runId: GHOST.run_id })));
    seed.close();
    const fault = faultAt(t, "slot_hold:before_commit");
    const first = await boot(t);
    await t.greet(1, []);
    fault.armed = true;
    await t.greet(0, [{ ...GHOST, state: queued ? "finalized" : "running" }]);
    fault.armed = false;
    const healthy = t.w.opened!.health().writable;
    t.open();
    await t.w.time.advance(7000);
    const end = await first.stop();
    expect({ healthy, step5: t.judged(5), fatal: fatals(t), end, rows: marks(path) }).toEqual({
      healthy: true,
      step5: OPEN,
      fatal: [],
      end: 0,
      rows: [queued ? ["state", 0] : ["outside_ledger", 1]],
    });

    const u = restart(path, 2, NOW);
    const again = await boot(u);
    await u.greet(0, []);
    await u.greet(1, []);
    u.open();
    await u.w.time.advance(7000);
    const ledger = u.w.opened!;
    const bar = known(ledger.queueView()).runs.find((run) => run.runId === GHOST.run_id)?.startBar ?? null;
    const free = ledger.slotFree("worker");
    const start = tryStart(ledger, queued ? GHOST.run_id : must(ledger.admitRun(worker())).run.runId);
    const end2 = await again.stop();
    expect({ step5: u.judged(5), bar, free, start, end: end2 }).toEqual(
      queued ? { step5: OPEN, bar: "run_blocked", free: FREE, start: "run_blocked", end: 0 } : { step5: OPEN, bar: null, free: BUSY, start: "slot_busy", end: 0 },
    );
  });
}

// ---- H3: 받는 순간 판정이 D-90의 입력(양성 관측·점유 관측)을 바꾸지 않는다 (ii) ----

// 첫 기동에서 지정 실행기가 preparing을 보고하고 2단계 전에 감독이 끝난다. 둘째 기동의 D-90, 셋째 기동의 같은 보고와 관리자 닫기·풀기까지
// main과 같아야 한다. 앞 열기의 송신 표식이 있으면 D-90이 닫지 않는 대조군이다.
for (const sent of [false, true]) {
  test(`H3 2단계 전에 끝난 기동의 preparing 보고와 D-90·관리자 닫기(앞 열기의 송신 표식 ${sent})`, async () => {
    const t = arrange(2, SLOW);
    const path = t.w.ledgerPath;
    const seed = open(path);
    const job = startedWorker(seed);
    if (sent) must(seed.markStartDispatch({ runId: job.runId, requestId: job.requestId, now: NOW }));
    seed.close();
    const fact = { ...GHOST, state: "preparing" as const, run_id: job.runId, run_generation: job.from.runGeneration };
    const one = await boot(t);
    await t.greet(0, [fact]);
    expect(t.judged(2)).toBeUndefined();
    expect(await one.stop()).toBe(0);
    expect([marks(path), sightingRows(path, job.runId)]).toEqual([[], []]);

    const u = restart(path, 2, NOW + 40000);
    const two = await boot(u);
    await u.greet(0, []);
    await u.greet(1, []);
    u.open();
    await u.w.time.advance(7000);
    const state2 = known(u.w.opened!.getRun(job.runId))?.state;
    const d90 = [...new Set(u.w.events.filter((e) => e.event === "beat").map((e) => e.fields.unreceivedOutcomes).filter(Boolean))];
    const end2 = await two.stop();
    expect({ step5: u.judged(5), state2, d90, end: end2 }).toEqual(
      sent ? { step5: OPEN, state2: "unknown_running", d90: ["refused:sent_by_other_open=1"], end: 0 } : { step5: OPEN, state2: "not_started", d90: ["closed=1"], end: 0 },
    );

    const v = restart(path, 2, NOW + 50000);
    const three = await boot(v);
    await v.greet(0, [fact]);
    await v.greet(1, []);
    v.open();
    await v.w.time.advance(7000);
    const ledger = v.w.opened!;
    const holds = known(ledger.peekHolds(10)).slotHolds;
    v.w.wall = NOW + 60000;
    const closed = replyOf(
      releaseHandler("close-unconfirmed", three.admin, three.release)(
        { runId: job.runId, fromState: "unknown_running", podName: "worker-replacement", podStartedAt: String(NOW + 45000) },
        v.w.time.monoNow() + 1000,
      ),
    );
    const target = holds[0];
    const separate =
      target === undefined
        ? null
        : replyOf(
            releaseHandler("release-hold", three.admin, three.release)(
              { executorId: target.executorId, runId: target.runId, runGeneration: String(target.runGeneration), observation: String(target.observation), podName: "worker-replacement", podStartedAt: String(NOW + 45000) },
              v.w.time.monoNow() + 1000,
            ),
          );
    const free = ledger.slotFree("worker");
    const other = tryStart(ledger, must(ledger.admitRun(worker())).run.runId, v.w.wall);
    const end3 = await three.stop();
    expect({ step5: v.judged(5), held: holds.map((row) => [row.why, row.heldAt]), closed, separate, free, other, end: end3 }).toEqual(
      sent
        ? { step5: OPEN, held: [], closed: "closed", separate: null, free: FREE, other: "started", end: 0 }
        : { step5: OPEN, held: [["ended_in_ledger", NOW + 50000]], closed: "state_changed", separate: "pod_started_too_early", free: BUSY, other: "slot_busy", end: 0 },
    );
  });
}

// ---- H4: 5단계를 불렀고 조립이 아직 받아들이지 않은 사이의 인사도 적는다 (E2·E4의 수락 경계) ----

// 5단계 기한 안의 박자와 장부 밖 활성 인사의 차례를 바꾼다(음수면 인사가 먼저). 조립이 받아들이기 전에 전달된 인사는 슬롯을 막는다.
// 받아들인 뒤의 인사는 답 줄의 몫이다(main과 같다). main은 수락 전 순서 셋에서도 슬롯을 열었다(약점, 고친 쪽의 값).
for (const turns of [-4, -2, -1, 0, 1, 2, 3, 4, 5, 7, 10]) {
  test(`H4 5단계 수락 전후의 장부 밖 인사, 약속 차례 ${turns}`, async () => {
    const t = arrange(2, SLOW);
    const running = await boot(t);
    await t.greet(0, []);
    const old = await t.greet(1, []);
    t.open();
    await t.w.time.advance(3999);
    expect([t.judged(4) !== undefined, t.judged(5)]).toEqual([true, undefined]);
    t.close(old);
    const b = await t.begin(1);
    const ledger = t.w.opened!;
    // 그 인사를 조립의 deliver에 넘기기 직전의 5단계 수락 여부와 장부의 허가.
    const delivered: { seen: { accepted: boolean; granted: boolean } | null } = { seen: null };
    t.trace.delivered = () => {
      delivered.seen = { accepted: t.judged(5) !== undefined, granted: t.w.captured.restorer!.value.intakeOpen() };
    };
    const greet = () => t.say(b, 1, "hello", t.hello([GHOST]));
    const tick = () => t.w.time.advance(1);
    const first = turns < 0 ? greet() : tick();
    for (let i = 0; i < Math.abs(turns); i++) await Promise.resolve();
    await Promise.all([first, turns < 0 ? tick() : greet()]);
    await t.w.time.advance(1200);
    const free = ledger.slotFree("worker");
    const end = await running.stop();
    const before = turns < 0;
    expect({ seen: delivered.seen, step5: t.judged(5), free, end, rows: marks(t.w.ledgerPath) }).toEqual({
      seen: before ? { accepted: false, granted: turns === -1 } : { accepted: true, granted: true },
      step5: OPEN,
      free: before ? BUSY : FREE,
      end: 0,
      rows: before ? [["outside_ledger", 1]] : [],
    });
  });
}

// ---- H5·H8: 장부가 거절한 받는 순간의 관측을 다시 적는 시각과 자리 (iv)·(v) ----

// 받는 순간의 쓰기가 한 번 거절되고 연결이 끊긴다. 그 사이 파드가 바뀌고(+1500ms) 빈 인사만 온다(+2000ms). 다시 적은 차단의 held_at이
// 받은 시각이라 교체된 파드로 풀린다(main은 그 인사를 적지 않아 앞 기동의 차단만 남는다).
test("H5 다시 적기를 기다리는 동안 교체된 파드로 점유를 풀기", async () => {
  const t = arrange(2, SLOW);
  const path = t.w.ledgerPath;
  const setup = ready(open(path));
  const job = must(setup.admitRun(session())).run;
  setup.close();
  const active = { ...GHOST, run_id: job.runId, run_generation: job.runGeneration, state: "running" as const };
  const first = await boot(t);
  await t.greet(0, [active]);
  await t.greet(1, []);
  t.open();
  await t.w.time.advance(6000);
  expect(t.w.opened!.slotFree("worker")).toEqual(BUSY);
  expect(await first.stop()).toBe(0);

  const u = restart(path, 2, NOW + 1000);
  const second = await boot(u);
  const ledger = u.w.opened!;
  let reject = true;
  const hold = ledger.holdSlots.bind(ledger);
  ledger.holdSlots = (...args) => (reject ? { ok: false, reason: "transition_denied" } : hold(...args));
  u.close(await u.greet(0, [{ ...active, state: "finalized" }]));
  reject = false;
  u.w.wall = NOW + 2000;
  await u.greet(0, []);
  await u.greet(1, []);
  u.open();
  await u.w.time.advance(6500);
  const row = known(ledger.peekHolds(10)).slotHolds[0];
  if (row === undefined) throw new Error("차단 없음");
  const release = ledger.releaseSlotHold({
    executorId: EXECUTOR,
    runId: job.runId,
    runGeneration: job.runGeneration,
    observation: row.observation,
    checkedBy: "pod_replaced",
    podName: "worker-replacement",
    podStartedAt: NOW + 1500,
    now: NOW + 3000,
  });
  const free = ledger.slotFree("worker");
  const end = await second.stop();
  expect({ step5: u.judged(5), release: release.ok, free, end }).toEqual({ step5: OPEN, release: true, free: FREE, end: 0 });
});

// 2단계 전에만 받는 순간의 쓰기가 거절되고 연결이 끊긴다. 현관 답은 기한 1ms 전에 오고 2단계 안의 인사·영수증은 없다. 2단계는 붙든
// 관측을 다시 적지 않으므로 그 비용(쓰기마다 2ms)이 현관 답의 수락을 밀지 않는다.
test("H8 현관 답만 온 2단계는 붙든 관측을 다시 적지 않는다", async () => {
  const t = arrange(2, SLOW);
  const running = await boot(t);
  const ledger = t.w.opened!;
  const hold = ledger.holdSlots.bind(ledger);
  let reject = true;
  let charge = false;
  let charged = 0;
  ledger.holdSlots = (...args) => {
    if (reject) return { ok: false, reason: "transition_denied" };
    const result = hold(...args);
    if (charge) {
      charged++;
      t.w.time.set(t.w.time.monoNow() + 2);
    }
    return result;
  };
  t.close(await t.greet(0, [GHOST]));
  await t.greet(0, []);
  await t.greet(1, []);
  await t.w.time.advance(1000);
  expect(t.front).toEqual([1000]);
  reject = false;
  charge = true;
  await t.w.time.advance(29999);
  t.open();
  await t.w.time.flush();
  charge = false;
  const accepted = t.judged(2) !== undefined;
  const fatal = fatals(t);
  await t.w.time.advance(7000);
  const end = await running.stop();
  expect({ charged, accepted, fatal, step5: t.judged(5), end }).toEqual({ charged: 0, accepted: true, fatal: [], step5: OPEN, end: 0 });
});

// ---- H6: 2단계가 같은 근거를 저장하면 접수를 연다 (iii) ----

// 장부 연산의 첫 두 호출만 거절한다(받는 순간·2단계). 셋째 호출이 저장하면 그 기동의 접수는 main처럼 열린다.
for (const method of ["holdSlots", "recordRunSightings"] as const) {
  test(`H6 2단계에서 같은 관측을 저장한 뒤의 접수(${method})`, async () => {
    const t = arrange(2, SLOW);
    const path = t.w.ledgerPath;
    const seed = open(path);
    const job = startedWorker(seed);
    seed.close();
    const running = await boot(t);
    const ledger = t.w.opened!;
    const real = (ledger[method] as (...args: unknown[]) => unknown).bind(ledger);
    let calls = 0;
    (ledger as unknown as Record<string, unknown>)[method] = (...args: unknown[]) => (++calls <= 2 ? { ok: false, reason: "transition_denied" } : real(...args));
    await t.greet(1, []);
    const status = method === "holdSlots" ? GHOST : { ...GHOST, run_id: job.runId, run_generation: job.from.runGeneration, state: "preparing" as const };
    await t.greet(0, [status]);
    t.open();
    await t.w.time.advance(9000);
    const healthy = ledger.health().writable;
    const end = await running.stop();
    expect({ calls, step5: t.judged(5), healthy, end, holds: holdRows(path).filter((row) => row.run_id === status.run_id).length, sightings: sightingRows(path, status.run_id).length }).toEqual({
      calls: 3,
      step5: OPEN,
      healthy: true,
      end: 0,
      holds: method === "holdSlots" ? 1 : 0,
      sightings: method === "holdSlots" ? 0 : 1,
    });
  });
}

// ---- H7: 판정할 항목이 없는 인사의 읽기 실패·시계 오류는 접수를 닫지 않는다 (iii) ----

// read-unknown·read-error: 빈 인사를 받는 동안 장부의 실행 목록 읽기가 모름을 내거나 SQLite 오류를 낸다(빈 인사는 읽지 않는다).
// invalid-clock: 판정할 항목이 있는 인사를 받는 순간 시계가 한 번 NaN을 낸다(적을 때의 시각을 쓴다).
for (const mode of ["read-unknown", "read-error", "invalid-clock"] as const) {
  test(`H7 받는 순간 판정의 읽기 실패(${mode})`, async () => {
    const t = arrange(2, SLOW);
    const setup = ready(open(t.w.ledgerPath));
    const job = startedWorker(setup);
    setup.close();
    let receiving = false;
    let listing = false;
    depsOf(t).openLedger = (path, options) => {
      const opened = openLedger(path, {
        ...options,
        faults: {
          at(point: string) {
            if (mode === "read-error" && receiving && listing && point === "read") throw new Error("disk I/O error");
          },
        },
      });
      if (opened.ok) t.w.opened = opened.ledger;
      return opened;
    };
    const running = await boot(t);
    const ledger = t.w.opened!;
    const list = ledger.listRuns.bind(ledger);
    ledger.listRuns = (options) => {
      if (receiving && mode === "read-unknown") return { known: false, reason: "closed" };
      listing = true;
      try {
        return list(options);
      } finally {
        listing = false;
      }
    };
    await t.greet(1, []);
    const conn = await t.begin(0);
    const wall = t.w.deps.wallNow;
    t.trace.delivered = () => {
      receiving = true;
      if (mode === "invalid-clock")
        depsOf(t).wallNow = () => {
          depsOf(t).wallNow = wall;
          return Number.NaN;
        };
    };
    const fact = { ...GHOST, run_id: job.runId, run_generation: job.from.runGeneration, state: "preparing" as const };
    await t.say(conn, 0, "hello", t.hello(mode === "invalid-clock" ? [fact] : []));
    t.trace.delivered = null;
    depsOf(t).wallNow = wall;
    receiving = false;
    const healthy = ledger.health().writable;
    t.close(conn);
    await t.greet(0, mode === "invalid-clock" ? [fact] : []);
    t.open();
    await t.w.time.advance(8000);
    const end = await running.stop();
    expect({ healthy, step5: t.judged(5), fatal: fatals(t), end, sightings: sightingRows(t.w.ledgerPath, job.runId).length }).toEqual({
      healthy: true,
      step5: OPEN,
      fatal: [],
      end: 0,
      sightings: mode === "invalid-clock" ? 1 : 0,
    });
  });
}

// 빈 인사를 받는 순간 시계가 한 번 던지고 회복한다.
test("H7 빈 인사에서만 시계가 한 번 던진 뒤의 접수", async () => {
  const t = arrange(2, SLOW);
  const running = await boot(t);
  const conn = await t.begin(0);
  const wall = t.w.deps.wallNow;
  t.trace.delivered = () => {
    depsOf(t).wallNow = () => {
      depsOf(t).wallNow = wall;
      throw new Error("clock unavailable");
    };
  };
  await t.say(conn, 0, "hello", t.hello([]));
  depsOf(t).wallNow = wall;
  t.trace.delivered = null;
  await t.greet(1, []);
  t.open();
  await t.w.time.advance(6500);
  const healthy = t.w.opened!.health().writable;
  const end = await running.stop();
  expect({ healthy, step5: t.judged(5), end, rows: marks(t.w.ledgerPath) }).toEqual({ healthy: true, step5: OPEN, end: 0, rows: [] });
});

// 서명된 장부 밖 인사를 받는 순간의 점유 쓰기에서 한 번 SQLite 오류가 난다. 받는 순간 쓰기의 오류는 장부 고장이 아니고(D-184), 열린
// 연결의 같은 인사를 2단계가 적는다.
test("H7 서명된 full 처리 중 한 번의 SQLite 쓰기 오류", async () => {
  const t = arrange(2, SLOW);
  const fault = faultAt(t, "slot_hold:before_commit");
  const running = await boot(t);
  await t.greet(0, []);
  fault.armed = true;
  await t.greet(1, [GHOST]);
  fault.armed = false;
  const healthy = t.w.opened!.health().writable;
  t.open();
  await t.w.time.advance(6000);
  const end = await running.stop();
  expect({ healthy, step5: t.judged(5), fatal: fatals(t), end, rows: marks(t.w.ledgerPath) }).toEqual({ healthy: true, step5: OPEN, fatal: [], end: 0, rows: [["outside_ledger", 1]] });
});

// F10 대조: 2단계 뒤에 처음 받은 양성 보고는 답 줄이 서명 시각과 함께 적는다(받는 순간 판정은 양성 관측을 적지 않는다).
test("H7 2단계 뒤 첫 양성 관측의 서명 시각", async () => {
  const t = arrange(2, SLOW);
  const setup = open(t.w.ledgerPath);
  const job = startedWorker(setup);
  setup.close();
  const running = await boot(t);
  const old = await t.greet(0, []);
  await t.greet(1, []);
  t.open();
  await t.w.time.advance(1100);
  expect([t.judged(2) !== undefined, t.judged(3)]).toEqual([true, undefined]);
  t.close(old);
  t.w.wall = NOW + 1200;
  await t.greet(0, [{ ...GHOST, state: "preparing", run_id: job.runId, run_generation: job.from.runGeneration }]);
  await t.w.time.advance(6000);
  const end = await running.stop();
  expect({ step5: t.judged(5), end, sightings: sightingRows(t.w.ledgerPath, job.runId) }).toEqual({
    step5: OPEN,
    end: 0,
    sightings: [{ executor_id: EXECUTOR, reported_state: "preparing", answered_at: NOW + 1200, received_at: NOW + 1200, coverage: "full" }],
  });
});

// ---- G3 대조: 영수증의 장부 쓰기는 main처럼 기한에 들고, 받는 순간 판정의 비용은 기한을 늦춘다 (v) ----

// 2단계 기한 1ms 전에 서명된 종료 영수증이 오고 그 장부 쓰기에 cost ms가 든다(main도 1ms면 만료다).
for (const cost of [0, 1]) {
  test(`G3 2단계 기한 직전 서명된 종료 영수증의 장부 쓰기 비용 ${cost}`, async () => {
    const t = arrange(2, SLOW);
    const setup = open(t.w.ledgerPath);
    const job = startedWorker(setup);
    setup.close();
    const running = await boot(t);
    const a = await t.greet(0, []);
    await t.greet(1, []);
    await t.w.time.advance(1000);
    const limit = t.w.time.monoNow() + SLOW.restoreStepWaitMs;
    await t.w.time.advance(29998);
    t.w.wall = NOW + t.at();
    const ledger = t.w.opened!;
    const apply = ledger.applyReceipt.bind(ledger);
    let applied = false;
    ledger.applyReceipt = (...args) => {
      const value = apply(...args);
      applied = value.ok;
      t.w.time.set(t.w.time.monoNow() + cost);
      return value;
    };
    t.w.time.set(limit - 1);
    await t.say(a, 0, "receipt_stopped", { receipt_id: id(), run_id: job.runId, remaining_processes: 0, stopped_at: t.w.wall, exit: "failed" }, job.from.runGeneration);
    t.open();
    await t.w.time.flush();
    const accepted = t.judged(2) !== undefined;
    const end = await running.stop();
    expect({ applied, accepted, fatal: fatals(t), end }).toEqual(
      cost === 0 ? { applied: true, accepted: true, fatal: [], end: 0 } : { applied: true, accepted: false, fatal: ["restore_lapsed"], end: 96 },
    );
  });
}

// 4단계가 게시를 현관에 묻는 동안 기한 1ms 전에 입력이 온다. hello는 받는 순간 판정의 비용(1ms)이라 기한을 늦춰 main처럼 받아들이고,
// 영수증은 장부 쓰기 비용이라 main처럼 만료다.
for (const input of ["hello", "receipt"] as const) {
  test(`G3 4단계의 현관 답 직전 입력 ${input}`, async () => {
    const t = arrange(2, SLOW);
    const seed = ready(open(t.w.ledgerPath));
    const job = startedWorker(seed);
    must(seed.recordPublication({ frontJobId: "job-a", candidateDigest: digest("publication"), runId: null, now: NOW }));
    seed.close();
    const answer = Promise.withResolvers<{ kind: "confirmed"; outcome: "posted" }>();
    let asked = 0;
    t.w.deps = {
      ...t.w.deps,
      frontDoor: {
        ...t.w.deps.frontDoor,
        publications: {
          lookup() {
            asked++;
            return answer.promise;
          },
        },
      },
    };
    const running = await boot(t);
    const a = await t.greet(0, []);
    const b = await t.greet(1, []);
    t.open();
    await t.w.time.advance(3000);
    expect(asked).toBe(1);
    const limit = t.w.time.monoNow() + SLOW.restoreStepWaitMs;
    await t.w.time.advance(29998);
    t.w.wall = NOW + t.at();
    t.close(b);
    const fresh = await t.begin(1);
    const ledger = t.w.opened!;
    const hold = ledger.holdSlots.bind(ledger);
    const receipt = ledger.applyReceipt.bind(ledger);
    let charged = 0;
    ledger.holdSlots = (...args) => {
      const result = hold(...args);
      charged++;
      t.w.time.set(t.w.time.monoNow() + 1);
      return result;
    };
    ledger.applyReceipt = (...args) => {
      const result = receipt(...args);
      charged++;
      t.w.time.set(t.w.time.monoNow() + 1);
      return result;
    };
    t.w.time.set(limit - 1);
    if (input === "hello") await t.say(fresh, 1, "hello", t.hello([GHOST]));
    else await t.say(a, 0, "receipt_stopped", { receipt_id: id(), run_id: job.runId, remaining_processes: 0, stopped_at: t.w.wall, exit: "failed" }, job.from.runGeneration);
    answer.resolve({ kind: "confirmed", outcome: "posted" });
    await t.w.time.flush();
    const accepted = t.judged(4) !== undefined;
    const fatal = fatals(t);
    await t.w.time.advance(6000);
    const end = await running.stop();
    expect({ accepted, fatal, end }).toEqual(input === "hello" ? { accepted: true, fatal: [], end: 0 } : { accepted: false, fatal: ["restore_lapsed"], end: 96 });
  });
}

// ---- H9: 2단계의 점유 복사·영수증 커밋·실행 목록 읽기의 차례 (iv) ----

// 같은 연결의 정리(종료) 영수증과 복원 2단계의 차례를 바꾼다. overlap이면 현관 답(2단계의 시작)과 영수증을 함께 진행하고, 아니면
// 2단계를 받아들인 뒤 영수증을 보낸다. 차례는 점유 복사(occupancy)·영수증 커밋(receipt)·2단계의 실행 목록 읽기(list)로 적고 단언한다
// (받는 순간 판정의 읽기는 soft라 세지 않는다). 영수증이 실행 목록 읽기 앞이면 2단계가 연결 표의 옛 사본으로 차단을 적는다(main과 같다).
async function receiptOrder(shift: number, cleanup: boolean, overlap: boolean) {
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
  const order: string[] = [];
  const port = t.w.captured.restorer!.ports.occupancy;
  const copy = port.occupancy.bind(port);
  port.occupancy = () => {
    const out = copy();
    order.push("occupancy");
    return out;
  };
  const ledger = t.w.opened!;
  const list = ledger.listRuns.bind(ledger);
  ledger.listRuns = (options) => {
    if (options?.soft !== true) order.push("list");
    return list(options);
  };
  const apply = ledger.applyReceipt.bind(ledger);
  ledger.applyReceipt = (...args) => {
    const result = apply(...args);
    if (result.ok) order.push("receipt");
    return result;
  };
  const a = await t.greet(0, [{ run_id: job.runId, run_generation: job.from.runGeneration, state: cleanup ? "cleanup_pending" : "running", last_receipt_id: receiptId }]);
  await t.w.time.advance(120);
  await t.greet(1, []);
  if (!overlap) {
    t.open();
    await t.w.time.flush();
  }
  order.push("race");
  const receipt = () =>
    cleanup
      ? t.say(a, 0, "receipt_cleaned", { receipt_id: id(), run_id: job.runId, instruction_request_id: finalize, cleaned_at: NOW }, job.from.runGeneration)
      : t.say(a, 0, "receipt_stopped", { receipt_id: id(), run_id: job.runId, remaining_processes: 0, stopped_at: NOW, exit: "failed" }, job.from.runGeneration);
  const tick = overlap ? async () => t.open() : () => t.w.time.advance(80);
  const first = shift < 0 ? receipt() : tick();
  for (let i = 0; i < Math.abs(shift); i++) await Promise.resolve();
  await Promise.all([first, shift < 0 ? tick() : receipt()]);
  await t.w.time.flush();
  // 뒤의 박자들도 실행 목록을 읽으므로 경합이 끝난 여기까지의 차례만 본다.
  const seen = [...order];
  expect(known(ledger.getRun(job.runId))?.state).toBe(cleanup ? "finalized" : "failed_stopped");
  await t.w.time.advance(1000);
  if (!cleanup) {
    const requestId = id();
    must(ledger.recordFinalizeInstruction({ runId: job.runId, requestId, stopGeneration: 0, now: NOW }));
    await t.say(a, 0, "receipt_cleaned", { receipt_id: id(), run_id: job.runId, instruction_request_id: requestId, cleaned_at: NOW }, job.from.runGeneration);
    expect(known(ledger.getRun(job.runId))?.state).toBe("finalized");
  }
  const free = ledger.slotFree("worker");
  const end = await running.stop();
  return { order: seen, step5: t.judged(5), free, end, rows: marks(t.w.ledgerPath) };
}

// 2단계를 받아들인 뒤의 영수증(boot-restart-race.test.ts의 R2와 같은 차례): 영수증은 늘 두 읽기 뒤다.
for (let shift = -4; shift <= 8; shift++) {
  test(`H9 2단계 수락 뒤 정리 영수증의 차례 ${shift}`, async () => {
    expect(await receiptOrder(shift, true, false)).toEqual({ order: ["occupancy", "list", "race", "receipt"], step5: OPEN, free: FREE, end: 0, rows: [] });
  });
}
for (const shift of [0, 1, 2]) {
  test(`H9 2단계 수락 뒤 종료 영수증의 차례 ${shift}`, async () => {
    expect(await receiptOrder(shift, false, false)).toEqual({ order: ["occupancy", "list", "race", "receipt"], step5: OPEN, free: FREE, end: 0, rows: [] });
  });
}

// 2단계와 겹친 영수증: 음수면 점유 복사 앞, 0이면 점유 복사와 실행 목록 읽기 사이, 양수면 두 읽기 뒤에 커밋한다.
const overlapOrder = (shift: number) =>
  shift < 0 ? ["race", "receipt", "occupancy", "list"] : shift === 0 ? ["race", "occupancy", "receipt", "list"] : ["race", "occupancy", "list", "receipt"];
for (let shift = -4; shift <= 8; shift++) {
  test(`H9 2단계와 겹친 정리 영수증의 차례 ${shift}`, async () => {
    const blocked = shift <= 0;
    expect(await receiptOrder(shift, true, true)).toEqual({
      order: overlapOrder(shift),
      step5: OPEN,
      free: blocked ? BUSY : FREE,
      end: 0,
      rows: blocked ? [["ended_in_ledger", 1]] : [],
    });
  });
}
for (const shift of [0, 1, 2, 3, 4]) {
  test(`H9 2단계와 겹친 종료 영수증의 차례 ${shift}`, async () => {
    const blocked = shift <= 0;
    expect(await receiptOrder(shift, false, true)).toEqual({
      order: overlapOrder(shift),
      step5: OPEN,
      free: blocked ? BUSY : FREE,
      end: 0,
      rows: blocked ? [["state", 1]] : [],
    });
  });
}
