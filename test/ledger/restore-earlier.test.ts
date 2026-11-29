// 복원기가 앞서 모은 인사(EarlierHellosPort, D-178·D-179)를 어떻게 쓰는가. 장부 밖 실행은 점유 관측(outside_ledger)으로 더하고, 장부의 대기
// 실행을 안다고 한 항목은 실행기·세대와 상관없이 그 실행 ID만 막는다(state, holds_slot 0). 이웃 확인·전체 점유 개수·종료 대상·양성 관측·
// 다시 묻기에는 넣지 않는다. 2단계가 읽은 뒤 받은 인사는 2단계를 받아들일 때(settleStep2)나 5단계가 다시 읽어 적는다. 지금 연결의 답을 낸
// 연결(connection)에 인사 뒤 받은 영수증(receiptsAfter 포트)으로 낡은 인사 항목을 가르는 것도 본다. 실제 임시 장부에 적고 slot_holds를 직접 읽는다.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type { RunStatus } from "../../src/contract/v1/index.ts";
import { type EarlierHello, type Ledger, type OccupancyAnswer, RestoreOrderError, type RestorePorts, Restorer, RestoreStepError } from "../../src/ledger/index.ts";
import { RESTORE_KEY } from "../../src/ledger/ledger.ts";
import { clock, digest, id, must, NOW, open, ready, session, startedWorker, tempPath, worker, WORKER_EXECUTOR } from "./helpers.ts";

// 필수 이웃: 현관과 작업자 실행기 하나. 실행기는 전체 점유 응답이 정확히 하나 있어야 확인된다.
const OPTS = { requiredPeers: ["front-door", WORKER_EXECUTOR] };
const CONTRACTS = [
  { peer: "front-door", contract: "olive-control/v2", policy: "match" as const },
  { peer: WORKER_EXECUTOR, contract: "olive-control/v1" },
];

// 인사 뒤 같은 연결에서 장부가 처음 받은 영수증(EarlierHellosPort.receiptsAfter). 기본은 없음이다.
type After = (connection: number, runId: string, runGeneration: number) => readonly string[];

function ports(occupancy: OccupancyAnswer[], earlier: EarlierHello[] | (() => EarlierHello[]), after: After = () => []): RestorePorts {
  return {
    stopAuthority: { latestStop: async () => null },
    peers: { contracts: async () => CONTRACTS },
    occupancy: { occupancy: async () => occupancy },
    publications: { lookup: async () => ({ kind: "pending" as const }) },
    earlier: { hellos: typeof earlier === "function" ? earlier : () => earlier, receiptsAfter: after },
  };
}

// 지금 연결의 답을 낸 연결 번호. 시험이 고른 값이다.
const CONNECTION = 5;
const full = (runs: RunStatus[], connection?: number): OccupancyAnswer =>
  connection === undefined ? { executorId: WORKER_EXECUTOR, coverage: "full", runs } : { executorId: WORKER_EXECUTOR, coverage: "full", runs, connection };
const seen = (runs: EarlierHello["runs"], overflowed = false): EarlierHello => ({ executorId: WORKER_EXECUTOR, runs, overflowed });
// 그 연결·실행·세대에만 ids를 낸다.
const receivedOn = (connection: number, runId: string, generation: number, ids: readonly string[]): After => (c, r, g) => (c === connection && r === runId && g === generation ? ids : []);

async function restore(path: string, occupancy: OccupancyAnswer[], earlier: EarlierHello[] | (() => EarlierHello[]), after?: After) {
  const ledger = open(path);
  const restorer = new Restorer(ledger, ports(occupancy, earlier, after), clock, OPTS);
  await restorer.step1();
  const s2 = await restorer.step2();
  const s3 = await restorer.step3();
  await restorer.step4();
  const s5 = await restorer.step5();
  return { ledger, s2, s3, s5 };
}

// slotHolds()는 holds_slot = 1인 줄만 내므로 실행 ID만 막는 줄까지 파일에서 읽는다. 장부가 파일을 잠그므로 먼저 닫는다.
function rows(ledger: Ledger, path: string): unknown[] {
  ledger.close();
  const db = new Database(path, { readonly: true });
  try {
    return db.query("SELECT executor_id, run_id, run_generation, holds_slot, why FROM slot_holds ORDER BY observation").all();
  } finally {
    db.close();
  }
}

