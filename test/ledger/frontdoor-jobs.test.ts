// 판 11의 현관 작업 기록: 받은 효과(현관, job_id → 동작·request_digest·결과)와 보낸 효과의 원 요청 digest.
// 쓰기·읽기의 규칙, 트리거가 막는 직접 SQL, 계약(v2)의 동작·확정 결과 꼴과 장부 목록의 대조를 본다. ID·digest·시각은 이 시험이 지어낸 값이다.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FRONTDOOR_CONTRACT } from "../../src/contract/v2/index.ts";
import {
  FRONTDOOR_RECEIVED_ACTIONS,
  FRONTDOOR_RECEIVED_OUTCOMES,
  FRONTDOOR_SENT_ACTIONS,
  type FrontDoorInputCancelInput,
  type FrontDoorInputSubmitInput,
  type FrontDoorReceivedJobInput,
  type Ledger,
  LedgerInputError,
  loadMigrations,
  MIGRATIONS_DIR,
} from "../../src/ledger/index.ts";
import { jobStatusFrom, ledgerAnswers } from "../../src/supervisor/frontdoor/answers.ts";
import { digest, grant, id, must, NOW, open, ready, sendOutput, tempPath } from "./helpers.ts";

const job = (overrides: Partial<FrontDoorReceivedJobInput> = {}): FrontDoorReceivedJobInput => ({
  sender: "front-door",
  jobId: id(),
  action: "stop_prepare",
  requestDigest: digest("stop_prepare body"),
  now: NOW,
  ...overrides,
});

const settle = (ledger: Ledger, j: FrontDoorReceivedJobInput, outcome: string, executionGeneration: number | null = null, now = NOW + 1) =>
  ledger.settleFrontDoorJob({ sender: j.sender, jobId: j.jobId, action: j.action, requestDigest: j.requestDigest, outcome, executionGeneration, now });

function raw(path: string, run: (db: Database) => void): void {
  const db = new Database(path);
  try {
    run(db);
  } finally {
    db.close();
  }
}

test("받은 효과: 처음은 created(pending), 같은 동작·digest는 existing, 다른 동작이나 digest는 conflict이고 기존 줄은 그대로다", () => {
  const ledger = open(tempPath());
  const first = job();
  const created = must(ledger.recordFrontDoorJob(first));
  expect(created.outcome).toBe("created");
  expect(created.job).toEqual({
    sender: "front-door",
    jobId: first.jobId,
    action: "stop_prepare",
    requestDigest: first.requestDigest,
    state: "pending",
    outcome: null,
    executionGeneration: null,
    receivedAt: NOW,
    updatedAt: NOW,
  });
  expect(must(ledger.recordFrontDoorJob({ ...first, now: NOW + 5 }))).toEqual({ ok: true, outcome: "existing", job: created.job });
  expect(must(ledger.recordFrontDoorJob({ ...first, requestDigest: digest("other body") }))).toEqual({ ok: true, outcome: "conflict", job: created.job });
  expect(must(ledger.recordFrontDoorJob({ ...first, action: "stop_commit" }))).toEqual({ ok: true, outcome: "conflict", job: created.job });
  expect(ledger.frontDoorJob({ sender: "front-door", jobId: first.jobId })).toEqual({ known: true, value: created.job });
  expect(ledger.frontDoorJob({ sender: "front-door", jobId: id() })).toEqual({ known: true, value: null });
});

test("받은 효과는 접수가 닫혀도(정지 기록 없음·허가 없음) 적는다: 정지·취소는 닫힌 접수에서 받는 효과다", () => {
  const ledger = open(tempPath());
  expect(ledger.intakeOpen()).toBe(false);
  expect(must(ledger.recordFrontDoorJob(job({ action: "input_cancel" }))).outcome).toBe("created");
});

