// 세션 시작(startSession)과 지금 세션 읽기(liveSession). 실제 장부 파일에 증거를 공개 쓰기로 적는다. 기대값은 검사 순서(ledger.md
// "세션 시작")와 스키마(세션 줄·허가 사용·교체 기록·세션 전이)에서 정하고, 거절마다 실행 줄·지금 세션·슬롯이 그대로인지 본다.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type { Ledger, Refusal, StartSessionInput } from "../../src/ledger/index.ts";
import { digest, id, must, NOW, open, ready, ruleCheckInput, SESSION_EXECUTOR, session, takeoverInput, tempPath } from "./helpers.ts";

const OTHER = "executor/session/1/store-b";

function startInput(runId: string, marker: string, ruleCheckId: string, takeoverReceiptId: string | null = null): StartSessionInput {
  return { runId, requestId: id(), stopGeneration: 0, now: NOW, sessionId: id(), generationMarkerDigest: marker, takeoverReceiptId, ruleCheckId, handoffRef: null, handoffDigest: null };
}

// 대기 세션 실행 하나와 그 실행기의 규칙 확인(재시작 뒤 표식·허가)을 적고, 그 증거로 만든 첫 세션 입력을 돌려준다.
function firstEvidence(ledger: Ledger, executorId = SESSION_EXECUTOR) {
  const run = must(ledger.admitRun(session({ executorId }))).run;
  const marker = digest(`marker:${run.runId}`);
  const permit = id();
  const check = ruleCheckInput(marker, permit);
  must(ledger.applyRuleCheck(check, { sender: executorId }));
  return { run, marker, permit, check, input: startInput(run.runId, marker, check.reportId) };
}

function firstSession(ledger: Ledger, executorId = SESSION_EXECUTOR) {
  const evidence = firstEvidence(ledger, executorId);
  return { ...evidence, started: must(ledger.startSession(evidence.input)) };
}

const stop = (ledger: Ledger, runId: string) =>
  must(ledger.recordStopInstruction({ runId, requestId: id(), action: "session_stop", stopGeneration: 0, now: NOW, reason: "daily_rotation" }));

// 같은 실행기가 낸 인수와 그 세대의 규칙 확인을 적는다.
function handoverEvidence(ledger: Ledger, previous: { runId: string; runGeneration: number }, next: { runId: string }, sender = SESSION_EXECUTOR, marker = digest(`marker:${next.runId}`), permit = id()) {
  const takeover = takeoverInput(previous.runId, marker, permit);
  must(ledger.applyReceipt(takeover, { sender, runGeneration: previous.runGeneration }));
  const check = ruleCheckInput(marker, permit);
  must(ledger.applyRuleCheck(check, { sender }));
  return { takeover, check, marker, permit, input: startInput(next.runId, marker, check.reportId, takeover.receiptId) };
}

// 첫 세션을 열고 session_stop을 적은 뒤(stopping), 같은 실행기의 다음 실행 하나와 그 세대의 인수·규칙 확인을 받아 적는다.
function rotation(ledger: Ledger) {
  const first = firstSession(ledger);
  stop(ledger, first.run.runId);
  const next = must(ledger.admitRun(session())).run;
  return { first, next, ...handoverEvidence(ledger, first.run, next) };
}

const runs = (ledger: Ledger) => (ledger.listRuns() as { value: { runId: string; state: string; stopReceiptId: string | null }[] }).value.map((r) => [r.runId, r.state, r.stopReceiptId]);
const stateOf = (ledger: Ledger, runId: string) => (ledger.getRun(runId) as { value: { state: string } }).value.state;

