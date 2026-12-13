// 판 15(0015-frontdoor-outputs, 낸 출력의 내용·PR 번호) 이관과 트리거: 빈 장부, 판 12~14의 사실·준비 줄까지 있는 앞 판 장부 올리기,
// 커밋 전 끊김, 올린 장부를 앞 판 코드로 열기, 그리고 원 SQL로 세대를 지어 넣거나 내용 없이 낸 효과를 넣거나 번호를 근거 없이 넣는 쓰기를
// 트리거가 조건마다 막는지. 앞 판 코드는 판 목록을 그 앞에서 끊어 연 장부로 대신한다. 판 번호와 앞 판 이름은 이관 파일 이름(FILE) 한
// 곳에서 나온다(D-213: 먼저 병합되는 쪽이 다음 번호를 갖는다). ID·digest·시각은 이 시험이 지어낸 값이다.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { loadMigrations, openLedger } from "../../src/ledger/index.ts";
import { clock, consumedNonce, digest, grant, id, must, NOW, open, ready, sendOutput, startedWorker, tempPath } from "./helpers.ts";

const FILE = "0015-frontdoor-outputs.sql";
const VERSION = loadMigrations().findIndex((m) => m.name === FILE) + 1;
const PREVIOUS = loadMigrations()[VERSION - 2]?.name;
const BEFORE = () => loadMigrations().slice(0, VERSION - 1);
const THROUGH = () => loadMigrations().slice(0, VERSION);
const NEW_OBJECTS = [
  "frontdoor_publication_numbers",
  "frontdoor_publication_numbers_fixed",
  "frontdoor_publication_numbers_no_replace",
  "frontdoor_publication_numbers_permanent",
  "frontdoor_publication_numbers_proven",
  "frontdoor_sent_jobs_detailed",
  "frontdoor_sent_outputs",
  "frontdoor_sent_outputs_candidate",
  "frontdoor_sent_outputs_fixed",
  "frontdoor_sent_outputs_no_replace",
  "frontdoor_sent_outputs_permanent",
  "frontdoor_sent_outputs_proven",
].sort();
// 앞 판까지의 업무 표 전부(이 판이 바꾸지 않아야 하는 줄). 올리기 전 장부의 sqlite_master에서 읽어, 앞 판이 더한 표를 손 목록이
// 빠뜨리지 않게 한다. 이관 기록 표(ledger_migrations)는 새 판 한 줄이 늘므로 뺀다.
function tablesOf(path: string): string[] {
  return (rows(path, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'ledger_migrations' ORDER BY name") as { name: string }[]).map((t) => t.name);
}
// 판 11~14의 현관 표. 올리기 시험이 줄을 넣어 "그대로"가 빈 표끼리의 비교가 되지 않게 한다.
const FRONTDOOR_TABLES = [
  "frontdoor_received_jobs",
  "frontdoor_sent_jobs",
  "frontdoor_merge_facts",
  "frontdoor_approval_facts",
  "frontdoor_publication_facts",
  "frontdoor_prepared",
];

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

const outputRows = (path: string) => rows(path, "SELECT * FROM frontdoor_sent_outputs ORDER BY job_id");
const numberRows = (path: string) => rows(path, "SELECT * FROM frontdoor_publication_numbers ORDER BY job_id");
const OUTPUT_INSERT = "INSERT INTO frontdoor_sent_outputs (recipient, job_id, action, candidate_digest, stop_generation, execution_generation, recorded_at) VALUES ('front-door', ?, ?, ?, ?, ?, ?)";
const SENT_INSERT = "INSERT INTO frontdoor_sent_jobs (recipient, job_id, action, request_digest, recorded_at) VALUES ('front-door', ?, ?, ?, ?)";
const NUMBER_INSERT = "INSERT INTO frontdoor_publication_numbers (recipient, job_id, pr_number, recorded_at) VALUES ('front-door', ?, ?, 5)";

test("이관: 빈 장부는 이 판까지 적용하고 새 표 둘은 비어 있다. 판은 바로 앞 판 다음이다", () => {
  expect(VERSION).toBe(Number.parseInt(FILE, 10));
  const path = tempPath();
  open(path, { migrations: THROUGH() }).close();
  expect(rows(path, "SELECT version, name FROM ledger_migrations WHERE version >= ? ORDER BY version", VERSION - 1)).toEqual([
    { version: VERSION - 1, name: PREVIOUS },
    { version: VERSION, name: FILE },
  ]);
  expect(outputRows(path)).toEqual([]);
  expect(numberRows(path)).toEqual([]);
});

test("이관: 실행·입력·판 11~14의 현관 줄이 있는 앞 판 장부를 올리면 기존 줄과 정의는 그대로이고 새 이름만 더해진다. 앞 판에서 낸 카드의 승인은 무효로 읽힌다. 올린 장부는 앞 판 코드로 열지 않는다(too_new)", async () => {
  const path = tempPath();
  const old = ready(open(path, { migrations: BEFORE() }));
  startedWorker(old);
  must(
    old.applyFrontDoorInput({ sender: "front-door", jobId: id(), requestDigest: digest("input"), stopGeneration: 0, source: "admin", sourceRef: { ref: `source-store/${id()}`, digest: digest("source"), expiresAt: NOW + 60_000 }, now: NOW }),
  );
  must(old.applyFrontDoorMerge({ sender: "front-door", jobId: id(), requestDigest: digest("merge"), publicationJobId: id(), mergeCommit: "c".repeat(40), mergedAt: NOW - 1, now: NOW }));
  // 앞 판의 쓰기로 낸 카드(내용 줄 없음)와 그 카드의 승인: 앞 판 코드에서는 유효다.
  const card = id();
  must(old.recordFrontDoorSentJob({ recipient: "front-door", jobId: card, action: "approval_card_request", requestDigest: digest("card"), now: NOW }));
  const approval = { sender: "front-door", jobId: id(), requestDigest: digest("approval"), stopGeneration: 0, cardJobId: card, candidateDigest: digest("candidate"), seq: 1, state: "approved", now: NOW };
  must(old.applyFrontDoorApproval(approval));
  expect(old.frontDoorApproval({ sender: "front-door", cardJobId: card })).toMatchObject({ known: true, value: { valid: true, card: null } });
  must(
    old.applyFrontDoorPublication({ sender: "front-door", jobId: id(), requestDigest: digest("publication"), publicationJobId: id(), candidateDigest: digest("candidate"), seq: 1, state: "posted", now: NOW }),
  );
  // 앞 판 코드(표 없음)는 묶음 쓰기와 게시 확정을 거절하고 낸 출력이 없는 것으로 읽는다.
  const output = { recipient: "front-door", jobId: id(), action: "reply_candidate", requestDigest: digest("reply"), candidateDigest: digest("c"), stopGeneration: 0, executionGeneration: 1, publication: null, now: NOW };
  expect(old.recordFrontDoorOutput(output)).toEqual({ ok: false, reason: "transition_denied" });
  expect(old.settleFrontDoorPublication({ recipient: "front-door", jobId: card, outcome: "not_posted", prNumber: null, now: NOW })).toEqual({ ok: false, reason: "transition_denied" });
  expect(old.frontDoorSentOutput({ recipient: "front-door", jobId: card })).toEqual({ known: true, value: null });
  // 준비 칸 줄(판 14)은 마지막에 연다: 열린 정지 준비는 새 일을 닫는다.
  must(old.applyFrontDoorStopPrepare({ sender: "front-door", jobId: id(), requestDigest: digest("stop_prepare"), stopGeneration: 1, now: NOW }));
  const reuse = await consumedNonce(old);
  old.close();
  // 읽기가 빈 목록이면 아래 비교가 빈 것끼리가 된다.
  const tables = tablesOf(path);
  expect(tables).toContain("runs");
  const kept = () => tables.map((table) => rows(path, `SELECT * FROM ${table} ORDER BY 1`));
  const objects = () => new Map((rows(path, "SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL") as { name: string; sql: string }[]).map((o) => [o.name, o.sql]));
  const before = kept();
  for (const table of FRONTDOOR_TABLES) expect(rows(path, `SELECT * FROM ${table}`).length, table).toBeGreaterThan(0);
  const previous = objects();

  const upgraded = openLedger(path, { clock, mode: "reopen", migrations: THROUGH() });
  expect(upgraded).toMatchObject({ ok: true, migrated: { from: VERSION - 1, to: VERSION } });
  if (upgraded.ok) upgraded.ledger.close();
  expect(kept()).toEqual(before);
  const current = objects();
  expect([...previous].filter(([name, sql]) => current.get(name) !== sql).map(([name]) => name)).toEqual([]);
  expect([...current.keys()].filter((name) => !previous.has(name)).sort()).toEqual(NEW_OBJECTS);
  expect(outputRows(path)).toEqual([]);
  expect(rows(path, "PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }]);
  expect(rows(path, "PRAGMA foreign_key_check")).toEqual([]);

  // 올린 장부: 앞 판에서 낸 카드는 내용 줄이 없어 그 승인이 무효이고, 정지를 확정·푼 뒤 새 출력을 낼 수 있다.
  const ledger = open(path, { migrations: THROUGH() });
  expect(await reuse(ledger)).toBe(false);
  expect(ledger.frontDoorApproval({ sender: "front-door", cardJobId: card })).toMatchObject({ known: true, value: { fact: { jobId: approval.jobId }, valid: false, card: null } });
  must(ledger.applyFrontDoorStopCommit({ sender: "front-door", jobId: id(), requestDigest: digest("stop_commit"), stopGeneration: 1, now: NOW }));
  must(ledger.releaseStop({ generation: 1, now: NOW }));
  expect(grant(ledger)).toBe(true);
  expect(ledger.recordFrontDoorSentJob({ recipient: "front-door", jobId: id(), action: "reply_candidate", requestDigest: digest("r"), now: NOW })).toEqual({ ok: false, reason: "transition_denied" });
  expect(sendOutput(ledger, "approval_card_request").output).toMatchObject({ stopGeneration: 1, executionGeneration: 1 });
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
  expect(outputRows(path)).toEqual([]);
});

test("트리거(내용 줄의 세대): 원 SQL로도 이미 낸 효과에 내용을 붙이거나, 지금 정지 세대·실행 세대와 다른 세대로, 정지 중이나 정지 기록 없이 넣을 수 없다. 조건마다 다른 조건은 맞춘다", () => {
  const path = tempPath();
  // 앞 판의 쓰기로 낸 효과 줄(내용 없음)을 만든 뒤 올린다.
  const old = ready(open(path, { migrations: BEFORE() }));
  const legacy = id();
  must(old.recordFrontDoorSentJob({ recipient: "front-door", jobId: legacy, action: "reply_candidate", requestDigest: digest("legacy"), now: NOW }));
  old.close();
  open(path, { migrations: THROUGH() }).close();
  const c = digest("candidate");
  raw(path, (db) => {
    expect(db.query("SELECT generation, stopped FROM stop_state").get()).toEqual({ generation: 0, stopped: 0 });
    expect(db.query("SELECT generation FROM run_epoch").get()).toEqual({ generation: 1 });
    const cases: [string, ...(string | number | null)[]][] = [
      // 이미 낸 효과 줄이 있다(세대·시각은 맞다).
      ["already sent", legacy, "reply_candidate", c, 0, 1, NOW],
      // 정지 세대가 지금과 다르다.
      ["stop generation", id(), "reply_candidate", c, 1, 1, NOW],
      // 실행 세대가 지금과 다르다.
      ["execution generation", id(), "reply_candidate", c, 0, 2, NOW],
    ];
    for (const [label, ...params] of cases) expect(() => db.query(OUTPUT_INSERT).run(...params), label).toThrow("frontdoor_output_unproven");
    // 같은 세대의 정지 중.
    db.query("UPDATE stop_state SET stopped = 1").run();
    expect(() => db.query(OUTPUT_INSERT).run(id(), "reply_candidate", c, 0, 1, NOW), "stopped").toThrow("frontdoor_output_unproven");
    db.query("UPDATE stop_state SET stopped = 0").run();
    // 다른 조건이 모두 맞으면 들어간다(대조군).
    db.query(OUTPUT_INSERT).run(id(), "reply_candidate", c, 0, 1, NOW);
    expect(db.query("SELECT count(*) AS n FROM frontdoor_sent_outputs").get()).toEqual({ n: 1 });
  });
  // 정지 기록이 없는 장부.
  const empty = tempPath();
  open(empty).close();
  raw(empty, (db) => {
    expect(db.query("SELECT count(*) AS n FROM stop_state").get()).toEqual({ n: 0 });
    expect(() => db.query(OUTPUT_INSERT).run(id(), "reply_candidate", c, 0, 1, NOW), "no stop record").toThrow("frontdoor_output_unproven");
  });
});

test("트리거(낸 효과 줄): 원 SQL로도 같은 키·동작·적은 시각의 내용 줄 없이, 게시는 같은 후보의 게시 연결 없이 낸 효과 줄을 넣을 수 없다. 조건마다 다른 조건은 맞춘다", () => {
  const path = tempPath();
  ready(open(path)).close();
  const c = digest("candidate");
  raw(path, (db) => {
    const reply = id();
    const publication = id();
    const otherLink = id();
    db.query(OUTPUT_INSERT).run(reply, "reply_candidate", c, 0, 1, NOW);
    db.query(OUTPUT_INSERT).run(publication, "publication_candidate", c, 0, 1, NOW);
    db.query(OUTPUT_INSERT).run(otherLink, "publication_candidate", c, 0, 1, NOW);
    db.query("INSERT INTO publications (front_job_id, candidate_digest, run_id, state, updated_at) VALUES (?, ?, NULL, 'pending', 1)").run(otherLink, digest("other"));
    const cases: [string, string, string, number][] = [
      ["no output", id(), "reply_candidate", NOW],
      ["other action", reply, "approval_card_request", NOW],
      ["other recorded_at", reply, "reply_candidate", NOW + 1],
      ["publication without link", publication, "publication_candidate", NOW],
      ["link of another candidate", otherLink, "publication_candidate", NOW],
    ];
    for (const [label, jobId, action, at] of cases) expect(() => db.query(SENT_INSERT).run(jobId, action, digest(label), at), label).toThrow("frontdoor_output_unproven");
    expect(db.query("SELECT count(*) AS n FROM frontdoor_sent_jobs").get()).toEqual({ n: 0 });
    // 대조군: 맞는 내용 줄과 같은 후보의 게시 연결이 있으면 들어간다.
    db.query(SENT_INSERT).run(reply, "reply_candidate", digest("reply"), NOW);
    db.query("INSERT INTO publications (front_job_id, candidate_digest, run_id, state, updated_at) VALUES (?, ?, NULL, 'pending', 1)").run(publication, c);
    db.query(SENT_INSERT).run(publication, "publication_candidate", digest("publication"), NOW);
    expect(db.query("SELECT count(*) AS n FROM frontdoor_sent_jobs").get()).toEqual({ n: 2 });
  });
});

test("트리거(낸 효과 줄의 게시 연결): 원 SQL로도 이미 확정된 게시 연결이나 실행(run_id)이 다른 게시 연결에 낸 게시를 붙일 수 없다. 조건마다 다른 조건은 맞춘다", () => {
  const path = tempPath();
  const ledger = open(path);
  const { runId } = startedWorker(ledger);
  ledger.close();
  const c = digest("candidate");
  const output = "INSERT INTO frontdoor_sent_outputs (recipient, job_id, action, candidate_digest, run_id, stop_generation, execution_generation, recorded_at) VALUES ('front-door', ?, ?, ?, ?, 0, 1, ?)";
  const linkOf = "INSERT INTO publications (front_job_id, candidate_digest, run_id, state, updated_at) VALUES (?, ?, ?, 'pending', 1)";
  raw(path, (db) => {
    // 같은 후보·같은 실행이지만 이미 확정된 게시 연결.
    const confirmed = id();
    db.query(output).run(confirmed, "publication_candidate", c, null, NOW);
    db.query(linkOf).run(confirmed, c, null);
    db.query("UPDATE publications SET state = 'confirmed', outcome = 'posted' WHERE front_job_id = ?").run(confirmed);
    // 확정 전이고 같은 후보지만 실행이 다른 게시 연결(한쪽만 NULL인 두 방향).
    const linkHasRun = id();
    db.query(output).run(linkHasRun, "publication_candidate", c, null, NOW);
    db.query(linkOf).run(linkHasRun, c, runId);
    const outputHasRun = id();
    db.query(output).run(outputHasRun, "publication_candidate", c, runId, NOW);
    db.query(linkOf).run(outputHasRun, c, null);
    const cases: [string, string][] = [
      ["confirmed link", confirmed],
      ["link of another run", linkHasRun],
      ["link without the run", outputHasRun],
    ];
    for (const [label, jobId] of cases) expect(() => db.query(SENT_INSERT).run(jobId, "publication_candidate", digest(label), NOW), label).toThrow("frontdoor_output_unproven");
    expect(db.query("SELECT count(*) AS n FROM frontdoor_sent_jobs").get()).toEqual({ n: 0 });
    // 대조군: 확정 전이고 실행이 같으면(둘 다 없음, 둘 다 같은 실행) 들어간다.
    const withoutRun = id();
    db.query(output).run(withoutRun, "publication_candidate", c, null, NOW);
    db.query(linkOf).run(withoutRun, c, null);
    db.query(SENT_INSERT).run(withoutRun, "publication_candidate", digest("without run"), NOW);
    const withRun = id();
    db.query(output).run(withRun, "publication_candidate", c, runId, NOW);
    db.query(linkOf).run(withRun, c, runId);
    db.query(SENT_INSERT).run(withRun, "publication_candidate", digest("with run"), NOW);
    expect(db.query("SELECT count(*) AS n FROM frontdoor_sent_jobs").get()).toEqual({ n: 2 });
    // 게시가 아닌 출력은 실행을 싣지 않는다(CHECK).
    expect(() => db.query(output).run(id(), "reply_candidate", c, runId, NOW)).toThrow("CHECK constraint failed");
  });
});

test("트리거(내용 줄의 정지 준비): 열린 정지 준비 칸(지금보다 큰 세대)이 있으면 원 SQL로도 내용 줄을 넣을 수 없다. 정지 기록·두 세대는 맞춘다", () => {
  const path = tempPath();
  const ledger = ready(open(path));
  must(ledger.applyFrontDoorStopPrepare({ sender: "front-door", jobId: id(), requestDigest: digest("stop_prepare"), stopGeneration: 1, now: NOW }));
  ledger.close();
  const c = digest("candidate");
  raw(path, (db) => {
    expect(db.query("SELECT generation, stopped FROM stop_state").get()).toEqual({ generation: 0, stopped: 0 });
    expect(db.query("SELECT generation FROM run_epoch").get()).toEqual({ generation: 1 });
    expect(db.query("SELECT kind, stop_generation, cleared_at FROM frontdoor_prepared").get()).toEqual({ kind: "stop", stop_generation: 1, cleared_at: null });
    expect(() => db.query(OUTPUT_INSERT).run(id(), "reply_candidate", c, 0, 1, NOW), "open stop prepare").toThrow("frontdoor_output_unproven");
    // 대조군: 같은 칸을 비우면 들어간다.
    db.query("UPDATE frontdoor_prepared SET cleared_at = ? WHERE id = 1").run(NOW);
    db.query(OUTPUT_INSERT).run(id(), "reply_candidate", c, 0, 1, NOW);
    expect(db.query("SELECT count(*) AS n FROM frontdoor_sent_outputs").get()).toEqual({ n: 1 });
  });
});

test("트리거(고정): 내용 줄과 PR 번호는 고치거나 지우거나 같은 키로 덮을 수 없다", () => {
  const path = tempPath();
  const ledger = ready(open(path));
  const sent = sendOutput(ledger, "publication_candidate").job.jobId;
  must(ledger.settleFrontDoorPublication({ recipient: "front-door", jobId: sent, outcome: "posted", prNumber: 42, now: NOW }));
  ledger.close();
  raw(path, (db) => {
    // 낸 효과 줄이 아직 없는 내용 줄(덮기에 _proven이 함께 걸리지 않게).
    const lone = id();
    db.query(OUTPUT_INSERT).run(lone, "reply_candidate", digest("c"), 0, 1, NOW);
    const denied: [string, string, ...(string | number)[]][] = [
      ["frontdoor_output_fixed", "UPDATE frontdoor_sent_outputs SET stop_generation = 1 WHERE job_id = ?", sent],
      ["frontdoor_output_fixed", "UPDATE frontdoor_sent_outputs SET candidate_digest = ? WHERE job_id = ?", digest("x"), sent],
      ["frontdoor_output_fixed", "DELETE FROM frontdoor_sent_outputs WHERE job_id = ?", sent],
      ["frontdoor_output_fixed", "INSERT OR REPLACE INTO frontdoor_sent_outputs SELECT * FROM frontdoor_sent_outputs WHERE job_id = ?", lone],
      ["frontdoor_number_fixed", "UPDATE frontdoor_publication_numbers SET pr_number = 43 WHERE job_id = ?", sent],
      ["frontdoor_number_fixed", "DELETE FROM frontdoor_publication_numbers WHERE job_id = ?", sent],
      ["frontdoor_number_fixed", "INSERT OR REPLACE INTO frontdoor_publication_numbers (recipient, job_id, pr_number, recorded_at) VALUES ('front-door', ?, 43, 5)", sent],
    ];
    for (const [message, sql, ...params] of denied) expect(() => db.query(sql).run(...params), sql).toThrow(message);
    expect(db.query("SELECT job_id, pr_number FROM frontdoor_publication_numbers").all()).toEqual([{ job_id: sent, pr_number: 42 }]);
    expect(db.query("SELECT count(*) AS n FROM frontdoor_sent_outputs").get()).toEqual({ n: 2 });
  });
});

test("트리거(PR 번호): 원 SQL로도 낸 게시가 아니거나 게시 연결이 posted로 확정되지 않았으면 번호를 넣을 수 없다", () => {
  const path = tempPath();
  const ledger = ready(open(path));
  const card = sendOutput(ledger, "approval_card_request").job.jobId;
  const pending = sendOutput(ledger, "publication_candidate").job.jobId;
  const notPosted = sendOutput(ledger, "publication_candidate").job.jobId;
  must(ledger.settlePublication(notPosted, { kind: "confirmed", outcome: "not_posted" }, NOW));
  const posted = sendOutput(ledger, "publication_candidate").job.jobId;
  must(ledger.settlePublication(posted, { kind: "confirmed", outcome: "posted" }, NOW));
  ledger.close();
  raw(path, (db) => {
    for (const [label, jobId] of [
      ["card", card],
      ["pending link", pending],
      ["not_posted link", notPosted],
    ] as const) {
      expect(() => db.query(NUMBER_INSERT).run(jobId, 7), label).toThrow("frontdoor_number_unproven");
    }
    db.query(NUMBER_INSERT).run(posted, 7);
    expect(db.query("SELECT job_id, pr_number FROM frontdoor_publication_numbers").all()).toEqual([{ job_id: posted, pr_number: 7 }]);
  });
});
