// 5단계가 필수 실행기 빠짐만으로 닫힌 뒤 빠졌던 실행기가 돌아오면, 감독이 끝 차례를 밟고 99로 끝나 재시작에 맡기는가(D-197).
// 판정·장부 쓰기·기한은 바꾸지 않으므로, 비교 기준은 같은 사건 순서에 "감독이 끝낸 시각에 관리자 재시작"을 넣은 순서다(R2b).
// 정지·현관이나 관측 중계 빠짐으로 닫혔으면 끝내지 않는다(R3·R5). 세계는 boot-peer-wait.test.ts의 arrange와 같다.
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { parsePrincipal, type RunStatus } from "../../../src/contract/v1/index.ts";
import type { OccupancyAnswer } from "../../../src/ledger/index.ts";
import type { LogFields, RunningSupervisor } from "../../../src/supervisor/runtime/boot.ts";
import { open } from "../../ledger/helpers.ts";
import { executorKey, FILES, FRONT_ROWS, registryDoc, SESSION_TARGET, WALL, type World, world } from "./boot-world.ts";

const WAIT_MS = 25_000;
const BEAT_EVERY_MS = 100;
const CLOSED_BY_PEER = "peer_unconfirmed,occupancy_unconfirmed";
// 필수 실행기는 세션 실행기뿐이라 등록표 줄을 세션 줄로 둔다(인스턴스는 줄 차례).
const EXECUTOR = "executor/session/0/store-a";
const SESSION_B = "executor/session/1/store-a";
// 뒤 줄을 작업자 줄로 둔 arrange의 둘째 줄.
const WORKER_B = "executor/diagnosis/1/store-a";
// 장부에 없는 실행. 2단계가 실행기의 답에서 이것을 보면 점유 차단(slot_holds)을 쓴다.
const GHOST: RunStatus = { run_id: "cba41caf-f9a6-4d38-b1e7-5953b22896a0", state: "running", run_generation: 1, last_receipt_id: null };

