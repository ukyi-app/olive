// 현관 풀기 준비·확정: 판 14의 준비 칸에 풀기 준비(정지 세대 G, 확정되면 적을 실행 세대 E = run_epoch + 1)를 적는 연산
// (applyFrontDoorReleasePrepare)과, 실행 세대를 E로 올리고 정지 G를 풀고 칸을 비우는 연산(applyFrontDoorReleaseCommit). 둘 다 받은 효과 줄
// 기록 → 적용 → 확정을 한 트랜잭션으로 하고, 재검사에 걸리면 아무것도 바꾸지 않고 refused로 확정한다. ID·digest·시각은 이 시험이 지어낸 값이다.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { type FrontDoorReleaseCommitInput, type FrontDoorReleasePrepareInput, type Ledger, LedgerInputError, loadMigrations } from "../../src/ledger/index.ts";
import { RESTORE_KEY } from "../../src/ledger/ledger.ts";
import { jobStatusFrom, ledgerAnswers } from "../../src/supervisor/frontdoor/answers.ts";
import { digest, from, grant, id, must, NOW, open, ready, ruleCheckInput, SESSION_EXECUTOR, session, startedWorker, tempPath, WORKER_EXECUTOR, worker } from "./helpers.ts";

const FRONT_DOOR = "front-door";

const releasePrepare = (stopGeneration: number, overrides: Partial<FrontDoorReleasePrepareInput> = {}): FrontDoorReleasePrepareInput => {
  const jobId = id();
  return { sender: FRONT_DOOR, jobId, requestDigest: digest(`release_prepare ${jobId}`), stopGeneration, now: NOW + 10, ...overrides };
};
const releaseCommit = (stopGeneration: number, executionGeneration: number, overrides: Partial<FrontDoorReleaseCommitInput> = {}): FrontDoorReleaseCommitInput => {
  const jobId = id();
  return { sender: FRONT_DOOR, jobId, requestDigest: digest(`release_commit ${jobId}`), stopGeneration, executionGeneration, now: NOW + 20, ...overrides };
};
const stopStep = (action: string, stopGeneration: number, now: number) => {
  const jobId = id();
  return { sender: FRONT_DOOR, jobId, requestDigest: digest(`${action} ${jobId}`), stopGeneration, now };
};
const refOf = (j: { jobId: string; requestDigest: string }, action: string) => ({ job_id: j.jobId, action, request_digest: j.requestDigest });
const received = (ledger: Ledger, jobId: string) => ledger.frontDoorJob({ sender: FRONT_DOOR, jobId });
const slot = (ledger: Ledger) => {
  const read = ledger.frontDoorPrepared();
  if (!read.known) throw new Error("frontDoorPrepared 모름");
  return read.value;
};
const stopOf = (ledger: Ledger) => {
  const read = ledger.readStop();
  if (!read.known) throw new Error("readStop 모름");
  return read.value;
};
const epochOf = (ledger: Ledger) => {
  const read = ledger.runEpoch();
  if (!read.known) throw new Error("runEpoch 모름");
  return read.value;
};
// 현관의 정지 준비·확정으로 정지 세대 G를 건다.
function stopByFrontDoor(ledger: Ledger, generation: number): void {
  must(ledger.applyFrontDoorStopPrepare(stopStep("stop_prepare", generation, NOW + 1)));
  must(ledger.applyFrontDoorStopCommit(stopStep("stop_commit", generation, NOW + 2)));
}
// 정지 세대 7에서 정지 중인 장부(현관이 6 → 7로 정지를 걸었다). 실행 세대는 첫 값 1이다.
function stoppedAtSeven(path = tempPath(), options = {}): Ledger {
  const ledger = open(path, options);
  must(ledger.applyStop({ generation: 6, stopped: false, now: NOW }));
  stopByFrontDoor(ledger, 7);
  return ledger;
}
// 장부의 다른 쓰기 하나를 실패시켜 장부를 고장으로 만든다(다시 열 때까지 쓸 수 없음).
function breakable(path = tempPath()): { ledger: Ledger; breakNow: () => void } {
  let armed = false;
  const ledger = stoppedAtSeven(path, { faults: { at: (point: string) => { if (armed && point === "pause:before_commit") throw new Error("injected"); } } });
  return {
    ledger,
    breakNow: () => {
      armed = true;
      expect(ledger.setPause(NOW + 1)).toEqual({ ok: false, reason: "ledger_unwritable" });
      expect(ledger.health().writable).toBe(false);
    },
  };
}