test("확정: pending만 settled로 바꾸고, 같은 결과의 재기록은 existing, 다른 결과·다른 식별은 conflict, 없는 작업은 unknown_instruction이다", () => {
  const ledger = open(tempPath());
  const j = job({ action: "release_prepare", requestDigest: digest("release_prepare body") });
  must(ledger.recordFrontDoorJob(j));
  const settled = must(settle(ledger, j, "prepared", 4));
  expect(settled.outcome).toBe("settled");
  expect(settled.job).toMatchObject({ state: "confirmed", outcome: "prepared", executionGeneration: 4, receivedAt: NOW, updatedAt: NOW + 1 });
  expect(must(settle(ledger, j, "prepared", 4, NOW + 9))).toEqual({ ok: true, outcome: "existing", job: settled.job });
  expect(must(settle(ledger, j, "prepared", 5))).toEqual({ ok: true, outcome: "conflict", job: settled.job });
  expect(must(settle(ledger, j, "refused"))).toEqual({ ok: true, outcome: "conflict", job: settled.job });
  expect(must(settle(ledger, { ...j, requestDigest: digest("other") }, "refused"))).toEqual({ ok: true, outcome: "conflict", job: settled.job });
  expect(settle(ledger, job(), "prepared")).toEqual({ ok: false, reason: "unknown_instruction" });
  // 다른 식별의 pending은 확정하지 않는다.
  const pending = job({ action: "input_submit" });
  const recorded = must(ledger.recordFrontDoorJob(pending)).job;
  expect(must(settle(ledger, { ...pending, requestDigest: digest("other") }, "queued"))).toEqual({ ok: true, outcome: "conflict", job: recorded });
  expect(ledger.frontDoorJob({ sender: "front-door", jobId: pending.jobId })).toEqual({ known: true, value: recorded });
});

test("확정의 입력: 동작 밖의 결과, 결과와 맞지 않는 실행 세대(풀기 준비의 prepared만 2 이상), 모르는 당사자·칸은 LedgerInputError다", () => {
  const ledger = open(tempPath());
  const j = job({ action: "release_prepare" });
  must(ledger.recordFrontDoorJob(j));
  for (const [outcome, generation] of [
    ["stopped", null],
    ["prepared", null],
    ["prepared", 1],
    ["prepared", 2.5],
    ["refused", 3],
  ] as const) {
    expect(() => settle(ledger, j, outcome, generation as number | null)).toThrow(LedgerInputError);
  }
  expect(() => ledger.recordFrontDoorJob(job({ sender: "supervisor" }))).toThrow(LedgerInputError);
  expect(() => ledger.recordFrontDoorJob(job({ action: "reply_candidate" }))).toThrow(LedgerInputError);
  expect(() => ledger.recordFrontDoorJob(job({ jobId: id().toUpperCase() }))).toThrow(LedgerInputError);
  expect(() => ledger.recordFrontDoorJob({ ...job(), result: "글" } as never)).toThrow(LedgerInputError);
  expect(ledger.frontDoorJob({ sender: "front-door", jobId: j.jobId })).toMatchObject({ known: true, value: { state: "pending" } });
});

test("보낸 효과(판 15 전의 쓰기): 접수 허가가 있어야 적고(start), created·existing·conflict는 받은 효과와 같은 규칙이다. 판 15의 장부에서는 transition_denied다", () => {
  const outputs = loadMigrations().findIndex((m) => m.name === "0015-frontdoor-outputs.sql") + 1;
  const current = ready(open(tempPath()));
  expect(current.recordFrontDoorSentJob({ recipient: "front-door", jobId: id(), action: "reply_candidate", requestDigest: digest("reply"), now: NOW })).toEqual({ ok: false, reason: "transition_denied" });
  const ledger = open(tempPath(), { migrations: loadMigrations().slice(0, outputs - 1) });
  const sent = { recipient: "front-door", jobId: id(), action: "publication_candidate", requestDigest: digest("publication body"), now: NOW };
  expect(ledger.recordFrontDoorSentJob(sent)).toEqual({ ok: false, reason: "stop_unknown" });
  must(ledger.applyStop({ generation: 0, stopped: false, now: NOW }));
  expect(ledger.recordFrontDoorSentJob(sent)).toEqual({ ok: false, reason: "intake_closed" });
  ready(ledger);
  const created = must(ledger.recordFrontDoorSentJob(sent));
  expect(created).toEqual({ ok: true, outcome: "created", job: { recipient: "front-door", jobId: sent.jobId, action: "publication_candidate", requestDigest: sent.requestDigest, recordedAt: NOW } });
  expect(must(ledger.recordFrontDoorSentJob({ ...sent, now: NOW + 1 })).outcome).toBe("existing");
  expect(must(ledger.recordFrontDoorSentJob({ ...sent, requestDigest: digest("other") }))).toEqual({ ok: true, outcome: "conflict", job: created.job });
  expect(must(ledger.recordFrontDoorSentJob({ ...sent, action: "reply_candidate" })).outcome).toBe("conflict");
  expect(ledger.frontDoorSentJob({ recipient: "front-door", jobId: sent.jobId })).toEqual({ known: true, value: created.job });
  expect(ledger.frontDoorSentJob({ recipient: "front-door", jobId: id() })).toEqual({ known: true, value: null });
  expect(() => ledger.recordFrontDoorSentJob({ ...sent, jobId: id(), action: "stop_prepare" })).toThrow(LedgerInputError);
});

