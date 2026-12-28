// 실제 조립(boot.ts)에 이은 계정 명령과 계정 등록 설정. 등록 설정이 없는 감독이 앞과 같은지, 여섯 명령이 실제 경로 유닉스 소켓을 지나 장부에
// 남는지, 수동 선택이 배정의 계정을 바꾸지 않는지를 본다. 명령마다의 판정은 accounts.test.ts가 본다.
import { describe, expect, test } from "bun:test";
import { readdirSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parsePrincipal, type Result, resultDigest } from "../../../src/contract/v1/index.ts";
import { failureItem } from "../../../src/diagnosis/failure.ts";
import { type AccountMethod, type AccountSeat, type Ledger, openLedger } from "../../../src/ledger/index.ts";
import { adminFs, readFileHead } from "../../../src/main/supervisor.ts";
import { ACCOUNT_REGISTRY_LIMITS } from "../../../src/supervisor/accounts/registry.ts";
import { ask, type ClientDeps, exitFor, requestOf } from "../../../src/supervisor/admin/client.ts";
import { answerLine, createAdminHandlers } from "../../../src/supervisor/admin/commands.ts";
import { listenAdmin } from "../../../src/supervisor/admin/listener.ts";
import { ADMIN_SOCKET_MODE } from "../../../src/supervisor/admin/protocol.ts";
import { rotationBoundaryAt } from "../../../src/supervisor/dispatch/session-loop.ts";
import { assignmentFrom } from "../../../src/supervisor/runtime/assign-policy.ts";
import type { RunningSupervisor } from "../../../src/supervisor/runtime/boot.ts";
import { TEST_T1_REQUEST, testAssignPolicy } from "../../../src/supervisor/runtime/test-assign.ts";
import { type ResultBackend, resultBody, storeResult } from "../../../src/supervisor/scheduler/result-store.ts";
import type { WriteFrameOptions } from "../../../src/supervisor/transport/server.ts";
import { digest, from, id, must, NOW, open, ready, ruleCheckInput, session, tempDir, tempPath, worker } from "../../ledger/helpers.ts";
import { executorKey, FILES, loopbackTime, SESSION_TARGET, type World, world } from "../runtime/boot-world.ts";

const REGISTRY = "/m/account-registry.json";
const FIXED = { account: "acct-a", method: "subscription" } as const;
const OTHER = { account: "acct-b", method: "subscription" } as const;
const BODY_EXECUTOR = "executor/session/1/store-s";
const DAY = 24 * 60 * 60_000;
const DOC = {
  schema: "olive-account-registry/v1",
  creditsEnabled: false,
  accounts: [FIXED, OTHER].map(({ account, method }) => ({ name: account, enabled: true, methods: [method] })),
  orders: { orchestrator: { subscriptions: [FIXED.account, OTHER.account] }, diagnosis: { credits: [], subscriptions: [FIXED.account, OTHER.account] } },
};
const bytes = (value: unknown) => new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value));