test("풀기 준비: 정지 중인 지금 세대 G의 준비를 칸에 적고 prepared(실행 세대 E = run_epoch + 1)로 확정한다. 정지·실행 세대는 그대로이고 재전달은 기록된 결과다", () => {
  const ledger = stoppedAtSeven();
  const p = releasePrepare(7);
  const applied = must(ledger.applyFrontDoorReleasePrepare(p));
  expect(applied).toEqual({
    ok: true,
    outcome: "applied",
    job: { sender: FRONT_DOOR, jobId: p.jobId, action: "release_prepare", requestDigest: p.requestDigest, state: "confirmed", outcome: "prepared", executionGeneration: 2, receivedAt: NOW + 10, updatedAt: NOW + 10 },
  });
  expect(slot(ledger)).toEqual({ kind: "release", stopGeneration: 7, executionGeneration: 2, sender: FRONT_DOOR, jobId: p.jobId, preparedAt: NOW + 10 });
  expect(stopOf(ledger)).toMatchObject({ generation: 7, stopped: true });
  expect(epochOf(ledger)).toBe(1);
  expect(ledger.intakeOpen()).toBe(false);
  expect(jobStatusFrom(applied.job, refOf(p, "release_prepare"))).toEqual({ state: "confirmed", result: { outcome: "prepared", execution_generation: 2 } });
  expect(must(ledger.applyFrontDoorReleasePrepare({ ...p, now: NOW + 50 }))).toEqual({ ok: true, outcome: "existing", job: applied.job });
  expect(must(ledger.applyFrontDoorReleasePrepare({ ...p, requestDigest: digest("other") }))).toEqual({ ok: true, outcome: "conflict", job: applied.job });
  // 같은 세대의 다른 작업 준비(앞 시도가 끝난 뒤의 새 시도)도 같은 E의 prepared이고 칸은 그대로다.
  const again = must(ledger.applyFrontDoorReleasePrepare(releasePrepare(7)));
  expect(again.job).toMatchObject({ outcome: "prepared", executionGeneration: 2 });
  expect(slot(ledger)).toMatchObject({ kind: "release", executionGeneration: 2, jobId: p.jobId });
});

test("풀기 확정: 칸의 풀기 준비(G, E)에 묶여 실행 세대를 E로 올리고 정지 G를 풀고 칸을 비운 뒤 released로 확정한다. 접수는 새 복원 시도가 마쳐야 열린다", () => {
  const path = tempPath();
  const ledger = stoppedAtSeven(path);
  // 확인 단계는 풀어도 그대로다(releaseStop과 같은 쓰기).
  must(ledger.applyStop({ generation: 7, stopped: true, phase: "node_verified", now: NOW + 3 }));
  must(ledger.applyFrontDoorReleasePrepare(releasePrepare(7)));
  const c = releaseCommit(7, 2);
  const applied = must(ledger.applyFrontDoorReleaseCommit(c));
  expect(applied).toEqual({
    ok: true,
    outcome: "applied",
    job: { sender: FRONT_DOOR, jobId: c.jobId, action: "release_commit", requestDigest: c.requestDigest, state: "confirmed", outcome: "released", executionGeneration: null, receivedAt: NOW + 20, updatedAt: NOW + 20 },
  });
  expect(epochOf(ledger)).toBe(2);
  expect(stopOf(ledger)).toEqual({ generation: 7, stopped: false, phase: "node_verified", updatedAt: NOW + 20 });
  expect(slot(ledger)).toBeNull();
  expect(ledger.intakeOpen()).toBe(false);
  expect(ledgerAnswers(ledger).jobStatus(refOf(c, "release_commit"))).toEqual({ state: "confirmed", result: { outcome: "released" } });
  // 재전달은 기록된 결과이고 실행 세대를 다시 올리지 않는다.
  expect(must(ledger.applyFrontDoorReleaseCommit({ ...c, now: NOW + 99 }))).toEqual({ ok: true, outcome: "existing", job: applied.job });
  expect(epochOf(ledger)).toBe(2);
  expect(grant(ledger)).toBe(true);
  expect(ledger.intakeOpen()).toBe(true);
  ledger.close();
  // 칸은 지우지 않고 비운 줄로 남는다.
  const raw = new Database(path, { readonly: true });
  try {
    expect(raw.query("SELECT kind, stop_generation, execution_generation, cleared_at FROM frontdoor_prepared").all()).toEqual([{ kind: "release", stop_generation: 7, execution_generation: 2, cleared_at: NOW + 20 }]);
  } finally {
    raw.close();
  }
});

test("정지가 이긴다: 풀기 준비 뒤 더 높은 정지 준비가 칸을 덮으면 그 뒤의 풀기 확정은 refused이고, 정지 준비가 대기하는 동안 온 늦은 풀기 준비도 refused다(칸은 정지 준비 그대로)", () => {
  const ledger = stoppedAtSeven();
  must(ledger.applyFrontDoorReleasePrepare(releasePrepare(7)));
  const higher = stopStep("stop_prepare", 8, NOW + 15);
  must(ledger.applyFrontDoorStopPrepare(higher));
  expect(slot(ledger)).toMatchObject({ kind: "stop", stopGeneration: 8, jobId: higher.jobId });
  const c = releaseCommit(7, 2);
  expect(must(ledger.applyFrontDoorReleaseCommit(c)).job).toMatchObject({ outcome: "refused", executionGeneration: null });
  expect(ledgerAnswers(ledger).jobStatus(refOf(c, "release_commit"))).toEqual({ state: "confirmed", result: { outcome: "refused" } });
  const late = releasePrepare(7);
  const lateApplied = must(ledger.applyFrontDoorReleasePrepare(late));
  expect(lateApplied.job).toMatchObject({ outcome: "refused", executionGeneration: null });
  expect(jobStatusFrom(lateApplied.job, refOf(late, "release_prepare"))).toEqual({ state: "confirmed", result: { outcome: "refused" } });
  expect(slot(ledger)).toMatchObject({ kind: "stop", stopGeneration: 8, jobId: higher.jobId });
  expect(epochOf(ledger)).toBe(1);
  expect(stopOf(ledger)).toMatchObject({ generation: 7, stopped: true });
  // 정지 확정은 그대로 된다.
  must(ledger.applyFrontDoorStopCommit(stopStep("stop_commit", 8, NOW + 30)));
  expect(stopOf(ledger)).toMatchObject({ generation: 8, stopped: true });
});

