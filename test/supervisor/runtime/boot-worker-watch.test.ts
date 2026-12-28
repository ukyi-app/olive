// 감독이 1분마다 남기는 작업자 상태 한 줄(worker_watch). 바깥의 경보가 이 줄을 글자로 읽으므로 줄 전체를 고정한다. 세계는 boot-world.ts(실제
// 임시 장부·실제 조립, 손으로 돌리는 시계)이고 연결 표만 시험이 바꾼다.
import { describe, expect, test } from "bun:test";
import { parsePrincipal, type RunStatus, sealEnvelope } from "../../../src/contract/v1/index.ts";
import { type OccupancyAnswer, openLedger, type Read } from "../../../src/ledger/index.ts";
import { logLine } from "../../../src/main/supervisor.ts";
import { scanText } from "../../../src/secret-scan/scan.ts";
import { assignmentFrom } from "../../../src/supervisor/runtime/assign-policy.ts";
import { createFileResultBackend } from "../../../src/supervisor/scheduler/result-store-file.ts";
import { createWorkerWatch, WORKER_WATCH_EVERY_MS, type WorkerWatchPorts } from "../../../src/supervisor/runtime/worker-watch.ts";
import { type Checked, Connections, type Event } from "../../../src/supervisor/transport/connections.ts";
import { id, must, open, ready, worker } from "../../ledger/helpers.ts";
import { executorKey, FILES, installedLedger, SESSION_TARGET, WALL, world } from "./boot-world.ts";

const NORMAL = "olive supervisor: worker_watch target=diagnosis linked=1 held_s=0";
const STUCK = "olive supervisor: worker_watch target=diagnosis linked=1 held_s=1860";
const DETACHED = "olive supervisor: worker_watch target=diagnosis linked=0 held_s=0";

const TARGETS = [
  { target: "diagnosis", namespace: "olive-diagnosis", roles: ["diagnosis"] },
  { target: "reader", namespace: "olive-reader", roles: ["isolated_reader"] },
  { target: "author", namespace: "olive-author", roles: ["code_author"] },
  { target: "reviewer", namespace: "olive-reviewer", roles: ["pr_review"] },
  SESSION_TARGET,
] as const;
const DIAGNOSIS = "executor/diagnosis/0/store-a";
// 시험 등록표는 줄 차례를 인스턴스로 쓴다. 한 명단에서 활성 줄의 인스턴스는 겹칠 수 없다.
const READER = "executor/isolated_reader/1/store-a";
const SESSION = "executor/session/1/store-a";
const BEAT_MS = 1_000;
const MINUTE = 60_000;
type WorkerRole = "diagnosis" | "isolated_reader" | "code_author" | "pr_review";
type Row = { role: WorkerRole | "session"; active?: boolean };

interface Options {
  readonly rows?: readonly Row[];
  readonly path?: string;
  readonly wall?: number;
  readonly stopped?: boolean;
  // 기대 프로필의 칸이 있는 역할. 칸이 없는 역할의 실행기는 붙어 있어도 배정받지 못한다.
  readonly mapped?: readonly WorkerRole[];
}

