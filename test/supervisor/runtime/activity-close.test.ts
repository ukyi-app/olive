// 판 10(D-185) 재현: 관리자 닫기(close-unconfirmed)가 그 실행의 나중 활동 보고를 본다(켜기 전 (49)). 실제 조립(boot.ts)을 세 번 띄워
// 첫 기동이 2단계에서 양성 관측을 적고, 둘째 기동은 보고 없이 지나가며(D-90은 run_sighted로 거절), 셋째 기동(+50,000ms)에 지정 실행기가
// 그 실행을 preparing으로 다시 알린 뒤 조립의 자리 풀기 포트로 닫기를 부른다. main은 파드 시각과 무관하게 닫고 다른 작업을 시작했다.
// 판 10은 보고 전에 뜬 파드면 reported_after_pod로 거절해 자리를 막고, 보고 뒤의 파드로는 닫는다. 시각·ID는 이 시험이 지어낸 값이다.
import { expect, test } from "bun:test";
import { releaseHandler } from "../../../src/supervisor/admin/release.ts";
import { id, must, NOW, open, startedWorker, worker } from "../../ledger/helpers.ts";
import { arrange, type Race } from "./restart-race.ts";

const timing = { beatEveryMs: 1000, beatWaitMs: 5000, restoreStepWaitMs: 30000, startupWaitMs: 10000, stopWaitMs: 10000 };
const REPORTED = NOW + 50_000;
const CLOSE_AT = NOW + 60_000;

async function boot(t: Race) {
  const made = await t.w.boot();
  if (!made.ok) throw new Error("기동 실패");
  await t.w.time.flush();
  return made.running;
}

// 세 기동을 거친 뒤 셋째 기동의 조립과 장부를 돌려준다. D-90 박자의 결과(둘째 기동)도 함께 낸다.
async function threeBoots() {
  const t = arrange(2, timing);
  const path = t.w.ledgerPath;
  const seed = open(path);
  const job = startedWorker(seed);
  seed.close();
  const fact = { run_id: job.runId, state: "preparing" as const, run_generation: job.from.runGeneration, last_receipt_id: null };
  const one = await boot(t);
  await t.greet(0, [fact]);
  await t.greet(1, []);
  t.open();
  await t.w.time.advance(7000);
  expect(t.judged(5)).toBeDefined();
  expect(await one.stop()).toBe(0);
  const u = arrange(2, timing);
  u.w.settings = { ...u.w.settings, ledgerPath: path };
  u.w.wall = NOW + 40_000;
  const two = await boot(u);
  await u.greet(0, []);
  await u.greet(1, []);
  u.open();
  await u.w.time.advance(7000);
  expect(u.judged(5)).toMatchObject({ intakeMayOpen: true });
  const state2 = u.w.opened!.getRun(job.runId);
  const d90 = [...new Set(u.w.events.filter((e) => e.event === "beat").map((e) => e.fields.unreceivedOutcomes).filter(Boolean))];
  expect(await two.stop()).toBe(0);
  const v = arrange(2, timing);
  v.w.settings = { ...v.w.settings, ledgerPath: path };
  v.w.wall = REPORTED;
  const three = await boot(v);
  await v.greet(0, [fact]);
  await v.greet(1, []);
  v.open();
  await v.w.time.advance(7000);
  expect(v.judged(5)).toMatchObject({ intakeMayOpen: true });
  v.w.wall = CLOSE_AT;
  return { v, three, job, ledger: v.w.opened!, state2: state2.known ? state2.value?.state : null, d90 };
}

function closeUnconfirmed(r: Awaited<ReturnType<typeof threeBoots>>, podStartedAt: number) {
  const answer = releaseHandler("close-unconfirmed", r.three.admin, r.three.release)({ runId: r.job.runId, fromState: "unknown_running", podName: "worker-replacement", podStartedAt: String(podStartedAt) }, r.v.w.time.monoNow() + 1000);
  return answer.kind === "release" ? answer.release.outcome : answer.kind === "refused" ? (answer.refusal ?? answer.reason) : answer.kind;
}