test("풀기 준비의 재검사: 정지 기록 없음, 다른 세대, 정지 아님, 사본 보류, 자리를 쥔 실행·unknown_running·점유 관측, 장부 실패면 refused이고 칸·세대는 그대로다", () => {
  const refusedOn = (ledger: Ledger, generation: number) => {
    const p = releasePrepare(generation);
    expect(must(ledger.applyFrontDoorReleasePrepare(p)).job, `${generation}`).toMatchObject({ outcome: "refused", executionGeneration: null });
    expect(slot(ledger)).toBeNull();
    expect(epochOf(ledger)).toBe(1);
  };
  refusedOn(open(tempPath()), 0);
  const seven = stoppedAtSeven();
  refusedOn(seven, 6);
  refusedOn(seven, 8);
  const running = open(tempPath());
  must(running.applyStop({ generation: 7, stopped: false, now: NOW }));
  refusedOn(running, 7);
  // 사본에서 뜬 장부(대조 전)는 풀지 않는다.
  const held = tempPath();
  stoppedAtSeven(held).close();
  const raw = new Database(held);
  try {
    raw.query("INSERT INTO ledger_snapshots (seq, snapshot_id, ledger_id, taken_at) SELECT 1, ?, ledger_id, ? FROM ledger_identity").run(id(), NOW);
  } finally {
    raw.close();
  }
  refusedOn(open(held), 7);
  // 자리를 쥔 작업자 실행(preparing), 끊겨 unknown_running이 된 실행, 장부 밖 실행의 점유 관측.
  const busy = open(tempPath());
  startedWorker(busy);
  stopByFrontDoor(busy, 1);
  refusedOn(busy, 1);
  must(busy.markLost(NOW + 5));
  expect(busy.listRuns()).toMatchObject({ known: true, value: [{ state: "unknown_running" }] });
  refusedOn(busy, 1);
  const observed = stoppedAtSeven();
  must(observed.holdSlots(RESTORE_KEY, [{ executorId: WORKER_EXECUTOR, runId: id(), kind: "worker", runGeneration: 1, holdsSlot: true, why: "outside_ledger" }], NOW));
  refusedOn(observed, 7);
  // 장부가 실패한 뒤에는 풀지 않는다(관리자 풀기 releaseStop의 new와 같은 뜻). refused는 적는다.
  const broken = breakable();
  broken.breakNow();
  refusedOn(broken.ledger, 7);
});

test("풀기 준비의 경계: 대기 실행(queued)과 자리를 놓은 점유 관측은 막지 않는다", () => {
  const ledger = ready(open(tempPath()));
  must(ledger.admitRun(worker()));
  stopByFrontDoor(ledger, 1);
  must(ledger.holdSlots(RESTORE_KEY, [{ executorId: WORKER_EXECUTOR, runId: id(), kind: "worker", runGeneration: 1, holdsSlot: false, why: "state" }], NOW));
  expect(must(ledger.applyFrontDoorReleasePrepare(releasePrepare(1))).job).toMatchObject({ outcome: "prepared", executionGeneration: 2 });
});

// 정지 세대 1에서 정지 중이고 종료 확인 없는 작업자 실행 하나가 state에 있는 장부. 원 SQL은 허용된 전이를 따라 상태만 바꿔(증거 칸은
// 그대로) 전이 트리거만 지난다. 정지 중에는 새 실행을 시작할 수 없어서다. before는 실행이 아직 queued일 때 장부에 하는 일이다.
const WALK: Record<string, string[]> = {
  preparing: ["preparing"],
  running: ["preparing", "running"],
  stopping: ["preparing", "running", "stopping"],
  unknown_running: ["preparing", "running", "unknown_running"],
};
function stoppedWithRunIn(state: string, before: (ledger: Ledger) => void = () => {}): Ledger {
  const path = tempPath();
  const first = ready(open(path));
  const runId = must(first.admitRun(worker())).run.runId;
  stopByFrontDoor(first, 1);
  before(first);
  first.close();
  const raw = new Database(path);
  try {
    for (const next of WALK[state] as string[]) raw.query("UPDATE runs SET state = ? WHERE run_id = ?").run(next, runId);
  } finally {
    raw.close();
  }
  const ledger = open(path);
  expect(ledger.listRuns(), state).toMatchObject({ known: true, value: [{ runId, state }] });
  return ledger;
}

