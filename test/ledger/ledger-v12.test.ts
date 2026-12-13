// 판 12(병합 사실 표) 이관: 빈 장부, 현관 작업 기록이 있는 판 11 장부를 올리기, 커밋 전 끊김, 판 12 장부를 판 11 코드로 열기.
// 판 11 코드는 판 목록을 그 앞에서 끊어 연 장부로 대신한다(앞 판 이관 시험과 같은 꼴). 판 번호와 앞 판 이름은 FILE 한 곳에서 나온다.
// ID·digest·시각은 이 시험이 지어낸 값이다.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { loadMigrations, openLedger } from "../../src/ledger/index.ts";
import { clock, consumedNonce, digest, id, must, NOW, open, ready, startedWorker, tempPath } from "./helpers.ts";

const FILE = "0012-frontdoor-merges.sql";
const VERSION = loadMigrations().findIndex((m) => m.name === FILE) + 1;
const PREVIOUS = loadMigrations()[VERSION - 2]?.name;
const BEFORE = () => loadMigrations().slice(0, VERSION - 1);
const THROUGH = () => loadMigrations().slice(0, VERSION);
const NEW_OBJECTS = [
  "frontdoor_merge_facts",
  "frontdoor_merge_facts_fixed",
  "frontdoor_merge_facts_no_replace",
  "frontdoor_merge_facts_one_applied",
  "frontdoor_merge_facts_permanent",
  "frontdoor_merge_facts_proven",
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

const facts = (path: string) => rows(path, "SELECT count(*) AS n FROM frontdoor_merge_facts");

test("이관: 빈 장부는 병합 사실 판까지 적용하고 새 표는 비어 있다", () => {
  expect(VERSION).toBe(Number.parseInt(FILE, 10));
  const path = tempPath();
  open(path, { migrations: THROUGH() }).close();
  expect(rows(path, "SELECT version, name FROM ledger_migrations WHERE version >= ? ORDER BY version", VERSION - 1)).toEqual([
    { version: VERSION - 1, name: PREVIOUS },
    { version: VERSION, name: FILE },
  ]);
  expect(facts(path)).toEqual([{ n: 0 }]);
});

test("이관: 현관 작업 기록이 있는 앞 판 장부를 올리면 기존 줄과 정의는 그대로이고 새 이름만 더해진다. 올린 장부는 앞 판 코드로 열지 않는다(too_new)", async () => {
  const path = tempPath();
  const old = ready(open(path, { migrations: BEFORE() }));
  startedWorker(old);
  const publication = id();
  must(old.recordFrontDoorSentJob({ recipient: "front-door", jobId: publication, action: "publication_candidate", requestDigest: digest("publication"), now: NOW }));
  const input = id();
  must(old.applyFrontDoorInput({ sender: "front-door", jobId: input, requestDigest: digest("input"), stopGeneration: 0, source: "admin", sourceRef: { ref: `source-store/${id()}`, digest: digest("source"), expiresAt: NOW + 60_000 }, now: NOW }));
  // 앞 판 코드(표 없음)는 병합 관측을 거절하고 병합이 없는 것으로 읽는다.
  const early = { sender: "front-door", jobId: id(), requestDigest: digest("merge"), publicationJobId: publication, mergeCommit: "c".repeat(40), mergedAt: NOW - 1, now: NOW };
  expect(old.applyFrontDoorMerge(early)).toEqual({ ok: false, reason: "transition_denied" });
  expect(old.frontDoorMerges()).toEqual({ known: true, value: [] });
  const reuse = await consumedNonce(old);
  old.close();
  // 읽기가 빈 목록이면 아래 비교가 빈 것끼리가 된다.
  const tables = tablesOf(path);
  expect(tables).toContain("runs");
  const kept = () => tables.map((table) => rows(path, `SELECT * FROM ${table} ORDER BY 1`));
  const objects = () => new Map((rows(path, "SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL") as { name: string; sql: string }[]).map((o) => [o.name, o.sql]));
  const before = kept();
  const previous = objects();

  const upgraded = openLedger(path, { clock, mode: "reopen", migrations: THROUGH() });
  expect(upgraded).toMatchObject({ ok: true, migrated: { from: VERSION - 1, to: VERSION } });
  if (upgraded.ok) upgraded.ledger.close();
  expect(kept()).toEqual(before);
  const next = objects();
  expect([...previous].filter(([name, sql]) => next.get(name) !== sql).map(([name]) => name)).toEqual([]);
  expect([...next.keys()].filter((name) => !previous.has(name)).sort()).toEqual(NEW_OBJECTS);
  expect(facts(path)).toEqual([{ n: 0 }]);
  expect(rows(path, "PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }]);

  // 올린 장부: 앞 판에서 낸 게시 요청에 병합을 적용할 수 있다.
  const ledger = ready(open(path, { migrations: THROUGH() }));
  expect(await reuse(ledger)).toBe(false);
  expect(must(ledger.applyFrontDoorMerge(early)).outcome).toBe("applied");
  expect(ledger.frontDoorMerges()).toMatchObject({ known: true, value: [{ publicationJobId: publication, disposition: "applied" }] });
  ledger.close();
  expect(openLedger(path, { clock, mode: "reopen", migrations: BEFORE() })).toMatchObject({ ok: false, reason: "too_new" });
});

test("이관: 병합 사실 판이 커밋 전에 끊기면 앞 판 장부 그대로이고(앞 판 코드로 열린다), 다시 열면 그 판을 한 번 적용한다", () => {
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
  const previous = openLedger(path, { clock, mode: "reopen", migrations: BEFORE() });
  expect(previous).toMatchObject({ ok: true, migrated: { from: VERSION - 1, to: VERSION - 1 } });
  if (previous.ok) previous.ledger.close();

  const resumed = openLedger(path, { clock, mode: "reopen", migrations: THROUGH() });
  expect(resumed).toMatchObject({ ok: true, migrated: { from: VERSION - 1, to: VERSION } });
  if (resumed.ok) resumed.ledger.close();
  expect(versions()).toEqual([...versionsBefore, { version: VERSION }]);
  expect(facts(path)).toEqual([{ n: 0 }]);
});
