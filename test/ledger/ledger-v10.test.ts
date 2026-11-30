// 판 10(0010-activity-waivers) 이관: 빈 장부, 실행·관측·닫힌 실행이 있는 판 9 장부, 커밋 전 끊김, 판 10 장부를 판 9 코드로 열기.
// 판 9 코드는 판 목록을 0009까지 끊어 연 장부로 대신한다(판 9 이관 시험과 같은 꼴). 파드 이름·ID·digest·시각은 이 시험이 지어낸 값이다.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { type Ledger, loadMigrations, openLedger, type ReceiptInput } from "../../src/ledger/index.ts";
import { clock, digest, id, must, NOW, open, ready, startedWorker, tempPath, WORKER_EXECUTOR } from "./helpers.ts";

const FILE = "0010-activity-waivers.sql";
const VERSION = loadMigrations().findIndex((m) => m.name === FILE) + 1;
const BEFORE = () => loadMigrations().slice(0, VERSION - 1);
const THROUGH = () => loadMigrations().slice(0, VERSION);
const POD = "worker-diagnosis-1a2b-c3de";
const NEW_OBJECTS = [
  "run_activity",
  "run_activity_designated",
  "run_activity_forward",
  "run_activity_permanent",
  "operator_closures_after_activity",
  "finalize_waivers",
  "finalize_waivers_proven",
  "finalize_waivers_fixed",
  "finalize_waivers_permanent",
].sort();

type Started = ReturnType<typeof startedWorker>;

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

const accepted = (s: Started, now: number): ReceiptInput => ({ action: "receipt_accepted", receiptId: id(), runId: s.runId, instructionRequestId: s.requestId, instruction: "task_start", bodyDigest: digest(`accepted:${s.runId}`), now });
const running = (ledger: Ledger, s: Started, now: number) =>
  must(ledger.applyExecutorAnswer({ coverage: "full", runs: [{ run_id: s.runId, state: "running", run_generation: s.from.runGeneration, last_receipt_id: null }] as never, answeredAt: now - 1, now }, { sender: WORKER_EXECUTOR }));
const lastReported = (ledger: Ledger, runId: string) => {
  const read = ledger.peekHolds(64);
  if (!read.known) throw new Error("holds를 읽지 못함");
  return read.value.runs.find((run) => run.runId === runId)?.lastReportedAt;
};

// 접수 영수증을 받고 끊긴 unknown_running 실행.
function lostRun(ledger: Ledger): Started {
  const s = startedWorker(ledger);
  must(ledger.applyReceipt(accepted(s, NOW), s.from));
  must(ledger.markLostFor({ executorId: WORKER_EXECUTOR, now: NOW + 1 }));
  return s;
}

test("이관: 빈 장부는 판 10까지 적용하고 새 표 둘은 비어 있다", () => {
  expect(VERSION).toBe(10);
  expect(loadMigrations().length).toBe(VERSION);
  const path = tempPath();
  open(path, { migrations: THROUGH() }).close();
  expect(rows(path, "SELECT version, name FROM ledger_migrations WHERE version >= ? ORDER BY version", VERSION - 1)).toEqual([
    { version: VERSION - 1, name: "0009-operator-release.sql" },
    { version: VERSION, name: FILE },
  ]);
  expect(rows(path, "SELECT (SELECT count(*) FROM run_activity) AS a, (SELECT count(*) FROM finalize_waivers) AS w")).toEqual([{ a: 0, w: 0 }]);
});

