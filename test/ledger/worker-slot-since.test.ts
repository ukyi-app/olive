// 작업자 자리의 시작 시각 읽기(peekWorkerSlotSince). 감독의 상태 줄이 이 값으로 자리의 나이를 센다.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { RESTORE_KEY } from "../../src/ledger/ledger.ts";
import { SLOT_FREE } from "../../src/ledger/states.ts";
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

test("자리를 쥔 상태의 조건은 유일 인덱스의 조건과 같다. 갈라지면 읽기가 끝난 실행까지 훑는다", () => {
  const { path, ledger } = moving();
  ledger.close();
  const db = new Database(path, { readonly: true });
  const { sql } = db.query("SELECT sql FROM sqlite_master WHERE name = 'runs_one_per_slot'").get() as { sql: string };
  db.close();
  expect(sql).toEndWith(`WHERE state NOT IN (${SLOT_FREE.map((state) => `'${state}'`).join(", ")})`);
});