test("트리거: 직접 SQL로도 식별을 바꾸거나, 확정을 고치거나, 지우거나, 같은 키로 덮을 수 없다(두 표 모두)", () => {
  const path = tempPath();
  const ledger = ready(open(path));
  const j = job();
  must(ledger.recordFrontDoorJob(j));
  const confirmed = job({ action: "stop_commit" });
  must(ledger.recordFrontDoorJob(confirmed));
  must(settle(ledger, confirmed, "stopped"));
  const sentId = sendOutput(ledger, "progress_update").job.jobId;
  ledger.close();
  raw(path, (db) => {
    const denied = [
      ["UPDATE frontdoor_received_jobs SET request_digest = ? WHERE job_id = ?", digest("x"), j.jobId],
      ["UPDATE frontdoor_received_jobs SET action = 'stop_commit' WHERE job_id = ?", j.jobId],
      ["UPDATE frontdoor_received_jobs SET received_at = 5 WHERE job_id = ?", j.jobId],
      ["UPDATE frontdoor_received_jobs SET updated_at = updated_at + 1 WHERE job_id = ?", confirmed.jobId],
      ["UPDATE frontdoor_received_jobs SET state = 'pending', outcome = NULL WHERE job_id = ?", confirmed.jobId],
      ["DELETE FROM frontdoor_received_jobs WHERE job_id = ?", j.jobId],
      ["INSERT OR REPLACE INTO frontdoor_received_jobs (sender, job_id, action, request_digest, state, received_at, updated_at) VALUES ('front-door', ?, 'stop_prepare', ?, 'pending', 1, 1)", j.jobId, digest("y")],
      ["INSERT INTO frontdoor_received_jobs (sender, job_id, action, request_digest, state, outcome, received_at, updated_at) VALUES ('front-door', ?, 'stop_prepare', ?, 'confirmed', 'stopped', 1, 1)", id(), digest("z")],
      ["INSERT INTO frontdoor_received_jobs (sender, job_id, action, request_digest, state, outcome, received_at, updated_at) VALUES ('front-door', ?, 'release_prepare', ?, 'confirmed', 'prepared', 1, 1)", id(), digest("z")],
      ["INSERT INTO frontdoor_received_jobs (sender, job_id, action, request_digest, state, outcome, execution_generation, received_at, updated_at) VALUES ('front-door', ?, 'release_prepare', ?, 'confirmed', 'refused', 3, 1, 1)", id(), digest("z")],
      ["UPDATE frontdoor_sent_jobs SET recorded_at = recorded_at + 1 WHERE job_id = ?", sentId],
      ["DELETE FROM frontdoor_sent_jobs WHERE job_id = ?", sentId],
      ["INSERT OR REPLACE INTO frontdoor_sent_jobs (recipient, job_id, action, request_digest, recorded_at) VALUES ('front-door', ?, 'progress_update', ?, 1)", sentId, digest("w")],
      ["INSERT INTO frontdoor_sent_jobs (recipient, job_id, action, request_digest, recorded_at) VALUES ('front-door', ?, 'stop_prepare', ?, 1)", id(), digest("w")],
    ] as const;
    for (const [sql, ...params] of denied) expect(() => db.query(sql).run(...(params as string[])), sql).toThrow();
    expect(db.query("SELECT count(*) AS n FROM frontdoor_received_jobs").get()).toEqual({ n: 2 });
    expect(db.query("SELECT count(*) AS n FROM frontdoor_sent_jobs").get()).toEqual({ n: 1 });
  });
});