// 거절이 아무것도 바꾸지 않았는지: 실행 줄(상태·종료 확인), 지금 세션, 세션 슬롯. 표의 줄 수는 시험 끝에 파일에서 본다(tables).
function refusedWithoutTrace(ledger: Ledger, input: StartSessionInput, reason: Refusal) {
  const before = { runs: runs(ledger), live: ledger.liveSession(), slot: ledger.slotFree("session") };
  expect(ledger.startSession(input)).toEqual({ ok: false, reason });
  expect({ runs: runs(ledger), live: ledger.liveSession(), slot: ledger.slotFree("session") }).toEqual(before);
}

function tables(path: string) {
  const raw = new Database(path);
  const n = (sql: string) => (raw.query(sql).get() as { n: number }).n;
  const out = {
    sessions: n("SELECT COUNT(*) AS n FROM sessions"),
    sessionStarts: n("SELECT COUNT(*) AS n FROM instructions WHERE action = 'session_start'"),
    permitUses: n("SELECT COUNT(*) AS n FROM start_permit_uses"),
    confirmedTakeovers: n("SELECT COUNT(*) AS n FROM session_takeovers WHERE confirmed_at IS NOT NULL OR rule_check_id IS NOT NULL OR next_run_id IS NOT NULL"),
    rotated: n("SELECT COUNT(*) AS n FROM sessions WHERE rotated_at IS NOT NULL"),
  };
  raw.close();
  return out;
}

test("첫 세션: 규칙 확인의 표식·허가로 열고 실행·허가 사용·세션 줄·session_start 지시를 한 번에 적는다", () => {
  const path = tempPath();
  const ledger = ready(open(path));
  expect(ledger.liveSession()).toEqual({ known: true, value: null });
  const { run, marker, permit, check, input, started } = firstSession(ledger);
  expect(started).toEqual({ ok: true, run: { ...run, state: "preparing", updatedAt: NOW }, credential: run.credential, issuedAt: NOW, session: { id: input.sessionId, generation: 1 } });
  expect(ledger.liveSession()).toEqual({ known: true, value: { sessionId: input.sessionId, generation: 1, runId: run.runId } });
  expect(ledger.slotFree("session")).toEqual({ known: true, value: false });
  ledger.close();
  const raw = new Database(path);
  expect(raw.query("SELECT session_id, run_id, start_seq, generation_marker_digest, takeover_receipt_id, rule_check_id, rotated_at FROM sessions").all()).toEqual([
    { session_id: input.sessionId, run_id: run.runId, start_seq: 1, generation_marker_digest: marker, takeover_receipt_id: null, rule_check_id: check.reportId, rotated_at: null },
  ]);
  expect(raw.query("SELECT start_permit_id, run_id, used_at FROM start_permit_uses").all()).toEqual([{ start_permit_id: permit, run_id: run.runId, used_at: NOW }]);
  expect(raw.query("SELECT request_id, run_id, action, stop_generation, issued_at FROM instructions").all()).toEqual([
    { request_id: input.requestId, run_id: run.runId, action: "session_start", stop_generation: 0, issued_at: NOW },
  ]);
  raw.close();
});

