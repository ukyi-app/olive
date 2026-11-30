// 판 10(D-185) 활동 시각의 범위: 복원 2단계가 같은 실행의 두 답을 한 묶음으로 받을 때(차례와 무관)와, 장부에서 진행 중이 아닌
// 실행(관리자·D-90으로 닫힌 실행, 대기 실행, 정상 정리·종료 확인 뒤)의 답·영수증. 실제 임시 장부 파일에 공개 연산으로 적고, 닫은 뒤 원 SQL로
// 본다. ID·digest·시각·파드 이름은 이 시험이 지어낸 값이다. 운영값이 아니다.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type { RunStatus } from "../../src/contract/v1/index.ts";
import { type Ledger, Restorer } from "../../src/ledger/index.ts";
import { digest, id, must, NOW, open, ready, startedWorker, tempPath, WORKER_EXECUTOR, worker } from "./helpers.ts";

type Started = ReturnType<typeof startedWorker>;
const POD = "worker-scope-3a7d-p9qz";

function rows(path: string, sql: string, ...params: string[]): unknown[] {
  const raw = new Database(path, { readonly: true });
  try {
    return raw.query(sql).all(...params);
  } finally {
    raw.close();
  }
}
const activity = (path: string, runId: string) => rows(path, "SELECT last_reported_at AS at FROM run_activity WHERE run_id = ?", runId);
const sightings = (path: string, runId: string) => rows(path, "SELECT reported_state AS state, coverage FROM run_sightings WHERE run_id = ?", runId);

const fact = (runId: string, state: RunStatus["state"], generation: number | null = 1): RunStatus => ({ run_id: runId, state, run_generation: generation, last_receipt_id: null });
const running = (ledger: Ledger, runId: string, now: number) =>
  must(ledger.applyExecutorAnswer({ coverage: "full", runs: [fact(runId, "running")], answeredAt: now - 1, now }, { sender: WORKER_EXECUTOR }));
const accepted = (s: Started, now: number, receiptId = id()) =>
  ({ action: "receipt_accepted", receiptId, runId: s.runId, instructionRequestId: s.requestId, instruction: "task_start", bodyDigest: digest(`accepted:${receiptId}`), now }) as const;

function nextStart(ledger: Ledger, now: number): string {
  const next = must(ledger.admitRun(worker({ now }))).run;
  const begun = ledger.startRun({ runId: next.runId, requestId: id(), stopGeneration: 0, now });
  return begun.ok ? "started" : begun.reason;
}

for (const activeFirst of [false, true]) {
  test(`복원 2단계: 같은 실행의 partial/finalized와 full/running을 한 묶음으로 받으면 차례와 무관하게 활동 시각이 남아 그 전에 뜬 파드로는 닫지 않는다(activeFirst=${activeFirst})`, async () => {
    let t = NOW;
    const path = tempPath();
    const ledger = open(path, { clock: () => t });
    const s = startedWorker(ledger);
    const active = { coverage: "full" as const, executorId: WORKER_EXECUTOR, runs: [fact(s.runId, "running")] };
    const inactive = { coverage: "partial" as const, executorId: WORKER_EXECUTOR, runs: [fact(s.runId, "finalized")] };
    const ports = {
      stopAuthority: { latestStop: async () => null },
      peers: { contracts: async () => [{ peer: WORKER_EXECUTOR, contract: "olive-control/v1", policy: "match" as const }] },
      occupancy: { occupancy: async () => (activeFirst ? [active, inactive] : [inactive, active]) },
      publications: { lookup: async () => ({ kind: "pending" as const }) },
    };
    t = NOW + 50_000;
    const restorer = new Restorer(ledger, ports, () => t, { requiredPeers: [WORKER_EXECUTOR] });
    await restorer.step1();
    await restorer.step2();
    await restorer.step3();
    await restorer.step4();
    expect((await restorer.step5()).intakeMayOpen).toBe(true);
    const holds = ledger.peekHolds(5);
    if (!holds.known) throw new Error("holds를 읽지 못함");
    expect(holds.value.runs.map((run) => [run.runId, run.lastReportedAt])).toEqual([[s.runId, NOW + 50_000]]);
    t = NOW + 60_000;
    const refused = ledger.closeRunByOperator({ runId: s.runId, checkedBy: "pod_replaced", podName: POD, podStartedAt: NOW + 45_000, now: t });
    expect(refused).toEqual({ ok: false, reason: "reported_after_pod" });
    expect(ledger.slotFree("worker")).toEqual({ known: true, value: false });
    expect(nextStart(ledger, t)).toBe("slot_busy");
    ledger.close();
    // 첫 양성 관측은 처음 받은 답 하나 그대로다(main과 같다).
    expect(sightings(path, s.runId)).toEqual([activeFirst ? { state: "running", coverage: "full" } : { state: "finalized", coverage: "partial" }]);
    expect(activity(path, s.runId)).toEqual([{ at: NOW + 50_000 }]);
  });
}

