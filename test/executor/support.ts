// 실행기 시험이 함께 쓰는 도구: 시험 중에 만드는 키, 감독 쪽 봉투, 가짜 연결·정리·폴더·자격, 시계.
// 키와 자격 값은 시험이 돌 때마다 새로 만든다(저장소에 두지 않는다).
import { test as bunTest } from "bun:test";
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type Action, type Bodies, type Envelope, limits, sealEnvelope, type SealInput } from "../../src/contract/v1/index.ts";
import type { ProcessCleanup } from "../../src/executor/containment.ts";
import { type ArtifactSpool, createArtifactSpool } from "../../src/executor/artifact-spool.ts";
import type { BriefSource } from "../../src/executor/brief-inbox.ts";
import type { BundleSource } from "../../src/executor/bundle-inbox.ts";
import { bunLauncher, type Launcher, type LaunchOutcome, type SpawnedChild } from "../../src/executor/launcher.ts";
import { REPLY_WAIT_MS } from "../../src/executor/reply-wait.ts";
import { type Connection, ExecutorLink, type Transport } from "../../src/executor/link.ts";
import type { CredentialSource, RoleProfile } from "../../src/executor/profile.ts";
import { RemoteAgent, type RemoteAgentRuntime } from "../../src/executor/remote-agent.ts";
import { ExecutorStore, type StoreIo } from "../../src/executor/store.ts";
import { type RunSpace, WorkerExecutor } from "../../src/executor/worker.ts";
import { FakeAgent, realTimers } from "./fake-agent.ts";

// rig가 작업자에 줄 띄우기·정리 구현. remote-*.test.ts가 같은 시험 파일을 원격 구현(RemoteAgent + 가짜 대리)으로 다시 돌릴 때 켠다.
// 원격일 때도 시험이 보는 r.launcher·r.cleanup·r.space는 같은 가짜이고, 가짜 대리가 링크 건너편에서 그것을 부른다.
// remote는 시험이 도는 동안, registeringRemote는 감싸는 파일이 시험 파일을 다시 import하는 동안만 참이다.
export const implementation = { remote: false, registeringRemote: false };

const EXIT_BEFORE_DRAIN =
  "가짜 launcher가 stdout을 다 읽기 전에 exited 훅을 부른다. 링크에는 그 말이 없어 원격 구현은 exited 메시지를 받은 때에야 끝을 안다(완료가 아닌 쪽으로 기운다, remote-agent.test.ts가 본다)";
// 원격 구현으로 다시 돌릴 때 등록하지 않는 시험과 그 까닭. 모두 시험의 가짜 launcher가 링크로 옮길 수 없는 동작을 전제한다.
export const DIRECT_ONLY: ReadonlyMap<string, string> = new Map([
  ["R11 제때 끝난 프로그램은 stdout을 읽는 사이 임대 시각이 지나도 completed다(뒤의 정리·계수는 계속한다)", EXIT_BEFORE_DRAIN],
  ["R11 끝난 프로그램의 임대는 늘지 않는다", EXIT_BEFORE_DRAIN],
  ["F10 nonce 장애가 이미 정상 종료한 프로그램의 결과를 실패로 바꾸지 않는다", EXIT_BEFORE_DRAIN],
  [
    "R16 깊이 상한을 넘는 결과는 고정 실패 결과가 되고 이미 확인한 종료 증거·상태를 뒤집지 않는다",
    "가짜 launcher가 outputBytes(64KiB)를 넘는 stdout을 그대로 돌려준다. 원격 구현은 그 출력을 받지 않고 잠근다(output_over_limit, remote-agent.test.ts가 본다)",
  ],
]);
// 원격으로 다시 import할 때 등록하지 않은 시험 이름. 감싸는 파일이 이 목록을 대조한다.
export const unregisteredRemote: string[] = [];

// hardening·evidence 시험이 bun:test의 test 대신 쓴다. 직접 실행에서는 그대로 등록하고, 원격으로 다시 import할 때만 DIRECT_ONLY를 뺀다.
export function test(name: string, fn: () => void | Promise<void>, timeout?: number): void {
  if (implementation.registeringRemote && DIRECT_ONLY.has(name)) {
    unregisteredRemote.push(name);
    return;
  }
  bunTest(name, fn, timeout);
}