test("(1) 앞 인사의 장부 밖 cleanup_pending + 지금 인사 빈 full: 접수 열림, 작업자 슬롯 막힘, outside_ledger holds_slot 1 한 줄", async () => {
  const path = tempPath();
  const ghost = id();
  const { ledger, s2, s5 } = await restore(path, [full([])], [seen([{ run_id: ghost, state: "cleanup_pending", run_generation: 3 }])]);
  expect(s5).toMatchObject({ intakeMayOpen: true, closedBecause: [] });
  expect(ledger.slotFree("worker")).toEqual({ known: true, value: false });
  // 양성 관측(run_sightings)에는 넣지 않는다.
  expect(ledger.hasRunSighting(ghost)).toEqual({ known: true, value: null });
  expect(rows(ledger, path)).toEqual([{ executor_id: WORKER_EXECUTOR, run_id: ghost, run_generation: 3, holds_slot: 1, why: "outside_ledger" }]);
  expect(s2.holds).toMatchObject([{ executorId: WORKER_EXECUTOR, runId: ghost, runGeneration: 3, holdsSlot: true, why: "outside_ledger" }]);
  // 모은 것은 종료 대상이 아니다: 닫는 지시는 지금 연결이 답한 장부 밖 실행에만 낸다.
  expect(s2.terminate).toEqual([]);
});

test("(2) 같은 열쇠의 지금 인사가 not_started여도 앞의 활동 상태가 슬롯을 막는다: 관측 한 줄로 합침, holds_slot 1", async () => {
  const path = tempPath();
  const ghost = id();
  const now: RunStatus = { run_id: ghost, state: "not_started", run_generation: 3, last_receipt_id: null };
  const { ledger, s2, s5 } = await restore(path, [full([now])], [seen([{ run_id: ghost, state: "preparing", run_generation: 3 }, { run_id: ghost, state: "not_started", run_generation: 3 }])]);
  expect(s5).toMatchObject({ intakeMayOpen: true, closedBecause: [] });
  expect(ledger.slotFree("worker")).toEqual({ known: true, value: false });
  expect(rows(ledger, path)).toEqual([{ executor_id: WORKER_EXECUTOR, run_id: ghost, run_generation: 3, holds_slot: 1, why: "outside_ledger" }]);
  expect(s2.holds).toHaveLength(1);
  // 종료 대상은 지금 인사가 답한 그 하나뿐이다.
  expect(s2.terminate).toEqual([{ executorId: WORKER_EXECUTOR, runId: ghost, runGeneration: 3, why: "outside_ledger" }]);
});

test("(2) 대조: 앞 인사가 모두 끝난 상태면 실행 ID만 막고 슬롯은 막지 않는다", async () => {
  const path = tempPath();
  const ghost = id();
  const { ledger, s5 } = await restore(path, [full([])], [seen([{ run_id: ghost, state: "not_started", run_generation: 2 }, { run_id: ghost, state: "finalized", run_generation: 2 }])]);
  expect(s5).toMatchObject({ intakeMayOpen: true, closedBecause: [] });
  expect(ledger.slotFree("worker")).toEqual({ known: true, value: true });
  expect(rows(ledger, path)).toEqual([{ executor_id: WORKER_EXECUTOR, run_id: ghost, run_generation: 2, holds_slot: 0, why: "outside_ledger" }]);
});

test("(3) 앞 인사만 있고 지금 전체 점유 답이 없으면 occupancy_unconfirmed로 닫는다: 모은 것은 이웃 확인을 대신하지 않는다", async () => {
  const path = tempPath();
  const ghost = id();
  const { ledger, s2, s5 } = await restore(path, [], [seen([{ run_id: ghost, state: "running", run_generation: 1 }])]);
  expect(s2.occupancyUnconfirmed).toEqual([WORKER_EXECUTOR]);
  expect(s5).toMatchObject({ intakeMayOpen: false, closedBecause: ["occupancy_unconfirmed"] });
  // 차단은 그래도 적는다(다음 재시작이 같은 장부를 본다).
  expect(rows(ledger, path)).toEqual([{ executor_id: WORKER_EXECUTOR, run_id: ghost, run_generation: 1, holds_slot: 1, why: "outside_ledger" }]);
});

