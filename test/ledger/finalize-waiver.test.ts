// 판 10(D-185)의 D-173 출구: 관리자가 파드 교체로 닫은 실행의 버림 확정을 근거(finalize_waivers)와 함께 멈춘다(waiveFinalize). 실제 임시
// 장부 파일에 적고, 멈춘 뒤에는 지금 수명 박자(lifeTick)와 재전송 박자(resendTick)가 그 실행에 아무것도 내지 않는지 본다. 내보내기는
// 기록만 하는 가짜다. 파드 이름·ID·digest·시각은 이 시험이 지어낸 값이다. 운영값이 아니다.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { type Envelope, sealEnvelope } from "../../src/contract/v1/index.ts";
import { type Ledger, LedgerInputError, loadMigrations, type ReceiptInput } from "../../src/ledger/index.ts";
import { lifeTick } from "../../src/supervisor/dispatch/life-loop.ts";
import { resendTick } from "../../src/supervisor/dispatch/resend.ts";
import { generateKeyPairSync } from "node:crypto";
import { digest, id, must, NOW, open, ready, session, startedWorker, tempPath, WORKER_EXECUTOR, worker } from "./helpers.ts";

const POD = "worker-diagnosis-7c8d-n3pq";
const POLICY = { renewEveryMs: 10_000, answerTimeoutMs: 20_000 };
const RESEND = { resendEveryMs: 5_000 };
const keys = generateKeyPairSync("ed25519");
const random = { bytes: (length: number) => crypto.getRandomValues(new Uint8Array(length)) };
const signer = { seal: (input: Parameters<typeof sealEnvelope>[0]) => sealEnvelope(input, keys.privateKey) };

type Started = ReturnType<typeof startedWorker>;

function rows(path: string, sql: string, ...params: (string | number)[]): unknown[] {
  const raw = new Database(path, { readonly: true });
  try {
    return raw.query(sql).all(...params);
  } finally {
    raw.close();
  }
}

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

// 수명·재전송 박자의 포트(closed-run-finalize.test.ts와 같은 꼴). 시계와 정지 세대는 시험이 옮긴다.
function harness(ledger: Ledger, start: number) {
  const sent: Envelope[] = [];
  const at = { t: start, generation: 0 };
  const ports = {
    ledger,
    intake: { intakeOpen: () => ledger.intakeOpen(), stopGeneration: () => at.generation },
    links: { mayIssue: () => ({ ok: true }) as const },
    clock: { now: () => at.t },
    random,
    signer,
    sink: {
      send: async (e: Envelope) => {
        sent.push(e);
        return "sent" as const;
      },
    },
  };
  const life = async () => {
    const l = await lifeTick(ports as never, POLICY, { lastQueries: [], unsentRenews: [] });
    if (l.kind !== "ran") throw new Error(JSON.stringify(l));
    return l.runs;
  };
  const resend = async () => {
    const r = await resendTick(ports as never, RESEND, { lastResends: [] });
    if (r.kind !== "ran") throw new Error(JSON.stringify(r));
    return r.instructions;
  };
  return { sent, at, life, resend };
}

const finalizesOf = (sent: Envelope[], runId: string) => sent.filter((e) => e.header.action === "result_finalize" && (e.body as { run_id: string }).run_id === runId);
const forRun = <T,>(items: readonly T[], runId: string) => items.filter((item) => (item as { runId?: unknown }).runId === runId);
const accepted = (s: Started, now: number): ReceiptInput => ({ action: "receipt_accepted", receiptId: id(), runId: s.runId, instructionRequestId: s.requestId, instruction: "task_start", bodyDigest: digest(`accepted:${s.runId}:${now}`), now });
const report = (ledger: Ledger, s: Started, state: "unknown_running" | "running", now: number) =>
  must(ledger.applyExecutorAnswer({ coverage: "full", runs: [{ run_id: s.runId, state, run_generation: s.from.runGeneration, last_receipt_id: null }] as never, answeredAt: now - 1, now }, { sender: WORKER_EXECUTOR }));
const close = (ledger: Ledger, s: Started, podStartedAt: number, now: number) => ledger.closeRunByOperator({ runId: s.runId, checkedBy: "pod_replaced", podName: POD, podStartedAt, now });
const waive = (ledger: Ledger, runId: string, podStartedAt: number, now: number, extra: Record<string, unknown> = {}) =>
  ledger.waiveFinalize({ runId, executorId: WORKER_EXECUTOR, checkedBy: "store_reset", podName: POD, podStartedAt, now, ...extra } as never);

