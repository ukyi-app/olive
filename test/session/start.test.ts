// session_start 처리(src/session/start.ts)를 루프백의 실제 상호 TLS 감독 흉내에 붙여 본다. 본체는 가짜 포트다.
// 기대값의 근거: 영수증·보고 본문은 계약 파서(감독 쪽 verifyEnvelope), 접수 조건은 설계 2.3의 1(표식 digest·규칙 확인·인수·revision),
// 자격은 D-95(접수 뒤 같은 연결의 값 틀, 시작 봉투의 지문과 바이트가 맞을 때만, 메모리에만), 재수신은 transport.ts의 규칙 4(같은 영수증),
// 띄우지 못함은 report_session_broken(main_exited)이고 스스로 끝나지 않는다(D-52), 인사의 runs는 transport.ts의 실행 상태 꼴이다.
import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type * as tls from "node:tls";
import { type Envelope, SESSION_STOP_REASONS, type Verified, verifyEnvelope } from "../../src/contract/v1/index.ts";
import { type StoreError, writeDurable } from "../../src/executor/store.ts";
import { GENERATION_TARGET } from "../../src/main/agent-install.ts";
import { RECONNECT } from "../../src/main/executor.ts";
import { type SessionSettings, sessionSettingsFromEnv } from "../../src/session/config.ts";
import { markerDigest, settleGeneration } from "../../src/session/generation.ts";
import { createBodyProcessPort } from "../../src/session/body-port.ts";
import { type SessionDeps, startSessionExecutor } from "../../src/session/runtime.ts";
import type { BodyLaunch, BodyPort } from "../../src/session/start.ts";
import { SessionStore } from "../../src/session/store.ts";
import { startTlsServer, type TlsServer } from "../../src/supervisor/transport/tls-server.ts";
import { createFrameDecoder, encodeCredentialFrame, encodeFrame } from "../../src/transport/framing.ts";
import { createTlsClient } from "../../src/transport/tls-client.ts";
import { makePki, SUPERVISOR_DNS, SUPERVISOR_URI } from "../transport/certs.ts";
import { Clock, fromSupervisor, gate, pause, POD_UID, scratch, sha256, supervisorKeys, until } from "../executor/support.ts";
import type { BodyBreak } from "../../src/session/watch.ts";
import { fakeHcFiles, installFakes, spawnFakeBody, startOf } from "./fake-body.ts";

const pki = makePki();
const leaf = pki.executor();
const signing = generateKeyPairSync("ed25519");
const pemOf = (key: { export(options: { type: "pkcs8" | "spki"; format: "pem" }): string | Buffer }, type: "pkcs8" | "spki") =>
  String(key.export({ type, format: "pem" }));
const FILES = new Map([
  ["/olive/signing.pem", pemOf(signing.privateKey, "pkcs8")],
  ["/olive/trust/supervisor-signing.pub", pemOf(supervisorKeys.publicKey, "spki")],
  ["/olive/tls/tls.crt", leaf.pem],
  ["/olive/tls/tls.key", leaf.keyPem],
  ["/olive/trust/ca-bundle.pem", pki.ca.pem],
]);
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
const CREDENTIAL_WAIT_MS = 30_000;
const BODY_START_WAIT_MS = 120_000;

// 시험용 가짜 자격(진짜 토큰이 아니다). 정확 일치를 찾을 값이다.
const SECRET = `fake-oauth-${randomUUID()}`;
const SECRET_BYTES = () => new TextEncoder().encode(SECRET);

interface Peer {
  socket: tls.TLSSocket;
  got: Envelope[];
}
interface Timer {
  ms: number;
  fire: () => void;
  done: boolean;
}
interface Launch {
  runId: string;
  bytes: string;
  given: Uint8Array;
  signal: AbortSignal;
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
const credentialFrame = (runId: string, digest: string, value: Uint8Array) => {
  const made = encodeCredentialFrame(runId, digest, value);
  if (!made.ok) throw new Error(made.reason);
  return made.frame;
};

// 규칙 확인을 마친 저장소(rule_present를 감독이 확인함), 그 세대의 표식, 그 규칙 확인 ID.
async function prepared() {
  const dir = scratch("olive-session-start-");
  const marker = sha256(randomUUID());
  const store = await SessionStore.open(dir);
  await settleGeneration(store, { marker: sha256(randomUUID()), podUid: POD_UID, now: Date.now() });
  await settleGeneration(store, { marker, podUid: POD_UID, now: Date.now() });
  const ruleCheckId = store.outboxAll().find((event) => event.action === "report_rule_check")!.id;
  await store.ack(store.unacked().map((event) => event.id));
  return { dir, marker, ruleCheckId };
}

// 본체 포트. answer가 없으면 started다. hang이면 신호가 끊길 때까지 풀리지 않는다.
function fakeBody(answer: "started" | "failed" | "hang" = "started") {
  const launches: Launch[] = [];
  const port: BodyPort = {
    launch: ({ runId, credential, signal }) => {
      launches.push({ runId, bytes: new TextDecoder().decode(credential), given: credential, signal });
      if (answer === "hang") return new Promise<BodyLaunch>((resolve) => signal.addEventListener("abort", () => resolve({ kind: "failed", reason: "aborted" })));
      return Promise.resolve(answer === "started" ? { kind: "started" } : { kind: "failed", reason: "child_exited" });
    },
  };
  return { port, launches };
}

async function boot(body: BodyPort | undefined = fakeBody().port, writeFile: typeof writeDurable = writeDurable) {
  const p = await prepared();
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
    },
  });
  const parsed = sessionSettingsFromEnv({ ...ENV, OLIVE_SUPERVISOR_ADDR: `127.0.0.1:${server.port}` });
  if (!parsed.ok) throw new Error(parsed.name);
  const settings: SessionSettings = { ...parsed.settings, storeDir: p.dir, timing: { ...parsed.settings.timing, tickMs: 60_001 } };
  const timers: Timer[] = [];
  const logs: string[] = [];
  let store: SessionStore | undefined;
  const deps: SessionDeps = {
    readText: async (path) => {
      const text = path === GENERATION_TARGET ? p.marker : FILES.get(path);
      if (text === undefined) throw new Error("ENOENT");
      return text;
    },
    openStore: async (dir, now) => (store = await SessionStore.open(dir, { now, io: { writeDurable: writeFile } })),
    createTlsClient,
    wallNow: Date.now,
    monoNow: () => performance.now(),
    setTimer: (ms, fire) => {
      const timer: Timer = { ms, fire, done: false };
      timers.push(timer);
      return () => (timer.done = true);
    },
    random: () => 0,
    log: (line) => logs.push(line),
    ...(body === undefined ? {} : { bodyPort: body }),
  };
  const started = await startSessionExecutor(settings, deps);
  cleanups.push(() => server.close());
  if (!started.ok) throw new Error(started.reason);
  const running = started.running;
  cleanups.push(() => running.stop());
  await until(() => peers.length === 1);
  const clock = new Clock(Date.now());
  const name = running.peer.name;
  await greet(peers[0]!, name, clock);
  return { ...p, running, peers, timers, logs, clock, name, store: () => store! };
}

