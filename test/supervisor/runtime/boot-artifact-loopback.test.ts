// 작성 역할이 낸 결과 묶음이 실행기에서 실제 상호 TLS 연결을 지나 감독의 디스크까지 가는지 끝에서 끝으로 본다. 장부·보관소·연결·소켓·작업자가
// 제품 코드이고, 가짜는 계정 파일, 현관의 답, 역할 프로그램과 그 묶음(띄우기의 결과에 끼워 넣는다), 프로세스 정리다.
import { afterEach, expect, test } from "bun:test";
import { createHash, createPublicKey } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { limits, sealEnvelope } from "../../../src/contract/v1/index.ts";
import { type ArtifactSpool, createArtifactSpool } from "../../../src/executor/artifact-spool.ts";
import { createBriefInbox } from "../../../src/executor/brief-inbox.ts";
import { createCredentialInbox } from "../../../src/executor/credential-inbox.ts";
import { ExecutorLink } from "../../../src/executor/link.ts";
import { createExecutorSocket } from "../../../src/executor/socket.ts";
import { ExecutorStore } from "../../../src/executor/store.ts";
import { WorkerExecutor } from "../../../src/executor/worker.ts";
import { openLedger } from "../../../src/ledger/index.ts";
import { roleCredentialPort } from "../../../src/supervisor/dispatch/role-credential.ts";
import { bootSupervisor, type LogFields, type SupervisorDeps } from "../../../src/supervisor/runtime/boot.ts";
import { openArtifactStore } from "../../../src/supervisor/scheduler/artifact-store.ts";
import { createFileResultBackend, type FilePort, nodeFilePort } from "../../../src/supervisor/scheduler/result-store-file.ts";
import { storeBrief } from "../../../src/supervisor/scheduler/result-store.ts";
import { startConnectionServer } from "../../../src/supervisor/transport/server.ts";
import { artifactFrames } from "../../../src/transport/artifact.ts";
import { createTlsClient, type VerifiedSupervisorConnection } from "../../../src/transport/tls-client.ts";
import { FakeCleanup, fakeProfile, FakeSpace, POD_UID, recordingLauncher, scratch, until } from "../../executor/support.ts";
import { id, must } from "../../ledger/helpers.ts";
import { makePki, SUPERVISOR_DNS, SUPERVISOR_URI } from "../../transport/certs.ts";
import { baseSettings, type Captured, capturingMakers, executorKey, FILES, FRONT_ROWS, installedLedger, loopbackTime, resultDir, supervisorKeyPem } from "./boot-world.ts";

const HOST = "127.0.0.1";
const MIB = 1_048_576;
const TARGET = { target: "author", namespace: "olive-author", roles: ["code_author"] } as const;
const utf8 = (text: string) => new TextEncoder().encode(text);
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const body = (length: number, seed = 0) => Uint8Array.from({ length }, (_, i) => (i * 131 + (i >> 8) + seed) & 0xff);
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

interface Options {
  // 실행기마다의 묶음. 하나면 실행기도 하나다.
  bundles: Uint8Array[];
  // 앞 판의 감독: 결과 조각을 받는 칸이 서버에 없다.
  oldSupervisor?: boolean;
  spool?: (real: ArtifactSpool) => ArtifactSpool;
  // 연결의 송신에 끼어드는 자리.
  tap?: (link: ExecutorLink) => void;
  // 맺은 TLS 소켓을 넘긴다.
  wire?: (socket: VerifiedSupervisorConnection["socket"]) => void;
  // 실행기의 시계를 앞으로 옮긴 만큼.
  shift?: { ms: number };
  // 감독의 묶음 폴더에만 쓰는 파일 포트.
  files?: FilePort;
}