function slotFree(ledger: Ledger): boolean {
  const read = ledger.slotFree("worker");
  if (!read.known) throw new Error("읽지 못함");
  return read.value;
}

// 접수 영수증 뒤 끊겨 unknown_running이 되고 관리자가 파드 교체로 닫은 실행(재전송 대상). 닫은 시각은 closedAt이다.
function closedRun(ledger: Ledger, closedAt = NOW + 60_000): Started {
  const s = startedWorker(ledger);
  must(ledger.applyReceipt(accepted(s, NOW), s.from));
  must(ledger.markLostFor({ executorId: WORKER_EXECUTOR, now: NOW + 1 }));
  must(close(ledger, s, closedAt, closedAt));
  return s;
}

test("옛 기록 반복 보고 → 저장소 비움 → 닫힘 → 확정 재전송 → waive-finalize → 수명·재전송 박자가 그 실행에 더 내지 않는다. 실행 줄·자리는 멈춤 전후가 같다", async () => {
  const path = tempPath();
  const ledger = ready(open(path));
  const s = startedWorker(ledger);
  must(ledger.applyReceipt(accepted(s, NOW), s.from));
  must(ledger.markLostFor({ executorId: WORKER_EXECUTOR, now: NOW + 1 }));
  // 파드를 두 번 바꿔도 새 파드의 실행기가 물려받은 옛 기록을 unknown_running으로 계속 알린다.
  report(ledger, s, "unknown_running", NOW + 45_000);
  expect(close(ledger, s, NOW + 40_000, NOW + 46_000)).toEqual({ ok: false, reason: "reported_after_pod" });
  report(ledger, s, "unknown_running", NOW + 55_000);
  expect(close(ledger, s, NOW + 50_000, NOW + 56_000)).toEqual({ ok: false, reason: "reported_after_pod" });
  expect(slotFree(ledger)).toBe(false);
  // 저장소를 비우고 새 저장소 ID로 띄운 파드(+60,000)는 그 실행을 모른다(보고 없음). 그 파드로 닫힌다.
  const closure = must(close(ledger, s, NOW + 60_000, NOW + 65_000)).closure;
  expect(closure.closedAt).toBe(NOW + 65_000);
  expect(slotFree(ledger)).toBe(true);

  // 닫힌 실행의 버림 확정(C-2)은 옛 실행기 이름 앞으로 적히고, 답이 없어 다시 나간다.
  const h = harness(ledger, NOW + 66_000);
  expect(forRun(await h.life(), s.runId)).toMatchObject([{ outcome: "finalize_sent" }]);
  h.at.t += 5_000;
  expect(forRun(await h.resend(), s.runId)).toMatchObject([{ outcome: "resent" }]);
  expect(finalizesOf(h.sent, s.runId)).toHaveLength(2);

  // 멈춤의 근거 파드는 닫은 시각 이후에 떠야 한다(닫기 전에 비운 저장소면 파드를 한 번 더 바꾼 값).
  expect(waive(ledger, s.runId, NOW + 60_000, h.at.t)).toEqual({ ok: false, reason: "pod_started_too_early" });
  const before = { run: ledger.getRun(s.runId), holds: ledger.slotHolds(), free: slotFree(ledger), closure: ledger.operatorClosure(s.runId) };
  const done = must(waive(ledger, s.runId, NOW + 65_000, h.at.t));
  const expected = { runId: s.runId, executorId: WORKER_EXECUTOR, runGeneration: 1, checkedBy: "store_reset" as const, podName: POD, podStartedAt: NOW + 65_000, stopGeneration: 0, waivedAt: h.at.t };
  expect(done.waiver).toEqual(expected);
  expect(ledger.finalizeWaiver(s.runId)).toEqual({ known: true, value: expected });
  expect({ run: ledger.getRun(s.runId), holds: ledger.slotHolds(), free: slotFree(ledger), closure: ledger.operatorClosure(s.runId) }).toEqual(before);
  expect(ledger.closedRunFinalizes()).toEqual({ known: true, value: { stopGeneration: 0, runs: [], instructions: [] } });
  // 같은 멈춤을 다시 부르면 waiver_exists다.
  expect(waive(ledger, s.runId, NOW + 65_000, h.at.t)).toEqual({ ok: false, reason: "waiver_exists" });

  // 재전송도 새 확정도 없다. 정지 세대를 건너도 새 세대의 확정을 적지 않는다.
  for (const step of [5_000, 60_000]) {
    h.at.t += step;
    expect(forRun(await h.resend(), s.runId)).toEqual([]);
    expect(forRun(await h.life(), s.runId)).toEqual([]);
  }
  h.at.generation = 1;
  must(ledger.mergeStop({ generation: 1, stopped: false }, h.at.t));
  ready(ledger);
  h.at.t += 10_000;
  expect(forRun(await h.life(), s.runId)).toEqual([]);
  expect(forRun(await h.resend(), s.runId)).toEqual([]);
  expect(finalizesOf(h.sent, s.runId)).toHaveLength(2);
  // 다른 작업자 실행은 그대로 시작한다(멈춤은 시작·자리를 바꾸지 않는다).
  const next = must(ledger.admitRun(worker({ now: h.at.t }))).run;
  expect(ledger.startRun({ runId: next.runId, requestId: id(), stopGeneration: 1, now: h.at.t })).toMatchObject({ ok: true });
  ledger.close();
  expect(rows(path, "SELECT state FROM runs WHERE run_id = ?", s.runId)).toEqual([{ state: "not_started" }]);
});

