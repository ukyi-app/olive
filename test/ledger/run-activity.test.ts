// 판 10(D-185)의 마지막 활동 보고(run_activity)와 관리자 닫기의 새 거절(reported_after_pod). 실제 임시 장부 파일에 공개 연산으로 적고,
// 원 SQL로 표와 트리거를 본다. 파드 이름·ID·digest·시각은 이 시험이 지어낸 값이다. 운영값이 아니다.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type { Ledger, ReceiptInput } from "../../src/ledger/index.ts";
import { RESTORE_KEY } from "../../src/ledger/ledger.ts";
import { digest, id, must, NOW, open, ready, startedWorker, tempPath, WORKER_EXECUTOR, worker } from "./helpers.ts";

const POD = "worker-diagnosis-5e6f-k2lm";
// 시작 지시를 NOW에 낸 실행은 NOW + 31000부터 관리자가 닫을 수 있다. 닫는 시각은 그 뒤 넉넉히.
const CLOSE_AT = NOW + 600_000;

type Started = ReturnType<typeof startedWorker>;
type State = "preparing" | "running" | "stopping" | "unknown_running" | "finalized" | "not_known";

function rows(path: string, sql: string, ...params: (string | number)[]): unknown[] {
  const raw = new Database(path, { readonly: true });
  try {
    return raw.query(sql).all(...params);
  } finally {
    raw.close();
  }
}

// 원 SQL 한 문장. 던진 글을 돌려준다(던지지 않으면 "ok").
function rawTry(path: string, sql: string, ...params: (string | number | null)[]): string {
  const raw = new Database(path);
  try {
    raw.run("PRAGMA foreign_keys = ON");
    raw.query(sql).run(...params);
    return "ok";
  } catch (error) {
    return (error as Error).message;
  } finally {
    raw.close();
  }
}

// 장부가 열려 있는 동안은 원 SQL로 읽지 못한다(장부가 파일을 쥔다). 자리를 쥔 실행은 holds 읽기(peekHolds)로, 닫은 뒤에는 원 SQL로 본다.
const lastReported = (path: string, runId: string) => (rows(path, "SELECT last_reported_at AS at FROM run_activity WHERE run_id = ?", runId) as { at: number }[]).map((r) => r.at);
function reported(ledger: Ledger, runId: string): number | null | undefined {
  const read = ledger.peekHolds(64);
  if (!read.known) throw new Error("holds를 읽지 못함");
  return read.value.runs.find((run) => run.runId === runId)?.lastReportedAt;
}

function status(s: Started, state: State) {
  if (state === "not_known") return { run_id: s.runId, state, run_generation: null, last_receipt_id: null };
  return { run_id: s.runId, state, run_generation: s.from.runGeneration, last_receipt_id: state === "finalized" ? id() : null };
}

// 지금 연결의 조회 답(partial) 또는 인사(full).
function answer(ledger: Ledger, s: Started, state: State, now: number, coverage: "partial" | "full" = "partial") {
  return ledger.applyExecutorAnswer({ coverage, runs: [status(s, state)] as never, answeredAt: now - 1, now }, { sender: WORKER_EXECUTOR });
}

// 접수 영수증만 받고 끊겨 unknown_running이 된 실행. 접수 영수증(NOW)이 첫 활동 보고다.
function lostRun(ledger: Ledger): Started {
  const s = startedWorker(ledger);
  must(ledger.applyReceipt(accepted(s, NOW), s.from));
  must(ledger.markLostFor({ executorId: WORKER_EXECUTOR, now: NOW + 1 }));
  return s;
}

const accepted = (s: Started, now: number, receiptId = id()): ReceiptInput => ({ action: "receipt_accepted", receiptId, runId: s.runId, instructionRequestId: s.requestId, instruction: "task_start", bodyDigest: digest(`accepted:${receiptId}`), now });
const started = (s: Started, now: number, receiptId = id()): ReceiptInput => ({ action: "receipt_started", receiptId, runId: s.runId, instructionRequestId: s.requestId, bodyDigest: digest(`started:${receiptId}`), now });
const close = (ledger: Ledger, s: Started, podStartedAt: number, now = CLOSE_AT) => ledger.closeRunByOperator({ runId: s.runId, checkedBy: "pod_replaced", podName: POD, podStartedAt, now });