test("교체: 한 커밋에서 앞 실행을 그 인수로 끝내고 인수를 확정하며 다음 세션을 연다", () => {
  const path = tempPath();
  const ledger = ready(open(path));
  const r = rotation(ledger);
  const started = must(ledger.startSession(r.input));
  expect(started.session).toEqual({ id: r.input.sessionId, generation: 2 });
  expect(started.run).toMatchObject({ runId: r.next.runId, state: "preparing" });
  expect(ledger.getRun(r.first.run.runId)).toMatchObject({ value: { state: "finalized", stopReceiptId: r.takeover.receiptId } });
  expect(ledger.liveSession()).toEqual({ known: true, value: { sessionId: r.input.sessionId, generation: 2, runId: r.next.runId } });
  // 다시 낼 session_start는 다음 실행의 것 하나이고 그 본문은 소비한 인수·규칙 확인·새 표식을 싣는다. 끝난 앞 실행의 지시는 읽기에 없다.
  const read = ledger.unansweredInstructions();
  if (!read.known) throw new Error("답 없는 지시를 읽지 못함");
  expect(read.value.instructions.map((i) => [i.runId, i.action, i.rebuild])).toEqual([
    [
      r.next.runId,
      "session_start",
      {
        action: "session_start",
        profileRevision: r.next.profileRevision,
        policyRevision: r.next.policyRevision,
        generationMarkerDigest: r.marker,
        takeoverReceiptId: r.takeover.receiptId,
        ruleCheckId: r.check.reportId,
        handoffDigest: null,
        credential: r.next.credential,
      },
    ],
  ]);
  ledger.close();
  const raw = new Database(path);
  expect(raw.query("SELECT confirmed_at, rule_check_id, next_run_id FROM session_takeovers WHERE receipt_id = ?").get(r.takeover.receiptId)).toEqual({
    confirmed_at: NOW,
    rule_check_id: r.check.reportId,
    next_run_id: r.next.runId,
  });
  expect(raw.query("SELECT session_id, start_seq, takeover_receipt_id, rotated_at FROM sessions ORDER BY start_seq").all()).toEqual([
    { session_id: r.first.input.sessionId, start_seq: 1, takeover_receipt_id: null, rotated_at: NOW },
    { session_id: r.input.sessionId, start_seq: 2, takeover_receipt_id: r.takeover.receiptId, rotated_at: null },
  ]);
  expect(raw.query("SELECT start_permit_id FROM start_permit_uses WHERE run_id = ?").get(r.next.runId)).toEqual({ start_permit_id: r.permit });
  raw.close();
});

test("교체: 끊김으로 unknown_running이 된 앞 세션도 session_stop이 적혔으면 인수로 끝낸다", () => {
  const ledger = ready(open(tempPath()));
  const r = rotation(ledger);
  must(ledger.markLost(NOW));
  expect(stateOf(ledger, r.first.run.runId)).toBe("unknown_running");
  must(ledger.startSession(r.input));
  expect(stateOf(ledger, r.first.run.runId)).toBe("finalized");
});

test("거절: 공통 전제와 다음 실행의 후보", () => {
  const path = tempPath();
  const ledger = ready(open(path));
  const { run, input } = firstEvidence(ledger);
  refusedWithoutTrace(ledger, { ...input, stopGeneration: 1 }, "stop_generation_mismatch");
  refusedWithoutTrace(ledger, { ...input, runId: id() }, "unknown_run");
  // 같은 실행기·같은 실행 세대의 대기 세션 실행이 둘이면 어느 쪽도 시작하지 않는다.
  const twin = must(ledger.admitRun(session())).run;
  refusedWithoutTrace(ledger, input, "session_candidate_ambiguous");
  refusedWithoutTrace(ledger, { ...input, runId: twin.runId }, "session_candidate_ambiguous");
  ledger.close();
  expect(tables(path)).toEqual({ sessions: 0, sessionStarts: 0, permitUses: 0, confirmedTakeovers: 0, rotated: 0 });
  // 대기 실행이 하나로 줄고 다른 실행기의 대기 실행만 남으면 같은 증거로 시작한다.
  const reopened = ready(open(path));
  stop(reopened, twin.runId);
  must(reopened.admitRun(session({ executorId: OTHER })));
  expect(reopened.startSession(input)).toMatchObject({ ok: true, run: { runId: run.runId } });
});

test("거절: 규칙 확인이 없거나, 다른 실행기의 것이거나, rule_missing이다", () => {
  const ledger = ready(open(tempPath()));
  const { run, marker } = firstEvidence(ledger);
  const missing = ruleCheckInput(marker, id(), "rule_missing");
  must(ledger.applyRuleCheck(missing, { sender: SESSION_EXECUTOR }));
  const foreign = ruleCheckInput(marker, id());
  must(ledger.applyRuleCheck(foreign, { sender: OTHER }));
  refusedWithoutTrace(ledger, startInput(run.runId, marker, id()), "rule_check_unproven");
  refusedWithoutTrace(ledger, startInput(run.runId, marker, missing.reportId), "rule_check_unproven");
  refusedWithoutTrace(ledger, startInput(run.runId, marker, foreign.reportId), "rule_check_unproven");
});