async function scene({ bundles, oldSupervisor, spool, tap, wire, shift = { ms: 0 }, files: artifactFiles }: Options) {
  const time = loopbackTime();
  const pki = makePki();
  const leaf = pki.supervisor();
  const signing = supervisorKeyPem();
  const { path } = installedLedger();
  const results = resultDir();
  const nodes = await Promise.all(bundles.map(async (bundle, i) => ({ bundle, instance: `${i}`, key: executorKey(), store: await ExecutorStore.open(scratch(), { now: time.wall }) })));
  const registry = { environment: "home", revision: 1, executors: nodes.map((n) => ({ target: TARGET.target, role: "code_author", instance: n.instance, storage: n.store.storageId, public_key: n.key.raw, active: true })) };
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
    registry: { environment: "home", targets: [TARGET] },
    credentials: { ...base.credentials, revisionOf: () => "cred-1" },
    assign: { ...base.assign, assignment: { ...base.assign.assignment, allowed: [TARGET], expected: { profile_revision: "profile-1", policy_revision: "policy-1" } }, plans: [{ role: "code_author", snapshotDigest: "b".repeat(64), budgetLeft: 5_000, runDurationMs: 600_000 }], queue: { alertMaxWaitMs: 60_000, requestBudget: { admin: 1_000_000, alert: 1_000_000 } }, originOf: () => "admin" },
    timing: { beatEveryMs: 20, beatWaitMs: 5_000, restoreStepWaitMs: 10_000, startupWaitMs: 10_000, stopWaitMs: 10_000 },
  });
  const deps: SupervisorDeps = {
    readFile: async (file) => files.get(file)!,
    openLedger,
    createResultBackend: (options) => createFileResultBackend(options.dir.endsWith("/artifacts") ? { ...options, files: artifactFiles } : options),
    startServer: (options) => startConnectionServer(oldSupervisor ? { ...options, artifacts: undefined } : options),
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
  // 배정 박자를 거치지 않고 장부에 직접 적으므로, 감독이 보낼 값의 참조를 배정과 같은 포트에서 받는다.
  const reference = await roleCredentialPort(deps.credentialFiles, settings.credentials).reference({ account: "acct-a", method: "subscription", role: "code_author" });
  if (!reference.known) throw new Error("자격 참조");
  const booted = await bootSupervisor(settings, deps, new AbortController().signal);
  if (!booted.ok) throw new Error(`기동하지 못했다: ${booted.step} ${booted.reason}`);
  cleanup.push(() => booted.running.stop());
  await until(() => log.some((e) => e.event === "boot_step" && e.fields.step === "server"));
  const port = log.find((e) => e.event === "boot_step" && e.fields.step === "server")!.fields.port as number;

  const events: string[] = [];
  const timer = { set: (fire: () => void, ms: number) => time.setTimer(ms, fire), clear: (handle: unknown) => (handle as () => void)() };
  const executors = nodes.map((node) => {
    const cleaner = new FakeCleanup();
    const launcher = recordingLauncher(cleaner);
    const briefs = createBriefInbox();
    let link: ExecutorLink | null = null;
    const credentials = createCredentialInbox({ epoch: () => link?.epoch() ?? null });
    const dir = (node.store as unknown as { dir: string }).dir;
    const real = createArtifactSpool(dir);
    const worker = new WorkerExecutor({
      instance: node.instance,
      profile: { ...fakeProfile("read-stdin", scratch("olive-role-cwd-"), {}, "code_author"), revision: "profile-1", stdin: "brief", artifact: "bytes" },
      policyRevision: "policy-1",
      store: node.store,
      signingKey: node.key.privateKey,
      supervisorKey: createPublicKey(signing),
      credentials,
      briefs,
      artifacts: spool?.(real) ?? real,
      cleanup: cleaner,
      space: new FakeSpace(),
      launcher: { run: async (plan, signal, hooks) => ({ ...(await launcher.run(plan, signal, hooks)), artifact: node.bundle }) },
      podUid: POD_UID,
      now: () => time.wall() + shift.ms,
      drainMs: 100,
    });
    link = new ExecutorLink(worker, { now: time.wall });
    tap?.(link);
    const own = pki.executor({ uris: ["spiffe://olive.internal/ns/olive-author/executor/author"] });
    const client = createTlsClient({ address: HOST, port, supervisorDnsName: SUPERVISOR_DNS, supervisorUri: SUPERVISOR_URI, material: { certificatePem: own.pem, privateKeyPem: own.keyPem, trustBundlePem: pki.ca.pem }, now: time.wall });
    const made = createExecutorSocket({
      client: { ...client, connect: async (...args) => {
        const connection = await client.connect(...args);
        wire?.(connection.socket);
        return connection;
      } },
      link,
      inbox: credentials,
      briefs,
      policy: { initialDelayMs: 50, maxDelayMs: 200, multiplier: 2, jitterRatio: 0 },
      receive: { maxQueuedBytes: 262_144 },
      timer,
      random: () => 0,
      expiry: { now: time.wall, timer },
      onEvent: (event) => events.push(event.kind),
    });
    if (!made.ok) throw new Error(made.reason);
    cleanup.push(() => client.close());
    cleanup.push(() => made.socket.stop());
    made.socket.start();
    return { ...node, dir, worker, link };
  });
  await until(() => captured.lines !== undefined && captured.lines.ports.table().candidates(captured.restorer!.value).length === nodes.length);
  peersReady();
  await until(() => log.some((e) => e.event === "restore_step" && e.fields.step === 5));
  const ledger = captured.restorer!.ledger;
  const opened = createFileResultBackend({ dir: results, maxRecordBytes: settings.maxResultRecordBytes });
  if (opened.status !== "ok") throw new Error("backend");

  return {
    log, events, executors, results,
    stored: () => (existsSync(join(results, "artifacts")) ? readdirSync(join(results, "artifacts")) : []),
    originals: (i = 0) => (existsSync(join(executors[i]!.dir, "artifacts")) ? readdirSync(join(executors[i]!.dir, "artifacts")) : []),
    notes: (event: string) => log.filter((e) => e.event === event).map((e) => e.fields),
    // 그 실행의 결과 보고가 받음 확인을 얻었는가.
    acked: (runId: string, i = 0) => executors[i]!.store.outboxFor(runId).some((e) => e.action === "report_result" && e.acked),
    sentReport: (runId: string, i = 0) => executors[i]!.store.outboxFor(runId).some((e) => e.action === "report_result"),
    state: (runId: string) => {
      const read = ledger.getRun(runId);
      return read.known ? read.value?.state : "unknown";
    },
    read(runId: string, digest: string) {
      const store = openArtifactStore(results, createFileResultBackend);
      if (!store.ok) throw new Error(store.reason);
      return store.store.read(runId, digest);
    },
    ask(i = 0): string {
      const now = time.wall();
      const owner = id();
      const expiresAt = now + 3_600_000;
      const brief = utf8("고친다");
      must(ledger.enqueueInput({ requestId: owner, source: "admin-dm", sourceRef: { ref: "inbox/" + id(), expiresAt }, receivedAt: now }));
      const retryKey = "start_worker:" + owner + ":write";
      const stored = storeBrief(opened.backend, { owner, retryKey, body: brief, now, expiresAt });
      if (stored.status !== "stored") throw new Error(stored.status);
      const request = must(ledger.recordToolRequest({ ref: id(), owner, dedupeKey: retryKey, role: "code_author", purpose: "write", sourceRef: stored.ref, inputDigest: stored.digest, sessionId: "session-1", callId: id(), now })).request;
      const runId = id();
      must(ledger.assignToolRequest({ ref: request.ref, runId, snapshotDigest: "b".repeat(64), profileRevision: "profile-1", policyRevision: "policy-1", executorId: executors[i]!.worker.name, credential: reference.credential, deadlineAt: now + 600_000, budgetLeft: 5_000, now }));
      return runId;
    },
  };
}

