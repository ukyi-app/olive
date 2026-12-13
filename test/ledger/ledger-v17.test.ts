// 판 17(0017-frontdoor-reply-candidates, 감독이 만든 답 글 후보의 등록, D-233) 이관과 쓰기·읽기: 빈 장부, 앞 판 장부 올리기, 커밋 전
// 끊김, 올린 장부를 앞 판 코드로 열기, 낸 출력 묶음 쓰기에 등록을 싣는 한 트랜잭션(입력 재검사·충돌·끊김), 원 SQL 쓰기를 막는 트리거,
// 후보 조회의 두 갈래(자체 갈래의 조건마다, 작업자 갈래에서 자체 등록 제외), 보존 목록. 앞 판 코드는 판 목록을 그 앞에서 끊어 연 장부로
// 대신한다. ID·digest·시각은 이 시험이 지어낸 값이다.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { type FrontDoorInputSubmitInput, type FrontDoorSelfCandidate, type Ledger, LedgerInputError, loadMigrations, openLedger } from "../../src/ledger/index.ts";
import { deleteStored, type ResultBackend, storeReply } from "../../src/supervisor/scheduler/result-store.ts";
import { createSharedClock } from "../../src/supervisor/runtime/shared-clock.ts";
import { clock, digest, id, must, NOW, open, ready, sendOutput, startedWorker, tempPath } from "./helpers.ts";

const FILE = "0017-frontdoor-reply-candidates.sql";
const VERSION = loadMigrations().findIndex((m) => m.name === FILE) + 1;
const PREVIOUS = loadMigrations()[VERSION - 2]?.name;
const BEFORE = () => loadMigrations().slice(0, VERSION - 1);
const THROUGH = () => loadMigrations().slice(0, VERSION);
const HOUR = 3_600_000;
const NEW_OBJECTS = [
  "frontdoor_reply_closures",
  "frontdoor_reply_closures_fixed",
  "frontdoor_reply_closures_permanent",
  "frontdoor_reply_closures_proven",
  "frontdoor_reply_candidates",
  "frontdoor_reply_candidates_digest",
  "frontdoor_reply_candidates_fixed",
  "frontdoor_reply_candidates_no_replace",
  "frontdoor_reply_candidates_permanent",
  "frontdoor_reply_candidates_proven",
].sort();
const CONTENT = digest("답 글 바이트");

function rows(path: string, sql: string, ...params: (string | number)[]): unknown[] {
  const raw = new Database(path, { readonly: true });
  try {
    return raw.query(sql).all(...params);
  } finally {
    raw.close();
  }
}

function raw(path: string, run: (db: Database) => void): void {
  const db = new Database(path);
  try {
    db.run("PRAGMA foreign_keys = ON");
    run(db);
  } finally {
    db.close();
  }
}

function failAt(point: string) {
  return {
    at(reached: string) {
      if (reached === point) throw new Error(`주입한 실패: ${point}`);
    },
  };
}

const submit = (over: Partial<FrontDoorInputSubmitInput> = {}): FrontDoorInputSubmitInput => {
  const jobId = id();
  return {
    sender: "front-door",
    jobId,
    requestDigest: digest(`input_submit ${jobId}`),
    stopGeneration: 0,
    source: "admin",
    sourceRef: { ref: `source-store/${id()}`, digest: digest(`source ${jobId}`), expiresAt: NOW + HOUR },
    now: NOW,
    ...over,
  };
};

// 현관 입력 하나를 queued로 적는다.
function input(ledger: Ledger, over: Partial<FrontDoorInputSubmitInput> = {}): FrontDoorInputSubmitInput {
  const s = submit(over);
  expect(must(ledger.applyFrontDoorInput(s)).job.outcome).toBe("queued");
  return s;
}

const self = (s: FrontDoorInputSubmitInput, over: Record<string, unknown> = {}) => ({
  inputJobId: s.jobId,
  storedRef: `results/${id()}`,
  expiresAt: s.sourceRef.expiresAt,
  producerKind: "test_reply",
  dedupeKey: s.jobId,
  ...over,
});

// 자체 후보 등록을 실은 답 글 출력 하나. 두 세대는 장부의 지금 값이다.
function output(ledger: Ledger, selfCandidate: ReturnType<typeof self> | null, over: Record<string, unknown> = {}) {
  const jobId = id();
  const stop = ledger.readStop();
  const epoch = ledger.runEpoch();
  if (!stop.known || stop.value === null || !epoch.known) throw new Error("세대 모름");
  return {
    recipient: "front-door",
    jobId,
    action: "reply_candidate",
    requestDigest: digest(`reply ${jobId}`),
    candidateDigest: CONTENT,
    stopGeneration: stop.value.generation,
    executionGeneration: epoch.value,
    publication: null,
    now: NOW,
    selfCandidate,
    ...over,
  };
}

const selfAll = (ledger: Ledger, candidateDigest = CONTENT) => ledger.frontDoorSelfCandidate({ recipient: "front-door", candidateDigest });
// 가장 늦게 닫히는 등록 하나(없으면 null). 여럿의 차례는 selfAll로 본다.
const selfRead = (ledger: Ledger, candidateDigest = CONTENT): { known: true; value: FrontDoorSelfCandidate | null } | { known: false; reason: string } => {
  const read = selfAll(ledger, candidateDigest);
  return read.known ? { known: true, value: read.value[0] ?? null } : read;
};
const workerRead = (ledger: Ledger, candidateDigest = CONTENT) => ledger.frontDoorCandidateRef({ recipient: "front-door", candidateDigest });
const counts = (path: string) =>
  rows(path, "SELECT (SELECT COUNT(*) FROM frontdoor_sent_outputs) AS outputs, (SELECT COUNT(*) FROM frontdoor_reply_candidates) AS replies, (SELECT COUNT(*) FROM frontdoor_sent_jobs) AS jobs")[0];