test("(4) 장부 안 실행의 옛 running은 쓰지 않는다: 종료 영수증 뒤 차단 0, 다시 묻기 0, 양성 관측 0", async () => {
  const path = tempPath();
  const setup = open(path);
  const { runId, requestId, from } = startedWorker(setup);
  must(setup.applyReceipt({ action: "receipt_started", receiptId: id(), runId, instructionRequestId: requestId, bodyDigest: digest("st"), now: NOW }, from));
  const generation = setup.runGeneration(runId) as number;
  must(setup.applyReceipt({ action: "receipt_stopped", receiptId: id(), runId, exit: "failed", bodyDigest: digest("stop"), now: NOW }, from));
  setup.close();
  const { ledger, s2, s3 } = await restore(path, [full([])], [seen([{ run_id: runId, state: "running", run_generation: generation }])]);
  // 장부에 있는 실행이라 null이 아니라 false다: 모은 옛 인사를 양성 관측으로 적었으면 true가 된다.
  expect(ledger.hasRunSighting(runId)).toEqual({ known: true, value: false });
  expect(rows(ledger, path)).toEqual([]);
  expect(s2.holds).toEqual([]);
  expect(s2.occupancyMismatches).toEqual([]);
  expect(s2.recheck).toEqual([]);
  expect(s2.terminate).toEqual([]);
  expect(s3.statusQueries).toEqual([]);
});

test("(5) 모으는 쪽이 넘쳤다고 표시한 실행기는 occupancy_unresolved로 접수를 닫는다(버린 답으로 열지 않는다)", async () => {
  const path = tempPath();
  const { ledger, s2, s5 } = await restore(path, [full([])], [seen([], true)]);
  expect(s2.unresolvedExecutors).toEqual([WORKER_EXECUTOR]);
  expect(s5).toMatchObject({ intakeMayOpen: false, closedBecause: ["occupancy_unresolved"] });
  expect(rows(ledger, path)).toEqual([]);
});

test("(5) 대조: 넘치지 않은 같은 실행기는 열린다", async () => {
  const { s5 } = await restore(tempPath(), [full([])], [seen([], false)]);
  expect(s5).toMatchObject({ intakeMayOpen: true, closedBecause: [] });
});

test("모은 인사를 읽다 던지면 2단계는 모름으로 실패하고 같은 복원기로 다시 부를 수 있다", async () => {
  const path = tempPath();
  const ghost = id();
  let calls = 0;
  const ledger = open(path);
  const restorer = new Restorer(
    ledger,
    ports([full([])], () => {
      calls += 1;
      if (calls === 1) throw new Error("시험: 메모리 포트 고장");
      return [seen([{ run_id: ghost, state: "running", run_generation: 1 }])];
    }),
    clock,
    OPTS,
  );
  await restorer.step1();
  await expect(restorer.step2()).rejects.toBeInstanceOf(RestoreStepError);
  expect(ledger.slotHolds()).toEqual({ known: true, value: [] });
  await restorer.step2();
  expect(rows(ledger, path)).toEqual([{ executor_id: WORKER_EXECUTOR, run_id: ghost, run_generation: 1, holds_slot: 1, why: "outside_ledger" }]);
});

// 시작한 작업자 실행 하나를 종료 영수증으로 failed_stopped에 두고, cleaned면 확정 지시와 정리 영수증으로 finalized까지 옮긴다.
function stoppedRun(path: string, cleaned: boolean) {
  const setup = open(path);
  const { runId, requestId, from } = startedWorker(setup);
  must(setup.applyReceipt({ action: "receipt_started", receiptId: id(), runId, instructionRequestId: requestId, bodyDigest: digest("st"), now: NOW }, from));
  const generation = setup.runGeneration(runId) as number;
  const stopId = id();
  must(setup.applyReceipt({ action: "receipt_stopped", receiptId: stopId, runId, exit: "failed", bodyDigest: digest("stop"), now: NOW }, from));
  const cleanId = id();
  if (cleaned) {
    const finalize = id();
    must(setup.recordFinalizeInstruction({ runId, requestId: finalize, stopGeneration: 0, now: NOW }));
    must(setup.applyReceipt({ action: "receipt_cleaned", receiptId: cleanId, runId, instructionRequestId: finalize, bodyDigest: digest("clean"), now: NOW }, from));
  }
  setup.close();
  return { runId, generation, stopId, cleanId };
}

test("(6) 장부의 대기 실행을 지정 실행기가 같은 세대로 끝났다고 한 앞 인사: 그 실행 ID만 막는다(state, holds_slot 0), 작업자 슬롯은 빈다", async () => {
  const path = tempPath();
  const setup = ready(open(path));
  const queued = must(setup.admitRun(worker())).run;
  setup.close();
  const { ledger, s2, s5 } = await restore(path, [full([])], [seen([{ run_id: queued.runId, state: "finalized", run_generation: queued.runGeneration }])]);
  expect(s5).toMatchObject({ intakeMayOpen: true, closedBecause: [], queued: [], blockedQueued: [queued.runId] });
  // 시작 직전의 판정도 같은 줄을 본다.
  expect(ledger.startRun({ runId: queued.runId, requestId: id(), stopGeneration: 0, now: NOW })).toMatchObject({ ok: false, reason: "run_blocked" });
  expect(ledger.slotFree("worker")).toEqual({ known: true, value: true });
  // 양성 관측·상태 충돌·종료 대상에는 넣지 않는다. 답 줄이 그 인사의 양성 관측을 적기 전에도 이 줄이 시작 후보를 거른다.
  expect(ledger.hasRunSighting(queued.runId)).toEqual({ known: true, value: false });
  expect([s2.occupancyMismatches, s2.terminate, s2.recheck]).toEqual([[], [], []]);
  expect(rows(ledger, path)).toEqual([{ executor_id: WORKER_EXECUTOR, run_id: queued.runId, run_generation: queued.runGeneration, holds_slot: 0, why: "state" }]);
});

