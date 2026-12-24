// 감독이 1분마다 남기는 작업자 상태 한 줄(worker_watch). 바깥의 경보가 이 줄을 글자로 읽으므로 줄 전체를 고정한다. 세계는 boot-world.ts(실제
// 임시 장부·실제 조립, 손으로 돌리는 시계)이고 연결 표만 시험이 바꾼다.
import { describe, expect, test } from "bun:test";
import { parsePrincipal, type RunStatus } from "../../../src/contract/v1/index.ts";
import { type OccupancyAnswer, openLedger } from "../../../src/ledger/index.ts";
import { logLine } from "../../../src/main/supervisor.ts";
import { scanText } from "../../../src/secret-scan/scan.ts";
import { assignmentFrom } from "../../../src/supervisor/runtime/assign-policy.ts";
import { createWorkerWatch, WORKER_WATCH_EVERY_MS, type WorkerWatchPorts } from "../../../src/supervisor/runtime/worker-watch.ts";
import { id, must, open, ready, worker } from "../../ledger/helpers.ts";
import { executorKey, FILES, installedLedger, SESSION_TARGET, WALL, world } from "./boot-world.ts";

const NORMAL = "olive supervisor: worker_watch target=diagnosis linked=1 held_s=0";
const STUCK = "olive supervisor: worker_watch target=diagnosis linked=1 held_s=1860";
const DETACHED = "olive supervisor: worker_watch target=diagnosis linked=0 held_s=0";

const TARGETS = [{ target: "diagnosis", namespace: "olive-diagnosis", roles: ["diagnosis"] }, { target: "reader", namespace: "olive-reader", roles: ["isolated_reader"] }, SESSION_TARGET] as const;
const DIAGNOSIS = "executor/diagnosis/0/store-a";
// 시험 등록표는 줄 차례를 인스턴스로 쓴다. 한 명단에서 활성 줄의 인스턴스는 겹칠 수 없다.
const READER = "executor/isolated_reader/1/store-a";
const SESSION = "executor/session/1/store-a";
const BEAT_MS = 1_000;
const MINUTE = 60_000;
type Row = { role: "diagnosis" | "isolated_reader" | "session"; active?: boolean };

interface Options {
  readonly rows?: readonly Row[];
  readonly path?: string;
  readonly wall?: number;
  readonly stopped?: boolean;
}

