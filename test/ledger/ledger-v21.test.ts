// 판 21(0021-diagnosis-memos, 진단 메모의 색인)의 표: 이관, 사본, 받지 않는 줄, 바꿀 수 없는 줄, 값의 짝.
// 담고 지우는 흐름은 test/supervisor/memos/memos.test.ts가 본다.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { limits } from "../../src/contract/v1/index.ts";
import { type Ledger, loadMigrations, MEMO_MAX_BYTES, MEMO_RETENTION_MS, openLedger } from "../../src/ledger/index.ts";
import { createFileResultBackend } from "../../src/supervisor/scheduler/result-store-file.ts";
import { ask, diagnosis } from "../supervisor/memos/memo-world.ts";
import { beginSession, clock, digest, id, must, NOW, open, ready, startedWorker, tempDir, tempPath } from "./helpers.ts";

const FILE = "0021-diagnosis-memos.sql";
const VERSION = loadMigrations().findIndex((m) => m.name === FILE) + 1;
const BEFORE = () => loadMigrations().slice(0, VERSION - 1);
const THROUGH = () => loadMigrations().slice(0, VERSION);
const DAY = 86_400_000;
type Row = Record<string, string | number | null>;

function using<T>(path: string, fn: (db: Database) => T): T {
  const db = new Database(path);
  try {
    db.run("PRAGMA foreign_keys = ON");
    return fn(db);
  } finally {
    db.close();
  }
}
const all = (path: string, sql: string) => using(path, (db) => db.query(sql).all());
const insert = (db: Database, row: Row, verb = "INSERT") => db.query(`${verb} INTO diagnosis_memos (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`).run(...Object.values(row));

function backend() {
  const made = createFileResultBackend({ dir: tempDir(), maxRecordBytes: 32_768 });
  if (made.status !== "ok") throw new Error(made.reason);
  return made.backend;
}

// 결과가 확정된 진단 하나와 아직 확정되지 않은 진단 하나.
function seeded(migrations = loadMigrations()) {
  const path = tempPath();
  const ledger = ready(open(path, { migrations }));
  const store = backend();
  const done = ask(ledger);
  const { sessionId } = beginSession(ledger);
  const first = diagnosis(ledger, store, { owner: done.owner, sessionId });
  first.report();
  first.finish();
  return { path, ledger, sessionId, runId: first.runId, owner: done.owner };
}
const good = (runId: string): Row => ({ run_id: runId, memo_digest: digest("memo"), size: 100, asked_at: NOW, kept_at: NOW + 1, expires_at: NOW + 30 * DAY });

test("기한은 부탁받은 때부터 30일이고, 표의 상한은 코드와 계약의 결과 상한과 같다", () => {
  expect([MEMO_RETENTION_MS, MEMO_MAX_BYTES]).toEqual([30 * DAY, limits.RESULT_MAX_BYTES]);
  const { path, ledger, runId } = seeded();
  ledger.close();
  using(path, (db) => {
    insert(db, { ...good(runId), size: MEMO_MAX_BYTES });
    expect(db.query("SELECT expires_at - asked_at AS kept FROM diagnosis_memos").all()).toEqual([{ kept: MEMO_RETENTION_MS }]);
  });
});

test("칸은 이것뿐이다. 글, 원문의 참조, 이름의 칸은 없다", () => {
  const path = tempPath();
  open(path).close();
  expect((all(path, "SELECT name FROM pragma_table_info('diagnosis_memos')") as { name: string }[]).map(({ name }) => name)).toEqual(["run_id", "memo_digest", "size", "asked_at", "kept_at", "expires_at", "closed_at"]);
});

