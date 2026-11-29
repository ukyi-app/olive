// 받는 순간 판정(Restorer.sightOnArrival, D-182·D-184)의 단위 시험. 같은 답이면 2단계와 같은 점유 관측을 적고 양성 관측은 적지 않는지,
// 장부가 거절한 관측을 붙들어 다시 적는지(5단계까지 남으면 접수를 닫는지), 받지 않는 꼴(부분 조회)과 D-90이 닫을 꼴의 실행은 적지 않는지,
// 읽기·쓰기의 SQLite 오류가 장부 고장이 아닌지 본다.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type { RunStatus } from "../../src/contract/v1/index.ts";
import { type Ledger, type OccupancyAnswer, type RestorePorts, Restorer } from "../../src/ledger/index.ts";
import { clock, digest, id, must, NOW, open, ready, SESSION_EXECUTOR, session, startedWorker, tempPath, WORKER_EXECUTOR, worker } from "./helpers.ts";

const OPTS = { requiredPeers: ["front-door"] };

function ports(occupancy: () => OccupancyAnswer[] = () => []): RestorePorts {
  return {
    stopAuthority: { latestStop: async () => null },
    peers: { contracts: async () => [{ peer: "front-door", contract: "olive-control/v2", policy: "match" }] },
    occupancy: { occupancy: async () => occupancy() },
    publications: { lookup: async () => ({ kind: "pending" as const }) },
  };
}

// 두 장부에 같은 실행 ID로 같은 상태를 만든다: 대기 작업자, 종료 확인이 있는 작업자(자리를 쥔다), 대기 세션.
const IDS = { queued: id(), stopped: id(), session: id(), ghost: id() };
function arrangeRuns(path: string): Ledger {
  const ledger = ready(open(path));
  must(ledger.admitRun(worker({ runId: IDS.queued })));
  const stopped = startedWorker(ledger, { runId: IDS.stopped });
  must(ledger.applyReceipt({ action: "receipt_stopped", receiptId: id(), runId: IDS.stopped, exit: "failed", bodyDigest: digest("stop"), now: NOW }, stopped.from));
  must(ledger.admitRun(session({ runId: IDS.session })));
  return ledger;
}

// 판정의 갈래를 지나는 답 하나: 장부 밖, 대기 ID, 종료 확인 뒤 running, 다른 실행기의 실행, 모름.
function answerFor(ledger: Ledger): OccupancyAnswer {
  const generation = (runId: string) => ledger.runGeneration(runId) as number;
  const runs: RunStatus[] = [
    { run_id: IDS.ghost, state: "running", run_generation: 3, last_receipt_id: null },
    { run_id: IDS.queued, state: "finalized", run_generation: generation(IDS.queued), last_receipt_id: null },
    { run_id: IDS.stopped, state: "running", run_generation: generation(IDS.stopped), last_receipt_id: null },
    { run_id: IDS.session, state: "running", run_generation: generation(IDS.session), last_receipt_id: null },
    { run_id: id(), state: "not_known", run_generation: null, last_receipt_id: null },
  ];
  return { executorId: WORKER_EXECUTOR, coverage: "full", runs };
}

function written(path: string) {
  const db = new Database(path, { readonly: true });
  try {
    return {
      holds: db.query("SELECT executor_id, run_id, kind, run_generation, holds_slot, why FROM slot_holds ORDER BY run_id").all(),
      sightings: db.query("SELECT run_id, executor_id, run_generation, reported_state, last_receipt_id, answered_at, received_at, coverage FROM run_sightings ORDER BY run_id").all(),
    };
  } finally {
    db.close();
  }
}