test("닫힌 실행(관리자·D-90)과 대기 실행의 running 답: 첫 양성 관측과 경보는 그대로이고 활동 시각은 올리지 않는다", () => {
  const path = tempPath();
  const ledger = ready(open(path));
  // 관리자 닫기: 접수 영수증(NOW, 진행 중)이 첫 활동이고, 닫은 뒤의 답은 시각을 바꾸지 않는다.
  const closed = startedWorker(ledger);
  must(ledger.applyReceipt(accepted(closed, NOW), closed.from));
  must(ledger.markLostFor({ executorId: WORKER_EXECUTOR, now: NOW + 1 }));
  must(ledger.closeRunByOperator({ runId: closed.runId, checkedBy: "pod_replaced", podName: POD, podStartedAt: NOW + 40_000, now: NOW + 45_000 }));
  expect(running(ledger, closed.runId, NOW + 50_000).alarms).toEqual([{ runId: closed.runId, runGeneration: 1, alarm: "closed_run_running" }]);
  // D-90 닫기: 받은 것이 없는 실행이라 활동 줄이 없고, 닫은 뒤의 답도 줄을 만들지 않는다.
  const unreceived = startedWorker(ledger);
  must(ledger.closeUnreceivedRun({ runId: unreceived.runId, runs: [], answeredAt: NOW + 30_000, receivedAt: NOW + 30_005, now: NOW + 30_010 }, { sender: WORKER_EXECUTOR }));
  expect(running(ledger, unreceived.runId, NOW + 51_000).alarms).toEqual([{ runId: unreceived.runId, runGeneration: 1, alarm: "closed_run_running" }]);
  // 대기 실행: 지시 전이라 돌 수 없다. 관측만 남고, 시작한 뒤의 holds에도 보고 시각이 없다.
  const queued = must(ledger.admitRun(worker())).run;
  expect(running(ledger, queued.runId, NOW + 52_000)).toEqual({ ok: true, moved: [], deferred: [], outsideLedger: [] });
  must(ledger.startRun({ runId: queued.runId, requestId: id(), stopGeneration: 0, now: NOW + 53_000 }));
  const holds = ledger.peekHolds(64);
  if (!holds.known) throw new Error("holds를 읽지 못함");
  expect(holds.value.runs.find((run) => run.runId === queued.runId)?.lastReportedAt).toBeNull();
  ledger.close();
  expect(activity(path, closed.runId)).toEqual([{ at: NOW }]);
  expect(activity(path, unreceived.runId)).toEqual([]);
  expect(activity(path, queued.runId)).toEqual([]);
  for (const runId of [closed.runId, unreceived.runId, queued.runId]) expect(sightings(path, runId)).toEqual([{ state: "running", coverage: "full" }]);
});

test("영수증 길: 정상 finalized 뒤와 종료 확인 뒤(checking)의 접수 영수증 재전송은 duplicate로 ack하고 활동 시각을 올리지 않는다", () => {
  const path = tempPath();
  const ledger = ready(open(path));
  const s = startedWorker(ledger);
  const first = accepted(s, NOW);
  must(ledger.applyReceipt(first, s.from));
  must(ledger.applyReceipt({ action: "receipt_stopped", runId: s.runId, receiptId: id(), exit: "failed", bodyDigest: digest("stop"), now: NOW + 1 }, s.from));
  expect(ledger.applyReceipt({ ...first, now: NOW + 2 }, s.from)).toEqual({ ok: true, delivery: "duplicate", ack: first.receiptId });
  const finalize = id();
  must(ledger.recordFinalizeInstruction({ runId: s.runId, requestId: finalize, stopGeneration: 0, outcome: "failed", storedAt: NOW + 3, resultDigest: null, now: NOW + 3 }));
  must(ledger.applyReceipt({ action: "receipt_cleaned", runId: s.runId, receiptId: id(), instructionRequestId: finalize, bodyDigest: digest("cleaned"), now: NOW + 4 }, s.from));
  expect(ledger.getRun(s.runId)).toMatchObject({ known: true, value: { state: "finalized" } });
  expect(ledger.applyReceipt({ ...first, now: NOW + 5 }, s.from)).toEqual({ ok: true, delivery: "duplicate", ack: first.receiptId });
  // 진행 중인 다른 실행의 재전송은 그대로 활동이다(같은 목록의 안쪽).
  const live = startedWorker(ledger);
  const liveFirst = accepted(live, NOW + 6);
  must(ledger.applyReceipt(liveFirst, live.from));
  must(ledger.applyReceipt({ ...liveFirst, now: NOW + 7 }, live.from));
  ledger.close();
  expect(activity(path, s.runId)).toEqual([{ at: NOW }]);
  expect(activity(path, live.runId)).toEqual([{ at: NOW + 7 }]);
});