async function boot({ rows = [{ role: "diagnosis" }], path = installedLedger().path, wall = WALL, stopped = false }: Options = {}) {
  // skewNextMs: 자리의 시작 시각을 읽은 바로 다음 벽시계 읽기 한 번만 이만큼 앞선다.
  const faults = { armed: false, skewNextMs: 0 };
  let skew = 0;
  const w = world({
    settings: {
      registry: { environment: "home", targets: [...TARGETS] },
      timing: { beatEveryMs: BEAT_MS, beatWaitMs: 5_000, restoreStepWaitMs: 30_000, startupWaitMs: 500, stopWaitMs: 10_000 },
      assign: {
        assignment: assignmentFrom([...TARGETS], { diagnosis: "profile-1" }, "policy-1").context,
        accounts: [],
        plans: [],
        queue: { alertMaxWaitMs: 60_000, requestBudget: { admin: 0, alert: 0 } },
        originOf: () => undefined,
      },
    },
  });
  w.settings = { ...w.settings, ledgerPath: path };
  w.wall = wall;
  if (stopped) w.front.stop = async () => ({ generation: 1, stopped: true });
  const plain = w.deps.openLedger;
  w.deps = {
    ...w.deps,
    wallNow: () => {
      const at = w.wall + skew;
      skew = 0;
      return at;
    },
    openLedger: (file, options) => {
      const result = plain(file, options);
      if (!result.ok) return result;
      const read = result.ledger.peekWorkerSlotSince.bind(result.ledger);
      result.ledger.peekWorkerSlotSince = () => {
        skew = faults.skewNextMs;
        faults.skewNextMs = 0;
        return faults.armed ? { known: false, reason: "io" } : read();
      };
      return result;
    },
  };
  const targetOf = (role: Row["role"]) => TARGETS.find((entry) => (entry.roles as readonly string[]).includes(role))!;
  w.files.set(FILES.registry, async () =>
    new TextEncoder().encode(
      JSON.stringify({
        environment: "home",
        revision: 1,
        executors: rows.map(({ role, active = true }, i) => ({ target: targetOf(role).target, role, instance: `${i}`, storage: "store-a", public_key: executorKey().raw, active })),
      }),
    ),
  );
  const links = new Map<number, { who: string; policy: string; profile: string; runs: RunStatus[] }>();
  let connections = 0;
  const keyId = (who: string) => {
    const { target, namespace } = targetOf(who.split("/")[1] as Row["role"]);
    return w.fake.options!.registry.keyFor({ kind: "executor", target, namespace, uri: "" }, who)?.keyId ?? "unregistered";
  };
  const server = w.fake.server as unknown as Record<string, unknown>;
  server.recognized = (who: string) => [...links].find(([, link]) => link.who === who)?.[0] ?? null;
  server.table = () => {
    const snap = [...links];
    return {
      candidates: () =>
        snap.map(([connection, link]) => ({
          connection,
          target: targetOf(link.who.split("/")[1] as Row["role"]).target,
          keyId: keyId(link.who),
          principal: parsePrincipal(link.who),
          hello: { profile_revision: link.profile, policy_revision: link.policy },
        })),
      occupancy: (): OccupancyAnswer[] => snap.map(([, link]) => ({ executorId: link.who, coverage: "full", runs: link.runs })),
      greetedCounts: () => new Map(snap.map(([, link]) => [link.who, 1])),
      get: (key: number) => {
        const link = links.get(key);
        return link && { id: key, phase: "greeted", sync: { principal: link.who, generation: 0 }, greeting: { issued_at: w.wall, runs: link.runs } };
      },
    };
  };
  const result = await w.boot();
  if (!result.ok) throw new Error(`기동하지 못했다: ${result.step} ${result.reason}`);
  const { running } = result;
  const end: { code: number | null } = { code: null };
  void running.done.then((code) => (end.code = code));
  await w.time.flush();
  const t = {
    w,
    end,
    faults,
    running,
    step5: () => w.events.find((e) => e.event === "restore_step" && e.fields.step === 5)?.fields,
    lines: () => w.events.filter((e) => e.event === "worker_watch").map((e) => logLine(e.event, e.fields)),
    hello(who = DIAGNOSIS, over: { policy?: string; profile?: string; runs?: RunStatus[] } = {}) {
      const { policy = "policy-1", profile = "profile-1", runs = [] } = over;
      connections += 1;
      links.set(connections, { who, policy, profile, runs });
      w.fake.options!.deliver({ kind: "occupancy", connection: connections, answer: { executorId: who, coverage: "full", runs }, issuedAt: w.wall });
    },
    drop(who = DIAGNOSIS) {
      for (const [connection, link] of links) {
        if (link.who !== who) continue;
        links.delete(connection);
        w.fake.options!.deliver({ kind: "withdrawn", connection, principal: who });
      }
    },
    // 장부 시계와 단조 시계를 함께 옮긴다.
    async pass(ms: number) {
      for (let left = ms; left > 0; left -= BEAT_MS) {
        w.wall += BEAT_MS;
        await w.time.advance(BEAT_MS);
      }
    },
    // 벽시계는 그대로 두고 복원 5단계와 그 박자까지 간다.
    async restored() {
      for (let i = 0; i < 60 && t.step5() === undefined; i += 1) await w.time.advance(BEAT_MS);
      await w.time.advance(BEAT_MS);
      return t.step5();
    },
  };
  return t;
}
const OPEN = { step: 5, intakeMayOpen: true, closedBecause: "" };

// 앞 감독이 WALL에 시작한 진단 실행 하나가 자리를 쥔 장부.
function ledgerWithRun(role: "diagnosis" | "isolated_reader" = "diagnosis") {
  const { path } = installedLedger();
  const opened = openLedger(path, { clock: () => WALL, mode: "reopen" });
  if (!opened.ok) throw new Error(opened.reason);
  const ledger = ready(opened.ledger);
  const { run } = must(ledger.admitRun(worker({ role, executorId: role === "diagnosis" ? DIAGNOSIS : READER, now: WALL, deadlineAt: WALL + 600_000 })));
  must(ledger.startRun({ runId: run.runId, requestId: id(), stopGeneration: 0, now: WALL }));
  ledger.close();
  return { path, runId: run.runId };
}

describe("줄의 꼴", () => {
  test("정상: 붙어 있고 자리가 비었다", async () => {
    const t = await boot();
    t.hello();
    expect(await t.restored()).toEqual(OPEN);
    expect(t.lines()).toEqual([NORMAL]);
    expect(await t.running.stop()).toBe(0);
  });

  test("묶임: 앞 감독이 시작한 실행이 31분째 자리를 쥐고 있다. 실행 ID는 싣지 않는다", async () => {
    const prior = ledgerWithRun();
    const t = await boot({ path: prior.path, wall: WALL + 1_860_000 });
    t.hello();
    await t.restored();
    expect(t.lines()).toEqual([STUCK]);
    expect(t.lines().join()).not.toContain(prior.runId);
    expect(await t.running.stop()).toBe(0);
  });

  test("끊김: 붙은 진단 실행기가 없다", async () => {
    const t = await boot();
    expect(await t.restored()).toEqual(OPEN);
    expect(t.lines()).toEqual([DETACHED]);
    expect(await t.running.stop()).toBe(0);
  });

  test("비밀 검사가 세 줄을 글자 그대로 둔다", () => {
    for (const line of [NORMAL, STUCK, DETACHED]) expect(scanText(line)).toEqual({ verdict: "clean", text: line });
  });
});