async function greet(peer: Peer, name: string, clock: Clock) {
  await until(() => peer.got.some((e) => e.header.action === "stop_sync_request"));
  const request = peer.got.find((e) => e.header.action === "stop_sync_request")!;
  peer.socket.write(frame(fromSupervisor(clock, name, "stop_sync_reply", { challenge: (request.body as { challenge: string }).challenge }, { stop_generation: 0 })));
  await until(() => peer.got.some((e) => e.header.action === "hello"));
  return peer.got.find((e) => e.header.action === "hello")!;
}

type Booted = Awaited<ReturnType<typeof boot>>;

function startBody(r: Booted, runId: string, change: Record<string, unknown> = {}) {
  return {
    run_id: runId,
    generation_marker_digest: markerDigest(r.marker),
    takeover_receipt_id: null,
    rule_check_id: r.ruleCheckId,
    profile_revision: "session-profile-r1",
    policy_revision: "policy-r1",
    handoff_digest: null,
    credential: { account: "main", method: "subscription" as const, revision: "account-r1", digest: sha256(SECRET) },
    ...change,
  };
}

function sendStart(r: Booted, runId: string, options: { change?: Record<string, unknown>; request_id?: string; issued_at?: number; peer?: Peer } = {}) {
  const envelope = fromSupervisor(r.clock, r.name, "session_start", startBody(r, runId, options.change) as never, {
    stop_generation: 0,
    run_generation: 4,
    ...(options.request_id === undefined ? {} : { request_id: options.request_id }),
    ...(options.issued_at === undefined ? {} : { issued_at: options.issued_at }),
  });
  (options.peer ?? r.peers[0]!).socket.write(frame(envelope));
  return envelope;
}

const after = (peer: Peer, action: string, from = 0) => peer.got.slice(from).filter((e) => e.header.action === action);

function asSupervisor(name: string, envelope: Envelope, runs: Record<string, number>) {
  return verifyEnvelope(envelope, {
    now: Date.now(),
    expectedRecipient: "supervisor",
    publicKeyFor: (sender: string) => (sender === name ? signing.publicKey : undefined),
    stopGeneration: 0,
    stopSyncChallenge: null,
    runGeneration: (runId: string) => runs[runId],
    nonces: { consume: () => true },
  });
}

// 폴더 아래 모든 파일에서 그 값의 정확 일치 수.
function hits(dir: string, value: string): number {
  let count = 0;
  for (const entry of readdirSync(dir, { recursive: true }) as string[]) {
    const path = join(dir, entry);
    if (statSync(path).isFile() && readFileSync(path).includes(value)) count++;
  }
  return count;
}

test("session_start: 대조가 맞으면 접수 영수증을 내고, 같은 연결의 자격 값을 본체에 한 번 넘긴 뒤 시작 영수증을 낸다. 자격은 저장소·로그에 없고 넘긴 배열은 0이다", async () => {
  const body = fakeBody();
  const r = await boot(body.port);
  const peer = r.peers[0]!;
  const runId = randomUUID();
  const start = sendStart(r, runId);
  await until(() => after(peer, "receipt_accepted").length === 1);
  const accepted = after(peer, "receipt_accepted")[0]!;
  const acceptedOk = await asSupervisor(r.name, accepted, { [runId]: 4 });
  expect(acceptedOk.ok && acceptedOk.body).toEqual({
    receipt_id: (accepted.body as { receipt_id: string }).receipt_id,
    run_id: runId,
    instruction_request_id: start.header.request_id,
    instruction: "session_start",
  });
  expect(accepted.header.run_generation).toBe(4);
  expect(body.launches).toHaveLength(0);

  peer.socket.write(credentialFrame(runId, sha256(SECRET), SECRET_BYTES()));
  await until(() => after(peer, "receipt_started").length === 1);
  const started = after(peer, "receipt_started")[0]!;
  const startedOk = await asSupervisor(r.name, started, { [runId]: 4 });
  expect(startedOk.ok && startedOk.body).toMatchObject({ run_id: runId, instruction_request_id: start.header.request_id });
  expect(started.header.run_generation).toBe(4);
  expect(body.launches.map((l) => [l.runId, l.bytes])).toEqual([[runId, SECRET]]);
  expect(body.launches[0]!.given.every((byte) => byte === 0)).toBe(true);
  expect(after(peer, "report_session_broken")).toHaveLength(0);

  // 자격 값의 정확 일치: 저장소 폴더의 모든 파일 0, 로그 0. 지문(digest)은 저장소에 있다.
  expect(hits(r.dir, SECRET)).toBe(0);
  expect(r.logs.some((line) => line.includes(SECRET))).toBe(false);
  expect(r.store().run(runId)?.start?.credential_digest).toBe(sha256(SECRET));

  // 다시 붙은 인사의 runs는 이 실행을 running으로 싣는다(마지막 영수증 = 시작 영수증).
  r.peers[0]!.socket.destroy();
  await until(() => r.timers.some((t) => !t.done && t.ms === 1_000));
  r.timers.findLast((t) => !t.done && t.ms === 1_000)!.fire();
  await until(() => r.peers.length === 2);
  const hello = await greet(r.peers[1]!, r.name, r.clock);
  const helloOk = await asSupervisor(r.name, hello, { [runId]: 4 });
  expect(helloOk.ok && (helloOk.body as { runs: unknown }).runs).toEqual([
    { run_id: runId, state: "running", run_generation: 4, last_receipt_id: (started.body as { receipt_id: string }).receipt_id },
  ]);
});