test("받는 순간 판정: 같은 답이면 2단계와 같은 점유 관측을 적고 양성 관측은 적지 않는다", async () => {
  const viaStep2 = tempPath();
  const first = arrangeRuns(viaStep2);
  const answer = answerFor(first);
  const step2 = new Restorer(first, ports(() => [answer]), clock, OPTS);
  await step2.step1();
  await step2.step2();
  first.close();

  const viaArrival = tempPath();
  const second = arrangeRuns(viaArrival);
  const arrival = new Restorer(second, ports(), clock, OPTS);
  await arrival.step1();
  arrival.sightOnArrival(answerFor(second));
  second.close();

  const expected = written(viaStep2);
  // 판정의 갈래가 모두 줄을 냈는지 먼저 본다(장부 밖, 대기 ID, 종료 확인 뒤 running, 다른 실행기).
  expect(expected.holds.map((row) => (row as { why: string }).why).sort()).toEqual(["executor", "outside_ledger", "state", "state"]);
  // 2단계는 지정 실행기가 같은 세대로 안다고 한 실행(대기 ID, 종료 확인 뒤 running)의 양성 관측도 적는다. 받는 순간 판정은 그 표를
  // 2단계와 답 줄에 맡긴다(D-184).
  expect(expected.sightings.length).toBe(2);
  expect(written(viaArrival)).toEqual({ holds: expected.holds, sightings: [] });
});

test("받는 순간 판정: 1단계 전·5단계 뒤와 부분 조회의 답은 적지 않는다", async () => {
  const path = tempPath();
  const ledger = arrangeRuns(path);
  const answer = answerFor(ledger);
  const restorer = new Restorer(ledger, ports(), clock, OPTS);
  restorer.sightOnArrival(answer);
  await restorer.step1();
  restorer.sightOnArrival({ ...answer, coverage: "partial" });
  await restorer.step2();
  await restorer.step3();
  await restorer.step4();
  expect((await restorer.step5()).intakeMayOpen).toBe(true);
  restorer.sightOnArrival(answer);
  ledger.close();
  expect(written(path)).toEqual({ holds: [], sightings: [] });
});

// 장부의 거절(SQLite 오류가 아닌 ok:false)을 앞의 calls번만 돌려준다.
function refuseFirst<K extends "holdSlots" | "recordRunSightings">(ledger: Ledger, method: K, calls: number) {
  const real = (ledger[method] as (...args: unknown[]) => unknown).bind(ledger);
  let seen = 0;
  (ledger as unknown as Record<string, unknown>)[method] = (...args: unknown[]) => (++seen <= calls ? { ok: false, reason: "transition_denied" } : real(...args));
  return () => seen;
}

test("받는 순간 판정: holdSlots가 거절한 관측은 붙들었다가 5단계에서 다시 적는다", async () => {
  const path = tempPath();
  const ledger = arrangeRuns(path);
  const answer = answerFor(ledger);
  const calls = refuseFirst(ledger, "holdSlots", 1);
  const restorer = new Restorer(ledger, ports(), clock, OPTS);
  await restorer.step1();
  restorer.sightOnArrival(answer);
  expect(calls()).toBe(1);
  // 그 인사의 연결은 2단계 전에 끊겨 2단계의 점유 읽기에는 없다. 2단계는 붙든 관측을 다시 적지 않는다(현관 답 뒤의 비용을 늘리지 않는다).
  await restorer.step2();
  expect(calls()).toBe(1);
  await restorer.step3();
  await restorer.step4();
  const step5 = await restorer.step5();
  expect(calls()).toBe(2);
  expect([step5.intakeMayOpen, step5.closedBecause]).toEqual([true, []]);
  expect(ledger.slotFree("worker")).toEqual({ known: true, value: false });
  ledger.close();
  const rows = written(path);
  expect(rows.holds.length).toBe(4);
  expect(rows.sightings).toEqual([]);
});

test("받는 순간 판정: holdSlots의 거절이 5단계까지 남으면 그 기동의 접수를 닫는다", async () => {
  const path = tempPath();
  const ledger = arrangeRuns(path);
  const answer = answerFor(ledger);
  const restorer = new Restorer(ledger, ports(), clock, OPTS);
  await restorer.step1();
  await restorer.step2();
  // 2단계 뒤에 받은 인사를 장부가 끝까지 거절한다.
  refuseFirst(ledger, "holdSlots", Number.MAX_SAFE_INTEGER);
  restorer.sightOnArrival(answer);
  await restorer.step3();
  await restorer.step4();
  const step5 = await restorer.step5();
  expect([step5.intakeMayOpen, step5.closedBecause]).toEqual([false, ["occupancy_unresolved"]]);
  expect(restorer.intakeOpen()).toBe(false);
});

