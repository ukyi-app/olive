// 저장한 질문이 감독의 조립(boot.ts)에서 실제 상호 TLS 연결을 지나 작업자 실행기가 띄운 역할 프로그램의 stdin까지 가는지 끝에서 끝으로 본다.
// 장부·보관소·연결·소켓·작업자·띄우기가 제품 코드이고, 가짜는 계정 파일, 현관의 답, 역할 프로그램, 프로세스 정리다.
import { afterEach, expect, test } from "bun:test";
import { createHash, createPublicKey } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createBriefInbox } from "../../../src/executor/brief-inbox.ts";
import { createCredentialInbox } from "../../../src/executor/credential-inbox.ts";
import { ExecutorLink } from "../../../src/executor/link.ts";
import { createExecutorSocket } from "../../../src/executor/socket.ts";
import { ExecutorStore } from "../../../src/executor/store.ts";
import { WorkerExecutor } from "../../../src/executor/worker.ts";
import { openLedger } from "../../../src/ledger/index.ts";
import { bootSupervisor, type LogFields, type SupervisorDeps } from "../../../src/supervisor/runtime/boot.ts";
import { createFileResultBackend } from "../../../src/supervisor/scheduler/result-store-file.ts";
import { storeBrief } from "../../../src/supervisor/scheduler/result-store.ts";
import { startConnectionServer } from "../../../src/supervisor/transport/server.ts";
import { createTlsClient } from "../../../src/transport/tls-client.ts";
import { FakeCleanup, fakeProfile, FakeSpace, POD_UID, recordingLauncher, scratch, until } from "../../executor/support.ts";
import { id, must } from "../../ledger/helpers.ts";
import { makePki, SUPERVISOR_DNS, SUPERVISOR_URI } from "../../transport/certs.ts";
import { baseSettings, type Captured, capturingMakers, executorKey, FILES, FRONT_ROWS, installedLedger, loopbackTime, registryDoc, resultDir, supervisorKeyPem } from "./boot-world.ts";

