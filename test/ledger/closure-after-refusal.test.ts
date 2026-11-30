// D-186: 첫 관리자 닫기가 reported_after_pod로 거절된 뒤 같은 실행의 늦은 시작 영수증이 온 순서(리뷰 F1의 재현, 장부만).
// main(판 9)은 첫 닫기를 받아 그 영수증에 closed_run_started 경보와 ended_in_ledger 점유 관측을 남기고, 둘째 닫기(run_ended)나 정상
// 정리 뒤에도 자리를 막는다(release-hold가 한 번 더 든다). 판 10은 실행이 열린 채라 그 영수증이 활동이 되고, 자리는 (a) 그 보고 뒤에 뜬
// 파드의 둘째 닫기나 (b) 지정 실행기의 종료·정리 영수증으로 정상 정리된 뒤에만 열린다. 그 전에는 막혀 있다. 시각·ID는 이 시험이 지어낸 값이다.
import { expect, test } from "bun:test";
import type { Ledger } from "../../src/ledger/index.ts";
import { digest, id, must, NOW, open, ready, tempPath, WORKER_EXECUTOR, worker } from "./helpers.ts";

const POD = "worker-refusal-8c2e-m4tw";

function snapshot(ledger: Ledger, runId: string) {
  const run = ledger.getRun(runId);
  const holds = ledger.peekHolds(8);
  const free = ledger.slotFree("worker");
  if (!run.known || run.value === null || !holds.known || !free.known) throw new Error("읽지 못함");
  return { state: run.value.state, free: free.value, slotHolds: holds.value.slotHolds.length };
}

for (const finish of ["second_close", "cleanup"] as const) {
  test(`닫기 거절 뒤 늦은 시작 영수증(+65,000): ${finish === "second_close" ? "보고 이하의 파드는 거절, 보고 뒤의 파드로 닫은 뒤" : "실패 종료·확정·정리 영수증으로 정리된 뒤"}에만 다음 작업이 시작한다`, () => {
    let t = NOW;
    const ledger = ready(open(tempPath(), { clock: () => t }));
    const runId = must(ledger.admitRun(worker())).run.runId;
    const requestId = id();
    must(ledger.startRun({ runId, requestId, stopGeneration: 0, now: t }));
    const from = { sender: WORKER_EXECUTOR, runGeneration: 1 };
    must(ledger.applyReceipt({ action: "receipt_accepted", instruction: "task_start", instructionRequestId: requestId, runId, receiptId: id(), bodyDigest: digest("accepted"), now: NOW + 1 }, from));
    must(ledger.markLostFor({ executorId: WORKER_EXECUTOR, now: NOW + 2 }));
    t = NOW + 50_000;
    must(ledger.applyExecutorAnswer({ coverage: "partial", runs: [{ run_id: runId, run_generation: 1, state: "unknown_running", last_receipt_id: null }], answeredAt: t - 1, now: t }, { sender: WORKER_EXECUTOR }));
    const close = (pod: number) => {
      const closed = ledger.closeRunByOperator({ runId, checkedBy: "pod_replaced", podName: POD, podStartedAt: pod, now: t });
      return closed.ok ? "closed" : closed.reason;
    };
    const next = must(ledger.admitRun(worker({ now: t }))).run;
    const start = () => {
      const begun = ledger.startRun({ runId: next.runId, requestId: id(), stopGeneration: 0, now: t });
      return begun.ok ? "started" : begun.reason;
    };
    t = NOW + 60_000;
    expect(close(NOW + 45_000)).toBe("reported_after_pod");
    expect(snapshot(ledger, runId)).toEqual({ state: "unknown_running", free: false, slotHolds: 0 });
    t = NOW + 65_000;
    // 닫히지 않은 실행의 시작 영수증이라 경보가 없고, 활동 시각(+65,000)이 된다.
    const late = must(ledger.applyReceipt({ action: "receipt_started", instructionRequestId: requestId, runId, receiptId: id(), bodyDigest: digest("started"), now: t }, from));
    expect(late.alarm).toBeUndefined();
    expect(snapshot(ledger, runId)).toEqual({ state: "unknown_running", free: false, slotHolds: 0 });
    expect(start()).toBe("slot_busy");
    if (finish === "second_close") {
      t = NOW + 75_000;
      expect(close(NOW + 65_000)).toBe("reported_after_pod");
      expect(snapshot(ledger, runId)).toEqual({ state: "unknown_running", free: false, slotHolds: 0 });
      expect(start()).toBe("slot_busy");
      expect(close(NOW + 70_000)).toBe("closed");
      expect(snapshot(ledger, runId)).toEqual({ state: "not_started", free: true, slotHolds: 0 });
    } else {
      t = NOW + 70_000;
      must(ledger.applyReceipt({ action: "receipt_stopped", runId, receiptId: id(), exit: "failed", bodyDigest: digest("stopped"), now: t }, from));
      expect(snapshot(ledger, runId)).toEqual({ state: "failed_stopped", free: false, slotHolds: 0 });
      expect(start()).toBe("slot_busy");
      const finalize = id();
      must(ledger.recordFinalizeInstruction({ runId, requestId: finalize, stopGeneration: 0, outcome: "failed", resultDigest: null, storedAt: t, now: ++t }));
      expect(start()).toBe("slot_busy");
      must(ledger.applyReceipt({ action: "receipt_cleaned", runId, receiptId: id(), instructionRequestId: finalize, bodyDigest: digest("cleaned"), now: ++t }, from));
      expect(snapshot(ledger, runId)).toEqual({ state: "finalized", free: true, slotHolds: 0 });
    }
    expect(start()).toBe("started");
  });
}
