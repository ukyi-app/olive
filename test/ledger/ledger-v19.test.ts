// 판 19(0019-incident-diagnoses, 장애 색인): 이관, 진단 실행마다 줄 하나가 열리고 한 번만 닫히는 것, 글이 들어가지 못하는 것, 읽기 둘,
// 사본과 새 장부. 줄을 여닫는 것은 실행 줄에 건 트리거라, 시험은 장부의 공개 쓰기로 실행을 끝까지 몰고 표를 원 SQL로 읽는다.
// 경보 이름·PR 번호·결과의 칸은 원 SQL로 채운다. 게시와 병합이 그 칸을 채우는 것은 incident-publication.test.ts가 본다. ID·digest·시각·이름은 이 시험이 지어낸 값이다.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { INCIDENT_OUTCOMES, INCIDENT_READ_MAX, type Ledger, LEDGER_RUN_STATES, LedgerInputError, type LedgerRunState, loadMigrations, MIGRATIONS_DIR, openLedger } from "../../src/ledger/index.ts";
import { beginSession, clock, digest, grant, id, must, NOW, open, ready, startedWorker, tempDir, tempPath, WORKER_EXECUTOR, worker } from "./helpers.ts";

const FILE = "0019-incident-diagnoses.sql";
const VERSION = loadMigrations().findIndex((m) => m.name === FILE) + 1;
const PREVIOUS = loadMigrations()[VERSION - 2]?.name;
const BEFORE = () => loadMigrations().slice(0, VERSION - 1);
const THROUGH = () => loadMigrations().slice(0, VERSION);
const HOUR = 3_600_000;
// 시작 지시를 NOW에 낸 실행은 NOW + 31000부터 관리자가 닫을 수 있다.
const LATER = NOW + 60_000;
const POD = "worker-diagnosis-9a1b-z7qp";
const NEW_OBJECTS = [
  "incident_diagnoses",
  "incident_diagnoses_alert",
  "incident_diagnoses_born_open",
  "incident_diagnoses_close",
  "incident_diagnoses_fixed",
  "incident_diagnoses_open",
  "incident_diagnoses_permanent",
];

interface Row {
  run_id: string;
  alert_name: string | null;
  started_at: number;
  ended_at: number | null;
  pr_number: number | null;
  outcome: string | null;
}
type Started = ReturnType<typeof startedWorker>;

function rows<T = unknown>(path: string, sql: string, ...params: (string | number)[]): T[] {
  const db = new Database(path, { readonly: true });
  try {
    return db.query(sql).all(...params) as T[];
  } finally {
    db.close();
  }
}

function raw(path: string, sql: string, ...params: (string | number | null)[]): void {
  const db = new Database(path);
  try {
    db.run("PRAGMA foreign_keys = ON");
    db.query(sql).run(...params);
  } finally {
    db.close();
  }
}

const index = (path: string) => rows<Row>(path, "SELECT * FROM incident_diagnoses ORDER BY started_at, run_id");
const line = (runId: string, endedAt: number | null, startedAt = NOW): Row => ({ run_id: runId, alert_name: null, started_at: startedAt, ended_at: endedAt, pr_number: null, outcome: null });
const failAt = (point: string) => ({
  at(reached: string) {
    if (reached === point) throw new Error(`주입한 실패: ${point}`);
  },
});

// ---- 실행을 모는 걸음 ----

const accept = (ledger: Ledger, s: Started) =>
  must(ledger.applyReceipt({ action: "receipt_accepted", receiptId: id(), runId: s.runId, instructionRequestId: s.requestId, instruction: "task_start", bodyDigest: digest("accepted"), now: NOW }, s.from));
const begin = (ledger: Ledger, s: Started) =>
  must(ledger.applyReceipt({ action: "receipt_started", receiptId: id(), runId: s.runId, instructionRequestId: s.requestId, bodyDigest: digest("started"), now: NOW }, s.from));
const run = (ledger: Ledger, s: Started) => {
  accept(ledger, s);
  begin(ledger, s);
};
const cancel = (ledger: Ledger, s: Started, reason: "requested" | "deadline", at: number) =>
  must(ledger.recordStopInstruction({ runId: s.runId, requestId: id(), action: "task_cancel", stopGeneration: 0, now: at, reason }));
const stopped = (s: Started, exit: "completed" | "cancelled" | "deadline" | "failed", at: number, receiptId = id()) => ({
  action: "receipt_stopped" as const,
  receiptId,
  runId: s.runId,
  exit,
  bodyDigest: digest(`stopped:${exit}`),
  now: at,
});
const stop = (ledger: Ledger, s: Started, exit: Parameters<typeof stopped>[1], at: number) => must(ledger.applyReceipt(stopped(s, exit, at), s.from));
const report = (ledger: Ledger, s: Started, at: number, reportId = id()) =>
  must(ledger.recordReport({ reportId, action: "report_result", runId: s.runId, bodyDigest: digest("report"), storedRef: `results/${s.runId}`, resultDigest: digest("result"), signal: null, now: at }, s.from));