function state(ledger: Ledger, runId: string): string {
  const read = ledger.getRun(runId);
  if (!read.known || read.value === null) throw new Error("실행 없음");
  return read.value.state;
}

function slotFree(ledger: Ledger): boolean {
  const read = ledger.slotFree("worker");
  if (!read.known) throw new Error("읽지 못함");
  return read.value;
}

// 그 실행을 닫은 뒤 다른 작업자 실행을 시작해 본다(불변식 (i)·(ii)를 사건 값으로 본다).
function nextStart(ledger: Ledger, now: number): string {
  const next = must(ledger.admitRun(worker({ now }))).run;
  const begun = ledger.startRun({ runId: next.runId, requestId: id(), stopGeneration: 0, now });
  return begun.ok ? "started" : begun.reason;
}

test("운영 중 조회 답: 활동 상태의 답마다 받은 시각으로 올리고, 시계가 뒤로 간 답·끝났다는 답은 바꾸지 않는다. 파드가 그 시각 전이나 같은 밀리초면 닫지 않는다", () => {
  const path = tempPath();
  const ledger = ready(open(path));
  const s = lostRun(ledger);
  expect(reported(ledger, s.runId)).toBe(NOW);
  must(answer(ledger, s, "running", NOW + 50_000));
  expect(reported(ledger, s.runId)).toBe(NOW + 50_000);
  // 시계 후퇴: 앞의 큰 값을 낮추지 않는다.
  must(answer(ledger, s, "running", NOW + 45_000));
  expect(reported(ledger, s.runId)).toBe(NOW + 50_000);
  // 끝났다는 답(finalized)과 모른다는 답(not_known)은 활동이 아니다.
  must(answer(ledger, s, "finalized", NOW + 58_000));
  must(answer(ledger, s, "not_known", NOW + 59_000));
  expect(reported(ledger, s.runId)).toBe(NOW + 50_000);
  // 파드가 보고 전(+45,000)이거나 같은 밀리초(+50,000)면 reported_after_pod, 실행·자리·다음 시작은 그대로 막힌다.
  for (const pod of [NOW + 45_000, NOW + 50_000]) {
    expect(close(ledger, s, pod)).toEqual({ ok: false, reason: "reported_after_pod" });
    expect(state(ledger, s.runId)).toBe("unknown_running");
    expect(slotFree(ledger)).toBe(false);
  }
  expect(nextStart(ledger, CLOSE_AT)).toBe("slot_busy");
  expect(ledger.operatorClosure(s.runId)).toEqual({ known: true, value: null });
  // 보고 뒤 1밀리초에 뜬 파드는 닫는다.
  expect(must(close(ledger, s, NOW + 50_001)).closure).toMatchObject({ checkedBy: "pod_replaced", podStartedAt: NOW + 50_001 });
  expect(slotFree(ledger)).toBe(true);
  expect(nextStart(ledger, CLOSE_AT)).toBe("started");
});

