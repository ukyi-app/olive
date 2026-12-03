// 판 18(0018-frontdoor-test-reply-marks, 시험 고정 답의 대기 표식, D-233) 이관과 쓰기·읽기: 빈 장부, 앞 판 장부 올리기, 커밋 전 끊김,
// 올린 장부를 앞 판 코드로 열기(too_new), 입력 적용과 한 트랜잭션인 표식(새 admin queued에만), 원 SQL 쓰기를 막는 트리거, 열린 표식 읽기.
// 앞 판 코드는 판 목록을 그 앞에서 끊어 연 장부로 대신한다. ID·digest·시각은 이 시험이 지어낸 값이다.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { type FrontDoorInputSubmitInput, type Ledger, LedgerInputError, loadMigrations, openLedger } from "../../src/ledger/index.ts";
import { clock, digest, id, must, NOW, open, ready, tempPath } from "./helpers.ts";

const FILE = "0018-frontdoor-test-reply-marks.sql";
const VERSION = loadMigrations().findIndex((m) => m.name === FILE) + 1;
const PREVIOUS = loadMigrations()[VERSION - 2]?.name;
const BEFORE = () => loadMigrations().slice(0, VERSION - 1);
const THROUGH = () => loadMigrations().slice(0, VERSION);
const HOUR = 3_600_000;
const NEW_OBJECTS = [
  "frontdoor_test_reply_marks",
  "frontdoor_test_reply_marks_fixed",
  "frontdoor_test_reply_marks_no_replace",
  "frontdoor_test_reply_marks_permanent",
  "frontdoor_test_reply_marks_proven",
].sort();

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
const marked = (over: Partial<FrontDoorInputSubmitInput> = {}) => submit({ testReplyMark: { replyJobId: id() }, ...over });
const marks = (path: string) => rows(path, "SELECT * FROM frontdoor_test_reply_marks ORDER BY marked_at, input_job_id");
const openMarks = (ledger: Ledger) => ledger.frontDoorTestReplyMarks({ sender: "front-door" });

test("이관: 빈 장부는 이 판까지 적용하고 새 표는 비어 있다. 판은 바로 앞 판 다음이다", () => {
  expect(VERSION).toBe(Number.parseInt(FILE, 10));
  const path = tempPath();
  open(path, { migrations: THROUGH() }).close();
  expect(rows(path, "SELECT version, name FROM ledger_migrations WHERE version >= ? ORDER BY version", VERSION - 1)).toEqual([
    { version: VERSION - 1, name: PREVIOUS },
    { version: VERSION, name: FILE },
  ]);
  expect(marks(path)).toEqual([]);
});