test("(6) 앞 인사가 그 대기 실행을 활동 상태로 답했어도 작업자 슬롯은 막지 않는다(그 실행 ID만 막는다)", async () => {
  const path = tempPath();
  const setup = ready(open(path));
  const queued = must(setup.admitRun(worker())).run;
  setup.close();
  const { ledger, s5 } = await restore(path, [full([])], [seen([{ run_id: queued.runId, state: "running", run_generation: queued.runGeneration }])]);
  expect(s5).toMatchObject({ intakeMayOpen: true, queued: [], blockedQueued: [queued.runId] });
  expect(ledger.slotFree("worker")).toEqual({ known: true, value: true });
  expect(rows(ledger, path)).toEqual([{ executor_id: WORKER_EXECUTOR, run_id: queued.runId, run_generation: queued.runGeneration, holds_slot: 0, why: "state" }]);
});

test("(7) 인사 뒤 같은 연결에서 장부가 처음 받은 종료 영수증이 그 줄의 증거면 인사의 running으로 충돌을 적지 않는다: 차단 0, 다시 묻기 0", async () => {
  const path = tempPath();
  const { runId, generation, stopId } = stoppedRun(path, false);
  const hello: RunStatus = { run_id: runId, state: "running", run_generation: generation, last_receipt_id: null };
  const { ledger, s2, s3, s5 } = await restore(path, [full([hello], CONNECTION)], [], receivedOn(CONNECTION, runId, generation, [stopId]));
  expect(s5).toMatchObject({ intakeMayOpen: true, closedBecause: [] });
  expect([s2.occupancyMismatches, s2.recheck, s2.terminate, s2.holds]).toEqual([[], [], [], []]);
  expect(s3.statusQueries).toEqual([]);
  // 양성 관측에는 그대로 든다: 인사가 낡았어도 그 실행을 안다는 사실은 그대로다.
  expect(ledger.hasRunSighting(runId)).toEqual({ known: true, value: true });
  expect(rows(ledger, path)).toEqual([]);
});

test("(7) 인사 뒤 같은 연결에서 장부가 처음 받은 정리 영수증이면 finalized 실행을 다시 막지 않는다: 종료 대상 0, 차단 0", async () => {
  const path = tempPath();
  const { runId, generation, stopId, cleanId } = stoppedRun(path, true);
  const hello: RunStatus = { run_id: runId, state: "cleanup_pending", run_generation: generation, last_receipt_id: stopId };
  const { ledger, s2, s5 } = await restore(path, [full([hello], CONNECTION)], [], receivedOn(CONNECTION, runId, generation, [cleanId]));
  expect(s5).toMatchObject({ intakeMayOpen: true, closedBecause: [] });
  expect([s2.occupancyMismatches, s2.terminate, s2.holds]).toEqual([[], [], []]);
  expect(ledger.slotFree("worker")).toEqual({ known: true, value: true });
  expect(rows(ledger, path)).toEqual([]);
});

test("(7) 대조: 영수증이 붙지 않은 답(영수증 뒤에 인사한 연결)과 장부 줄의 증거가 아닌 영수증은 인사를 낡았다고 보지 않는다", async () => {
  for (const after of [undefined, [id()]]) {
    const path = tempPath();
    const { runId, generation } = stoppedRun(path, false);
    const hello: RunStatus = { run_id: runId, state: "running", run_generation: generation, last_receipt_id: null };
    const { ledger, s2 } = await restore(path, [full([hello], after === undefined ? undefined : CONNECTION)], [], after === undefined ? undefined : receivedOn(CONNECTION, runId, generation, after));
    expect(s2.recheck).toEqual([runId]);
    expect(ledger.slotFree("worker")).toEqual({ known: true, value: false });
    expect(rows(ledger, path)).toEqual([{ executor_id: WORKER_EXECUTOR, run_id: runId, run_generation: generation, holds_slot: 1, why: "state" }]);
  }
  const path = tempPath();
  const { runId, generation, stopId } = stoppedRun(path, true);
  const hello: RunStatus = { run_id: runId, state: "cleanup_pending", run_generation: generation, last_receipt_id: stopId };
  const { ledger, s2 } = await restore(path, [full([hello])], []);
  expect(s2.terminate).toEqual([{ executorId: WORKER_EXECUTOR, runId, runGeneration: generation, why: "ended_in_ledger" }]);
  expect(rows(ledger, path)).toEqual([{ executor_id: WORKER_EXECUTOR, run_id: runId, run_generation: generation, holds_slot: 1, why: "ended_in_ledger" }]);
});

