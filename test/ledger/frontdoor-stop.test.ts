// 판 14의 현관 정지 준비·확정: 준비 칸 하나에 정지 준비를 적고 새 일을 닫는 연산(applyFrontDoorStopPrepare)과 정지를 적고 칸을 비우는
// 연산(applyFrontDoorStopCommit). 둘 다 받은 효과 줄 기록 → 적용 → 확정을 한 트랜잭션으로 하고, 정지에는 거절 결과가 없어 재검사에
// 걸리면 아무 줄도 남기지 않는다. ID·digest·시각은 이 시험이 지어낸 값이다.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { type FrontDoorStopCommitInput, type FrontDoorStopPrepareInput, type Ledger, LedgerInputError, loadMigrations } from "../../src/ledger/index.ts";
import { jobStatusFrom, ledgerAnswers } from "../../src/supervisor/frontdoor/answers.ts";
import { ledgerAuthority } from "../../src/supervisor/frontdoor/effects.ts";
import { digest, grant, id, must, NOW, open, ready, tempPath, worker } from "./helpers.ts";

const HOUR = 3_600_000;

const prepare = (stopGeneration: number, overrides: Partial<FrontDoorStopPrepareInput> = {}): FrontDoorStopPrepareInput => {
  const jobId = id();
  return { sender: "front-door", jobId, requestDigest: digest(`stop_prepare ${jobId}`), stopGeneration, now: NOW + 1, ...overrides };
};
const commit = (stopGeneration: number, overrides: Partial<FrontDoorStopCommitInput> = {}): FrontDoorStopCommitInput => {
  const jobId = id();
  return { sender: "front-door", jobId, requestDigest: digest(`stop_commit ${jobId}`), stopGeneration, now: NOW + 2, ...overrides };
};
const refOf = (j: { jobId: string; requestDigest: string }, action: string) => ({ job_id: j.jobId, action, request_digest: j.requestDigest });
const received = (ledger: Ledger, jobId: string) => ledger.frontDoorJob({ sender: "front-door", jobId });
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
const input = () => ({ requestId: id(), source: "admin", sourceRef: { ref: `source-store/${id()}`, expiresAt: NOW + HOUR }, receivedAt: NOW });

// 정지 세대 7(정지 아님)에서 접수가 열린 장부.
function atSeven(path = tempPath(), options = {}): Ledger {
  const ledger = open(path, options);
  must(ledger.applyStop({ generation: 7, stopped: false, now: NOW }));
  expect(grant(ledger)).toBe(true);
  return ledger;
}

test("정지 준비: 건너뛴 세대(지금 7, 준비 9)를 받아 칸에 적고 prepared로 확정하며 접수를 닫는다. 정지 세대는 아직 오르지 않는다", () => {
  const ledger = atSeven();
  const p = prepare(9);
  const applied = must(ledger.applyFrontDoorStopPrepare(p));
  expect(applied).toEqual({
    ok: true,
    outcome: "applied",
    job: { sender: "front-door", jobId: p.jobId, action: "stop_prepare", requestDigest: p.requestDigest, state: "confirmed", outcome: "prepared", executionGeneration: null, receivedAt: NOW + 1, updatedAt: NOW + 1 },
  });
  expect(slot(ledger)).toEqual({ kind: "stop", stopGeneration: 9, executionGeneration: null, sender: "front-door", jobId: p.jobId, preparedAt: NOW + 1 });
  expect(stopOf(ledger)).toMatchObject({ generation: 7, stopped: false });
  expect(ledger.intakeOpen()).toBe(false);
  expect(jobStatusFrom(applied.job, refOf(p, "stop_prepare"))).toEqual({ state: "confirmed", result: { outcome: "prepared" } });
  // 같은 본문의 재전달은 기록된 결과이고 다시 적용하지 않는다.
  expect(must(ledger.applyFrontDoorStopPrepare({ ...p, now: NOW + 50 }))).toEqual({ ok: true, outcome: "existing", job: applied.job });
  // 같은 job_id의 다른 본문은 conflict이고 칸은 그대로다.
  expect(must(ledger.applyFrontDoorStopPrepare({ ...p, requestDigest: digest("other"), stopGeneration: 12 }))).toEqual({ ok: true, outcome: "conflict", job: applied.job });
  expect(slot(ledger)?.stopGeneration).toBe(9);
});