test("인사(full)·대체된 연결의 답·복원 2단계의 관측이 모두 같은 자리(#sight)에서 활동 시각을 올린다. 첫 관측만 남기는 run_sightings와 달리 매번 올린다", () => {
  const path = tempPath();
  const ledger = ready(open(path));
  const s = lostRun(ledger);
  must(answer(ledger, s, "unknown_running", NOW + 40_000, "full"));
  expect(reported(ledger, s.runId)).toBe(NOW + 40_000);
  // 대체된 연결의 답(recordAnswerSightings)도 활동이다.
  must(ledger.recordAnswerSightings({ coverage: "full", runs: [status(s, "stopping")] as never, answeredAt: NOW + 49_999, now: NOW + 50_000 }, { sender: WORKER_EXECUTOR }));
  expect(reported(ledger, s.runId)).toBe(NOW + 50_000);
  // 복원 2단계의 관측은 복원기가 처음 받은 시각으로 적는다.
  must(ledger.recordRunSightings(RESTORE_KEY, [{ executorId: WORKER_EXECUTOR, coverage: "full", status: status(s, "preparing") as never, receivedAt: NOW + 60_000 }]));
  expect(reported(ledger, s.runId)).toBe(NOW + 60_000);
  expect(close(ledger, s, NOW + 60_000)).toEqual({ ok: false, reason: "reported_after_pod" });
  expect(must(close(ledger, s, NOW + 60_001)).run.state).toBe("not_started");
  ledger.close();
  // 관측 표는 첫 줄 하나 그대로다(main과 같다).
  expect(rows(path, "SELECT received_at FROM run_sightings WHERE run_id = ?", s.runId)).toEqual([{ received_at: NOW + 40_000 }]);
  expect(lastReported(path, s.runId)).toEqual([NOW + 60_000]);
});

test("unknown_running 보고의 효과: 실행 상태·임대는 그대로이고 활동 시각만 오른다. 다른 실행기·다른 세대의 답은 적지 않는다", () => {
  const path = tempPath();
  const ledger = ready(open(path));
  const s = lostRun(ledger);
  const before = ledger.getRun(s.runId);
  must(answer(ledger, s, "unknown_running", NOW + 70_000));
  expect(ledger.getRun(s.runId)).toEqual(before);
  expect(state(ledger, s.runId)).toBe("unknown_running");
  expect(reported(ledger, s.runId)).toBe(NOW + 70_000);
  // 다른 실행기의 답과 다른 세대의 답은 건너뛴다(관측도 활동도 없다).
  must(ledger.applyExecutorAnswer({ coverage: "partial", runs: [status(s, "running")] as never, answeredAt: NOW + 79_999, now: NOW + 80_000 }, { sender: "executor/diagnosis/1/store-b" }));
  must(ledger.applyExecutorAnswer({ coverage: "partial", runs: [{ ...status(s, "running"), run_generation: 2 }] as never, answeredAt: NOW + 89_999, now: NOW + 90_000 }, { sender: WORKER_EXECUTOR }));
  expect(reported(ledger, s.runId)).toBe(NOW + 70_000);
  expect(close(ledger, s, NOW + 70_000)).toEqual({ ok: false, reason: "reported_after_pod" });
  expect(must(close(ledger, s, NOW + 75_000)).run.state).toBe("not_started");
});

