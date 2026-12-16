// 세션 실행기 조립을 루프백의 실제 상호 TLS 감독 흉내(src/supervisor/transport/tls-server.ts)에 붙여 본다.
// 기대값의 근거: 주체 이름은 계약(principal.ts의 executor/session/<인스턴스>/<저장소 ID>), 다시 붙기 간격은 작업자 실행기와 같은
// 정책(D-197, 최대 15초, src/main/executor.ts의 RECONNECT), 세션 지시에 영수증을 내지 않는 것은 SE1의 범위(기록만 한다)다.
import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import type * as tls from "node:tls";
import { type Envelope, parsePrincipal, verifyEnvelope } from "../../src/contract/v1/index.ts";
import { ExecutorStore } from "../../src/executor/store.ts";
import { RECONNECT } from "../../src/main/executor.ts";
import { type SessionSettings, sessionSettingsFromEnv } from "../../src/session/config.ts";
import { type RunningSession, type SessionDeps, startSessionExecutor } from "../../src/session/runtime.ts";
import { startTlsServer, type TlsServer } from "../../src/supervisor/transport/tls-server.ts";
import { createFrameDecoder, encodeFrame } from "../../src/transport/framing.ts";
import { createTlsClient } from "../../src/transport/tls-client.ts";
import { makePki, SUPERVISOR_DNS, SUPERVISOR_URI } from "../transport/certs.ts";
import { Clock, fromSupervisor, scratch, sha256, supervisorKeys, until } from "../executor/support.ts";

const pki = makePki();
const leaf = pki.executor();
const signing = generateKeyPairSync("ed25519");
const pemOf = (key: { export(options: { type: "pkcs8" | "spki"; format: "pem" }): string | Buffer }, type: "pkcs8" | "spki") =>
  String(key.export({ type, format: "pem" }));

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
};

const FILES = new Map([
  ["/olive/signing.pem", pemOf(signing.privateKey, "pkcs8")],
  ["/olive/trust/supervisor-signing.pub", pemOf(supervisorKeys.publicKey, "spki")],
  ["/olive/tls/tls.crt", leaf.pem],
  ["/olive/tls/tls.key", leaf.keyPem],
  ["/olive/trust/ca-bundle.pem", pki.ca.pem],
]);

interface Peer {
  socket: tls.TLSSocket;
  got: Envelope[];
}

interface Timer {
  ms: number;
  fire: () => void;
  done: boolean;
}

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const frame = (value: unknown) => {
  const made = encodeFrame(new TextEncoder().encode(JSON.stringify(value)));
  if (!made.ok) throw new Error(made.reason);
  return made.frame;
};

// 감독 흉내에 붙은 세션 실행기. hangUp이면 감독 흉내가 받은 연결을 곧바로 끊는다. 타이머는 시험이 부를 때만 돈다(가짜 시계).
async function boot(options: { hangUp?: boolean } = {}) {
  const supervisorLeaf = pki.supervisor();
  const peers: Peer[] = [];
  const server: TlsServer = await startTlsServer({
    host: "127.0.0.1",
    port: 0,
    material: { certificatePem: supervisorLeaf.pem, privateKeyPem: supervisorLeaf.keyPem, trustBundlePem: pki.ca.pem },
    now: Date.now,
    onConnection: (c) => {
      const decoder = createFrameDecoder();
      const peer: Peer = { socket: c.socket, got: [] };
      c.socket.on("data", (chunk: Uint8Array) => {
        for (const e of decoder.push(chunk).envelopes) peer.got.push(e.value as Envelope);
      });
      peers.push(peer);
      if (options.hangUp) c.socket.destroy();
    },
  });
  const parsed = sessionSettingsFromEnv({ ...ENV, OLIVE_SUPERVISOR_ADDR: `127.0.0.1:${server.port}` });
  if (!parsed.ok) throw new Error(parsed.name);
  // tick 간격을 다시 붙기 간격과 겹치지 않는 값으로 둔다(시험이 다시 붙기 타이머를 ms로 고른다).
  const settings: SessionSettings = { ...parsed.settings, storeDir: scratch("olive-session-"), timing: { ...parsed.settings.timing, tickMs: 60_001 } };
  const timers: Timer[] = [];
  const logs: string[] = [];
  let store: ExecutorStore | undefined;
  const deps: SessionDeps = {
    readText: async (path) => {
      const text = FILES.get(path);
      if (text === undefined) throw new Error("ENOENT");
      return text;
    },
    openStore: async (dir, now) => (store = await ExecutorStore.open(dir, { now })),
    createTlsClient,
    wallNow: Date.now,
    setTimer: (ms, fire) => {
      const timer: Timer = { ms, fire, done: false };
      timers.push(timer);
      return () => (timer.done = true);
    },
    random: () => 0,
    log: (line) => logs.push(line),
  };
  const started = await startSessionExecutor(settings, deps);
  if (!started.ok) {
    await server.close();
    throw new Error(started.reason);
  }
  const running: RunningSession = started.running;
  cleanups.push(() => server.close());
  cleanups.push(() => running.stop());
  return { server, peers, timers, logs, running, settings, store: () => store! };
}

const retries = (logs: string[]) => logs.flatMap((line) => /^감독 소켓: retry_scheduled\((\d+)ms\)$/.exec(line)?.[1] ?? []).map(Number);

// 맞춤 답을 보내고 인사를 기다린다.
async function syncAndGreet(peer: Peer, name: string, clock: Clock) {
  await until(() => peer.got.some((e) => e.header.action === "stop_sync_request"));
  const request = peer.got.find((e) => e.header.action === "stop_sync_request")!;
  peer.socket.write(frame(fromSupervisor(clock, name, "stop_sync_reply", { challenge: (request.body as { challenge: string }).challenge }, { stop_generation: 0 })));
  await until(() => peer.got.some((e) => e.header.action === "hello"));
  return peer.got.find((e) => e.header.action === "hello")!;
}