test("session_start: 같은 요청 ID·같은 본문을 다시 받으면 같은 접수 영수증을 다시 내고 두 번째로 띄우지 않는다. 다른 본문이면 영수증이 없다", async () => {
  const body = fakeBody();
  const r = await boot(body.port);
  const peer = r.peers[0]!;
  const runId = randomUUID();
  const start = sendStart(r, runId);
  await until(() => after(peer, "receipt_accepted").length === 1);
  peer.socket.write(credentialFrame(runId, sha256(SECRET), SECRET_BYTES()));
  await until(() => after(peer, "receipt_started").length === 1);
  // 감독의 재전송: 같은 요청 ID·같은 본문, 새 nonce.
  sendStart(r, runId, { request_id: start.header.request_id });
  await until(() => after(peer, "receipt_accepted").length === 2);
  expect(after(peer, "receipt_accepted")[1]!.body).toEqual(after(peer, "receipt_accepted")[0]!.body);
  sendStart(r, runId, { request_id: start.header.request_id, change: { handoff_digest: sha256("other") } });
  await until(() => r.logs.some((line) => line.startsWith("session_start를 접수하지 않는다(request_conflict")));
  await Bun.sleep(100);
  expect(after(peer, "receipt_accepted")).toHaveLength(2);
  expect(body.launches).toHaveLength(1);
  expect(r.store().outboxAll().filter((e) => e.action === "receipt_accepted")).toHaveLength(1);
});

test("session_start: 표식 digest·규칙 확인·인수·revision이 지금 세대와 다르거나, 시한이 지났거나, 정지가 적힌 실행이면 영수증 없이 띄우지 않는다", async () => {
  const body = fakeBody();
  const r = await boot(body.port);
  const peer = r.peers[0]!;
  const cases: [string, Record<string, unknown>][] = [
    ["marker_mismatch", { generation_marker_digest: sha256("old-marker") }],
    ["rule_check_unknown", { rule_check_id: randomUUID() }],
    ["takeover_unknown", { takeover_receipt_id: randomUUID() }],
    ["revision_mismatch", { policy_revision: "policy-r2" }],
    ["revision_mismatch", { profile_revision: "session-profile-r2" }],
  ];
  for (const [reason, change] of cases) {
    const envelope = sendStart(r, randomUUID(), { change });
    await until(() => r.logs.includes(`session_start를 접수하지 않는다(${reason}, 요청 ${envelope.header.request_id})`));
  }
  // 시한이 지난 봉투(발행 + 30초 지남)는 계약 검증에서 거절된다.
  sendStart(r, randomUUID(), { issued_at: Date.now() - 31_000 });
  // 정지가 적힌 실행: 모르는 실행의 session_stop을 받은 뒤(94를 부른다) 그 실행의 시작.
  const stopped = randomUUID();
  peer.socket.write(frame(fromSupervisor(r.clock, r.name, "session_stop", { run_id: stopped, reason: "session_broken" }, { stop_generation: 0, run_generation: 4 })));
  await until(() => after(peer, "receipt_accepted").length === 1);
  await Bun.sleep(200);
  expect(after(peer, "receipt_accepted").map((e) => (e.body as { instruction: string }).instruction)).toEqual(["session_stop"]);
  expect(after(peer, "receipt_started")).toHaveLength(0);
  expect(body.launches).toHaveLength(0);
  expect(r.store().runs().filter((run) => run.start !== null)).toHaveLength(0);
});

test("session_start: 정지가 적힌 실행과 정지를 받은 세대의 시작은 접수하지 않는다", async () => {
  const body = fakeBody();
  const r = await boot(body.port);
  const peer = r.peers[0]!;
  const stopped = randomUUID();
  // 정지를 적으면 조립은 94로 끝난다. 끝나기 전에 같은 차례로 온 시작을 본다: starter를 직접 부른다(같은 처리 자리).
  const stop = fromSupervisor(r.clock, r.name, "session_stop", { run_id: stopped, reason: "daily_rotation" }, { stop_generation: 0, run_generation: 4 });
  const starter = r.running.peer.starter!;
  await r.store().commit((doc) => ({
    doc: { ...doc, runs: [...doc.runs, { run_id: stopped, run_generation: 4, stops: [{ request_id: stop.header.request_id, digest: sha256("stop"), reason: "daily_rotation", receipt_id: randomUUID(), marker_digest: markerDigest(r.marker) }], takeover_receipt_id: null, start: null }] },
  }));
  const epoch = r.running.link.epoch()!;
  const header = (runId: string) => ({ ...fromSupervisor(r.clock, r.name, "session_start", startBody(r, runId) as never, { stop_generation: 0, run_generation: 4 }).header });
  await starter.handle(header(stopped), startBody(r, stopped), epoch);
  const other = randomUUID();
  const otherHeader = header(other);
  await starter.handle(otherHeader, startBody(r, other), epoch);
  expect(r.logs.filter((line) => line.startsWith("session_start를 접수하지 않는다(")).map((line) => line.split("(")[1]!.split(",")[0])).toEqual(["stop_recorded", "stopping"]);
  await Bun.sleep(100);
  expect(after(peer, "receipt_accepted")).toHaveLength(0);
  expect(body.launches).toHaveLength(0);
});