test("나쁜 줄은 표가 받지 않는다", () => {
  const { path, ledger, runId } = seeded();
  ledger.close();
  const bad: [string, Row][] = [
    ["대문자 지문", { memo_digest: digest("memo").toUpperCase() }],
    ["NUL이 든 지문", { memo_digest: `${"a".repeat(64)}\0글` }],
    ["빈 파일", { size: 0 }],
    ["상한을 넘는 파일", { size: MEMO_MAX_BYTES + 1 }],
    ["30일보다 긴 기한", { expires_at: NOW + 30 * DAY + 1 }],
    ["담은 때부터 센 기한", { expires_at: NOW + 1 + 30 * DAY }],
    ["30일보다 짧은 기한", { expires_at: NOW + 30 * DAY - 1 }],
    ["기한에 담음", { kept_at: NOW + 30 * DAY }],
  ];
  using(path, (db) => {
    for (const [name, change] of bad) expect(() => insert(db, { ...good(runId), ...change }), name).toThrow("CHECK constraint failed");
    for (const [name, change] of [["닫힌 채 태어남", { closed_at: NOW + 1 }], ["부탁받은 때가 다름", { asked_at: NOW + 1, expires_at: NOW + 1 + 30 * DAY, kept_at: NOW + 2 }], ["모르는 실행", { run_id: id() }]] as [string, Row][])
      expect(() => insert(db, { ...good(runId), ...change }), name).toThrow("diagnosis_memo_unproven");
    insert(db, good(runId));
    expect(() => insert(db, { ...good(runId), kept_at: NOW + 9 }, "INSERT OR REPLACE")).toThrow("diagnosis_memo_unproven");
  });
});

test("확정되지 않은 진단, 다른 역할, 취소했거나 잊은 부탁의 줄은 태어나지 못한다", () => {
  const { path, ledger, sessionId, owner, runId } = seeded();
  const open_ = diagnosis(ledger, backend(), { owner, sessionId });
  const reader = must(ledger.admitRun({ ...{ kind: "worker", runId: id(), dedupeKey: null, inputRequestId: owner, role: "isolated_reader", snapshotDigest: digest("s"), inputDigest: digest("i"), profileRevision: "p", policyRevision: "p", executorId: "executor/isolated_reader/0/store-b", credential: { account: "acct-a", method: "subscription", revision: "cred-1", digest: digest("c") }, deadlineAt: NOW + 600_000, budgetLeft: 1, now: NOW } })).run.runId;
  ledger.close();
  using(path, (db) => {
    const refused = () => expect(() => insert(db, good(runId))).toThrow("diagnosis_memo_unproven");
    for (const other of [open_.runId, reader]) expect(() => insert(db, good(other))).toThrow("diagnosis_memo_unproven");
    db.run("BEGIN");
    db.run("UPDATE inputs SET cancelled_at = ?", [NOW]);
    refused();
    db.run("ROLLBACK");
    db.run("BEGIN");
    db.run("UPDATE inputs SET source_forgotten = 1, source_digest = NULL");
    refused();
    db.run("ROLLBACK");
    insert(db, good(runId));
  });
});

test("줄은 한 번 닫히는 것 말고는 바뀌지 않고, 닫히기 전에는 지워지지 않는다", () => {
  const { path, ledger, runId } = seeded();
  ledger.close();
  using(path, (db) => {
    insert(db, good(runId));
    const refused = [
      "DELETE FROM diagnosis_memos",
      `UPDATE diagnosis_memos SET asked_at = asked_at + 1, expires_at = expires_at + 1`,
      `UPDATE diagnosis_memos SET asked_at = asked_at + 1, expires_at = expires_at + 1, closed_at = 5`,
      `UPDATE diagnosis_memos SET memo_digest = '${digest("other")}', closed_at = 5`,
      "UPDATE diagnosis_memos SET kept_at = kept_at + 1, closed_at = 5",
      "UPDATE diagnosis_memos SET size = 1, closed_at = 5",
      "UPDATE diagnosis_memos SET closed_at = NULL",
    ];
    for (const sql of refused) expect(() => db.run(sql), sql).toThrow("diagnosis_memo_fixed");
    db.run("UPDATE diagnosis_memos SET closed_at = 5");
    for (const sql of ["UPDATE diagnosis_memos SET closed_at = NULL", "UPDATE diagnosis_memos SET closed_at = 6"]) expect(() => db.run(sql), sql).toThrow("diagnosis_memo_fixed");
    db.run("DELETE FROM diagnosis_memos");
    expect(db.query("SELECT * FROM diagnosis_memos").all()).toEqual([]);
  });
});

// ---- 이관 ----

const OBJECTS = ["diagnosis_memos", "diagnosis_memos_born_open", "diagnosis_memos_close_first", "diagnosis_memos_expiry", "diagnosis_memos_fixed"];
const objectsOf = (path: string) => new Map((all(path, "SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL") as { name: string; sql: string }[]).map((o) => [o.name, o.sql]));

