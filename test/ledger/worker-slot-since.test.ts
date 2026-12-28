// 작업자 자리의 시작 시각 읽기(peekWorkerSlotSince). 감독의 상태 줄이 이 값으로 자리의 나이를 센다.
import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { RESTORE_KEY, type WorkerSlotPeek } from "../../src/ledger/ledger.ts";
import { grant, id, must, NOW, open, ready, session, SESSION_EXECUTOR, startedWorker, tempPath, worker, WORKER_EXECUTOR } from "./helpers.ts";

const HOUR = 3_600_000;
const since = (value: number | null) => ({ known: true, value }) as const;

// 시각을 시험이 옮기는 장부.
function moving(path = tempPath()) {
  const at = { now: NOW };
  return { path, at, ledger: open(path, { clock: () => at.now }) };
}

test("자리가 비어 있으면 null이다. 대기 실행과 세션 자리의 관측은 세지 않는다", () => {
  const { ledger } = moving();
  expect(ledger.peekWorkerSlotSince()).toEqual(since(null));
  ready(ledger);
  must(ledger.admitRun(worker()));
  must(ledger.admitRun(session()));
  must(ledger.holdSlots(RESTORE_KEY, [{ executorId: SESSION_EXECUTOR, runId: id(), kind: "session", runGeneration: 1, holdsSlot: true, why: "outside_ledger" }], NOW));
  expect(ledger.peekWorkerSlotSince()).toEqual(since(null));
});

test("실행은 첫 시작 지시의 시각이다. 임대 연장과 다시 연 장부가 시각을 옮기지 않는다", () => {
  const { path, at, ledger } = moving();
  const run = startedWorker(ledger);
  expect(ledger.peekWorkerSlotSince()).toEqual(since(NOW));
  for (const later of [10_000, 20_000]) {
    at.now = NOW + later;
    must(ledger.recordRenewInstruction({ runId: run.runId, requestId: id(), stopGeneration: 0, now: at.now }));
  }
  expect(ledger.peekWorkerSlotSince()).toEqual(since(NOW));
  ledger.close();
  expect(ledger.peekWorkerSlotSince()).toEqual({ known: false, reason: "closed" });
  expect(open(path, { clock: () => NOW + HOUR }).peekWorkerSlotSince()).toEqual(since(NOW));
});

test("점유 관측: 장부가 시작한 실행은 관측을 다시 적어도 시작 지시의 시각이고, 장부 밖 실행은 마지막으로 관측한 시각이다. 가장 오래된 것을 낸다", () => {
  const { at, ledger } = moving();
  const run = startedWorker(ledger);
  const seen = (runId: string, why: "outside_ledger" | "generation", when: number) =>
    must(ledger.holdSlots(RESTORE_KEY, [{ executorId: WORKER_EXECUTOR, runId, kind: "worker", runGeneration: 7, holdsSlot: true, why }], when)).holds[0]!;
  const release = (hold: { runId: string; observation: number }) =>
    must(ledger.clearSlotHold({ executorId: WORKER_EXECUTOR, runId: hold.runId, runGeneration: 7, observation: hold.observation }));
  // 실행 줄이 자리를 놓은 뒤에도 그 실행의 관측이 자리를 막는다.
  at.now = NOW + HOUR;
  must(ledger.markLostFor({ executorId: WORKER_EXECUTOR, now: at.now }));
  expect(ledger.peekWorkerSlotSince()).toEqual(since(NOW));
  must(ledger.closeRunByOperator({ runId: run.runId, checkedBy: "pod_replaced", podName: "executor-0", podStartedAt: at.now, now: at.now }));
  expect(ledger.peekWorkerSlotSince()).toEqual(since(null));
  seen(run.runId, "generation", NOW + HOUR);
  const known = seen(run.runId, "generation", NOW + 2 * HOUR);
  expect(ledger.peekWorkerSlotSince()).toEqual(since(NOW));

  const ghost = id();
  seen(ghost, "outside_ledger", NOW + 2 * HOUR);
  expect(ledger.peekWorkerSlotSince()).toEqual(since(NOW));
  release(known);
  expect(ledger.peekWorkerSlotSince()).toEqual(since(NOW + 2 * HOUR));
  const again = seen(ghost, "outside_ledger", NOW + 3 * HOUR);
  expect(ledger.peekWorkerSlotSince()).toEqual(since(NOW + 3 * HOUR));
  release(again);
  expect(ledger.peekWorkerSlotSince()).toEqual(since(null));
});