test("판 11 전의 판 목록으로 연 장부(표 없음)에서는 쓰기가 transition_denied이고 읽기는 기록 없음이다", () => {
  const ledger = ready(open(tempPath(), { migrations: loadMigrations().slice(0, 10) }));
  const j = job();
  expect(ledger.recordFrontDoorJob(j)).toEqual({ ok: false, reason: "transition_denied" });
  expect(settle(ledger, j, "prepared")).toEqual({ ok: false, reason: "transition_denied" });
  expect(ledger.frontDoorJob({ sender: "front-door", jobId: j.jobId })).toEqual({ known: true, value: null });
  expect(ledger.recordFrontDoorSentJob({ recipient: "front-door", jobId: j.jobId, action: "reply_candidate", requestDigest: j.requestDigest, now: NOW })).toEqual({ ok: false, reason: "transition_denied" });
  expect(ledger.frontDoorSentJob({ recipient: "front-door", jobId: j.jobId })).toEqual({ known: true, value: null });
});

// ---- 계약과의 대조 ----

const effectsFrom = (party: string) =>
  Object.entries(FRONTDOOR_CONTRACT.actions)
    .filter(([, spec]) => spec.class === "effect" && spec.from.includes(party as never))
    .map(([name]) => name)
    .sort();

test("대조: 장부의 받은·보낸 동작 목록은 계약에서 현관·감독이 내는 효과와 같고, 판 11의 CHECK 목록과도 같다", () => {
  expect(([...FRONTDOOR_RECEIVED_ACTIONS] as string[]).sort()).toEqual(effectsFrom("front-door"));
  expect(([...FRONTDOOR_SENT_ACTIONS] as string[]).sort()).toEqual(effectsFrom("supervisor"));
  const sql = readFileSync(join(MIGRATIONS_DIR, "0011-frontdoor-jobs.sql"), "utf8");
  const pairs = [...sql.matchAll(/'([a-z_]+:[a-z_]+)'/g)].map((m) => m[1]).sort();
  expect(pairs).toEqual(Object.entries(FRONTDOOR_RECEIVED_OUTCOMES).flatMap(([action, outcomes]) => outcomes.map((o) => `${action}:${o}`)).sort());
  const actionsIn = (table: string) => {
    const match = new RegExp(`CREATE TABLE ${table} \\([\\s\\S]*?action TEXT NOT NULL CHECK \\(action IN \\(([^)]*)\\)`).exec(sql);
    return [...(match?.[1] ?? "").matchAll(/'([a-z_]+)'/g)].map((m) => m[1]).sort();
  };
  expect(actionsIn("frontdoor_received_jobs")).toEqual(effectsFrom("front-door"));
  expect(actionsIn("frontdoor_sent_jobs")).toEqual(effectsFrom("supervisor"));
});

test("대조: 확정한 기록마다 감독이 내는 job_status를 계약이 받는다(결과 꼴이 계약의 확정 결과와 같다)", () => {
  const key = generateKeyPairSync("ed25519").privateKey;
  const ledger = open(tempPath());
  let sealed = 0;
  for (const [action, outcomes] of Object.entries(FRONTDOOR_RECEIVED_OUTCOMES)) {
    for (const outcome of outcomes) {
      const j = job({ action, requestDigest: digest(`${action} ${outcome}`) });
      must(ledger.recordFrontDoorJob(j));
      const stored = must(settle(ledger, j, outcome, action === "release_prepare" && outcome === "prepared" ? 2 : null)).job;
      const asked = { job_id: j.jobId, action, request_digest: j.requestDigest };
      const status = jobStatusFrom(stored, asked);
      expect(status.state).toBe("confirmed");
      const body = { in_reply_to: id(), ...asked, status };
      const envelope = FRONTDOOR_CONTRACT.seal({ sender: "supervisor", recipient: "front-door", action: "job_status", request_id: id(), issued_at: NOW, nonce: randomBytes(16).toString("hex"), body }, key);
      expect(envelope.body).toEqual(body);
      sealed += 1;
    }
  }
  // 결과의 수: 정지 넷이 1·1·2·2, 입력·취소가 2·2, 사실 넷이 1씩.
  expect(sealed).toBe(14);
});

// ---- 현관 효과의 적용(입력·취소): 받은 효과 줄 기록 → 적용 → 확정이 한 트랜잭션이다 ----