// 정지 세대 0에서 실제 영수증으로 종료가 확인된 작업자 실행 하나를 state까지 옮긴 뒤, 현관이 정지 세대 1로 정지한 장부.
function stoppedWithEndedRunIn(state: "checking" | "ready_result" | "failed_stopped" | "cleanup_pending"): Ledger {
  const ledger = open(tempPath());
  const s = startedWorker(ledger);
  must(ledger.applyReceipt({ action: "receipt_accepted", receiptId: id(), runId: s.runId, instructionRequestId: s.requestId, instruction: "task_start", bodyDigest: digest("accepted"), now: NOW }, s.from));
  must(ledger.applyReceipt({ action: "receipt_started", receiptId: id(), runId: s.runId, instructionRequestId: s.requestId, bodyDigest: digest("started"), now: NOW }, s.from));
  const exit = state === "checking" || state === "ready_result" ? "completed" : "failed";
  must(ledger.applyReceipt({ action: "receipt_stopped", receiptId: id(), runId: s.runId, exit, bodyDigest: digest(`stopped:${exit}`), now: NOW + 1 }, s.from));
  if (state === "ready_result") {
    const reportId = id();
    const resultDigest = digest("result");
    must(ledger.recordReport({ reportId, action: "report_result", runId: s.runId, bodyDigest: digest("report"), storedRef: `results/${id()}`, resultDigest, signal: null, now: NOW + 2 }, s.from));
    must(ledger.markResult({ runId: s.runId, resultDigest, reportId, now: NOW + 3 }));
  }
  if (state === "cleanup_pending") must(ledger.markCleanupPending({ runId: s.runId, now: NOW + 2 }));
  stopByFrontDoor(ledger, 1);
  expect(ledger.listRuns(), state).toMatchObject({ known: true, value: [{ runId: s.runId, state }] });
  return ledger;
}

test("풀기를 막는 실행: 종료 확인 없이 자리를 쥔 작업자 실행(preparing·running·stopping·unknown_running)과 holds_slot 관측만 준비·확정을 막는다. 종료가 확인된 실행(checking·ready_result·failed_stopped·cleanup_pending)은 막지 않고 실행 줄은 그대로다", () => {
  for (const state of ["preparing", "running", "stopping", "unknown_running"]) {
    const ledger = stoppedWithRunIn(state);
    expect(must(ledger.applyFrontDoorReleasePrepare(releasePrepare(1))).job, state).toMatchObject({ outcome: "refused", executionGeneration: null });
    expect(slot(ledger), state).toBeNull();
    // 준비를 받은 뒤 막는 실행이 생기면 확정도 refused이고 실행 세대·정지·칸은 그대로다.
    const prepared = stoppedWithRunIn(state, (l) => must(l.applyFrontDoorReleasePrepare(releasePrepare(1))));
    expect(must(prepared.applyFrontDoorReleaseCommit(releaseCommit(1, 2))).job.outcome, state).toBe("refused");
    expect(epochOf(prepared), state).toBe(1);
    expect(stopOf(prepared), state).toMatchObject({ generation: 1, stopped: true });
    expect(slot(prepared), state).toMatchObject({ kind: "release", stopGeneration: 1, executionGeneration: 2 });
  }
  for (const state of ["checking", "ready_result", "failed_stopped", "cleanup_pending"] as const) {
    const ledger = stoppedWithEndedRunIn(state);
    expect(must(ledger.applyFrontDoorReleasePrepare(releasePrepare(1))).job, state).toMatchObject({ outcome: "prepared", executionGeneration: 2 });
    expect(must(ledger.applyFrontDoorReleaseCommit(releaseCommit(1, 2))).job.outcome, state).toBe("released");
    expect(epochOf(ledger), state).toBe(2);
    expect(stopOf(ledger), state).toMatchObject({ generation: 1, stopped: false });
    expect(ledger.listRuns(), state).toMatchObject({ known: true, value: [{ state }] });
  }
  // 종료가 확인된 실행 곁의 점유 관측(holds_slot)은 막는다.
  const observed = stoppedWithEndedRunIn("checking");
  must(observed.holdSlots(RESTORE_KEY, [{ executorId: WORKER_EXECUTOR, runId: id(), kind: "worker", runGeneration: 1, holdsSlot: true, why: "outside_ledger" }], NOW));
  expect(must(observed.applyFrontDoorReleasePrepare(releasePrepare(1))).job).toMatchObject({ outcome: "refused", executionGeneration: null });
});

