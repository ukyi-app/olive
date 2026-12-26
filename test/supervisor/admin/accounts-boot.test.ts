// 실제 조립(boot.ts)에 이은 계정 명령과 계정 등록 설정. 등록 설정이 없는 감독이 앞과 같은지, 여섯 명령이 실제 경로 유닉스 소켓을 지나 장부에
// 남는지, 수동 선택이 배정의 계정을 바꾸지 않는지를 본다. 명령마다의 판정은 accounts.test.ts가 본다.
import { describe, expect, test } from "bun:test";
import { readdirSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parsePrincipal } from "../../../src/contract/v1/index.ts";
import { type AccountMethod, type AccountSeat, type Ledger, openLedger } from "../../../src/ledger/index.ts";
import { adminFs, readFileHead } from "../../../src/main/supervisor.ts";
import { ACCOUNT_REGISTRY_LIMITS } from "../../../src/supervisor/accounts/registry.ts";
import { ask, type ClientDeps, exitFor, requestOf } from "../../../src/supervisor/admin/client.ts";
import { answerLine, createAdminHandlers } from "../../../src/supervisor/admin/commands.ts";
import { listenAdmin } from "../../../src/supervisor/admin/listener.ts";
import { ADMIN_SOCKET_MODE } from "../../../src/supervisor/admin/protocol.ts";
import { assignmentFrom } from "../../../src/supervisor/runtime/assign-policy.ts";
import type { RunningSupervisor } from "../../../src/supervisor/runtime/boot.ts";
import { TEST_T1_REQUEST, testAssignPolicy } from "../../../src/supervisor/runtime/test-assign.ts";
import type { WriteFrameOptions } from "../../../src/supervisor/transport/server.ts";
import { digest, id, must, session, tempDir, worker } from "../../ledger/helpers.ts";
import { executorKey, FILES, loopbackTime, type World, world } from "../runtime/boot-world.ts";

const REGISTRY = "/m/account-registry.json";
const FIXED = { account: "acct-a", method: "subscription" } as const;
const OTHER = { account: "acct-b", method: "subscription" } as const;
const DAY = 24 * 60 * 60_000;
const DOC = {
  schema: "olive-account-registry/v1",
  creditsEnabled: false,
  accounts: [FIXED, OTHER].map(({ account, method }) => ({ name: account, enabled: true, methods: [method] })),
  orders: { orchestrator: { subscriptions: [FIXED.account, OTHER.account] }, diagnosis: { credits: [], subscriptions: [FIXED.account, OTHER.account] } },
};
const bytes = (value: unknown) => new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value));