test("멈춘 뒤 늦게 온 정리 영수증은 지금처럼 받은 기록과 ack로 마치고, 실행 줄은 not_started 그대로다", () => {
  const ledger = ready(open(tempPath()));
  const s = closedRun(ledger);
  const requestId = id();
  must(ledger.recordFinalizeInstruction({ runId: s.runId, requestId, stopGeneration: 0, outcome: "failed", resultDigest: null, storedAt: NOW + 60_000, now: NOW + 61_000 } as never));
  must(waive(ledger, s.runId, NOW + 62_000, NOW + 63_000));
  const receipt = { action: "receipt_cleaned" as const, receiptId: id(), runId: s.runId, instructionRequestId: requestId, bodyDigest: digest("cleaned"), now: NOW + 64_000 };
  expect(ledger.applyReceipt(receipt, s.from)).toEqual({ ok: true, delivery: "new", ack: receipt.receiptId });
  expect(ledger.getRun(s.runId)).toMatchObject({ known: true, value: { state: "not_started", cleanedReceiptId: null } });
  expect(ledger.closedRunFinalizes()).toEqual({ known: true, value: { stopGeneration: 0, runs: [], instructions: [] } });
});

test("거절: 판 10 전 장부·없는 실행·세션·닫히지 않은 실행·D-90 닫기·대상 밖(저장소 비움 닫기, 영수증 없음, 정리 영수증 받음)·멈춤 근거 있음, 꼴 밖은 LedgerInputError", () => {
  const ledger = ready(open(tempPath()));
  expect(waive(ledger, id(), NOW, NOW)).toEqual({ ok: false, reason: "unknown_run" });
  // 세션 실행.
  const sess = must(ledger.admitRun(session())).run;
  expect(waive(ledger, sess.runId, NOW, NOW)).toEqual({ ok: false, reason: "run_not_worker" });
  // 닫히지 않은 실행(preparing)과 대기에서 취소된 not_started.
  const live = startedWorker(ledger);
  expect(waive(ledger, live.runId, NOW, NOW)).toEqual({ ok: false, reason: "not_operator_closed" });
  // 저장소 비움 닫기: 확정을 내지 않는 닫힌 실행이다.
  must(ledger.applyReceipt(accepted(live, NOW), live.from));
  must(ledger.applyReceipt({ action: "receipt_stopped", receiptId: id(), runId: live.runId, exit: "completed", bodyDigest: digest("stopped"), now: NOW + 1 }, live.from));
  must(ledger.closeRunByOperator({ runId: live.runId, checkedBy: "store_reset", podName: POD, podStartedAt: NOW + 40_000, now: NOW + 40_000 }));
  expect(waive(ledger, live.runId, NOW + 40_000, NOW + 41_000)).toEqual({ ok: false, reason: "finalize_not_due" });
  // 영수증·보고를 받은 적 없이 닫은 실행(D-94)도 대상 밖이다.
  const silent = startedWorker(ledger);
  must(ledger.recordStopInstruction({ runId: silent.runId, requestId: id(), action: "task_cancel", stopGeneration: 0, now: NOW + 1, reason: "requested" }));
  must(close(ledger, silent, NOW + 40_000, NOW + 40_000));
  expect(waive(ledger, silent.runId, NOW + 40_000, NOW + 41_000)).toEqual({ ok: false, reason: "finalize_not_due" });
  // 정리 영수증을 받은 실행은 이미 재전송이 멈췄다.
  const cleaned = closedRun(ledger);
  const requestId = id();
  must(ledger.recordFinalizeInstruction({ runId: cleaned.runId, requestId, stopGeneration: 0, outcome: "failed", resultDigest: null, storedAt: NOW + 60_000, now: NOW + 61_000 } as never));
  must(ledger.applyReceipt({ action: "receipt_cleaned", receiptId: id(), runId: cleaned.runId, instructionRequestId: requestId, bodyDigest: digest("cleaned"), now: NOW + 62_000 }, cleaned.from));
  expect(waive(ledger, cleaned.runId, NOW + 62_000, NOW + 63_000)).toEqual({ ok: false, reason: "finalize_not_due" });
  // 꼴 밖은 트랜잭션 전에 던진다.
  const target = closedRun(ledger);
  for (const extra of [{ checkedBy: "pod_replaced" }, { checkedBy: "made_up" }, { podName: "Bad_Name" }, { podName: "" }, { podStartedAt: NOW + 70_000 }, { podStartedAt: 0 }, { runId: "x" }, { executorId: "" }, { executorId: undefined }]) {
    expect(() => waive(ledger, target.runId, NOW + 60_000, NOW + 61_000, extra), JSON.stringify(extra)).toThrow(LedgerInputError);
  }
  expect(ledger.closedRunFinalizes()).toMatchObject({ known: true, value: { runs: [{ runId: target.runId }] } });

  // 판 10 전의 장부(시험용 길: 판 9까지의 목록으로 연 장부)는 확정 멈춤을 거절하고 멈춘 실행이 없는 것으로 읽는다.
  const nine = ready(open(tempPath(), { migrations: loadMigrations().slice(0, 9) }));
  const old = closedRun(nine);
  expect(waive(nine, old.runId, NOW + 60_000, NOW + 61_000)).toEqual({ ok: false, reason: "transition_denied" });
  expect(nine.finalizeWaiver(old.runId)).toEqual({ known: true, value: null });
  expect(nine.closedRunFinalizes()).toMatchObject({ known: true, value: { runs: [{ runId: old.runId }] } });
});

