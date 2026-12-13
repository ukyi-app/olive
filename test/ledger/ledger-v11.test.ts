// 판 11(0011-frontdoor-jobs) 이관: 빈 장부, 실행·게시 연결·확정 멈춤이 있는 판 10 장부, 커밋 전 끊김, 판 11 장부를 판 10 코드로 열기.
// 판 10 코드는 판 목록을 0010까지 끊어 연 장부로 대신한다(판 10 이관 시험과 같은 꼴). ID·digest·시각은 이 시험이 지어낸 값이다.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { loadMigrations, openLedger } from "../../src/ledger/index.ts";
import { clock, consumedNonce, digest, id, must, NOW, open, ready, startedWorker, tempPath } from "./helpers.ts";

const FILE = "0011-frontdoor-jobs.sql";
const VERSION = loadMigrations().findIndex((m) => m.name === FILE) + 1;
const BEFORE = () => loadMigrations().slice(0, VERSION - 1);
const THROUGH = () => loadMigrations().slice(0, VERSION);
const NEW_OBJECTS = [
  "frontdoor_received_jobs",
  "frontdoor_received_jobs_fixed",
  "frontdoor_received_jobs_no_replace",
  "frontdoor_received_jobs_permanent",
  "frontdoor_sent_jobs",
  "frontdoor_sent_jobs_fixed",
  "frontdoor_sent_jobs_no_replace",
  "frontdoor_sent_jobs_permanent",
].sort();
// 앞 판까지의 업무 표 전부(이 판이 바꾸지 않아야 하는 줄). 올리기 전 장부의 sqlite_master에서 읽어, 앞 판이 더한 표를 손 목록이
// 빠뜨리지 않게 한다. 이관 기록 표(ledger_migrations)는 새 판 한 줄이 늘므로 뺀다.
function tablesOf(path: string): string[] {
  return (rows(path, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'ledger_migrations' ORDER BY name") as { name: string }[]).map((t) => t.name);
}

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

const counts = (path: string) => [rows(path, "SELECT count(*) AS n FROM frontdoor_received_jobs"), rows(path, "SELECT count(*) AS n FROM frontdoor_sent_jobs")];

test("이관: 빈 장부는 판 11까지 적용하고 새 작업 기록 표 둘은 비어 있다", () => {
  expect(VERSION).toBe(11);
  expect(loadMigrations().length).toBeGreaterThanOrEqual(VERSION);
  const path = tempPath();
  open(path, { migrations: THROUGH() }).close();
  expect(rows(path, "SELECT version, name FROM ledger_migrations WHERE version >= ? ORDER BY version", VERSION - 1)).toEqual([
    { version: VERSION - 1, name: "0010-finalize-waivers.sql" },
    { version: VERSION, name: FILE },
  ]);
  expect(counts(path)).toEqual([[{ n: 0 }], [{ n: 0 }]]);
});

test("이관: 실행·입력·게시 연결이 있는 판 10 장부를 판 11로 올리면 기존 줄과 정의는 그대로이고 새 이름만 더해진다. 판 11 장부는 판 10 코드로 열지 않는다(too_new)", async () => {
  const path = tempPath();
  const old = ready(open(path, { migrations: BEFORE() }));
  startedWorker(old);
  const input = id();
  must(old.enqueueInput({ requestId: input, source: "admin", sourceRef: { ref: `source-store/${id()}`, expiresAt: NOW + 60_000 }, receivedAt: NOW }));
  const publication = id();
  must(old.recordPublication({ frontJobId: publication, candidateDigest: digest("candidate"), runId: null, now: NOW }));
  // 판 10 코드(표 없음)는 작업 기록을 거절하고 기록이 없는 것으로 읽는다.
  expect(old.recordFrontDoorJob({ sender: "front-door", jobId: input, action: "input_submit", requestDigest: digest("input"), now: NOW })).toEqual({ ok: false, reason: "transition_denied" });
  expect(old.frontDoorSentJob({ recipient: "front-door", jobId: publication })).toEqual({ known: true, value: null });
  const reuse = await consumedNonce(old);
  old.close();
  // 읽기가 빈 목록이면 아래 비교가 빈 것끼리가 된다.
  const tables = tablesOf(path);
  expect(tables).toContain("runs");
  const kept = () => tables.map((table) => rows(path, `SELECT * FROM ${table} ORDER BY 1`));
  const objects = () => new Map((rows(path, "SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL") as { name: string; sql: string }[]).map((o) => [o.name, o.sql]));
  const before = kept();
  const ten = objects();

  const upgraded = openLedger(path, { clock, mode: "reopen", migrations: THROUGH() });
  expect(upgraded).toMatchObject({ ok: true, migrated: { from: VERSION - 1, to: VERSION } });
  if (upgraded.ok) upgraded.ledger.close();
  expect(kept()).toEqual(before);
  const eleven = objects();
  expect([...ten].filter(([name, sql]) => eleven.get(name) !== sql).map(([name]) => name)).toEqual([]);
  expect([...eleven.keys()].filter((name) => !ten.has(name)).sort()).toEqual(NEW_OBJECTS);
  expect(counts(path)).toEqual([[{ n: 0 }], [{ n: 0 }]]);
  expect(rows(path, "PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }]);

  // 올린 장부: 판 10의 입력과 게시 연결에 작업 기록을 이을 수 있다. 이 판까지의 목록으로 연다(뒤 판은 낸 효과를 다른 쓰기로 적는다).
  const ledger = ready(open(path, { migrations: THROUGH() }));
  expect(await reuse(ledger)).toBe(false);
  expect(must(ledger.recordFrontDoorJob({ sender: "front-door", jobId: input, action: "input_submit", requestDigest: digest("input"), now: NOW + 1 })).outcome).toBe("created");
  expect(must(ledger.recordFrontDoorSentJob({ recipient: "front-door", jobId: publication, action: "publication_candidate", requestDigest: digest("publication"), now: NOW + 1 })).outcome).toBe("created");
  ledger.close();
  expect(openLedger(path, { clock, mode: "reopen", migrations: BEFORE() })).toMatchObject({ ok: false, reason: "too_new" });
});

test("이관: 판 11 이관이 커밋 전에 끊기면 판 10 장부 그대로이고(판 10 코드로 열린다), 다시 열면 판 11을 한 번 적용한다", () => {
  const path = tempPath();
  const old = ready(open(path, { migrations: BEFORE() }));
  startedWorker(old);
  old.close();
  const schema = () => rows(path, "SELECT type, name, sql FROM sqlite_master ORDER BY type, name");
  const runs = () => rows(path, "SELECT * FROM runs ORDER BY run_id");
  const versions = () => rows(path, "SELECT version FROM ledger_migrations ORDER BY version");
  const schemaBefore = schema();
  const runsBefore = runs();
  const versionsBefore = versions();
  expect(versionsBefore.at(-1)).toEqual({ version: VERSION - 1 });

  expect(openLedger(path, { clock, mode: "reopen", migrations: THROUGH(), faults: failAt(`migration:${VERSION}`) })).toMatchObject({ ok: false, reason: "migration_failed" });
  expect(versions()).toEqual(versionsBefore);
  expect(schema()).toEqual(schemaBefore);
  expect(runs()).toEqual(runsBefore);
  const ten = openLedger(path, { clock, mode: "reopen", migrations: BEFORE() });
  expect(ten).toMatchObject({ ok: true, migrated: { from: VERSION - 1, to: VERSION - 1 } });
  if (ten.ok) ten.ledger.close();

  const resumed = openLedger(path, { clock, mode: "reopen", migrations: THROUGH() });
  expect(resumed).toMatchObject({ ok: true, migrated: { from: VERSION - 1, to: VERSION } });
  if (resumed.ok) resumed.ledger.close();
  expect(versions()).toEqual([...versionsBefore, { version: VERSION }]);
  expect(runs()).toEqual(runsBefore);
  expect(counts(path)).toEqual([[{ n: 0 }], [{ n: 0 }]]);
});