test("정지 준비 뒤의 새 일: 시작 쓰기는 stop_preparing으로 거절되고, 현관 입력은 refused로 확정되며, 다시 낸 허가도 나지 않는다", () => {
  const ledger = atSeven();
  must(ledger.applyFrontDoorStopPrepare(prepare(9)));
  expect(ledger.enqueueInput(input())).toEqual({ ok: false, reason: "stop_preparing" });
  expect(ledger.admitRun(worker())).toEqual({ ok: false, reason: "stop_preparing" });
  expect(ledger.recordPublication({ frontJobId: id(), candidateDigest: digest("c"), runId: null, now: NOW })).toEqual({ ok: false, reason: "stop_preparing" });
  const late = must(
    ledger.applyFrontDoorInput({ sender: "front-door", jobId: id(), requestDigest: digest("input"), stopGeneration: 7, source: "admin", sourceRef: { ref: `source-store/${id()}`, digest: digest("source"), expiresAt: NOW + HOUR }, now: NOW + 3 }),
  );
  expect(late.job.outcome).toBe("refused");
  expect(grant(ledger)).toBe(false);
  expect(ledger.intakeOpen()).toBe(false);
  // 종료 쪽 쓰기는 막지 않는다.
  expect(ledger.setPause(NOW + HOUR)).toEqual({ ok: true });
});

test("정지 준비의 세대: 같은 번호의 다른 작업과 더 큰 번호는 받고, 받아 둔 준비보다 낮거나 지금 세대 이하인 준비는 적용하지 않는다(줄 없음)", () => {
  const ledger = atSeven();
  const nine = prepare(9);
  must(ledger.applyFrontDoorStopPrepare(nine));
  // 같은 번호의 다른 작업: prepared로 확정하고 칸(처음 준비한 작업)은 그대로다.
  const again = prepare(9);
  expect(must(ledger.applyFrontDoorStopPrepare(again)).job.outcome).toBe("prepared");
  expect(slot(ledger)).toMatchObject({ stopGeneration: 9, jobId: nine.jobId });
  for (const [late, reason] of [
    [prepare(8), "stop_generation_lower"],
    [prepare(7), "stop_generation_mismatch"],
    [prepare(3), "stop_generation_mismatch"],
  ] as const) {
    expect(ledger.applyFrontDoorStopPrepare(late)).toEqual({ ok: false, reason });
    expect(received(ledger, late.jobId)).toEqual({ known: true, value: null });
    expect(ledgerAnswers(ledger).jobStatus(refOf(late, "stop_prepare"))).toEqual({ state: "unknown" });
  }
  const eleven = prepare(11);
  must(ledger.applyFrontDoorStopPrepare(eleven));
  expect(slot(ledger)).toMatchObject({ kind: "stop", stopGeneration: 11, jobId: eleven.jobId });
  // 거절은 장부 고장이 아니다.
  expect(ledger.health()).toEqual({ writable: true });
});

test("정지 확정: 받아 둔 정지 준비 G에 묶여 정지 세대를 G로 올려 정지로 적고 칸을 비운 뒤 stopped로 확정한다. 재전달은 기록된 결과다", () => {
  const ledger = atSeven();
  must(ledger.applyFrontDoorStopPrepare(prepare(9)));
  const c = commit(9);
  const applied = must(ledger.applyFrontDoorStopCommit(c));
  expect(applied.job).toMatchObject({ action: "stop_commit", state: "confirmed", outcome: "stopped", executionGeneration: null });
  expect(stopOf(ledger)).toEqual({ generation: 9, stopped: true, phase: "none", updatedAt: NOW + 2 });
  expect(slot(ledger)).toBeNull();
  expect(jobStatusFrom(applied.job, refOf(c, "stop_commit"))).toEqual({ state: "confirmed", result: { outcome: "stopped" } });
  expect(must(ledger.applyFrontDoorStopCommit({ ...c, now: NOW + 60 }))).toEqual({ ok: true, outcome: "existing", job: applied.job });
  // 정지 뒤 새 일은 stopped다.
  expect(ledger.enqueueInput(input())).toEqual({ ok: false, reason: "stopped" });
  // 비운 칸 뒤의 다음 정지 준비는 지금(9)보다 커야 한다.
  expect(ledger.applyFrontDoorStopPrepare(prepare(9))).toEqual({ ok: false, reason: "stop_generation_mismatch" });
  expect(must(ledger.applyFrontDoorStopPrepare(prepare(10))).job.outcome).toBe("prepared");
});