// 양성 관측은 2단계와 답 줄이 적는다(D-184). 받는 순간 판정은 recordRunSightings를 부르지 않으므로 그 거절이 접수를 닫지 않는다.
test("받는 순간 판정: recordRunSightings를 부르지 않는다(끝까지 거절해도 5단계가 연다)", async () => {
  const path = tempPath();
  const ledger = arrangeRuns(path);
  const answer = answerFor(ledger);
  const calls = refuseFirst(ledger, "recordRunSightings", Number.MAX_SAFE_INTEGER);
  const restorer = new Restorer(ledger, ports(), clock, OPTS);
  await restorer.step1();
  restorer.sightOnArrival(answer);
  expect(calls()).toBe(0);
  await restorer.step2();
  await restorer.step3();
  await restorer.step4();
  const step5 = await restorer.step5();
  expect(calls()).toBe(0);
  expect([step5.intakeMayOpen, step5.closedBecause]).toEqual([true, []]);
  ledger.close();
  const rows = written(path);
  expect(rows.holds.length).toBe(4);
  expect(rows.sightings).toEqual([]);
});

test("받는 순간 판정: 다음 인사의 쓰기가 앞 인사의 거절된 관측도 함께 적는다", async () => {
  const path = tempPath();
  const ledger = arrangeRuns(path);
  const answer = answerFor(ledger);
  refuseFirst(ledger, "holdSlots", 1);
  const restorer = new Restorer(ledger, ports(), clock, OPTS);
  await restorer.step1();
  await restorer.step2();
  restorer.sightOnArrival(answer);
  restorer.sightOnArrival({ executorId: WORKER_EXECUTOR, coverage: "full", runs: [] });
  await restorer.step3();
  await restorer.step4();
  expect((await restorer.step5()).intakeMayOpen).toBe(true);
  ledger.close();
  expect(written(path).holds.length).toBe(4);
});

// 받는 순간 판정의 읽기·쓰기는 soft다(D-184): SQLite 오류여도 장부 고장으로 표시하지 않는다. 쓰지 못한 관측은 붙들어 5단계가 다시 적는다.
test("받는 순간 판정: 쓰기의 SQLite 오류는 장부 고장이 아니고 붙든 관측을 5단계가 다시 적는다", async () => {
  const path = tempPath();
  arrangeRuns(path).close();
  let failing = true;
  const ledger = open(path, {
    faults: {
      at(point: string) {
        if (failing && point === "slot_hold:before_commit") throw new Error("disk I/O error");
      },
    },
  });
  const restorer = new Restorer(ledger, ports(), clock, OPTS);
  await restorer.step1();
  restorer.sightOnArrival(answerFor(ledger));
  expect(ledger.health().writable).toBe(true);
  expect(ledger.slotHolds()).toEqual({ known: true, value: [] });
  failing = false;
  await restorer.step2();
  await restorer.step3();
  await restorer.step4();
  const step5 = await restorer.step5();
  expect([step5.intakeMayOpen, step5.closedBecause]).toEqual([true, []]);
  ledger.close();
  expect(written(path).holds.length).toBe(4);
});

// 판정할 항목이 있는 인사를 읽지 못하면 무엇을 잃었는지 모른다: 장부 고장은 아니지만 그 기동의 접수를 닫는다(D-184, E3의 확대).
test("받는 순간 판정: 판정할 항목이 있는 인사의 실행 목록을 읽지 못하면 장부 고장 없이 접수를 닫는다", async () => {
  const path = tempPath();
  arrangeRuns(path).close();
  let failing = false;
  const ledger = open(path, {
    faults: {
      at(point: string) {
        if (failing && point === "read") throw new Error("disk I/O error");
      },
    },
  });
  const restorer = new Restorer(ledger, ports(), clock, OPTS);
  await restorer.step1();
  const answer = answerFor(ledger);
  failing = true;
  restorer.sightOnArrival(answer);
  failing = false;
  expect(ledger.health().writable).toBe(true);
  await restorer.step2();
  await restorer.step3();
  await restorer.step4();
  const step5 = await restorer.step5();
  expect([step5.intakeMayOpen, step5.closedBecause]).toEqual([false, ["occupancy_unresolved"]]);
  expect(ledger.health().writable).toBe(true);
  ledger.close();
  expect(written(path)).toEqual({ holds: [], sightings: [] });
});