// 진단 실행기 하나가 붙은 감독. doc이 undefined면 등록 설정이 없는 감독이다.
function supervisor(doc?: unknown) {
  const target = { target: "diagnosis", namespace: "olive-diagnosis", roles: ["diagnosis"] } as const;
  const executor = "executor/diagnosis/0/store-a";
  const plan = testAssignPolicy();
  const reads: string[] = [];
  const base = world().settings.assign;
  const w = world({
    settings: {
      registry: { environment: "home", targets: [target] },
      testAssign: true,
      credentials: { dir: "/accounts", keys: { subscription: "CLAUDE_CODE_OAUTH_TOKEN" }, maxBytes: 16_384, revisionOf: () => "cred-1" },
      assign: { ...base, assignment: assignmentFrom([target], { diagnosis: "profile-1" }, "policy-1").context, accounts: [FIXED], plans: plan.plans, queue: { alertMaxWaitMs: 60_000, requestBudget: plan.requestBudget }, originOf: () => "admin" },
      ...(doc === undefined ? {} : { accountRegistryFile: REGISTRY }),
    },
    deps: { credentialFiles: { read: async (location) => (reads.push(location.account), { kind: "bytes", bytes: bytes("test-credential") }) } },
  });
  w.files.set(FILES.registry, async () => bytes({ environment: "home", revision: 1, executors: [{ target: target.target, role: "diagnosis", instance: "0", storage: "store-a", public_key: executorKey().raw, active: true }] }));
  if (doc !== undefined) w.files.set(REGISTRY, async () => bytes(doc));
  const server = w.fake.server as unknown as Record<string, unknown>;
  let frames = 0;
  server.recognized = (who: string) => (who === executor ? 1 : null);
  server.writeFrame = (_connection: number, _who: string, _frame: Uint8Array, options: WriteFrameOptions) => {
    const refusal = options.lastCheck?.() ?? options.finalCheck?.() ?? null;
    if (refusal !== null) return { kind: "not_written", reason: "refused", refusal };
    frames += 1;
    return { kind: "written" };
  };
  server.table = () => ({
    candidates: () => [
      {
        connection: 1,
        target: target.target,
        keyId: w.fake.options!.registry.keyFor({ kind: "executor", target: target.target, namespace: target.namespace, uri: "" }, executor)!.keyId,
        principal: parsePrincipal(executor),
        hello: { profile_revision: "profile-1", policy_revision: "policy-1" },
      },
    ],
    occupancy: () => [{ executorId: executor, coverage: "full", runs: [] }],
    greetedCounts: () => new Map([[executor, 1]]),
    get: (key: number) => (key === 1 ? { id: 1, phase: "greeted", sync: { principal: executor, generation: 0 }, greeting: { issued_at: w.wall, runs: [] } } : undefined),
  });
  return { w, reads, frames: () => frames };
}
async function started(w: World): Promise<RunningSupervisor> {
  const result = await w.boot();
  if (!result.ok) throw new Error(`기동하지 못했다: ${result.step} ${result.reason}`);
  return result.running;
}
const pass = async (w: World, ms: number) => {
  for (let left = ms; left > 0; left -= 100) {
    w.wall += 100;
    await w.time.advance(100);
  }
};
const restored = async (w: World) => {
  const done = () => w.events.some((e) => e.event === "restore_step" && e.fields.step === 5);
  for (let i = 0; i < 30 && !done(); i += 1) await pass(w, 100);
  expect(done()).toBe(true);
};

// 감독 진입점과 같은 처리기를 실제 소켓으로 듣고, 관리 진입점과 같은 길로 묻는다.
function door(running: RunningSupervisor) {
  const path = join(tempDir(), "admin.sock");
  const clock = loopbackTime();
  const handlers = createAdminHandlers(running.admin, running.testJob, running.release, running.accounts);
  const listening = listenAdmin({ path, mode: ADMIN_SOCKET_MODE, fs: adminFs, monoNow: clock.mono, setTimer: clock.setTimer, answer: (line) => answerLine(line, handlers, Number.MAX_SAFE_INTEGER) });
  const deps: ClientDeps = {
    connect: (at, to) => Bun.connect({ unix: at, socket: { data: (_socket, chunk) => to.data(chunk), close: () => to.close(), error: () => to.close() } }),
    monoNow: clock.mono,
    setTimer: clock.setTimer,
  };
  return {
    stop: () => listening.stop(),
    async run(...argv: string[]) {
      const call = requestOf(argv);
      if (call === null) throw new Error(`사용법: ${argv.join(" ")}`);
      const exit = exitFor(await ask(call, deps, path), call);
      return { code: exit.code, out: exit.stdout === "" ? null : (JSON.parse(exit.stdout) as Record<string, unknown>), err: exit.stderr };
    },
  };
}

function failed(ledger: Ledger, ref: { account: string; method: AccountMethod }, seat: AccountSeat | null, at: number): void {
  const credential = { ...ref, revision: "cred-1", digest: digest("cred-1") };
  const { run } = must(ledger.admitRun(seat === "orchestrator" ? session({ credential }) : worker({ role: seat ?? "diagnosis", credential })));
  must(ledger.recordAccountFailure({ runId: run.runId, cause: seat === null ? "subscription_auth_failed" : "access_policy", block: seat === null ? { state: "locked" } : { state: "waiting", seat, since: at }, failedAt: at, now: at }));
}