test("거절: 첫 세션의 표식은 규칙 확인의 재시작 뒤 표식이고 그 허가가 있어야 한다", () => {
  const path = tempPath();
  const ledger = ready(open(path));
  const { run, marker } = firstEvidence(ledger);
  const noRestart = ruleCheckInput(null, id());
  const noPermit = ruleCheckInput(marker, null);
  for (const check of [noRestart, noPermit]) must(ledger.applyRuleCheck(check, { sender: SESSION_EXECUTOR }));
  refusedWithoutTrace(ledger, startInput(run.runId, marker, noRestart.reportId), "marker_mismatch");
  refusedWithoutTrace(ledger, startInput(run.runId, marker, noPermit.reportId), "marker_mismatch");
  const good = ruleCheckInput(marker, id());
  must(ledger.applyRuleCheck(good, { sender: SESSION_EXECUTOR }));
  refusedWithoutTrace(ledger, startInput(run.runId, digest("marker-other"), good.reportId), "marker_mismatch");
  ledger.close();
  expect(tables(path)).toEqual({ sessions: 0, sessionStarts: 0, permitUses: 0, confirmedTakeovers: 0, rotated: 0 });
});

test("거절: 끝나지 않은 세션이 있으면 인수 없이 열지 않고, 쓰인 세션 ID·허가는 다시 쓰지 않는다", () => {
  const path = tempPath();
  const ledger = ready(open(path));
  const first = firstSession(ledger);
  // 앞 세션이 preparing이든 stopping이든 끝나기 전에는 첫 세션 꼴로 열지 않는다.
  const second = firstEvidence(ledger);
  refusedWithoutTrace(ledger, second.input, "takeover_required");
  stop(ledger, first.run.runId);
  refusedWithoutTrace(ledger, second.input, "takeover_required");
  // 같은 세션 ID는 다른 실행이 다시 쓰지 못한다.
  const r = handoverEvidence(ledger, first.run, second.run);
  refusedWithoutTrace(ledger, { ...r.input, sessionId: first.input.sessionId }, "session_id_used");
  // 첫 세션에 쓴 허가를 실은 인수는 장부가 받아 적어도(받을 때는 교체 기록끼리만 본다) 시작에 쓰지 못한다.
  const reused = handoverEvidence(ledger, first.run, second.run, SESSION_EXECUTOR, digest("marker-reused"), first.permit);
  refusedWithoutTrace(ledger, reused.input, "permit_used");
  ledger.close();
  expect(tables(path)).toEqual({ sessions: 1, sessionStarts: 1, permitUses: 1, confirmedTakeovers: 0, rotated: 0 });
});