// 정지 세대 0에서 첫 세션(규칙 확인)을 공개 쓰기로 열어 state까지 옮긴 뒤 현관이 정지 세대 1로 정지한 장부. withWorker면 그 전에
// 종료 확인 없는 작업자 실행(preparing) 하나를 함께 둔다.
function stoppedWithSessionIn(state: "preparing" | "running" | "stopping" | "unknown_running", withWorker = false): { ledger: Ledger; runId: string } {
  const ledger = ready(open(tempPath()));
  if (withWorker) startedWorker(ledger);
  const run = must(ledger.admitRun(session())).run;
  const marker = digest(`marker:${run.runId}`);
  const check = ruleCheckInput(marker, id());
  must(ledger.applyRuleCheck(check, { sender: SESSION_EXECUTOR }));
  const requestId = id();
  must(ledger.startSession({ runId: run.runId, requestId, stopGeneration: 0, now: NOW, sessionId: id(), generationMarkerDigest: marker, takeoverReceiptId: null, ruleCheckId: check.reportId, handoffRef: null, handoffDigest: null }));
  if (state !== "preparing") {
    must(ledger.applyReceipt({ action: "receipt_accepted", instruction: "session_start", receiptId: id(), runId: run.runId, instructionRequestId: requestId, bodyDigest: digest(`acc:${run.runId}`), now: NOW }, from(run)));
    must(ledger.applyReceipt({ action: "receipt_started", receiptId: id(), runId: run.runId, instructionRequestId: requestId, bodyDigest: digest(`started:${run.runId}`), now: NOW }, from(run)));
  }
  if (state === "stopping") must(ledger.recordStopInstruction({ runId: run.runId, requestId: id(), action: "session_stop", stopGeneration: 0, now: NOW, reason: "daily_rotation" }));
  // 감독이 다시 뜬 복원 3단계와 같은 쓰기다.
  if (state === "unknown_running") must(ledger.markLost(NOW));
  stopByFrontDoor(ledger, 1);
  expect(ledger.getRun(run.runId), state).toMatchObject({ known: true, value: { kind: "session", state } });
  return { ledger, runId: run.runId };
}

test("세션 실행은 풀기를 막지 않는다: preparing·running·stopping·unknown_running 세션이 있어도 준비·확정이 지나 실행 세대가 오르고, 세션 줄은 상태 그대로 세션 자리를 쥔다", () => {
  for (const state of ["preparing", "running", "stopping", "unknown_running"] as const) {
    const { ledger, runId } = stoppedWithSessionIn(state);
    const prepared = must(ledger.applyFrontDoorReleasePrepare(releasePrepare(1)));
    expect(prepared.job, state).toMatchObject({ outcome: "prepared", executionGeneration: 2 });
    expect(prepared.refusedBecause, state).toBeUndefined();
    const committed = must(ledger.applyFrontDoorReleaseCommit(releaseCommit(1, 2)));
    expect(committed.job.outcome, state).toBe("released");
    expect(committed.refusedBecause, state).toBeUndefined();
    expect(epochOf(ledger), state).toBe(2);
    expect(stopOf(ledger), state).toMatchObject({ generation: 1, stopped: false });
    expect(ledger.getRun(runId), state).toMatchObject({ known: true, value: { state, runGeneration: 1 } });
    expect(ledger.slotFree("session"), state).toEqual({ known: true, value: false });
  }
});

test("세션 실행이 함께 있어도 종료 확인 없는 작업자 실행은 풀기 준비·확정을 blocking_run으로 막는다", () => {
  const { ledger } = stoppedWithSessionIn("unknown_running", true);
  const prepared = must(ledger.applyFrontDoorReleasePrepare(releasePrepare(1)));
  expect(prepared.job).toMatchObject({ outcome: "refused", executionGeneration: null });
  expect(prepared.refusedBecause).toBe("blocking_run");
  const committed = must(ledger.applyFrontDoorReleaseCommit(releaseCommit(1, 2)));
  expect(committed.job.outcome).toBe("refused");
  expect(committed.refusedBecause).toBe("blocking_run");
  expect(epochOf(ledger)).toBe(1);
  expect(stopOf(ledger)).toMatchObject({ generation: 1, stopped: true });
});