// 2단계가 읽은 뒤 바뀌는 메모리 포트. step2 다음에 late를 바꾸면 2단계를 받아들이기 전에 받은 인사와 같다.
async function restoreWithLate(path: string, late: EarlierHello[]) {
  let now: EarlierHello[] = [];
  const ledger = open(path);
  const restorer = new Restorer(ledger, ports([full([])], () => now), clock, OPTS);
  await restorer.step1();
  const s2 = await restorer.step2();
  now = late;
  await restorer.step3();
  await restorer.step4();
  return { ledger, restorer, s2 };
}

test("(8) 2단계가 읽은 뒤 받은 장부 밖 실행은 5단계가 적는다: 접수 열림, outside_ledger 한 줄", async () => {
  const path = tempPath();
  const ghost = id();
  const { ledger, restorer, s2 } = await restoreWithLate(path, [seen([{ run_id: ghost, state: "finalized", run_generation: 2 }])]);
  expect(s2.holds).toEqual([]);
  expect(await restorer.step5()).toMatchObject({ intakeMayOpen: true, closedBecause: [] });
  expect(rows(ledger, path)).toEqual([{ executor_id: WORKER_EXECUTOR, run_id: ghost, run_generation: 2, holds_slot: 0, why: "outside_ledger" }]);
});

test("(8) 2단계가 읽은 뒤 넘침이 표시되면 5단계가 occupancy_unresolved로 닫는다", async () => {
  const path = tempPath();
  const { ledger, restorer, s2 } = await restoreWithLate(path, [seen([], true)]);
  expect(s2.unresolvedExecutors).toEqual([]);
  expect(await restorer.step5()).toMatchObject({ intakeMayOpen: false, closedBecause: ["occupancy_unresolved"] });
  expect(rows(ledger, path)).toEqual([]);
});

test("(8) 2단계가 읽은 뒤 받은 인사가 장부의 대기 실행을 안다고 하면 5단계가 시작 후보에서 뺀다", async () => {
  const path = tempPath();
  const setup = ready(open(path));
  const queued = must(setup.admitRun(worker())).run;
  setup.close();
  const { ledger, restorer } = await restoreWithLate(path, [seen([{ run_id: queued.runId, state: "not_started", run_generation: queued.runGeneration }])]);
  expect(await restorer.step5()).toMatchObject({ intakeMayOpen: true, queued: [], blockedQueued: [queued.runId] });
  expect(rows(ledger, path)).toEqual([{ executor_id: WORKER_EXECUTOR, run_id: queued.runId, run_generation: queued.runGeneration, holds_slot: 0, why: "state" }]);
});

test("(8) 2단계가 같은 이상으로 적은 관측은 5단계가 다시 적지 않는다(관측 번호 그대로), 더 활동적이면 슬롯을 막게 고친다", async () => {
  const path = tempPath();
  const ghost = id();
  const first = seen([{ run_id: ghost, state: "running", run_generation: 1 }]);
  let now: EarlierHello[] = [first];
  const ledger = open(path);
  const restorer = new Restorer(ledger, ports([full([])], () => now), clock, OPTS);
  await restorer.step1();
  const s2 = await restorer.step2();
  await restorer.step3();
  await restorer.step4();
  await restorer.step5();
  expect(ledger.slotHolds()).toEqual({ known: true, value: [s2.holds[0]] });
  const other = id();
  const path2 = tempPath();
  now = [seen([{ run_id: other, state: "finalized", run_generation: 1 }])];
  const ledger2 = open(path2);
  const restorer2 = new Restorer(ledger2, ports([full([])], () => now), clock, OPTS);
  await restorer2.step1();
  await restorer2.step2();
  now = [seen([{ run_id: other, state: "finalized", run_generation: 1 }, { run_id: other, state: "cleanup_pending", run_generation: 1 }])];
  await restorer2.step3();
  await restorer2.step4();
  await restorer2.step5();
  expect(ledger2.slotFree("worker")).toEqual({ known: true, value: false });
  expect(rows(ledger2, path2)).toEqual([{ executor_id: WORKER_EXECUTOR, run_id: other, run_generation: 1, holds_slot: 1, why: "outside_ledger" }]);
  ledger.close();
});

