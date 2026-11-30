// D-186: 첫 관리자 닫기가 reported_after_pod로 거절된 뒤 감독이 다시 떠 지정 실행기가 같은 실행을 다시 알린 순서(리뷰 F1의 재현).
// main(판 9)은 첫 닫기를 받아 먼저 닫은 실행에 재기동 인사로 ended_in_ledger 점유 관측을 남기고 자리를 막는다(풀려면 release-hold가 한 번 더 든다).
// 판 10은 첫 닫기를 거절해 실행이 열린 채라 그 관측이 생기지 않고, 마지막 보고 뒤에 뜬 파드의 둘째 닫기가 자리를 연다. 그 전에는
// 자리가 막혀 있고, 마지막 보고 이하의 파드로는 둘째 닫기도 거절된다. 실제 조립(boot.ts)을 두 번 띄운다. 시각·ID는 이 시험이 지어낸 값이다.
import { expect, test } from "bun:test";
import { releaseHandler } from "../../../src/supervisor/admin/release.ts";
import { digest, id, must, NOW, open, startedWorker, worker } from "../../ledger/helpers.ts";
import { arrange, type Race } from "./restart-race.ts";

const timing = { beatEveryMs: 1000, beatWaitMs: 5000, restoreStepWaitMs: 30000, startupWaitMs: 10000, stopWaitMs: 10000 };

async function boot(t: Race, wall: number, fact: object) {
  t.w.wall = wall;
  const made = await t.w.boot();
  if (!made.ok) throw new Error("기동 실패");
  await t.w.time.flush();
  await t.greet(0, [fact as never]);
  await t.greet(1, []);
  t.open();
  await t.w.time.advance(7000);
  expect(t.judged(5)).toMatchObject({ intakeMayOpen: true });
  return made.running;
}

test("재기동 사이의 두 관리자 닫기: 첫 닫기(파드 +45,000)는 거절, 둘째 닫기 전에는 자리가 막히고, 마지막 보고(+65,000) 이하의 파드는 거절, 그 뒤의 파드로 닫으면 다음 작업이 시작한다", async () => {
  const a = arrange(2, timing);
  const b = arrange(2, timing);
  b.w.settings = { ...b.w.settings, ledgerPath: a.w.ledgerPath };
  const seed = open(a.w.ledgerPath);
  const job = startedWorker(seed);
  must(seed.applyReceipt({ action: "receipt_accepted", runId: job.runId, instructionRequestId: job.requestId, instruction: "task_start", receiptId: id(), bodyDigest: digest("accepted"), now: NOW + 1 }, job.from));
  seed.close();
  const fact = { run_id: job.runId, run_generation: job.from.runGeneration, state: "running", last_receipt_id: null };
  const close = (t: Race, running: Awaited<ReturnType<typeof boot>>, wall: number, pod: number) => {
    t.w.wall = wall;
    const answer = releaseHandler("close-unconfirmed", running.admin, running.release)({ runId: job.runId, fromState: "unknown_running", podName: "worker-replacement", podStartedAt: String(pod) }, t.w.time.monoNow() + 1000);
    return answer.kind === "release" ? answer.release.outcome : answer.kind === "refused" ? (answer.refusal ?? answer.reason) : answer.kind;
  };

  const one = await boot(a, NOW + 50_000, fact);
  const first = close(a, one, NOW + 60_000, NOW + 45_000);
  expect(await one.stop()).toBe(0);

  const two = await boot(b, NOW + 65_000, fact);
  const ledger = b.w.opened!;
  const holds = ledger.peekHolds(10);
  if (!holds.known) throw new Error("holds를 읽지 못함");
  const before = { runs: holds.value.runs.map((run) => [run.state, run.lastReportedAt]), slotHolds: holds.value.slotHolds.length, free: ledger.slotFree("worker") };
  const next = must(ledger.admitRun(worker({ now: NOW + 75_000 }))).run;
  const start = () => {
    const begun = ledger.startRun({ runId: next.runId, requestId: id(), stopGeneration: 0, now: NOW + 75_000 });
    return begun.ok ? "started" : begun.reason;
  };
  const busy = start();
  const atReport = close(b, two, NOW + 75_000, NOW + 65_000);
  const afterAtReport = ledger.slotFree("worker");
  const second = close(b, two, NOW + 75_000, NOW + 70_000);
  const after = { free: ledger.slotFree("worker"), start: start() };
  expect(await two.stop()).toBe(0);
  console.log("관측값", JSON.stringify({ first, before, busy, atReport, afterAtReport, second, after }));
  expect(first).toBe("reported_after_pod");
  expect(before).toEqual({ runs: [["unknown_running", NOW + 65_000]], slotHolds: 0, free: { known: true, value: false } });
  expect(busy).toBe("slot_busy");
  expect(atReport).toBe("reported_after_pod");
  expect(afterAtReport).toEqual({ known: true, value: false });
  expect(second).toBe("closed");
  expect(after).toEqual({ free: { known: true, value: true }, start: "started" });
});