test("풀기 확정의 재검사: 준비 없음, 칸과 다른 정지·실행 세대, 실행 세대가 이미 E, 준비 뒤 생긴 점유 관측, 장부 실패면 refused이고 실행 세대·정지·칸은 그대로다", () => {
  const untouched = (ledger: Ledger, c: FrontDoorReleaseCommitInput, open: boolean) => {
    expect(must(ledger.applyFrontDoorReleaseCommit(c)).job, `${c.stopGeneration}/${c.executionGeneration}`).toMatchObject({ outcome: "refused" });
    expect(stopOf(ledger)).toMatchObject({ generation: 7, stopped: true });
    if (open) expect(slot(ledger)).toMatchObject({ kind: "release", stopGeneration: 7, executionGeneration: 2 });
    else expect(slot(ledger)).toBeNull();
  };
  const bare = stoppedAtSeven();
  untouched(bare, releaseCommit(7, 2), false);
  expect(epochOf(bare)).toBe(1);
  const ledger = stoppedAtSeven();
  must(ledger.applyFrontDoorReleasePrepare(releasePrepare(7)));
  untouched(ledger, releaseCommit(7, 3), true);
  untouched(ledger, releaseCommit(6, 2), true);
  expect(epochOf(ledger)).toBe(1);
  must(ledger.holdSlots(RESTORE_KEY, [{ executorId: WORKER_EXECUTOR, runId: id(), kind: "worker", runGeneration: 1, holdsSlot: true, why: "outside_ledger" }], NOW));
  untouched(ledger, releaseCommit(7, 2), true);
  expect(epochOf(ledger)).toBe(1);
  // 칸은 E = 2인데 실행 세대가 이미 2다(장부를 직접 고침): 올릴 값이 지금 + 1이 아니면 풀지 않는다.
  const path = tempPath();
  const raised = stoppedAtSeven(path);
  must(raised.applyFrontDoorReleasePrepare(releasePrepare(7)));
  raised.close();
  const raw = new Database(path);
  try {
    raw.run("UPDATE run_epoch SET generation = 2");
  } finally {
    raw.close();
  }
  const reopened = open(path);
  untouched(reopened, releaseCommit(7, 2), true);
  expect(epochOf(reopened)).toBe(2);
  // 실행 세대는 1인데 칸의 E가 3이다(다른 작업의 준비로 원 SQL이 고친 칸): 본문의 E가 지금 + 1이어도 칸과 다르면 풀지 않는다.
  const skewed = tempPath();
  const third = stoppedAtSeven(skewed);
  must(third.applyFrontDoorReleasePrepare(releasePrepare(7)));
  third.close();
  const other = id();
  const db = new Database(skewed);
  try {
    db.query("INSERT INTO frontdoor_received_jobs (sender, job_id, action, request_digest, state, received_at, updated_at) VALUES ('front-door', ?, 'release_prepare', ?, 'pending', ?, ?)").run(other, digest("release"), NOW, NOW);
    db.query("UPDATE frontdoor_prepared SET job_id = ?, execution_generation = 3 WHERE id = 1").run(other);
  } finally {
    db.close();
  }
  const skewedLedger = open(skewed);
  expect(epochOf(skewedLedger)).toBe(1);
  expect(must(skewedLedger.applyFrontDoorReleaseCommit(releaseCommit(7, 2))).job.outcome).toBe("refused");
  expect(epochOf(skewedLedger)).toBe(1);
  expect(slot(skewedLedger)).toMatchObject({ kind: "release", executionGeneration: 3, jobId: other });
  const broken = breakable();
  must(broken.ledger.applyFrontDoorReleasePrepare(releasePrepare(7)));
  broken.breakNow();
  untouched(broken.ledger, releaseCommit(7, 2), true);
  expect(epochOf(broken.ledger)).toBe(1);
});

test("같은 세대 쌍의 별개 시도: refused로 끝난 확정의 재전달은 기록된 refused이고 다시 적용하지 않는다. 새 job_id의 준비·확정만 released다", () => {
  const ledger = stoppedAtSeven();
  const first = releasePrepare(7);
  must(ledger.applyFrontDoorReleasePrepare(first));
  const runId = id();
  const held = must(ledger.holdSlots(RESTORE_KEY, [{ executorId: WORKER_EXECUTOR, runId, kind: "worker", runGeneration: 1, holdsSlot: true, why: "outside_ledger" }], NOW));
  const refused = releaseCommit(7, 2);
  const settled = must(ledger.applyFrontDoorReleaseCommit(refused));
  expect(settled.job.outcome).toBe("refused");
  must(ledger.clearSlotHold({ executorId: WORKER_EXECUTOR, runId, runGeneration: 1, observation: held.holds[0]?.observation as number }));
  // 막던 것이 풀려도 앞 작업의 재전달은 기록된 결과다.
  expect(must(ledger.applyFrontDoorReleaseCommit({ ...refused, now: NOW + 40 }))).toEqual({ ok: true, outcome: "existing", job: settled.job });
  expect(epochOf(ledger)).toBe(1);
  expect(stopOf(ledger)).toMatchObject({ generation: 7, stopped: true });
  const second = must(ledger.applyFrontDoorReleasePrepare(releasePrepare(7, { now: NOW + 41 })));
  expect(second.job).toMatchObject({ outcome: "prepared", executionGeneration: 2 });
  expect(must(ledger.applyFrontDoorReleaseCommit(releaseCommit(7, 2, { now: NOW + 42 }))).job.outcome).toBe("released");
  expect(epochOf(ledger)).toBe(2);
  expect(received(ledger, refused.jobId)).toMatchObject({ known: true, value: { outcome: "refused" } });
});