test("(8) 5단계가 모은 인사를 읽다 던지면 모름으로 실패하고 같은 복원기로 다시 부를 수 있다", async () => {
  const path = tempPath();
  const ghost = id();
  let calls = 0;
  const ledger = open(path);
  const restorer = new Restorer(
    ledger,
    ports([full([])], () => {
      calls += 1;
      if (calls === 2) throw new Error("시험: 메모리 포트 고장");
      return [seen([{ run_id: ghost, state: "running", run_generation: 1 }])];
    }),
    clock,
    OPTS,
  );
  await restorer.step1();
  await restorer.step2();
  await restorer.step3();
  await restorer.step4();
  await expect(restorer.step5()).rejects.toBeInstanceOf(RestoreStepError);
  expect(restorer.intakeOpen()).toBe(false);
  expect(await restorer.step5()).toMatchObject({ intakeMayOpen: true, closedBecause: [] });
  expect(rows(ledger, path)).toEqual([{ executor_id: WORKER_EXECUTOR, run_id: ghost, run_generation: 1, holds_slot: 1, why: "outside_ledger" }]);
});

test("(9) 다른 실행기나 다른 세대로 장부의 대기 실행을 안다고 한 앞 인사도 그 실행 ID만 막는다(D-180): state, holds_slot 0, 작업자 슬롯 빔", async () => {
  const OTHER = "executor/diagnosis/1/store-a";
  for (const c of [
    { name: "다른 실행기", executorId: OTHER, generation: (g: number) => g },
    { name: "다른 세대", executorId: WORKER_EXECUTOR, generation: (g: number) => g + 1 },
  ]) {
    const path = tempPath();
    const setup = ready(open(path));
    const queued = must(setup.admitRun(worker())).run;
    setup.close();
    const hello: EarlierHello = { executorId: c.executorId, runs: [{ run_id: queued.runId, state: "finalized", run_generation: c.generation(queued.runGeneration) }], overflowed: false };
    const { ledger, s2, s5 } = await restore(path, [full([])], [hello]);
    expect(s5).toMatchObject({ intakeMayOpen: true, closedBecause: [], queued: [], blockedQueued: [queued.runId] });
    expect(ledger.startRun({ runId: queued.runId, requestId: id(), stopGeneration: 0, now: NOW })).toMatchObject({ ok: false, reason: "run_blocked" });
    expect(ledger.slotFree("worker")).toEqual({ known: true, value: true });
    expect(ledger.hasRunSighting(queued.runId)).toEqual({ known: true, value: false });
    expect([s2.occupancyMismatches, s2.terminate, s2.recheck]).toEqual([[], [], []]);
    expect(rows(ledger, path)).toEqual([{ executor_id: c.executorId, run_id: queued.runId, run_generation: c.generation(queued.runGeneration), holds_slot: 0, why: "state" }]);
  }
});

// 줄의 종류까지 읽는다(rows는 종류를 싣지 않는다).
function kindRows(ledger: Ledger, path: string): unknown[] {
  ledger.close();
  const db = new Database(path, { readonly: true });
  try {
    return db.query("SELECT executor_id, run_id, kind, holds_slot, why FROM slot_holds ORDER BY observation").all();
  } finally {
    db.close();
  }
}

test("(10) 작업자 실행기의 앞 인사가 장부의 대기 세션 실행을 안다고 하면 새 줄의 종류는 보고한 실행기의 슬롯(worker)이다(D-181): 두 슬롯 모두 빈다", async () => {
  const path = tempPath();
  const setup = ready(open(path));
  const queued = must(setup.admitRun(session())).run;
  setup.close();
  const { ledger, s5 } = await restore(path, [full([])], [seen([{ run_id: queued.runId, state: "finalized", run_generation: queued.runGeneration }])]);
  expect(s5).toMatchObject({ intakeMayOpen: true, closedBecause: [], blockedQueued: [queued.runId] });
  expect([ledger.slotFree("worker"), ledger.slotFree("session")]).toEqual([{ known: true, value: true }, { known: true, value: true }]);
  expect(kindRows(ledger, path)).toEqual([{ executor_id: WORKER_EXECUTOR, run_id: queued.runId, kind: "worker", holds_slot: 0, why: "state" }]);
});