const HOUR = 3_600_000;
const submit = (overrides: Partial<FrontDoorInputSubmitInput> = {}): FrontDoorInputSubmitInput => {
  const jobId = id();
  return {
    sender: "front-door",
    jobId,
    requestDigest: digest(`input_submit ${jobId}`),
    stopGeneration: 0,
    source: "admin",
    sourceRef: { ref: `source-store/${id()}`, digest: digest(`source ${jobId}`), expiresAt: NOW + 24 * HOUR },
    now: NOW,
    ...overrides,
  };
};
const cancel = (inputJobId: string, overrides: Partial<FrontDoorInputCancelInput> = {}): FrontDoorInputCancelInput => {
  const jobId = id();
  return { sender: "front-door", jobId, requestDigest: digest(`input_cancel ${jobId}`), inputJobId, now: NOW + 1, ...overrides };
};
const refOf = (j: { jobId: string; requestDigest: string }, action: string) => ({ job_id: j.jobId, action, request_digest: j.requestDigest });
const inputRows = (ledger: Ledger) => {
  const read = ledger.listInputs();
  if (!read.known) throw new Error("listInputs 모름");
  return read.value;
};
const receivedRow = (ledger: Ledger, jobId: string) => ledger.frontDoorJob({ sender: "front-door", jobId });

test("입력 적용: 처음은 기록·접수·확정을 한 번에 하고(queued), 같은 본문의 재전달은 기록된 결과이며 입력 순번은 하나, 다른 본문은 conflict이고 입력은 그대로다", () => {
  const ledger = ready(open(tempPath()));
  const s = submit();
  const first = must(ledger.applyFrontDoorInput(s));
  expect(first.outcome).toBe("applied");
  expect(first.job).toEqual({
    sender: "front-door",
    jobId: s.jobId,
    action: "input_submit",
    requestDigest: s.requestDigest,
    state: "confirmed",
    outcome: "queued",
    executionGeneration: null,
    receivedAt: NOW,
    updatedAt: NOW,
  });
  expect(inputRows(ledger)).toEqual([{ requestId: s.jobId, seq: 1, source: "admin", receivedAt: NOW, expiresAt: s.sourceRef.expiresAt, cancelled: false }]);
  expect(must(ledger.applyFrontDoorInput({ ...s, now: NOW + 5 }))).toEqual({ ok: true, outcome: "existing", job: first.job });
  const other = { ...s, requestDigest: digest("other body"), source: "alert", sourceRef: { ref: `source-store/${id()}`, digest: digest("other source"), expiresAt: NOW + HOUR } };
  expect(must(ledger.applyFrontDoorInput(other))).toEqual({ ok: true, outcome: "conflict", job: first.job });
  expect(inputRows(ledger)).toEqual([{ requestId: s.jobId, seq: 1, source: "admin", receivedAt: NOW, expiresAt: s.sourceRef.expiresAt, cancelled: false }]);
  // 현관에 줄 답: 같은 본문은 확정 결과, 다른 본문은 unknown(같은 ID 다른 digest는 confirmed가 아니다).
  expect(jobStatusFrom(first.job, refOf(s, "input_submit"))).toEqual({ state: "confirmed", result: { outcome: "queued" } });
  expect(jobStatusFrom(first.job, refOf(other, "input_submit"))).toEqual({ state: "unknown" });
  // 다른 동작으로 온 같은 job_id도 conflict다(취소가 입력의 job_id를 자기 작업 ID로 쓰면).
  expect(must(ledger.applyFrontDoorCancel({ ...cancel(s.jobId), jobId: s.jobId }))).toEqual({ ok: true, outcome: "conflict", job: first.job });
  expect(inputRows(ledger)[0]?.cancelled).toBe(false);
});