test("이관: 앞 판의 장부를 올리면 기존 줄과 정의는 그대로이고 새 표는 비어 있다. 앞 판의 코드로는 다시 열지 못한다(too_new)", () => {
  const { path, ledger, runId } = seeded(BEFORE());
  // 표가 없는 장부에서는 담은 메모가 없고, 새로 담지도 않는다.
  expect([ledger.peekMemoCount(), ledger.peekMemos({ now: NOW }), ledger.peekMissingMemos({ now: NOW }), ledger.peekMemoSource({ runId, now: NOW })]).toEqual([
    { known: true, value: 0 },
    { known: true, value: { entries: [], held: false } },
    { known: true, value: [] },
    { known: true, value: null },
  ]);
  expect(ledger.recordMemo({ runId, memoDigest: digest("memo"), size: 1, max: 1, now: NOW })).toEqual({ ok: false, reason: "unknown_run" });
  expect(ledger.health()).toEqual({ writable: true });
  ledger.close();
  const previous = objectsOf(path);
  const tables = (all(path, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'ledger_migrations' ORDER BY name") as { name: string }[]).map((t) => t.name);
  const kept = () => tables.map((table) => all(path, `SELECT * FROM ${table} ORDER BY 1`));
  const before = kept();
  const upgraded = openLedger(path, { clock, mode: "reopen", migrations: THROUGH() });
  expect(upgraded).toMatchObject({ ok: true, migrated: { from: VERSION - 1, to: VERSION } });
  if (upgraded.ok) upgraded.ledger.close();
  const current = objectsOf(path);
  expect([...previous].filter(([name, sql]) => current.get(name) !== sql)).toEqual([]);
  expect([...current.keys()].filter((name) => !previous.has(name)).sort()).toEqual(OBJECTS);
  expect(kept()).toEqual(before);
  expect(all(path, "SELECT * FROM diagnosis_memos")).toEqual([]);
  expect(all(path, "PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }]);
  expect(openLedger(path, { clock, mode: "reopen", migrations: BEFORE() })).toMatchObject({ ok: false, reason: "too_new" });
});

test("이관: 커밋 전에 끊기면 앞 판 그대로라 앞 판의 코드로도 열리고, 다시 열면 한 번 적용한다", () => {
  const path = tempPath();
  const old = open(path, { migrations: BEFORE() });
  startedWorker(old);
  old.close();
  const schema = () => all(path, "SELECT type, name, sql FROM sqlite_master ORDER BY type, name");
  const before = schema();
  const faults = {
    at(point: string) {
      if (point === `migration:${VERSION}`) throw new Error("주입한 실패");
    },
  };
  expect(openLedger(path, { clock, mode: "reopen", migrations: THROUGH(), faults })).toMatchObject({ ok: false, reason: "migration_failed" });
  expect(schema()).toEqual(before);
  open(path, { migrations: BEFORE() }).close();
  const again = openLedger(path, { clock, mode: "reopen", migrations: THROUGH() });
  expect(again).toMatchObject({ ok: true, migrated: { from: VERSION - 1, to: VERSION } });
  if (again.ok) again.ledger.close();
});

test("앞 감독이 만든 장부의 사본을 새 감독이 열면 올라가고, 대조가 끝나기 전에는 메모를 담지 않는다", () => {
  const { ledger, runId } = seeded(BEFORE());
  const copy = join(tempDir(), "copy.db");
  must(ledger.createSnapshot({ path: copy, maxBytes: 64 * 1024 * 1024 }));
  ledger.close();
  const opened = openLedger(copy, { clock, mode: "reopen" });
  expect(opened).toMatchObject({ ok: true, migrated: { from: VERSION - 1, to: loadMigrations().length } });
  const restored = (opened as { ledger: Ledger }).ledger;
  expect(restored.peekMissingMemos({ now: NOW })).toEqual({ known: true, value: [runId] });
  expect(restored.peekMemoSource({ runId, now: NOW })).toMatchObject({ known: true, value: { bar: "snapshot_held", brief: null, result: null } });
  expect(restored.recordMemo({ runId, memoDigest: digest("memo"), size: 1, max: 1, now: NOW })).toEqual({ ok: false, reason: "snapshot_hold" });
  expect(restored.peekMemos({ now: NOW })).toEqual({ known: true, value: { entries: [], held: true } });
  restored.close();
});