test("복원 직후 한 줄, 그 뒤 1분에 한 줄이다. 박자가 1초마다 돌아도 같고, 붙었다 끊긴 것은 다음 줄에 나온다", async () => {
  const t = await boot();
  t.hello();
  await t.restored();
  await t.pass(5 * MINUTE);
  // 복원 직후의 한 줄과 그 뒤 1분마다 한 줄.
  expect(t.lines()).toEqual(Array(6).fill(NORMAL));
  const before = t.lines().length;
  t.drop();
  await t.pass(MINUTE + BEAT_MS);
  t.hello();
  await t.pass(MINUTE + BEAT_MS);
  expect(t.lines().slice(before)).toEqual([DETACHED, NORMAL]);
  expect(await t.running.stop()).toBe(0);
});

test("linked는 새 부탁을 배정받을 수 있을 때만 1이다: 정책이나 프로필이 다른 진단 실행기, 다른 역할의 작업자는 0이다", async () => {
  const cases: [string, Parameters<Awaited<ReturnType<typeof boot>>["hello"]>][] = [
    ["프로필", [DIAGNOSIS, { profile: "profile-0" }]],
    ["정책", [DIAGNOSIS, { policy: "policy-0" }]],
    ["다른 역할", [READER]],
  ];
  for (const [name, hello] of cases) {
    const t = await boot({ rows: [{ role: "diagnosis" }, { role: "isolated_reader" }] });
    t.hello(...hello);
    await t.restored();
    expect(t.lines(), name).toEqual([DETACHED]);
    expect(await t.running.stop()).toBe(0);
  }
});

test("작업자 자리는 하나라 다른 역할의 실행이 쥔 시간도 센다", async () => {
  const t = await boot({ rows: [{ role: "diagnosis" }, { role: "isolated_reader" }], path: ledgerWithRun("isolated_reader").path, wall: WALL + 1_860_000 });
  t.hello();
  await t.restored();
  expect(t.lines()).toEqual([STUCK]);
  expect(await t.running.stop()).toBe(0);
});

test("재시작: 새 감독은 복원이 끝날 때까지 줄을 내지 않고, 첫 줄의 나이는 앞 감독의 줄에서 이어진다", async () => {
  const { path } = ledgerWithRun();
  const first = await boot({ path, wall: WALL + 600_000 });
  first.hello();
  await first.restored();
  expect(first.lines()).toEqual(["olive supervisor: worker_watch target=diagnosis linked=1 held_s=600"]);
  expect(await first.running.stop()).toBe(0);
  const second = await boot({ path, wall: WALL + 1_860_000 });
  expect(second.step5()).toBeUndefined();
  expect(second.lines()).toEqual([]);
  second.hello();
  await second.restored();
  expect(second.lines()).toEqual([STUCK]);
  expect(await second.running.stop()).toBe(0);
});

test("계획된 재시작(99): 세션 실행기를 기다리는 동안은 줄이 없고, 닫힌 채 도는 동안은 내며, 끝난 뒤에는 없다", async () => {
  const t = await boot({ rows: [{ role: "diagnosis" }, { role: "session" }] });
  t.hello();
  await t.w.time.advance(5_000);
  expect([t.step5(), t.lines()]).toEqual([undefined, []]);
  expect(await t.restored()).toMatchObject({ intakeMayOpen: false });
  expect(t.lines()).toEqual([NORMAL]);
  t.hello(SESSION);
  await t.pass(2 * MINUTE);
  expect(t.end.code).toBe(99);
  expect(t.lines()).toEqual([NORMAL]);
});

test("정지 중에도 아는 값은 낸다: 정지로 닫힌 채 뜬 감독이 붙은 실행기와 쥔 자리를 적는다", async () => {
  const t = await boot({ stopped: true, path: ledgerWithRun().path, wall: WALL + 1_860_000 });
  t.hello();
  expect(await t.restored()).toMatchObject({ intakeMayOpen: false, closedBecause: expect.stringContaining("stop") });
  await t.pass(MINUTE + BEAT_MS);
  expect(t.lines()).toEqual([STUCK, expect.stringMatching(/^olive supervisor: worker_watch target=diagnosis linked=1 held_s=19[12]\d$/)]);
  expect(await t.running.stop()).toBe(0);
});