test("영수증 길: 닫히지 않은 실행의 접수·시작 영수증(재전송 포함)은 활동이고, 종료·정리 영수증·결과 보고·충돌·닫힌 실행의 늦은 영수증은 아니다", () => {
  const path = tempPath();
  const ledger = ready(open(path));
  const s = startedWorker(ledger);
  const first = accepted(s, NOW + 1_000);
  must(ledger.applyReceipt(first, s.from));
  expect(reported(ledger, s.runId)).toBe(NOW + 1_000);
  const start = started(s, NOW + 2_000);
  must(ledger.applyReceipt(start, s.from));
  expect(reported(ledger, s.runId)).toBe(NOW + 2_000);
  // 같은 영수증의 재전송(ack를 잃은 실행기)도 기록이 남았다는 말이라 받은 시각으로 올린다.
  expect(ledger.applyReceipt({ ...first, now: NOW + 3_000 }, s.from)).toMatchObject({ ok: true, delivery: "duplicate" });
  expect(reported(ledger, s.runId)).toBe(NOW + 3_000);
  // 같은 ID의 다른 본문(충돌)은 세지 않는다.
  expect(ledger.applyReceipt({ ...first, bodyDigest: digest("other"), now: NOW + 4_000 }, s.from)).toEqual({ ok: false, reason: "receipt_conflict" });
  expect(reported(ledger, s.runId)).toBe(NOW + 3_000);
  // 시계가 뒤로 간 영수증은 낮추지 않는다.
  must(ledger.applyReceipt(started(s, NOW + 2_500), s.from));
  expect(reported(ledger, s.runId)).toBe(NOW + 3_000);
  // 결과 보고는 활동이 아니다.
  must(ledger.recordReport({ reportId: id(), action: "report_result", runId: s.runId, bodyDigest: digest("report"), storedRef: `results/${id()}`, resultDigest: digest("result"), signal: null, now: NOW + 5_000 }, s.from));
  expect(reported(ledger, s.runId)).toBe(NOW + 3_000);
  // 종료 영수증은 활동이 아니다(그 뒤의 실행은 종료가 확인돼 파드 교체 닫기를 받지 않는다).
  must(ledger.applyReceipt({ action: "receipt_stopped", receiptId: id(), runId: s.runId, exit: "failed", bodyDigest: digest("stopped"), now: NOW + 6_000 }, s.from));
  expect(reported(ledger, s.runId)).toBe(NOW + 3_000);

  ledger.close();
  expect(rows(path, "SELECT run_id, last_reported_at FROM run_activity")).toEqual([{ run_id: s.runId, last_reported_at: NOW + 3_000 }]);

  // 닫힌 실행의 늦은 영수증: 받은 기록만 남고 활동 시각은 그대로다.
  const closedPath = tempPath();
  const closedLedger = ready(open(closedPath));
  const lost = lostRun(closedLedger);
  must(close(closedLedger, lost, NOW + 40_000, NOW + 40_000));
  must(closedLedger.applyReceipt(accepted(lost, NOW + 90_000), lost.from));
  expect(closedLedger.applyReceipt(started(lost, NOW + 91_000), lost.from)).toMatchObject({ ok: true, delivery: "new", alarm: "closed_run_started" });
  closedLedger.close();
  expect(lastReported(closedPath, lost.runId)).toEqual([NOW]);
});

test("영수증 길의 재현: 시작 영수증을 받은 뒤 그 시각 전에 뜬 파드로는 닫지 않는다(조회 답이 없어도)", () => {
  const path = tempPath();
  const ledger = ready(open(path));
  const s = startedWorker(ledger);
  must(ledger.applyReceipt(accepted(s, NOW), s.from));
  must(ledger.markLostFor({ executorId: WORKER_EXECUTOR, now: NOW + 1 }));
  // 새 파드(+40,000)의 실행기가 물려받은 저장소에서 ack를 못 받은 시작 영수증을 +45,000에 다시 보냈다.
  must(ledger.applyReceipt(started(s, NOW + 45_000), s.from));
  expect(close(ledger, s, NOW + 40_000)).toEqual({ ok: false, reason: "reported_after_pod" });
  expect(slotFree(ledger)).toBe(false);
  expect(must(close(ledger, s, NOW + 45_001)).run.state).toBe("not_started");
});

test("시계가 앞으로 튄 뒤: 튄 시각이 남아 그 뒤에 뜬 파드만 닫는다(기다림의 상한은 튄 크기)", () => {
  const path = tempPath();
  const ledger = ready(open(path));
  const s = lostRun(ledger);
  // 감독 시계가 +500,000으로 튀었다가 +60,000으로 돌아왔다.
  must(answer(ledger, s, "running", NOW + 500_000));
  must(answer(ledger, s, "running", NOW + 60_000));
  expect(reported(ledger, s.runId)).toBe(NOW + 500_000);
  expect(close(ledger, s, NOW + 100_000, NOW + 100_000)).toEqual({ ok: false, reason: "reported_after_pod" });
  expect(close(ledger, s, NOW + 500_000, NOW + 500_000)).toEqual({ ok: false, reason: "reported_after_pod" });
  expect(must(close(ledger, s, NOW + 500_001, NOW + 500_001)).run.state).toBe("not_started");
});