test("넘긴 실행기가 그 실행의 지정 실행기가 아니면 reference_mismatch이고 근거 줄은 0줄이다. 차례는 run_not_worker 뒤, not_operator_closed 앞이다", () => {
  const path = tempPath();
  const ledger = ready(open(path));
  const s = closedRun(ledger);
  const OTHER = "executor/reader/0/store-a";
  // 같은 실행기 이름의 다른 역할·다른 저장소도 다른 실행기다.
  for (const executorId of [OTHER, "executor/diagnosis/0/store-b", "executor/diagnosis/1/store-a"]) {
    expect(waive(ledger, s.runId, NOW + 65_000, NOW + 70_000, { executorId }), executorId).toEqual({ ok: false, reason: "reference_mismatch" });
  }
  expect(ledger.finalizeWaiver(s.runId)).toEqual({ known: true, value: null });
  expect(ledger.closedRunFinalizes()).toMatchObject({ known: true, value: { runs: [{ runId: s.runId }] } });
  // 닫히지 않은 실행에서도 실행기 대조가 먼저다(not_operator_closed보다 앞).
  const live = startedWorker(ledger);
  expect(waive(ledger, live.runId, NOW, NOW, { executorId: OTHER })).toEqual({ ok: false, reason: "reference_mismatch" });
  expect(waive(ledger, live.runId, NOW, NOW)).toEqual({ ok: false, reason: "not_operator_closed" });
  // 세션 실행은 그보다 앞의 run_not_worker다.
  const sess = must(ledger.admitRun(session())).run;
  expect(waive(ledger, sess.runId, NOW, NOW, { executorId: OTHER })).toEqual({ ok: false, reason: "run_not_worker" });
  // 지정 실행기면 멈춘다.
  expect(must(waive(ledger, s.runId, NOW + 65_000, NOW + 70_000)).waiver).toMatchObject({ runId: s.runId, executorId: WORKER_EXECUTOR });
  ledger.close();
  expect(new Database(path, { readonly: true }).query("SELECT executor_id FROM finalize_waivers").all()).toEqual([{ executor_id: WORKER_EXECUTOR }]);
});

