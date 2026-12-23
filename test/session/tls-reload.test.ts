// 세션 실행기가 다시 붙을 때 TLS 파일 셋을 다시 읽고(D-210·D-211) 만료 전에 미리 다시 붙는지(D-209)를 루프백의 실제 상호 TLS 감독 흉내로 본다.
// 기대값의 근거: D-209(남은 기간 24시간 아래면 진행 중인 일이 없을 때만, 1시간 아래면 있어도), D-210(한 벌로 맞지 않으면 옛 것을 통째로 쓰고
// 경보 줄), D-211(묶음 파일의 내용이 그 순간의 신뢰 집합). 감독이 본 상대 leaf의 지문(DER의 SHA-256)을 발급한 인증서의 것과 견준다.
// 다시 읽기의 세부(멈춤 중에는 바꾸지 않음 등)는 같은 코드를 쓰는 작업자 실행기의 시험(test/executor/runtime.test.ts)이 본다.
import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import type * as tls from "node:tls";
import { sealSessionEnvelope, valueDigestOf } from "../../src/contract/session-io/index.ts";
import type { Envelope } from "../../src/contract/v1/index.ts";
import { type ExecutorDeps, startExecutor } from "../../src/executor/runtime.ts";
import { type StoreError, writeDurable } from "../../src/executor/store.ts";
import { GENERATION_TARGET } from "../../src/main/agent-install.ts";
import { settingsFromEnv } from "../../src/main/executor.ts";
import { type SessionSettings, sessionSettingsFromEnv } from "../../src/session/config.ts";
import { markerDigest, settleGeneration } from "../../src/session/generation.ts";
import { type SessionDeps, startSessionExecutor } from "../../src/session/runtime.ts";
import type { BodyPort, InsertTicket, ToolHandler } from "../../src/session/start.ts";
import { SessionStore } from "../../src/session/store.ts";
import type { ToolReply } from "../../src/session/tool-wire.ts";
import { startTlsServer, type TlsServer } from "../../src/supervisor/transport/tls-server.ts";
import { createSessionFrameDecoder, encodeCredentialFrame, encodeFrame, encodeValueFrame } from "../../src/transport/framing.ts";
import { createTlsClient } from "../../src/transport/tls-client.ts";
import { type Issued, makePki, SUPERVISOR_DNS, SUPERVISOR_URI } from "../transport/certs.ts";
import { Clock, fromSupervisor, gate, pause, POD_UID, scratch, sha256, supervisorKeys, until } from "../executor/support.ts";

const HOUR = 3_600_000;
const pki = makePki();
const signing = generateKeyPairSync("ed25519");
const pemOf = (key: { export(options: { type: "pkcs8" | "spki"; format: "pem" }): string | Buffer }, type: "pkcs8" | "spki") => String(key.export({ type, format: "pem" }));
const CERT = "/olive/tls/tls.crt";
const KEY = "/olive/tls/tls.key";
const BUNDLE = "/olive/trust/ca-bundle.pem";
const ENV = {
  OLIVE_INSTANCE: "session",
  OLIVE_POLICY_REVISION: "policy-r1",
  OLIVE_PROFILE_REVISION: "session-profile-r1",
  OLIVE_SUPERVISOR_ADDR: "127.0.0.1:1",
  OLIVE_SUPERVISOR_SERVER_NAME: SUPERVISOR_DNS,
  OLIVE_SUPERVISOR_URI: SUPERVISOR_URI,
  OLIVE_STORE_DIR: "/olive/store",
  OLIVE_TLS_DIR: "/olive/tls",
  OLIVE_TRUST_DIR: "/olive/trust",
  OLIVE_SIGNING_KEY_FILE: "/olive/signing.pem",
  OLIVE_POD_UID: POD_UID,
};
const SECRET = `fake-oauth-${randomUUID()}`;
const RUN_GENERATION = 4;
// 소켓이 일이 있어 미루는 동안 다시 보는 간격(D-209의 구현 값, src/executor/socket.md 보장 6).
const RECHECK_MS = 60_000;

const cleanups: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const frame = (value: unknown) => {
  const made = encodeFrame(new TextEncoder().encode(JSON.stringify(value)));
  if (!made.ok) throw new Error(made.reason);
  return made.frame;
};
// 초 단위로 내림한 만료(X.509의 시각은 초까지다).
const expiresIn = (ms: number) => new Date(Math.floor((Date.now() + ms) / 1000) * 1000);
const actionOf = (envelope: Envelope | undefined): string | undefined => envelope?.header.action;

interface Peer {
  socket: tls.TLSSocket;
  got: Envelope[];
  // 감독이 이 연결에서 본 상대 leaf의 지문.
  leaf: string;
}
interface Timer {
  ms: number;
  fire: () => void;
  done: boolean;
}