test("거절: 교체의 인수가 없거나, 표식이 맞지 않거나, 앞 세션이 아직 살아 있거나, 종료 지시가 없다", () => {
  const path = tempPath();
  const ledger = ready(open(path));
  const first = firstSession(ledger);
  const next = must(ledger.admitRun(session())).run;
  const r = handoverEvidence(ledger, first.run, next);
  refusedWithoutTrace(ledger, { ...r.input, takeoverReceiptId: id() }, "takeover_unknown");
  // preparing·running인 앞 세션은 session_stop을 먼저 적는다.
  refusedWithoutTrace(ledger, r.input, "previous_session_live");
  must(
    ledger.applyReceipt(
      { action: "receipt_started", receiptId: id(), runId: first.run.runId, instructionRequestId: first.input.requestId, bodyDigest: digest("started"), now: NOW },
      { sender: SESSION_EXECUTOR, runGeneration: first.run.runGeneration },
    ),
  );
  expect(stateOf(ledger, first.run.runId)).toBe("running");
  refusedWithoutTrace(ledger, r.input, "previous_session_live");
  // 끊김으로 unknown_running이 됐어도 session_stop이 적힌 적 없으면 소비하지 않는다.
  must(ledger.markLost(NOW));
  expect(stateOf(ledger, first.run.runId)).toBe("unknown_running");
  refusedWithoutTrace(ledger, r.input, "session_stop_missing");
  stop(ledger, first.run.runId);
  // 표식: 입력이 인수의 새 표식과 다르거나, 인수의 새 표식이 앞 세션 줄의 표식과 같으면 열지 않는다.
  refusedWithoutTrace(ledger, { ...r.input, generationMarkerDigest: digest("marker-other") }, "marker_mismatch");
  const same = handoverEvidence(ledger, first.run, next, SESSION_EXECUTOR, first.marker);
  refusedWithoutTrace(ledger, same.input, "marker_mismatch");
  ledger.close();
  expect(tables(path)).toEqual({ sessions: 1, sessionStarts: 1, permitUses: 1, confirmedTakeovers: 0, rotated: 0 });
  const reopened = ready(open(path));
  must(reopened.startSession(r.input));
});

test("다른 실행기의 인수: 받아 적어도 앞 세션을 끝내는 데 쓰지 않는다", () => {
  const path = tempPath();
  const ledger = ready(open(path));
  const first = firstSession(ledger);
  stop(ledger, first.run.runId);
  // 다른 실행기(다른 저장소)에 배정된 대기 실행과 그 실행기가 낸 인수·규칙 확인.
  const foreignRun = must(ledger.admitRun(session({ executorId: OTHER }))).run;
  const foreign = handoverEvidence(ledger, first.run, foreignRun, OTHER);
  refusedWithoutTrace(ledger, foreign.input, "takeover_other_executor");
  // 앞 실행의 실행기가 낸 인수도 다른 실행기의 대기 실행에는 쓰지 않는다.
  const own = takeoverInput(first.run.runId, digest("marker-own"), id());
  must(ledger.applyReceipt(own, { sender: SESSION_EXECUTOR, runGeneration: first.run.runGeneration }));
  refusedWithoutTrace(ledger, { ...foreign.input, generationMarkerDigest: own.newGenerationMarkerDigest, takeoverReceiptId: own.receiptId }, "takeover_other_executor");
  // 앞 실행과 다음 실행이 같은 실행기여도, 다른 실행기가 낸 인수로는 끝내지 않는다(그 실행기는 대기 실행이 있어 인수를 낼 수 있다).
  const next = must(ledger.admitRun(session())).run;
  const fromOther = takeoverInput(first.run.runId, digest("marker-from-other"), id());
  must(ledger.applyReceipt(fromOther, { sender: OTHER, runGeneration: first.run.runGeneration }));
  const check = ruleCheckInput(fromOther.newGenerationMarkerDigest, fromOther.startPermitId);
  must(ledger.applyRuleCheck(check, { sender: SESSION_EXECUTOR }));
  refusedWithoutTrace(ledger, startInput(next.runId, fromOther.newGenerationMarkerDigest, check.reportId, fromOther.receiptId), "takeover_other_executor");
  expect(stateOf(ledger, first.run.runId)).toBe("stopping");
  ledger.close();
  expect(tables(path)).toEqual({ sessions: 1, sessionStarts: 1, permitUses: 1, confirmedTakeovers: 0, rotated: 0 });
});