test("입력 적용의 재검사: 정지 기록 없음·접수 허가 없음(검증 뒤 폐기)·정지 세대 다름·정지 중이면 refused로 확정하고 입력을 넣지 않으며, 재전달도 refused다", () => {
  const ledger = open(tempPath());
  const unknownStop = submit();
  expect(must(ledger.applyFrontDoorInput(unknownStop)).job).toMatchObject({ state: "confirmed", outcome: "refused" });
  ready(ledger);
  const wrongGeneration = submit({ stopGeneration: 1 });
  expect(must(ledger.applyFrontDoorInput(wrongGeneration)).job).toMatchObject({ state: "confirmed", outcome: "refused" });
  // 검증 뒤 적용 전에 세대가 올라 허가가 버려졌다(접수 닫힘). 본문의 세대는 새 세대와 같아도 허가가 없으면 받지 않는다.
  must(ledger.applyStop({ generation: 1, stopped: false, now: NOW }));
  const revoked = submit({ stopGeneration: 1 });
  expect(must(ledger.applyFrontDoorInput(revoked)).job).toMatchObject({ state: "confirmed", outcome: "refused" });
  // 접수가 다시 열려도 같은 작업의 재전달은 기록된 refused다.
  grant(ledger);
  expect(must(ledger.applyFrontDoorInput(revoked))).toMatchObject({ outcome: "existing", job: { outcome: "refused" } });
  must(ledger.applyStop({ generation: 1, stopped: true, now: NOW }));
  const stopped = submit({ stopGeneration: 1 });
  expect(must(ledger.applyFrontDoorInput(stopped)).job).toMatchObject({ state: "confirmed", outcome: "refused" });
  expect(inputRows(ledger)).toEqual([]);
  for (const j of [unknownStop, wrongGeneration, revoked, stopped]) {
    const row = receivedRow(ledger, j.jobId);
    expect(row.known && jobStatusFrom(row.value, refOf(j, "input_submit"))).toEqual({ state: "confirmed", result: { outcome: "refused" } });
  }
});

test("입력 적용의 원문 만료: 만료가 지금 이하이거나 지금 + 168시간(D-22)을 넘으면 refused, 정확히 168시간과 지금 + 1은 queued다", () => {
  const ledger = ready(open(tempPath()));
  const outcome = (expiresAt: number) => must(ledger.applyFrontDoorInput(submit({ sourceRef: { ref: `source-store/${id()}`, digest: digest("source"), expiresAt } }))).job.outcome;
  expect(outcome(NOW - 1)).toBe("refused");
  expect(outcome(NOW)).toBe("refused");
  expect(outcome(NOW + 1)).toBe("queued");
  expect(outcome(NOW + 168 * HOUR)).toBe("queued");
  expect(outcome(NOW + 168 * HOUR + 1)).toBe("refused");
  expect(inputRows(ledger).length).toBe(2);
});

test("입력 적용: 다른 길로 먼저 들어온 같은 요청 ID의 입력은 출처·참조·만료가 같으면 queued(순번 그대로), 하나라도 다르면 확정하지 않는다(받은 효과 줄 없음, job_lookup은 unknown)", () => {
  const ledger = ready(open(tempPath()));
  const same = submit();
  must(ledger.enqueueInput({ requestId: same.jobId, source: same.source, sourceRef: { ref: same.sourceRef.ref, expiresAt: same.sourceRef.expiresAt }, receivedAt: NOW - 10 }));
  expect(must(ledger.applyFrontDoorInput(same)).job.outcome).toBe("queued");
  // 셋 중 하나만 다른 경우를 따로 본다: 대조 하나가 빠져도 그 경우가 잡힌다.
  const differing = [
    (): Partial<FrontDoorInputSubmitInput> => ({ source: "alert" }),
    (s: FrontDoorInputSubmitInput) => ({ sourceRef: { ...s.sourceRef, ref: `source-store/${id()}` } }),
    (s: FrontDoorInputSubmitInput) => ({ sourceRef: { ...s.sourceRef, expiresAt: s.sourceRef.expiresAt + 1 } }),
  ].map((other) => {
    const earlier = submit();
    return { earlier, mismatched: { ...earlier, ...other(earlier) } };
  });
  let seq = 1;
  const expected: (string | number)[][] = [[same.jobId, 1, "admin", same.sourceRef.expiresAt, NOW - 10]];
  for (const { earlier, mismatched } of differing) {
    must(ledger.enqueueInput({ requestId: earlier.jobId, source: earlier.source, sourceRef: { ref: earlier.sourceRef.ref, expiresAt: earlier.sourceRef.expiresAt }, receivedAt: NOW - 10 }));
    seq += 1;
    expected.push([earlier.jobId, seq, earlier.source, earlier.sourceRef.expiresAt, NOW - 10]);
    expect(ledger.applyFrontDoorInput(mismatched)).toEqual({ ok: false, reason: "reference_mismatch" });
    // 되돌린 것이라 재전달도 같은 거절이고 기록된 결과가 생기지 않는다.
    expect(ledger.applyFrontDoorInput(mismatched)).toEqual({ ok: false, reason: "reference_mismatch" });
    expect(receivedRow(ledger, mismatched.jobId)).toEqual({ known: true, value: null });
    expect(ledgerAnswers(ledger).jobStatus(refOf(mismatched, "input_submit"))).toEqual({ state: "unknown" });
  }
  expect(inputRows(ledger).map((row) => [row.requestId, row.seq, row.source, row.expiresAt, row.receivedAt])).toEqual(expected);
  // 거절은 장부 고장이 아니다: 이 뒤의 새 입력이 그대로 들어간다.
  expect(ledger.health()).toEqual({ writable: true });
  expect(must(ledger.applyFrontDoorInput(submit())).job.outcome).toBe("queued");
});