export const FAKE_ROLE = fileURLToPath(new URL("./fake-role.ts", import.meta.url));
export const T0 = 1_800_000_000_000;
// rig의 기본 파드 UID. 같은 폴더를 다시 여는 시험(make({ dir }))은 따로 주지 않으면 같은 파드에서 다시 뜬 기동이다.
export const POD_UID = "0f0f0f0f-0000-4000-8000-000000000001";
export const sha256 = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex");

export const supervisorKeys = generateKeyPairSync("ed25519");
export const executorKeys = generateKeyPairSync("ed25519");

export function scratch(prefix = "olive-executor-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export class Clock {
  constructor(public t = T0) {}
  now = () => this.t;
  advance(ms: number) {
    this.t += ms;
  }
}

// 감독이 낸 봉투. 기본은 지금 시각의 발급, 실행 세대 1.
export function fromSupervisor<A extends Action>(
  clock: Clock,
  recipient: string,
  action: A,
  body: Bodies[A],
  header: { stop_generation: number; run_generation?: number; issued_at?: number; request_id?: string },
): Envelope {
  const input: SealInput<A> = {
    sender: "supervisor",
    recipient,
    action,
    request_id: header.request_id ?? randomUUID(),
    stop_generation: header.stop_generation,
    run_generation: header.run_generation ?? 0,
    issued_at: header.issued_at ?? clock.now(),
    nonce: randomBytes(16).toString("hex"),
    body,
  };
  return sealEnvelope(input, supervisorKeys.privateKey);
}

export class FakeTransport implements Transport {
  sent: Envelope[] = [];
  // 봉투와 봉투 아닌 틀을 실은 차례대로 둔다.
  wire: (Envelope | Uint8Array)[] = [];
  closed = false;
  unsent = () => 0;
  send(envelope: Envelope) {
    if (this.closed) throw new Error("closed");
    this.sent.push(envelope);
    this.wire.push(envelope);
  }
  sendValue(frame: Uint8Array) {
    if (this.closed) throw new Error("closed");
    this.wire.push(frame);
  }
  close() {
    this.closed = true;
  }
  actions() {
    return this.sent.map((envelope) => envelope.header.action);
  }
  of<A extends Action>(action: A): (Envelope & { body: Bodies[A] })[] {
    return this.sent.filter((envelope) => envelope.header.action === action) as (Envelope & { body: Bodies[A] })[];
  }
}

// 가짜 정리. survivors가 돌려줄 값을 시험이 정한다. terminate는 시험이 띄운 자식을 그 자식의 핸들로만 끝낸다.
// 숫자 PID로 보내지 않는다: 끝나 회수된 자식의 번호는 이 머신의 무관한 프로세스가 다시 받을 수 있다.
// 끝난 자식은 등록에서 빠지고(recordingLauncher), 핸들도 끝난 자식에는 보내지 않는다(launcher.ts).
export class FakeCleanup implements ProcessCleanup {
  remaining: number | null = 0;
  // survivors가 던지게 하는 자리(세는 쪽의 실패).
  survivorsError: Error | null = null;
  terminations = 0;
  survivorChecks = 0;
  // 살아 있다고 아는 자식과 끝나서 등록에서 뺀 자식.
  readonly children = new Set<SpawnedChild>();
  readonly exitedChildren = new Set<SpawnedChild>();
  // 신호를 보낸 자식(끝난 자식이 여기 있으면 안 된다).
  readonly signalled: SpawnedChild[] = [];
  // 정리가 걸린 경우: 신호가 닿지 않고(inert) terminate가 돌아오지 않는다(hold).
  inert = false;
  hold: Promise<void> | undefined;
  async terminate() {
    this.terminations++;
    if (!this.inert) {
      for (const child of this.children) {
        this.signalled.push(child);
        child.signal("SIGKILL");
      }
    }
    await this.hold;
  }
  async survivors() {
    this.survivorChecks++;
    if (this.survivorsError !== null) throw this.survivorsError;
    return this.remaining;
  }
  busy() {
    return false;
  }
}

