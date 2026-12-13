// 판 14(0014-frontdoor-prepared, 준비 칸) 이관과 트리거: 빈 장부, 현관 작업 기록·사실 줄·실행이 있는 앞 판 장부 올리기, 커밋 전 끊김,
// 올린 장부를 앞 판 코드로 열기, 그리고 원 SQL로 칸을 지우거나 낮추거나 근거 없이 바꾸는 쓰기를 트리거가 막는지. 앞 판 코드는 판 목록을
// 그 앞에서 끊어 연 장부로 대신한다. 판 번호와 앞 판 이름은 이관 파일 이름(FILE) 한 곳에서 나온다(D-213: 먼저 병합되는 쪽이 다음 번호를
// 갖는다). 번호가 바뀌면 FILE과 이 파일 이름만 바꾼다. ID·digest·시각은 이 시험이 지어낸 값이다.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { loadMigrations, openLedger } from "../../src/ledger/index.ts";
import { clock, consumedNonce, digest, grant, id, must, NOW, open, ready, startedWorker, tempPath } from "./helpers.ts";

const FILE = "0014-frontdoor-prepared.sql";
const VERSION = loadMigrations().findIndex((m) => m.name === FILE) + 1;
const PREVIOUS = loadMigrations()[VERSION - 2]?.name;
const BEFORE = () => loadMigrations().slice(0, VERSION - 1);
const THROUGH = () => loadMigrations().slice(0, VERSION);
const NEW_OBJECTS = [
  "frontdoor_prepared",
  "frontdoor_prepared_born_open",
  "frontdoor_prepared_fixed",
  "frontdoor_prepared_lower",
  "frontdoor_prepared_no_replace",
  "frontdoor_prepared_permanent",
  "frontdoor_prepared_proven",
].sort();
// 앞 판까지의 업무 표 전부(이 판이 바꾸지 않아야 하는 줄). 올리기 전 장부의 sqlite_master에서 읽어, 앞 판이 더한 표를 손 목록이
// 빠뜨리지 않게 한다. 이관 기록 표(ledger_migrations)는 새 판 한 줄이 늘므로 뺀다.
function tablesOf(path: string): string[] {
  return (rows(path, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'ledger_migrations' ORDER BY name") as { name: string }[]).map((t) => t.name);
}
// 앞 판들의 사실 표. 올리기 시험이 한 줄씩 넣어 "그대로"가 빈 표끼리의 비교가 되지 않게 한다.
const FACT_TABLES = ["frontdoor_merge_facts", "frontdoor_approval_facts", "frontdoor_publication_facts"];

function rows(path: string, sql: string, ...params: (string | number)[]): unknown[] {
  const raw = new Database(path, { readonly: true });
  try {
    return raw.query(sql).all(...params);
  } finally {
    raw.close();
  }
}

function failAt(point: string) {
  return {
    at(reached: string) {
      if (reached === point) throw new Error(`주입한 실패: ${point}`);
    },
  };
}

const slotRows = (path: string) => rows(path, "SELECT * FROM frontdoor_prepared");
const stopPrepare = (stopGeneration: number) => {
  const jobId = id();
  return { sender: "front-door", jobId, requestDigest: digest(`stop_prepare ${jobId}`), stopGeneration, now: NOW + 1 };
};

test("이관: 빈 장부는 이 판까지 적용하고 준비 칸은 비어 있다. 판은 바로 앞 판 다음이다", () => {
  expect(VERSION).toBe(Number.parseInt(FILE, 10));
  const path = tempPath();
  open(path, { migrations: THROUGH() }).close();
  expect(rows(path, "SELECT version, name FROM ledger_migrations WHERE version >= ? ORDER BY version", VERSION - 1)).toEqual([
    { version: VERSION - 1, name: PREVIOUS },
    { version: VERSION, name: FILE },
  ]);
  expect(slotRows(path)).toEqual([]);
});

test("이관: 실행·현관 작업 기록·사실 줄이 있는 앞 판 장부를 올리면 기존 줄과 정의는 그대로이고 새 이름만 더해진다. 올린 장부는 앞 판 코드로 열지 않는다(too_new)", async () => {
  const path = tempPath();
  const old = ready(open(path, { migrations: BEFORE() }));
  startedWorker(old);
  must(
    old.applyFrontDoorInput({ sender: "front-door", jobId: id(), requestDigest: digest("input"), stopGeneration: 0, source: "admin", sourceRef: { ref: `source-store/${id()}`, digest: digest("source"), expiresAt: NOW + 60_000 }, now: NOW }),
  );
  must(old.applyFrontDoorMerge({ sender: "front-door", jobId: id(), requestDigest: digest("merge"), publicationJobId: id(), mergeCommit: "c".repeat(40), mergedAt: NOW - 1, now: NOW }));
  must(
    old.applyFrontDoorApproval({ sender: "front-door", jobId: id(), requestDigest: digest("approval"), stopGeneration: 0, cardJobId: id(), candidateDigest: digest("candidate"), seq: 1, state: "approved", now: NOW }),
  );
  must(
    old.applyFrontDoorPublication({ sender: "front-door", jobId: id(), requestDigest: digest("publication"), publicationJobId: id(), candidateDigest: digest("candidate"), seq: 1, state: "posted", now: NOW }),
  );
  // 앞 판 코드(칸 없음)는 정지 준비를 거절하고 준비가 없는 것으로 읽는다.
  expect(old.applyFrontDoorStopPrepare(stopPrepare(1))).toEqual({ ok: false, reason: "transition_denied" });
  expect(old.frontDoorPrepared()).toEqual({ known: true, value: null });
  const reuse = await consumedNonce(old);
  old.close();
  // 읽기가 빈 목록이면 아래 비교가 빈 것끼리가 된다.
  const tables = tablesOf(path);
  expect(tables).toContain("runs");
  const kept = () => tables.map((table) => rows(path, `SELECT * FROM ${table} ORDER BY 1`));
  const objects = () => new Map((rows(path, "SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL") as { name: string; sql: string }[]).map((o) => [o.name, o.sql]));
  const before = kept();
  for (const table of FACT_TABLES) expect(rows(path, `SELECT * FROM ${table}`), table).toHaveLength(1);
  const previous = objects();

  const upgraded = openLedger(path, { clock, mode: "reopen", migrations: THROUGH() });
  expect(upgraded).toMatchObject({ ok: true, migrated: { from: VERSION - 1, to: VERSION } });
  if (upgraded.ok) upgraded.ledger.close();
  expect(kept()).toEqual(before);
  const current = objects();
  expect([...previous].filter(([name, sql]) => current.get(name) !== sql).map(([name]) => name)).toEqual([]);
  expect([...current.keys()].filter((name) => !previous.has(name)).sort()).toEqual(NEW_OBJECTS);
  expect(slotRows(path)).toEqual([]);
  expect(rows(path, "PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }]);

  // 올린 장부: 정지 준비를 적을 수 있다.
  const ledger = open(path, { migrations: THROUGH() });
  expect(await reuse(ledger)).toBe(false);
  expect(grant(ledger)).toBe(true);
  expect(must(ledger.applyFrontDoorStopPrepare(stopPrepare(1))).job.outcome).toBe("prepared");
  ledger.close();
  expect(openLedger(path, { clock, mode: "reopen", migrations: BEFORE() })).toMatchObject({ ok: false, reason: "too_new" });
});

test("이관: 이 판의 이관이 커밋 전에 끊기면 앞 판 장부 그대로이고(앞 판 코드로 열린다), 다시 열면 한 번 적용한다", () => {
  const path = tempPath();
  const old = ready(open(path, { migrations: BEFORE() }));
  startedWorker(old);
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
  expect(slotRows(path)).toEqual([]);
});

test("트리거: 준비 칸은 지우거나 덮어 넣을 수 없고, 정지 세대가 낮아지지 않으며, 비운 칸을 다시 열거나 같은 작업의 칸을 고칠 수 없다", () => {
  const path = tempPath();
  const ledger = open(path);
  must(ledger.applyStop({ generation: 7, stopped: false, now: NOW }));
  const first = stopPrepare(9);
  must(ledger.applyFrontDoorStopPrepare(first));
  const input = must(
    ledger.applyFrontDoorInput({ sender: "front-door", jobId: id(), requestDigest: digest("input"), stopGeneration: 7, source: "admin", sourceRef: { ref: `source-store/${id()}`, digest: digest("source"), expiresAt: NOW + 60_000 }, now: NOW }),
  ).job;
  const higher = stopPrepare(11);
  ledger.close();
  // 원 SQL로만 쓰는 근거 줄: 칸을 바꿀 작업은 그 동작의 받은 효과 줄이어야 한다.
  const raw = new Database(path);
  try {
    raw.query("INSERT INTO frontdoor_received_jobs (sender, job_id, action, request_digest, state, received_at, updated_at) VALUES ('front-door', ?, 'stop_prepare', ?, 'pending', 1, 1)").run(higher.jobId, higher.requestDigest);
  } finally {
    raw.close();
  }
  const before = slotRows(path);
  const blocked: [string, string, ...(string | number)[]][] = [
    ["frontdoor_prepared_fixed", "DELETE FROM frontdoor_prepared"],
    ["frontdoor_prepared_fixed", "INSERT OR REPLACE INTO frontdoor_prepared (id, kind, stop_generation, sender, job_id, prepared_at) VALUES (1, 'stop', 11, 'front-door', ?, 5)", higher.jobId],
    ["frontdoor_prepared_lower", "UPDATE frontdoor_prepared SET stop_generation = 8"],
    ["frontdoor_prepared_lower", "UPDATE frontdoor_prepared SET stop_generation = 8, job_id = ?, prepared_at = 5", higher.jobId],
    ["frontdoor_prepared_fixed", "UPDATE frontdoor_prepared SET stop_generation = 10"],
    ["frontdoor_prepared_fixed", "UPDATE frontdoor_prepared SET prepared_at = prepared_at + 1"],
    ["frontdoor_prepared_fixed", "UPDATE frontdoor_prepared SET kind = 'release', execution_generation = 2"],
    // 다른 작업으로 바꾸는 쓰기는 비운 채 적을 수 없고, 그 동작의 받은 효과 줄이 있어야 한다.
    ["frontdoor_prepared_proven", "UPDATE frontdoor_prepared SET job_id = ?, stop_generation = 11, cleared_at = 9", higher.jobId],
    ["frontdoor_prepared_proven", "UPDATE frontdoor_prepared SET job_id = ?, stop_generation = 11", input.jobId],
    ["frontdoor_prepared_proven", "UPDATE frontdoor_prepared SET job_id = ?, stop_generation = 11", id()],
    ["frontdoor_prepared_proven", "UPDATE frontdoor_prepared SET job_id = ?, kind = 'release', execution_generation = 2, stop_generation = 11", higher.jobId],
    ["CHECK", "UPDATE frontdoor_prepared SET job_id = ?, execution_generation = 2, stop_generation = 11", higher.jobId],
  ];
  const db = new Database(path);
  try {
    for (const [message, sql, ...params] of blocked) expect(() => db.query(sql).run(...params), sql).toThrow(message);
    // 비우기는 같은 작업의 cleared_at 한 번뿐이다. 비운 칸은 다시 열거나 다시 비우지 못한다.
    db.query("UPDATE frontdoor_prepared SET cleared_at = 9").run();
    for (const sql of ["UPDATE frontdoor_prepared SET cleared_at = NULL", "UPDATE frontdoor_prepared SET cleared_at = 10"]) expect(() => db.query(sql).run(), sql).toThrow("frontdoor_prepared_fixed");
    // 근거 있는 다른 작업의 열린 준비로는 바꿀 수 있다(정지 세대가 낮아지지 않을 때).
    db.query("UPDATE frontdoor_prepared SET job_id = ?, stop_generation = 11, prepared_at = 10, cleared_at = NULL").run(higher.jobId);
    expect(db.query("SELECT kind, stop_generation, job_id, cleared_at FROM frontdoor_prepared").all()).toEqual([{ kind: "stop", stop_generation: 11, job_id: higher.jobId, cleared_at: null }]);
  } finally {
    db.close();
  }
  expect(before).toHaveLength(1);
});

test("트리거: 같은 작업의 열린 칸을 비우는 쓰기는 다른 칸(종류·정지 세대·실행 세대·연 시각)을 함께 고치지 못한다", () => {
  const path = tempPath();
  const ledger = open(path);
  must(ledger.applyStop({ generation: 7, stopped: false, now: NOW }));
  must(ledger.applyFrontDoorStopPrepare(stopPrepare(9)));
  ledger.close();
  const release = id();
  const db = new Database(path);
  try {
    // 비우기(cleared_at)를 함께 적어야 NEW.cleared_at IS NULL에 먼저 걸리지 않고 칸마다의 대조 조건에 닿는다.
    const stopCases = [
      "UPDATE frontdoor_prepared SET cleared_at = 9, stop_generation = 10",
      "UPDATE frontdoor_prepared SET cleared_at = 9, prepared_at = prepared_at + 1",
      // CHECK가 종류와 실행 세대를 묶어, 종류를 바꾸는 쓰기는 실행 세대도 함께 바꾼다.
      "UPDATE frontdoor_prepared SET cleared_at = 9, kind = 'release', execution_generation = 2",
    ];
    for (const sql of stopCases) expect(() => db.query(sql).run(), sql).toThrow("frontdoor_prepared_fixed");
    // 실행 세대만 바꾸는 쓰기는 풀기 준비 칸에서만 CHECK를 지난다. 근거 있는 풀기 준비로 칸을 바꾼 뒤 본다.
    db.query("INSERT INTO frontdoor_received_jobs (sender, job_id, action, request_digest, state, received_at, updated_at) VALUES ('front-door', ?, 'release_prepare', ?, 'pending', 1, 1)").run(release, digest("release"));
    db.query("UPDATE frontdoor_prepared SET job_id = ?, kind = 'release', execution_generation = 2, prepared_at = 10").run(release);
    const releaseCase = "UPDATE frontdoor_prepared SET cleared_at = 11, execution_generation = 3";
    expect(() => db.query(releaseCase).run(), releaseCase).toThrow("frontdoor_prepared_fixed");
    expect(db.query("SELECT kind, stop_generation, execution_generation, job_id, prepared_at, cleared_at FROM frontdoor_prepared").all()).toEqual([
      { kind: "release", stop_generation: 9, execution_generation: 2, job_id: release, prepared_at: 10, cleared_at: null },
    ]);
  } finally {
    db.close();
  }
});

test("트리거: 빈 장부의 첫 줄은 열린 칸이고 그 동작의 받은 효과 줄이 근거여야 한다", () => {
  const path = tempPath();
  const ledger = open(path);
  must(ledger.applyStop({ generation: 7, stopped: false, now: NOW }));
  const input = must(
    ledger.applyFrontDoorInput({ sender: "front-door", jobId: id(), requestDigest: digest("input"), stopGeneration: 7, source: "admin", sourceRef: { ref: `source-store/${id()}`, digest: digest("source"), expiresAt: NOW + 60_000 }, now: NOW }),
  ).job;
  ledger.close();
  const job = id();
  const db = new Database(path);
  try {
    db.query("INSERT INTO frontdoor_received_jobs (sender, job_id, action, request_digest, state, received_at, updated_at) VALUES ('front-door', ?, 'stop_prepare', ?, 'pending', 1, 1)").run(job, digest("x"));
    for (const [sql, ...params] of [
      ["INSERT INTO frontdoor_prepared (id, kind, stop_generation, sender, job_id, prepared_at, cleared_at) VALUES (1, 'stop', 9, 'front-door', ?, 5, 6)", job],
      ["INSERT INTO frontdoor_prepared (id, kind, stop_generation, sender, job_id, prepared_at) VALUES (1, 'stop', 9, 'front-door', ?, 5)", input.jobId],
      ["INSERT INTO frontdoor_prepared (id, kind, stop_generation, sender, job_id, prepared_at) VALUES (1, 'stop', 9, 'front-door', ?, 5)", id()],
      ["INSERT INTO frontdoor_prepared (id, kind, stop_generation, execution_generation, sender, job_id, prepared_at) VALUES (1, 'release', 9, 2, 'front-door', ?, 5)", job],
    ] as [string, ...string[]][]) {
      expect(() => db.query(sql).run(...params), sql).toThrow("frontdoor_prepared_born_open");
    }
    expect(() => db.query("INSERT INTO frontdoor_prepared (id, kind, stop_generation, sender, job_id, prepared_at) VALUES (2, 'stop', 9, 'front-door', ?, 5)").run(job)).toThrow("CHECK");
    db.query("INSERT INTO frontdoor_prepared (id, kind, stop_generation, sender, job_id, prepared_at) VALUES (1, 'stop', 9, 'front-door', ?, 5)").run(job);
  } finally {
    db.close();
  }
  expect(slotRows(path)).toEqual([{ id: 1, kind: "stop", stop_generation: 9, execution_generation: null, sender: "front-door", job_id: job, prepared_at: 5, cleared_at: null }]);
});