const HOST = "127.0.0.1";
const MARK = "QUESTION-MARK-7f3a";
const utf8 = (text: string) => new TextEncoder().encode(text);
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function scene(workerPolicy = "policy-1") {
  const time = loopbackTime();
  const pki = makePki();
  const leaf = pki.supervisor();
  const key = executorKey();
  const signing = supervisorKeyPem();
  const { path } = installedLedger();
  const results = resultDir();
  const store = await ExecutorStore.open(scratch(), { now: time.wall });
  const registry = JSON.parse(new TextDecoder().decode(registryDoc([{ publicKeyRaw: key.raw }]))) as { executors: { storage: string }[] };
  registry.executors[0]!.storage = store.storageId;
  const files = new Map<string, Uint8Array>([
    [FILES.certificate, utf8(leaf.pem)],
    [FILES.privateKey, utf8(leaf.keyPem)],
    [FILES.trustBundle, utf8(pki.ca.pem)],
    [FILES.signingKey, utf8(signing)],
    [FILES.registry, utf8(JSON.stringify(registry))],
  ]);
  const credential = utf8("test-credential-" + id());
  const log: { event: string; fields: LogFields }[] = [];
  const captured: Captured = { pumps: 0, delivers: 0 };
  let peersReady = () => {};
  const peers = new Promise<void>((resolve) => (peersReady = resolve));
  const base = baseSettings(path, results);
  const settings = baseSettings(path, results, {
    credentials: { ...base.credentials, revisionOf: () => "cred-1" },
    assign: { ...base.assign, assignment: { ...base.assign.assignment, expected: { profile_revision: "profile-1", policy_revision: "policy-1" } }, queue: { alertMaxWaitMs: 60_000, requestBudget: { admin: 1_000_000, alert: 1_000_000 } }, originOf: () => "admin" },
    timing: { beatEveryMs: 20, beatWaitMs: 5_000, restoreStepWaitMs: 10_000, startupWaitMs: 10_000, stopWaitMs: 10_000 },
  });
  const deps: SupervisorDeps = {
    readFile: async (file) => files.get(file)!,
    openLedger,
    createResultBackend: createFileResultBackend,
    startServer: startConnectionServer,
    credentialFiles: { read: async () => ({ kind: "bytes", bytes: new Uint8Array(credential) }) },
    frontDoor: {
      stopAuthority: { latestStop: async () => null },
      publications: { lookup: () => Promise.reject(new Error("front_door_absent")) },
      peers: { contracts: async () => (await peers, FRONT_ROWS) },
    },
    wallNow: time.wall,
    monoNow: time.mono,
    setTimer: time.setTimer,
    random: time.random,
    log: (event, fields = {}) => void log.push({ event, fields }),
    make: capturingMakers(captured, []),
  };
  const booted = await bootSupervisor(settings, deps, new AbortController().signal);
  if (!booted.ok) throw new Error(`기동하지 못했다: ${booted.step} ${booted.reason}`);
  cleanup.push(() => booted.running.stop());
  await until(() => log.some((e) => e.event === "boot_step" && e.fields.step === "server"));
  const port = log.find((e) => e.event === "boot_step" && e.fields.step === "server")!.fields.port as number;

  // 실행기: 제품의 소켓·연결·작업자.
  const cwd = scratch("olive-role-cwd-");
  const lines: string[] = [];
  const cleaner = new FakeCleanup();
  const launcher = recordingLauncher(cleaner);
  const briefs = createBriefInbox();
  let link: ExecutorLink | null = null;
  const credentials = createCredentialInbox({ epoch: () => link?.epoch() ?? null });
  const worker = new WorkerExecutor({
    instance: "0",
    profile: { ...fakeProfile("read-stdin", cwd), revision: "profile-1", stdin: "brief" },
    policyRevision: workerPolicy,
    store,
    signingKey: key.privateKey,
    supervisorKey: createPublicKey(signing),
    credentials,
    briefs,
    cleanup: cleaner,
    space: new FakeSpace(),
    launcher,
    podUid: POD_UID,
    log: (line) => lines.push(line),
    now: time.wall,
    drainMs: 100,
  });
  link = new ExecutorLink(worker, { now: time.wall });
  const own = pki.executor();
  const client = createTlsClient({ address: HOST, port, supervisorDnsName: SUPERVISOR_DNS, supervisorUri: SUPERVISOR_URI, material: { certificatePem: own.pem, privateKeyPem: own.keyPem, trustBundlePem: pki.ca.pem }, now: time.wall });
  const timer = { set: (fire: () => void, ms: number) => time.setTimer(ms, fire), clear: (handle: unknown) => (handle as () => void)() };
  const made = createExecutorSocket({
    client,
    link,
    inbox: credentials,
    briefs,
    policy: { initialDelayMs: 50, maxDelayMs: 200, multiplier: 2, jitterRatio: 0 },
    receive: { maxQueuedBytes: 262_144 },
    timer,
    random: () => 0,
    expiry: { now: time.wall, timer },
    onEvent: (event) => lines.push(JSON.stringify(event)),
  });
  if (!made.ok) throw new Error(made.reason);
  cleanup.push(() => client.close());
  cleanup.push(() => made.socket.stop());
  made.socket.start();
  await until(() => captured.lines !== undefined && captured.lines.ports.table().candidates(captured.restorer!.value).length === 1);
  peersReady();
  await until(() => log.some((e) => e.event === "restore_step" && e.fields.step === 5));
  const ledger = captured.restorer!.ledger;
  const opened = createFileResultBackend({ dir: results, maxRecordBytes: settings.maxResultRecordBytes });
  if (opened.status !== "ok") throw new Error("backend");

  return {
    log, lines, launcher, cwd, path, store, ledger, name: worker.name,
    run: (runId: string) => {
      const read = ledger.getRun(runId);
      return read.known ? read.value : null;
    },
    // 질문을 저장하고 부탁을 적어 이 실행기에 잇는다. 시작은 감독의 박자가 한다.
    ask(body: Uint8Array, spoil: (file: string) => void = () => {}): string {
      const now = time.wall();
      const owner = id();
      const expiresAt = now + 3_600_000;
      must(ledger.enqueueInput({ requestId: owner, source: "admin-dm", sourceRef: { ref: "inbox/" + id(), expiresAt }, receivedAt: now }));
      const retryKey = "start_worker:" + owner + ":read";
      const stored = storeBrief(opened.backend, { owner, retryKey, body, now, expiresAt });
      if (stored.status !== "stored") throw new Error(stored.status);
      spoil(join(results, stored.ref.slice("results/".length)));
      const request = must(ledger.recordToolRequest({ ref: id(), owner, dedupeKey: retryKey, role: "diagnosis", purpose: "read", sourceRef: stored.ref, inputDigest: stored.digest, sessionId: "session-1", callId: id(), now })).request;
      const runId = id();
      must(ledger.assignToolRequest({ ref: request.ref, runId, snapshotDigest: "b".repeat(64), profileRevision: "profile-1", policyRevision: "policy-1", executorId: worker.name, credential: { account: "acct-a", method: "subscription", revision: "cred-1", digest: sha(credential) }, deadlineAt: now + 600_000, budgetLeft: 5_000, now }));
      return runId;
    },
  };
}