test("저장소 비움 닫기(store_reset)도 마지막 활동 보고 뒤에 뜬 파드만 받는다. 종료 확인 뒤의 답은 시각을 올리지 않아 종료 뒤에 띄운 파드는 막지 않고, 앞의 거절(pod_started_too_early 등)이 먼저다", () => {
  const path = tempPath();
  const ledger = ready(open(path));
  const s = lostRun(ledger);
  must(answer(ledger, s, "running", NOW + 50_000));
  // 31초 한도 전의 파드는 앞 차례의 거절이다.
  expect(close(ledger, s, NOW + 30_000)).toEqual({ ok: false, reason: "pod_started_too_early" });
  // 종료가 확인된 실행: 종료 확인 전의 활동 보고(+50,000)보다 먼저 뜬 파드나 같은 밀리초의 파드로는 저장소 비움도 닫지 않는다(그 보고를
  // 낸 실행기의 저장소를 비운 뒤에 띄운 파드라는 근거가 못 된다). 종료 확인 뒤의 답은 진행 중이 아닌 실행의 답이라 시각을 올리지 않는다.
  const other = ready(open(tempPath()));
  const c = startedWorker(other);
  must(other.applyReceipt(accepted(c, NOW), c.from));
  must(answer(other, c, "running", NOW + 50_000));
  must(other.applyReceipt({ action: "receipt_stopped", receiptId: id(), runId: c.runId, exit: "completed", bodyDigest: digest("stopped:c"), now: NOW + 50_001 }, c.from));
  must(answer(other, c, "stopping", NOW + 60_000));
  expect(state(other, c.runId)).toBe("checking");
  expect(reported(other, c.runId)).toBe(NOW + 50_000);
  const reset = (podStartedAt: number) => other.closeRunByOperator({ runId: c.runId, checkedBy: "store_reset", podName: POD, podStartedAt, now: CLOSE_AT });
  // 31초 한도 전의 파드는 앞 차례의 거절이다.
  expect(reset(NOW + 30_000)).toEqual({ ok: false, reason: "pod_started_too_early" });
  for (const pod of [NOW + 40_000, NOW + 50_000]) {
    expect(reset(pod), String(pod)).toEqual({ ok: false, reason: "reported_after_pod" });
    expect(state(other, c.runId)).toBe("checking");
    expect(slotFree(other)).toBe(false);
  }
  expect(nextStart(other, CLOSE_AT)).toBe("slot_busy");
  // 종료 확인 뒤(+60,000)에 받은 답이 있어도 그 뒤에 띄운 파드 +50,001은 닫는다(D-158 그대로).
  expect(must(reset(NOW + 50_001)).run.state).toBe("not_started");
  expect(slotFree(other)).toBe(true);
  other.close();
  // 원 SQL도 같다: 저장소 비움의 근거 줄을 마지막 보고 이하의 파드로 넣지 못한다(operator_closures_after_activity).
  const rawPath = tempPath();
  const raw = ready(open(rawPath));
  const d = startedWorker(raw);
  must(raw.applyReceipt(accepted(d, NOW), d.from));
  must(answer(raw, d, "running", NOW + 50_000));
  must(raw.applyReceipt({ action: "receipt_stopped", receiptId: id(), runId: d.runId, exit: "failed", bodyDigest: digest("stopped:d"), now: NOW + 50_001 }, d.from));
  raw.close();
  const insert = "INSERT INTO operator_closures (run_id, from_state, checked_by, pod_name, pod_started_at, stop_generation, closed_at) VALUES (?, 'failed_stopped', 'store_reset', ?, ?, 0, ?)";
  expect(rawTry(rawPath, insert, d.runId, POD, NOW + 50_000, CLOSE_AT)).toContain("operator_closure_unproven");
  expect(rawTry(rawPath, insert, d.runId, POD, NOW + 50_001, CLOSE_AT)).toBe("ok");
});