test("(10) 앞 기동이 작업자 슬롯을 막은 대기 세션 실행의 ID 막기를 더해도 그 차단은 작업자 슬롯 그대로다(D-181): 다른 작업자의 startRun은 slot_busy", async () => {
  const path = tempPath();
  const setup = ready(open(path));
  const queued = must(setup.admitRun(session())).run;
  setup.close();
  // 앞 기동: 작업자 실행기가 지금 연결의 답으로 그 세션 실행을 running이라 한다(지정 실행기가 아니다).
  const running: RunStatus = { run_id: queued.runId, state: "running", run_generation: queued.runGeneration, last_receipt_id: null };
  const first = await restore(path, [full([running])], []);
  expect(first.ledger.slotFree("worker")).toEqual({ known: true, value: false });
  expect(kindRows(first.ledger, path)).toEqual([{ executor_id: WORKER_EXECUTOR, run_id: queued.runId, kind: "worker", holds_slot: 1, why: "executor" }]);
  // 다음 기동: 같은 실행기가 같은 ID·세대를 finalized로 인사한 뒤 빈 full로 다시 붙었다.
  const { ledger, s5 } = await restore(path, [full([])], [seen([{ run_id: queued.runId, state: "finalized", run_generation: queued.runGeneration }])]);
  expect(s5).toMatchObject({ intakeMayOpen: true, closedBecause: [], blockedQueued: [queued.runId] });
  expect([ledger.slotFree("worker"), ledger.slotFree("session")]).toEqual([{ known: true, value: false }, { known: true, value: true }]);
  const job = must(ledger.admitRun(worker())).run;
  expect(ledger.startRun({ runId: job.runId, requestId: id(), stopGeneration: 0, now: NOW })).toMatchObject({ ok: false, reason: "slot_busy" });
  expect(ledger.startRun({ runId: queued.runId, requestId: id(), stopGeneration: 0, now: NOW })).toMatchObject({ ok: false });
  expect(kindRows(ledger, path)).toEqual([{ executor_id: WORKER_EXECUTOR, run_id: queued.runId, kind: "worker", holds_slot: 1, why: "state" }]);
});

test("(10) 슬롯을 막지 않는 관측은 같은 열쇠의 활성 줄의 종류를 바꾸지 않는다(D-181): 활성 줄이 다른 종류여도 그 슬롯을 계속 막는다", async () => {
  const path = tempPath();
  const setup = ready(open(path));
  const queued = must(setup.admitRun(session())).run;
  // 보고한 실행기의 슬롯과 다른 종류로 슬롯을 막는 활성 줄(장부가 이미 가진 줄은 무엇이든 그대로 둔다는 성질만 본다).
  must(setup.holdSlots(RESTORE_KEY, [{ executorId: WORKER_EXECUTOR, runId: queued.runId, kind: "session", runGeneration: queued.runGeneration, holdsSlot: true, why: "executor" }], NOW));
  setup.close();
  const { ledger, s5 } = await restore(path, [full([])], [seen([{ run_id: queued.runId, state: "finalized", run_generation: queued.runGeneration }])]);
  expect(s5).toMatchObject({ intakeMayOpen: true, closedBecause: [] });
  expect([ledger.slotFree("worker"), ledger.slotFree("session")]).toEqual([{ known: true, value: true }, { known: true, value: false }]);
  expect(kindRows(ledger, path)).toEqual([{ executor_id: WORKER_EXECUTOR, run_id: queued.runId, kind: "session", holds_slot: 1, why: "state" }]);
});