test("정지 확정의 재검사: 준비가 없거나 다른 세대의 준비이거나 정지 기록이 없으면 적용하지 않는다(거절 결과 없음: 줄도 정지도 그대로)", () => {
  const none = atSeven();
  const bare = commit(8);
  expect(none.applyFrontDoorStopCommit(bare)).toEqual({ ok: false, reason: "stop_generation_mismatch" });
  expect(received(none, bare.jobId)).toEqual({ known: true, value: null });
  expect(stopOf(none)).toMatchObject({ generation: 7, stopped: false });
  must(none.applyFrontDoorStopPrepare(prepare(9)));
  for (const other of [commit(8), commit(10), commit(7)]) {
    expect(none.applyFrontDoorStopCommit(other)).toEqual({ ok: false, reason: "stop_generation_mismatch" });
    expect(received(none, other.jobId)).toEqual({ known: true, value: null });
  }
  expect(stopOf(none)).toMatchObject({ generation: 7, stopped: false });
  expect(slot(none)).toMatchObject({ stopGeneration: 9 });
  const unknown = open(tempPath());
  expect(unknown.applyFrontDoorStopPrepare(prepare(1))).toEqual({ ok: false, reason: "stop_unknown" });
  expect(unknown.applyFrontDoorStopCommit(commit(1))).toEqual({ ok: false, reason: "stop_unknown" });
  expect(slot(unknown)).toBeNull();
});

test("낡은 준비 칸: 정지 기록이 다른 길(applyStop·복원 1단계의 mergeStop)로 준비 세대 이상이 되면 칸은 읽기에서 null이고, 그 세대의 늦은 확정은 적용하지 않으며 새 일을 막지 않는다", () => {
  const ledger = atSeven();
  must(ledger.applyFrontDoorStopPrepare(prepare(9)));
  must(ledger.mergeStop({ generation: 9, stopped: false }, NOW + 3));
  expect(slot(ledger)).toBeNull();
  const late = commit(9);
  expect(ledger.applyFrontDoorStopCommit(late)).toEqual({ ok: false, reason: "stop_generation_mismatch" });
  expect(received(ledger, late.jobId)).toEqual({ known: true, value: null });
  expect(stopOf(ledger)).toMatchObject({ generation: 9, stopped: false });
  // 낡은 칸은 새 일을 막지 않는다: 다시 낸 허가가 나고 시작 쓰기가 된다.
  expect(grant(ledger)).toBe(true);
  expect(must(ledger.enqueueInput(input())).created).toBe(true);
  // 낡은 칸 뒤의 새 준비는 지금보다 커야 하고 칸을 바꾼다.
  must(ledger.applyFrontDoorStopPrepare(prepare(10)));
  expect(slot(ledger)).toMatchObject({ stopGeneration: 10 });
});

test("정지는 앞 정지를 포함한다: 이미 정지(7)인 장부도 더 큰 세대의 준비·확정을 받는다", () => {
  const ledger = open(tempPath());
  must(ledger.applyStop({ generation: 7, stopped: true, now: NOW }));
  must(ledger.applyFrontDoorStopPrepare(prepare(8)));
  expect(slot(ledger)).toMatchObject({ kind: "stop", stopGeneration: 8 });
  must(ledger.applyFrontDoorStopCommit(commit(8)));
  expect(stopOf(ledger)).toMatchObject({ generation: 8, stopped: true });
  expect(slot(ledger)).toBeNull();
});

test("고장 주입: 정지 준비가 커밋 전에 실패하면 칸·받은 효과 줄이 함께 없고(허가는 장부 실패로 버려짐), 다시 연 장부에서 같은 재전달이 처음처럼 처리된다", () => {
  const path = tempPath();
  let armed = true;
  const faults = { at: (point: string) => { if (armed && point === "frontdoor_stop_prepare:before_commit") throw new Error("injected"); } };
  const ledger = atSeven(path, { faults });
  const p = prepare(9);
  expect(ledger.applyFrontDoorStopPrepare(p)).toEqual({ ok: false, reason: "ledger_unwritable" });
  expect(received(ledger, p.jobId)).toEqual({ known: true, value: null });
  expect(slot(ledger)).toBeNull();
  expect(ledgerAnswers(ledger).jobStatus(refOf(p, "stop_prepare"))).toEqual({ state: "unknown" });
  expect(ledger.intakeOpen()).toBe(false);
  ledger.close();
  armed = false;
  const reopened = open(path);
  expect(slot(reopened)).toBeNull();
  expect(must(reopened.applyFrontDoorStopPrepare(p))).toMatchObject({ outcome: "applied", job: { outcome: "prepared" } });
  expect(slot(reopened)).toMatchObject({ stopGeneration: 9, jobId: p.jobId });
});