test("이관: 입력이 있는 앞 판 장부를 올리면 기존 줄과 정의는 그대로이고 새 이름만 더해지며 과거 입력에 표식이 생기지 않는다. 앞 판 코드는 표식을 싣는 적용을 거절한다. 올린 장부는 앞 판 코드로 열지 않는다(too_new)", () => {
  const path = tempPath();
  const old = ready(open(path, { migrations: BEFORE() }));
  expect(must(old.applyFrontDoorInput(submit())).job.outcome).toBe("queued");
  // 앞 판 코드에서 표식을 실은 적용은 입력째 되돌린다(접수만 남고 표식이 없으면 고정 답을 잃는다).
  const refusedOld = marked();
  expect(old.applyFrontDoorInput(refusedOld)).toEqual({ ok: false, reason: "transition_denied" });
  expect(openMarks(old)).toEqual({ known: true, value: [] });
  old.close();
  expect(rows(path, "SELECT COUNT(*) AS n FROM inputs WHERE request_id = ?", refusedOld.jobId)).toEqual([{ n: 0 }]);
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
  const after = kept();
  expect(after.filter((_, i) => tables[i] !== "ledger_migrations")).toEqual(before.filter((_, i) => tables[i] !== "ledger_migrations"));
  expect(rows(path, "PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }]);
  expect(rows(path, "PRAGMA foreign_key_check")).toEqual([]);
  expect(marks(path)).toEqual([]);
  expect(openLedger(path, { clock, mode: "reopen", migrations: BEFORE() })).toMatchObject({ ok: false, reason: "too_new" });
});

test("이관: 이 판의 이관이 커밋 전에 끊기면 앞 판 장부 그대로이고(앞 판 코드로 열린다), 다시 열면 한 번 적용한다", () => {
  const path = tempPath();
  const old = ready(open(path, { migrations: BEFORE() }));
  must(old.applyFrontDoorInput(submit()));
  old.close();
  const schema = () => rows(path, "SELECT type, name, sql FROM sqlite_master ORDER BY type, name");
  const versions = () => rows(path, "SELECT version FROM ledger_migrations ORDER BY version");
  const schemaBefore = schema();
  const versionsBefore = versions();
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
  expect(marks(path)).toEqual([]);
});

test("쓰기: 표식은 새 admin 입력의 queued 확정과 한 트랜잭션에 그때의 두 세대·배정 job_id로 적힌다. 재전달·alert·refused·앞서 들어온 입력·표식 없는 적용에는 적지 않는다", () => {
  const path = tempPath();
  const ledger = ready(open(path));
  const first = marked();
  expect(must(ledger.applyFrontDoorInput(first)).job.outcome).toBe("queued");
  // 같은 본문의 재전달(다른 배정 값을 실어도)은 existing이고 표식을 바꾸지 않는다.
  expect(must(ledger.applyFrontDoorInput({ ...first, testReplyMark: { replyJobId: id() } })).outcome).toBe("existing");
  expect(must(ledger.applyFrontDoorInput(marked({ source: "alert" }))).job.outcome).toBe("queued");
  expect(must(ledger.applyFrontDoorInput(marked({ stopGeneration: 9 }))).job.outcome).toBe("refused");
  expect(must(ledger.applyFrontDoorInput(submit())).job.outcome).toBe("queued");
  // 일반 접수로 먼저 들어온 같은 요청 ID(과거 대기열)는 현관이 확정해도 표식이 없다.
  const earlier = marked();
  must(ledger.enqueueInput({ requestId: earlier.jobId, source: "admin", sourceRef: { ref: earlier.sourceRef.ref, expiresAt: earlier.sourceRef.expiresAt }, receivedAt: NOW }));
  expect(must(ledger.applyFrontDoorInput(earlier)).job.outcome).toBe("queued");
  expect(() => ledger.applyFrontDoorInput(marked({ testReplyMark: { replyJobId: "x" } }))).toThrow(LedgerInputError);
  const same = submit();
  expect(() => ledger.applyFrontDoorInput({ ...same, testReplyMark: { replyJobId: same.jobId } })).toThrow(LedgerInputError);
  ledger.close();
  expect(marks(path)).toEqual([
    {
      sender: "front-door",
      input_job_id: first.jobId,
      stop_generation: 0,
      execution_generation: 1,
      producer_kind: "test_reply",
      dedupe_key: first.jobId,
      reply_job_id: first.testReplyMark?.replyJobId,
      marked_at: NOW,
    },
  ]);
});

test("쓰기: 표식을 적지 못하면(끊김) 입력 적용 전체가 없고, 같은 본문의 재전달이 처음처럼 입력과 표식을 함께 적는다", () => {
  const path = tempPath();
  let fail = true;
  const ledger = ready(
    open(path, {
      faults: {
        at(point: string) {
          if (fail && point === "frontdoor_input:before_commit") throw new Error("주입한 실패");
        },
      },
    }),
  );
  const s = marked();
  const failed = ledger.applyFrontDoorInput(s);
  expect(failed.ok).toBe(false);
  ledger.close();
  expect(rows(path, "SELECT COUNT(*) AS n FROM inputs WHERE request_id = ?", s.jobId)).toEqual([{ n: 0 }]);
  expect(marks(path)).toEqual([]);
  fail = false;
  const again = ready(open(path));
  expect(must(again.applyFrontDoorInput(s)).job.outcome).toBe("queued");
  again.close();
  expect((marks(path) as { input_job_id: string }[]).map((m) => m.input_job_id)).toEqual([s.jobId]);
});

test("트리거: 원 SQL로는 확정된 새 admin 입력과 같은 쓰기가 아닌 표식을 넣지 못하고, 표식을 고치거나 지우지 못한다", () => {
  const path = tempPath();
  const ledger = ready(open(path));
  const s = marked();
  must(ledger.applyFrontDoorInput(s));
  const late = submit();
  must(ledger.applyFrontDoorInput(late));
  ledger.close();
  const insert = (inputJobId: string, at: number, output = id()) =>
    raw(path, (db) =>
      db
        .query("INSERT INTO frontdoor_test_reply_marks (sender, input_job_id, stop_generation, execution_generation, producer_kind, dedupe_key, reply_job_id, marked_at) VALUES ('front-door', ?, 0, 1, 'test_reply', ?, ?, ?)")
        .run(inputJobId, inputJobId, output, at),
    );
  expect(() => insert(late.jobId, NOW + 1)).toThrow("frontdoor_test_reply_unproven");
  expect(() => insert(s.jobId, NOW)).toThrow("frontdoor_test_reply_fixed");
  expect(() => raw(path, (db) => db.run("UPDATE frontdoor_test_reply_marks SET stop_generation = 5"))).toThrow("frontdoor_test_reply_fixed");
  expect(() => raw(path, (db) => db.run("DELETE FROM frontdoor_test_reply_marks"))).toThrow("frontdoor_test_reply_fixed");
  expect((marks(path) as unknown[]).length).toBe(1);
});

// 원 SQL로 표식 한 줄을 넣는다(코드 밖 쓰기). 트리거만이 막는다.
const rawMark = (path: string, inputJobId: string, at: number) =>
  raw(path, (db) =>
    db
      .query("INSERT INTO frontdoor_test_reply_marks (sender, input_job_id, stop_generation, execution_generation, producer_kind, dedupe_key, reply_job_id, marked_at) VALUES ('front-door', ?, 0, 1, 'test_reply', ?, ?, ?)")
      .run(inputJobId, inputJobId, id(), at),
  );

test("트리거: 같은 시각이라도 뒤에 다른 입력이 들어온 과거 입력(허용 꺼짐 때 접수, 일반 접수 뒤 현관 확정)에는 원 SQL 표식을 넣지 못하고 장부 읽기도 내지 않는다", () => {
  let now = NOW;
  const path = tempPath();
  const ledger = ready(open(path, { clock: () => now }));
  const past = submit();
  expect(must(ledger.applyFrontDoorInput(past)).job.outcome).toBe("queued");
  const earlier = marked();
  must(ledger.enqueueInput({ requestId: earlier.jobId, source: "admin", sourceRef: { ref: earlier.sourceRef.ref, expiresAt: earlier.sourceRef.expiresAt }, receivedAt: NOW }));
  expect(must(ledger.applyFrontDoorInput(earlier)).job.outcome).toBe("queued");
  for (let i = 0; i < 3; i += 1) must(ledger.applyFrontDoorInput(submit({ now: NOW + 1000 + i })));
  ledger.close();
  expect(() => rawMark(path, past.jobId, NOW)).toThrow("frontdoor_test_reply_unproven");
  expect(() => rawMark(path, earlier.jobId, NOW)).toThrow("frontdoor_test_reply_unproven");
  expect(marks(path)).toEqual([]);
  now = NOW + 5000;
  const again = ready(open(path, { clock: () => now }));
  expect(openMarks(again)).toEqual({ known: true, value: [] });
  again.close();
});

test("트리거의 남는 길: 가장 최근 입력이 같은 시각에 일반 접수로 먼저 들어왔으면 코드는 표식을 적지 않지만 원 SQL 표식은 그 뒤 다른 입력이 오기 전까지 들어간다", () => {
  const path = tempPath();
  const ledger = ready(open(path));
  const earlier = marked();
  must(ledger.enqueueInput({ requestId: earlier.jobId, source: "admin", sourceRef: { ref: earlier.sourceRef.ref, expiresAt: earlier.sourceRef.expiresAt }, receivedAt: NOW }));
  expect(must(ledger.applyFrontDoorInput(earlier)).job.outcome).toBe("queued");
  ledger.close();
  expect(marks(path)).toEqual([]);
  rawMark(path, earlier.jobId, NOW);
  expect((marks(path) as { input_job_id: string }[]).map((m) => m.input_job_id)).toEqual([earlier.jobId]);
});

test("트리거는 정상 경로를 막지 않는다: 같은 밀리초의 여러 새 입력은 각자 표식을 받고, 재전달은 표식을 바꾸지 않으며, 처음 적용이 되돌려진 입력은 그 사이 다른 입력이 들어와도 재전달이 입력과 표식을 함께 적는다", () => {
  const path = tempPath();
  let fail = true;
  const ledger = ready(
    open(path, {
      faults: {
        at(point: string) {
          if (fail && point === "frontdoor_input:before_commit") throw new Error("주입한 실패");
        },
      },
    }),
  );
  const rolled = marked();
  expect(ledger.applyFrontDoorInput(rolled).ok).toBe(false);
  ledger.close();
  fail = false;
  const again = ready(open(path));
  const same = [marked(), marked(), marked()];
  for (const s of same) expect(must(again.applyFrontDoorInput(s)).job.outcome).toBe("queued");
  expect(must(again.applyFrontDoorInput({ ...same[0]!, testReplyMark: { replyJobId: id() } })).outcome).toBe("existing");
  expect(must(again.applyFrontDoorInput(rolled)).job.outcome).toBe("queued");
  again.close();
  const rows = marks(path) as { input_job_id: string; reply_job_id: string; marked_at: number }[];
  expect(rows.map((m) => m.input_job_id).sort()).toEqual([...same, rolled].map((s) => s.jobId).sort());
  expect(rows.every((m) => m.marked_at === NOW)).toBe(true);
  expect(rows.find((m) => m.input_job_id === same[0]!.jobId)?.reply_job_id).toBe(same[0]!.testReplyMark?.replyJobId);
});

test("트리거 거절: 표식 INSERT가 트리거에 걸리면 장부 고장이 아니라 invariant_violation 거절이고 입력 적용 전체가 되돌려진다. 장부는 계속 쓰고, 표식 없는 같은 적용은 queued다", () => {
  const path = tempPath();
  const ledger = ready(open(path));
  const s = submit();
  // 받은 효과 줄을 앞 시각에 pending으로 따로 적어 두면(src에서 부르는 곳 없는 공개 메서드) 표식의 "같은 시각" 조건이 어긋난다.
  must(ledger.recordFrontDoorJob({ sender: "front-door", jobId: s.jobId, action: "input_submit", requestDigest: s.requestDigest, now: NOW - 1 }));
  expect(ledger.applyFrontDoorInput({ ...s, testReplyMark: { replyJobId: id() } })).toEqual({ ok: false, reason: "invariant_violation" });
  expect(ledger.frontDoorInputSource({ sender: "front-door", inputJobId: s.jobId })).toMatchObject({ known: true, value: null });
  expect(must(ledger.applyFrontDoorInput(marked())).job.outcome).toBe("queued");
  expect(must(ledger.applyFrontDoorInput(s)).job.outcome).toBe("queued");
  ledger.close();
  expect((marks(path) as unknown[]).length).toBe(1);
});

test("읽기: 열린 표식만 적은 차례로 낸다. 취소·잊음·만료(정각 포함)는 내지 않고, 시계가 무효면 clock_unavailable이다", () => {
  let now = NOW;
  const ledger = ready(open(tempPath(), { clock: () => now }));
  const a = marked();
  const b = marked({ sourceRef: { ref: `source-store/${id()}`, digest: digest("b"), expiresAt: NOW + 10 } });
  const c = marked();
  const d = marked();
  for (const s of [a, b, c, d]) must(ledger.applyFrontDoorInput(s));
  must(ledger.applyFrontDoorCancel({ sender: "front-door", jobId: id(), requestDigest: digest("cancel"), inputJobId: c.jobId, now: NOW }));
  must(ledger.applyFrontDoorForget({ sender: "front-door", jobId: id(), requestDigest: digest("forget"), sourceRef: d.sourceRef.ref, now: NOW }));
  const ids = () => {
    const read = openMarks(ledger);
    return read.known ? read.value.map((m) => m.inputJobId) : read;
  };
  now = NOW + 9;
  expect(ids()).toEqual([a.jobId, b.jobId].sort());
  now = NOW + 10;
  expect(ids()).toEqual([a.jobId]);
  const read = openMarks(ledger);
  expect(read).toEqual({ known: true, value: [{ sender: "front-door", inputJobId: a.jobId, stopGeneration: 0, executionGeneration: 1, replyJobId: a.testReplyMark?.replyJobId as string, markedAt: NOW }] });
  now = Number.NaN;
  expect(openMarks(ledger)).toEqual({ known: false, reason: "clock_unavailable" });
  ledger.close();
});