test("풀기 거절의 까닭(refusedBecause): 이번에 refused로 확정한 답에만 처음 걸린 조건을 싣고, 계약 결과·장부 줄은 refused 그대로이며 재전달에는 싣지 않는다", () => {
  const because = (result: ReturnType<Ledger["applyFrontDoorReleasePrepare"]>) => must(result).refusedBecause;
  // 정지 기록이 G가 아님.
  const ledger = stoppedAtSeven();
  const wrong = releasePrepare(6);
  const first = must(ledger.applyFrontDoorReleasePrepare(wrong));
  expect(first.refusedBecause).toBe("stop_mismatch");
  expect(first.job).toMatchObject({ outcome: "refused" });
  expect(received(ledger, wrong.jobId)).toMatchObject({ known: true, value: { outcome: "refused" } });
  expect(must(ledger.applyFrontDoorReleasePrepare({ ...wrong, now: NOW + 99 }))).toEqual({ ok: true, outcome: "existing", job: first.job });
  // 준비 없는 확정은 칸 불일치, 받아 둔 준비가 있으면 다른 E는 칸 불일치다.
  expect(because(ledger.applyFrontDoorReleaseCommit(releaseCommit(7, 2)))).toBe("prepared_mismatch");
  // 막는 실행, 점유 관측, 열린 정지 준비(정지가 이긴다), 장부 실패.
  expect(because(stoppedWithRunIn("running").applyFrontDoorReleasePrepare(releasePrepare(1)))).toBe("blocking_run");
  const observed = stoppedAtSeven();
  must(observed.holdSlots(RESTORE_KEY, [{ executorId: WORKER_EXECUTOR, runId: id(), kind: "worker", runGeneration: 1, holdsSlot: true, why: "outside_ledger" }], NOW));
  expect(because(observed.applyFrontDoorReleasePrepare(releasePrepare(7)))).toBe("slot_hold");
  const racing = stoppedAtSeven();
  must(racing.applyFrontDoorStopPrepare(stopStep("stop_prepare", 8, NOW + 3)));
  expect(because(racing.applyFrontDoorReleasePrepare(releasePrepare(7)))).toBe("stop_preparing");
  const broken = breakable();
  broken.breakNow();
  expect(because(broken.ledger.applyFrontDoorReleasePrepare(releasePrepare(7)))).toBe("ledger_failed");
  // 실행 세대가 이미 E다(장부를 직접 고침).
  const path = tempPath();
  const raised = stoppedAtSeven(path);
  must(raised.applyFrontDoorReleasePrepare(releasePrepare(7)));
  raised.close();
  const raw = new Database(path);
  try {
    raw.run("UPDATE run_epoch SET generation = 2");
  } finally {
    raw.close();
  }
  expect(because(open(path).applyFrontDoorReleaseCommit(releaseCommit(7, 2)))).toBe("epoch_mismatch");
  // 받아들인 준비·확정에는 싣지 않는다.
  const fine = stoppedAtSeven();
  expect(must(fine.applyFrontDoorReleasePrepare(releasePrepare(7))).refusedBecause).toBeUndefined();
  expect(must(fine.applyFrontDoorReleaseCommit(releaseCommit(7, 2))).refusedBecause).toBeUndefined();
});

test("실행 세대가 오르면 옛 세대의 대기 실행은 시작되지 않는다(run_generation_stale)", () => {
  const ledger = ready(open(tempPath()));
  const old = must(ledger.admitRun(worker()));
  expect(old.run.runGeneration).toBe(1);
  stopByFrontDoor(ledger, 1);
  must(ledger.applyFrontDoorReleasePrepare(releasePrepare(1)));
  expect(must(ledger.applyFrontDoorReleaseCommit(releaseCommit(1, 2))).job.outcome).toBe("released");
  expect(grant(ledger)).toBe(true);
  expect(ledger.startRun({ runId: old.run.runId, requestId: id(), stopGeneration: 1, now: NOW + 30 })).toEqual({ ok: false, reason: "run_generation_stale" });
  // 새로 받은 실행은 새 세대다.
  expect(must(ledger.admitRun(worker())).run.runGeneration).toBe(2);
});

test("고장 주입: 풀기 준비가 커밋 전에 실패하면 칸·받은 효과 줄이 함께 없고, 다시 연 장부에서 같은 재전달이 처음처럼 처리된다", () => {
  const path = tempPath();
  let armed = true;
  const faults = { at: (point: string) => { if (armed && point === "frontdoor_release_prepare:before_commit") throw new Error("injected"); } };
  const ledger = stoppedAtSeven(path, { faults });
  const p = releasePrepare(7);
  expect(ledger.applyFrontDoorReleasePrepare(p)).toEqual({ ok: false, reason: "ledger_unwritable" });
  expect(received(ledger, p.jobId)).toEqual({ known: true, value: null });
  expect(slot(ledger)).toBeNull();
  expect(ledgerAnswers(ledger).jobStatus(refOf(p, "release_prepare"))).toEqual({ state: "unknown" });
  ledger.close();
  armed = false;
  const reopened = open(path);
  expect(slot(reopened)).toBeNull();
  expect(must(reopened.applyFrontDoorReleasePrepare(p))).toMatchObject({ outcome: "applied", job: { outcome: "prepared", executionGeneration: 2 } });
  expect(slot(reopened)).toMatchObject({ kind: "release", jobId: p.jobId });
});