test("인수 한 번: 확정한 인수와 같은 앞 세션의 두 번째 인수는 다음 시작에 쓰지 못한다", () => {
  const path = tempPath();
  const ledger = ready(open(path));
  const r = rotation(ledger);
  // 같은 실행기가 같은 앞 세션에 낸 두 번째 인수(다른 표식·허가).
  const extra = takeoverInput(r.first.run.runId, digest("marker-extra"), id());
  must(ledger.applyReceipt(extra, { sender: SESSION_EXECUTOR, runGeneration: r.first.run.runGeneration }));
  must(ledger.startSession(r.input));
  const later = must(ledger.admitRun(session())).run;
  const check = ruleCheckInput(extra.newGenerationMarkerDigest, extra.startPermitId);
  must(ledger.applyRuleCheck(check, { sender: SESSION_EXECUTOR }));
  refusedWithoutTrace(ledger, startInput(later.runId, extra.newGenerationMarkerDigest, check.reportId, extra.receiptId), "takeover_not_latest");
  refusedWithoutTrace(ledger, startInput(later.runId, r.marker, check.reportId, r.takeover.receiptId), "takeover_used");
  // 이미 시작한 실행을 같은 증거로 다시 부르면 시작하지 않는다.
  refusedWithoutTrace(ledger, r.input, "transition_denied");
  ledger.close();
  expect(tables(path)).toEqual({ sessions: 2, sessionStarts: 2, permitUses: 2, confirmedTakeovers: 1, rotated: 1 });
});

test("끊김: 커밋 전에 끊기면 흔적이 없고, 다시 연 장부에서 같은 증거로 한 번 시작한다", () => {
  const path = tempPath();
  let armed = false;
  let ledger = ready(open(path, { faults: { at: (point: string) => { if (armed && point === "start_session:before_commit") throw new Error("끊김"); } } }));
  const r = rotation(ledger);
  const before = runs(ledger);
  armed = true;
  expect(ledger.startSession(r.input)).toEqual({ ok: false, reason: "ledger_unwritable" });
  ledger.close();
  expect(tables(path)).toEqual({ sessions: 1, sessionStarts: 1, permitUses: 1, confirmedTakeovers: 0, rotated: 0 });
  ledger = ready(open(path));
  expect(runs(ledger)).toEqual(before);
  expect(ledger.liveSession()).toEqual({ known: true, value: null });
  must(ledger.startSession(r.input));
  // 다시 열어도 연 세션은 그대로다.
  ledger.close();
  ledger = ready(open(path));
  expect(ledger.liveSession()).toEqual({ known: true, value: { sessionId: r.input.sessionId, generation: 2, runId: r.next.runId } });
  expect(stateOf(ledger, r.first.run.runId)).toBe("finalized");
});

test("liveSession: 최신 세션의 실행이 preparing·running일 때만 내고, stopping·unknown_running·읽기 실패·닫힘에서는 내지 않는다", () => {
  const path = tempPath();
  let failRead = false;
  const ledger = ready(open(path, { faults: { at: (point: string) => { if (failRead && point === "read") throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" }); } } }));
  expect(ledger.liveSession()).toEqual({ known: true, value: null });
  const first = firstSession(ledger);
  const live = { known: true as const, value: { sessionId: first.input.sessionId, generation: 1, runId: first.run.runId } };
  expect(ledger.liveSession()).toEqual(live);
  must(
    ledger.applyReceipt(
      { action: "receipt_started", receiptId: id(), runId: first.run.runId, instructionRequestId: first.input.requestId, bodyDigest: digest("started"), now: NOW },
      { sender: SESSION_EXECUTOR, runGeneration: first.run.runGeneration },
    ),
  );
  expect(ledger.liveSession()).toEqual(live);
  must(ledger.markLost(NOW));
  expect(stateOf(ledger, first.run.runId)).toBe("unknown_running");
  expect(ledger.liveSession()).toEqual({ known: true, value: null });
  stop(ledger, first.run.runId);
  expect(stateOf(ledger, first.run.runId)).toBe("stopping");
  expect(ledger.liveSession()).toEqual({ known: true, value: null });
  failRead = true;
  expect(ledger.liveSession()).toMatchObject({ known: false });
  ledger.close();
  expect(ledger.liveSession()).toEqual({ known: false, reason: "closed" });
});