test("이관: 실행·관측·닫힌 실행이 있는 판 9 장부를 판 10으로 올리면 기존 줄과 정의는 그대로이고 새 이름만 더해진다. 판 10 장부는 판 9 코드로 열지 않는다(too_new)", () => {
  const path = tempPath();
  const old = ready(open(path, { migrations: BEFORE() }));
  // 판 9에서 관리자가 닫은 실행 하나(확정 재전송 대상), 관측·영수증이 있는 unknown_running 실행 하나.
  const closed = lostRun(old);
  must(old.closeRunByOperator({ runId: closed.runId, checkedBy: "pod_replaced", podName: POD, podStartedAt: NOW + 60_000, now: NOW + 60_000 }));
  const lost = lostRun(old);
  running(old, lost, NOW + 70_000);
  // 판 9 코드(표 없음)는 활동을 적지 않고, 관리자 닫기에 활동을 보지 않으며, 확정 멈춤을 거절한다.
  expect(lastReported(old, lost.runId)).toBeNull();
  expect(old.waiveFinalize({ runId: closed.runId, executorId: WORKER_EXECUTOR, checkedBy: "store_reset", podName: POD, podStartedAt: NOW + 60_000, now: NOW + 61_000 })).toEqual({ ok: false, reason: "transition_denied" });
  expect(old.closedRunFinalizes()).toMatchObject({ known: true, value: { runs: [{ runId: closed.runId }] } });
  old.close();
  const tables = ["runs", "instructions", "deliveries", "slot_holds", "stop_state", "run_epoch", "operator_closures", "unreceived_closures", "run_sightings", "result_abandons", "slot_hold_releases"];
  const kept = () => tables.map((table) => rows(path, `SELECT * FROM ${table} ORDER BY 1`));
  const objects = () => new Map((rows(path, "SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL") as { name: string; sql: string }[]).map((o) => [o.name, o.sql]));
  const before = kept();
  const nine = objects();

  const upgraded = openLedger(path, { clock, mode: "reopen", migrations: THROUGH() });
  expect(upgraded).toMatchObject({ ok: true, migrated: { from: VERSION - 1, to: VERSION } });
  if (upgraded.ok) upgraded.ledger.close();
  expect(kept()).toEqual(before);
  const ten = objects();
  expect([...nine].filter(([name, sql]) => ten.get(name) !== sql).map(([name]) => name)).toEqual([]);
  expect([...ten.keys()].filter((name) => !nine.has(name)).sort()).toEqual(NEW_OBJECTS);
  expect(rows(path, "SELECT (SELECT count(*) FROM run_activity) AS a, (SELECT count(*) FROM finalize_waivers) AS w")).toEqual([{ a: 0, w: 0 }]);
  expect(rows(path, "PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }]);

  // 올린 장부: 이관 전에 받은 보고는 활동으로 남지 않아 그 실행은 다음 보고까지 판 9와 같게 닫힌다(가-3). 닫힌 실행은 멈출 수 있다.
  const ledger = ready(open(path));
  expect(lastReported(ledger, lost.runId)).toBeNull();
  expect(must(ledger.waiveFinalize({ runId: closed.runId, executorId: WORKER_EXECUTOR, checkedBy: "store_reset", podName: POD, podStartedAt: NOW + 60_000, now: NOW + 61_000 })).waiver.runId).toBe(closed.runId);
  expect(ledger.closedRunFinalizes()).toMatchObject({ known: true, value: { runs: [] } });
  running(ledger, lost, NOW + 80_000);
  expect(lastReported(ledger, lost.runId)).toBe(NOW + 80_000);
  expect(ledger.closeRunByOperator({ runId: lost.runId, checkedBy: "pod_replaced", podName: POD, podStartedAt: NOW + 75_000, now: NOW + 90_000 })).toEqual({ ok: false, reason: "reported_after_pod" });
  ledger.close();
  expect(openLedger(path, { clock, mode: "reopen", migrations: BEFORE() })).toMatchObject({ ok: false, reason: "too_new" });
});

test("이관: 판 10 이관이 커밋 전에 끊기면 판 9 장부 그대로이고(판 9 코드로 열린다), 다시 열면 판 10을 한 번 적용한다", () => {
  const path = tempPath();
  const old = ready(open(path, { migrations: BEFORE() }));
  const lost = lostRun(old);
  running(old, lost, NOW + 70_000);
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
  const nine = openLedger(path, { clock, mode: "reopen", migrations: BEFORE() });
  expect(nine).toMatchObject({ ok: true, migrated: { from: VERSION - 1, to: VERSION - 1 } });
  if (nine.ok) nine.ledger.close();

  const resumed = openLedger(path, { clock, mode: "reopen", migrations: THROUGH() });
  expect(resumed).toMatchObject({ ok: true, migrated: { from: VERSION - 1, to: VERSION } });
  if (resumed.ok) resumed.ledger.close();
  expect(versions()).toEqual([...versionsBefore, { version: VERSION }]);
  expect(runs()).toEqual(runsBefore);
  expect(rows(path, "SELECT count(*) AS n FROM run_activity")).toEqual([{ n: 0 }]);
});