// 진단 실행기 하나가 붙은 감독. doc이 undefined면 등록 설정이 없는 감독이다. body면 세션 실행기도 하나 붙는다.
function supervisor(doc?: unknown, over: Partial<World["settings"]> = {}, body = false) {
  const target = { target: "diagnosis", namespace: "olive-diagnosis", roles: ["diagnosis"] } as const;
  const executor = "executor/diagnosis/0/store-a";
  const plan = testAssignPolicy();
  const reads: string[] = [];
  const base = world().settings.assign;
  const w = world({
    settings: {
      registry: { environment: "home", targets: body ? [target, SESSION_TARGET] : [target] },
      testAssign: true,
      credentials: { dir: "/accounts", keys: { subscription: "CLAUDE_CODE_OAUTH_TOKEN" }, maxBytes: 16_384, revisionOf: () => "cred-1" },
      assign: { ...base, assignment: assignmentFrom([target], { diagnosis: "profile-1" }, "policy-1").context, accounts: [FIXED], plans: plan.plans, queue: { alertMaxWaitMs: 60_000, requestBudget: plan.requestBudget }, originOf: () => "admin" },
      ...(doc === undefined ? {} : { accountRegistryFile: REGISTRY }),
      ...over,
    },
    // reads는 자격 파일을 연 계정이다. 1분마다의 안내 줄이 읽는 발급 기록은 배정과 상관없어 세지 않는다.
    deps: { credentialFiles: { read: async ({ account, key }) => (key === "CLAUDE_CODE_OAUTH_TOKEN" ? (reads.push(account), { kind: "bytes", bytes: bytes("test-credential") }) : { kind: "missing" }) } },
  });
  w.files.set(FILES.registry, async () => bytes({ environment: "home", revision: 1, executors: [{ target: target.target, role: "diagnosis", instance: "0", storage: "store-a", public_key: executorKey().raw, active: true }, ...(body ? [{ target: SESSION_TARGET.target, role: "session", instance: "1", storage: "store-s", public_key: executorKey().raw, active: true }] : [])] }));
  if (doc !== undefined) w.files.set(REGISTRY, async () => bytes(doc));
  const server = w.fake.server as unknown as Record<string, unknown>;
  const sent: string[] = [];
  server.recognized = (who: string) => (who === executor ? 1 : body && who === BODY_EXECUTOR ? 2 : null);
  server.writeFrame = (_connection: number, _who: string, frame: Uint8Array, options: WriteFrameOptions) => {
    const refusal = options.lastCheck?.() ?? options.finalCheck?.() ?? null;
    if (refusal !== null) return { kind: "not_written", reason: "refused", refusal };
    sent.push(Buffer.from(frame).toString("latin1"));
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
      ...(body ? [{ connection: 2, target: SESSION_TARGET.target, keyId: "session-key", principal: parsePrincipal(BODY_EXECUTOR), hello: { profile_revision: "profile-1", policy_revision: "policy-1" } }] : []),
    ],
    occupancy: () => [executor, ...(body ? [BODY_EXECUTOR] : [])].map((executorId) => ({ executorId, coverage: "full", runs: [] })),
    greetedCounts: () => new Map([executor, ...(body ? [BODY_EXECUTOR] : [])].map((name) => [name, 1])),
    get: (key: number) => {
      const principal = key === 1 ? executor : body && key === 2 ? BODY_EXECUTOR : undefined;
      return principal === undefined ? undefined : { id: key, phase: "greeted", sync: { principal, generation: 0 }, greeting: { issued_at: w.wall, runs: [] } };
    },
  });
  return { w, reads, sent, frames: () => sent.length };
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
function door(running: Pick<RunningSupervisor, "admin" | "testJob" | "release" | "accounts">, limit = Number.MAX_SAFE_INTEGER) {
  const path = join(tempDir(), "admin.sock");
  const clock = loopbackTime();
  const handlers = createAdminHandlers(running.admin, running.testJob, running.release, running.accounts);
  const listening = listenAdmin({ path, mode: ADMIN_SOCKET_MODE, fs: adminFs, monoNow: clock.mono, setTimer: clock.setTimer, answer: (line) => answerLine(line, handlers, limit) });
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
      expect(out).toMatchObject({ source: "fixed", accounts: [{ ...FIXED, registered: true, state: "none" }] });
      expect((out!.seats as { seat: string; next: unknown }[]).map((row) => [row.seat, row.next])).toEqual([["orchestrator", FIXED], ["diagnosis", FIXED], ["isolated_reader", FIXED], ["code_author", FIXED], ["pr_review", FIXED]]);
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

test("토큰의 만료 시각이 실제 소켓을 지난 목록과 하나 보기에 실린다. 기록의 원문과 잘못 든 토큰은 답에도 기록에도 없다", async () => {
  const s = supervisor(DOC);
  const issued = Math.floor(s.w.wall / 1_000) * 1_000 - DAY;
  const utc = `${new Date(issued).toISOString().slice(0, 19)}Z`;
  const secret = "Zq7Kp2Wm9Xr4".repeat(3);
  const files: Record<string, string> = { [FIXED.account]: `stored issued=${utc} stored=${utc}`, [OTHER.account]: `${"sk-ant-"}oat01-${secret}` };
  const { credentialFiles } = s.w.deps;
  s.w.deps = { ...s.w.deps, credentialFiles: { read: async (location, max) => (location.key === "TOKEN_ISSUE" ? { kind: "bytes", bytes: bytes(files[location.account]!) } : credentialFiles.read(location, max)) } };
  const running = await started(s.w);
  await restored(s.w);
  await pass(s.w, 200);
  const d = door(running);
  try {
    const list = await d.run("accounts");
    const one = await d.run("account-status", FIXED.account);
    const known = { ...FIXED, tokenExpiry: { kind: "known", at: issued + 365 * DAY } };
    expect(list).toMatchObject({ code: 0, out: { schema: "olive-accounts/v2", accounts: [known, { ...OTHER, tokenExpiry: { kind: "unknown" } }] } });
    expect(one).toMatchObject({ code: 0, out: { accounts: [known] } });
    const all = JSON.stringify([list, one, s.w.events, s.w.trace]);
    for (const piece of ["sk-ant", "oat01", secret.slice(0, 6), "stored", utc]) expect([piece, all.includes(piece)]).toEqual([piece, false]);
  } finally {
    d.stop();
  }
  expect(await running.stop()).toBe(0);
});

describe("배정", () => {
  // 부탁 하나를 넣고 배정된 실행의 계정과 자격을 읽은 계정을 낸다. act는 벽시계가 jump만큼 앞선 동안 돌고, floors는 그 앞뒤의 하한이다.
  async function assigned(doc?: unknown, act?: (running: RunningSupervisor) => Promise<void>, jump = 0) {
    const s = supervisor(doc);
    const running = await started(s.w);
    await restored(s.w);
    const shared = s.w.captured.shared!;
    const before = shared.floor();
    s.w.wall += jump;
    await act?.(running);
    s.w.wall -= jump;
    const floors = [before, shared.floor()];
    const table = s.w.opened!.peekAccounts();
    const picks = table.known ? table.value.picks.map(({ manual }) => manual.pickedAt) : null;
    const d = door(running);
    let seat: unknown;
    try {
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
    const runs = must({ ok: true as const, ...(ledger.listRuns() as { known: true; value: readonly { credential: { account: string; method: string } }[] }) }).value.map((run) => [run.credential.account, run.credential.method]);
    const clocks = [...new Set(s.w.events.slice(from).filter((e) => e.event === "beat").map((e) => e.fields.clock))];
    expect(await running.stop()).toBe(0);
    return { got: { runs, reads: [...new Set(s.reads)], frames: s.frames(), clocks }, seat, floors, picks };
  }
  // 명령을 차례로 부르고 답을 견준다. limit은 요청 한 줄의 기한이다.
  const calling = (cases: readonly (readonly [argv: readonly string[], expected: object])[], limit?: number, view?: Ledger) => async (running: RunningSupervisor) => {
    const { accounts } = running;
    const d = door(view === undefined ? running : { ...running, accounts: { ...accounts, ledger: { ...accounts.ledger, peekAccounts: () => view.peekAccounts() } } }, limit);
    try {
      for (const [argv, expected] of cases) expect(await d.run(...argv), argv.join(" ")).toMatchObject(expected);
    } finally {
      d.stop();
    }
  };
  const picked = { code: 0, out: { outcome: "picked", effect: "used", switching: false } };
  const refused = (reason: string) => ({ code: 1, out: null, err: expect.stringContaining(`(${reason})`) });

  test("등록 설정도 수동 선택도 배정의 계정을 바꾸지 않는다. 목록의 다음 후보만 바뀌고 답의 switching이 false다", async () => {
    const plain = await assigned();
    expect(plain.got).toMatchObject({ runs: [[FIXED.account, FIXED.method]], reads: [FIXED.account], clocks: ["ok"] });
    expect(plain.got.frames).toBeGreaterThan(0);
    const file = await assigned(DOC);
    const other = await assigned(DOC, calling([[["account-use", "acct-b", "subscription", "diagnosis"], picked]]));
    expect([file.got, other.got]).toEqual([plain.got, plain.got]);
    expect([plain.seat, file.seat, other.seat]).toEqual([FIXED, FIXED, OTHER]);
  });

  test("벽시계가 튄 순간에 고르기를 불러도 하한이 그대로이고, 시계가 돌아온 뒤의 배정이 부르지 않은 감독과 같다: 받아들임, 기한 뒤, 거절 아홉", async () => {
    const plain = await assigned();
    const use = (account: string, method: string, seat: string, ...minutes: string[]) => ["account-use", account, method, seat, ...minutes];
    const doc = {
      ...DOC,
      accounts: [
        { name: "acct-a", enabled: true, methods: ["subscription"] },
        { name: "acct-b", enabled: true, methods: ["subscription", "api_key"] },
        { name: "acct-c", enabled: false, methods: ["subscription"] },
        { name: "acct-d", enabled: true, methods: ["subscription"] },
        { name: "acct-e", enabled: true, methods: ["subscription"] },
      ],
      orders: { orchestrator: { subscriptions: ["acct-a", "acct-b", "acct-c", "acct-e"] }, diagnosis: { credits: ["acct-b"], subscriptions: ["acct-a", "acct-b"] } },
    };
    // 실패를 그 감독의 장부에 적으면 실행이 자리를 쥐어 배정을 견줄 수 없다. 계정 표만 다른 장부에서 읽는다.
    const view = ready(open(tempPath()));
    failed(view, { account: "acct-e", method: "subscription" }, null, NOW);
    failed(view, FIXED, "orchestrator", NOW);
    failed(view, FIXED, "diagnosis", Number.MAX_SAFE_INTEGER);
    const refusals = calling(
      [
        [use("acct-b", "subscription", "orchestrator", "0"), refused("duration_out_of_range")],
        [use("acct-b", "api_key", "orchestrator"), refused("method_not_allowed")],
        [use("nobody", "subscription", "orchestrator"), refused("account_not_registered")],
        [use("acct-c", "subscription", "orchestrator"), refused("account_disabled")],
        [use("acct-b", "api_key", "diagnosis"), refused("credits_disabled")],
        [use("acct-d", "subscription", "orchestrator"), refused("not_in_order")],
        [use("acct-e", "subscription", "orchestrator"), refused("method_locked")],
        [use("acct-a", "subscription", "orchestrator"), refused("account_waiting")],
        [use("acct-b", "subscription", "diagnosis"), refused("clock_behind")],
      ],
      undefined,
      view,
    );
    const good = use("acct-a", "subscription", "diagnosis");
    for (const [name, file, act, written] of [
      ["받아들임", undefined, calling([[good, picked]]), 1],
      ["기한 뒤", undefined, calling([[good, refused("late")]], 0), 0],
      ["거절 아홉", doc, refusals, 0],
    ] as const) {
      const { got, floors, picks } = await assigned(file, act, 60_000);
      expect(got, name).toEqual(plain.got);
      expect(floors[0], name).toBeGreaterThan(0);
      expect(floors[1], name).toBe(floors[0]!);
      // 튄 벽시계가 아니라 하한이 고른 때다.
      expect(picks, name).toEqual(Array.from({ length: written }, () => floors[0]!));
    }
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

describe("계정 바꾸기를 켠 감독", () => {
  const MINUTE = 60_000;
  const REVISIONS: Readonly<Record<string, string>> = { [FIXED.account]: "rev-a", [OTHER.account]: "rev-b" };
  const ON = { accountRecord: true, accountSwitching: true, credentials: { ...supervisor().w.settings.credentials, revisionOf: (name: string) => REVISIONS[name] ?? null } };

  // 그 계정의 실행이 실패했다고 적는다. 실행은 자리를 쥐지 않게 닫는다.
  function limited(ledger: Ledger, account: string, at: number, recheckAt: number): void {
    const { run } = must(ledger.admitRun(worker({ credential: { account, method: "subscription", revision: "cred-1", digest: digest("cred-1") } })));
    must(ledger.recordAccountFailure({ runId: run.runId, cause: "usage_limit_reached", block: { state: "limited", recheckAt }, failedAt: at, now: at }));
    must(ledger.recordStopInstruction({ runId: run.runId, requestId: id(), action: "task_cancel", stopGeneration: 0, now: at }));
  }
  function asked({ opened, wall }: Pick<World, "opened" | "wall">): string {
    const owner = id();
    must(opened!.enqueueInput({ requestId: owner, source: "admin-dm", sourceRef: { ref: `inbox/${owner}`, expiresAt: wall + 3_600_000 }, receivedAt: wall }));
    return owner;
  }
  function ask1(w: World): void {
    const { owner, dedupeKey, role, purpose, sourceRef, inputDigest } = TEST_T1_REQUEST;
    must(w.opened!.enqueueInput({ requestId: owner, source: "admin-dm", sourceRef: { ref: sourceRef, expiresAt: w.wall + 3_600_000 }, receivedAt: w.wall }));
    must(w.opened!.recordToolRequest({ ref: id(), owner, dedupeKey, role, purpose, sourceRef, inputDigest, sessionId: "session-1", callId: id(), now: w.wall }));
  }
  const live = (w: World) => {
    const read = w.opened!.listRuns();
    if (!read.known) throw new Error(read.reason);
    return read.value.filter((run) => run.state !== "not_started").map(({ credential }) => [credential.account, credential.revision]);
  };
  const held = (w: World) => w.events.filter((e) => e.event === "assign_held").map((e) => e.fields.reason);
  async function on(doc: unknown, before: (ledger: Ledger, at: number) => void, over: Partial<World["settings"]> = {}) {
    const s = supervisor(doc, { ...ON, ...over });
    const running = await started(s.w);
    await restored(s.w);
    before(s.w.opened!, s.w.wall);
    return { ...s, running };
  }

  test("한도인 앞 계정을 건너뛰고 다음 계정의 자격 파일과 판으로 배정한다. 같은 장부에서 끈 감독은 고정 계정으로 배정한다", async () => {
    for (const [over, expected, reads] of [[{}, ["acct-b", "rev-b"], ["acct-b"]], [{ accountSwitching: false }, ["acct-a", "rev-a"], ["acct-a"]]] as const) {
      const s = await on(DOC, (ledger, at) => limited(ledger, "acct-a", at, at + 30 * MINUTE), over);
      ask1(s.w);
      await pass(s.w, 1_000);
      expect([live(s.w), [...new Set(s.reads)], held(s.w)]).toEqual([[expected], reads, []] as never);
      expect(s.frames()).toBeGreaterThan(0);
      expect(await s.running.stop()).toBe(0);
    }
  });

  test("끈 감독은 막힌 계정이 장부에 있어도 없을 때와 같다: 보낸 바이트, 기록, 자격 읽기, 실행 줄이 같고 배정이 계정 상태를 읽지 않는다. 켜면 다르다", async () => {
    const signing = supervisor().w.files.get(FILES.signingKey)!;
    const run = async (blocked: boolean, over: Partial<World["settings"]>) => {
      let peeks = 0;
      const s = supervisor(DOC, { credentials: ON.credentials, ...over });
      s.w.files.set(FILES.signingKey, signing);
      let seed = 0;
      s.w.deps = { ...s.w.deps, random: { bytes: (n) => new Uint8Array(n).fill((seed += 1) & 255) } };
      const running = await started(s.w);
      await restored(s.w);
      const ledger = s.w.opened!;
      if (blocked) limited(ledger, "acct-a", s.w.wall, s.w.wall + 30 * MINUTE);
      const peek = ledger.peekAccounts.bind(ledger);
      ledger.peekAccounts = () => (peeks += 1, peek());
      const from = s.w.events.length;
      ask1(s.w);
      await pass(s.w, 1_000);
      const { sent, reads } = s;
      const got = { sent: [...sent], reads: [...reads], runs: live(s.w), peeks, events: s.w.events.slice(from).filter((e) => e.event !== "beat_time") };
      expect(await running.stop()).toBe(0);
      return got;
    };
    const plain = await run(false, {});
    expect([plain.sent.length > 0, plain.runs, plain.peeks]).toEqual([true, [["acct-a", "rev-a"]], 0]);
    expect(await run(true, { accountSwitching: false })).toEqual(plain);
    const switched = await run(true, { accountRecord: true, accountSwitching: true });
    expect([switched.runs, switched.peeks > 0]).toEqual([[["acct-b", "rev-b"]], true]);
  });

  test("모두 막히면 배정하지 않고 까닭 한 줄만 남긴다. 다시 뜬 감독도 적힌 상태로 기다리고, 확인할 때가 되면 앞 계정으로 배정한다", async () => {
    const first = await on(DOC, (ledger, at) => {
      limited(ledger, "acct-a", at, at + MINUTE);
      limited(ledger, "acct-b", at, at + 30 * MINUTE);
    });
    ask1(first.w);
    await pass(first.w, 1_000);
    expect([live(first.w), first.reads, held(first.w)]).toEqual([[], [], ["all_blocked"]]);
    expect(await first.running.stop()).toBe(0);

    const again = supervisor(DOC, { ...ON, ledgerPath: first.w.ledgerPath });
    again.w.wall = first.w.wall;
    const running = await started(again.w);
    await restored(again.w);
    await pass(again.w, 1_000);
    expect([live(again.w), held(again.w)]).toEqual([[], ["all_blocked"]]);
    again.w.wall += MINUTE;
    await pass(again.w, 1_000);
    expect(live(again.w)).toEqual([["acct-a", "rev-a"]]);
    expect(await running.stop()).toBe(0);
  });

  // 보관소를 꺼내 쥔 감독. ledgerPath를 주면 앞의 감독이 쓰던 장부를 잇는다.
  async function diagnosing(over: Partial<World["settings"]> = {}, wall?: number, body = false) {
    const s = supervisor(DOC, { ...ON, ...over }, body);
    if (wall !== undefined) s.w.wall = wall;
    let backend: ResultBackend | null = null;
    const { createResultBackend } = s.w.deps;
    s.w.deps = { ...s.w.deps, createResultBackend: (options) => {
      const made = createResultBackend(options);
      if (made.status === "ok") backend = made.backend;
      return made;
    } };
    const running = await started(s.w);
    await restored(s.w);
    // 고정 계정으로 돈 진단이 그 까닭으로 끝나고 결과까지 받았다. 확정은 다음 박자가 한다.
    // receive가 거짓이면 결과를 받은 것은 앞의 감독이다: 판정은 결과 파일에만 있다.
    const ends = (cause: Parameters<typeof failureItem>[0]["cause"], receive = true): void => {
      const ledger = s.w.opened!;
      const now = s.w.wall;
      const owner = asked(s.w);
      const { run } = must(ledger.admitRun(worker({ inputRequestId: owner, executorId: "executor/diagnosis/0/store-a", credential: { ...FIXED, revision: "rev-a", digest: digest("cred") }, now, deadlineAt: now + 600_000 })));
      const { runId } = run;
      const requestId = id();
      must(ledger.startRun({ runId, requestId, stopGeneration: 0, now }));
      must(ledger.applyReceipt({ action: "receipt_accepted", instruction: "task_start", receiptId: id(), runId, instructionRequestId: requestId, bodyDigest: digest("accepted"), now }, from(run)));
      must(ledger.applyReceipt({ action: "receipt_stopped", receiptId: id(), runId, exit: "completed", bodyDigest: digest("stopped"), now }, from(run)));
      const result: Result = { role: "diagnosis", outcome: "failed", summary: "모델이 답하지 못했다", items: [failureItem({ cause, opensAt: null })!], refs: [] };
      const stored = storeResult(backend!, { runId, owner, digest: resultDigest(result), body: resultBody(result), now });
      if (stored.status !== "stored") throw new Error(stored.status);
      must(ledger.recordReport({ reportId: id(), action: "report_result", runId, bodyDigest: digest("report"), storedRef: stored.ref, resultDigest: resultDigest(result), signal: null, now }, from(run)));
      if (receive) s.w.captured.lines!.ports.results.onStored?.(runId, resultDigest(result), result);
    };
    // 계정 쓰기 한 번을 실패시키고, 그 직후에 then을 한다.
    const failOnce = (then: (runId: string) => void): void => {
      const ledger = s.w.opened!;
      const record = ledger.recordAccountFailure.bind(ledger);
      ledger.recordAccountFailure = ({ runId }) => {
        ledger.recordAccountFailure = record;
        then(runId);
        return { ok: false, reason: "ledger_unwritable" };
      };
    };
    return { ...s, running, ends, failOnce, files: () => backend! };
  }

  test("한도로 끝난 결과가 확정된 바로 그 박자에는 배정하지 않고, 그 한도를 적은 다음 박자에 다음 계정으로 배정한다. 적다가 몇 번 실패해도 적힐 때까지 기다린다", async () => {
    for (const faults of [0, 3]) {
      const s = await diagnosing();
      const ledger = s.w.opened!;
      const record = ledger.recordAccountFailure.bind(ledger);
      let left = faults;
      ledger.recordAccountFailure = (...args) => (left > 0 ? (left -= 1, { ok: false, reason: "ledger_unwritable" }) : record(...args));
      s.ends("usage_limit_reached");
      ask1(s.w);
      await pass(s.w, 1_000);
      expect([faults, left, live(s.w), held(s.w)]).toEqual([faults, 0, [["acct-a", "rev-a"], ["acct-b", "rev-b"]], ["failure_unrecorded"]]);
      expect(await s.running.stop()).toBe(0);
    }
  });

  test("시작 기한이 지난 채 줄에 남은 확인 실행은 자리를 쥐지 않는다: 새 부탁이 그 계정의 확인을 맡아 배정된다", async () => {
    let stale = "";
    const s = await on(DOC, (ledger, at) => {
      limited(ledger, "acct-a", at, at + MINUTE);
      const credential = { ...FIXED, revision: "rev-old", digest: digest("cred") };
      stale = must(ledger.admitRun(worker({ inputRequestId: asked({ opened: ledger, wall: at }), credential, now: at, deadlineAt: at + 2 * MINUTE }))).run.runId;
    });
    s.w.wall += 3 * MINUTE;
    ask1(s.w);
    await pass(s.w, 1_000);
    expect([live(s.w), held(s.w)]).toEqual([[["acct-a", "rev-old"], ["acct-a", "rev-a"]], []]);
    expect(s.w.opened!.getRun(stale)).toMatchObject({ value: { state: "queued" } });
    expect(await s.running.stop()).toBe(0);
  });

  test("다시 뜨며 시계가 물러난 뒤의 거절은 그전에 고른 계정이 넘지 못한다. 고른 때가 지나도 기다리고, 관리자가 새로 고르면 나간다", async () => {
    const first = await on(DOC, () => {});
    const picked = first.w.wall;
    must(first.w.opened!.setAccountPick({ seat: "diagnosis", account: "acct-b", method: "subscription", pickedAt: picked, until: picked + 60 * MINUTE, now: picked }));
    expect(await first.running.stop()).toBe(0);

    const s = await diagnosing({ ledgerPath: first.w.ledgerPath }, picked - 2 * MINUTE);
    s.ends("access_policy");
    await pass(s.w, 1_000);
    s.w.wall = picked + MINUTE;
    ask1(s.w);
    await pass(s.w, 1_000);
    expect([live(s.w), held(s.w)]).toEqual([[["acct-a", "rev-a"]], ["account_waiting"]]);
    const d = door(s.running);
    try {
      expect(await d.run("account-use", "acct-b", "subscription", "diagnosis")).toMatchObject({ code: 0, out: { effect: "used" } });
    } finally {
      d.stop();
    }
    await pass(s.w, 1_000);
    expect(live(s.w)).toEqual([["acct-a", "rev-a"], ["acct-b", "rev-b"]]);
    expect(await s.running.stop()).toBe(0);
  });

  // 거절을 적다가 한 번 실패한 뒤, 관리자가 새로 고르기 전에는 거절당한 계정도 다음 계정도 나가지 않아야 한다.
  async function keepsWaiting(s: Awaited<ReturnType<typeof diagnosing>>): Promise<void> {
    await pass(s.w, 1_000);
    ask1(s.w);
    await pass(s.w, 1_000);
    // cred-1은 앞 감독의 장부를 꾸민 실행이다.
    expect([live(s.w).filter(([, revision]) => revision !== "cred-1"), held(s.w)]).toEqual([[["acct-a", "rev-a"]], ["account_waiting"]]);
    expect(await s.running.stop()).toBe(0);
  }

  test("거절을 다시 적는 사이에 시계가 옛 해제와 옛 선택의 때를 지나도 그 거절은 남는다", async () => {
    // 앞 감독의 시계가 앞서 있는 동안 관리자가 a의 대기를 풀고 b를 골랐다.
    const first = await on(DOC, () => {});
    const freed = first.w.wall;
    failed(first.w.opened!, FIXED, "diagnosis", freed - MINUTE);
    must(first.w.opened!.releaseAccountWait({ ...FIXED, seat: "diagnosis", now: freed }));
    must(first.w.opened!.setAccountPick({ seat: "diagnosis", ...OTHER, pickedAt: freed + 5_000, until: freed + 60 * MINUTE, now: freed + 5_000 }));
    expect(await first.running.stop()).toBe(0);
    const s = await diagnosing({ ledgerPath: first.w.ledgerPath }, freed - 30_000);
    s.failOnce(() => void (s.w.wall = freed + 6_000));
    s.ends("access_policy");
    await keepsWaiting(s);
  });

  test("결과 파일에서 읽은 거절은 다시 적는 사이에 그 파일이 지워져도 남는다", async () => {
    const s = await diagnosing();
    const erased: string[] = [];
    s.failOnce((runId) => {
      const run = s.w.opened!.settledResult(runId);
      if (!run.known || run.value === null) return;
      const key = run.value.storedRef.replace("results/", "result/");
      erased.push(s.files().remove(key).status, s.files().read(key).status);
    });
    s.ends("access_policy", false);
    await keepsWaiting(s);
    expect(erased).toEqual(["removed", "absent"]);
  });

  test("계정 상태를 읽지 못하는 동안은 고정 계정으로도 배정하지 않는다. 읽히면 배정한다", async () => {
    const s = await on(DOC, () => {});
    const ledger = s.w.opened!;
    const peek = ledger.peekAccounts.bind(ledger);
    ledger.peekAccounts = () => ({ known: false, reason: "ledger_unreadable" }) as never;
    ask1(s.w);
    await pass(s.w, 1_000);
    expect([live(s.w), held(s.w)]).toEqual([[], ["accounts_unread"]]);
    ledger.peekAccounts = peek;
    await pass(s.w, 1_000);
    expect(live(s.w)).toEqual([["acct-a", "rev-a"]]);
    expect(await s.running.stop()).toBe(0);
  });

  test("관리자가 고른 계정으로 배정한다. 답의 switching은 본체와 진단이 true이고, 중계의 자격을 쓰는 역할은 false다. 목록의 역할 줄도 같다", async () => {
    const doc = { ...DOC, orders: { ...DOC.orders, isolated_reader: { subscriptions: ["acct-a", "acct-b"] } } };
    const s = await on(doc, () => {});
    const d = door(s.running);
    try {
      for (const [seat, switching] of [["diagnosis", true], ["orchestrator", true], ["isolated_reader", false]] as const) {
        expect(await d.run("account-use", "acct-b", "subscription", seat), seat).toMatchObject({ code: 0, out: { outcome: "picked", switching } });
      }
      expect(await d.run("account-auto", "orchestrator")).toMatchObject({ code: 0, out: { switching: true } });
      const seats = (await d.run("accounts")).out!.seats as { seat: string; switching: boolean }[];
      expect(seats.map((row) => [row.seat, row.switching])).toEqual([["orchestrator", true], ["diagnosis", true], ["isolated_reader", false], ["code_author", false], ["pr_review", false]]);
    } finally {
      d.stop();
    }
    ask1(s.w);
    await pass(s.w, 1_000);
    expect(live(s.w)).toEqual([["acct-b", "rev-b"]]);
    expect(await s.running.stop()).toBe(0);
  });

  // 본체의 새 세션을 여는 증거를 적고 박자를 돌린다. 세션 박자의 결과와 접수의 입력을 낸다.
  async function opening(over: Partial<World["settings"]>, before: (ledger: Ledger, at: number) => void) {
    const s = supervisor(DOC, over, true);
    const running = await started(s.w);
    await restored(s.w);
    const ledger = s.w.opened!;
    before(ledger, s.w.wall);
    const admitted: { kind: string; credential: { account: string; revision: string } }[] = [];
    const admitRun = ledger.admitRun.bind(ledger);
    ledger.admitRun = (input) => (admitted.push(input), admitRun(input));
    let peeks = 0;
    const peek = ledger.peekAccounts.bind(ledger);
    ledger.peekAccounts = () => (peeks += 1, peek());
    const opens = () => must(ledger.applyRuleCheck({ ...ruleCheckInput(digest(`marker:${id()}`), id()), checkedAt: s.w.wall, now: s.w.wall }, { sender: BODY_EXECUTOR }));
    const beats = () => s.w.events.filter((e) => e.event === "session_beat").map((e) => e.fields);
    return { ...s, running, admitted, peeks: () => peeks, opens, beats };
  }

  test("본체의 새 세션도 장부의 상태로 고른 계정의 자격과 판으로 열린다. 끈 감독은 계정 상태를 읽지 않고 고정 계정으로 연다", async () => {
    const off = { credentials: ON.credentials };
    for (const [over, expected] of [[ON, ["acct-b", "rev-b"]], [off, ["acct-a", "rev-a"]], [{ ...off, accountRecord: true }, ["acct-a", "rev-a"]]] as const) {
      const s = await opening(over, (ledger, at) => limited(ledger, "acct-a", at, at + 30 * MINUTE));
      s.opens();
      await pass(s.w, 1_000);
      expect(s.admitted.map((input) => [input.kind, input.credential.account, input.credential.revision])).toEqual([["session", ...expected]]);
      expect([[...new Set(s.reads)], s.peeks() > 0]).toEqual([[expected[0]], over === ON]);
      expect(s.beats()).toContainEqual({ kind: "sent" });
      expect(await s.running.stop()).toBe(0);
    }
  });

  test("받은 실패를 장부에 적기 전에는 본체의 세션도 열지 않고, 적은 뒤 다음 계정으로 연다", async () => {
    const s = await diagnosing({}, undefined, true);
    const ledger = s.w.opened!;
    const record = ledger.recordAccountFailure.bind(ledger);
    ledger.recordAccountFailure = () => ({ ok: false, reason: "ledger_unwritable" });
    s.ends("usage_limit_reached");
    const opens = { ...ruleCheckInput(digest("marker"), id()), checkedAt: s.w.wall, now: s.w.wall };
    must(ledger.applyRuleCheck(opens, { sender: BODY_EXECUTOR }));
    await pass(s.w, 1_000);
    const last = () => s.w.events.filter((e) => e.event === "session_beat").at(-1)!.fields;
    expect([live(s.w), last()]).toEqual([[["acct-a", "rev-a"]], { kind: "held", reason: "failure_unrecorded" }]);
    ledger.recordAccountFailure = record;
    await pass(s.w, 1_000);
    expect(live(s.w)).toEqual([["acct-a", "rev-a"], ["acct-b", "rev-b"]]);
    expect(await s.running.stop()).toBe(0);
  });

  test("앞의 감독이 받은 로그인 실패도 같은 박자의 본체와 진단이 계정을 고르기 전에 안다: 잠긴 계정으로는 한 번도 나가지 않는다", async () => {
    const s = await diagnosing({}, undefined, true);
    const ledger = s.w.opened!;
    s.ends("subscription_auth_failed", false);
    must(ledger.applyRuleCheck({ ...ruleCheckInput(digest("marker"), id()), checkedAt: s.w.wall, now: s.w.wall }, { sender: BODY_EXECUTOR }));
    const from = s.w.events.length;
    await pass(s.w, 1_000);
    const beats = s.w.events.slice(from).filter((e) => e.event === "session_beat").map((e) => e.fields);
    expect(beats[0]).toEqual({ kind: "held", reason: "failure_unrecorded" });
    expect(beats).toContainEqual({ kind: "sent" });
    // 앞의 것은 앞의 감독이 돌린 진단이다.
    expect(live(s.w)).toEqual([["acct-a", "rev-a"], ["acct-b", "rev-b"]]);
    expect(await s.running.stop()).toBe(0);
  });

  test("세션의 자격 값을 보내기 앞에 잠금을 보는 것은 계정을 고르는 감독뿐이다", async () => {
    const off = { credentials: ON.credentials };
    for (const [over, wired] of [[ON, true], [off, false], [{ ...off, accountRecord: true }, false]] as const) {
      const s = await opening(over, () => {});
      expect(s.w.captured.issuance!.ports.sessionAccount !== undefined).toBe(wired);
      expect(await s.running.stop()).toBe(0);
    }
  });

  test("모두 막힌 동안 본체의 세션을 열지 않고 session_beat에 까닭을 남기며, 확인할 때가 되면 연다", async () => {
    const s = await opening(ON, (ledger, at) => {
      limited(ledger, "acct-a", at, at + MINUTE);
      limited(ledger, "acct-b", at, at + 30 * MINUTE);
    });
    // 규칙 확인이 아직 없어도 계정의 까닭이 먼저 보인다.
    await pass(s.w, 1_000);
    expect(s.beats().at(-1)).toEqual({ kind: "held", reason: "all_blocked" });
    s.opens();
    await pass(s.w, 1_000);
    expect([s.admitted, s.reads, s.beats().at(-1)]).toEqual([[], [], { kind: "held", reason: "all_blocked" }]);
    s.w.wall += MINUTE;
    await pass(s.w, 1_000);
    expect(s.admitted.map((input) => input.credential.account)).toEqual(["acct-a"]);
    expect(await s.running.stop()).toBe(0);
  });

  test("풀리는 시각을 모르는 앞 계정으로는 하루 교체의 경계 뒤 첫 세션에서만 돌아간다", async () => {
    for (const [ago, expected] of [[0, "acct-b"], [1, "acct-a"]] as const) {
      const s = await opening(ON, (ledger, at) => {
        const boundary = rotationBoundaryAt(at);
        limited(ledger, "acct-a", at - 30 * MINUTE, at);
        const { run } = must(ledger.admitRun(session({ credential: { ...OTHER, revision: "rev-b", digest: digest("rev-b") } })));
        must(ledger.recordStopInstruction({ runId: run.runId, requestId: id(), action: "session_stop", stopGeneration: 0, now: at, reason: "daily_rotation" }));
        // 시작했다가 끝난 세션 하나로 보이게 한다. 시작한 때만 경계의 앞뒤로 옮긴다.
        const listRuns = ledger.listRuns.bind(ledger);
        ledger.listRuns = () => {
          const read = listRuns();
          return read.known ? { known: true, value: read.value.map((row) => (row.runId === run.runId ? { ...row, state: "finalized" } : row)) } : read;
        };
        const peekAccountRun = ledger.peekAccountRun.bind(ledger);
        ledger.peekAccountRun = (runId) => {
          const read = peekAccountRun(runId);
          return read.known && read.value !== null && runId === run.runId ? { known: true, value: { ...read.value, startedAt: boundary - ago } } : read;
        };
      });
      s.opens();
      await pass(s.w, 1_000);
      expect([ago, s.admitted.map((input) => input.credential.account)]).toEqual([ago, [expected]]);
      expect(await s.running.stop()).toBe(0);
    }
  });

  test("적기를 켜지 않았거나, 후보의 판이 없거나, 켜진 후보가 없으면 재료를 읽기 전에 91이다", async () => {
    const cases: [unknown, Partial<World["settings"]>, string][] = [
      [DOC, { accountRecord: false }, "record_off"],
      [DOC, { credentials: { ...ON.credentials, revisionOf: (name: string) => (name === "acct-a" ? "rev-a" : null) } }, "diagnosis:revision_missing"],
      [{ ...DOC, orders: { orchestrator: DOC.orders.orchestrator } }, {}, "diagnosis:no_candidate"],
      [{ ...DOC, accounts: DOC.accounts.map((row) => ({ ...row, enabled: row.name === FIXED.account })), orders: { ...DOC.orders, orchestrator: { subscriptions: [OTHER.account] } } }, {}, "orchestrator:no_candidate"],
    ];
    for (const [doc, over, reason] of cases) {
      const { w } = supervisor(doc, { ...ON, ...over });
      expect(await w.boot(), reason).toEqual({ ok: false, step: "config", code: 91, reason: `accountSwitching:${reason}` });
      expect([w.trace.filter((line) => line.startsWith("read:") && line !== `read:${REGISTRY}`), w.fake.starts]).toEqual([[], 0]);
    }
  });
});