test("끝에서 끝: 1MiB 묶음이 감독의 디스크에 같은 바이트로 남고, 받음 확인 뒤에 실행기의 원본이 사라진다", async () => {
  const bytes = body(MIB);
  const s = await scene({ bundles: [bytes] });
  const runId = s.ask();
  await until(() => s.acked(runId) && s.originals().length === 0, 15_000);
  const read = s.read(runId, sha(bytes));
  expect(read.status === "ok" && Buffer.compare(read.bytes, bytes)).toBe(0);
  expect(s.stored()).toEqual([runId]);
  expect(s.notes("artifact")).toEqual([{ kind: "kept", runId, digest: sha(bytes), bytes: MIB, reason: null }]);
}, 30_000);

test("끝에서 끝: 조각을 보내다 끊기면 결과를 받지 않고, 다시 붙은 연결에서 처음부터 보내 받는다", async () => {
  const bytes = body(MIB);
  let sent = 0;
  const s = await scene({
    bundles: [bytes],
    tap: (link) => {
      const send = link.sendValue.bind(link);
      link.sendValue = (frame) => (++sent === 20 ? link.dropCurrent() : send(frame));
    },
  });
  const runId = s.ask();
  await until(() => s.acked(runId), 15_000);
  expect(sent).toBeGreaterThanOrEqual(20 + 32);
  expect(s.notes("artifact").map((n) => n.kind)).toEqual(["kept"]);
  expect(s.read(runId, sha(bytes)).status).toBe("ok");
}, 30_000);