test("peekWorkerSlots: 쥔 것마다 역할과 시작 시각이다. 시작 지시가 장부에 없는 실행의 역할은 실행기의 이름으로 짐작하지 않고 null이다", () => {
  const { ledger } = moving();
  const slots = (value: WorkerSlotPeek[]) => ({ known: true, value }) as const;
  expect(ledger.peekWorkerSlots()).toEqual(slots([]));
  const executorId = "executor/code_author/0/store-a";
  const run = startedWorker(ledger, { role: "code_author", executorId });
  expect(ledger.peekWorkerSlots()).toEqual(slots([{ role: "code_author", since: NOW }]));
  const hold = (runId: string, why: "outside_ledger" | "generation", when: number) =>
    must(ledger.holdSlots(RESTORE_KEY, [{ executorId, runId, kind: "worker", runGeneration: 7, holdsSlot: true, why }], when));
  hold(run.runId, "generation", NOW + HOUR);
  hold(id(), "outside_ledger", NOW + 2 * HOUR);
  const all = ledger.peekWorkerSlots();
  if (!all.known) throw new Error(all.reason);
  expect([...all.value].sort((a, b) => a.since - b.since)).toEqual([
    { role: "code_author", since: NOW },
    { role: "code_author", since: NOW },
    { role: null, since: NOW + 2 * HOUR },
  ]);
  ledger.close();
  expect(ledger.peekWorkerSlots()).toEqual({ known: false, reason: "closed" });

  // 실행 줄은 있어도 시작 지시를 낸 적이 없으면 역할을 모르는 것이다.
  const other = moving().ledger;
  ready(other);
  const { run: queued } = must(other.admitRun(worker({ role: "code_author", executorId })));
  must(other.holdSlots(RESTORE_KEY, [{ executorId, runId: queued.runId, kind: "worker", runGeneration: 7, holdsSlot: true, why: "generation" }], NOW + HOUR));
  expect(other.peekWorkerSlots()).toEqual(slots([{ role: null, since: NOW + HOUR }]));
});

test("읽지 못하면 모름이고 장부의 건강과 접수 허가는 그대로다", () => {
  let armed = false;
  const ledger = open(tempPath(), {
    faults: {
      at(point: string) {
        if (point !== "read" || !armed) return;
        armed = false;
        throw Object.assign(new Error("fixture"), { code: "SQLITE_IOERR" });
      },
    },
  });
  ready(ledger);
  expect(grant(ledger)).toBe(true);
  armed = true;
  expect(ledger.peekWorkerSlotSince()).toEqual({ known: false, reason: "io" });
  expect([armed, ledger.health(), ledger.intakeOpen()]).toEqual([false, { writable: true }, true]);
});

test("실행을 찾는 질의는 자리의 부분 인덱스를 탄다: 끝난 실행까지 훑지 않는다", () => {
  let conn!: Database;
  const ledger = open(tempPath(), { faults: { at() {}, onOpen: (db) => (conn = db) } });
  const plain = conn.query.bind(conn);
  const asked: string[] = [];
  conn.query = ((sql: string) => {
    asked.push(sql);
    return plain(sql);
  }) as Database["query"];
  expect(ledger.peekWorkerSlotSince()).toEqual(since(null));
  const plans = asked.filter((sql) => /\bFROM runs\b/.test(sql)).map((sql) => (plain(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((row) => row.detail).join("\n"));
  expect(plans).toEqual([expect.stringMatching(/^SEARCH \w+ USING (?:COVERING )?INDEX runs_one_per_slot /)]);
});