test("등록표에 활성 진단 실행기가 없으면 한 줄도 내지 않는다", async () => {
  for (const rows of [[], [{ role: "diagnosis", active: false }], [{ role: "isolated_reader" }]] satisfies Row[][]) {
    const t = await boot({ rows });
    expect(await t.restored()).toEqual(OPEN);
    await t.pass(2 * MINUTE);
    expect(t.lines()).toEqual([]);
    expect(await t.running.stop()).toBe(0);
  }
});

test("장부를 읽지 못한 1분은 줄이 없고 감독은 계속 돈다. 읽히면 다음 줄부터 다시 낸다", async () => {
  const t = await boot();
  t.hello();
  t.faults.armed = true;
  await t.restored();
  await t.pass(2 * MINUTE);
  expect([t.lines(), t.end.code]).toEqual([[], null]);
  t.faults.armed = false;
  await t.pass(MINUTE + BEAT_MS);
  expect(t.lines()).toEqual([NORMAL]);
  expect(await t.running.stop()).toBe(0);
});

test("상태 줄이 읽은 시각은 공유 시계의 하한을 올리지 않는다: 그 읽기만 한 시간 앞서도 다음 줄은 제 나이다", async () => {
  const t = await boot({ path: ledgerWithRun().path, wall: WALL + 1_860_000 });
  t.hello();
  t.faults.skewNextMs = 3_600_000;
  await t.restored();
  expect(t.lines()).toEqual(["olive supervisor: worker_watch target=diagnosis linked=1 held_s=5460"]);
  await t.pass(MINUTE + BEAT_MS);
  expect(t.lines().slice(1)).toEqual([expect.stringMatching(/^olive supervisor: worker_watch target=diagnosis linked=1 held_s=19[12]\d$/)]);
  expect(await t.running.stop()).toBe(0);
});

describe("모름과 시각", () => {
  // 하나씩 바꿔 볼 포트. 그대로 두면 붙어 있고 60초째 쥔 줄이다.
  function watch(over: Partial<WorkerWatchPorts> = {}) {
    const state = { mono: 0, reads: 0, lines: [] as string[] };
    const { tick } = createWorkerWatch({
      role: "diagnosis",
      attached: () => ({ known: true, value: "matched" }),
      heldSince: () => {
        state.reads += 1;
        return { known: true, value: WALL };
      },
      now: () => ({ state: "ok", at: WALL + 60_999 }),
      monoNow: () => state.mono,
      log: (event, fields) => state.lines.push(logLine(event, { ...fields })),
      ...over,
    });
    return { state, tick };
  }
  const held = (seconds: number) => [`olive supervisor: worker_watch target=diagnosis linked=1 held_s=${seconds}`];

  test("정지 세대, 장부, 시계 가운데 하나라도 모르거나 던지면 줄을 내지 않는다", () => {
    const control = watch();
    control.tick();
    expect(control.state.lines).toEqual(held(60));
    const boom = () => {
      throw new Error("fixture");
    };
    const unknown: [string, Partial<WorkerWatchPorts>][] = [
      ["정지 세대를 모름", { attached: () => ({ known: false }) }],
      ["연결 표가 던짐", { attached: boom }],
      ["장부를 모름", { heldSince: () => ({ known: false, reason: "io" }) }],
      ["시계를 읽지 못함", { now: () => ({ state: "unavailable" }) }],
      ["단조 시계가 던짐", { monoNow: boom }],
      ["단조 시계가 수가 아님", { monoNow: () => Number.NaN }],
    ];
    for (const [name, over] of unknown) {
      const w = watch(over);
      expect(() => w.tick(), name).not.toThrow();
      expect(w.state.lines, name).toEqual([]);
    }
  });

  test("벽시계가 시작 시각보다 뒤로 가 있으면 줄을 내지 않는다: 0은 빈 자리로 읽힌다", () => {
    const clock = { at: WALL - 1 };
    const w = watch({ now: () => ({ state: "ok", at: clock.at }) });
    w.tick();
    expect(w.state.lines).toEqual([]);
    clock.at = WALL;
    w.state.mono += WORKER_WATCH_EVERY_MS;
    w.tick();
    expect(w.state.lines).toEqual(held(0));
  });

  test("장부는 줄을 낼 때만 읽는다. 1분 안의 부름은 읽지 않는다", () => {
    const w = watch();
    for (w.state.mono = 0; w.state.mono < 3 * WORKER_WATCH_EVERY_MS; w.state.mono += 1_000) w.tick();
    expect([w.state.reads, w.state.lines.length]).toEqual([3, 3]);
  });
});