const finish = (ledger: Ledger, s: Started, outcome: "succeeded" | "failed", at: number) => {
  const requestId = id();
  must(ledger.recordFinalizeInstruction({ runId: s.runId, requestId, stopGeneration: 0, now: at, outcome, resultDigest: outcome === "succeeded" ? digest("result") : null, storedAt: at }));
  must(ledger.applyReceipt({ action: "receipt_cleaned", receiptId: id(), runId: s.runId, instructionRequestId: requestId, bodyDigest: digest("cleaned"), now: at }, s.from));
};
const byOperator = (ledger: Ledger, s: Started, checkedBy: "pod_replaced" | "store_reset") => must(ledger.closeRunByOperator({ runId: s.runId, checkedBy, podName: POD, podStartedAt: LATER, now: LATER }));
const stateOf = (ledger: Ledger, runId: string) => {
  const read = ledger.getRun(runId);
  if (!read.known || read.value === null) throw new Error("실행 없음");
  return read.value;
};

type Step = (ledger: Ledger, s: Started) => unknown;
// until: 줄이 열려 있는 동안의 걸음. closes: 줄을 닫는 걸음과 그 시각. after: 닫힌 뒤에 더 오는 걸음(줄이 바뀌면 안 된다).
interface Ending {
  name: string;
  until: Step[];
  closes: Step;
  at: number;
  after: Step[];
  last: LedgerRunState;
}

const REPEATED = { stop: id(), report: id() };
const ENDINGS: Ending[] = [
  {
    name: "결과를 받아 끝남, 되풀이된 종료 영수증·결과 보고, 정리",
    until: [accept, begin, (l, s) => must(l.applyReceipt(stopped(s, "completed", NOW + 1, REPEATED.stop), s.from)), (l, s) => report(l, s, NOW + 2, REPEATED.report)],
    closes: (l, s) => must(l.markResult({ runId: s.runId, resultDigest: digest("result"), reportId: REPEATED.report, now: NOW + 3 })),
    at: NOW + 3,
    after: [
      (l, s) => must(l.applyReceipt(stopped(s, "completed", NOW + 4, REPEATED.stop), s.from)),
      (l, s) => report(l, s, NOW + 5, REPEATED.report),
      (l, s) => report(l, s, NOW + 6),
      (l, s) => finish(l, s, "succeeded", NOW + 7),
    ],
    last: "finalized",
  },
  {
    name: "결과가 없다는 판정",
    until: [run, (l, s) => stop(l, s, "completed", NOW + 1)],
    closes: (l, s) => must(l.markResult({ runId: s.runId, resultDigest: null, now: NOW + 2 })),
    at: NOW + 2,
    after: [(l, s) => finish(l, s, "failed", NOW + 3)],
    last: "finalized",
  },
  {
    name: "시작한 뒤 취소, 다른 ID로 또 온 종료 영수증",
    until: [run, (l, s) => cancel(l, s, "requested", NOW + 1)],
    closes: (l, s) => stop(l, s, "cancelled", NOW + 2),
    at: NOW + 2,
    after: [(l, s) => l.applyReceipt(stopped(s, "cancelled", NOW + 3), s.from)],
    last: "failed_stopped",
  },
  {
    name: "기한 지남",
    until: [run, (l, s) => cancel(l, s, "deadline", NOW + 600_000)],
    closes: (l, s) => stop(l, s, "deadline", NOW + 600_001),
    at: NOW + 600_001,
    after: [],
    last: "failed_stopped",
  },
  {
    name: "실행기를 잃었다가 늦은 종료 영수증을 받음",
    until: [run, (l) => must(l.markLost(NOW + 1))],
    closes: (l, s) => stop(l, s, "failed", NOW + 2),
    at: NOW + 2,
    after: [(l) => must(l.markLost(NOW + 3))],
    last: "failed_stopped",
  },
  {
    name: "실행기를 잃었고 받은 적이 없어 자동으로 닫음(D-90)",
    until: [(l) => must(l.markLostFor({ executorId: WORKER_EXECUTOR, now: NOW + 1 }))],
    closes: (l, s) => must(l.closeUnreceivedRun({ runId: s.runId, runs: [], answeredAt: NOW + 30_000, receivedAt: NOW + 30_001, now: NOW + 30_002 }, { sender: WORKER_EXECUTOR })),
    at: NOW + 30_002,
    after: [(l, s) => l.applyReceipt(stopped(s, "failed", NOW + 40_000), s.from)],
    last: "not_started",
  },
  {
    name: "실행기를 잃어 관리자가 실패로 닫음(D-91)",
    until: [run, (l) => must(l.markLost(NOW + 1))],
    closes: (l, s) => byOperator(l, s, "pod_replaced"),
    at: LATER,
    after: [(l, s) => l.applyReceipt(stopped(s, "failed", LATER + 1), s.from)],
    last: "not_started",
  },
  {
    name: "결과를 포기함, 그 뒤 늦은 결과 보고와 정리",
    until: [run, (l, s) => stop(l, s, "completed", NOW + 1)],
    closes: (l, s) => must(l.abandonResult({ runId: s.runId, reason: "no_answer", stopReceiptId: stateOf(l, s.runId).stopReceiptId as string, now: NOW + 5_000 })),
    at: NOW + 5_000,
    after: [(l, s) => report(l, s, NOW + 5_001), (l, s) => finish(l, s, "failed", NOW + 5_002)],
    last: "finalized",
  },
  {
    name: "결과를 기다리다 실행기 저장소가 비어 관리자가 닫음",
    until: [run, (l, s) => stop(l, s, "completed", NOW + 1)],
    closes: (l, s) => byOperator(l, s, "store_reset"),
    at: LATER,
    after: [],
    last: "not_started",
  },
  {
    name: "실패로 끝난 뒤 실행기 저장소가 비어 관리자가 닫음",
    until: [run],
    closes: (l, s) => stop(l, s, "failed", NOW + 1),
    at: NOW + 1,
    after: [(l, s) => byOperator(l, s, "store_reset")],
    last: "not_started",
  },
];