describe("등록 설정이 없는 감독", () => {
  test("다른 파일을 읽지 않고 같은 차례로 뜨며, 있는 감독과는 그 파일을 읽고 적는 것만 다르다. 계정 명령은 고정 계정 하나를 보인다", async () => {
    const [without, withFile] = [supervisor(), supervisor(DOC)];
    // 뜬 뒤의 주기는 기다리는 동안 따로 돌므로 뜬 순간까지만 견준다.
    const boot = async ({ w }: ReturnType<typeof supervisor>) => ({ running: await started(w), trace: [...w.trace] });
    const [plain, file] = [await boot(without), await boot(withFile)];
    expect(plain.trace.filter((line) => line.startsWith("read:"))).toEqual(Object.values({ ...FILES }).map((path) => `read:${path}`));
    expect(plain.trace).not.toContain("log:account_registry");
    expect(file.trace.filter((line) => line !== `read:${REGISTRY}` && line !== "log:account_registry")).toEqual(plain.trace);
    expect(file.trace[0]).toBe(`read:${REGISTRY}`);
    expect(withFile.w.events.filter((e) => e.event === "account_registry").map((e) => e.fields)).toEqual([{ accounts: 2, seats: 2, creditsEnabled: false }]);
    await restored(without.w);
    const d = door(plain.running);
    try {
      const { out } = await d.run("accounts");
      expect(out).toMatchObject({ source: "fixed", switching: false, accounts: [{ ...FIXED, registered: true, state: "none" }] });
      // 조사 역할은 구독을 쓸 수 없어 고정 계정으로는 후보가 없다. 배정(selectAccount)의 답과 같다.
      expect((out!.seats as { seat: string; next: unknown }[]).map((row) => [row.seat, row.next])).toEqual([["orchestrator", FIXED], ["diagnosis", FIXED], ["isolated_reader", null], ["code_author", FIXED]]);
    } finally {
      d.stop();
    }
    for (const { running } of [plain, file]) expect(await running.stop()).toBe(0);
  });
});

test("여섯 명령이 관리 소켓을 지나 장부에 남고, 감독을 내린 뒤 다시 연 장부에도 그대로다. 복원 전에는 받지 않는다", async () => {
  const { w } = supervisor(DOC);
  const running = await started(w);
  const d = door(running);
  try {
    for (const argv of [["accounts"], ["account-use", "acct-b", "subscription", "orchestrator"]]) expect(await d.run(...argv)).toMatchObject({ code: 3, out: null, err: expect.stringContaining("restore_not_done") });
    await restored(w);
    const at = w.wall;
    failed(w.opened!, OTHER, null, at - 2);
    failed(w.opened!, FIXED, "orchestrator", at - 1);
    expect((await d.run("accounts")).out).toMatchObject({
      source: "file",
      switching: false,
      accounts: [{ ...FIXED, state: "none", waits: [{ seat: "orchestrator", cause: "access_policy", since: at - 1 }] }, { ...OTHER, state: "locked", seenAt: at - 2 }],
    });
    expect((await d.run("account-status", "acct-b")).out).toMatchObject({ accounts: [{ ...OTHER, state: "locked" }] });
    expect(await d.run("account-use", "acct-b", "subscription", "diagnosis")).toMatchObject({ code: 1, out: null, err: expect.stringContaining("method_locked") });
    expect(await d.run("account-unlock", "acct-b", "subscription")).toMatchObject({ code: 0, out: { outcome: "unlocked" } });
    expect(await d.run("account-resume", "acct-a", "orchestrator")).toMatchObject({ code: 0, out: { outcome: "resumed" } });
    expect(await d.run("account-use", "acct-b", "subscription", "orchestrator", "60")).toMatchObject({ code: 0, out: { outcome: "picked", until: at + 3_600_000, effect: "used", switching: false } });
    expect(await d.run("account-use", "acct-b", "subscription", "diagnosis")).toMatchObject({ code: 0, out: { outcome: "picked", until: at + DAY } });
    expect(await d.run("account-auto", "orchestrator")).toMatchObject({ code: 0, out: { outcome: "pick_cleared" } });
  } finally {
    d.stop();
  }
  expect(w.events.filter((e) => e.event === "admin_account").map((e) => [e.fields.command, e.fields.result, e.fields.reason])).toEqual([
    ["account-use", "unknown", "restore_not_done"],
    ["account-use", "refused", "method_locked"],
    ["account-unlock", "unlocked", null],
    ["account-resume", "resumed", null],
    ["account-use", "picked", null],
    ["account-use", "picked", null],
    ["account-auto", "pick_cleared", null],
  ]);
  const at = w.wall;
  expect(await running.stop()).toBe(0);
  const again = openLedger(w.ledgerPath, { clock: () => at, mode: "reopen" });
  if (!again.ok) throw new Error(again.reason);
  const view = again.ledger.peekAccounts();
  again.ledger.close();
  if (!view.known) throw new Error(view.reason);
  expect(view.value.picks).toEqual([{ seat: "diagnosis", manual: { pick: OTHER, pickedAt: at, until: at + DAY } }]);
  expect(view.value.states.map((row) => [row.account, row.block])).toEqual([[OTHER.account, null]]);
  expect(view.value.refusals.map((row) => [row.account, row.block.seat, row.releasedAt])).toEqual([[FIXED.account, "orchestrator", at]]);
});

