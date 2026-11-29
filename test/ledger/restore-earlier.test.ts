// 복원 2단계가 앞서 모은 인사(EarlierHellosPort, D-178)를 어떻게 쓰는가. 장부 밖 실행의 점유 관측(outside_ledger)으로만 더하고,
// 이웃 확인·전체 점유 개수·종료 대상·양성 관측·다시 묻기에는 넣지 않는다. 실제 임시 장부에 적고 slot_holds를 직접 읽는다.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type { RunStatus } from "../../src/contract/v1/index.ts";
import { type EarlierHello, type Ledger, type OccupancyAnswer, type RestorePorts, Restorer, RestoreStepError } from "../../src/ledger/index.ts";
import { clock, digest, id, must, NOW, open, startedWorker, tempPath, WORKER_EXECUTOR } from "./helpers.ts";

// 필수 이웃: 현관과 작업자 실행기 하나. 실행기는 전체 점유 응답이 정확히 하나 있어야 확인된다.
const OPTS = { requiredPeers: ["front-door", WORKER_EXECUTOR] };
const CONTRACTS = [
  { peer: "front-door", contract: "olive-control/v2", policy: "match" as const },
  { peer: WORKER_EXECUTOR, contract: "olive-control/v1" },
];

function ports(occupancy: OccupancyAnswer[], earlier: EarlierHello[] | (() => EarlierHello[])): RestorePorts {
  return {
    stopAuthority: { latestStop: async () => null },
    peers: { contracts: async () => CONTRACTS },
    occupancy: { occupancy: async () => occupancy },
    publications: { lookup: async () => ({ kind: "pending" as const }) },
    earlier: { hellos: typeof earlier === "function" ? earlier : () => earlier },
  };
}

const full = (runs: RunStatus[]): OccupancyAnswer => ({ executorId: WORKER_EXECUTOR, coverage: "full", runs });
const seen = (runs: EarlierHello["runs"], overflowed = false): EarlierHello => ({ executorId: WORKER_EXECUTOR, runs, overflowed });

async function restore(path: string, occupancy: OccupancyAnswer[], earlier: EarlierHello[] | (() => EarlierHello[])) {
  const ledger = open(path);
  const restorer = new Restorer(ledger, ports(occupancy, earlier), clock, OPTS);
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

test("(4) 장부 안 실행의 옛 running은 쓰지 않는다: 종료 영수증 뒤 차단 0, 다시 묻기 0(리뷰 2 F1)", async () => {
  const path = tempPath();
  const setup = open(path);
  const { runId, requestId, from } = startedWorker(setup);
  must(setup.applyReceipt({ action: "receipt_started", receiptId: id(), runId, instructionRequestId: requestId, bodyDigest: digest("st"), now: NOW }, from));
  const generation = setup.runGeneration(runId) as number;
  must(setup.applyReceipt({ action: "receipt_stopped", receiptId: id(), runId, exit: "failed", bodyDigest: digest("stop"), now: NOW }, from));
  setup.close();
  const { ledger, s2, s3 } = await restore(path, [full([])], [seen([{ run_id: runId, state: "running", run_generation: generation }])]);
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