function nextStart(r: Awaited<ReturnType<typeof threeBoots>>) {
  const next = must(r.ledger.admitRun(worker({ now: CLOSE_AT }))).run;
  const begun = r.ledger.startRun({ runId: next.runId, requestId: id(), stopGeneration: 0, now: CLOSE_AT });
  return begun.ok ? "started" : begun.reason;
}

for (const pod of [NOW + 45_000, NOW + 55_000]) {
  test(`재현: 셋째 기동의 보고(+50,000) 뒤 파드 +${pod - NOW}로 닫기를 부르면 ${pod < REPORTED ? "reported_after_pod로 거절하고 자리를 막는다(main은 closed → started)" : "닫고 다른 작업이 시작한다"}`, async () => {
    const r = await threeBoots();
    // 셋째 기동이 받은 인사(full)가 마지막 활동 보고로 남았다. holds v3가 그 값을 싣는다(닫기 전에 읽고, 사건 값 뒤에 본다).
    const holds = r.ledger.peekHolds(10);
    const held = holds.known && holds.value.runs.map((run) => [run.runId, run.state, run.lastReportedAt]);
    const release = closeUnconfirmed(r, pod);
    const free = r.ledger.slotFree("worker");
    const result = nextStart(r);
    // 조립의 포트로 확정 멈춤도 장부까지 닿는다. 이 실행은 영수증을 받은 적이 없어 재전송 대상이 아니다.
    let waive: unknown;
    try {
      waive = releaseHandler("waive-finalize", r.three.admin, r.three.release)({ executorId: r.job.from.sender, runId: r.job.runId, checkedBy: "store_reset", podName: "worker-replacement", podStartedAt: String(CLOSE_AT) }, r.v.w.time.monoNow() + 1000);
    } catch (error) {
      // main 대조 사본에는 그 명령이 없어 던진다. 사건 값을 남기고 아래 단언에서 실패한다.
      waive = String(error);
    }
    expect(await r.three.stop()).toBe(0);
    console.log("관측값", JSON.stringify({ pod: pod - NOW, release, free, result, waive, held }));
    if (pod < REPORTED) {
      expect(release).toBe("reported_after_pod");
      expect(free).toEqual({ known: true, value: false });
      expect(result).toBe("slot_busy");
      expect(waive).toMatchObject({ kind: "refused", reason: "ledger_refused", refusal: "not_operator_closed" });
    } else {
      expect(release).toBe("closed");
      expect(free).toEqual({ known: true, value: true });
      expect(result).toBe("started");
      expect(waive).toMatchObject({ kind: "refused", reason: "ledger_refused", refusal: "finalize_not_due" });
    }
    expect(held).toEqual([[r.job.runId, "unknown_running", REPORTED]]);
  });
}

test("main 변형(D-90 보류 뒤): 둘째 기동의 D-90은 run_sighted로 거절하고, 셋째 기동 보고 뒤 그 전에 뜬 파드(+45,000)로는 닫지 않아 자리가 막힌 채다", async () => {
  const r = await threeBoots();
  expect(r.state2).toBe("unknown_running");
  expect(r.d90).toEqual(["refused:run_sighted=1"]);
  const held = r.ledger.peekHolds(10);
  expect(held.known && held.value.slotHolds).toEqual([]);
  const release = closeUnconfirmed(r, NOW + 45_000);
  const free = r.ledger.slotFree("worker");
  const result = nextStart(r);
  expect(await r.three.stop()).toBe(0);
  console.log("관측값", JSON.stringify({ state2: r.state2, d90: r.d90, release, free, result }));
  expect(release).toBe("reported_after_pod");
  expect(free).toEqual({ known: true, value: false });
  expect(result).toBe("slot_busy");
});