export class FakeSpace implements RunSpace {
  prepared: string[] = [];
  cleaned: string[] = [];
  cleanResult = true;
  before: (() => void | Promise<void>) | undefined;
  // 지우기가 돌아오기 전에 시험이 끼어드는 자리(정리 중 경합).
  cleanGate: Promise<void> | undefined;
  signals: AbortSignal[] = [];
  async prepare(runId: string, signal?: AbortSignal) {
    this.prepared.push(runId);
    if (signal) this.signals.push(signal);
    await this.before?.();
  }
  async clean(runId: string) {
    this.cleaned.push(runId);
    await this.cleanGate;
    return this.cleanResult;
  }
}

export class FakeCredentials implements CredentialSource {
  values = new Map<string, Uint8Array>();
  calls: { runId: string; digest: string }[] = [];
  signals: AbortSignal[] = [];
  // 내어 준 배열. 작업자가 쓴 뒤 0으로 채우므로 시험이 쥔 원본(values) 대신 사본을 내어 준다.
  handed: Uint8Array[] = [];
  forgotten: string[] = [];
  // 값을 내어 주기 전에 시험이 끼어드는 자리(준비 중 경합).
  before: (() => void | Promise<void>) | undefined;
  async take(runId: string, digest: string, signal?: AbortSignal) {
    this.calls.push({ runId, digest });
    if (signal) this.signals.push(signal);
    await this.before?.();
    const value = this.values.get(runId);
    if (value === undefined) return null;
    const copy = new Uint8Array(value);
    this.handed.push(copy);
    return copy;
  }
  forget(runId: string) {
    this.forgotten.push(runId);
  }
}

// 시험이 여닫는 문. open 전까지 기다리게 한다.
export function gate(): { wait: Promise<void>; open: () => void } {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => (open = resolve));
  return { wait, open };
}

export const pause = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

// 고정 장벽: 들어왔음을 entered로 알리고 open까지 세운다. 순서를 시간이 아니라 실제 진입으로 만든다.
export interface Barrier {
  entered: Promise<void>;
  open: () => void;
  pass: () => Promise<void>;
}
export function barrier(): Barrier {
  let enter!: () => void;
  const entered = new Promise<void>((resolve) => (enter = resolve));
  const door = gate();
  return {
    entered,
    open: door.open,
    pass: async () => {
      enter();
      await door.wait;
    },
  };
}

// 그 실행의 물리적 정리 예약이 풀리는 순간을 잡는다. 백엔드를 끝내는 문을 열기 전에 건다.
// 해제가 늦거나 오지 않으면 이 Promise도 늦거나 오지 않으므로, 이벤트 루프 한 바퀴의 양보와 달리 해제의 시점 자체를 기다린다.
export function reservationFreed(worker: WorkerExecutor, runId: string): Promise<void> {
  const reclaiming = (worker as unknown as { reclaiming: Map<string, Promise<void>> }).reclaiming;
  const freed = gate();
  const remove = reclaiming.delete.bind(reclaiming);
  reclaiming.delete = (key) => {
    const removed = remove(key);
    if (removed && key === runId) freed.open();
    return removed;
  };
  return freed.wait;
}

type WriteMatch = (path: string, data: string) => boolean;
// 어느 파일 쓰기인지 고르는 조건.
export const outboxWrite = (action: string): WriteMatch => (path, data) => path.includes("/outbox/") && (JSON.parse(data) as { action?: string }).action === action;
export const runWrite = (...states: string[]): WriteMatch => (path, data) => path.includes("/runs/") && (states.length === 0 || states.includes((JSON.parse(data) as { state?: string }).state ?? ""));
export const stopWrite: WriteMatch = (path) => path.endsWith("stop-generation.json");
export const cancelReceiptWrite: WriteMatch = (path, data) => path.includes("/outbox/") && (JSON.parse(data) as { body?: { instruction?: string } }).body?.instruction === "task_cancel";