test("고장 주입(F3 회귀): 적용 트랜잭션이 커밋 전에 실패하면 받은 효과 줄도 입력 줄도 없고(job_lookup은 unknown), 다시 연 장부에서 같은 재전달이 처음처럼 처리된다", () => {
  const path = tempPath();
  let armed = true;
  const faults = {
    at(point: string) {
      if (armed && (point === "frontdoor_input:before_commit" || point === "frontdoor_cancel:before_commit")) throw new Error("injected");
    },
  };
  const ledger = ready(open(path, { faults }));
  const s = submit();
  expect(ledger.applyFrontDoorInput(s)).toEqual({ ok: false, reason: "ledger_unwritable" });
  expect(receivedRow(ledger, s.jobId)).toEqual({ known: true, value: null });
  expect(inputRows(ledger)).toEqual([]);
  expect(ledgerAnswers(ledger).jobStatus(refOf(s, "input_submit"))).toEqual({ state: "unknown" });
  const c = cancel(s.jobId);
  expect(ledger.applyFrontDoorCancel(c)).toEqual({ ok: false, reason: "ledger_unwritable" });
  expect(receivedRow(ledger, c.jobId)).toEqual({ known: true, value: null });
  ledger.close();
  armed = false;
  const reopened = ready(open(path));
  expect(must(reopened.applyFrontDoorInput(s))).toMatchObject({ outcome: "applied", job: { state: "confirmed", outcome: "queued" } });
  expect(must(reopened.applyFrontDoorCancel(c))).toMatchObject({ outcome: "applied", job: { state: "confirmed", outcome: "cancelled" } });
  expect(inputRows(reopened)).toMatchObject([{ requestId: s.jobId, cancelled: true }]);
});

test("고장 난 장부(다시 열기 전): 입력은 접수 허가가 버려져 refused로 확정되고(닫힌 쪽), 취소는 그대로 적용한다", () => {
  const path = tempPath();
  let armed = false;
  const ledger = ready(open(path, { faults: { at: (point: string) => { if (armed && point === "pause:before_commit") throw new Error("injected"); } } }));
  const queued = submit();
  must(ledger.applyFrontDoorInput(queued));
  armed = true;
  expect(ledger.setPause(NOW + 1)).toEqual({ ok: false, reason: "ledger_unwritable" });
  expect(ledger.health().writable).toBe(false);
  expect(must(ledger.applyFrontDoorInput(submit())).job.outcome).toBe("refused");
  expect(must(ledger.applyFrontDoorCancel(cancel(queued.jobId))).job.outcome).toBe("cancelled");
  expect(inputRows(ledger)).toMatchObject([{ requestId: queued.jobId, cancelled: true }]);
});