test("원 SQL: 활동 시각은 낮추거나 지우거나 갈아 끼울 수 없고, 지정 실행기·세대 밖은 들어가지 않으며, 마지막 보고 전이나 같은 밀리초의 파드로 근거 줄을 넣지 못한다", () => {
  const path = tempPath();
  const ledger = ready(open(path));
  const s = lostRun(ledger);
  must(answer(ledger, s, "running", NOW + 50_000));
  // 지정 실행기·세대 대조를 볼 다른 실행(대기 줄).
  const other = { runId: must(ledger.admitRun(worker())).run.runId };
  ledger.close();
  expect(rawTry(path, "UPDATE run_activity SET last_reported_at = ? WHERE run_id = ?", NOW + 1_000, s.runId)).toContain("run_activity_fixed");
  expect(rawTry(path, "UPDATE run_activity SET last_reported_at = ? WHERE run_id = ?", String(NOW + 60_000), s.runId)).toContain("run_activity_fixed");
  expect(rawTry(path, "UPDATE run_activity SET executor_id = ? WHERE run_id = ?", "executor/diagnosis/1/store-b", s.runId)).toContain("run_activity_fixed");
  expect(rawTry(path, "DELETE FROM run_activity WHERE run_id = ?", s.runId)).toContain("run_activity_fixed");
  for (const mode of ["INSERT", "INSERT OR REPLACE", "INSERT OR IGNORE"]) {
    expect(rawTry(path, `${mode} INTO run_activity (run_id, executor_id, run_generation, last_reported_at) VALUES (?, ?, 1, ?)`, s.runId, WORKER_EXECUTOR, NOW + 1), mode).toContain("run_activity_fixed");
  }
  expect(rawTry(path, "INSERT INTO run_activity (run_id, executor_id, run_generation, last_reported_at) VALUES (?, ?, 1, ?)", other.runId, "executor/diagnosis/1/store-b", NOW + 1)).toContain("run_activity_fixed");
  expect(rawTry(path, "INSERT INTO run_activity (run_id, executor_id, run_generation, last_reported_at) VALUES (?, ?, 2, ?)", other.runId, WORKER_EXECUTOR, NOW + 1)).toContain("run_activity_fixed");
  expect(rawTry(path, "INSERT INTO run_activity (run_id, executor_id, run_generation, last_reported_at) VALUES (?, ?, 1, ?)", other.runId, WORKER_EXECUTOR, String(NOW + 1))).toContain("run_activity_fixed");
  expect(lastReported(path, s.runId)).toEqual([NOW + 50_000]);
  // 같은 값으로 고치는 것과 올리는 것은 받는다(장부는 올릴 때만 쓴다).
  expect(rawTry(path, "UPDATE run_activity SET last_reported_at = last_reported_at WHERE run_id = ?", s.runId)).toBe("ok");
  const insertClosure = (pod: number) =>
    rawTry(path, "INSERT INTO operator_closures (run_id, from_state, checked_by, pod_name, pod_started_at, stop_generation, closed_at) VALUES (?, 'unknown_running', 'pod_replaced', ?, ?, 0, ?)", s.runId, POD, pod, CLOSE_AT);
  for (const pod of [NOW + 49_000, NOW + 50_000]) expect(insertClosure(pod), String(pod)).toContain("operator_closure_unproven");
  expect(rows(path, "SELECT state FROM runs WHERE run_id = ?", s.runId)).toEqual([{ state: "unknown_running" }]);
  // 보고 뒤의 파드는 판 9 트리거만 본다(들어가 실행을 닫는다).
  expect(insertClosure(NOW + 50_001)).toBe("ok");
  expect(rows(path, "SELECT state FROM runs WHERE run_id = ?", s.runId)).toEqual([{ state: "not_started" }]);
});

test("peekHolds: 자리를 쥔 실행 줄마다 마지막 활동 보고 시각을 싣고, 보고가 없는 실행은 null이다. 다시 열어도 같다", () => {
  const path = tempPath();
  const ledger = ready(open(path));
  const s = startedWorker(ledger);
  expect(reported(ledger, s.runId)).toBeNull();
  must(answer(ledger, s, "running", NOW + 50_000));
  expect(reported(ledger, s.runId)).toBe(NOW + 50_000);
  ledger.close();
  const again = open(path);
  expect(reported(again, s.runId)).toBe(NOW + 50_000);
});