test("D-90으로 닫은 실행은 관리자가 닫은 실행이 아니라 멈춤을 받지 않는다", () => {
  const path = tempPath();
  const ledger = ready(open(path));
  const s = startedWorker(ledger);
  must(ledger.closeUnreceivedRun({ runId: s.runId, runs: [], answeredAt: NOW + 30_000, receivedAt: NOW + 30_001, now: NOW + 30_002 }, { sender: WORKER_EXECUTOR }));
  expect(ledger.getRun(s.runId)).toMatchObject({ known: true, value: { state: "not_started" } });
  expect(waive(ledger, s.runId, NOW + 30_002, NOW + 31_000)).toEqual({ ok: false, reason: "not_operator_closed" });
});

test("원 SQL: 근거 줄은 대상·지정 실행기·세대·방법·파드 이름·시각 조건이 맞아야 들어가고, 고치거나 지우거나 갈아 끼울 수 없다", () => {
  const path = tempPath();
  const ledger = ready(open(path));
  const s = closedRun(ledger, NOW + 60_000);
  ledger.close();
  const insert = (over: Partial<Record<string, string | number | null>> = {}, mode = "INSERT") => {
    const v = { run_id: s.runId, executor_id: WORKER_EXECUTOR, run_generation: 1, checked_by: "store_reset", pod_name: POD, pod_started_at: NOW + 60_000, stop_generation: 0, waived_at: NOW + 61_000, ...over };
    return rawTry(
      path,
      `${mode} INTO finalize_waivers (run_id, executor_id, run_generation, checked_by, pod_name, pod_started_at, stop_generation, waived_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      v.run_id, v.executor_id, v.run_generation, v.checked_by, v.pod_name, v.pod_started_at, v.stop_generation, v.waived_at,
    );
  };
  for (const over of [
    { checked_by: "pod_replaced" },
    { checked_by: null },
    { executor_id: "executor/diagnosis/1/store-b" },
    { run_generation: 2 },
    { run_generation: "1" },
    { pod_name: "Bad_Name" },
    { pod_name: "a..b" },
    { pod_started_at: NOW + 59_999 },
    { pod_started_at: NOW + 62_000 },
    { stop_generation: 1 },
    { waived_at: null },
    { run_id: id() },
  ]) {
    expect(insert(over), JSON.stringify(over)).toContain("finalize_waiver_unproven");
  }
  expect(rows(path, "SELECT count(*) AS n FROM finalize_waivers")).toEqual([{ n: 0 }]);
  expect(insert()).toBe("ok");
  for (const mode of ["INSERT", "INSERT OR REPLACE", "INSERT OR IGNORE"]) expect(insert({ pod_started_at: NOW + 60_500 }, mode), mode).toContain("finalize_waiver_unproven");
  expect(rawTry(path, "UPDATE finalize_waivers SET pod_name = ? WHERE run_id = ?", "other", s.runId)).toContain("finalize_waiver_unproven");
  expect(rawTry(path, "DELETE FROM finalize_waivers WHERE run_id = ?", s.runId)).toContain("finalize_waiver_unproven");
  expect(rows(path, "SELECT pod_started_at FROM finalize_waivers WHERE run_id = ?", s.runId)).toEqual([{ pod_started_at: NOW + 60_000 }]);
  // 원 SQL로 넣은 근거도 공개 읽기가 같은 꼴로 읽고 확정 대상에서 뺀다.
  const again = open(path);
  expect(again.finalizeWaiver(s.runId)).toMatchObject({ known: true, value: { checkedBy: "store_reset", podStartedAt: NOW + 60_000 } });
  expect(again.closedRunFinalizes()).toMatchObject({ known: true, value: { runs: [] } });
});