for (const ending of ENDINGS) {
  // 걸음마다 장부를 닫고 다시 연다: 표를 원 SQL로 읽으려면 잠금을 놓아야 하고, 그것이 곧 걸음 사이마다 감독이 다시 뜬 경우다.
  test(`줄 하나: ${ending.name}`, () => {
    const path = tempPath();
    let ledger = open(path);
    const s = startedWorker(ledger);
    const reopened = (): Row[] => {
      ledger.close();
      const seen = index(path);
      ledger = ready(open(path));
      return seen;
    };
    expect(reopened()).toEqual([line(s.runId, null)]);
    for (const [i, step] of ending.until.entries()) {
      step(ledger, s);
      expect(reopened(), `열린 동안의 걸음 ${i}`).toEqual([line(s.runId, null)]);
    }
    ending.closes(ledger, s);
    expect(reopened(), "닫는 걸음").toEqual([line(s.runId, ending.at)]);
    for (const [i, step] of ending.after.entries()) {
      step(ledger, s);
      expect(reopened(), `닫힌 뒤의 걸음 ${i}`).toEqual([line(s.runId, ending.at)]);
    }
    expect(stateOf(ledger, s.runId).state).toBe(ending.last);
  });
}

test("줄 없음: 시작 전에 취소한 진단, 다른 역할의 작업자, 세션은 줄을 만들지 않는다", () => {
  const path = tempPath();
  const ledger = ready(open(path));
  const queued = must(ledger.admitRun(worker())).run.runId;
  must(ledger.recordStopInstruction({ runId: queued, requestId: id(), action: "task_cancel", stopGeneration: 0, now: NOW, reason: "requested" }));
  expect(stateOf(ledger, queued).state).toBe("not_started");
  const author = startedWorker(ledger, { role: "code_author", executorId: "executor/code_author/0/store-a" });
  run(ledger, author);
  stop(ledger, author, "failed", NOW + 1);
  beginSession(ledger);
  ledger.close();
  expect(index(path)).toEqual([]);
});

test("한 트랜잭션: 시작이나 종료의 쓰기가 커밋 전에 끊기면 줄도 그 앞 그대로다", () => {
  const path = tempPath();
  const first = ready(open(path));
  const runId = must(first.admitRun(worker())).run.runId;
  first.close();
  const start = (ledger: Ledger) => ledger.startRun({ runId, requestId: id(), stopGeneration: 0, now: NOW });
  const broken = ready(open(path, { faults: failAt("start:before_commit") }));
  expect(start(broken).ok).toBe(false);
  broken.close();
  expect(index(path)).toEqual([]);
  const second = ready(open(path));
  must(start(second));
  const s = { runId, from: { sender: WORKER_EXECUTOR, runGeneration: stateOf(second, runId).runGeneration } } as Started;
  second.close();
  const cut = ready(open(path, { faults: failAt("receipt:before_commit") }));
  expect(cut.applyReceipt(stopped(s, "failed", NOW + 1), s.from).ok).toBe(false);
  cut.close();
  expect(index(path)).toEqual([line(runId, null)]);
});