test("고장 주입: 정지 확정이 커밋 전에 실패하면 정지 기록·칸·받은 효과 줄이 모두 그대로이고, 다시 연 장부에서 같은 재전달이 처음처럼 처리된다", () => {
  const path = tempPath();
  let armed = true;
  const faults = { at: (point: string) => { if (armed && point === "frontdoor_stop_commit:before_commit") throw new Error("injected"); } };
  const ledger = atSeven(path, { faults });
  const p = prepare(9);
  must(ledger.applyFrontDoorStopPrepare(p));
  const c = commit(9);
  expect(ledger.applyFrontDoorStopCommit(c)).toEqual({ ok: false, reason: "ledger_unwritable" });
  expect(received(ledger, c.jobId)).toEqual({ known: true, value: null });
  ledger.close();
  armed = false;
  const reopened = open(path);
  expect(stopOf(reopened)).toMatchObject({ generation: 7, stopped: false });
  expect(slot(reopened)).toMatchObject({ kind: "stop", stopGeneration: 9, jobId: p.jobId });
  expect(received(reopened, c.jobId)).toEqual({ known: true, value: null });
  expect(must(reopened.applyFrontDoorStopCommit(c))).toMatchObject({ outcome: "applied", job: { outcome: "stopped" } });
  expect(stopOf(reopened)).toMatchObject({ generation: 9, stopped: true });
  expect(slot(reopened)).toBeNull();
});

test("고장 난 장부(다시 열기 전): 정지 준비·확정은 닫는 쪽 쓰기라 그대로 적용한다", () => {
  let armed = false;
  const ledger = atSeven(tempPath(), { faults: { at: (point: string) => { if (armed && point === "pause:before_commit") throw new Error("injected"); } } });
  armed = true;
  expect(ledger.setPause(NOW + 1)).toEqual({ ok: false, reason: "ledger_unwritable" });
  expect(ledger.health().writable).toBe(false);
  expect(must(ledger.applyFrontDoorStopPrepare(prepare(9))).job.outcome).toBe("prepared");
  expect(must(ledger.applyFrontDoorStopCommit(commit(9))).job.outcome).toBe("stopped");
  expect(stopOf(ledger)).toMatchObject({ generation: 9, stopped: true });
});

test("재시작: 다시 연 장부에도 준비 칸이 남아 읽기에 나오고 허가가 나지 않는다. 확정 뒤에는 칸이 비어 있다", () => {
  const path = tempPath();
  const ledger = atSeven(path);
  const p = prepare(9);
  must(ledger.applyFrontDoorStopPrepare(p));
  ledger.close();
  const reopened = open(path);
  expect(slot(reopened)).toEqual({ kind: "stop", stopGeneration: 9, executionGeneration: null, sender: "front-door", jobId: p.jobId, preparedAt: NOW + 1 });
  expect(grant(reopened)).toBe(false);
  expect(reopened.enqueueInput(input())).toEqual({ ok: false, reason: "stop_preparing" });
  must(reopened.applyFrontDoorStopCommit(commit(9)));
  reopened.close();
  // 확정은 칸을 비운다(cleared_at). 비우지 않아도 낡은 칸이라 읽기는 null이므로 줄을 직접 본다.
  const raw = new Database(path, { readonly: true });
  try {
    expect(raw.query("SELECT kind, stop_generation, job_id, cleared_at FROM frontdoor_prepared").all()).toEqual([{ kind: "stop", stop_generation: 9, job_id: p.jobId, cleared_at: NOW + 2 }]);
  } finally {
    raw.close();
  }
  expect(slot(open(path))).toBeNull();
});