// 등록표의 활성 실행기 executors개(EXECUTOR, SESSION_B 차례). links에 있는 실행기만 연결 표에 인사한 연결(전체 점유 하나)로 보인다.
// greetedCounts는 실제 연결 표의 같은 이름 함수처럼 주체별 연결 수만 낸다(실행 목록 없음).
// rest가 "diagnosis"면 첫 줄만 세션 줄이고 나머지는 작업자 줄이다.
function arrange(executors: number, restoreStepWaitMs = 30_000, ledgerPath: string | null = null, rest: "session" | "diagnosis" = "session") {
  const timing = { beatEveryMs: BEAT_EVERY_MS, beatWaitMs: 1_000, restoreStepWaitMs, startupWaitMs: 500, stopWaitMs: 10_000 };
  const registry = { environment: "home", targets: [{ target: "reader", namespace: "olive-reader", roles: ["diagnosis" as const] }, SESSION_TARGET] };
  const w = world({ settings: { timing, registry } });
  if (ledgerPath !== null) {
    w.settings = { ...w.settings, ledgerPath };
    (w as { ledgerPath: string }).ledgerPath = ledgerPath;
  }
  const rows = Array.from({ length: executors }, (_, i) => ({ publicKeyRaw: executorKey().raw, slot: i === 0 ? ("session" as const) : rest }));
  w.files.set(FILES.registry, () => Promise.resolve(registryDoc(rows)));
  const links = new Map<number, { who: string; runs: RunStatus[] }>();
  const server = w.fake.server as unknown as Record<string, unknown>;
  server.recognized = (who: string) => [...links].find(([, link]) => link.who === who)?.[0] ?? null;
  server.table = () => {
    const snap = [...links];
    return {
      candidates: () => snap.map(([connection, link]) => ({ connection, target: "reader", keyId: "key-1", principal: parsePrincipal(link.who), hello: { profile_revision: "", policy_revision: "policy-1" } })),
      occupancy: (): OccupancyAnswer[] => snap.map(([, link]) => ({ executorId: link.who, coverage: "full", runs: link.runs.map((run) => ({ ...run })) })),
      greetedCounts: () => {
        const counts = new Map<string, number>();
        for (const [, link] of snap) counts.set(link.who, (counts.get(link.who) ?? 0) + 1);
        return counts;
      },
      get: (id: number) => {
        const link = snap.find(([connection]) => connection === id)?.[1];
        return link && { id, phase: "greeted", sync: { principal: link.who, generation: 0 }, greeting: { issued_at: WALL, runs: link.runs } };
      },
    };
  };
  // 현관 이웃 행을 물은 단조 시각. 이웃 행은 2단계에서만 묻는다.
  const asked: number[] = [];
  w.front.peers = async () => {
    asked.push(w.time.monoNow());
    return FRONT_ROWS;
  };
  // 기록마다 그때의 단조 시각을 붙인다. onLog는 기록 포트 안에서 부른다(같은 동기 구간).
  const stamped: { event: string; fields: LogFields; at: number }[] = [];
  const hooks: { onLog: ((event: string) => void) | null } = { onLog: null };
  const log = w.deps.log;
  w.deps = {
    ...w.deps,
    log: (event, fields = {}) => {
      stamped.push({ event, fields, at: w.time.monoNow() });
      log(event, fields);
      hooks.onLog?.(event);
    },
  };
  // 2단계 호출과 2단계의 장부 쓰기(점유 차단, 양성 관측)를 센다. 기동 뒤에 건다(watch).
  const calls = { step2: 0, holdSlots: 0, recordRunSightings: 0 };
  const watch = () => {
    const restorer = w.captured.restorer!.value as unknown as Record<string, (...args: unknown[]) => unknown>;
    const step2 = restorer.step2!.bind(restorer);
    restorer.step2 = () => {
      calls.step2 += 1;
      return step2();
    };
    const ledger = w.opened as unknown as Record<string, (...args: unknown[]) => unknown>;
    for (const name of ["holdSlots", "recordRunSightings"] as const) {
      const write = ledger[name]!.bind(ledger);
      ledger[name] = (...args: unknown[]) => {
        calls[name] += 1;
        return write(...args);
      };
    }
  };
  const named = (event: string) => stamped.filter((e) => e.event === event);
  return {
    w,
    asked,
    stamped,
    hooks,
    calls,
    watch,
    named,
    // 끝 차례가 장부를 닫은 뒤의 점유 차단. 같은 파일을 다시 열어 읽는다.
    holdsAfterStop: () => {
      const reopened = open(w.ledgerPath);
      try {
        return reopened.slotHolds();
      } finally {
        reopened.close();
      }
    },
    connect: (connection: number, who: string, runs: RunStatus[] = []) => void links.set(connection, { who, runs }),
    // 실제 서버처럼 표를 바꾸고 답 줄에 그 출력을 넘긴다(인사의 full 행, 끊김의 후보 빠짐).
    hello: (connection: number, who: string, runs: RunStatus[]) => {
      links.set(connection, { who, runs });
      w.fake.options!.deliver({ kind: "occupancy", connection, answer: { executorId: who, coverage: "full", runs: runs.map((run) => ({ ...run })) }, issuedAt: WALL });
    },
    drop: (connection: number, who: string) => {
      links.delete(connection);
      w.fake.options!.deliver({ kind: "withdrawn", connection, principal: who });
    },
    steps: () => named("restore_step").map((e) => e.fields.step),
    judged: (step: number) => stamped.find((e) => e.event === "restore_step" && e.fields.step === step),
    fatal: () => stamped.find((e) => e.event === "fatal")?.fields.reason ?? null,
  };
}

async function started(t: ReturnType<typeof arrange>): Promise<RunningSupervisor> {
  const result = await t.w.boot();
  if (!result.ok) throw new Error(`기동하지 못했다: ${result.step} ${result.reason}`);
  t.watch();
  return result.running;
}

// 50ms씩 돌려 조건이 설 때까지. 조건이 서지 않으면 실패한다.
async function until(w: World, done: () => boolean, rounds = 3_000): Promise<void> {
  for (let i = 0; i < rounds && !done(); i += 1) await w.time.advance(50);
  expect(done()).toBe(true);
}


function rows(path: string) {
  const db = new Database(path, { readonly: true });
  try {
    return db.query("SELECT executor_id, run_id, run_generation, holds_slot, why FROM slot_holds ORDER BY observation").all();
  } finally {
    db.close();
  }
}