test("취소: 모르는 입력은 not_found, 아는 입력은 cancelled이고 정지 중·접수 닫힘에도 적용하며, 재전달은 기록된 결과, 다른 본문은 conflict다", () => {
  const ledger = ready(open(tempPath()));
  const s = submit();
  must(ledger.applyFrontDoorInput(s));
  expect(must(ledger.applyFrontDoorCancel(cancel(id()))).job).toMatchObject({ state: "confirmed", action: "input_cancel", outcome: "not_found" });
  must(ledger.applyStop({ generation: 0, stopped: true, now: NOW }));
  expect(ledger.intakeOpen()).toBe(false);
  const c = cancel(s.jobId);
  const applied = must(ledger.applyFrontDoorCancel(c));
  expect(applied).toMatchObject({ outcome: "applied", job: { state: "confirmed", outcome: "cancelled", receivedAt: NOW + 1 } });
  expect(inputRows(ledger)).toMatchObject([{ requestId: s.jobId, cancelled: true }]);
  expect(must(ledger.applyFrontDoorCancel({ ...c, now: NOW + 9 }))).toEqual({ ok: true, outcome: "existing", job: applied.job });
  expect(must(ledger.applyFrontDoorCancel({ ...c, requestDigest: digest("other cancel") }))).toEqual({ ok: true, outcome: "conflict", job: applied.job });
  // 이미 취소한 입력의 다른 취소도 cancelled다(입력에 취소가 적혀 있다).
  expect(must(ledger.applyFrontDoorCancel(cancel(s.jobId))).job.outcome).toBe("cancelled");
  expect(jobStatusFrom(applied.job, refOf(c, "input_cancel"))).toEqual({ state: "confirmed", result: { outcome: "cancelled" } });
});

test("취소가 접수보다 먼저 오면(재정렬) not_found로 확정되고 뒤에 온 접수는 queued다: 계약상 정상 결과이고 순서는 현관이 지킨다", () => {
  const ledger = ready(open(tempPath()));
  const s = submit();
  expect(must(ledger.applyFrontDoorCancel(cancel(s.jobId))).job.outcome).toBe("not_found");
  expect(must(ledger.applyFrontDoorInput(s)).job.outcome).toBe("queued");
  expect(inputRows(ledger)).toMatchObject([{ requestId: s.jobId, cancelled: false }]);
});

test("적용 연산은 pending을 남기지 않는다: 앞서 기록만 된 pending 줄은 같은 본문이 오면 적용과 함께 확정하고, 다른 본문은 conflict로 둔다", () => {
  const ledger = ready(open(tempPath()));
  const s = submit();
  must(ledger.recordFrontDoorJob({ sender: "front-door", jobId: s.jobId, action: "input_submit", requestDigest: s.requestDigest, now: NOW - 1 }));
  expect(must(ledger.applyFrontDoorInput({ ...s, requestDigest: digest("other") }))).toMatchObject({ outcome: "conflict", job: { state: "pending" } });
  expect(must(ledger.applyFrontDoorInput(s))).toMatchObject({ outcome: "applied", job: { state: "confirmed", outcome: "queued", receivedAt: NOW - 1, updatedAt: NOW } });
});

test("적용 연산의 입력: 꼴이 틀리면 트랜잭션을 열기 전에 LedgerInputError이고, 판 11 전의 장부는 transition_denied다", () => {
  const ledger = ready(open(tempPath()));
  for (const bad of [
    submit({ sender: "supervisor" }),
    submit({ jobId: id().toUpperCase() }),
    submit({ requestDigest: "x" }),
    submit({ stopGeneration: -1 }),
    submit({ source: "관리자 글" }),
    submit({ sourceRef: { ref: "글", digest: digest("source"), expiresAt: NOW + HOUR } }),
    // 현관 입력은 원문 digest 없이 받지 않는다(판 16).
    submit({ sourceRef: { ref: `source-store/${id()}`, expiresAt: NOW + HOUR } as never }),
    submit({ sourceRef: { ref: `source-store/${id()}`, digest: "글", expiresAt: NOW + HOUR } }),
    { ...submit(), text: "글" },
  ]) {
    expect(() => ledger.applyFrontDoorInput(bad as FrontDoorInputSubmitInput)).toThrow(LedgerInputError);
  }
  expect(() => ledger.applyFrontDoorCancel(cancel("not-a-uuid"))).toThrow(LedgerInputError);
  expect(() => ledger.applyFrontDoorCancel({ ...cancel(id()), reason: "글" } as FrontDoorInputCancelInput)).toThrow(LedgerInputError);
  expect(inputRows(ledger)).toEqual([]);
  const old = ready(open(tempPath(), { migrations: loadMigrations().slice(0, 10) }));
  expect(old.applyFrontDoorInput(submit())).toEqual({ ok: false, reason: "transition_denied" });
  expect(old.applyFrontDoorCancel(cancel(id()))).toEqual({ ok: false, reason: "transition_denied" });
  expect(inputRows(old)).toEqual([]);
});