test("정지 연산의 입력: 꼴이 틀리면 트랜잭션을 열기 전에 LedgerInputError이고, 판 14 전의 장부는 transition_denied, 준비 칸은 없음으로 읽는다", () => {
  const ledger = ready(open(tempPath()));
  for (const bad of [
    prepare(1, { sender: "supervisor" }),
    prepare(1, { jobId: id().toUpperCase() }),
    prepare(1, { requestDigest: "x" }),
    prepare(-1),
    prepare(1.5),
    { ...prepare(1), reason: "글" },
  ]) {
    expect(() => ledger.applyFrontDoorStopPrepare(bad as FrontDoorStopPrepareInput)).toThrow(LedgerInputError);
    expect(() => ledger.applyFrontDoorStopCommit(bad as FrontDoorStopCommitInput)).toThrow(LedgerInputError);
  }
  expect(slot(ledger)).toBeNull();
  const version = loadMigrations().findIndex((m) => m.name === "0014-frontdoor-prepared.sql");
  const old = ready(open(tempPath(), { migrations: loadMigrations().slice(0, version) }));
  expect(old.applyFrontDoorStopPrepare(prepare(1))).toEqual({ ok: false, reason: "transition_denied" });
  expect(old.applyFrontDoorStopCommit(commit(1))).toEqual({ ok: false, reason: "transition_denied" });
  expect(old.frontDoorPrepared()).toEqual({ known: true, value: null });
  expect(old.intakeOpen()).toBe(true);
});

test("풀기 준비 칸(판 14의 꼴, 원 SQL로 연 칸): 지금 세대와 같고 정지 중일 때만 준비로 읽고, 새 일 막기(stop_preparing)에 들지 않으며, 더 큰 정지 준비가 덮는다", () => {
  const path = tempPath();
  const first = open(path);
  must(first.applyStop({ generation: 9, stopped: true, now: NOW }));
  first.close();
  const job = id();
  const db = new Database(path);
  try {
    db.query("INSERT INTO frontdoor_received_jobs (sender, job_id, action, request_digest, state, received_at, updated_at) VALUES ('front-door', ?, 'release_prepare', ?, 'pending', ?, ?)").run(job, digest("release"), NOW, NOW);
    db.query("INSERT INTO frontdoor_prepared (id, kind, stop_generation, execution_generation, sender, job_id, prepared_at) VALUES (1, 'release', 9, 2, 'front-door', ?, ?)").run(job, NOW);
  } finally {
    db.close();
  }
  const ledger = open(path);
  expect(slot(ledger)).toEqual({ kind: "release", stopGeneration: 9, executionGeneration: 2, sender: "front-door", jobId: job, preparedAt: NOW });
  expect(ledgerAuthority(ledger, { intakeOpen: () => false, stopGeneration: () => 9 })().generations.stop).toEqual({ known: true, current: 9, prepared: 9 });
  expect(ledgerAuthority(ledger, { intakeOpen: () => false, stopGeneration: () => 8 })().generations.stop).toEqual({ known: true, current: 8, prepared: null });
  // 정지 중이라 새 일은 stopped다(풀기 준비는 정지 준비가 아니다).
  expect(ledger.enqueueInput(input())).toEqual({ ok: false, reason: "stopped" });
  // 풀기 준비만 받아 둔 칸에 온 같은 번호의 정지 확정은 적용하지 않는다(계약도 prepared_newer로 거절한다).
  const crossed = commit(9);
  expect(ledger.applyFrontDoorStopCommit(crossed)).toEqual({ ok: false, reason: "stop_generation_mismatch" });
  expect(received(ledger, crossed.jobId)).toEqual({ known: true, value: null });
  // 같은 세대의 정지 준비는 받지 않고(지금 세대 이하), 더 큰 정지 준비는 칸을 덮는다(정지가 이긴다).
  expect(ledger.applyFrontDoorStopPrepare(prepare(9))).toEqual({ ok: false, reason: "stop_generation_mismatch" });
  must(ledger.applyFrontDoorStopPrepare(prepare(10)));
  expect(slot(ledger)).toMatchObject({ kind: "stop", stopGeneration: 10, executionGeneration: null });
  ledger.close();
  // 정지가 아닌 같은 세대의 풀기 준비 칸은 낡은 칸이다.
  const other = tempPath();
  const fresh = open(other);
  must(fresh.applyStop({ generation: 9, stopped: false, now: NOW }));
  fresh.close();
  const raw = new Database(other);
  try {
    raw.query("INSERT INTO frontdoor_received_jobs (sender, job_id, action, request_digest, state, received_at, updated_at) VALUES ('front-door', ?, 'release_prepare', ?, 'pending', ?, ?)").run(job, digest("release"), NOW, NOW);
    raw.query("INSERT INTO frontdoor_prepared (id, kind, stop_generation, execution_generation, sender, job_id, prepared_at) VALUES (1, 'release', 9, 2, 'front-door', ?, ?)").run(job, NOW);
  } finally {
    raw.close();
  }
  expect(slot(open(other))).toBeNull();
});