describe("배정", () => {
  // 부탁 하나를 넣고 배정된 실행의 계정과 자격을 읽은 계정을 낸다. jump는 pick을 부르는 동안만 벽시계가 앞서는 폭이다.
  async function assigned(doc?: unknown, pick?: readonly string[], jump = 0, expected: object = { code: 0, out: { outcome: "picked", effect: "used", switching: false } }) {
    const s = supervisor(doc);
    const running = await started(s.w);
    await restored(s.w);
    const d = door(running);
    let seat: unknown;
    try {
      s.w.wall += jump;
      if (pick !== undefined) expect(await d.run(...pick)).toMatchObject(expected);
      s.w.wall -= jump;
      seat = ((await d.run("accounts")).out!.seats as { seat: string; next: unknown }[]).find((row) => row.seat === "diagnosis")?.next;
    } finally {
      d.stop();
    }
    const ledger = s.w.opened!;
    const { owner, dedupeKey, role, purpose, sourceRef, inputDigest } = TEST_T1_REQUEST;
    must(ledger.enqueueInput({ requestId: owner, source: "admin-dm", sourceRef: { ref: sourceRef, expiresAt: s.w.wall + 3_600_000 }, receivedAt: s.w.wall }));
    must(ledger.recordToolRequest({ ref: id(), owner, dedupeKey, role, purpose, sourceRef, inputDigest, sessionId: "session-1", callId: id(), now: s.w.wall }));
    const from = s.w.events.length;
    await pass(s.w, 1_000);
    const runs = () => must({ ok: true as const, ...(ledger.listRuns() as { known: true; value: readonly { credential: { account: string; method: string } }[] }) }).value.map((run) => [run.credential.account, run.credential.method]);
    const got = { runs: runs(), reads: [...new Set(s.reads)], frames: s.frames() };
    const clocks = [...new Set(s.w.events.slice(from).filter((e) => e.event === "beat").map((e) => e.fields.clock))];
    // 벽시계가 튀었던 때를 따라잡은 뒤의 배정.
    s.w.wall += jump;
    await pass(s.w, 1_000);
    const later = runs();
    expect(await running.stop()).toBe(0);
    return { got, seat, clocks, later };
  }

  test("등록 설정도 수동 선택도 배정의 계정을 바꾸지 않는다. 목록의 다음 후보만 바뀌고 답의 switching이 false다", async () => {
    const plain = await assigned();
    expect(plain.got).toMatchObject({ runs: [[FIXED.account, FIXED.method]], reads: [FIXED.account] });
    expect(plain.got.frames).toBeGreaterThan(0);
    const file = await assigned(DOC);
    const picked = await assigned(DOC, ["account-use", "acct-b", "subscription", "diagnosis"]);
    expect([file.got, picked.got]).toEqual([plain.got, plain.got]);
    expect([plain.seat, file.seat, picked.seat]).toEqual([FIXED, FIXED, OTHER]);
  });

  test("벽시계가 튄 순간의 거절된 고르기는 시계가 돌아온 뒤의 배정을 멈추지 않는다. 받아들인 고르기는 따라잡을 때까지 멈춘다", async () => {
    const plain = await assigned();
    const refused = await assigned(undefined, ["account-use", "acct-b", "subscription", "orchestrator", "1"], 60_000, { code: 1, out: null, err: expect.stringContaining("account_not_registered") });
    expect([refused.clocks, refused.got]).toEqual([["ok"], plain.got]);
    const picked = await assigned(undefined, ["account-use", "acct-a", "subscription", "diagnosis"], 60_000);
    expect([picked.clocks, picked.got.runs, picked.later]).toEqual([["regressed"], [], plain.got.runs]);
  });
});