function watchEnd(running: RunningSupervisor) {
  const end: { code: number | null } = { code: null };
  void running.done.then((code) => {
    end.code = code;
  });
  return end;
}

const REJOINED = "restore_peers_rejoined";
// 끝 차례의 사유와 그 코드. 돌아온 실행기의 끝은 fatal 기록 없이 shutdown_called의 사유로만 남는다.
function ending(t: ReturnType<typeof arrange>) {
  return { reason: t.named("shutdown_called").map((e) => e.fields.reason), stopped: t.named("stopped").map((e) => e.fields.code) };
}

describe("필수 실행기가 돌아오면 감독이 다시 뜬다(D-197)", () => {
  test("R1 필수 실행기 하나가 끝내 오지 않으면 닫힌 채 돈다(되풀이 재시작 없음)", async () => {
    const t = arrange(1);
    const running = await started(t);
    const end = watchEnd(running);
    await until(t.w, () => t.judged(5) !== undefined);
    await t.w.time.advance(30_000);
    expect(t.judged(5)!.fields).toEqual({ step: 5, intakeMayOpen: false, closedBecause: CLOSED_BY_PEER });
    expect(t.named("restore_rejoin_armed").map((e) => e.fields)).toEqual([{ missing: 1 }]);
    expect(t.fatal()).toBeNull();
    expect(end.code).toBeNull();
    expect(await running.stop()).toBe(0);
  });

  test("R2a 기다림이 끝난(lapsed) 뒤 그 실행기가 붙으면 다음 주기에 끝 차례를 밟고 99(치명 기록 없음)", async () => {
    const t = arrange(1);
    const running = await started(t);
    const end = watchEnd(running);
    await until(t.w, () => t.judged(5) !== undefined);
    await t.w.time.advance(5_000);
    expect(end.code).toBeNull();
    t.connect(1, EXECUTOR);
    await t.w.time.advance(2_000);
    expect(t.named("restore_wait_end").map((e) => e.fields.outcome)).toEqual(["lapsed"]);
    expect(t.named("restore_rejoin_armed").map((e) => e.fields)).toEqual([{ missing: 1 }]);
    // 붙은 뒤 다음 주기(100ms 안)에 끝 차례를 시작했다.
    const called = t.named("shutdown_called")[0]!;
    const joinedAt = t.judged(5)!.at + 5_000;
    expect(called.at - joinedAt).toBeLessThanOrEqual(BEAT_EVERY_MS);
    expect(ending(t)).toEqual({ reason: [REJOINED], stopped: [99] });
    expect(t.fatal()).toBeNull();
    expect(end.code).toBe(99);
    // 닫힌 프로세스에서 다시 판정하지 않았다: 2단계는 한 번, 장부 쓰기도 2단계의 것뿐이다.
    expect(t.calls.step2).toBe(1);
    expect(t.steps()).toEqual([1, 2, 3, 4, 5]);
  });

  for (const ghost of [false, true]) {
    test("R2b 같은 장부의 다음 기동은 그 실행기를 세어 연다. 관리자가 같은 시각에 다시 띄운 것과 첫 기동의 행이 같다: 장부 밖 실행 " + ghost, async () => {
      // 관리자 재시작(정지 0)과 스스로 끝냄(99)을 같은 사건 순서로 돌려 첫 기동 뒤의 장부 행과 다음 기동의 결과를 견준다.
      const outcomes = [];
      for (const self of [true, false]) {
        const t = arrange(1);
        const running = await started(t);
        const end = watchEnd(running);
        await until(t.w, () => t.judged(5) !== undefined);
        await t.w.time.advance(5_000);
        // 관리자 재시작 쪽은 실행기가 붙기 전에 멈춘다: 붙은 뒤에는 이 판이 이미 스스로 끝내기 때문이다. 5단계를 마친 뒤의
        // 연결은 이 세계에서 장부에 쓰지 않으므로(연결 표만 바뀜) 멈춤과 붙음의 차례가 장부를 바꾸지 않는다.
        if (!self) {
          expect(await running.stop()).toBe(0);
        }
        t.connect(1, EXECUTOR, ghost ? [GHOST] : []);
        await t.w.time.advance(2_000);
        const first = self ? end.code : await running.done;
        const firstRows = rows(t.w.ledgerPath);
        const t2 = arrange(1, 30_000, t.w.ledgerPath);
        t2.connect(1, EXECUTOR, ghost ? [GHOST] : []);
        const second = await started(t2);
        const end2 = watchEnd(second);
        await until(t2.w, () => t2.judged(5) !== undefined);
        // 실행기가 붙어 있는 동안 다음 기동은 끝내지 않는다(재시작이 되풀이되지 않음).
        await t2.w.time.advance(5_000);
        const out = { first, firstRows, secondStep5: t2.judged(5)!.fields, secondWait: t2.named("restore_wait").length, armed: t2.named("restore_rejoin_armed").length, ended: end2.code, slotFree: t2.w.opened!.slotFree("session") };
        expect(await second.stop()).toBe(0);
        outcomes.push({ ...out, rows: rows(t.w.ledgerPath) });
      }
      const [selfRun, operatorRun] = outcomes;
      expect(selfRun!.first).toBe(99);
      expect(operatorRun!.first).toBe(0);
      for (const out of outcomes) {
        expect(out.firstRows).toEqual([]);
        expect(out.secondStep5).toEqual({ step: 5, intakeMayOpen: true, closedBecause: "" });
        expect([out.secondWait, out.armed, out.ended]).toEqual([0, 0, null]);
        expect(out.slotFree).toEqual({ known: true, value: !ghost });
        expect(out.rows).toEqual(ghost ? [{ executor_id: EXECUTOR, run_id: GHOST.run_id, run_generation: 1, holds_slot: 1, why: "outside_ledger" }] : []);
      }
      const { first: _a, ...selfRest } = selfRun!;
      const { first: _b, ...operatorRest } = operatorRun!;
      expect(selfRest).toEqual(operatorRest);
    });
  }

  test("R3 정지 중(stopped)이면 실행기가 돌아와도 끝내지 않는다(정지가 남으면 재시작해도 닫힘)", async () => {
    const t = arrange(1);
    t.w.front.stop = async () => ({ generation: 1, stopped: true });
    const running = await started(t);
    const end = watchEnd(running);
    await until(t.w, () => t.judged(5) !== undefined);
    t.connect(1, EXECUTOR);
    await t.w.time.advance(5_000);
    expect(String(t.judged(5)!.fields.closedBecause)).toContain("stopped");
    expect(t.named("restore_rejoin_armed")).toEqual([]);
    expect(t.fatal()).toBeNull();
    expect(end.code).toBeNull();
    expect(await running.stop()).toBe(0);
  });

  test("R4 필수 실행기 둘(D-143, 기다리지 않음)에서 빠진 하나가 붙으면 끝 차례를 밟고 99", async () => {
    const t = arrange(2);
    t.connect(1, EXECUTOR);
    const running = await started(t);
    const end = watchEnd(running);
    await until(t.w, () => t.judged(5) !== undefined);
    await t.w.time.advance(3_000);
    expect(end.code).toBeNull();
    t.connect(2, SESSION_B);
    await t.w.time.advance(2_000);
    expect(t.judged(5)!.fields).toEqual({ step: 5, intakeMayOpen: false, closedBecause: CLOSED_BY_PEER });
    expect(ending(t)).toEqual({ reason: [REJOINED], stopped: [99] });
    expect(t.fatal()).toBeNull();
    expect(end.code).toBe(99);
  });

  test("R5 실행기는 모두 있고 관측 중계만 빠지면 끝내지 않는다(연결 표로 돌아옴을 알 수 없음)", async () => {
    const t = arrange(1);
    t.connect(1, EXECUTOR);
    t.w.front.peers = async () => FRONT_ROWS.filter((row) => row.peer !== "observation-relay");
    const running = await started(t);
    const end = watchEnd(running);
    await until(t.w, () => t.judged(5) !== undefined);
    await t.w.time.advance(5_000);
    expect(t.judged(5)!.fields).toEqual({ step: 5, intakeMayOpen: false, closedBecause: "peer_unconfirmed" });
    expect(t.named("restore_rejoin_armed")).toEqual([]);
    expect(t.fatal()).toBeNull();
    expect(end.code).toBeNull();
    expect(await running.stop()).toBe(0);
  });

  test("R5b 관측 중계와 필수 실행기가 함께 빠졌으면 실행기가 돌아와도 끝내지 않는다(재시작해도 중계 빠짐으로 닫힘)", async () => {
    const t = arrange(1);
    t.w.front.peers = async () => FRONT_ROWS.filter((row) => row.peer !== "observation-relay");
    const running = await started(t);
    const end = watchEnd(running);
    await until(t.w, () => t.judged(5) !== undefined);
    // 5단계의 사유만으로는 실행기 빠짐과 같은 꼴이다. 2단계 결과의 빠진 이웃에 중계가 있어 세우지 않는다.
    expect(t.judged(5)!.fields).toEqual({ step: 5, intakeMayOpen: false, closedBecause: CLOSED_BY_PEER });
    t.connect(1, EXECUTOR);
    await t.w.time.advance(5_000);
    expect(t.named("restore_rejoin_armed")).toEqual([]);
    expect(t.fatal()).toBeNull();
    expect(end.code).toBeNull();
    expect(await running.stop()).toBe(0);
  });

  test("R6 2단계 읽기 뒤 5단계 수락 전에 붙은 실행기도 센다: 선 다음 주기에 끝 차례를 밟고 99", async () => {
    const t = arrange(1);
    const running = await started(t);
    const end = watchEnd(running);
    // 2단계가 현관 이웃 행과 연결 표를 읽은 뒤(2단계 수락 기록), 3단계를 부르기 전에 실행기가 붙는다.
    t.hooks.onLog = (event) => {
      if (event === "restore_step" && t.judged(2) !== undefined && t.judged(3) === undefined) t.connect(1, EXECUTOR);
    };
    await until(t.w, () => t.judged(5) !== undefined);
    t.hooks.onLog = null;
    expect(t.named("restore_wait_end").map((e) => e.fields.outcome)).toEqual(["lapsed"]);
    expect(t.judged(5)!.fields).toEqual({ step: 5, intakeMayOpen: false, closedBecause: CLOSED_BY_PEER });
    // 세울 때 이미 붙어 있었다.
    expect(t.named("restore_rejoin_armed").map((e) => e.fields)).toEqual([{ missing: 0 }]);
    await t.w.time.advance(2_000);
    const called = t.named("shutdown_called")[0]!;
    expect(called.at - t.named("restore_rejoin_armed")[0]!.at).toBeLessThanOrEqual(BEAT_EVERY_MS);
    expect(ending(t)).toEqual({ reason: [REJOINED], stopped: [99] });
    expect(end.code).toBe(99);
    expect(t.calls.step2).toBe(1);
  });

  test("R7 선 뒤 붙었다가 다음 주기 전에 다시 끊기면 끝내지 않고, 다시 붙으면 끝낸다", async () => {
    const t = arrange(1);
    const running = await started(t);
    const end = watchEnd(running);
    await until(t.w, () => t.judged(5) !== undefined);
    // 주기 사이(100ms)에 붙었다 끊긴 연결은 주기의 확인이 보지 못한다.
    t.connect(1, EXECUTOR);
    t.drop(1, EXECUTOR);
    await t.w.time.advance(2_000);
    expect(end.code).toBeNull();
    t.connect(2, EXECUTOR);
    await t.w.time.advance(2_000);
    expect(ending(t)).toEqual({ reason: [REJOINED], stopped: [99] });
    expect(end.code).toBe(99);
  });

  test("R8 선 뒤 정지 요청이 먼저 오면 0으로 끝나고 돌아온 실행기는 코드를 바꾸지 않는다", async () => {
    const t = arrange(1);
    const running = await started(t);
    await until(t.w, () => t.judged(5) !== undefined);
    const stopping = running.stop();
    t.connect(1, EXECUTOR);
    await t.w.time.advance(2_000);
    expect(await stopping).toBe(0);
    expect(ending(t)).toEqual({ reason: ["stop"], stopped: [0] });
  });

  test("R9 사본 보류(snapshot_hold)가 실행기 빠짐과 섞여 닫혔으면 실행기가 돌아와도 끝내지 않는다(재시작해도 보류로 닫힘)", async () => {
    const t = arrange(1);
    const running = await started(t);
    const end = watchEnd(running);
    // 복원기가 5단계에서 읽는 장부의 사본 출처만 바꾼다. 대조 전 사본이면 5단계가 snapshot_hold를 더한다.
    const ledger = t.w.captured.restorer!.ledger as unknown as Record<string, unknown>;
    ledger.snapshotOrigin = () => ({ known: true, value: { snapshotId: "snapshot-1", ledgerId: "ledger-1", takenAt: WALL, reconciledAt: null, held: true, mayBeStale: ["account_locks", "receipts"] } });
    await until(t.w, () => t.judged(5) !== undefined);
    expect(t.judged(5)!.fields).toEqual({ step: 5, intakeMayOpen: false, closedBecause: "snapshot_hold," + CLOSED_BY_PEER });
    t.connect(1, EXECUTOR);
    await t.w.time.advance(5_000);
    expect(t.named("restore_rejoin_armed")).toEqual([]);
    expect(t.fatal()).toBeNull();
    expect(end.code).toBeNull();
    expect(await running.stop()).toBe(0);
  });

  for (const kind of ["failed", "lapsed"] as const) {
    test("R10 99로 끝내는 끝 차례 안에서 서버 닫기가 실패하면 96으로 덮는다(shutdown_incomplete 한 줄, fatal 없음): " + kind, async () => {
      const t = arrange(1);
      // failed는 곧바로 거절, lapsed는 끝 차례의 상한(stopWaitMs 10초)까지 돌아오지 않는 닫기다.
      t.w.fake.closeWith = kind === "failed" ? () => Promise.reject(new Error("close")) : () => new Promise<void>(() => {});
      const running = await started(t);
      const end = watchEnd(running);
      await until(t.w, () => t.judged(5) !== undefined);
      expect(t.named("restore_rejoin_armed").map((e) => e.fields)).toEqual([{ missing: 1 }]);
      t.connect(1, EXECUTOR);
      await t.w.time.advance(12_000);
      expect(ending(t)).toEqual({ reason: [REJOINED], stopped: [96] });
      expect(t.named("shutdown_incomplete").map((e) => e.fields)).toEqual([{ kind }]);
      expect(t.fatal()).toBeNull();
      expect(end.code).toBe(96);
    });
  }
});