// 실제 파일에 쓰되, 고른 쓰기만 실패시키거나 장벽에 세우는 저장 장치.
export function scriptedIo() {
  const failing = new Set<WriteMatch>();
  const onceFailing = new Set<WriteMatch>();
  const holds = new Map<WriteMatch, Barrier>();
  const markers = { failing: false, gate: undefined as Barrier | undefined };
  const io: Partial<StoreIo> = {
    writeDurable: async (path, data) => {
      for (const [match, hold] of holds) if (match(path, data)) await hold.pass();
      for (const match of failing) if (match(path, data)) throw Object.assign(new Error("disk"), { code: "EIO" });
      for (const match of onceFailing) {
        if (!match(path, data)) continue;
        onceFailing.delete(match);
        throw Object.assign(new Error("disk"), { code: "EIO" });
      }
      await writeFile(path, data);
    },
    createMarker: async (path) => {
      await markers.gate?.pass();
      if (markers.failing) throw Object.assign(new Error("disk"), { code: "ENOSPC" });
      await writeFile(path, "", { flag: "wx" });
    },
  };
  return {
    io,
    markers,
    fail: (match: WriteMatch) => {
      failing.add(match);
      return () => void failing.delete(match);
    },
    // 고른 쓰기를 처음 한 번만 실패시킨다.
    failOnce: (match: WriteMatch) => void onceFailing.add(match),
    hold: (match: WriteMatch) => {
      const hold = barrier();
      holds.set(match, hold);
      return hold;
    },
  };
}

// 파일에 실제로 적힌 실행 기록과 사건(다시 열기 전에 디스크를 그대로 본다).
export function onDiskRun(dir: string, runId: string): { state: string; last_receipt_id: string | null } {
  return JSON.parse(readFileSync(join(dir, "runs", `${runId}.json`), "utf8")) as { state: string; last_receipt_id: string | null };
}
export function onDiskEvents(dir: string, runId: string): { id: string; action: string; body: Record<string, unknown> }[] {
  return readdirSync(join(dir, "outbox"))
    .filter((name) => name.endsWith(".json"))
    .map((name) => JSON.parse(readFileSync(join(dir, "outbox", name), "utf8")) as { id: string; action: string; run_id: string; body: Record<string, unknown> })
    .filter((entry) => entry.run_id === runId);
}

// bunLauncher를 감싸 띄운 자식의 핸들을 정리 가짜에 알리고, 끝나면 등록에서 뺀다.
export function recordingLauncher(cleanup: FakeCleanup): Launcher & { spawned: number; onSpawned: (() => void) | undefined } {
  const launcher = {
    spawned: 0,
    // 자식이 생긴 직후 시험이 끼어드는 자리(예: 시계를 임대 뒤로 옮긴다).
    onSpawned: undefined as (() => void) | undefined,
    // 자식이 실제로 끝났을 때만 등록에서 뺀다(끝을 기다리다 포기한 자식은 계속 핸들로 끝낼 수 있어야 한다).
    run: (plan, signal, hooks) =>
      bunLauncher.run(plan, signal, {
        ...hooks,
        spawned: (child) => {
          launcher.spawned++;
          cleanup.children.add(child);
          void child.exited.then(() => {
            cleanup.children.delete(child);
            cleanup.exitedChildren.add(child);
          });
          hooks.spawned(child);
          launcher.onSpawned?.();
        },
      }),
  } satisfies Launcher & { spawned: number; onSpawned: (() => void) | undefined };
  return launcher;
}

export function fakeProfile(mode: string, cwd: string, extraEnv: Record<string, string> = {}, role: RoleProfile["role"] = "diagnosis"): RoleProfile {
  return {
    role,
    revision: "diagnosis-r1",
    program: process.execPath,
    argv: [FAKE_ROLE, mode, role],
    cwd,
    env: { LANG: "C.UTF-8", OLIVE_ROLE: "diagnosis", ...extraEnv },
    credentialEnv: "OLIVE_CREDENTIAL",
  };
}

export interface Rig {
  clock: Clock;
  dir: string;
  cwd: string;
  store: ExecutorStore;
  worker: WorkerExecutor;
  link: ExecutorLink;
  cleanup: FakeCleanup;
  space: FakeSpace;
  credentials: FakeCredentials;
  launcher: Launcher & { spawned: number; onSpawned: (() => void) | undefined };
  transport: FakeTransport;
  connection: Connection;
  challenge: string;
  // 원격 구현일 때만 있다.
  remote?: RemoteAgent;
}