test("끝에서 끝: 감독이 받은 뒤 확인이 유실되면 다시 온 같은 묶음은 한 번만 보관되고 확인이 간다", async () => {
  const bytes = body(MIB);
  let lost = 0;
  const store: { of?: ExecutorStore } = {};
  const s = await scene({
    bundles: [bytes],
    tap: (link) => {
      const handle = link.peer.handle.bind(link.peer);
      link.peer.handle = async (verified, epoch) => {
        const ids = verified.action === "ack" ? verified.body.ids : [];
        const report = store.of?.outboxAll().find((e) => e.action === "report_result")?.id;
        if (lost === 0 && report !== undefined && ids.includes(report)) {
          lost++;
          return link.dropCurrent();
        }
        return handle(verified, epoch);
      };
    },
  });
  store.of = s.executors[0]!.store;
  const runId = s.ask();
  await until(() => s.acked(runId), 15_000);
  expect(lost).toBe(1);
  expect(s.notes("artifact").map((n) => n.kind)).toEqual(["kept", "kept"]);
  expect(s.stored()).toHaveLength(1);
}, 30_000);

test("끝에서 끝: 지문이 다른 바이트와 바이트 없는 결과는 이름 붙은 까닭으로 거절되고, 원본과 보고가 남아 되풀이된다", async () => {
  const bytes = body(100_000);
  const s = await scene({
    bundles: [bytes],
    tap: (link) => {
      const send = link.sendValue.bind(link);
      link.sendValue = (frame) => {
        const bad = new Uint8Array(frame);
        bad[bad.length - 1]! ^= 1;
        send(bad);
      };
    },
  });
  const runId = s.ask();
  await until(() => s.notes("artifact").length > 0, 15_000);
  expect(s.notes("artifact")).toEqual([{ kind: "result_refused", runId, reason: "artifact_missing" }]);
  expect(s.notes("server").filter((n) => n.kind === "artifact_rejected")).toEqual([{ kind: "artifact_rejected", reason: "artifact_digest_mismatch" }]);
  expect([s.acked(runId), s.stored(), s.originals().length]).toEqual([false, [], 1]);
  // 실패했다고도 받았다고도 하지 않는다: 결과를 기다리는 상태가 남아 결과 기다림 경보와 관리자의 결과 포기로 간다.
  await until(() => s.state(runId) === "checking");
}, 30_000);

test("섞인 판: 앞 판의 감독은 첫 조각에서 연결을 닫고 결과를 받지 않는다. 실행기는 원본을 쥔 채 다시 붙기를 되풀이한다", async () => {
  const s = await scene({ bundles: [body(100_000)], oldSupervisor: true });
  const runId = s.ask();
  const refused = () => s.notes("server").filter((n) => n.kind === "closed" && n.cause === "frame");
  await until(() => refused().length >= 2, 15_000);
  expect(refused()[0]).toEqual({ kind: "closed", cause: "frame", frame: "frame_too_large" });
  expect([s.acked(runId), s.stored(), s.originals().length]).toEqual([false, [], 1]);
}, 30_000);

test("섞인 판: 원본을 한 번 읽지 못해도 앞 판의 감독에게 바이트 없는 결과를 주지 않아, 확인도 없고 원본도 남는다", async () => {
  let reads = 0;
  const s = await scene({ bundles: [body(100_000)], oldSupervisor: true, spool: (real) => ({ ...real, read: (id) => (++reads === 1 ? null : real.read(id)) }) });
  const runId = s.ask();
  await until(() => s.state(runId) === "checking");
  await Bun.sleep(300);
  expect([reads, s.acked(runId), s.originals().length]).toEqual([1, false, 1]);
}, 30_000);