// 본체 포트: launch·상태 읽기·보내기·정리는 넘긴 문이 열릴 때 끝난다(없으면 곧). 도구 처리기는 시험이 바로 부른다.
function fakeBody(holds: { launch?: Promise<void>; read?: Promise<void>; send?: Promise<void>; stop?: Promise<void> } = {}) {
  const seen = { launching: false, reading: false, sends: 0 };
  let handler: ToolHandler | null = null;
  const port: BodyPort = {
    launch: async () => {
      seen.launching = true;
      await holds.launch;
      return { kind: "started" };
    },
    insert: {
      read: async () => {
        seen.reading = true;
        await holds.read;
        return { kind: "ready", ticket: Object.freeze({}) as InsertTicket };
      },
      send: async () => {
        seen.sends++;
        await holds.send;
        return { kind: "inserted" };
      },
    },
    stop: async () => holds.stop,
    attachTools: (h) => (handler = h),
  };
  return { port, seen, tool: (signal: AbortSignal): Promise<ToolReply> => handler!("request_reply", new TextEncoder().encode("{}"), signal) };
}

// 감독 흉내에 붙은 세션 실행기. files의 TLS 파일 셋은 시험이 바꾼다. 벽시계는 실제 시계에 shift를 더한 것이고 타이머는 시험이 부를 때만 돈다.
// writeFile은 저장소의 파일 쓰기를 갈아 끼운다.
async function boot(options: { leaf?: Issued; supervisorLeaf?: Issued; body?: BodyPort; writeFile?: typeof writeDurable } = {}) {
  const leaf = options.leaf ?? pki.executor();
  const supervisorLeaf = options.supervisorLeaf ?? pki.supervisor();
  const files = new Map([
    ["/olive/signing.pem", pemOf(signing.privateKey, "pkcs8")],
    ["/olive/trust/supervisor-signing.pub", pemOf(supervisorKeys.publicKey, "spki")],
    [CERT, leaf.pem],
    [KEY, leaf.keyPem],
    [BUNDLE, pki.ca.pem],
  ]);
  const dir = scratch("olive-session-tls-");
  const marker = sha256(randomUUID());
  const prepared = await SessionStore.open(dir);
  await settleGeneration(prepared, { marker: sha256(randomUUID()), podUid: POD_UID, now: Date.now() });
  await settleGeneration(prepared, { marker, podUid: POD_UID, now: Date.now() });
  const ruleCheckId = prepared.outboxAll().find((event) => event.action === "report_rule_check")!.id;
  await prepared.ack(prepared.unacked().map((event) => event.id));

  const peers: Peer[] = [];
  const server: TlsServer = await startTlsServer({
    host: "127.0.0.1",
    port: 0,
    material: { certificatePem: supervisorLeaf.pem, privateKeyPem: supervisorLeaf.keyPem, trustBundlePem: pki.ca.pem },
    now: Date.now,
    onConnection: (c) => {
      const decoder = createSessionFrameDecoder({ credential: false });
      const peer: Peer = { socket: c.socket, got: [], leaf: sha256(c.peerCertificate) };
      c.socket.on("data", (chunk: Uint8Array) => {
        for (const f of decoder.push(chunk).frames) if (f.kind === "envelope") peer.got.push(f.envelope.value as Envelope);
      });
      peers.push(peer);
    },
  });
  cleanups.push(() => server.close());
  const parsed = sessionSettingsFromEnv({ ...ENV, OLIVE_SUPERVISOR_ADDR: `127.0.0.1:${server.port}` });
  if (!parsed.ok) throw new Error(parsed.name);
  // tick 간격을 시험이 ms로 고르는 다른 타이머와 겹치지 않는 값으로 둔다.
  const settings: SessionSettings = { ...parsed.settings, storeDir: dir, timing: { ...parsed.settings.timing, tickMs: 60_001 } };
  const timers: Timer[] = [];
  const logs: string[] = [];
  const reads: string[] = [];
  const time = { shift: 0, mono: 0 };
  // 켜 둔 동안 그 함수가 던진다.
  const faults = { setTimer: false, cancelTimer: false, log: false };
  const failing = (name: keyof typeof faults) => {
    if (faults[name]) throw new Error(`${name}_fault`);
  };
  const clients: { closed: boolean }[] = [];
  let store: SessionStore | undefined;
  const deps: SessionDeps = {
    readText: async (path) => {
      reads.push(path);
      const text = path === GENERATION_TARGET ? marker : files.get(path);
      if (text === undefined) throw new Error("ENOENT");
      return text;
    },
    openStore: async (d, now) => (store = await SessionStore.open(d, { now, ...(options.writeFile === undefined ? {} : { io: { writeDurable: options.writeFile } }) })),
    createTlsClient: (o) => {
      const made = createTlsClient(o);
      const client = { closed: false };
      clients.push(client);
      return {
        connect: (signal) => made.connect(signal),
        close: () => {
          client.closed = true;
          made.close();
        },
      };
    },
    wallNow: () => Date.now() + time.shift,
    monoNow: () => time.mono,
    setTimer: (ms, fire) => {
      failing("setTimer");
      const timer: Timer = { ms, fire, done: false };
      timers.push(timer);
      return () => {
        failing("cancelTimer");
        timer.done = true;
      };
    },
    random: () => 0,
    log: (line) => {
      failing("log");
      logs.push(line);
    },
    ...(options.body === undefined ? {} : { bodyPort: options.body }),
  };
  const started = await startSessionExecutor(settings, deps);
  if (!started.ok) throw new Error(started.reason);
  const { running } = started;
  cleanups.push(() => running.stop());
  const name = running.peer.name;

  const fire = (timer: Timer) => {
    timer.done = true;
    timer.fire();
  };
  const count = (line: string) => logs.filter((entry) => entry.startsWith(line)).length;
  // 걸린 다시 붙기 타이머.
  const nextRetry = async (): Promise<Timer> => {
    const scheduled = count("감독 소켓: connecting");
    await until(() => count("감독 소켓: retry_scheduled") === scheduled);
    const delay = Number(/\((\d+)ms\)/.exec(logs.findLast((line) => line.startsWith("감독 소켓: retry_scheduled"))!)![1]);
    return timers.findLast((timer) => !timer.done && timer.ms === delay)!;
  };
  // 다음 다시 붙기 타이머를 부르고 그 시도가 감독에 닿거나 실패할 때까지 기다린다.
  const retry = async () => {
    const before = { peers: peers.length, failed: count("감독 소켓: connect_failed") };
    fire(await nextRetry());
    await until(() => peers.length > before.peers || count("감독 소켓: connect_failed") > before.failed);
  };
  // 그 연결의 맞춤에 답하고 인사를 기다린다. 맞추자마자 닫히면 상한까지 기다리지 않고 그 사유로 실패한다.
  const sync = async (i: number) => {
    const closes = () => logs.filter((line) => line.startsWith("감독 소켓: closed"));
    const earlier = closes().length;
    await until(() => peers[i]?.got.some((e) => actionOf(e) === "stop_sync_request") ?? false);
    const peer = peers[i]!;
    const { challenge } = peer.got[0]!.body as { challenge: string };
    peer.socket.write(frame(fromSupervisor(new Clock(deps.wallNow()), name, "stop_sync_reply", { challenge }, { stop_generation: 0 })));
    await until(() => closes().length > earlier || (peer.got.some((e) => actionOf(e) === "hello") && running.link.live()));
    expect(closes().slice(earlier)).toEqual([]);
    expect(running.link.live()).toBe(true);
  };
  await until(() => peers.length === 1);
  await sync(0);
  const clock = new Clock(Date.now());
  return { dir, leaf, files, marker, ruleCheckId, server, peers, timers, logs, reads, time, faults, clients, deps, running, name, clock, fire, nextRetry, retry, sync, store: () => store! };
}
type Booted = Awaited<ReturnType<typeof boot>>;