test("시계가 뒤로 가도 종료는 거절되지 않고, 줄은 시작보다 이른 끝 시각으로 닫힌다", () => {
  const path = tempPath();
  const ledger = open(path);
  const s = startedWorker(ledger);
  stop(ledger, s, "failed", NOW - 5_000);
  ledger.close();
  expect(index(path)).toEqual([line(s.runId, NOW - 5_000)]);
});

// 표의 트리거만 떼어 상태마다 본다. 장부의 실제 전이는 위의 끝 경우가 본다.
test("상태마다: 끝나지 않은 상태에서는 열려 있고 나머지에서는 닫힌다", () => {
  const OPEN: Record<LedgerRunState, boolean> = {
    queued: true,
    preparing: true,
    running: true,
    stopping: true,
    unknown_running: true,
    checking: true,
    ready_result: false,
    failed_stopped: false,
    not_started: false,
    cleanup_pending: false,
    finalized: false,
  };
  const db = new Database(":memory:");
  try {
    db.run("CREATE TABLE runs (run_id TEXT PRIMARY KEY, kind TEXT, role TEXT, state TEXT, updated_at INTEGER)");
    db.run("CREATE TABLE instructions (run_id TEXT, action TEXT, issued_at INTEGER)");
    db.run(readFileSync(join(MIGRATIONS_DIR, FILE), "utf8"));
    for (const state of LEDGER_RUN_STATES) {
      if (state === "queued" || state === "preparing") continue;
      db.query("INSERT INTO runs VALUES (?, 'worker', 'diagnosis', 'queued', 1)").run(state);
      db.query("UPDATE runs SET state = 'preparing', updated_at = 2 WHERE run_id = ?").run(state);
      db.query("UPDATE runs SET state = ?, updated_at = 3 WHERE run_id = ?").run(state, state);
      expect(db.query("SELECT started_at, ended_at FROM incident_diagnoses WHERE run_id = ?").get(state), state).toEqual({ started_at: 2, ended_at: OPEN[state] ? null : 3 });
    }
  } finally {
    db.close();
  }
});

// ---- 이관 ----

test("이관: 빈 장부는 이 판까지 적용하고 새 표는 비어 있다. 판은 바로 앞 판 다음이다", () => {
  expect(VERSION).toBe(Number.parseInt(FILE, 10));
  const path = tempPath();
  open(path, { migrations: THROUGH() }).close();
  expect(rows(path, "SELECT version, name FROM ledger_migrations WHERE version >= ? ORDER BY version", VERSION - 1)).toEqual([
    { version: VERSION - 1, name: PREVIOUS },
    { version: VERSION, name: FILE },
  ]);
  expect(index(path)).toEqual([]);
});