test("(11) 점유를 읽은 뒤 장부를 읽기 전에 같은 연결의 정리 영수증이 장부를 옮겨도, 장부 줄과 같은 동기 구간에서 그 영수증을 읽어 낡은 인사로 본다(D-181)", async () => {
  const path = tempPath();
  const setup = open(path);
  const { runId, requestId, from } = startedWorker(setup);
  must(setup.applyReceipt({ action: "receipt_started", receiptId: id(), runId, instructionRequestId: requestId, bodyDigest: digest("st"), now: NOW }, from));
  const generation = setup.runGeneration(runId) as number;
  const stopId = id();
  must(setup.applyReceipt({ action: "receipt_stopped", receiptId: stopId, runId, exit: "failed", bodyDigest: digest("stop"), now: NOW }, from));
  const finalize = id();
  must(setup.recordFinalizeInstruction({ runId, requestId: finalize, stopGeneration: 0, now: NOW }));
  setup.close();
  const ledger = open(path);
  const cleanId = id();
  const evidence: string[] = [];
  const hello: RunStatus = { run_id: runId, state: "cleanup_pending", run_generation: generation, last_receipt_id: stopId };
  const port = ports([], [], receivedOn(CONNECTION, runId, generation, evidence));
  // 점유 포트가 답을 낸 뒤, 복원기가 그 답을 받기 전의 약속 차례에 영수증이 장부를 옮긴다.
  port.occupancy = {
    occupancy: async () => {
      queueMicrotask(() => {
        must(ledger.applyReceipt({ action: "receipt_cleaned", receiptId: cleanId, runId, instructionRequestId: finalize, bodyDigest: digest("clean"), now: NOW }, from));
        evidence.push(cleanId);
      });
      return [full([hello], CONNECTION)];
    },
  };
  const restorer = new Restorer(ledger, port, clock, OPTS);
  await restorer.step1();
  const s2 = await restorer.step2();
  expect(ledger.getRun(runId)).toMatchObject({ known: true, value: { state: "finalized", cleanedReceiptId: cleanId } });
  expect([s2.occupancyMismatches, s2.terminate, s2.holds]).toEqual([[], [], []]);
  expect(ledger.slotFree("worker")).toEqual({ known: true, value: true });
  expect(rows(ledger, path)).toEqual([]);
});

test("(12) 2단계를 받아들일 때(settleStep2) 2단계가 읽은 뒤 받은 몫을 3단계 전에 적는다(D-181): 장부 밖 실행·대기 실행 ID", async () => {
  const path = tempPath();
  const setup = ready(open(path));
  const queued = must(setup.admitRun(worker())).run;
  setup.close();
  const ghost = id();
  let now: EarlierHello[] = [];
  const ledger = open(path);
  const restorer = new Restorer(ledger, ports([full([])], () => now), clock, OPTS);
  await restorer.step1();
  expect((await restorer.step2()).holds).toEqual([]);
  now = [seen([{ run_id: ghost, state: "running", run_generation: 1 }, { run_id: queued.runId, state: "finalized", run_generation: queued.runGeneration }])];
  expect(restorer.settleStep2()).toBe(true);
  expect(ledger.slotFree("worker")).toEqual({ known: true, value: false });
  const view = ledger.queueView();
  if (!view.known) throw new Error("대기열을 읽지 못했다");
  expect(view.value.runs.find((run) => run.runId === queued.runId)).toMatchObject({ startBar: "run_blocked" });
  // 5단계는 새 항목이 없어 장부를 다시 읽지 않고 같은 줄을 다시 적지 않는다.
  await restorer.step3();
  await restorer.step4();
  let listed = 0;
  const list = ledger.listRuns.bind(ledger);
  ledger.listRuns = () => {
    listed += 1;
    return list();
  };
  expect(await restorer.step5()).toMatchObject({ intakeMayOpen: true, closedBecause: [], queued: [], blockedQueued: [queued.runId] });
  expect(listed).toBe(0);
  expect(rows(ledger, path)).toEqual([
    { executor_id: WORKER_EXECUTOR, run_id: ghost, run_generation: 1, holds_slot: 1, why: "outside_ledger" },
    { executor_id: WORKER_EXECUTOR, run_id: queued.runId, run_generation: queued.runGeneration, holds_slot: 0, why: "state" },
  ]);
});

test("(12) settleStep2가 적지 못하면 false이고 2단계를 끝나지 않은 것으로 되돌린다: 3단계는 순서 오류, 2단계를 처음부터 다시 부를 수 있다", async () => {
  const path = tempPath();
  const ghost = id();
  let calls = 0;
  const ledger = open(path);
  const restorer = new Restorer(
    ledger,
    ports([full([])], () => {
      calls += 1;
      if (calls === 2) throw new Error("시험: 메모리 포트 고장");
      return calls === 1 ? [] : [seen([{ run_id: ghost, state: "running", run_generation: 1 }])];
    }),
    clock,
    OPTS,
  );
  await restorer.step1();
  await restorer.step2();
  expect(restorer.settleStep2()).toBe(false);
  await expect(restorer.step3()).rejects.toBeInstanceOf(RestoreOrderError);
  expect(() => restorer.settleStep2()).toThrow(RestoreOrderError);
  expect(ledger.slotHolds()).toEqual({ known: true, value: [] });
  const s2 = await restorer.step2();
  expect(s2.holds).toMatchObject([{ runId: ghost, holdsSlot: true, why: "outside_ledger" }]);
  expect(restorer.settleStep2()).toBe(true);
  expect(rows(ledger, path)).toEqual([{ executor_id: WORKER_EXECUTOR, run_id: ghost, run_generation: 1, holds_slot: 1, why: "outside_ledger" }]);
});