export interface RigOptions {
  mode?: string;
  dir?: string;
  clock?: Clock;
  io?: Partial<StoreIo>;
  // 저장소의 단조 시계(기본은 실제 단조 시계).
  elapsed?: () => number;
  connect?: boolean;
  // 맞춤 답의 정지 세대. null이면 맞추지 않는다(연결만 연다).
  syncTo?: number | null;
  extraEnv?: Record<string, string>;
  exitWaitMs?: number;
  stopWriteWaitMs?: number;
  // 이 기동의 파드 UID(기본 POD_UID)와 worker의 기록 줄.
  podUid?: string;
  log?: (line: string) => void;
  // 주면 프로필이 질문을 stdin으로 받는 역할이 된다.
  briefs?: BriefSource;
  briefWaitMs?: number;
  // 주면 프로필이 변경 묶음을 파일로 받는 역할이 된다(briefs와 함께, role은 pr_review).
  bundles?: BundleSource;
  bundleWaitMs?: number;
  // 묶음 우편함을 준 프로필의 inputFile. 없으면 "bundle"이다.
  inputFile?: RoleProfile["inputFile"];
  role?: RoleProfile["role"];
  // 역할이 낸 것으로 칠 결과 묶음(또는 받지 못한 까닭). 띄우기의 결과에 끼워 넣는다. 원격이면 가짜 대리가 이것을 링크로 올린다.
  artifact?: LaunchOutcome["artifact"];
  // 결과 묶음을 나르는 프로필로 띄운다. spool은 원본 자리의 실패를 넣는 자리다.
  carries?: boolean;
  spool?: ArtifactSpool;
  // 원격 구현을 쓰고 대리 자리를 시험이 정한다(주지 않으면 implementation.remote일 때 FakeAgent).
  // runtime을 주면 원격 구현의 타이머·단조 시계를 시험이 정한다(주지 않으면 실제 타이머와 performance.now).
  // artifact를 주면 프로필과 상관없이 원격이 묶음을 청할지를 정한다(묶음을 청할 줄 모르는 앞 판의 제어).
  remote?: { attach?: (remote: RemoteAgent) => void; inheritedUnverified?: boolean; runtime?: RemoteAgentRuntime; artifact?: boolean };
}

export async function rig(options: RigOptions = {}): Promise<Rig> {
  const clock = options.clock ?? new Clock();
  const dir = options.dir ?? scratch();
  const cwd = scratch("olive-role-cwd-");
  const store = await ExecutorStore.open(dir, { now: clock.now, elapsed: options.elapsed, io: options.io });
  const cleanup = new FakeCleanup();
  const space = new FakeSpace();
  const credentials = new FakeCredentials();
  const launcher = recordingLauncher(cleanup);
  const { artifact } = options;
  const producing: Launcher = artifact === undefined ? launcher : { run: async (plan, signal, hooks) => ({ ...(await launcher.run(plan, signal, hooks)), artifact }) };
  let parts: { cleanup: ProcessCleanup; space: RunSpace; launcher: Launcher } = { cleanup, space, launcher: producing };
  let remote: RemoteAgent | undefined;
  if (implementation.remote || options.remote !== undefined) {
    // 다시 연 저장소(make({ dir }))는 파드 전체 재시작을 확인한 기동으로 친다. 확인 없는 기동의 잠금은 remote-agent.test.ts가 본다.
    remote = new RemoteAgent({
      credentialEnv: "OLIVE_CREDENTIAL",
      artifact: options.remote?.artifact ?? options.carries ?? false,
      runWindow: (id) => store.run(id),
      runtime: options.remote?.runtime ?? realTimers,
      inheritedUnverified: options.remote?.inheritedUnverified ?? false,
      // worker의 exitWaitMs와 같은 값(worker의 기본값 포함).
      replyWaitMs: options.exitWaitMs ?? REPLY_WAIT_MS,
    });
    if (options.remote?.attach !== undefined) options.remote.attach(remote);
    else new FakeAgent(producing, cleanup, { drainMs: 100, exitWaitMs: options.exitWaitMs }).attach(remote);
    parts = { cleanup: remote.cleanup, space: remote.space(space), launcher: remote.launcher };
  }
  const worker = new WorkerExecutor({
    instance: "worker-1",
    profile: {
      ...fakeProfile(options.mode ?? "complete", cwd, options.extraEnv, options.role),
      ...(options.briefs === undefined ? {} : { stdin: "brief" as const }),
      ...(options.carries ? { artifact: "bytes" as const } : {}),
      ...(options.bundles === undefined ? {} : { inputFile: options.inputFile ?? "bundle" }),
    },
    ...(options.carries ? { artifacts: options.spool ?? createArtifactSpool(dir) } : {}),
    briefs: options.briefs,
    briefWaitMs: options.briefWaitMs,
    bundles: options.bundles,
    bundleWaitMs: options.bundleWaitMs,
    policyRevision: "policy-r1",
    store,
    signingKey: executorKeys.privateKey,
    supervisorKey: supervisorKeys.publicKey,
    credentials,
    ...parts,
    podUid: options.podUid ?? POD_UID,
    log: options.log,
    now: clock.now,
    drainMs: 100,
    exitWaitMs: options.exitWaitMs,
    stopWriteWaitMs: options.stopWriteWaitMs,
  });
  let n = 0;
  const challenges: string[] = [];
  const link = new ExecutorLink(worker, {
    now: clock.now,
    challenge: () => {
      const value = (0xc0ffee00 + ++n).toString(16).padStart(32, "0");
      challenges.push(value);
      return value;
    },
  });
  const transport = new FakeTransport();
  const connection = link.open(transport);
  const r: Rig = { clock, dir, cwd, store, worker, link, cleanup, space, credentials, launcher, transport, connection, challenge: challenges[0]!, remote };
  const syncTo = options.syncTo === undefined ? 0 : options.syncTo;
  if (syncTo !== null) await sync(r, syncTo);
  return r;
}