test("이관: 앞 판 장부를 올리면 기존 줄과 정의는 그대로이고 새 이름만 더해진다. 다시 열어도 같고, 앞 판 코드로는 열지 않는다(too_new)", () => {
  const path = tempPath();
  const old = open(path, { migrations: BEFORE() });
  const done = startedWorker(old);
  run(old, done);
  stop(old, done, "failed", NOW + 1);
  finish(old, done, "failed", NOW + 2);
  expect(old.diagnosisIncident({ runId: done.runId })).toEqual({ known: true, value: null });
  expect(old.recentDiagnosisIncidents({ alertName: "KubeJobFailed", limit: 1 })).toEqual({ known: true, value: [] });
  old.close();
  const tables = rows<{ name: string }>(path, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'ledger_migrations' ORDER BY name").map((t) => t.name);
  const kept = () => tables.map((table) => rows(path, `SELECT * FROM ${table} ORDER BY 1`));
  const objects = () => new Map(rows<{ name: string; sql: string }>(path, "SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL").map((o) => [o.name, o.sql]));
  const before = kept();
  const previous = objects();
  const upgraded = openLedger(path, { clock, mode: "reopen", migrations: THROUGH() });
  expect(upgraded).toMatchObject({ ok: true, migrated: { from: VERSION - 1, to: VERSION } });
  if (upgraded.ok) upgraded.ledger.close();
  const current = objects();
  expect([...previous].filter(([name, sql]) => current.get(name) !== sql).map(([name]) => name)).toEqual([]);
  expect([...current.keys()].filter((name) => !previous.has(name)).sort()).toEqual(NEW_OBJECTS);
  expect(kept()).toEqual(before);
  expect(rows(path, "PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }]);
  expect(rows(path, "PRAGMA foreign_key_check")).toEqual([]);
  // 이미 끝난 진단은 거슬러 적지 않는다.
  expect(index(path)).toEqual([]);
  const again = openLedger(path, { clock, mode: "reopen", migrations: THROUGH() });
  expect(again).toMatchObject({ ok: true, migrated: { from: VERSION, to: VERSION } });
  if (again.ok) again.ledger.close();
  expect(objects()).toEqual(current);
  expect(kept()).toEqual(before);
  expect(openLedger(path, { clock, mode: "reopen", migrations: BEFORE() })).toMatchObject({ ok: false, reason: "too_new" });
});

const IN_FLIGHT: [LedgerRunState, Step[]][] = [
  ["preparing", []],
  ["running", [run]],
  ["stopping", [run, (l, s) => cancel(l, s, "requested", NOW + 1)]],
  ["unknown_running", [run, (l) => must(l.markLost(NOW + 1))]],
  ["checking", [run, (l, s) => stop(l, s, "completed", NOW + 1)]],
];
for (const [state, steps] of IN_FLIGHT) {
  test(`이관: 올릴 때 ${state}인 진단은 시작 지시의 시각으로 줄이 하나 열리고, 다시 열어도 하나이며, 끝나면 닫힌다`, () => {
    const path = tempPath();
    const old = open(path, { migrations: BEFORE() });
    const s = startedWorker(old);
    for (const step of steps) step(old, s);
    expect(stateOf(old, s.runId).state).toBe(state);
    old.close();
    ready(open(path)).close();
    expect(index(path)).toEqual([line(s.runId, null)]);
    const ledger = ready(open(path));
    if (state === "checking") must(ledger.markResult({ runId: s.runId, resultDigest: null, now: NOW + 9 }));
    else stop(ledger, s, "failed", NOW + 9);
    ledger.close();
    expect(index(path)).toEqual([line(s.runId, NOW + 9)]);
  });
}

test("이관: 커밋 전에 끊기면 앞 판 장부 그대로이고, 다시 열면 한 번 적용한다", () => {
  const path = tempPath();
  const old = open(path, { migrations: BEFORE() });
  const s = startedWorker(old);
  old.close();
  const schema = () => rows(path, "SELECT type, name, sql FROM sqlite_master ORDER BY type, name");
  const before = schema();
  expect(openLedger(path, { clock, mode: "reopen", migrations: THROUGH(), faults: failAt(`migration:${VERSION}`) })).toMatchObject({ ok: false, reason: "migration_failed" });
  expect(schema()).toEqual(before);
  const prior = openLedger(path, { clock, mode: "reopen", migrations: BEFORE() });
  expect(prior).toMatchObject({ ok: true, migrated: { from: VERSION - 1, to: VERSION - 1 } });
  if (prior.ok) prior.ledger.close();
  open(path, { migrations: THROUGH() }).close();
  expect(index(path)).toEqual([line(s.runId, null)]);
});

// ---- 글과 고침을 막는 것 ----

// 끝난 진단 하나가 있는 장부의 경로와 그 실행.
function ended(at = NOW + 1): { path: string; runId: string } {
  const path = tempPath();
  const ledger = open(path);
  const s = startedWorker(ledger);
  stop(ledger, s, "failed", at);
  ledger.close();
  return { path, runId: s.runId };
}

test("글을 담을 칸이 없다: 칸은 여섯뿐이고, 경보 이름은 규칙 이름의 꼴만 DB와 읽기가 똑같이 받는다", () => {
  const { path } = ended();
  expect(rows<{ name: string; type: string }>(path, "SELECT name, type FROM pragma_table_info('incident_diagnoses')").map((c) => [c.name, c.type])).toEqual([
    ["run_id", "TEXT"],
    ["alert_name", "TEXT"],
    ["started_at", "INTEGER"],
    ["ended_at", "INTEGER"],
    ["pr_number", "INTEGER"],
    ["outcome", "TEXT"],
  ]);
  const names: [string, boolean][] = [
    ["HomelabBotExternalTaskUnavailable", true],
    ["a", true],
    ["Node_9", true],
    ["A".repeat(64), true],
    ["A".repeat(65), false],
    ["", false],
    ["9Node", false],
    ["_Node", false],
    ["디스크가 찼어요", false],
    ["Pod is down", false],
    ["Pod-down", false],
    ["Pod.down", false],
    ["KubeJobFailed\n", false],
    ["KubeJobFailed\0 뒤의 글", false],
    ["Kubé", false],
  ];
  for (const [name, allowed] of names) {
    const fresh = ended();
    const fill = () => raw(fresh.path, "UPDATE incident_diagnoses SET alert_name = ?", name);
    const ledger = () => ready(open(fresh.path)).recentDiagnosisIncidents({ alertName: name, limit: 1 });
    if (allowed) {
      fill();
      expect(ledger(), name).toMatchObject({ known: true, value: [{ alertName: name }] });
    } else {
      expect(fill, JSON.stringify(name)).toThrow("CHECK constraint failed");
      expect(ledger, JSON.stringify(name)).toThrow(LedgerInputError);
    }
  }
});

test("결과: 코드의 목록과 DB의 목록이 같고, 끝난 줄에만 들어가며, PR의 결과에는 PR 번호가 있어야 한다", () => {
  const { path, runId } = ended();
  const sql = rows<{ sql: string }>(path, "SELECT sql FROM sqlite_master WHERE name = 'incident_diagnoses'")[0]?.sql ?? "";
  expect([...(/outcome IN \(([^)]*)\)/.exec(sql)?.[1] ?? "").matchAll(/'([a-z_]+)'/g)].map((m) => m[1])).toEqual([...INCIDENT_OUTCOMES]);
  for (const bad of ["원인은 디스크", "completed", "", "cause_found\0"]) expect(() => raw(path, "UPDATE incident_diagnoses SET outcome = ?", bad), bad).toThrow("CHECK constraint failed");
  expect(() => raw(path, "UPDATE incident_diagnoses SET outcome = 'pr_opened'")).toThrow("CHECK constraint failed");
  expect(() => raw(path, "UPDATE incident_diagnoses SET outcome = 'pr_merged'")).toThrow("CHECK constraint failed");
  expect(() => raw(path, "UPDATE incident_diagnoses SET pr_number = 0")).toThrow("CHECK constraint failed");
  raw(path, "UPDATE incident_diagnoses SET outcome = 'cause_found'");
  raw(path, "UPDATE incident_diagnoses SET outcome = 'pr_opened', pr_number = 7");
  raw(path, "UPDATE incident_diagnoses SET outcome = 'pr_merged'");
  expect(index(path)).toEqual([{ ...line(runId, NOW + 1), outcome: "pr_merged", pr_number: 7 }]);
  const live = tempPath();
  const ledger = open(live);
  startedWorker(ledger);
  ledger.close();
  expect(() => raw(live, "UPDATE incident_diagnoses SET outcome = 'human_action'")).toThrow("CHECK constraint failed");
});

test("고침: 적힌 값은 원 SQL로도 바꾸거나 비우거나 지우지 못한다", () => {
  const { path, runId } = ended();
  raw(path, "UPDATE incident_diagnoses SET alert_name = 'KubeJobFailed', pr_number = 7, outcome = 'pr_opened'");
  const before = index(path);
  for (const change of [
    "run_id = 'x'",
    "started_at = started_at + 1",
    "ended_at = ended_at + 1",
    "ended_at = NULL, outcome = NULL",
    "alert_name = 'NodeMemoryHigh'",
    "alert_name = NULL",
    "pr_number = 8",
    "outcome = NULL",
  ]) {
    expect(() => raw(path, `UPDATE incident_diagnoses SET ${change}`), change).toThrow("incident_diagnosis_fixed");
  }
  expect(() => raw(path, "DELETE FROM incident_diagnoses")).toThrow("incident_diagnosis_fixed");
  expect(index(path)).toEqual(before);
  // REPLACE는 DELETE 트리거 없이 줄을 지우고 다시 넣는다. 끝난 진단은 실행 상태로도 막히므로 진행 중인 진단의 줄로 본다.
  const live = tempPath();
  const ledger = open(live);
  const s = startedWorker(ledger);
  ledger.close();
  raw(live, "UPDATE incident_diagnoses SET alert_name = 'KubeJobFailed'");
  for (const target of [[path, runId], [live, s.runId]] as const) {
    expect(() => raw(target[0], "INSERT OR REPLACE INTO incident_diagnoses (run_id, started_at) VALUES (?, 1)", target[1])).toThrow("incident_diagnosis_unproven");
  }
  expect(index(live)).toEqual([{ ...line(s.runId, null), alert_name: "KubeJobFailed" }]);
});

test("넣기: 원 SQL로는 시작하지 않은 진단, 다른 역할, 모르는 실행의 줄과 이미 끝난 꼴의 줄을 세 INSERT 방식 모두 넣지 못한다", () => {
  const path = tempPath();
  const ledger = ready(open(path));
  const queued = must(ledger.admitRun(worker())).run.runId;
  const author = startedWorker(ledger, { role: "code_author", executorId: "executor/code_author/0/store-a" }).runId;
  ledger.close();
  const done = ended();
  for (const mode of ["INSERT", "INSERT OR REPLACE", "INSERT OR IGNORE"]) {
    for (const runId of [queued, author, id()]) {
      expect(() => raw(path, `${mode} INTO incident_diagnoses (run_id, started_at) VALUES (?, 1)`, runId), mode).toThrow("incident_diagnosis_unproven");
    }
    expect(() => raw(done.path, `${mode} INTO incident_diagnoses (run_id, started_at) VALUES (?, 1)`, done.runId), mode).toThrow("incident_diagnosis_unproven");
  }
  expect(index(path)).toEqual([]);
  // 줄이 없는 진행 중 진단(앞 판 장부에 이관의 채우기를 뺀 스키마만 입힌 것)이라도 끝난 꼴로는 넣지 못하고 열린 꼴로만 넣는다.
  const [schemaOnly = ""] = readFileSync(join(MIGRATIONS_DIR, FILE), "utf8").split(/^INSERT INTO incident_diagnoses/m);
  const live = tempPath();
  const other = open(live, { migrations: BEFORE() });
  const s = startedWorker(other);
  other.close();
  const db = new Database(live);
  try {
    db.run(schemaOnly);
    for (const extra of ["ended_at", "pr_number"]) {
      expect(() => db.query(`INSERT INTO incident_diagnoses (run_id, started_at, ${extra}) VALUES (?, 1, 2)`).run(s.runId), extra).toThrow("incident_diagnosis_unproven");
    }
    db.query("INSERT INTO incident_diagnoses (run_id, started_at) VALUES (?, 1)").run(s.runId);
  } finally {
    db.close();
  }
});

test("원문: 경보 입력으로 시작한 진단의 줄에는 원문의 참조도 지문도 없고, 입력 원문을 잊어도 줄은 그대로다", () => {
  const path = tempPath();
  const ledger = ready(open(path));
  const jobId = id();
  const source = { ref: `source-store/${id()}`, digest: digest("경보 원문"), expiresAt: NOW + HOUR };
  must(ledger.applyFrontDoorInput({ sender: "front-door", jobId, requestDigest: digest("submit"), stopGeneration: 0, source: "alert", sourceRef: source, now: NOW }));
  const s = startedWorker(ledger, { inputRequestId: jobId, inputDigest: source.digest });
  stop(ledger, s, "failed", NOW + 1);
  ledger.close();
  const before = index(path);
  expect(before).toEqual([line(s.runId, NOW + 1)]);
  const again = ready(open(path));
  must(again.applyFrontDoorForget({ sender: "front-door", jobId: id(), requestDigest: digest("forget"), sourceRef: source.ref, now: NOW + 2 }));
  expect(again.inputSource({ requestId: jobId, now: NOW + 2 })).toMatchObject({ value: { ended: true } });
  again.close();
  expect(index(path)).toEqual(before);
});

// ---- 읽기 ----

test("읽기: 실행 ID로 한 줄, 경보 이름으로 늦게 시작한 것부터 정한 수까지. 이름이 없는 줄은 이름 읽기에 나오지 않는다", () => {
  const path = tempPath();
  let now = NOW;
  const options = { clock: () => now };
  const ledger = ready(open(path, options));
  const runs: string[] = [];
  for (let i = 0; i < 5; i += 1) {
    now = NOW + i * 1_000;
    const runId = must(ledger.admitRun(worker({ now }))).run.runId;
    must(ledger.startRun({ runId, requestId: id(), stopGeneration: 0, now }));
    runs.push(runId);
    if (i === 4) break;
    const s = { runId, from: { sender: WORKER_EXECUTOR, runGeneration: stateOf(ledger, runId).runGeneration } } as Started;
    stop(ledger, s, "failed", now + 1);
    finish(ledger, s, "failed", now + 2);
  }
  ledger.close();
  const [a, b, c, d, e] = runs as [string, string, string, string, string];
  for (const runId of [a, b, e]) raw(path, "UPDATE incident_diagnoses SET alert_name = 'KubeJobFailed' WHERE run_id = ?", runId);
  raw(path, "UPDATE incident_diagnoses SET alert_name = 'KubeJobFailedTwice' WHERE run_id = ?", c);
  raw(path, "UPDATE incident_diagnoses SET pr_number = 41, outcome = 'pr_opened' WHERE run_id = ?", b);
  const again = ready(open(path, options));
  const lineOf = (runId: string) => again.diagnosisIncident({ runId });
  const recent = (alertName: string, limit: number) => again.recentDiagnosisIncidents({ alertName, limit });
  const second = { runId: b, alertName: "KubeJobFailed", startedAt: NOW + 1_000, endedAt: NOW + 1_001, prNumber: 41, outcome: "pr_opened" as const };
  const last = { runId: e, alertName: "KubeJobFailed", startedAt: NOW + 4_000, endedAt: null, prNumber: null, outcome: null };
  expect(lineOf(b)).toEqual({ known: true, value: second });
  expect(lineOf(d)).toEqual({ known: true, value: { runId: d, alertName: null, startedAt: NOW + 3_000, endedAt: NOW + 3_001, prNumber: null, outcome: null } });
  expect(lineOf(id())).toEqual({ known: true, value: null });
  expect(recent("KubeJobFailed", 2)).toEqual({ known: true, value: [last, second] });
  expect(recent("KubeJobFailed", INCIDENT_READ_MAX)).toMatchObject({ known: true, value: [{ runId: e }, { runId: b }, { runId: a }] });
  expect(recent("NodeMemoryHigh", 5)).toEqual({ known: true, value: [] });
  for (const limit of [0, -1, 1.5, INCIDENT_READ_MAX + 1]) expect(() => recent("KubeJobFailed", limit), String(limit)).toThrow(LedgerInputError);
  expect(() => again.diagnosisIncident({ runId: "x" })).toThrow(LedgerInputError);
  // 훑는 읽기는 이름과 상관없이 늦게 시작한 것부터이고, 다 싣지 못한 수를 total로 알린다.
  const page = (since: number, max: number, until: number | null = null) => again.peekIncidents({ since, until, max });
  expect(page(NOW + 1_000, 2)).toEqual({ known: true, value: { rows: [{ ...last, source: null }, { runId: d, alertName: null, startedAt: NOW + 3_000, endedAt: NOW + 3_001, prNumber: null, outcome: null, source: null }], total: 4, withResult: 0, withoutResult: 3, open: 1, any: true, recordsFrom: NOW, held: false } });
  // until은 들지 않는다. 기간 밖만 물어도 줄이 있다는 것은 안다.
  expect(page(NOW + 3_000, 5, NOW + 3_001)).toMatchObject({ known: true, value: { rows: [{ runId: d }], total: 1 } });
  expect(page(NOW + 2_999, 5, NOW + 3_000)).toMatchObject({ known: true, value: { any: true } });
  expect(() => page(0, 1, -1)).toThrow(LedgerInputError);
  for (const [since, max] of [[-1, 1], [0, 1.5], [0, -1]] as const) expect(() => page(since, max), String([since, max])).toThrow(LedgerInputError);
  again.close();
  expect(page(0, 1)).toEqual({ known: false, reason: "closed" });
  expect(lineOf(b)).toEqual({ known: false, reason: "closed" });
  expect(recent("KubeJobFailed", 1)).toEqual({ known: false, reason: "closed" });
});

// ---- 사본과 새 장부 ----

test("사본: 새 표의 줄과 트리거가 사본에 그대로 들고, 사본으로 연 장부에서도 진행 중이던 줄이 닫힌다", () => {
  const dir = tempDir();
  const original = join(dir, "ledger.db");
  const copy = join(dir, "copy.db");
  const ledger = open(original);
  const s = startedWorker(ledger);
  must(ledger.createSnapshot({ path: copy, maxBytes: 10_000_000 }));
  ledger.close();
  const restored = open(copy);
  expect(restored.diagnosisIncident({ runId: s.runId })).toEqual({ known: true, value: { runId: s.runId, alertName: null, startedAt: NOW, endedAt: null, prNumber: null, outcome: null } });
  stop(restored, s, "failed", NOW + 1);
  restored.close();
  expect(index(copy)).toEqual([line(s.runId, NOW + 1)]);
  expect(index(original)).toEqual([line(s.runId, null)]);
});

test("새 장부: 표는 비어서 시작하고, 정지와 풀기로 실행 세대를 올린 뒤 시작한 진단도 줄이 하나다", () => {
  const path = tempPath();
  const ledger = ready(open(path));
  const step = (stopGeneration: number) => {
    const jobId = id();
    return { sender: "front-door", jobId, requestDigest: digest(jobId), stopGeneration, now: NOW };
  };
  must(ledger.applyFrontDoorStopPrepare(step(1)));
  must(ledger.applyFrontDoorStopCommit(step(1)));
  must(ledger.applyFrontDoorReleasePrepare(step(1)));
  expect(must(ledger.applyFrontDoorReleaseCommit({ ...step(1), executionGeneration: 2 })).job.outcome).toBe("released");
  expect(ledger.runEpoch()).toEqual({ known: true, value: 2 });
  expect(grant(ledger)).toBe(true);
  const runId = must(ledger.admitRun(worker())).run.runId;
  must(ledger.startRun({ runId, requestId: id(), stopGeneration: 1, now: NOW }));
  ledger.close();
  expect(index(path)).toEqual([line(runId, null)]);
});