async function boot({ rows = [{ role: "diagnosis" }], path = installedLedger().path, wall = WALL, stopped = false, mapped = ["diagnosis"] }: Options = {}) {
  // skewNextMs: 자리의 시작 시각을 읽은 바로 다음 벽시계 읽기 한 번만 이만큼 앞선다.
  // reads: 두 자리 읽기를 합쳐 부른 횟수.
  const faults = { armed: false, skewNextMs: 0, reads: 0 };
  // 한 주기에서 박자가 끝난 뒤(beat_time)부터 다음 건강 확인까지를 둘로 나눈다. workers는 실행기를 살피는 구간이고 line은 상태 줄이 단조 시계를 읽은
  // 뒤다. failIn은 던질 구간과 그 안에서 몇 번째 장부 읽기인가, tableDown은 그 구간에서 연결 표가 던지는가, beats는 주기마다 센 것이다.
  const probe = {
    at: null as "workers" | "line" | null,
    failIn: null as { readonly at: "workers" | "line"; readonly nth: number } | null,
    failed: 0,
    tableDown: false,
    beats: [] as { workers: number; line: number; generations: number }[],
  };
  let skew = 0;
  // 작성 대상이 있는 감독은 묶음 보관소를 열어 진짜 폴더 저장소가 든다. 작성 줄이 없는 시험은 작성 대상 없이 뜬다.
  const author = rows.some((row) => row.role === "code_author");
  const targets = TARGETS.filter((entry) => author || entry.target !== "author");
  const w = world({
    settings: {
      registry: { environment: "home", targets },
      timing: { beatEveryMs: BEAT_MS, beatWaitMs: 5_000, restoreStepWaitMs: 30_000, startupWaitMs: 500, stopWaitMs: 10_000 },
      assign: {
        assignment: assignmentFrom(targets, Object.fromEntries(mapped.map((role) => [role, "profile-1"])), "policy-1").context,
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
    ...(author ? { createResultBackend: createFileResultBackend } : {}),
    wallNow: () => {
      const at = w.wall + skew;
      skew = 0;
      return at;
    },
    log: (event, fields) => {
      w.events.push({ event, fields: fields ?? {} });
      if (event !== "beat_time") return;
      probe.at = "workers";
      probe.beats.push({ workers: 0, line: 0, generations: 0 });
    },
    monoNow: () => {
      if (probe.at === "workers") probe.at = "line";
      return w.time.monoNow();
    },
    openLedger: (file, options) => {
      const at = (point: string) => {
        if (point !== "read" || probe.at === null) return;
        const beat = probe.beats.at(-1)!;
        beat[probe.at] += 1;
        if (probe.failIn?.at !== probe.at || probe.failIn.nth !== beat[probe.at]) return;
        probe.failIn = null;
        probe.failed += 1;
        throw Object.assign(new Error("시험: 장부 읽기 한 번의 실패"), { code: "SQLITE_IOERR" });
      };
      const result = plain(file, { ...options, faults: { at } });
      if (!result.ok) return result;
      const { ledger } = result;
      const health = ledger.health.bind(ledger);
      ledger.health = () => {
        probe.at = null;
        return health();
      };
      const readStop = ledger.readStop.bind(ledger);
      ledger.readStop = () => {
        if (probe.at === "line") probe.beats.at(-1)!.generations += 1;
        return readStop();
      };
      const faulty = <T>(read: () => Read<T>) => (): Read<T> => {
        faults.reads += 1;
        skew = faults.skewNextMs;
        faults.skewNextMs = 0;
        return faults.armed ? { known: false, reason: "io" } : read();
      };
      result.ledger.peekWorkerSlotSince = faulty(result.ledger.peekWorkerSlotSince.bind(result.ledger));
      result.ledger.peekWorkerSlots = faulty(result.ledger.peekWorkerSlots.bind(result.ledger));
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
      candidates: () => {
        if (probe.tableDown && probe.at !== null) throw new Error("시험: 연결 표를 읽지 못함");
        return snap.map(([connection, link]) => ({
          connection,
          target: targetOf(link.who.split("/")[1] as Row["role"]).target,
          keyId: keyId(link.who),
          principal: parsePrincipal(link.who),
          hello: { profile_revision: link.profile, policy_revision: link.policy },
        }));
      },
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
    probe,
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
    // 가짜 연결 표를 실제 Connections로 바꾸고, 준 실행기를 맞춤과 인사까지 지나게 한다. 복원 5단계 뒤에 부른다.
    realTable(...names: string[]) {
      let table = Connections.start();
      const { privateKey } = executorKey();
      const nonce = () => id().replaceAll("-", "");
      const step = (event: Event) => {
        table = table.step(event, { now: w.wall, registry: w.fake.options!.registry, stop: w.captured.restorer!.value }, { seal: (input) => sealEnvelope(input, privateKey), requestId: id, nonce }).table;
      };
      for (const who of names) {
        const { target, namespace } = targetOf(who.split("/")[1] as Row["role"]);
        const opened = table.open({ kind: "executor", target, namespace, uri: "" }, w.wall);
        table = opened.table;
        const verified = (action: "stop_sync_request" | "hello", body: object) =>
          step({
            kind: "envelope",
            checked: { kind: "verified", connection: opened.id, seq: table.get(opened.id)!.seq, at: w.wall, keyId: keyId(who), result: { ok: true, action, header: { sender: who, request_id: id(), stop_generation: 0, issued_at: w.wall }, body } } as unknown as Checked,
          });
        verified("stop_sync_request", { challenge: nonce() });
        step({ kind: "reply_sent", connection: opened.id, at: w.wall });
        verified("hello", { profile_revision: "profile-1", policy_revision: "policy-1", runs: [], unacked_ids: [] });
        expect(table.get(opened.id)?.phase).toBe("greeted");
      }
      server.table = () => table;
      server.recognized = () => null;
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

// 앞 감독이 WALL에 시작한 실행 하나가 자리를 쥔 장부. 진단 밖의 역할은 등록표의 둘째 줄(인스턴스 1)에 둔다.
function ledgerWithRun(role: WorkerRole = "diagnosis", executorId = role === "diagnosis" ? DIAGNOSIS : `executor/${role}/1/store-a`) {
  const { path } = installedLedger();
  const opened = openLedger(path, { clock: () => WALL, mode: "reopen" });
  if (!opened.ok) throw new Error(opened.reason);
  const ledger = ready(opened.ledger);
  const { run } = must(ledger.admitRun(worker({ role, executorId, now: WALL, deadlineAt: WALL + 600_000 })));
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
    expect(t.lines(), name).toEqual([DETACHED, "olive supervisor: worker_watch target=isolated_reader linked=0 held_s=0"]);
    expect(await t.running.stop()).toBe(0);
  }
});

test("진단만 활성이면 다른 역할의 남은 실행이 쥔 시간도 진단의 줄에 센다: 제 줄이 없는 자리를 버리지 않는다", async () => {
  for (const rows of [[{ role: "diagnosis" }], [{ role: "diagnosis" }, { role: "isolated_reader", active: false }]] satisfies Row[][]) {
    const t = await boot({ rows, path: ledgerWithRun("isolated_reader").path, wall: WALL + 1_860_000 });
    t.hello();
    await t.restored();
    expect(t.lines()).toEqual([STUCK]);
    expect(await t.running.stop()).toBe(0);
  }
});

// 진단 밖의 역할. 줄의 이름과 등록표의 이름은 장부의 역할 이름 그대로다.
const OTHERS = ["code_author", "pr_review", "isolated_reader"] as const;
const line = (target: WorkerRole, linked: 0 | 1, held: number) => `olive supervisor: worker_watch target=${target} linked=${linked} held_s=${held}`;

describe("활성 역할마다의 줄", () => {
  for (const role of OTHERS) {
    const who = `executor/${role}/1/store-a`;
    const both = { rows: [{ role: "diagnosis" }, { role }], mapped: ["diagnosis", role] } satisfies Options;

    test(`${role}: 진단이 먼저인 두 줄이고 linked가 따로 움직인다`, async () => {
      // 등록표의 줄 차례가 거꾸로여도 진단이 먼저다. 진단의 인스턴스는 1이 된다.
      const reversed = await boot({ ...both, rows: [{ role }, { role: "diagnosis" }] });
      await reversed.restored();
      expect(reversed.lines()).toEqual([line("diagnosis", 0, 0), line(role, 0, 0)]);
      expect(await reversed.running.stop()).toBe(0);

      const t = await boot(both);
      t.hello();
      await t.restored();
      expect(t.lines()).toEqual([line("diagnosis", 1, 0), line(role, 0, 0)]);
      t.hello(who);
      await t.pass(MINUTE + BEAT_MS);
      t.drop();
      await t.pass(MINUTE + BEAT_MS);
      expect(t.lines().slice(2)).toEqual([line("diagnosis", 1, 0), line(role, 1, 0), line("diagnosis", 0, 0), line(role, 1, 0)]);
      expect(await t.running.stop()).toBe(0);
    });

    test(`${role}: 쥔 역할의 줄만 나이를 세고, 다시 뜬 감독에서 이어진다`, async () => {
      const { path } = ledgerWithRun(role);
      for (const seconds of [600, 2_400]) {
        const t = await boot({ ...both, path, wall: WALL + seconds * 1_000 });
        t.hello();
        t.hello(who);
        await t.restored();
        expect(t.lines()).toEqual([line("diagnosis", 1, 0), line(role, 1, seconds)]);
        expect(await t.running.stop()).toBe(0);
      }
      const t = await boot({ ...both, path: ledgerWithRun().path, wall: WALL + 1_860_000 });
      t.hello();
      t.hello(who);
      await t.restored();
      expect(t.lines()).toEqual([STUCK, line(role, 1, 0)]);
      expect(await t.running.stop()).toBe(0);
    });
  }

  test("시작 지시가 장부에 없는 실행은 어느 실행기가 돌려도 진단의 줄에 나온다", async () => {
    const t = await boot({ rows: [{ role: "diagnosis" }, { role: "code_author" }], mapped: ["diagnosis", "code_author"] });
    t.hello();
    t.hello("executor/code_author/1/store-a", { runs: [{ run_id: id(), run_generation: 1, state: "running", last_receipt_id: null }] });
    await t.restored();
    await t.pass(10 * MINUTE);
    const [diagnosis, author] = t.lines().slice(-2);
    // 관측 시각부터 센다. 복원과 첫 줄 사이의 몇 초만큼 어긋날 수 있다.
    expect(diagnosis).toMatch(/^olive supervisor: worker_watch target=diagnosis linked=1 held_s=(5[4-9]\d|60\d)$/);
    expect(author).toBe(line("code_author", 1, 0));
    expect(await t.running.stop()).toBe(0);
  });

  test("활성을 거둔 등록표로 다시 뜬 감독에는 그 역할의 줄이 없고, 남은 실행은 진단의 줄로 옮겨 간다", async () => {
    const { path } = ledgerWithRun("code_author");
    const lines = async (active: boolean) => {
      const t = await boot({ rows: [{ role: "diagnosis" }, { role: "code_author", active }], mapped: ["diagnosis", "code_author"], path, wall: WALL + 1_860_000 });
      t.hello();
      await t.restored();
      await t.pass(MINUTE + BEAT_MS);
      expect(await t.running.stop()).toBe(0);
      return t.lines();
    };
    const on = await lines(true);
    expect(on.slice(0, 2)).toEqual([line("diagnosis", 1, 0), line("code_author", 0, 1_860)]);
    expect(on).toHaveLength(4);
    const off = await lines(false);
    expect(off).toEqual([STUCK, expect.stringMatching(/^olive supervisor: worker_watch target=diagnosis linked=1 held_s=19[12]\d$/)]);
  });

  test("다른 역할이 활성인 감독에서도 활성을 거둔 역할의 남은 실행은 진단의 줄에만 센다", async () => {
    const t = await boot({
      rows: [{ role: "diagnosis" }, { role: "code_author", active: false }, { role: "isolated_reader" }],
      mapped: ["diagnosis", "isolated_reader"],
      path: ledgerWithRun("code_author").path,
      wall: WALL + 1_860_000,
    });
    t.hello();
    await t.restored();
    expect(t.lines()).toEqual([STUCK, line("isolated_reader", 0, 0)]);
    expect(await t.running.stop()).toBe(0);
  });

  test("줄이 넷이어도 장부는 1분에 한 번 읽고, 읽지 못한 1분은 네 줄이 모두 없다", async () => {
    const roles = ["diagnosis", "isolated_reader", "code_author", "pr_review"] as const;
    const t = await boot({ rows: roles.map((role) => ({ role })), mapped: roles });
    const four = roles.map((role) => line(role, 0, 0));
    await t.restored();
    expect([t.lines(), t.faults.reads]).toEqual([four, 1]);
    t.faults.armed = true;
    await t.pass(MINUTE + BEAT_MS);
    expect([t.lines(), t.faults.reads]).toEqual([four, 2]);
    t.faults.armed = false;
    await t.pass(MINUTE + BEAT_MS);
    expect([t.lines(), t.faults.reads]).toEqual([[...four, ...four], 3]);
    expect(await t.running.stop()).toBe(0);
  });

  test("바깥의 변환은 진단의 줄만 받는다", () => {
    // homelab platform/observability/stack/vector/vector.yaml의 olive_watch가 쓰는 글자 그대로다. JS에는 (?P<이름>) 꼴이 없어 그 표기만 바꾼다.
    const outside = String.raw`^olive supervisor: worker_watch target=diagnosis linked=(?P<linked>[01]) held_s=(?P<held>[0-9]{1,9})$`;
    const pattern = new RegExp(outside.replaceAll("(?P<", "(?<"));
    expect({ ...pattern.exec(line("diagnosis", 1, 2_400))?.groups }).toEqual({ linked: "1", held: "2400" });
    for (const role of OTHERS) expect(pattern.test(line(role, 1, 2_400)), role).toBe(false);
  });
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

test("진단이 활성이 아니면 진단의 줄이 없고, 활성인 역할의 줄은 있다. 진단이 쥔 자리를 그 줄에 세지 않는다", async () => {
  const t = await boot({ rows: [{ role: "diagnosis", active: false }, { role: "isolated_reader" }], path: ledgerWithRun().path, wall: WALL + 1_860_000 });
  await t.restored();
  expect(t.lines()).toEqual([line("isolated_reader", 0, 0)]);
  expect(await t.running.stop()).toBe(0);
});

test("등록표에 활성 작업자 실행기가 없으면 한 줄도 내지 않는다", async () => {
  for (const rows of [[], [{ role: "diagnosis", active: false }]] satisfies Row[][]) {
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

// 정지 세대의 읽기는 실패하면 장부를 고장으로 표시해 감독이 끝난다. 실제 연결 표는 후보를 낼 때마다 그 읽기를 하고, 위의 가짜 표는 하지 않는다.
describe("실제 연결 표", () => {
  const ALL = ["diagnosis", "isolated_reader", "code_author", "pr_review"] as const;
  async function linked(roles: readonly WorkerRole[]) {
    const t = await boot({ rows: roles.map((role) => ({ role })), mapped: roles });
    await t.restored();
    const none = roles.map((role) => line(role, 0, 0));
    expect(t.lines()).toEqual(none);
    t.realTable(...roles.map((role, i) => `executor/${role}/${i}/store-a`));
    return { t, none, on: roles.map((role) => line(role, 1, 0)) };
  }

  for (const roles of [ALL.slice(0, 1), ALL]) {
    test(`활성 역할 ${roles.length}개: 상태 줄은 자리를 한 번 읽을 뿐 정지 세대를 읽지 않는다`, async () => {
      const { t, none, on } = await linked(roles);
      t.probe.beats = [];
      await t.pass(MINUTE + BEAT_MS);
      expect(t.lines()).toEqual([...none, ...on]);
      const beats = t.probe.beats.filter((beat) => beat.line > 0);
      expect(beats.map(({ line, generations }) => ({ line, generations }))).toEqual([{ line: 1, generations: 0 }]);
      expect(await t.running.stop()).toBe(0);
    });
  }

  test("상태 줄 안의 어느 읽기가 한 번 실패해도 그 1분의 줄만 없고, 감독은 계속 돌아 다음 분에 두 줄이 돌아온다", async () => {
    let failures = 0;
    for (let nth = 1; ; nth += 1) {
      const { t, none, on } = await linked(["diagnosis", "isolated_reader"]);
      t.probe.failIn = { at: "line", nth };
      await t.pass(MINUTE + BEAT_MS);
      if (t.probe.failed === 0) {
        expect(await t.running.stop()).toBe(0);
        break;
      }
      failures += 1;
      expect([nth, t.end.code, t.lines()]).toEqual([nth, null, none]);
      await t.pass(MINUTE + BEAT_MS);
      expect([nth, t.end.code, t.lines()]).toEqual([nth, null, [...none, ...on]]);
      expect(await t.running.stop()).toBe(0);
    }
    expect(failures).toBeGreaterThan(0);
  });

  test("실행기를 살피는 세대 읽기가 실패하면 끝나되, 붙어 있던 실행기를 끊긴 것으로 적지 않는다", async () => {
    for (const nth of [1, 2]) {
      const { t, none } = await linked(["diagnosis", "isolated_reader"]);
      await t.pass(BEAT_MS);
      const seen = () => t.w.events.filter((e) => e.event === "worker_executors").map((e) => e.fields.missing);
      const before = seen();
      expect(before.at(-1)).toBe("");
      t.probe.failIn = { at: "workers", nth };
      await t.pass(BEAT_MS);
      expect([nth, t.end.code, seen(), t.lines()]).toEqual([nth, 96, before, none]);
    }
  });
});

test("연결 표를 읽지 못한 1분은 줄이 없다: 붙은 실행기가 없다는 줄로 바꾸지 않는다. 읽히면 다음 줄부터 다시 낸다", async () => {
  const t = await boot();
  t.hello();
  await t.restored();
  t.probe.tableDown = true;
  await t.pass(MINUTE + BEAT_MS);
  expect([t.lines(), t.end.code]).toEqual([[NORMAL], null]);
  t.probe.tableDown = false;
  await t.pass(MINUTE + BEAT_MS);
  expect(t.lines()).toEqual([NORMAL, NORMAL]);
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
      attached: () => "matched",
      heldSince: () => {
        state.reads += 1;
        return { known: true, value: WALL };
      },
      now: () => ({ state: "ok", at: WALL + 60_999 }),
      monoNow: () => state.mono,
      log: (event, fields) => state.lines.push(logLine(event, { ...fields })),
      ...over,
    });
    return { state, tick: (connections: Parameters<typeof tick>[0] = []) => tick(connections) };
  }
  const held = (seconds: number) => [`olive supervisor: worker_watch target=diagnosis linked=1 held_s=${seconds}`];

  test("연결, 장부, 시계 가운데 하나라도 모르거나 던지면 줄을 내지 않는다", () => {
    const control = watch();
    control.tick();
    expect(control.state.lines).toEqual(held(60));
    const boom = () => {
      throw new Error("fixture");
    };
    const unread = watch();
    unread.tick(null);
    expect([unread.state.lines, unread.state.reads]).toEqual([[], 0]);
    const unknown: [string, Partial<WorkerWatchPorts>][] = [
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

  test("줄이 여럿이면 하나만 몰라도 모든 줄을 내지 않는다", () => {
    const two: Partial<WorkerWatchPorts> = { others: ["code_author"], heldSince: () => ({ known: true, value: new Map([["code_author", WALL]] as const) }) };
    const control = watch(two);
    control.tick();
    expect(control.state.lines).toEqual([line("diagnosis", 1, 0), line("code_author", 1, 60)]);
    const boom = () => {
      throw new Error("fixture");
    };
    const unknown: [string, Partial<WorkerWatchPorts>][] = [
      ["둘째 역할의 연결을 세다 던짐", { attached: (_connections, role) => (role === "diagnosis" ? "matched" : boom()) }],
      ["벽시계가 둘째 역할의 시작보다 뒤", { now: () => ({ state: "ok", at: WALL - 1 }) }],
    ];
    for (const [name, over] of unknown) {
      const w = watch({ ...two, ...over });
      w.tick();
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
