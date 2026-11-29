// 받는 순간 판정(Restorer.sightOnArrival, D-182)의 단위 시험. 같은 답이면 2단계와 같은 줄을 적는지, 장부가 거절한 관측을 붙들어 다시
// 적는지(5단계까지 남으면 접수를 닫는지), 받지 않는 꼴(부분 조회)은 적지 않는지, SQLite 오류는 장부 고장으로 남는지 본다.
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

test("받는 순간 판정: 같은 답이면 2단계와 같은 점유 관측·양성 관측을 적는다", async () => {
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
  expect(written(viaArrival)).toEqual(expected);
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

for (const method of ["holdSlots", "recordRunSightings"] as const) {
  test(`받는 순간 판정: ${method}가 거절한 관측은 붙들었다가 2단계에서 다시 적는다`, async () => {
    const path = tempPath();
    const ledger = arrangeRuns(path);
    const answer = answerFor(ledger);
    const calls = refuseFirst(ledger, method, 1);
    const restorer = new Restorer(ledger, ports(), clock, OPTS);
    await restorer.step1();
    restorer.sightOnArrival(answer);
    expect(calls()).toBe(1);
    // 그 인사의 연결은 2단계 전에 끊겨 2단계의 점유 읽기에는 없다.
    await restorer.step2();
    await restorer.step3();
    await restorer.step4();
    const step5 = await restorer.step5();
    expect([step5.intakeMayOpen, step5.closedBecause]).toEqual([true, []]);
    expect(ledger.slotFree("worker")).toEqual({ known: true, value: false });
    ledger.close();
    const rows = written(path);
    expect(rows.holds.length).toBe(4);
    expect(rows.sightings.length).toBe(2);
  });

  test(`받는 순간 판정: ${method}의 거절이 5단계까지 남으면 그 기동의 접수를 닫는다`, async () => {
    const path = tempPath();
    const ledger = arrangeRuns(path);
    const answer = answerFor(ledger);
    const restorer = new Restorer(ledger, ports(), clock, OPTS);
    await restorer.step1();
    await restorer.step2();
    // 2단계 뒤에 받은 인사를 장부가 끝까지 거절한다.
    refuseFirst(ledger, method, Number.MAX_SAFE_INTEGER);
    restorer.sightOnArrival(answer);
    await restorer.step3();
    await restorer.step4();
    const step5 = await restorer.step5();
    expect([step5.intakeMayOpen, step5.closedBecause]).toEqual([false, ["occupancy_unresolved"]]);
    expect(restorer.intakeOpen()).toBe(false);
  });
}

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

test("받는 순간 판정: 쓰기의 SQLite 오류는 장부 고장으로 남는다(조립이 ledger_unwritable로 끝낸다)", async () => {
  const path = tempPath();
  arrangeRuns(path).close();
  const ledger = open(path, {
    faults: {
      at(point: string) {
        if (point === "slot_hold:before_commit") throw new Error("disk I/O error");
      },
    },
  });
  const restorer = new Restorer(ledger, ports(), clock, OPTS);
  await restorer.step1();
  expect(ledger.health().writable).toBe(true);
  restorer.sightOnArrival(answerFor(ledger));
  expect(ledger.health()).toMatchObject({ writable: false });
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