test("세션 실행기: 감독에 먼저 붙어 맞춤 요청과 인사를 executor/session/<인스턴스>/<저장소 ID> 주체로 서명해 보낸다", async () => {
  const r = await boot();
  await until(() => r.peers.length === 1);
  const peer = r.peers[0]!;
  const hello = await syncAndGreet(peer, r.running.peer.name, new Clock(Date.now()));
  const expected = `executor/session/session/${r.store().storageId}`;
  expect(peer.got.map((e) => e.header.action)).toEqual(["stop_sync_request", "hello"]);
  for (const envelope of peer.got) {
    expect(envelope.header.sender).toBe(expected);
    expect(parsePrincipal(envelope.header.sender)).toEqual({ kind: "session_executor", instance: "session", storage: r.store().storageId });
  }
  // 감독 쪽 검증 규칙으로 서명을 본다: 실행기 공개 키로 맞고, 다른 키로는 거절된다.
  const context = (key: typeof signing.publicKey) => ({
    now: Date.now(),
    expectedRecipient: "supervisor",
    publicKeyFor: (sender: string) => (sender === expected ? key : undefined),
    stopGeneration: 0,
    stopSyncChallenge: null,
    runGeneration: () => undefined,
    nonces: { consume: () => true },
  });
  const verified = await verifyEnvelope(hello, context(signing.publicKey));
  expect(verified.ok && verified.action).toBe("hello");
  expect(verified.ok && verified.body).toEqual({ profile_revision: "session-profile-r1", policy_revision: "policy-r1", runs: [], unacked_ids: [] });
  const forged = await verifyEnvelope(hello, context(generateKeyPairSync("ed25519").publicKey));
  expect(forged.ok).toBe(false);
  expect(r.running.link.live()).toBe(true);
});

test("세션 실행기: 맞추기 전에 끊기면 다시 붙기 간격이 1초에서 두 배씩 자라 15초에서 멈추고, 간격마다 다시 붙는다(가짜 시계)", async () => {
  const r = await boot({ hangUp: true });
  expect(r.settings.reconnect).toBe(RECONNECT);
  for (let attempt = 1; attempt <= 6; attempt++) {
    await until(() => retries(r.logs).length >= attempt);
    const delay = retries(r.logs)[attempt - 1]!;
    const timer = r.timers.findLast((t) => !t.done && t.ms === delay)!;
    expect(timer).toBeDefined();
    timer.done = true;
    timer.fire();
    await until(() => r.peers.length === attempt + 1);
  }
  // 마지막으로 연 연결도 곧 끊겨 일곱째 간격이 잡힐 수 있다. 처음 여섯과 상한만 본다.
  expect(retries(r.logs).slice(0, 6)).toEqual([1_000, 2_000, 4_000, 8_000, 15_000, 15_000]);
  expect(Math.max(...retries(r.logs))).toBe(15_000);
});

test("세션 실행기: 맞춘 연결이 끊기면 1초 뒤(15초 안) 다시 붙어 새 맞춤 요청부터 다시 한다(가짜 시계)", async () => {
  const r = await boot();
  await until(() => r.peers.length === 1);
  await syncAndGreet(r.peers[0]!, r.running.peer.name, new Clock(Date.now()));
  r.peers[0]!.socket.destroy();
  await until(() => retries(r.logs).length === 1);
  const delay = retries(r.logs)[0]!;
  expect(delay).toBe(1_000);
  expect(delay).toBeLessThanOrEqual(15_000);
  expect(r.running.link.live()).toBe(false);
  r.timers.findLast((t) => !t.done && t.ms === delay)!.fire();
  await until(() => r.peers.length === 2);
  await syncAndGreet(r.peers[1]!, r.running.peer.name, new Clock(Date.now()));
  expect(r.peers[1]!.got.map((e) => e.header.action)).toEqual(["stop_sync_request", "hello"]);
});

test("세션 실행기: 서명이 맞는 세션 지시를 받아도 기록만 하고 영수증·보고를 내지 않는다", async () => {
  const r = await boot();
  await until(() => r.peers.length === 1);
  const peer = r.peers[0]!;
  const clock = new Clock(Date.now());
  const name = r.running.peer.name;
  await syncAndGreet(peer, name, clock);
  const runId = randomUUID();
  const start = fromSupervisor(
    clock,
    name,
    "session_start",
    {
      run_id: runId,
      generation_marker_digest: sha256("marker"),
      takeover_receipt_id: null,
      rule_check_id: randomUUID(),
      profile_revision: "session-profile-r1",
      policy_revision: "policy-r1",
      handoff_digest: null,
      credential: { account: "main", method: "subscription", revision: "account-r1", digest: sha256("credential") },
    },
    { stop_generation: 0, run_generation: 1 },
  );
  peer.socket.write(frame(start));
  await until(() => r.logs.some((line) => line.startsWith("지시를 받았고 처리하지 않는다(session_start")));
  expect(r.logs).toContain(`지시를 받았고 처리하지 않는다(session_start, 요청 ${start.header.request_id})`);
  // 처리 뒤에 보낼 것이 있었다면 같은 차례 안에 나갔다. 한 번 더 왕복할 시간을 두고 본다.
  await Bun.sleep(200);
  expect(peer.got.map((e) => e.header.action)).toEqual(["stop_sync_request", "hello"]);
  expect(r.store().outboxAll()).toEqual([]);
  expect(r.store().unacked()).toEqual([]);
  expect(r.running.link.live()).toBe(true);
});