const install = (r: Booted, leaf: Issued) => {
  r.files.set(CERT, leaf.pem);
  r.files.set(KEY, leaf.keyPem);
};
const tlsReads = (r: Booted) => r.reads.filter((path) => [CERT, KEY, BUNDLE].includes(path)).length;
const alarms = (r: Booted) => r.logs.filter((line) => line.startsWith("경보:"));
const renews = (r: Booted) => r.logs.filter((line) => /closed\(renew_/.test(line));

test("세션 TLS 재료: 발급 기관과 leaf가 바뀐 뒤 연결이 끊기면 다음 붙기가 파일 셋을 다시 읽어 새 leaf와 새 묶음으로 맞춘다", async () => {
  const r = await boot();
  // 첫 붙기는 기동 때 읽은 재료로 한다.
  expect(tlsReads(r)).toBe(3);
  expect(r.peers[0]!.leaf).toBe(sha256(r.leaf.der));
  // 감독과 세션의 재료가 모두 새 발급 기관의 것으로 바뀌었다. 옛 묶음은 새 감독 leaf를 믿지 않고, 감독은 옛 세션 leaf를 믿지 않는다.
  const g2 = makePki("olive-internal-ca-g2");
  const supervisorLeaf = g2.supervisor();
  expect(r.server.replaceMaterial({ certificatePem: supervisorLeaf.pem, privateKeyPem: supervisorLeaf.keyPem, trustBundlePem: g2.ca.pem }).kind).toBe("replaced");
  const next = g2.executor();
  install(r, next);
  r.files.set(BUNDLE, g2.ca.pem);
  r.peers[0]!.socket.destroy();
  await r.retry();
  expect(r.logs.filter((line) => line.startsWith("감독 소켓: connect_failed"))).toEqual([]);
  expect(r.peers.map((peer) => peer.leaf)).toEqual([sha256(r.leaf.der), sha256(next.der)]);
  await r.sync(1);
  expect(tlsReads(r)).toBe(6);
  expect(alarms(r)).toEqual([]);
});

test("세션 TLS 재료: 새 셋이 한 벌로 맞지 않으면 옛 재료로 붙고 경보 줄을 남기며, 맞는 셋이 온 다음 붙기에서 바꾼다", async () => {
  const r = await boot();
  const next = pki.executor();
  // Secret의 두 파일 가운데 하나만 바뀐 순간.
  r.files.set(CERT, next.pem);
  r.peers[0]!.socket.destroy();
  await r.retry();
  expect(alarms(r)).toEqual(["경보: 새 TLS 재료가 한 벌로 맞지 않아 받지 않고 옛 재료로 붙는다(key_mismatch)"]);
  expect(r.peers[1]!.leaf).toBe(sha256(r.leaf.der));
  await r.sync(1);
  r.files.set(KEY, next.keyPem);
  r.peers[1]!.socket.destroy();
  await r.retry();
  expect(r.peers[2]!.leaf).toBe(sha256(next.der));
  await r.sync(2);
  expect(alarms(r)).toHaveLength(1);
});

test("세션 TLS 재료: 옛 leaf가 만료된 채 끊겨도 새 파일이 오면 다시 붙는다", async () => {
  const r = await boot({ leaf: pki.executor({ notAfter: expiresIn(2 * HOUR) }) });
  r.time.shift = 3 * HOUR;
  r.peers[0]!.socket.destroy();
  // 새 파일이 아직 없으면 붙지 못한다.
  await r.retry();
  expect(r.logs.filter((line) => line.startsWith("감독 소켓: connect_failed"))).toEqual(["감독 소켓: connect_failed(no_material)"]);
  const next = pki.executor();
  install(r, next);
  await r.retry();
  expect(r.peers.map((peer) => peer.leaf)).toEqual([sha256(r.leaf.der), sha256(next.der)]);
  await r.sync(1);
});

test("세션 TLS 재료: 다시 읽기가 25초 안에 끝나지 않으면 기다리지 않고 옛 재료로 붙는다", async () => {
  const r = await boot();
  const read = r.deps.readText;
  r.deps.readText = (path) => (path === CERT ? new Promise<string>(() => {}) : read(path));
  r.peers[0]!.socket.destroy();
  const retried = r.retry();
  const limit = () => r.timers.find((timer) => !timer.done && timer.ms === 25_000);
  await until(() => limit() !== undefined || r.peers.length > 1);
  expect(limit()).toBeDefined();
  expect(r.peers).toHaveLength(1);
  r.time.mono += 25_000;
  r.fire(limit()!);
  await retried;
  expect(alarms(r)).toEqual(["경보: TLS 재료를 다시 읽지 못해 옛 재료로 붙는다(timed_out)"]);
  expect(r.peers[1]!.leaf).toBe(sha256(r.leaf.der));
});

// ---- 미리 다시 붙기(D-209). 감독 인증서는 실제로 2시간 남는다. ----

// 미리 다시 붙기의 기다림. 맞춘 순간의 판단은 맞춤 답의 처리 중이라 "바쁨"이고, 그 뒤 RECHECK_MS마다 다시 본다.
// 함정: 도구 답의 기다림도 60초라 ms만으로 고르면 섞인다. 도구를 부르기 전에 잡아 두고, 깬 뒤에는 그때 새로 걸린 것만 본다.
function renewWatch(r: Booted) {
  let timer = r.timers.findLast((t) => !t.done && t.ms === RECHECK_MS);
  return {
    armed: () => timer !== undefined,
    wake: () => {
      const at = r.timers.length;
      r.fire(timer!);
      timer = r.timers.slice(at).find((t) => t.ms === RECHECK_MS);
    },
  };
}
const nearExpiry = () => pki.supervisor({ notAfter: expiresIn(2 * HOUR) });

const accepted = (r: Booted) => r.peers[0]!.got.some((e) => actionOf(e) === "receipt_accepted");
const receipts = (r: Booted, action: string) => r.peers.flatMap((peer) => peer.got).filter((e) => actionOf(e) === action).length;
// 입력 하나가 거절 없이 한 번만 본체에 갔다.
const expectInsertedOnce = (r: Booted, body: ReturnType<typeof fakeBody>) => {
  const answers = r.peers.flatMap((peer) => peer.got).filter((e) => actionOf(e) === "receipt_input");
  expect(answers.map((e) => (e.body as unknown as { outcome: string }).outcome)).toEqual(["inserted"]);
  expect(body.seen.sends).toBe(1);
};

function sendStop(r: Booted, i: number, runId: string): void {
  const stop = fromSupervisor(new Clock(r.deps.wallNow()), r.name, "session_stop", { run_id: runId, reason: "session_broken" }, { stop_generation: 0, run_generation: RUN_GENERATION });
  r.peers[i]!.socket.write(frame(stop));
}
function sendStart(r: Booted): string {
  const runId = randomUUID();
  const body = {
    run_id: runId,
    generation_marker_digest: markerDigest(r.marker),
    takeover_receipt_id: null,
    rule_check_id: r.ruleCheckId,
    profile_revision: "session-profile-r1",
    policy_revision: "policy-r1",
    handoff_digest: null,
    credential: { account: "main", method: "subscription" as const, revision: "account-r1", digest: sha256(SECRET) },
  };
  r.peers[0]!.socket.write(frame(fromSupervisor(r.clock, r.name, "session_start", body, { stop_generation: 0, run_generation: RUN_GENERATION })));
  return runId;
}
function sendCredential(r: Booted, runId: string): void {
  const credential = encodeCredentialFrame(runId, sha256(SECRET), new TextEncoder().encode(SECRET));
  if (!credential.ok) throw new Error(credential.reason);
  r.peers[0]!.socket.write(credential.frame);
}
async function startRun(r: Booted): Promise<string> {
  const runId = sendStart(r);
  await until(() => accepted(r));
  sendCredential(r, runId);
  await until(() => receipts(r, "receipt_started") === 1);
  return runId;
}
// 세션 입력의 메타를 보낸다. 돌려준 함수가 그 값 틀을 보낸다.
function sendInputMeta(r: Booted, runId: string): () => void {
  const inputId = randomUUID();
  const bytes = new TextEncoder().encode(`입력 ${randomUUID()}`);
  const digest = valueDigestOf(bytes);
  const meta = sealSessionEnvelope(
    {
      sender: "supervisor",
      recipient: r.name,
      action: "session_input",
      request_id: randomUUID(),
      stop_generation: 0,
      run_generation: RUN_GENERATION,
      issued_at: Date.now(),
      nonce: randomBytes(16).toString("hex"),
      body: { run_id: runId, input_id: inputId, input_job_id: randomUUID(), value_digest: digest, value_length: bytes.length, expires_at: Date.now() + 10 * HOUR },
    },
    supervisorKeys.privateKey,
  );
  r.peers[0]!.socket.write(frame(meta));
  return () => {
    const value = encodeValueFrame(inputId, digest, bytes);
    if (!value.ok) throw new Error(value.reason);
    r.peers[0]!.socket.write(value.frame);
  };
}

test("세션 미리 다시 붙기: 만료까지 24시간 아래면 시작된 세션 실행이 있어도 진행 중인 일이 없을 때 renew_idle로 다시 붙어 새 재료를 쓰고, 같은 감독 인증서로는 되풀이하지 않는다", async () => {
  const body = fakeBody();
  const r = await boot({ supervisorLeaf: nearExpiry(), body: body.port });
  const watch = renewWatch(r);
  expect(watch.armed()).toBe(true);
  await startRun(r);
  expect(renews(r)).toEqual([]);
  const next = pki.executor();
  install(r, next);
  watch.wake();
  expect(renews(r)).toEqual(["감독 소켓: closed(renew_idle)"]);
  await r.retry();
  await r.sync(1);
  expect(r.peers[1]!.leaf).toBe(sha256(next.der));
  // 다시 붙은 인사가 그 실행을 그대로 쥐고 있다고 알린다(감독이 다시 인정하는 근거).
  const hello = r.peers[1]!.got.find((e) => actionOf(e) === "hello")!;
  expect((hello.body as { runs: { state: string }[] }).runs.map((run) => run.state)).toEqual(["running"]);
  // 1시간 경계를 기다릴 뿐 60초마다 다시 보지 않는다.
  expect(renewWatch(r).armed()).toBe(false);
  expect(renews(r)).toHaveLength(1);
});

// 진행 중인 일마다 그 일만 남긴 자리. begin이 끝났을 때 일이 진행 중이고, 돌려준 함수가 그 일을 끝내고 그 완료를 본 뒤 풀린다.
// 완료를 보는 until은 새 매크로태스크에서 깨므로, 완료 신호 뒤에 마이크로태스크로만 남은 마무리(처리 수 빼기)는 그때 이미 끝났다.
const BUSY: Record<string, { hold?: "launch" | "read" | "send"; begin: (r: Booted, body: ReturnType<typeof fakeBody>, open: () => void) => Promise<() => Promise<void>> }> = {
  "지시 처리 중": {
    begin: async (r) => {
      const held = gate();
      const { peer } = r.running;
      const handle = peer.handle.bind(peer);
      const state = { entered: false, left: false };
      peer.handle = async (...args) => {
        state.entered = true;
        await held.wait;
        await handle(...args);
        state.left = true;
      };
      r.peers[0]!.socket.write(frame(fromSupervisor(r.clock, r.name, "ack", { ids: [randomUUID()] }, { stop_generation: 0 })));
      await until(() => state.entered);
      return async () => {
        held.open();
        await until(() => state.left);
      };
    },
  },
  "자격 값을 기다리는 중": {
    begin: async (r) => {
      const runId = sendStart(r);
      await until(() => accepted(r));
      return async () => {
        sendCredential(r, runId);
        await until(() => receipts(r, "receipt_started") === 1);
      };
    },
  },
  "본체를 띄우는 중": {
    hold: "launch",
    begin: async (r, body, open) => {
      const runId = sendStart(r);
      await until(() => accepted(r));
      sendCredential(r, runId);
      await until(() => body.seen.launching);
      return async () => {
        open();
        await until(() => receipts(r, "receipt_started") === 1);
      };
    },
  },
  "입력의 값을 기다리는 중": {
    begin: async (r, body) => {
      const runId = await startRun(r);
      const before = r.timers.length;
      const sendValue = sendInputMeta(r, runId);
      // 메타를 받으면 그 시한의 타이머를 건다.
      await until(() => r.timers.length > before);
      return async () => {
        sendValue();
        await until(() => receipts(r, "receipt_input") === 1);
        expectInsertedOnce(r, body);
      };
    },
  },
  "입력 전 본체 상태를 읽는 중": {
    hold: "read",
    begin: async (r, body, open) => {
      const runId = await startRun(r);
      sendInputMeta(r, runId)();
      await until(() => body.seen.reading);
      return async () => {
        open();
        await until(() => receipts(r, "receipt_input") === 1);
        expectInsertedOnce(r, body);
      };
    },
  },
  "입력을 넣는 중": {
    hold: "send",
    begin: async (r, body, open) => {
      const runId = await startRun(r);
      sendInputMeta(r, runId)();
      await until(() => body.seen.sends > 0);
      return async () => {
        open();
        await until(() => receipts(r, "receipt_input") === 1);
        expectInsertedOnce(r, body);
      };
    },
  },
  "도구 호출의 답을 기다리는 중": {
    begin: async (r, body) => {
      await startRun(r);
      const cut = new AbortController();
      const reply = body.tool(cut.signal);
      await until(() => receipts(r, "tool_call") === 1);
      return async () => {
        cut.abort();
        await reply;
      };
    },
  },
};

test.each(Object.keys(BUSY))("세션 미리 다시 붙기(%s): 24시간 아래여도 그 일이 끝날 때까지 미루고, 끝난 뒤 다시 볼 때 renew_idle로 붙는다", async (name) => {
  const { hold, begin } = BUSY[name]!;
  const held = gate();
  const body = fakeBody(hold === undefined ? {} : { [hold]: held.wait });
  const r = await boot({ supervisorLeaf: nearExpiry(), body: body.port });
  const watch = renewWatch(r);
  expect(watch.armed()).toBe(true);
  const finish = await begin(r, body, held.open);
  for (let i = 0; i < 3; i++) {
    watch.wake();
    expect(renews(r)).toEqual([]);
    expect(r.running.link.live()).toBe(true);
    expect(watch.armed()).toBe(true);
  }
  await finish();
  watch.wake();
  expect(renews(r)).toEqual(["감독 소켓: closed(renew_idle)"]);
});

test("세션 미리 다시 붙기: 만료까지 1시간 아래면 도구 호출이 진행 중이어도 renew_forced로 다시 붙고, 그 호출은 supervisor_unavailable로 끝난다", async () => {
  const body = fakeBody();
  const r = await boot({ supervisorLeaf: nearExpiry(), body: body.port });
  const watch = renewWatch(r);
  expect(watch.armed()).toBe(true);
  await startRun(r);
  const reply = body.tool(new AbortController().signal);
  await until(() => receipts(r, "tool_call") === 1);
  watch.wake();
  expect(renews(r)).toEqual([]);
  r.time.shift = HOUR;
  watch.wake();
  expect(renews(r)).toEqual(["감독 소켓: closed(renew_forced)"]);
  expect(await reply).toEqual({ kind: "error", code: "supervisor_unavailable" });
  await r.retry();
  await r.sync(1);
  expect(renews(r)).toHaveLength(1);
});

test.each([
  ["상한 타이머를 걸지 못함", "supervisor_unavailable"],
  ["감독에 싣다가 던짐", "supervisor_unavailable"],
  ["상한 타이머를 풀지 못함", "control_unavailable"],
  ["끝의 로그가 던짐", "control_unavailable"],
] as const)("세션 미리 다시 붙기: 도구 호출이 예외로 끝나도(%s) 답이 나가고, 다음에 다시 볼 때 renew_idle로 붙는다", async (fault, code) => {
  const body = fakeBody();
  const r = await boot({ supervisorLeaf: nearExpiry(), body: body.port });
  const watch = renewWatch(r);
  expect(watch.armed()).toBe(true);
  await startRun(r);
  const { peer } = r.running;
  const deliverIo = peer.deliverIo.bind(peer);
  if (fault === "상한 타이머를 걸지 못함") r.faults.setTimer = true;
  if (fault === "감독에 싣다가 던짐") {
    peer.deliverIo = () => {
      throw new Error("deliver_fault");
    };
  }
  const cut = new AbortController();
  // 부르는 동기 구간에서 타이머를 걸고 싣는다.
  const reply = body.tool(cut.signal).catch(() => "던짐");
  r.faults.setTimer = false;
  peer.deliverIo = deliverIo;
  if (fault === "상한 타이머를 풀지 못함") r.faults.cancelTimer = true;
  if (fault === "끝의 로그가 던짐") r.faults.log = true;
  if (code === "control_unavailable") cut.abort();
  r.faults.cancelTimer = false;
  r.faults.log = false;
  watch.wake();
  expect(renews(r)).toEqual(["감독 소켓: closed(renew_idle)"]);
  expect(await Promise.race([reply, pause().then(() => "답 없음")])).toEqual({ kind: "error", code });
});

// ---- 앞 연결에서 시작한 지시 처리와 다시 붙기 ----

const WAITING = "앞 연결의 지시 처리가 끝나기를 기다린 뒤 다시 붙는다";
// session.json 쓰기 하나를 붙든다. nonce·정지 세대의 쓰기(같은 폴더의 다른 파일)는 지나가므로, 다시 붙기를 막지 않으면 새 연결은 맞춤까지 간다.
function heldWrite() {
  const held = gate();
  const state = { armed: false, entered: false, fail: false };
  const writeFile: typeof writeDurable = async (path, data) => {
    if (state.armed && path.endsWith("/session.json")) {
      state.armed = false;
      state.entered = true;
      await held.wait;
      if (state.fail) throw new Error("EIO");
    }
    return writeDurable(path, data);
  };
  return { writeFile, state, open: held.open };
}
// 다시 붙기 타이머를 부르고, 그 시도가 앞 처리를 기다리거나 (기다리지 않으면) 감독에 닿을 때까지 둔다.
async function retryWhileHandling(r: Booted) {
  r.fire(await r.nextRetry());
  await until(() => r.logs.includes(WAITING) || r.peers.length > 1);
}

test("세션 다시 붙기: 시작을 적는 중에 renew_forced로 닫히면 닫기는 늦추지 않고 그 처리가 끝난 뒤에만 다시 붙는다. 새 연결의 정지 뒤 94로 끝난 저장소는 그 실행 한 행으로 다시 열린다", async () => {
  const write = heldWrite();
  const r = await boot({ supervisorLeaf: nearExpiry(), body: fakeBody().port, writeFile: write.writeFile });
  cleanups.push(write.open);
  const watch = renewWatch(r);
  expect(watch.armed()).toBe(true);
  write.state.armed = true;
  const runId = sendStart(r);
  await until(() => write.state.entered);
  r.time.shift = HOUR;
  watch.wake();
  expect(renews(r)).toEqual(["감독 소켓: closed(renew_forced)"]);
  await retryWhileHandling(r);
  expect(r.peers).toHaveLength(1);
  write.open();
  await until(() => r.peers.length === 2);
  await r.sync(1);
  const hello = r.peers[1]!.got.find((e) => actionOf(e) === "hello")!;
  expect((hello.body as { runs: { run_id: string; state: string }[] }).runs.map((run) => [run.run_id, run.state])).toEqual([[runId, "preparing"]]);
  sendStop(r, 1, runId);
  expect(await r.running.done).toBe(94);
  const reopened = await SessionStore.open(r.dir);
  expect(reopened.runs().map((run) => [run.run_id, run.start !== null, run.stops.length])).toEqual([[runId, true, 1]]);
});

const GIVE_UP: Record<string, { code: number; end: (r: Booted, write: ReturnType<typeof heldWrite>) => void }> = {
  "앞 연결의 정지 쓰기가 늦게 실패함": {
    code: 89,
    end: (_, write) => {
      write.state.fail = true;
      write.open();
    },
  },
  "25초 안에 끝나지 않음": {
    code: 89,
    end: (r) => {
      r.time.mono += 25_000;
      r.fire(r.timers.find((timer) => !timer.done && timer.ms === 25_000)!);
    },
  },
  "기다리는 중 종료를 요청함": { code: 0, end: (r) => void r.running.stop() },
};
test.each(Object.keys(GIVE_UP))("세션 다시 붙기: 앞 연결의 정지를 적는 중에 끊긴 뒤 %s이면 새 연결을 열지 않고 정한 코드로 끝난다", async (name) => {
  const { code, end } = GIVE_UP[name]!;
  const write = heldWrite();
  const r = await boot({ body: fakeBody().port, writeFile: write.writeFile });
  cleanups.push(write.open);
  write.state.armed = true;
  sendStop(r, 0, randomUUID());
  await until(() => write.state.entered);
  r.peers[0]!.socket.destroy();
  await retryWhileHandling(r);
  expect(r.peers).toHaveLength(1);
  end(r, write);
  expect(await r.running.done).toBe(code);
  expect(r.peers).toHaveLength(1);
  expect(r.clients).toEqual([{ closed: true }]);
});

// 함정: 본체 정리는 core의 유예만큼 걸린다. 그동안 소켓이 살아 있으면 끝내기로 한 실행기가 감독에 다시 붙는다.
test.each(["다시 붙기 타이머가 깨기 직전", "인증서를 다시 읽는 중"])("세션 종료: 본체 정리가 끝나지 않았어도 종료를 요청한 뒤에는 새 재료를 받거나 다시 붙지 않는다(%s)", async (when) => {
  const stopHeld = gate();
  const readHeld = gate();
  // boot가 실패해도 문을 연다. 닫힌 채면 정리의 running.stop()이 본체 정리를 기다리다 상한까지 간다.
  const r = await boot({ body: fakeBody({ stop: stopHeld.wait }).port }).catch((error) => {
    stopHeld.open();
    throw error;
  });
  cleanups.push(stopHeld.open);
  install(r, pki.executor());
  const read = r.deps.readText;
  r.deps.readText = async (path) => {
    const text = await read(path);
    if (path === CERT) await readHeld.wait;
    return text;
  };
  r.peers[0]!.socket.destroy();
  const timer = await r.nextRetry();
  const reading = when === "인증서를 다시 읽는 중";
  if (reading) {
    r.fire(timer);
    await until(() => tlsReads(r) === 6);
  }
  const ended = r.running.stop();
  // 콜백이 이미 줄에 서 취소가 늦은 타이머다.
  if (!reading) timer.fire();
  readHeld.open();
  // 종료가 소켓을 멈추지 않았다면 이 사이에 새 클라이언트를 만들어 붙는다.
  await pause(100);
  expect(tlsReads(r)).toBe(reading ? 6 : 3);
  expect(r.clients).toEqual([{ closed: false }]);
  expect(r.peers).toHaveLength(1);
  stopHeld.open();
  expect(await ended).toBe(0);
  expect(r.clients).toEqual([{ closed: true }]);
  expect(r.peers).toHaveLength(1);
});

// 두 읽기가 잇달아 실패하면 먼저 실패한 파일이 사유다. 재료를 나눠 기다리면 안쪽 기다림의 한 차례 때문에 뒤에 실패한 파일이 사유가 된다.
test.each(["작업자", "세션"])("%s 실행기의 기동: 인증서 읽기가 실패한 다음 차례에 서명 키 읽기가 실패하면 사유는 certificate_unreadable이다", async (kind) => {
  const signing = ENV.OLIVE_SIGNING_KEY_FILE;
  const deps = {
    readText: (path: string): Promise<string> =>
      path === CERT
        ? Promise.reject(new Error("ENOENT"))
        : path === signing
          ? Promise.resolve().then(() => {
              throw new Error("ENOENT");
            })
          : new Promise(() => {}),
    monoNow: () => 0,
    setTimer: () => () => {},
    log: () => {},
  };
  const worker = settingsFromEnv({ ...ENV, OLIVE_ROLE: "diagnosis", OLIVE_PROFILE_FILE: "/olive/profile.json", OLIVE_AGENT_SOCKET: "/olive/link/agent.sock" });
  const session = sessionSettingsFromEnv(ENV);
  if (!worker.ok || !session.ok) throw new Error("설정이 틀렸다");
  const result = kind === "작업자" ? await startExecutor(worker.settings, deps as unknown as ExecutorDeps) : await startSessionExecutor(session.settings, deps as unknown as SessionDeps);
  expect(result).toEqual({ ok: false, step: "material", code: 82, reason: "certificate_unreadable" });
});