// 두 처리의 겹침: 둘째가 저장소를 볼 때 첫째의 쓰기는 아직 끝나지 않았다. 행을 더할지는 쓰는 차례가 온 때의 기록으로 정해야 한다:
// 앞서 본 기록으로 정하면 같은 실행 ID가 두 행이 되고, 다음 기동이 그 저장소를 store_corrupt로 거절한다.
// 돌려준 writes()는 첫째 처리부터 센 session.json 쓰기 수다.
async function overlap(order: readonly ["start" | "stop" | "stop_other", "start" | "stop"], stopRunGeneration = 4) {
  const held = gate();
  const write = { armed: false, entered: false, count: 0 };
  const r = await boot(fakeBody().port, async (path, data) => {
    if (path.endsWith("/session.json")) {
      write.count++;
      if (write.armed) {
        write.armed = false;
        write.entered = true;
        await held.wait;
      }
    }
    return writeDurable(path, data);
  });
  const ids = { run: randomUUID(), other: randomUUID() };
  const { peer } = r.running;
  const epoch = r.running.link.epoch()!;
  const stop = (runId: string) => fromSupervisor(r.clock, r.name, "session_stop", { run_id: runId, reason: "session_broken" }, { stop_generation: 0, run_generation: stopRunGeneration });
  const envelopes = {
    start: () => fromSupervisor(r.clock, r.name, "session_start", startBody(r, ids.run) as never, { stop_generation: 0, run_generation: 4 }),
    stop: () => stop(ids.run),
    stop_other: () => stop(ids.other),
  };
  const handle = (kind: keyof typeof envelopes) => {
    const { header, body } = envelopes[kind]();
    return peer.handle({ action: header.action, header, body, adoptedStopGeneration: null } as unknown as Verified, epoch);
  };
  write.count = 0;
  write.armed = true;
  const first = handle(order[0]);
  await until(() => write.entered);
  const second = handle(order[1]);
  // 둘째 처리가 저장소를 보고 쓰기 줄에 서기까지는 마이크로태스크뿐이다.
  await pause();
  held.open();
  await Promise.all([first, second]);
  return { r, ids, stop, writes: () => write.count };
}
// 저장된 접수 영수증이 답한 지시(낸 차례).
const acceptedInstructions = (store: SessionStore) => store.outboxAll().flatMap((event) => (event.action === "receipt_accepted" ? [event.body.instruction] : []));

