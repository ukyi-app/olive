// 판 13(0013-frontdoor-facts) 이관: 빈 장부, 현관 작업 기록·게시 연결이 있는 판 12 장부, 커밋 전 끊김, 판 13 장부를 판 12 코드로 열기.
// 판 12 코드는 판 목록을 그 앞에서 끊어 연 장부로 대신한다(앞 판 이관 시험과 같은 꼴). ID·digest·시각은 이 시험이 지어낸 값이다.
// 판 번호와 앞 판 이름은 이관 파일 이름(FILE) 한 곳에서 나온다. 번호가 바뀌면 FILE과 이 파일 이름만 바꾼다.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { loadMigrations, openLedger } from "../../src/ledger/index.ts";
import { clock, consumedNonce, digest, id, must, NOW, open, ready, startedWorker, tempPath } from "./helpers.ts";

const FILE = "0013-frontdoor-facts.sql";
const VERSION = loadMigrations().findIndex((m) => m.name === FILE) + 1;
const PREVIOUS = loadMigrations()[VERSION - 2]?.name;
const BEFORE = () => loadMigrations().slice(0, VERSION - 1);
const THROUGH = () => loadMigrations().slice(0, VERSION);
const NEW_OBJECTS = [
  "frontdoor_approval_facts",
  "frontdoor_approval_facts_applied",
  "frontdoor_approval_facts_fixed",
  "frontdoor_approval_facts_no_replace",
  "frontdoor_approval_facts_permanent",
  "frontdoor_approval_facts_proven",
  "frontdoor_publication_facts",
  "frontdoor_publication_facts_applied",
  "frontdoor_publication_facts_fixed",
  "frontdoor_publication_facts_no_replace",
  "frontdoor_publication_facts_permanent",
  "frontdoor_publication_facts_proven",
  "frontdoor_publication_facts_settle",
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

const counts = (path: string) => [rows(path, "SELECT count(*) AS n FROM frontdoor_approval_facts"), rows(path, "SELECT count(*) AS n FROM frontdoor_publication_facts")];

test("이관: 빈 장부는 이 판까지 적용하고 새 사실 표 둘은 비어 있다. 판은 바로 앞 판 다음이다", () => {
  expect(VERSION).toBe(Number.parseInt(FILE, 10));
  const path = tempPath();
  open(path, { migrations: THROUGH() }).close();
  expect(rows(path, "SELECT version, name FROM ledger_migrations WHERE version >= ? ORDER BY version", VERSION - 1)).toEqual([
    { version: VERSION - 1, name: PREVIOUS },
    { version: VERSION, name: FILE },
  ]);
  expect(counts(path)).toEqual([[{ n: 0 }], [{ n: 0 }]]);
});

test("이관: 실행·입력·게시 연결·현관 작업 기록이 있는 앞 판 장부를 올리면 기존 줄과 정의는 그대로이고 새 이름만 더해진다. 올린 장부는 앞 판 코드로 열지 않는다(too_new)", async () => {
  const path = tempPath();
  const old = ready(open(path, { migrations: BEFORE() }));
  startedWorker(old);
  const input = id();
  must(old.enqueueInput({ requestId: input, source: "admin", sourceRef: { ref: `source-store/${id()}`, expiresAt: NOW + 60_000 }, receivedAt: NOW }));
  const publication = id();
  must(old.recordPublication({ frontJobId: publication, candidateDigest: digest("candidate"), runId: null, now: NOW }));
  must(old.recordFrontDoorSentJob({ recipient: "front-door", jobId: publication, action: "publication_candidate", requestDigest: digest("publication"), now: NOW }));
  const card = id();
  must(old.recordFrontDoorSentJob({ recipient: "front-door", jobId: card, action: "approval_card_request", requestDigest: digest("card"), now: NOW }));
  // 앞 판 코드(표 없음)는 사실을 거절하고 사실이 없는 것으로 읽는다. 받은 효과 줄도 남기지 않는다.
  const fact = id();
  expect(
    old.applyFrontDoorApproval({ sender: "front-door", jobId: fact, requestDigest: digest("fact"), stopGeneration: 0, cardJobId: card, candidateDigest: digest("candidate"), seq: 1, state: "approved", now: NOW }),
  ).toEqual({ ok: false, reason: "transition_denied" });
  expect(old.frontDoorJob({ sender: "front-door", jobId: fact })).toEqual({ known: true, value: null });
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
  expect(counts(path)).toEqual([[{ n: 0 }], [{ n: 0 }]]);
  expect(rows(path, "PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }]);
  expect(rows(path, "PRAGMA foreign_key_check")).toEqual([]);

  // 올린 장부: 앞 판에서 낸 카드·게시에 사실이 적용된다. 이 판까지의 목록으로 연다(뒤 판은 낸 카드의 내용 줄과도 대조한다).
  const ledger = ready(open(path, { migrations: THROUGH() }));
  expect(await reuse(ledger)).toBe(false);
  must(ledger.applyFrontDoorApproval({ sender: "front-door", jobId: fact, requestDigest: digest("fact"), stopGeneration: 0, cardJobId: card, candidateDigest: digest("candidate"), seq: 1, state: "approved", now: NOW + 1 }));
  expect(ledger.frontDoorApproval({ sender: "front-door", cardJobId: card })).toMatchObject({ known: true, value: { fact: { disposition: "applied" }, valid: true } });
  must(ledger.applyFrontDoorPublication({ sender: "front-door", jobId: id(), requestDigest: digest("p"), publicationJobId: publication, candidateDigest: digest("candidate"), seq: 1, state: "posted", now: NOW + 1 }));
  expect(ledger.publications()).toMatchObject({ known: true, value: [{ frontJobId: publication, state: "confirmed", outcome: "posted" }] });
  ledger.close();
  expect(openLedger(path, { clock, mode: "reopen", migrations: BEFORE() })).toMatchObject({ ok: false, reason: "too_new" });
});

test("이관: 이 판의 이관이 커밋 전에 끊기면 앞 판 장부 그대로이고(앞 판 코드로 열린다), 다시 열면 한 번 적용한다", () => {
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
  const previous = openLedger(path, { clock, mode: "reopen", migrations: BEFORE() });
  expect(previous).toMatchObject({ ok: true, migrated: { from: VERSION - 1, to: VERSION - 1 } });
  if (previous.ok) previous.ledger.close();

  const resumed = openLedger(path, { clock, mode: "reopen", migrations: THROUGH() });
  expect(resumed).toMatchObject({ ok: true, migrated: { from: VERSION - 1, to: VERSION } });
  if (resumed.ok) resumed.ledger.close();
  expect(versions()).toEqual([...versionsBefore, { version: VERSION }]);
  expect(runs()).toEqual(runsBefore);
  expect(counts(path)).toEqual([[{ n: 0 }], [{ n: 0 }]]);
});