describe("등록 설정의 읽기", () => {
  const refusal = async (read: () => Promise<Uint8Array>) => {
    const { w } = supervisor(DOC);
    w.files.set(REGISTRY, read);
    const result = await w.boot();
    expect([w.trace.filter((line) => line.startsWith("read:")), w.fake.starts]).toEqual([[`read:${REGISTRY}`], 0]);
    return result;
  };

  test("읽지 못하거나 틀린 설정이면 고정 계정으로 물러나지 않고 재료를 읽기 전에 91이다. 까닭에 적힌 값을 싣지 않는다", async () => {
    const cases: [() => Promise<Uint8Array>, string][] = [
      [() => Promise.reject(new Error("ENOENT pasted-secret")), "unreadable"],
      [() => { throw new Error("pasted-secret"); }, "unreadable"],
      [async () => bytes("pasted-secret"), "not_json"],
      [async () => bytes(""), "not_json"],
      [async () => bytes({ ...DOC, email: "pasted-secret" }), "unknown_field"],
      [async () => bytes({ ...DOC, accounts: DOC.accounts.slice(1), orders: { orchestrator: { subscriptions: ["acct-b"] } } }), "fixed_not_registered"],
    ];
    for (const [read, reason] of cases) expect(await refusal(read), reason).toEqual({ ok: false, step: "config", code: 91, reason: `accountRegistry:${reason}` });
  });

  test("진입점의 읽기는 상한까지만 읽고, 링크를 따라가며, 성공하든 실패하든 파일을 닫는다", async () => {
    const dir = tempDir();
    const [path, link, dangling] = ["registry.json", "link.json", "dangling.json"].map((name) => join(dir, name)) as [string, string, string];
    const opened = () => readdirSync("/proc/self/fd").filter((fd) => {
      try {
        return readlinkSync(`/proc/self/fd/${fd}`).startsWith(dir);
      } catch {
        return false;
      }
    });
    symlinkSync(path, link);
    symlinkSync(join(dir, "absent"), dangling);
    const limit = ACCOUNT_REGISTRY_LIMITS.maxBytes + 1;
    for (const [size, length] of [[0, 0], [limit - 1, limit - 1], [limit, limit], [limit * 40, limit]] as const) {
      const whole = Uint8Array.from({ length: size }, (_, index) => index % 251);
      writeFileSync(path, whole);
      for (const at of [path, link]) expect(Buffer.from(await readFileHead(at, limit)).equals(whole.subarray(0, length)), `${size}`).toBe(true);
    }
    for (const at of [dir, dangling]) expect(await readFileHead(at, limit).then(() => "읽음", () => "거절")).toBe("거절");
    expect(opened()).toEqual([]);
  });

  for (const order of ["result_first", "timer_first"] as const) {
    test(`기한 정각(${order})이면 기다림을 끝내고 91이다`, async () => {
      const { w } = supervisor(DOC);
      const late = Promise.withResolvers<Uint8Array>();
      w.files.set(REGISTRY, () => late.promise);
      const pending = w.boot();
      await w.time.flush();
      if (order === "result_first") {
        w.time.set(1_500);
        late.resolve(bytes(DOC));
      } else await w.time.advance(w.settings.timing.startupWaitMs);
      expect(await pending).toEqual({ ok: false, step: "config", code: 91, reason: "accountRegistry:lapsed" });
      expect(w.fake.starts).toBe(0);
    });
  }

  test("읽는 중의 종료 신호는 읽기가 끝나지 않아도 0이고, 그 뒤 다른 파일을 읽지 않는다", async () => {
    const { w } = supervisor(DOC);
    w.files.set(REGISTRY, () => new Promise(() => {}));
    const stop = new AbortController();
    const pending = w.boot(stop.signal);
    await w.time.flush();
    stop.abort();
    expect(await pending).toMatchObject({ ok: false, step: "aborted", code: 0 });
    expect(w.trace.filter((line) => line.startsWith("read:"))).toEqual([`read:${REGISTRY}`]);
  });
});