test("고장 주입: 풀기 확정이 커밋 전에 실패하면 실행 세대·정지 기록·칸·받은 효과 줄이 모두 그대로이고, 다시 연 장부에서 같은 재전달이 처음처럼 처리된다", () => {
  const path = tempPath();
  let armed = true;
  const faults = { at: (point: string) => { if (armed && point === "frontdoor_release_commit:before_commit") throw new Error("injected"); } };
  const ledger = stoppedAtSeven(path, { faults });
  const p = releasePrepare(7);
  must(ledger.applyFrontDoorReleasePrepare(p));
  const c = releaseCommit(7, 2);
  expect(ledger.applyFrontDoorReleaseCommit(c)).toEqual({ ok: false, reason: "ledger_unwritable" });
  expect(received(ledger, c.jobId)).toEqual({ known: true, value: null });
  ledger.close();
  armed = false;
  const reopened = open(path);
  expect(epochOf(reopened)).toBe(1);
  expect(stopOf(reopened)).toMatchObject({ generation: 7, stopped: true });
  expect(slot(reopened)).toMatchObject({ kind: "release", stopGeneration: 7, executionGeneration: 2, jobId: p.jobId });
  expect(received(reopened, c.jobId)).toEqual({ known: true, value: null });
  expect(must(reopened.applyFrontDoorReleaseCommit(c))).toMatchObject({ outcome: "applied", job: { outcome: "released" } });
  expect(epochOf(reopened)).toBe(2);
  expect(stopOf(reopened)).toMatchObject({ generation: 7, stopped: false });
  expect(slot(reopened)).toBeNull();
});

test("재시작: 다시 연 장부에도 풀기 준비 칸이 남아 읽기에 나오고, 그 칸으로 확정한다", () => {
  const path = tempPath();
  const ledger = stoppedAtSeven(path);
  const p = releasePrepare(7);
  must(ledger.applyFrontDoorReleasePrepare(p));
  ledger.close();
  const reopened = open(path);
  expect(slot(reopened)).toEqual({ kind: "release", stopGeneration: 7, executionGeneration: 2, sender: FRONT_DOOR, jobId: p.jobId, preparedAt: NOW + 10 });
  expect(must(reopened.applyFrontDoorReleaseCommit(releaseCommit(7, 2))).job.outcome).toBe("released");
});

test("풀기 연산의 입력: 꼴이 틀리면 트랜잭션을 열기 전에 LedgerInputError이고, 판 14 전의 장부는 transition_denied다(줄 없음)", () => {
  const ledger = stoppedAtSeven();
  for (const bad of [
    releasePrepare(7, { sender: "supervisor" }),
    releasePrepare(7, { jobId: id().toUpperCase() }),
    releasePrepare(7, { requestDigest: "x" }),
    releasePrepare(-1),
    releasePrepare(1.5),
    { ...releasePrepare(7), reason: "글" },
  ]) {
    expect(() => ledger.applyFrontDoorReleasePrepare(bad as FrontDoorReleasePrepareInput)).toThrow(LedgerInputError);
    expect(() => ledger.applyFrontDoorReleaseCommit({ ...bad, executionGeneration: 2 } as FrontDoorReleaseCommitInput)).toThrow(LedgerInputError);
  }
  for (const generation of [-1, 1.5, Number.NaN, undefined]) {
    expect(() => ledger.applyFrontDoorReleaseCommit({ ...releaseCommit(7, 2), executionGeneration: generation as number })).toThrow(LedgerInputError);
  }
  expect(slot(ledger)).toBeNull();
  const version = loadMigrations().findIndex((m) => m.name === "0014-frontdoor-prepared.sql");
  const old = open(tempPath(), { migrations: loadMigrations().slice(0, version) });
  must(old.applyStop({ generation: 7, stopped: true, now: NOW }));
  const p = releasePrepare(7);
  const c = releaseCommit(7, 2);
  expect(old.applyFrontDoorReleasePrepare(p)).toEqual({ ok: false, reason: "transition_denied" });
  expect(old.applyFrontDoorReleaseCommit(c)).toEqual({ ok: false, reason: "transition_denied" });
  for (const j of [p, c]) expect(received(old, j.jobId)).toEqual({ known: true, value: null });
  expect(epochOf(old)).toBe(1);
});

test("원 SQL: 실행 세대를 낮추는 UPDATE는 run_epoch_monotonic이 막는다(같은 값은 받는다)", () => {
  const path = tempPath();
  const ledger = stoppedAtSeven(path);
  must(ledger.applyFrontDoorReleasePrepare(releasePrepare(7)));
  must(ledger.applyFrontDoorReleaseCommit(releaseCommit(7, 2)));
  ledger.close();
  const raw = new Database(path);
  try {
    // UPDATE에는 INSERT 트리거(run_epoch_monotonic_insert)가 걸리지 않으므로 이 문구는 UPDATE 트리거 하나에서만 나온다.
    expect(() => raw.run("UPDATE run_epoch SET generation = 1")).toThrow("run_epoch_lower");
    raw.run("UPDATE run_epoch SET generation = 2");
    expect(raw.query("SELECT generation FROM run_epoch").all()).toEqual([{ generation: 2 }]);
  } finally {
    raw.close();
  }
});