export function syncReply(r: Rig, stopGeneration: number, challenge = r.connection.pending()?.challenge ?? r.challenge, issuedAt = r.clock.now()) {
  return fromSupervisor(r.clock, r.worker.name, "stop_sync_reply", { challenge }, { stop_generation: stopGeneration, issued_at: issuedAt });
}

export async function sync(r: Rig, stopGeneration: number) {
  await r.connection.receive(syncReply(r, stopGeneration));
}

// 새 연결을 열고 맞춘다.
export async function reconnect(r: Rig, stopGeneration: number) {
  const transport = new FakeTransport();
  r.transport = transport;
  r.connection = r.link.open(transport);
  await r.connection.receive(syncReply(r, stopGeneration));
}

// 조건이 참이 될 때까지 짧게 기다린다(실제 프로세스가 뜨고 끝나는 시험).
export async function until(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
  const limit = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > limit) throw new Error("기다린 조건이 시간 안에 참이 되지 않았다");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

export const credentialValue = () => new TextEncoder().encode(`test-credential-${randomBytes(12).toString("hex")}`);

export function taskStartBody(r: Rig, runId: string, digest: string, overrides: Partial<Bodies["task_start"]> = {}): Bodies["task_start"] {
  return {
    run_id: runId,
    role: "diagnosis",
    profile_revision: "diagnosis-r1",
    policy_revision: "policy-r1",
    snapshot_digest: sha256("snapshot"),
    input_digest: sha256("input"),
    deadline_at: r.clock.now() + 600_000,
    budget_tokens: 1_000,
    credential: { account: "main", method: "subscription", revision: "cred-1", digest },
    ...overrides,
  };
}

// 자격을 준비하고 task_start를 받는다.
export async function start(r: Rig, options: { stop?: number; runId?: string; value?: Uint8Array; digest?: string; body?: Partial<Bodies["task_start"]> } = {}) {
  const runId = options.runId ?? randomUUID();
  const value = options.value ?? credentialValue();
  r.credentials.values.set(runId, value);
  const envelope = fromSupervisor(r.clock, r.worker.name, "task_start", taskStartBody(r, runId, options.digest ?? sha256(value), { role: r.worker.profile.role, ...options.body }), {
    stop_generation: options.stop ?? 0,
    run_generation: 1,
  });
  await r.connection.receive(envelope);
  return { runId, value, envelope };
}