test.each([
  ["시작을 적는 중에 같은 실행의 정지", ["start", "stop"], [["run", true, 1]], [], ["session_start", "session_stop"]],
  ["정지를 적는 중에 같은 실행의 시작", ["stop", "start"], [["run", false, 1]], ["stop_recorded"], ["session_stop"]],
  ["다른 실행의 정지를 적는 중에 시작", ["stop_other", "start"], [["other", false, 1]], ["stopping"], ["session_stop"]],
] as const)("저장의 겹침(%s): 실행마다 한 행이고 정지가 먼저 적힌 시작은 쓰기도 영수증도 없이 접수하지 않으며, 94로 끝난 저장소가 다시 열린다", async (_, order, rows, refusals, receipts) => {
  const { r, ids, writes } = await overlap(order);
  expect(await r.running.done).toBe(94);
  expect(r.logs.flatMap((line) => /^session_start를 접수하지 않는다\((\w+),/.exec(line)?.[1] ?? [])).toEqual([...refusals]);
  const reopened = await SessionStore.open(r.dir).then(
    (store) => ({ rows: store.runs().map((run) => [run.run_id, run.start !== null, run.stops.length]), receipts: acceptedInstructions(store) }),
    (error: StoreError) => error.code,
  );
  expect(reopened).toEqual({ rows: rows.map(([id, started, stops]) => [ids[id], started, stops]), receipts: [...receipts] });
  // 접수한 지시마다 한 번만 쓴다.
  expect(writes()).toBe(receipts.length);
});

// 정지를 검증할 때 행이 없으면 그 봉투의 세대로 통과한다. 쓰는 차례에 다른 세대의 행이 있으면 계약의 run_generation_mismatch와 같은 거절이다.
test("저장의 겹침(실행 세대 4의 시작을 적는 중에 세대 5의 정지): 쓰기·영수증·재시작 없이 거절하고 연결과 시작은 그대로다", async () => {
  const { r, ids, stop, writes } = await overlap(["start", "stop"], 5);
  await until(() => after(r.peers[0]!, "receipt_accepted").length > 0);
  // 재시작을 불렀다면 이 사이에 끝내기가 시작된다.
  await pause();
  const reopened = await SessionStore.open(r.dir);
  expect(reopened.runs().map((run) => [run.run_id, run.run_generation, run.start !== null, run.stops.length])).toEqual([[ids.run, 4, true, 0]]);
  expect(acceptedInstructions(reopened)).toEqual(["session_start"]);
  expect(after(r.peers[0]!, "receipt_accepted").map((e) => (e.body as { instruction: string }).instruction)).toEqual(["session_start"]);
  expect(writes()).toBe(1);
  expect(r.logs.filter((line) => line.startsWith("session_stop을 접수하지 않는다(")).map((line) => line.split("(")[1]!.split(",")[0])).toEqual(["run_generation_mismatch"]);
  expect(r.logs.filter((line) => line.startsWith("세션 실행기를 멈춘다"))).toEqual([]);
  expect(r.running.link.live()).toBe(true);
  // 행이 적힌 뒤에 온 같은 정지는 계약 검증이 같은 사유로 거절한다.
  const again = stop(ids.run);
  r.running.peer.expect(again);
  expect(await verifyEnvelope(again, r.running.peer.verifyContext(null))).toMatchObject({ ok: false, reason: "run_generation_mismatch" });
});

test("자격: 접수 전에 온 값, 다른 실행·다른 지문의 값은 0으로 채워 버리고 넘기지 않는다. 기다림 상한이 오면 report_session_broken(main_exited)을 내고 끝나지 않는다", async () => {
  const body = fakeBody();
  const r = await boot(body.port);
  const peer = r.peers[0]!;
  const runId = randomUUID();
  // 접수 전(문을 직접 부름): 버리고 0으로 채운다.
  const early = SECRET_BYTES();
  const epoch = r.running.link.epoch()!;
  expect(r.running.peer.starter!.sink.offer(epoch, { runId, digest: sha256(SECRET), value: early })).toBe("discarded");
  expect(early.every((byte) => byte === 0)).toBe(true);
  // 연결로도 접수 전에 보낸다.
  peer.socket.write(credentialFrame(runId, sha256(SECRET), SECRET_BYTES()));
  await Bun.sleep(100);
  sendStart(r, runId);
  await until(() => after(peer, "receipt_accepted").length === 1);
  // 접수 뒤: 다른 실행의 값과 다른 지문의 값.
  const stray = SECRET_BYTES();
  expect(r.running.peer.starter!.sink.offer(epoch, { runId: randomUUID(), digest: sha256(SECRET), value: stray })).toBe("discarded");
  expect(stray.every((byte) => byte === 0)).toBe(true);
  peer.socket.write(credentialFrame(runId, sha256("another-value"), SECRET_BYTES()));
  await Bun.sleep(100);
  expect(body.launches).toHaveLength(0);

  let ended: number | null = null;
  void r.running.done.then((code) => (ended = code));
  const wait = r.timers.find((t) => !t.done && t.ms === CREDENTIAL_WAIT_MS)!;
  expect(wait).toBeDefined();
  wait.fire();
  await until(() => after(peer, "report_session_broken").length === 1);
  const report = after(peer, "report_session_broken")[0]!;
  const reportOk = await asSupervisor(r.name, report, { [runId]: 4 });
  expect(reportOk.ok && reportOk.body).toMatchObject({ run_id: runId, cause: "main_exited", generation_marker_digest: markerDigest(r.marker) });
  expect(report.header.run_generation).toBe(4);
  expect(r.logs).toContain(`세션 실행 ${runId}: 띄우지 못했다(credential_timeout)`);
  await Bun.sleep(100);
  expect(ended).toBeNull();
  expect(r.running.link.live()).toBe(true);
  expect(body.launches).toHaveLength(0);
  expect(hits(r.dir, SECRET)).toBe(0);
});

test("자격: 지문 글은 맞지만 바이트의 SHA-256이 다르면 쓰지 않고 깨짐을 보고한다(credential_mismatch)", async () => {
  const body = fakeBody();
  const r = await boot(body.port);
  const peer = r.peers[0]!;
  const runId = randomUUID();
  sendStart(r, runId);
  await until(() => after(peer, "receipt_accepted").length === 1);
  peer.socket.write(credentialFrame(runId, sha256(SECRET), new TextEncoder().encode("not-the-secret")));
  await until(() => after(peer, "report_session_broken").length === 1);
  expect(r.logs).toContain(`세션 실행 ${runId}: 띄우지 못했다(credential_mismatch)`);
  expect(body.launches).toHaveLength(0);
  expect(after(peer, "receipt_started")).toHaveLength(0);
});

test("자격: 접수한 연결이 끊기면 다음 연결로 온 값은 쓰지 않고 깨짐을 보고한다(credential_closed). 인사의 runs는 preparing이다", async () => {
  const body = fakeBody();
  const r = await boot(body.port);
  const runId = randomUUID();
  sendStart(r, runId);
  await until(() => after(r.peers[0]!, "receipt_accepted").length === 1);
  const acceptedId = (after(r.peers[0]!, "receipt_accepted")[0]!.body as { receipt_id: string }).receipt_id;
  r.peers[0]!.socket.destroy();
  await until(() => r.logs.includes(`세션 실행 ${runId}: 띄우지 못했다(credential_closed)`));
  await until(() => r.timers.some((t) => !t.done && t.ms === 1_000));
  r.timers.findLast((t) => !t.done && t.ms === 1_000)!.fire();
  await until(() => r.peers.length === 2);
  const peer2 = r.peers[1]!;
  const hello = await greet(peer2, r.name, r.clock);
  expect((hello.body as { runs: unknown }).runs).toEqual([{ run_id: runId, state: "preparing", run_generation: 4, last_receipt_id: acceptedId }]);
  peer2.socket.write(credentialFrame(runId, sha256(SECRET), SECRET_BYTES()));
  await until(() => after(peer2, "report_session_broken").length === 1);
  await Bun.sleep(100);
  expect(body.launches).toHaveLength(0);
});

test("본체: 띄우지 못하면 깨짐을 보고하고, 같은 세대의 다른 시작은 받지 않는다(busy)", async () => {
  const body = fakeBody("failed");
  const r = await boot(body.port);
  const peer = r.peers[0]!;
  const runId = randomUUID();
  sendStart(r, runId);
  await until(() => after(peer, "receipt_accepted").length === 1);
  peer.socket.write(credentialFrame(runId, sha256(SECRET), SECRET_BYTES()));
  await until(() => after(peer, "report_session_broken").length === 1);
  expect(r.logs).toContain("본체를 띄우지 못했다(child_exited)");
  expect(r.logs).toContain(`세션 실행 ${runId}: 띄우지 못했다(body_failed)`);
  expect(body.launches[0]!.given.every((byte) => byte === 0)).toBe(true);
  const second = sendStart(r, randomUUID());
  await until(() => r.logs.includes(`session_start를 접수하지 않는다(busy, 요청 ${second.header.request_id})`));
  expect(after(peer, "receipt_accepted")).toHaveLength(1);
});

test("본체: 기동 상한이 오면 본체에 넘긴 신호를 끊고 깨짐을 보고한다(body_timeout)", async () => {
  const body = fakeBody("hang");
  const r = await boot(body.port);
  const peer = r.peers[0]!;
  const runId = randomUUID();
  sendStart(r, runId);
  await until(() => after(peer, "receipt_accepted").length === 1);
  peer.socket.write(credentialFrame(runId, sha256(SECRET), SECRET_BYTES()));
  await until(() => body.launches.length === 1);
  r.timers.find((t) => !t.done && t.ms === BODY_START_WAIT_MS)!.fire();
  await until(() => after(peer, "report_session_broken").length === 1);
  expect(body.launches[0]!.signal.aborted).toBe(true);
  expect(body.launches[0]!.given.every((byte) => byte === 0)).toBe(true);
  expect(r.logs).toContain(`세션 실행 ${runId}: 띄우지 못했다(body_timeout)`);
});

test("session_stop: 자격을 기다리는 실행에 정지가 오면 띄우지 않고 깨짐을 보고하지 않으며 94로 끝난다", async () => {
  const body = fakeBody();
  const r = await boot(body.port);
  const peer = r.peers[0]!;
  const runId = randomUUID();
  sendStart(r, runId);
  await until(() => after(peer, "receipt_accepted").length === 1);
  peer.socket.write(frame(fromSupervisor(r.clock, r.name, "session_stop", { run_id: runId, reason: "session_broken" }, { stop_generation: 0, run_generation: 4 })));
  expect(await r.running.done).toBe(94);
  expect(await r.running.peer.starter!.settled()).toBe("aborted");
  expect(body.launches).toHaveLength(0);
  expect(after(peer, "report_session_broken")).toHaveLength(0);
  expect(r.store().run(runId)?.stops).toHaveLength(1);
});

// 실제 본체 포트(src/session/body-port.ts)를 가짜 hc·가짜 본체 프로세스와 실제 경로 유닉스 소켓으로 잇는다. 상대 uid는 이 시험 프로세스의 uid다.
function realBody(bodyUid = process.getuid!()) {
  const root = scratch("olive-session-body-");
  const { hcBin, bodyScript } = installFakes(root);
  const relayDir = join(root, "relay");
  const spawned: { pid: number; start: string | null }[] = [];
  const logs: string[] = [];
  const port = createBodyProcessPort({
    hcBin,
    sessionDir: join(root, "sessions"),
    relayDir,
    bodyUid,
    pollMs: 50,
    graceMs: 5_000,
    setTimer: (ms, fire) => {
      const handle = setTimeout(fire, ms);
      return () => clearTimeout(handle);
    },
    log: (line) => logs.push(line),
    onSpawned: (pid) => spawned.push({ pid, start: startOf(pid) }),
  });
  cleanups.push(() => port.stop());
  const body = () => {
    const fake = spawnFakeBody(bodyScript, relayDir);
    cleanups.push(async () => fake.kill());
    return fake;
  };
  return { root, port, spawned, logs, body };
}

test("session_start: 실제 본체 포트로 자격을 넘기면 receipt_started를 내고, 자격은 저장소·두 폴더·로그·core의 argv·환경에 없다. 정지 뒤 94에 core가 끝난다", async () => {
  const real = realBody();
  const r = await boot(real.port);
  const peer = r.peers[0]!;
  const fake = real.body();
  const runId = randomUUID();
  sendStart(r, runId);
  await until(() => after(peer, "receipt_accepted").length === 1);
  peer.socket.write(credentialFrame(runId, sha256(SECRET), SECRET_BYTES()));
  await until(() => after(peer, "receipt_started").length === 1, 10_000);
  expect(await fake.result).toEqual({ sha: sha256(SECRET), bytes: SECRET_BYTES().length });
  expect(after(peer, "report_session_broken")).toHaveLength(0);

  expect(real.spawned).toHaveLength(1);
  const core = real.spawned[0]!;
  expect(startOf(core.pid)).toBe(core.start);
  for (const name of ["cmdline", "environ"]) expect(readFileSync(`/proc/${core.pid}/${name}`).includes(SECRET), name).toBe(false);
  expect(hits(r.dir, SECRET)).toBe(0);
  expect(hits(real.root, SECRET)).toBe(0);
  expect([...r.logs, ...real.logs].some((line) => line.includes(SECRET))).toBe(false);

  peer.socket.write(frame(fromSupervisor(r.clock, r.name, "session_stop", { run_id: runId, reason: "daily_rotation" }, { stop_generation: 0, run_generation: 4 })));
  expect(await r.running.done).toBe(94);
  expect(startOf(core.pid)).not.toBe(core.start);
});

test("session_start: 실제 본체 포트의 자격 소켓 상대가 본체 uid가 아니면 값을 넘기지 않고 report_session_broken(main_exited)을 낸다", async () => {
  const real = realBody(process.getuid!() + 1);
  const r = await boot(real.port);
  const peer = r.peers[0]!;
  const fake = real.body();
  const runId = randomUUID();
  sendStart(r, runId);
  await until(() => after(peer, "receipt_accepted").length === 1);
  peer.socket.write(credentialFrame(runId, sha256(SECRET), SECRET_BYTES()));
  await until(() => after(peer, "report_session_broken").length === 1, 10_000);
  const report = await asSupervisor(r.name, after(peer, "report_session_broken")[0]!, { [runId]: 4 });
  expect(report.ok && report.body).toMatchObject({ run_id: runId, cause: "main_exited", generation_marker_digest: markerDigest(r.marker) });
  expect(after(peer, "receipt_started")).toHaveLength(0);
  expect((await fake.result).bytes).toBe(0);
  expect(r.logs).toContain("본체를 띄우지 못했다(peer_mismatch)");
  expect(startOf(real.spawned[0]!.pid)).not.toBe(real.spawned[0]!.start);
});


// 띄운 뒤의 깨짐 감시(설계 2.6, D-52, src/session/watch.ts). 근거: 원인 이름은 계약 v1의 report_session_broken,
// 보고하지 않는 때는 작업 계약 2(정지 중·교체 중·시작 전·이미 보고함), 재전송은 outbox(ack까지 연결마다).

// 시작 영수증까지 간 실행 하나.
async function startedRun(r: Booted) {
  const peer = r.peers[0]!;
  const runId = randomUUID();
  sendStart(r, runId);
  await until(() => after(peer, "receipt_accepted").length === 1);
  peer.socket.write(credentialFrame(runId, sha256(SECRET), SECRET_BYTES()));
  await until(() => after(peer, "receipt_started").length === 1, 10_000);
  return runId;
}

// 다음 다시 붙기 타이머를 불러 새 연결로 인사까지 한다.
async function reconnect(r: Booted) {
  const count = r.peers.length;
  // 끊긴 뒤 새로 걸린 다시 붙기 타이머만 부른다(앞서 부른 타이머는 done이 아니어도 다시 부르지 않는다).
  const from = r.timers.length;
  r.peers.at(-1)!.socket.destroy();
  await until(() => r.timers.slice(from).some((t) => !t.done && t.ms === RECONNECT.initialDelayMs));
  r.timers.slice(from).find((t) => !t.done && t.ms === RECONNECT.initialDelayMs)!.fire();
  await until(() => r.peers.length === count + 1);
  const peer = r.peers.at(-1)!;
  return { peer, hello: await greet(peer, r.name, r.clock) };
}

// started와 함께 시험이 푸는 깨짐 감시를 돌려주는 가짜 포트.
function watchedBody() {
  let resolve!: (value: BodyBreak | null) => void;
  const broken = new Promise<BodyBreak | null>((r) => (resolve = r));
  const port: BodyPort = { launch: () => Promise.resolve<BodyLaunch>({ kind: "started", broken }) };
  return { port, resolve };
}

const brokenIn = (r: Booted, runId: string) => r.store().outboxAll().filter((e) => e.action === "report_session_broken" && e.run_id === runId);

test("깨짐 감시: 실제 본체 포트로 시작한 뒤 본체가 끝나면 report_session_broken(main_exited)을 한 번 내고 스스로 끝나지 않는다. ack 전에는 다시 붙을 때마다 다시 보내고 ack 뒤에는 보내지 않는다", async () => {
  const real = realBody();
  const r = await boot(real.port);
  const fake = real.body();
  const runId = await startedRun(r);
  await Bun.sleep(300);
  expect(after(r.peers[0]!, "report_session_broken")).toHaveLength(0);

  fake.kill();
  await until(() => after(r.peers[0]!, "report_session_broken").length === 1, 10_000);
  const sent = after(r.peers[0]!, "report_session_broken")[0]!;
  const report = await asSupervisor(r.name, sent, { [runId]: 4 });
  expect(report.ok && report.body).toMatchObject({ run_id: runId, cause: "main_exited", generation_marker_digest: markerDigest(r.marker) });
  expect(r.logs).toContain(`세션 실행 ${runId}이 깨졌다(main_exited, 근거 relay_peer_closed). report_session_broken을 낸다`);
  // 시작 영수증 뒤에만 적는다.
  expect(r.store().outboxAll().filter((e) => e.run_id === runId).map((e) => e.action)).toEqual(["receipt_accepted", "receipt_started", "report_session_broken"]);
  // 스스로 재시작하지 않는다(D-52): core가 살아 있고 실행기가 돈다.
  expect(startOf(real.spawned[0]!.pid)).toBe(real.spawned[0]!.start);
  let ended = false;
  void r.running.done.then(() => (ended = true));
  await Bun.sleep(100);
  expect(ended).toBe(false);

  const reportId = (sent.body as { report_id: string }).report_id;
  const second = await reconnect(r);
  expect((second.hello.body as { unacked_ids: string[] }).unacked_ids).toContain(reportId);
  await until(() => after(second.peer, "report_session_broken").length === 1);
  expect(after(second.peer, "report_session_broken")[0]!.body).toEqual(sent.body);
  second.peer.socket.write(frame(fromSupervisor(r.clock, r.name, "ack", { ids: [reportId] }, { stop_generation: 0 })));
  await until(() => r.store().event(reportId)?.acked === true);

  const third = await reconnect(r);
  expect((third.hello.body as { unacked_ids: string[] }).unacked_ids).not.toContain(reportId);
  await Bun.sleep(200);
  expect(after(third.peer, "report_session_broken")).toHaveLength(0);
  expect(brokenIn(r, runId)).toHaveLength(1);
}, 30_000);

test("깨짐 감시: 실제 본체 포트의 core(hc serve)가 끝나면 report_session_broken(relay_lost)이다", async () => {
  const real = realBody();
  const r = await boot(real.port);
  real.body();
  const runId = await startedRun(r);
  const sessions = join(real.root, "sessions");
  fakeHcFiles(join(sessions, readdirSync(sessions)[0]!, "home")).die();
  await until(() => after(r.peers[0]!, "report_session_broken").length === 1, 10_000);
  const report = await asSupervisor(r.name, after(r.peers[0]!, "report_session_broken")[0]!, { [runId]: 4 });
  expect(report.ok && report.body).toMatchObject({ run_id: runId, cause: "relay_lost" });
  expect(r.logs).toContain(`세션 실행 ${runId}이 깨졌다(relay_lost, 근거 core_exited). report_session_broken을 낸다`);
});

test("깨짐 감시: 시작 전에 이미 풀린 깨짐도 receipt_started를 적은 뒤에만 보고한다", async () => {
  const body = watchedBody();
  body.resolve({ cause: "main_exited", reason: "relay_peer_closed" });
  const r = await boot(body.port);
  const runId = await startedRun(r);
  expect(await r.running.peer.starter!.brokenSettled()).toEqual({ cause: "main_exited", reason: "relay_peer_closed" });
  expect(r.store().outboxAll().filter((e) => e.run_id === runId).map((e) => e.action)).toEqual(["receipt_accepted", "receipt_started", "report_session_broken"]);
});

test("깨짐 감시: 그 실행에 정지가 적힌 뒤에 온 깨짐은 보고하지 않는다(정지·교체 중)", async () => {
  const body = watchedBody();
  const r = await boot(body.port);
  const runId = await startedRun(r);
  // 정지를 적는 commit과 깨짐 보고가 엇갈린 때: 저장소에 정지가 먼저 있다.
  expect(
    await r.store().commit((doc) => ({
      doc: {
        ...doc,
        runs: doc.runs.map((run) =>
          run.run_id === runId
            ? { ...run, stops: [{ request_id: randomUUID(), digest: sha256("stop"), reason: "daily_rotation" as const, receipt_id: randomUUID(), marker_digest: markerDigest(r.marker) }] }
            : run,
        ),
      },
    })),
  ).toBe(true);
  body.resolve({ cause: "main_exited", reason: "relay_peer_closed" });
  expect(await r.running.peer.starter!.brokenSettled()).toBeNull();
  expect(r.logs).toContain(`세션 실행 ${runId}의 깨짐(relay_peer_closed)을 보고하지 않는다(정지를 받았거나 이미 보고했다)`);
  expect(brokenIn(r, runId)).toEqual([]);
  expect(after(r.peers[0]!, "report_session_broken")).toHaveLength(0);
});

test("깨짐 감시: session_stop을 받아 멈춘 뒤에 온 깨짐은 보고하지 않는다", async () => {
  const body = watchedBody();
  const r = await boot(body.port);
  const runId = await startedRun(r);
  r.peers[0]!.socket.write(frame(fromSupervisor(r.clock, r.name, "session_stop", { run_id: runId, reason: "daily_rotation" }, { stop_generation: 0, run_generation: 4 })));
  expect(await r.running.done).toBe(94);
  body.resolve({ cause: "relay_lost", reason: "core_exited" });
  expect(await r.running.peer.starter!.brokenSettled()).toBeNull();
  expect(r.logs).toContain(`세션 실행 ${runId}의 깨짐(core_exited)을 보고하지 않는다(멈추는 중)`);
  expect(brokenIn(r, runId)).toEqual([]);
});

for (const reason of SESSION_STOP_REASONS) {
  test(`session_stop(${reason}): 실제 본체 포트로 시작한 실행에 정지가 오면 접수 영수증을 내고 94로 끝나며 core가 끝나고 깨짐을 보고하지 않는다`, async () => {
    const real = realBody();
    const r = await boot(real.port);
    real.body();
    const runId = await startedRun(r);
    const stop = fromSupervisor(r.clock, r.name, "session_stop", { run_id: runId, reason }, { stop_generation: 0, run_generation: 4 });
    r.peers[0]!.socket.write(frame(stop));
    expect(await r.running.done).toBe(94);
    const receipts = after(r.peers[0]!, "receipt_accepted").filter((e) => (e.body as { instruction: string }).instruction === "session_stop");
    expect(receipts.map((e) => (e.body as { instruction_request_id: string }).instruction_request_id)).toEqual([stop.header.request_id]);
    expect(r.store().run(runId)!.stops.map((s) => s.reason)).toEqual([reason]);
    expect(startOf(real.spawned[0]!.pid)).not.toBe(real.spawned[0]!.start);
    expect(await r.running.peer.starter!.brokenSettled()).toBeNull();
    expect(brokenIn(r, runId)).toEqual([]);
  });
}

test("깨짐 감시: 지금 세대에 다른 실행의 정지가 적혔으면(교체 중) 그 뒤에 온 깨짐은 보고하지 않는다", async () => {
  const body = watchedBody();
  const r = await boot(body.port);
  const runId = await startedRun(r);
  const other = randomUUID();
  expect(
    await r.store().commit((doc) => ({
      doc: {
        ...doc,
        runs: [
          ...doc.runs,
          { run_id: other, run_generation: 3, stops: [{ request_id: randomUUID(), digest: sha256("stop"), reason: "account_switch" as const, receipt_id: randomUUID(), marker_digest: markerDigest(r.marker) }], takeover_receipt_id: null, start: null },
        ],
      },
    })),
  ).toBe(true);
  body.resolve({ cause: "relay_lost", reason: "relay_closed" });
  expect(await r.running.peer.starter!.brokenSettled()).toBeNull();
  expect(brokenIn(r, runId)).toEqual([]);
});

test("깨짐 감시: 요청된 멈춤(SIGTERM) 뒤에 온 깨짐은 보고하지 않는다", async () => {
  const body = watchedBody();
  const r = await boot(body.port);
  const runId = await startedRun(r);
  expect(await r.running.stop()).toBe(0);
  body.resolve({ cause: "relay_lost", reason: "core_exited" });
  expect(await r.running.peer.starter!.brokenSettled()).toBeNull();
  expect(r.logs).toContain(`세션 실행 ${runId}의 깨짐(core_exited)을 보고하지 않는다(멈추는 중)`);
  expect(brokenIn(r, runId)).toEqual([]);
});