function full(): Uint8Array {
  const unit = utf8("질문 🧭\n\n");
  const out = new Uint8Array(16_384).fill(0x2e);
  for (let at = 0; at + unit.length <= out.length; at += unit.length) out.set(unit, at);
  return out;
}

for (const [name, body] of [
  ["빈 줄·앞뒤 공백·줄 끝", utf8(`\n\n  ${MARK} é 🧭\r\n\n끝\n\n`)],
  ["U+FEFF로 시작", new Uint8Array([0xef, 0xbb, 0xbf, ...utf8("원인을 찾는다")])],
  ["상한 크기", full()],
] as const) {
  test(`끝에서 끝: 저장한 질문(${name})이 역할 프로그램의 stdin과 바이트까지 같고 인자·환경·기록·장부에는 없다`, async () => {
    const s = await scene();
    const runId = s.ask(body);
    await until(() => existsSync(join(s.cwd, "received-env.json")) && s.launcher.spawned === 1 && s.store.outboxFor(runId).some((e) => e.action === "receipt_stopped"), 10_000);
    const got = new Uint8Array(readFileSync(join(s.cwd, "received-stdin.bin")));
    expect([got.length, sha(got)]).toEqual([body.length, sha(body)]);
    expect(s.launcher.spawned).toBe(1);
    expect(s.log.filter((e) => e.event === "brief").map((e) => e.fields.kind)).toEqual(["written"]);
    const folder = dirname(s.path);
    const texts = [
      readFileSync(join(s.cwd, "received-argv.json"), "latin1"),
      readFileSync(join(s.cwd, "received-env.json"), "latin1"),
      Buffer.from(JSON.stringify([s.log, s.lines]), "utf8").toString("latin1"),
      ...readdirSync(folder).map((file) => join(folder, file)).filter((file) => statSync(file).isFile()).map((file) => readFileSync(file, "latin1")),
    ];
    expect(texts.length).toBeGreaterThan(3);
    expect(texts.map((text) => text.includes(MARK))).toEqual(texts.map(() => false));
  }, 20_000);
}

test("끝에서 끝: 저장한 질문이 바뀌었으면 시작 지시도 띄우기도 없이 실행이 닫히고, 다음 질문은 그대로 간다", async () => {
  const s = await scene();
  const broken = s.ask(utf8("원인을 찾는다 " + MARK), (file) => {
    const bytes = readFileSync(file);
    bytes[bytes.length - 1]! ^= 1;
    writeFileSync(file, bytes);
  });
  await until(() => s.run(broken)?.state === "not_started");
  expect([s.launcher.spawned, s.store.run(broken)]).toEqual([0, undefined as never]);
  expect(s.log.filter((e) => e.event === "brief").map((e) => e.fields)).toEqual([{ kind: "closed", runId: broken, reason: "corrupt" }]);
  const body = utf8("다음 질문");
  s.ask(body);
  await until(() => existsSync(join(s.cwd, "received-env.json")), 10_000);
  expect(new Uint8Array(readFileSync(join(s.cwd, "received-stdin.bin")))).toEqual(body);
}, 20_000);

test("끝에서 끝: 정책 revision이 다른 실제 작업자 실행기가 접수를 열기 전부터 붙어 있어도 접수는 열리고, 그 실행기에 배정된 실행은 시작되지 않는다", async () => {
  const s = await scene("policy-2");
  expect(s.log.find((e) => e.event === "restore_step" && e.fields.step === 5)?.fields).toEqual({ step: 5, intakeMayOpen: true, closedBecause: "" });
  await until(() => s.log.some((e) => e.event === "worker_executors"));
  expect(s.log.filter((e) => e.event === "worker_executors").map((e) => e.fields)).toEqual([{ missing: "", policyMismatch: s.name }]);
  const runId = s.ask(utf8("원인을 찾는다"));
  await until(() => s.log.some((e) => e.event === "assign_held"));
  // 막힌 것을 본 뒤로도 박자가 여러 번 돈다.
  const beats = () => s.log.filter((e) => e.event === "beat_time").length;
  const seen = beats();
  await until(() => beats() >= seen + 10);
  expect(s.log.filter((e) => e.event === "assign_held").map((e) => e.fields)).toEqual([{ runId, reason: "policy_mismatch", executor: s.name }]);
  expect([s.run(runId)?.state, s.store.run(runId), s.launcher.spawned]).toEqual(["queued", undefined as never, 0]);
}, 20_000);