test("감독이 묶음 폴더를 디스크에 내리지 못하면 이름이 보여도 확인하지 않아 원본이 남고, 내려지면 받는다", async () => {
  const disk = { broken: false, failures: 0 };
  const link: { of?: ExecutorLink } = {};
  const s = await scene({
    bundles: [body(MIB)],
    tap: (one) => void (link.of = one),
    files: {
      ...nodeFilePort,
      fsync(fd) {
        if (disk.broken && nodeFilePort.fstat(fd).kind === "directory") {
          disk.failures++;
          throw Object.assign(new Error("disk"), { code: "EIO" });
        }
        nodeFilePort.fsync(fd);
      },
    },
  });
  disk.broken = true;
  const runId = s.ask();
  // 첫째는 넣기, 둘째는 결과를 받기 앞의 확인이다.
  await until(() => disk.failures >= 2, 15_000);
  expect([s.stored().length, s.acked(runId), s.originals().length]).toEqual([1, false, 1]);
  disk.broken = false;
  link.of!.dropCurrent();
  await until(() => s.acked(runId), 15_000);
}, 30_000);

test("실제 소켓의 송신이 밀려 있으면 60초가 몇 번 지나도 묶음은 한 벌만 쌓이고, 풀리면 그 한 벌로 확인받는다", async () => {
  const shift = { ms: 0 };
  const held: { socket?: VerifiedSupervisorConnection["socket"] } = {};
  const s = await scene({
    bundles: [body(MIB)],
    shift,
    wire(socket) {
      const write = socket.write.bind(socket) as (frame: Uint8Array) => boolean;
      socket.write = ((frame: Uint8Array) => {
        if (held.socket === undefined && frame[0] === 3) {
          held.socket = socket;
          socket.cork();
        }
        return write(frame);
      }) as typeof socket.write;
    },
  });
  const runId = s.ask();
  // 앞선 영수증의 확인까지 기다린다: 확인 전이면 옮긴 시각으로 다시 나가 감독이 미래의 봉투로 본다.
  await until(() => s.sentReport(runId) && s.executors[0]!.store.unacked().length === 1 && (held.socket?.writableLength ?? 0) > MIB, 15_000);
  for (let i = 0; i < 3; i++) {
    shift.ms += 60_001;
    s.executors[0]!.worker.tick();
  }
  expect(held.socket!.writableLength).toBeLessThan(1.5 * MIB);
  shift.ms = 0;
  held.socket!.uncork();
  await until(() => s.acked(runId), 15_000);
  expect(s.notes("artifact").map((n) => n.kind)).toEqual(["kept"]);
}, 30_000);

test("섞인 판: 앞 판의 실행기가 바이트 없이 묶음을 가리키는 결과를 내면 감독은 artifact_missing으로 거절한다", async () => {
  const s = await scene({ bundles: [body(100_000)], tap: (link) => void (link.sendValue = () => {}) });
  const runId = s.ask();
  await until(() => s.notes("artifact").length > 0, 15_000);
  expect(s.notes("artifact")).toEqual([{ kind: "result_refused", runId, reason: "artifact_missing" }]);
  expect(s.acked(runId)).toBe(false);
}, 30_000);

test("여러 실행기가 함께 1MiB를 보내도 저마다의 바이트로 보관된다", async () => {
  const bundles = [0, 1, 2, 3].map((seed) => body(MIB, seed));
  const s = await scene({ bundles });
  const runs = bundles.map((_, i) => s.ask(i));
  await until(() => runs.every((run, i) => s.acked(run, i)), 25_000);
  for (const [i, bytes] of bundles.entries()) {
    const read = s.read(runs[i]!, sha(bytes));
    expect(read.status === "ok" && Buffer.compare(read.bytes, bytes)).toBe(0);
  }
  expect(s.stored()).toHaveLength(4);
}, 40_000);