test("이관: 빈 장부는 이 판까지 적용하고 새 표는 비어 있다. 판은 바로 앞 판 다음이다", () => {
  expect(VERSION).toBe(Number.parseInt(FILE, 10));
  const path = tempPath();
  open(path, { migrations: THROUGH() }).close();
  expect(rows(path, "SELECT version, name FROM ledger_migrations WHERE version >= ? ORDER BY version", VERSION - 1)).toEqual([
    { version: VERSION - 1, name: PREVIOUS },
    { version: VERSION, name: FILE },
  ]);
  expect(rows(path, "SELECT * FROM frontdoor_reply_candidates")).toEqual([]);
});

test("이관: 입력·낸 출력이 있는 앞 판 장부를 올리면 기존 줄과 정의는 그대로이고 새 이름만 더해진다. 앞 판 코드는 등록을 싣는 쓰기를 거절한다. 올린 장부는 앞 판 코드로 열지 않는다(too_new)", () => {
  const path = tempPath();
  const old = ready(open(path, { migrations: BEFORE() }));
  startedWorker(old);
  const s = input(old);
  sendOutput(old, "reply_candidate", { candidateDigest: CONTENT });
  expect(old.recordFrontDoorOutput(output(old, self(s)))).toEqual({ ok: false, reason: "transition_denied" });
  expect(selfRead(old)).toEqual({ known: true, value: null });
  expect(old.frontDoorReplyRetention()).toEqual({ known: true, value: [] });
  old.close();
  const tables = (rows(path, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name") as { name: string }[]).map((t) => t.name);
  const kept = () => tables.map((table) => rows(path, `SELECT * FROM ${table} ORDER BY 1`));
  const objects = () => new Map((rows(path, "SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL") as { name: string; sql: string }[]).map((o) => [o.name, o.sql]));
  const before = kept();
  const previous = objects();

  const upgraded = openLedger(path, { clock, mode: "reopen", migrations: THROUGH() });
  expect(upgraded).toMatchObject({ ok: true, migrated: { from: VERSION - 1, to: VERSION } });
  if (upgraded.ok) upgraded.ledger.close();
  const current = objects();
  expect([...previous].filter(([name, sql]) => current.get(name) !== sql).map(([name]) => name)).toEqual([]);
  expect([...current.keys()].filter((name) => !previous.has(name)).sort()).toEqual(NEW_OBJECTS);
  // 앞 판의 표는 줄까지 그대로다(이관 기록 표만 새 판 한 줄이 늘었다).
  const after = kept();
  expect(after.filter((_, i) => tables[i] !== "ledger_migrations")).toEqual(before.filter((_, i) => tables[i] !== "ledger_migrations"));
  expect(rows(path, "PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }]);
  expect(rows(path, "PRAGMA foreign_key_check")).toEqual([]);
  // 앞 판에서 낸 작업자 갈래의 출력은 올린 뒤에도 자체 등록이 없다.
  const ledger = open(path, { migrations: THROUGH() });
  expect(selfRead(ledger)).toEqual({ known: true, value: null });
  ledger.close();
  expect(openLedger(path, { clock, mode: "reopen", migrations: BEFORE() })).toMatchObject({ ok: false, reason: "too_new" });
});

test("이관: 이 판의 이관이 커밋 전에 끊기면 앞 판 장부 그대로이고(앞 판 코드로 열린다), 다시 열면 한 번 적용한다", () => {
  const path = tempPath();
  const old = ready(open(path, { migrations: BEFORE() }));
  input(old);
  old.close();
  const schema = () => rows(path, "SELECT type, name, sql FROM sqlite_master ORDER BY type, name");
  const versions = () => rows(path, "SELECT version FROM ledger_migrations ORDER BY version");
  const schemaBefore = schema();
  const versionsBefore = versions();
  expect(versionsBefore.at(-1)).toEqual({ version: VERSION - 1 });
  expect(openLedger(path, { clock, mode: "reopen", migrations: THROUGH(), faults: failAt(`migration:${VERSION}`) })).toMatchObject({ ok: false, reason: "migration_failed" });
  expect(versions()).toEqual(versionsBefore);
  expect(schema()).toEqual(schemaBefore);
  const prior = openLedger(path, { clock, mode: "reopen", migrations: BEFORE() });
  expect(prior).toMatchObject({ ok: true, migrated: { from: VERSION - 1, to: VERSION - 1 } });
  if (prior.ok) prior.ledger.close();
  const resumed = openLedger(path, { clock, mode: "reopen", migrations: THROUGH() });
  expect(resumed).toMatchObject({ ok: true, migrated: { from: VERSION - 1, to: VERSION } });
  if (resumed.ok) resumed.ledger.close();
  expect(versions()).toEqual([...versionsBefore, { version: VERSION }]);
  expect(rows(path, "SELECT * FROM frontdoor_reply_candidates")).toEqual([]);
});

test("쓰기: 등록을 실은 답 글은 한 트랜잭션에서 낸 출력·등록·낸 효과 셋이 함께 생긴다. 같은 본문·같은 등록은 existing, 등록만 다르거나 빠지거나 더해지면 conflict이고 아무것도 쓰지 않는다", () => {
  const path = tempPath();
  const ledger = ready(open(path));
  const s = input(ledger);
  const reg = self(s);
  const out = output(ledger, reg);
  expect(must(ledger.recordFrontDoorOutput(out)).outcome).toBe("created");
  expect(must(ledger.recordFrontDoorOutput(out)).outcome).toBe("existing");
  for (const changed of [{ ...out, selfCandidate: null }, { ...out, selfCandidate: { ...reg, expiresAt: NOW + 5 } }, { ...out, selfCandidate: { ...reg, storedRef: `results/${id()}` } }]) {
    expect(must(ledger.recordFrontDoorOutput(changed)).outcome).toBe("conflict");
  }
  const { selfCandidate: _drop, ...withoutKey } = out;
  expect(must(ledger.recordFrontDoorOutput(withoutKey)).outcome).toBe("conflict");
  // 등록 없이 낸 작업자 갈래 출력에 뒤늦게 등록을 실을 수 없다.
  const worker = sendOutput(ledger, "reply_candidate", { candidateDigest: CONTENT });
  expect(must(ledger.recordFrontDoorOutput({ ...output(ledger, self(s, { producerKind: "tool", dedupeKey: id() })), jobId: worker.job.jobId, requestDigest: worker.job.requestDigest })).outcome).toBe("conflict");
  expect(ledger.frontDoorReplyCandidate({ producerKind: "test_reply", dedupeKey: s.jobId })).toEqual({
    known: true,
    value: {
      recipient: "front-door",
      jobId: out.jobId,
      inputJobId: s.jobId,
      candidateDigest: CONTENT,
      storedRef: reg.storedRef,
      expiresAt: NOW + HOUR,
      producerKind: "test_reply",
      dedupeKey: s.jobId,
      recordedAt: NOW,
      requestDigest: out.requestDigest,
      stopGeneration: 0,
      executionGeneration: 1,
    },
  });
  expect(ledger.frontDoorReplyCandidate({ producerKind: "tool", dedupeKey: s.jobId })).toEqual({ known: true, value: null });
  ledger.close();
  expect(counts(path)).toEqual({ outputs: 2, replies: 1, jobs: 2 });
  expect(rows(path, "SELECT * FROM frontdoor_reply_candidates")).toEqual([
    { recipient: "front-door", job_id: out.jobId, input_job_id: s.jobId, candidate_digest: CONTENT, stored_ref: reg.storedRef, expires_at: NOW + HOUR, producer_kind: "test_reply", dedupe_key: s.jobId, recorded_at: NOW },
  ]);
});

test("쓰기 거절: 등록은 이 현관이 queued로 확정한 입력에만, 취소·잊음·만료 전에만, 입력의 원문 만료 이하의 기한으로만, 쓰이지 않은 호출 키·자리로만 들어간다. 거절은 셋 중 아무것도 남기지 않는다", () => {
  let now = NOW;
  const path = tempPath();
  const ledger = ready(open(path, { clock: () => now }));
  const s = input(ledger);
  const plain = id();
  must(ledger.enqueueInput({ requestId: plain, source: "admin", sourceRef: { ref: `source-store/${id()}`, expiresAt: NOW + HOUR }, receivedAt: NOW }));
  const refusedInput = submit({ stopGeneration: 9 });
  expect(must(ledger.applyFrontDoorInput(refusedInput)).job.outcome).toBe("refused");
  const cancelled = input(ledger);
  must(ledger.applyFrontDoorCancel({ sender: "front-door", jobId: id(), requestDigest: digest("cancel"), inputJobId: cancelled.jobId, now: NOW }));
  const forgotten = input(ledger);
  must(ledger.applyFrontDoorForget({ sender: "front-door", jobId: id(), requestDigest: digest("forget"), sourceRef: forgotten.sourceRef.ref, now: NOW }));
  const cases: [string, ReturnType<typeof self>][] = [
    ["reference_mismatch", self(s, { inputJobId: id(), producerKind: "tool" })],
    ["reference_mismatch", self(s, { inputJobId: plain, producerKind: "tool" })],
    ["reference_mismatch", self(refusedInput)],
    ["input_cancelled", self(cancelled)],
    ["input_expired", self(forgotten)],
    ["reference_mismatch", self(s, { expiresAt: NOW + HOUR + 1 })],
    ["input_expired", self(s, { expiresAt: NOW })],
  ];
  for (const [reason, reg] of cases) expect(ledger.recordFrontDoorOutput(output(ledger, reg)) as unknown, reason).toEqual({ ok: false, reason });
  // 만료 정각: 입력의 원문 만료와 같은 장부 시각이면 닫혀 있다.
  now = NOW + HOUR;
  expect(ledger.recordFrontDoorOutput(output(ledger, self(s), { now: NOW + HOUR }))).toEqual({ ok: false, reason: "input_expired" });
  now = NOW;
  must(ledger.recordFrontDoorOutput(output(ledger, self(s))));
  // 같은 호출 키, 같은 자리는 다른 출력에 다시 쓰지 못한다.
  expect(ledger.recordFrontDoorOutput(output(ledger, self(s)))).toEqual({ ok: false, reason: "reference_mismatch" });
  const found = ledger.frontDoorReplyCandidate({ producerKind: "test_reply", dedupeKey: s.jobId });
  if (!found.known || found.value === null) throw new Error("등록 없음");
  const taken = found.value.storedRef;
  expect(ledger.recordFrontDoorOutput(output(ledger, self(s, { producerKind: "tool", dedupeKey: id(), storedRef: taken })))).toEqual({ ok: false, reason: "reference_mismatch" });
  // 꼴: 답 글이 아닌 출력, 자리·키·생산자의 꼴은 트랜잭션 전에 거른다.
  expect(() => ledger.recordFrontDoorOutput(output(ledger, self(s), { action: "approval_card_request" }))).toThrow(LedgerInputError);
  for (const bad of [{ storedRef: "result/x" }, { storedRef: `source-store/${id()}` }, { dedupeKey: "자유 문자열" }, { producerKind: "operator" }, { quote: "x" }]) {
    expect(() => ledger.recordFrontDoorOutput(output(ledger, self(s, bad)))).toThrow(LedgerInputError);
  }
  ledger.close();
  expect(counts(path)).toEqual({ outputs: 1, replies: 1, jobs: 1 });
});

test("한 트랜잭션: 등록을 실은 묶음 쓰기가 커밋 전에 끊기면 낸 출력·등록·낸 효과 어느 것도 없고, 다시 연 장부에서 같은 쓰기가 처음처럼 셋을 함께 적는다", () => {
  const path = tempPath();
  const failing = ready(open(path, { faults: failAt("frontdoor_output:before_commit") }));
  const s = input(failing);
  const out = output(failing, self(s));
  expect(failing.recordFrontDoorOutput(out)).toMatchObject({ ok: false });
  failing.close();
  expect(counts(path)).toEqual({ outputs: 0, replies: 0, jobs: 0 });
  const reopened = ready(open(path));
  expect(must(reopened.recordFrontDoorOutput(out)).outcome).toBe("created");
  reopened.close();
  expect(counts(path)).toEqual({ outputs: 1, replies: 1, jobs: 1 });
});

test("트리거: 원 SQL로도 낸 출력 없이, 다른 digest·동작·시각으로, 이미 낸 효과 뒤에, 닫힌 입력으로, 입력보다 긴 기한으로 등록을 넣을 수 없고 고치거나 지울 수 없다", () => {
  const path = tempPath();
  const ledger = ready(open(path));
  const s = input(ledger);
  const cancelled = input(ledger);
  must(ledger.applyFrontDoorCancel({ sender: "front-door", jobId: id(), requestDigest: digest("cancel"), inputJobId: cancelled.jobId, now: NOW }));
  const sent = sendOutput(ledger, "reply_candidate", { candidateDigest: CONTENT });
  must(ledger.recordFrontDoorOutput(output(ledger, self(s))));
  ledger.close();
  const INSERT = "INSERT INTO frontdoor_reply_candidates (recipient, job_id, input_job_id, candidate_digest, stored_ref, expires_at, producer_kind, dedupe_key, recorded_at) VALUES ('front-door', ?, ?, ?, ?, ?, 'tool', ?, ?)";
  const OUTPUT = "INSERT INTO frontdoor_sent_outputs (recipient, job_id, action, candidate_digest, stop_generation, execution_generation, recorded_at) VALUES ('front-door', ?, ?, ?, 0, 1, ?)";
  raw(path, (db) => {
    const fresh = (action = "reply_candidate", at = NOW) => {
      const job = id();
      db.run(OUTPUT, [job, action, CONTENT, at]);
      return job;
    };
    const cases: [string, string, string, string, number, number][] = [
      ["no output", id(), s.jobId, CONTENT, NOW + 10, NOW],
      ["already sent", sent.job.jobId, s.jobId, CONTENT, NOW + 10, NOW],
      ["other digest", fresh(), s.jobId, digest("other"), NOW + 10, NOW],
      ["card", fresh("approval_card_request"), s.jobId, CONTENT, NOW + 10, NOW],
      ["other time", fresh(), s.jobId, CONTENT, NOW + 10, NOW + 1],
      ["cancelled input", fresh(), cancelled.jobId, CONTENT, NOW + 10, NOW],
      ["unknown input", fresh(), id(), CONTENT, NOW + 10, NOW],
      ["longer than input", fresh(), s.jobId, CONTENT, NOW + HOUR + 1, NOW],
    ];
    for (const [name, job, inputJobId, candidate, expiresAt, at] of cases) {
      expect(() => db.run(INSERT, [job, inputJobId, candidate, `results/${id()}`, expiresAt, id(), at]), name).toThrow();
    }
    expect(() => db.run(INSERT, [fresh(), s.jobId, CONTENT, `results/${id()}` + "\u0000", NOW + 10, id(), NOW])).toThrow();
    expect(() => db.run("UPDATE frontdoor_reply_candidates SET expires_at = expires_at + 1")).toThrow("frontdoor_reply_fixed");
    expect(() => db.run("DELETE FROM frontdoor_reply_candidates")).toThrow("frontdoor_reply_fixed");
    // 조건을 모두 맞춘 줄은 들어간다(위 거절이 다른 조건 때문이 아님을 확인한다).
    const ok = fresh();
    db.run(INSERT, [ok, s.jobId, CONTENT, `results/${id()}`, NOW + 10, id(), NOW]);
  });
  expect(rows(path, "SELECT COUNT(*) AS n FROM frontdoor_reply_candidates")).toEqual([{ n: 2 }]);
});

test("두 갈래: 작업자 갈래(frontDoorCandidateRef)는 자체 등록이 달린 출력을 근거로 쓰지 않는다. 같은 digest의 거짓 결과 보고가 있어도 그 출력으로는 자리를 내지 않고, 등록 없이 따로 낸 출력이 있을 때만 낸다", () => {
  const ledger = ready(open(tempPath()));
  const s = input(ledger);
  const reg = self(s);
  must(ledger.recordFrontDoorOutput(output(ledger, reg)));
  expect(selfRead(ledger)).toMatchObject({ known: true, value: { ref: reg.storedRef, inputJobId: s.jobId } });
  // 같은 digest의 결과 보고(작업자 결과 자리).
  const run = startedWorker(ledger);
  const workerRef = `results/${id()}`;
  must(ledger.applyReceipt({ action: "receipt_accepted", receiptId: id(), runId: run.runId, instructionRequestId: run.requestId, instruction: "task_start", bodyDigest: digest("a"), now: NOW }, run.from));
  must(ledger.applyReceipt({ action: "receipt_started", receiptId: id(), runId: run.runId, instructionRequestId: run.requestId, bodyDigest: digest("s"), now: NOW }, run.from));
  must(ledger.applyReceipt({ action: "receipt_stopped", receiptId: id(), runId: run.runId, exit: "completed", bodyDigest: digest("t"), now: NOW + 1 }, run.from));
  must(ledger.recordReport({ reportId: id(), action: "report_result", runId: run.runId, bodyDigest: digest("r"), storedRef: workerRef, resultDigest: CONTENT, signal: null, now: NOW + 2 }, run.from));
  expect(workerRead(ledger)).toEqual({ known: true, value: null });
  sendOutput(ledger, "reply_candidate", { candidateDigest: CONTENT });
  expect(workerRead(ledger)).toEqual({ known: true, value: { ref: workerRef } });
});

test("자체 갈래: 묻는 현관의 등록 + 그 낸 출력 + 입력의 원 현관 queued·미취소·미잊음 + min(등록 기한, 원문 만료) 전 + 지금 두 세대일 때만 낸다. 만료는 1ms 전 있음·정각 없음, 같은 고정 문구를 A·B에 낸 뒤 A만 잊으면 B, 둘 다 잊으면 없음", () => {
  let now = NOW;
  const path = tempPath();
  const ledger = ready(open(path, { clock: () => now }));
  const a = input(ledger, { sourceRef: { ref: `source-store/${id()}`, digest: digest("a"), expiresAt: NOW + HOUR } });
  const b = input(ledger, { sourceRef: { ref: `source-store/${id()}`, digest: digest("b"), expiresAt: NOW + 2 * HOUR } });
  const regA = self(a);
  const regB = self(b);
  const outA = output(ledger, regA);
  must(ledger.recordFrontDoorOutput(outA));
  // B의 등록 기한은 원문 만료보다 이르다(등록 기한에서 닫힌다).
  must(ledger.recordFrontDoorOutput(output(ledger, { ...regB, expiresAt: NOW + 90 * 60_000 })));
  const jobB = (selfRead(ledger) as { value: { jobId: string } }).value.jobId;
  expect(selfRead(ledger)).toEqual({
    known: true,
    value: {
      ref: regB.storedRef,
      jobId: jobB,
      inputJobId: b.jobId,
      candidateDigest: CONTENT,
      requestDigest: digest(`reply ${jobB}`),
      stopGeneration: 0,
      executionGeneration: 1,
      closesAt: NOW + 90 * 60_000,
      checkedAt: NOW,
    },
  });
  // 같은 digest의 등록 둘은 늦게 닫히는 차례로 모두 나온다(앞 등록의 파일이 없으면 부르는 쪽이 다음을 본다).
  expect(selfAll(ledger)).toMatchObject({ known: true, value: [{ inputJobId: b.jobId }, { inputJobId: a.jobId, closesAt: NOW + HOUR }] });
  expect(ledger.frontDoorSelfCandidateOpen({ recipient: "front-door", jobId: outA.jobId })).toMatchObject({ known: true, value: { inputJobId: a.jobId } });
  expect(ledger.frontDoorSelfCandidateOpen({ recipient: "front-door", jobId: id() })).toEqual({ known: true, value: null });
  expect(selfRead(ledger, digest("모르는 글"))).toEqual({ known: true, value: null });
  expect(() => ledger.frontDoorSelfCandidate({ recipient: "supervisor", candidateDigest: CONTENT })).toThrow(LedgerInputError);
  now = NOW + 90 * 60_000 - 1;
  expect(selfRead(ledger)).toMatchObject({ known: true, value: { inputJobId: b.jobId } });
  now = NOW;
  // A만 잊는다: 남은 것은 B다.
  now = NOW + 1;
  must(ledger.applyFrontDoorForget({ sender: "front-door", jobId: id(), requestDigest: digest("forget a"), sourceRef: a.sourceRef.ref, now: NOW + 1 }));
  now = NOW;
  expect(selfAll(ledger)).toMatchObject({ known: true, value: [{ inputJobId: b.jobId }] });
  // B의 등록 기한 정각에 닫히고, 그 관측이 남아 시계를 되돌려도 다시 열리지 않는다.
  now = NOW + 90 * 60_000;
  expect(selfRead(ledger)).toEqual({ known: true, value: null });
  now = NOW;
  expect(selfRead(ledger)).toEqual({ known: true, value: null });
  expect(ledger.frontDoorSelfCandidateOpen({ recipient: "front-door", jobId: jobB })).toEqual({ known: true, value: null });
  must(ledger.applyFrontDoorForget({ sender: "front-door", jobId: id(), requestDigest: digest("forget b"), sourceRef: b.sourceRef.ref, now: NOW + 1 }));
  expect(selfRead(ledger)).toEqual({ known: true, value: null });
  // 시계를 되돌려도(다시 연 장부) 잊은 입력의 등록은 다시 열리지 않는다.
  ledger.close();
  const earlier = ready(open(path, { clock: () => NOW - 1 }));
  expect(selfRead(earlier)).toEqual({ known: true, value: null });
  expect(earlier.frontDoorReplyRetention()).toEqual({
    known: true,
    value: expect.arrayContaining([
      { ref: regA.storedRef, jobId: outA.jobId, inputJobId: a.jobId, closesAt: NOW + 1, closed: true },
      { ref: regB.storedRef, jobId: jobB, inputJobId: b.jobId, closesAt: NOW, closed: true },
    ]),
  });
});

test("자체 갈래: 취소, 정지(세대 바뀜), 열린 정지 준비는 닫는다. 장부 시계가 무효면 모름(clock_unavailable)이고 고장으로 표시하지 않는다", () => {
  let now: number = NOW;
  const ledger = ready(open(tempPath(), { clock: () => now }));
  const s = input(ledger);
  must(ledger.recordFrontDoorOutput(output(ledger, self(s))));
  expect(selfRead(ledger).known).toBe(true);
  now = Number.NaN;
  expect(selfRead(ledger)).toEqual({ known: false, reason: "clock_unavailable" });
  now = NOW;
  expect(ledger.health()).toEqual({ writable: true });
  must(ledger.applyFrontDoorStopPrepare({ sender: "front-door", jobId: id(), requestDigest: digest("stop prepare"), stopGeneration: 1, now: NOW }));
  expect(selfRead(ledger)).toEqual({ known: true, value: null });
  must(ledger.applyFrontDoorStopCommit({ sender: "front-door", jobId: id(), requestDigest: digest("stop commit"), stopGeneration: 1, now: NOW }));
  must(ledger.releaseStop({ generation: 1, now: NOW }));
  expect(selfRead(ledger)).toEqual({ known: true, value: null });

  const other = ready(open(tempPath()));
  const t = input(other);
  must(other.recordFrontDoorOutput(output(other, self(t))));
  must(other.applyFrontDoorCancel({ sender: "front-door", jobId: id(), requestDigest: digest("cancel"), inputJobId: t.jobId, now: NOW }));
  expect(selfRead(other)).toEqual({ known: true, value: null });
  // 취소는 사용만 닫고 보존 목록의 기한은 그대로다(물리 삭제는 기한·잊음에서).
  expect(other.frontDoorReplyRetention()).toMatchObject({ known: true, value: [{ inputJobId: t.jobId, closesAt: NOW + HOUR, closed: false }] });
});

test("자체 갈래의 방어(원 SQL로 만든 장부): 입력이 그 현관의 queued 작업이 아니거나, 입력의 원문 만료가 등록보다 일찍 닫히면 내지 않는다", () => {
  let now = NOW;
  const path = tempPath();
  const ledger = ready(open(path, { clock: () => now }));
  const s = input(ledger);
  const reg = self(s);
  must(ledger.recordFrontDoorOutput(output(ledger, reg)));
  const plain = id();
  must(ledger.enqueueInput({ requestId: plain, source: "admin", sourceRef: { ref: `source-store/${id()}`, expiresAt: NOW + HOUR }, receivedAt: NOW }));
  ledger.close();
  // 등록 트리거를 잠시 내리고 일반 접수만 있는 입력에 등록을 붙인 뒤 같은 정의로 되살린다(다시 열기의 스키마 대조를 통과한다).
  // 앞 입력의 원문 만료는 잊음 표식 없이 등록 기한보다 일찍 당긴다.
  const plainDigest = digest("plain");
  raw(path, (db) => {
    const proven = (db.query("SELECT sql FROM sqlite_master WHERE name = 'frontdoor_reply_candidates_proven'").get() as { sql: string }).sql;
    db.run("DROP TRIGGER frontdoor_reply_candidates_proven");
    const job = id();
    db.run("INSERT INTO frontdoor_sent_outputs (recipient, job_id, action, candidate_digest, stop_generation, execution_generation, recorded_at) VALUES ('front-door', ?, 'reply_candidate', ?, 0, 1, ?)", [job, plainDigest, NOW]);
    db.run("INSERT INTO frontdoor_reply_candidates (recipient, job_id, input_job_id, candidate_digest, stored_ref, expires_at, producer_kind, dedupe_key, recorded_at) VALUES ('front-door', ?, ?, ?, ?, ?, 'tool', ?, ?)", [
      job,
      plain,
      plainDigest,
      `results/${id()}`,
      NOW + HOUR,
      id(),
      NOW,
    ]);
    db.run("INSERT INTO frontdoor_sent_jobs (recipient, job_id, action, request_digest, recorded_at) VALUES ('front-door', ?, 'reply_candidate', ?, ?)", [job, digest("plain job"), NOW]);
    db.run(proven);
    db.run("UPDATE inputs SET source_expires_at = ? WHERE request_id = ?", [NOW + 10, s.jobId]);
  });
  const l = open(path, { clock: () => now });
  expect(selfRead(l, plainDigest)).toEqual({ known: true, value: null });
  now = NOW + 9;
  expect(selfRead(l)).toMatchObject({ known: true, value: { closesAt: NOW + 10 } });
  now = NOW + 10;
  expect(selfRead(l)).toEqual({ known: true, value: null });
  // 정각에 본 닫힘이 남아 보존 목록에도 닫힘이고, 시계를 되돌려도 다시 열리지 않는다.
  expect(l.frontDoorReplyRetention()).toMatchObject({ known: true, value: expect.arrayContaining([{ ref: reg.storedRef, jobId: expect.any(String), inputJobId: s.jobId, closesAt: NOW + 10, closed: true }]) });
  now = NOW + 9;
  expect(selfRead(l)).toEqual({ known: true, value: null });
});

test("트리거(유일 키 셋): 원 SQL의 INSERT OR REPLACE가 다른 출력 키로 이미 쓰인 자리나 호출 키를 다시 쓰면 기존 등록을 지우지 않고 거절한다. UPDATE OR REPLACE도 막힌다", () => {
  const path = tempPath();
  const ledger = ready(open(path));
  const s = input(ledger);
  const t = input(ledger);
  const reg = self(s);
  must(ledger.recordFrontDoorOutput(output(ledger, reg)));
  ledger.close();
  const all = () => rows(path, "SELECT * FROM frontdoor_reply_candidates ORDER BY job_id");
  const before = all();
  const REPLACE =
    "INSERT OR REPLACE INTO frontdoor_reply_candidates (recipient, job_id, input_job_id, candidate_digest, stored_ref, expires_at, producer_kind, dedupe_key, recorded_at) VALUES ('front-door', ?, ?, ?, ?, ?, ?, ?, ?)";
  raw(path, (db) => {
    // SQLite 기본값: 지우는 트리거가 REPLACE의 삭제에 돌지 않는다. 그래서 INSERT 트리거가 셋 모두를 본다.
    expect(db.query("PRAGMA recursive_triggers").get()).toEqual({ recursive_triggers: 0 });
    const fresh = () => {
      const job = id();
      db.run("INSERT INTO frontdoor_sent_outputs (recipient, job_id, action, candidate_digest, stop_generation, execution_generation, recorded_at) VALUES ('front-door', ?, 'reply_candidate', ?, 0, 1, ?)", [job, CONTENT, NOW]);
      return job;
    };
    // 자리 충돌(다른 출력 키, 다른 호출 키).
    expect(() => db.run(REPLACE, [fresh(), t.jobId, CONTENT, reg.storedRef, NOW + 10, "tool", id(), NOW])).toThrow("frontdoor_reply_fixed");
    // 호출 키 충돌(다른 출력 키, 다른 자리).
    expect(() => db.run(REPLACE, [fresh(), s.jobId, CONTENT, `results/${id()}`, NOW + 10, "test_reply", s.jobId, NOW])).toThrow("frontdoor_reply_fixed");
    expect(() => db.run("UPDATE OR REPLACE frontdoor_reply_candidates SET stored_ref = stored_ref")).toThrow("frontdoor_reply_fixed");
  });
  expect(all()).toEqual(before);
  expect(counts(path)).toMatchObject({ replies: 1 });
});

test("칸의 꼴: UUID 칸은 하이픈 자리까지 포트 문법과 같고, 시험 고정 답의 호출 키는 그 입력 job_id다(원 SQL과 쓰기 포트 모두)", () => {
  const path = tempPath();
  const ledger = ready(open(path));
  const s = input(ledger);
  expect(() => ledger.recordFrontDoorOutput(output(ledger, self(s, { dedupeKey: id() })))).toThrow(LedgerInputError);
  ledger.close();
  const shifted = (u: string) => `${u.slice(0, 7)}-${u.slice(7, 8)}${u.slice(9)}`;
  expect(shifted(id())).toHaveLength(36);
  const INSERT = "INSERT INTO frontdoor_reply_candidates (recipient, job_id, input_job_id, candidate_digest, stored_ref, expires_at, producer_kind, dedupe_key, recorded_at) VALUES ('front-door', ?, ?, ?, ?, ?, ?, ?, ?)";
  raw(path, (db) => {
    const fresh = () => {
      const job = id();
      db.run("INSERT INTO frontdoor_sent_outputs (recipient, job_id, action, candidate_digest, stop_generation, execution_generation, recorded_at) VALUES ('front-door', ?, 'reply_candidate', ?, 0, 1, ?)", [job, CONTENT, NOW]);
      return job;
    };
    const cases: [string, (string | number)[]][] = [
      ["dedupe hyphen", [fresh(), s.jobId, CONTENT, `results/${id()}`, NOW + 10, "tool", shifted(id()), NOW]],
      ["ref hyphen", [fresh(), s.jobId, CONTENT, `results/${shifted(id())}`, NOW + 10, "tool", id(), NOW]],
      ["test_reply other key", [fresh(), s.jobId, CONTENT, `results/${id()}`, NOW + 10, "test_reply", id(), NOW]],
    ];
    for (const [name, values] of cases) expect(() => db.run(INSERT, values), name).toThrow();
    db.run(INSERT, [fresh(), s.jobId, CONTENT, `results/${id()}`, NOW + 10, "test_reply", s.jobId, NOW]);
  });
  expect(counts(path)).toMatchObject({ replies: 1 });
});

test("쓰기의 자격 시각: 부르는 쪽의 now가 원문 만료 1ms 전이어도 트랜잭션 안 장부 시각이 정각이면 닫혀 셋 다 0이고, 장부 시각이 무효면 닫힌다", () => {
  let now: number = NOW + HOUR;
  const path = tempPath();
  const ledger = ready(open(path, { clock: () => now }));
  now = NOW;
  const s = input(ledger);
  now = NOW + HOUR;
  expect(ledger.recordFrontDoorOutput(output(ledger, self(s), { now: NOW + HOUR - 1 }))).toEqual({ ok: false, reason: "input_expired" });
  now = Number.NaN;
  expect(ledger.recordFrontDoorOutput(output(ledger, self(s), { now: NOW }))).toMatchObject({ ok: false });
  now = NOW + HOUR - 1;
  // 기록 시각은 그대로 min(now, 장부 시각)이다.
  must(ledger.recordFrontDoorOutput(output(ledger, self(s), { now: NOW + 5 })));
  ledger.close();
  expect(counts(path)).toEqual({ outputs: 1, replies: 1, jobs: 1 });
  expect(rows(path, "SELECT recorded_at FROM frontdoor_reply_candidates")).toEqual([{ recorded_at: NOW + 5 }]);
});

test("닫힘 관측: 장부 시각으로 기한 정각에 본 닫힘은 남아, 다시 연 장부의 더 이른 시계로도 등록이 열리지 않는다. 관측 줄은 기한 전 시각으로 넣을 수 없고 고치거나 지울 수 없다", () => {
  let now = NOW;
  const path = tempPath();
  const ledger = ready(open(path, { clock: () => now }));
  const s = input(ledger);
  const t = input(ledger);
  must(ledger.recordFrontDoorOutput(output(ledger, self(s))));
  const other = output(ledger, self(t), { candidateDigest: digest("다른 답") });
  must(ledger.recordFrontDoorOutput(other));
  now = NOW + HOUR;
  expect(selfRead(ledger)).toEqual({ known: true, value: null });
  ledger.close();
  expect(rows(path, "SELECT closed_at FROM frontdoor_reply_closures")).toEqual([{ closed_at: NOW + HOUR }]);
  const earlier = ready(open(path, { clock: () => NOW }));
  expect(selfRead(earlier)).toEqual({ known: true, value: null });
  // 관측하지 않은 다른 digest의 등록은 그대로 열려 있다.
  expect(selfRead(earlier, digest("다른 답"))).toMatchObject({ known: true, value: { inputJobId: t.jobId } });
  expect(earlier.frontDoorReplyRetention()).toMatchObject({ known: true, value: expect.arrayContaining([expect.objectContaining({ inputJobId: s.jobId, closed: true }), expect.objectContaining({ inputJobId: t.jobId, closed: false })]) });
  earlier.close();
  raw(path, (db) => {
    expect(() => db.run("INSERT INTO frontdoor_reply_closures (recipient, job_id, closed_at) VALUES ('front-door', ?, ?)", [other.jobId, NOW + 1])).toThrow("frontdoor_reply_closure_unproven");
    expect(() => db.run("UPDATE frontdoor_reply_closures SET closed_at = closed_at + 1")).toThrow("frontdoor_reply_fixed");
    expect(() => db.run("DELETE FROM frontdoor_reply_closures")).toThrow("frontdoor_reply_fixed");
    expect(() => db.run("INSERT OR REPLACE INTO frontdoor_reply_closures (recipient, job_id, closed_at) SELECT recipient, job_id, closed_at + 1 FROM frontdoor_reply_closures")).toThrow("frontdoor_reply_closure_unproven");
  });
  expect(rows(path, "SELECT COUNT(*) AS n FROM frontdoor_reply_closures")).toEqual([{ n: 1 }]);
});

test("만료 관측: 조회가 읽기에서 유효한 시각으로 만료를 본 뒤 쓰기 안의 시각만 무효이면 그 닫힘을 적고 clock_unavailable이다. 더 이른 시계로 다시 열어도 열린 등록이 없다", () => {
  const path = tempPath();
  const end = NOW + HOUR;
  let next: number[] = [];
  const shared = createSharedClock({ now: () => next.shift() ?? NOW });
  const l = ready(open(path, { clock: () => shared.now() }));
  const s = input(l);
  must(l.recordFrontDoorOutput(output(l, self(s))));
  next = [end, Number.NaN];
  expect(selfAll(l)).toEqual({ known: false, reason: "clock_unavailable" });
  expect(l.frontDoorReplyRetention()).toMatchObject({ known: true, value: [{ closed: true }] });
  l.close();
  const restarted = ready(open(path, { clock: () => end - 1 }));
  expect(selfAll(restarted)).toEqual({ known: true, value: [] });
  restarted.close();
});

test("만료 관측(closeExpiredFrontDoorReplies): 부르는 쪽이 유효한 시계로 본 시각(observedAt)과 장부 시각 중 늦은 쪽으로 닫고, 장부 시각만 무효이면 observedAt으로 확정되는 닫힘만 적고 clock_unavailable이다. 열린 등록은 닫지 않는다", () => {
  let at = NOW;
  const l = ready(open(tempPath(), { clock: () => at }));
  const early = input(l, { sourceRef: { ref: `source-store/${id()}`, digest: digest("early"), expiresAt: NOW + 10 } });
  const late = input(l);
  const outEarly = output(l, self(early));
  const outLate = output(l, self(late));
  must(l.recordFrontDoorOutput(outEarly));
  must(l.recordFrontDoorOutput(outLate));
  const jobIds = [outEarly.jobId, outLate.jobId];
  // 장부 시각으로는 아직 열려 있다.
  at = NOW + 9;
  expect(l.closeExpiredFrontDoorReplies({ recipient: "front-door", jobIds })).toEqual({ known: true, value: [] });
  at = Number.NaN;
  expect(l.closeExpiredFrontDoorReplies({ recipient: "front-door", jobIds })).toEqual({ known: false, reason: "clock_unavailable" });
  expect(l.frontDoorReplyRetention()).toMatchObject({ known: true, value: [{ closed: false }, { closed: false }] });
  expect(l.closeExpiredFrontDoorReplies({ recipient: "front-door", jobIds, observedAt: NOW + 10 })).toEqual({ known: false, reason: "clock_unavailable" });
  at = NOW + 9;
  expect(l.closeExpiredFrontDoorReplies({ recipient: "front-door", jobIds, observedAt: NOW + 10 })).toEqual({ known: true, value: [outEarly.jobId] });
  const kept = l.frontDoorReplyRetention();
  if (!kept.known) throw new Error("보존 목록 모름");
  expect(kept.value.map((row) => [row.jobId, row.closed]).sort()).toEqual([[outEarly.jobId, true], [outLate.jobId, false]].sort());
});

// 장부는 결과 보관소의 참조 꼴을 따로 적어 둔다(src/ledger/에서 감독 코드를 import하지 않는다). 두 꼴이 갈리면 보관소가 만든 참조를
// 장부가 거절하거나 보관소가 받지 않는 참조를 장부가 등록한다. 보관소 쪽은 참조 꼴만 보고 invalid를 내는 deleteStored로 잰다.
// 표본의 바탕은 보관소가 storeReply로 실제 낸 참조다. 그 자리는 randomUUID(v4)가 아니라 보관소가 해시로 짓는 꼴이라, 장부가 v4만
// 받게 좁아져도 여기서 갈린다. 출력 job_id를 고정해 참조도 고정이고, 대문자 표본이 원래 참조와 다름을 함께 확인한다.
test("자체 후보의 저장 참조 꼴은 결과 보관소(result-store.ts)의 참조 꼴과 같다", () => {
  const records = new Map<string, Uint8Array>();
  const backend: ResultBackend = {
    putNew: (key, bytes) => {
      if (records.has(key)) return { status: "exists" };
      records.set(key, bytes.slice());
      return { status: "stored" };
    },
    read: (key) => {
      const bytes = records.get(key);
      return bytes === undefined ? { status: "absent" } : { status: "ok", bytes: bytes.slice() };
    },
    readRange: () => ({ status: "absent" }),
    remove: () => ({ status: "absent" }),
    has: () => ({ status: "absent" }),
    keys: () => ({ status: "ok", keys: [] }),
  };
  const body = new TextEncoder().encode("답 글");
  const stored = storeReply(backend, { outputJobId: "6f1c2a4e-9b3d-4c8a-a2e1-0d5f7b9c3e81", inputJobId: id(), digest: digest("답 글"), body, now: NOW, expiresAt: NOW + 60_000 });
  if (stored.status !== "stored") throw new Error(`보관소가 참조를 내지 않음: ${stored.status}`);
  const issued = stored.ref;
  expect(issued.toUpperCase()).not.toBe(issued);
  const slot = issued.slice(issued.indexOf("/") + 1);
  const ledger = ready(open(tempPath()));
  const samples = [
    issued,
    issued.toUpperCase(),
    `results/${slot.toUpperCase()}`,
    `results/${id()}`,
    `result/${slot}`,
    `results/${slot}x`,
    `xresults/${slot}`,
    `results/${slot.replaceAll("-", "")}`,
    `results/${slot}\n`,
    `results//${slot}`,
    "results/",
    "",
  ];
  const ledgerTakes = (ref: string) => {
    try {
      ledger.frontDoorReplyRefRegistered({ storedRef: ref });
      return true;
    } catch (error) {
      if (error instanceof LedgerInputError) return false;
      throw error;
    }
  };
  const storeTakes = (ref: string) => deleteStored(backend, ref).status !== "invalid";
  expect(storeTakes(samples[0] as string)).toBe(true);
  expect(samples.map((ref) => [ref, ledgerTakes(ref)])).toEqual(samples.map((ref) => [ref, storeTakes(ref)]));
  ledger.close();
});