// 판정할 항목이 없는 인사(빈 목록, not_known만)는 읽지 않는다: 읽기가 실패해도 잃은 것이 없어 접수를 닫지 않는다.
test("받는 순간 판정: 판정할 항목이 없는 인사는 실행 목록을 읽지 않는다", async () => {
  const path = tempPath();
  const ledger = arrangeRuns(path);
  const restorer = new Restorer(ledger, ports(), clock, OPTS);
  await restorer.step1();
  let reads = 0;
  const list = ledger.listRuns.bind(ledger);
  ledger.listRuns = (options) => {
    reads++;
    return list(options);
  };
  restorer.sightOnArrival({ executorId: WORKER_EXECUTOR, coverage: "full", runs: [] });
  restorer.sightOnArrival({ executorId: WORKER_EXECUTOR, coverage: "full", runs: [{ run_id: id(), state: "not_known", run_generation: null, last_receipt_id: null }] });
  expect(reads).toBe(0);
  ledger.listRuns = list;
  await restorer.step2();
  await restorer.step3();
  await restorer.step4();
  expect((await restorer.step5()).intakeMayOpen).toBe(true);
});

// D-90이 닫을 꼴의 실행(작업자, preparing·unknown_running, 종료 확인 없음)은 받는 순간 적지 않는다: 2단계가 보지 않은 관측으로 D-90의
// 판단(run_sighted·run_blocked)을 바꾸지 않게. 같은 답을 2단계가 받으면 main처럼 적는다.
test("받는 순간 판정: D-90이 닫을 꼴의 실행은 적지 않고 2단계는 적는다", async () => {
  const answers = (ledger: Ledger, runId: string): OccupancyAnswer[] => {
    const generation = ledger.runGeneration(runId) as number;
    return [
      { executorId: WORKER_EXECUTOR, coverage: "full", runs: [{ run_id: runId, state: "preparing", run_generation: generation, last_receipt_id: null }] },
      { executorId: SESSION_EXECUTOR, coverage: "full", runs: [{ run_id: runId, state: "running", run_generation: generation, last_receipt_id: null }] },
    ];
  };
  const viaArrival = tempPath();
  const first = ready(open(viaArrival));
  const job = startedWorker(first);
  expect(first.getRun(job.runId)).toMatchObject({ known: true, value: { state: "preparing", stopReceiptId: null } });
  const arrival = new Restorer(first, ports(), clock, OPTS);
  await arrival.step1();
  for (const answer of answers(first, job.runId)) arrival.sightOnArrival(answer);
  first.close();
  expect(written(viaArrival)).toEqual({ holds: [], sightings: [] });

  const viaStep2 = tempPath();
  const second = ready(open(viaStep2));
  const again = startedWorker(second, { runId: job.runId });
  const step2 = new Restorer(second, ports(() => answers(second, again.runId)), clock, OPTS);
  await step2.step1();
  await step2.step2();
  second.close();
  const rows = written(viaStep2);
  expect(rows.holds).toEqual([{ executor_id: SESSION_EXECUTOR, run_id: job.runId, kind: "session", run_generation: 1, holds_slot: 1, why: "executor" }]);
  expect(rows.sightings.length).toBe(1);
});

// 세션 실행기의 인사도 같은 판정이다: 종류는 보고한 실행기의 슬롯이다(다른 종류의 줄을 덮지 않는다).
test("받는 순간 판정: 세션 실행기가 작업자 실행을 안다고 하면 세션 종류의 줄로 적는다", async () => {
  const path = tempPath();
  const ledger = arrangeRuns(path);
  const restorer = new Restorer(ledger, ports(), clock, OPTS);
  await restorer.step1();
  restorer.sightOnArrival({ executorId: SESSION_EXECUTOR, coverage: "full", runs: [{ run_id: IDS.stopped, state: "running", run_generation: ledger.runGeneration(IDS.stopped) as number, last_receipt_id: null }] });
  ledger.close();
  expect(written(path).holds).toEqual([{ executor_id: SESSION_EXECUTOR, run_id: IDS.stopped, kind: "session", run_generation: 1, holds_slot: 1, why: "executor" }]);
});