// O10이 세션 실행기를 등록할 때 D-197이 세션 실행기에도 걸리는가. 2단계의 이웃 행(peers.ts)이 세션 실행기를 내지 않으면
// 첫 기동의 99까지는 같지만, 다음 기동이 붙어 있는 세션 실행기를 빠진 이웃(peer_unconfirmed)으로 닫고 끝내지도 않는다.
describe("세션 실행기가 빠졌다 다시 붙으면 감독이 다시 뜨고, 다음 기동은 그 실행기를 세어 연다(D-197, O10)", () => {
  for (const executors of [1, 2]) {
    test(`S1 등록한 실행기 ${executors}개(첫 줄이 세션 실행기, 나머지는 작업자)`, async () => {
      const t = arrange(executors, 30_000, null, "diagnosis");
      if (executors === 2) t.connect(2, WORKER_B);
      const running = await started(t);
      const end = watchEnd(running);
      await until(t.w, () => t.judged(5) !== undefined);
      expect(t.judged(5)!.fields).toEqual({ step: 5, intakeMayOpen: false, closedBecause: CLOSED_BY_PEER });
      await t.w.time.advance(5_000);
      expect(end.code).toBeNull();
      t.connect(1, EXECUTOR);
      await t.w.time.advance(2_000);
      expect(ending(t)).toEqual({ reason: [REJOINED], stopped: [99] });
      expect(t.fatal()).toBeNull();
      expect(end.code).toBe(99);

      // 쿠버네티스가 다시 띄운 다음 기동: 같은 장부, 세션 실행기(와 작업자)가 붙어 있다.
      const t2 = arrange(executors, 30_000, t.w.ledgerPath, "diagnosis");
      t2.connect(1, EXECUTOR);
      if (executors === 2) t2.connect(2, WORKER_B);
      const second = await started(t2);
      const end2 = watchEnd(second);
      await until(t2.w, () => t2.judged(5) !== undefined);
      await t2.w.time.advance(5_000);
      expect(t2.judged(5)!.fields).toEqual({ step: 5, intakeMayOpen: true, closedBecause: "" });
      expect(t2.named("restore_rejoin_armed")).toEqual([]);
      expect(end2.code).toBeNull();
      expect(await second.stop()).toBe(0);
    });
  }
});
