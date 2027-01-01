// 세션 입력(src/session/input.ts, 조립 runtime.ts, 소켓 values)을 루프백의 실제 상호 TLS 감독 흉내에 붙여 본다. 본체는 가짜 포트다.
// 기대값의 근거: 계약 src/contract/session-io.md(동작 표, receipt_input의 거절 이름 표, "구현이 지킬 것"), 감독 쪽 기록이 세션 실행기에 요구한
// 문장(같은 input_job_id는 한 번만 넣고 다시 오면 inserted, 영수증은 ack까지 같은 receipt_id, 이 판의 봉투는 인사 뒤), 설계 2.4·2.9(원문은
// 저장소에 없고 세대별 만료 최솟값을 남긴다). 영수증은 감독 쪽 규칙(verifySessionEnvelope)으로 검증한다.
import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { cpSync, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type * as tls from "node:tls";
import { STOP_FAILURE_ERRORS } from "../../src/contract/v1/index.ts";
import { type Envelope as IoEnvelope, sealSessionEnvelope, valueDigestOf, verifySessionEnvelope } from "../../src/contract/session-io/index.ts";
import { createMcpServer, TURN_END, TURN_START } from "../../src/body/mcp.ts";
import type { Envelope } from "../../src/contract/v1/index.ts";
import { GENERATION_TARGET } from "../../src/main/agent-install.ts";
import { type SessionSettings, sessionSettingsFromEnv } from "../../src/session/config.ts";
import { createBodyProcessPort } from "../../src/session/body-port.ts";
import { markerDigest, settleGeneration } from "../../src/session/generation.ts";
import { BLOCKED_ALERT, BLOCKED_NOTICE, ERROR_ALERT, INSERT_READ_WAIT_MS, INSERT_WAIT_MS, OWED_RETRY_MS, REPORT_WAIT_MS, SILENT_ALERT, TURN_ACCEPTED, TURN_CHECK_MS, WAITING_NOTICES } from "../../src/session/input.ts";
import { type SessionDeps, startSessionExecutor } from "../../src/session/runtime.ts";
import type { BodyPort, InsertOutcome, InsertTicket, ToolHandler } from "../../src/session/start.ts";
import { SessionStore } from "../../src/session/store.ts";
import { TOOL_WAIT_MS } from "../../src/session/tools.ts";
import { encodeTurnReport, FAILURE_KINDS, FAILURE_NOTICES, noticeArgs, type StopFailure, TURN_REPORT } from "../../src/session/turn-report.ts";
import { Word } from "../../src/session/word.ts";
import { INPUT_RECEIPT_WAIT_MS } from "../../src/supervisor/dispatch/session-input.ts";
import type { PublicationAnswer } from "../../src/supervisor/frontdoor/publication-tool.ts";
import type { ToolAnswer } from "../../src/supervisor/scheduler/tools.ts";
import { startTlsServer, type TlsServer } from "../../src/supervisor/transport/tls-server.ts";
import { createSessionFrameDecoder, encodeCredentialFrame, encodeFrame, encodeValueFrame } from "../../src/transport/framing.ts";
import { createTlsClient } from "../../src/transport/tls-client.ts";
import { makePki, SUPERVISOR_DNS, SUPERVISOR_URI } from "../transport/certs.ts";
import { Clock, fromSupervisor, POD_UID, scratch, sha256, supervisorKeys, until } from "../executor/support.ts";
import { fakeHcFiles, installFakes, spawnFakeBody } from "./fake-body.ts";
import { FIXED_NOTICES } from "./notices.ts";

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
const SECRET = `fake-oauth-${randomUUID()}`;
const RUN_GENERATION = 4;
const HOUR = 3_600_000;

interface Peer {
  socket: tls.TLSSocket;
  got: Envelope[];
  // 받은 값 틀(도구 호출의 인자)의 글. 식별자는 call_id다.
  values: Map<string, string>;
}
interface Timer {
  ms: number;
  fire: () => void;
  done: boolean;
  // advance가 흘린 가짜 시간.
  elapsed: number;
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

// 시험용 원문. 감독이 보내는 입력 자료의 꼴이고, 정확 일치를 찾을 표지가 request에 들어 있다.
const textOf = () => JSON.stringify({ v: 1, request: `세션 입력 원문 표지 ${randomUUID()}`, quoted: [] });
const markerIn = (text: string): string => JSON.parse(text).request;

async function prepared() {
  const dir = scratch("olive-session-input-");
  const marker = sha256(randomUUID());
  const store = await SessionStore.open(dir);
  await settleGeneration(store, { marker: sha256(randomUUID()), podUid: POD_UID, now: Date.now() });
  await settleGeneration(store, { marker, podUid: POD_UID, now: Date.now() });
  const ruleCheckId = store.outboxAll().find((event) => event.action === "report_rule_check")!.id;
  await store.ack(store.unacked().map((event) => event.id));
  return { dir, marker, ruleCheckId };
}

const TICKET = Object.freeze({}) as InsertTicket;

// 본체 포트: launch는 곧 started, 상태 읽기는 곧 ready, 보내기는 answers를 차례로 낸다(없으면 inserted). 보낸 글을 모은다.
function fakeBody(answers: InsertOutcome[] = []) {
  const inserted: string[] = [];
  const port: BodyPort = {
    launch: () => Promise.resolve({ kind: "started" }),
    insert: {
      read: () => Promise.resolve({ kind: "ready", ticket: TICKET }),
      send: ({ text }) => {
        inserted.push(text);
        return Promise.resolve(answers.shift() ?? { kind: "inserted" });
      },
    },
  };
  return { port, inserted };
}

// 본체 포트: 상태 읽기가 멈췄다가 시험이 풀면 ready다. 보내기는 곧 inserted다.
function heldBody() {
  const sent: string[] = [];
  const waiting: (() => void)[] = [];
  const port: BodyPort = {
    launch: () => Promise.resolve({ kind: "started" }),
    insert: {
      read: async () => {
        await new Promise<void>((resolve) => waiting.push(resolve));
        return { kind: "ready", ticket: TICKET };
      },
      send: ({ text }) => {
        sent.push(text);
        return Promise.resolve({ kind: "inserted" });
      },
    },
  };
  return { port, sent, reading: () => waiting.length > 0, release: () => waiting.shift()!() };
}

type Prepared = Awaited<ReturnType<typeof prepared>>;

// failLog가 참인 줄은 로그가 던진다(진단 로그 실패 주입). onCall은 도구 호출의 값 틀까지 받았을 때 부른다.
async function boot(body: BodyPort, p: Prepared, options: { failLog?: (line: string) => boolean; onCall?: (peer: Peer, callId: string) => void } = {}) {
  const supervisorLeaf = pki.supervisor();
  const peers: Peer[] = [];
  const server: TlsServer = await startTlsServer({
    host: "127.0.0.1",
    port: 0,
    material: { certificatePem: supervisorLeaf.pem, privateKeyPem: supervisorLeaf.keyPem, trustBundlePem: pki.ca.pem },
    now: Date.now,
    onConnection: (c) => {
      // 도구 호출(tool_call)은 메타 뒤에 값 틀이 따라오므로 값 틀을 받는 해독기로 읽고 봉투만 모은다.
      const decoder = createSessionFrameDecoder({ credential: false });
      const peer: Peer = { socket: c.socket, got: [], values: new Map() };
      c.socket.on("data", (chunk: Uint8Array) => {
        for (const f of decoder.push(chunk).frames) {
          if (f.kind === "envelope") peer.got.push(f.envelope.value as Envelope);
          if (f.kind === "value") {
            peer.values.set(f.value.id, new TextDecoder().decode(f.value.value));
            options.onCall?.(peer, f.value.id);
          }
        }
      });
      peers.push(peer);
    },
  });
  const parsed = sessionSettingsFromEnv({ ...ENV, OLIVE_SUPERVISOR_ADDR: `127.0.0.1:${server.port}` });
  if (!parsed.ok) throw new Error(parsed.name);
  const settings: SessionSettings = { ...parsed.settings, storeDir: p.dir, timing: { ...parsed.settings.timing, tickMs: 60_001 } };
  const timers: Timer[] = [];
  const logs: string[] = [];
  // 타이머 예외 주입: set·cancel이 참인 ms의 타이머는 걸기·풀기가 던진다(풀기가 던진 타이머는 거둬지지 않은 채 남는다).
  // 실행기의 벽시계와 단조 시계가 실제보다 앞선 만큼.
  const ahead = { ms: 0 };
  const mono = { ms: 0 };
  const timerFault = { set: (_ms: number) => false, cancel: (_ms: number) => false };
  let store: SessionStore | undefined;
  const deps: SessionDeps = {
    readText: async (path) => {
      const text = path === GENERATION_TARGET ? p.marker : FILES.get(path);
      if (text === undefined) throw new Error("ENOENT");
      return text;
    },
    openStore: async (dir, now) => (store = await SessionStore.open(dir, { now })),
    createTlsClient,
    wallNow: () => Date.now() + ahead.ms,
    monoNow: () => performance.now() + mono.ms,
    setTimer: (ms, fire) => {
      if (timerFault.set(ms)) throw new Error("주입한 타이머 걸기 실패");
      const timer: Timer = { ms, fire, done: false, elapsed: 0 };
      timers.push(timer);
      return () => {
        if (timerFault.cancel(ms)) throw new Error("주입한 타이머 풀기 실패");
        timer.done = true;
      };
    },
    random: () => 0,
    log: (line) => {
      logs.push(line);
      if (options.failLog?.(line) === true) throw new Error("주입한 로그 실패");
    },
    bodyPort: body,
  };
  const started = await startSessionExecutor(settings, deps);
  if (!started.ok) throw new Error(started.reason);
  const running = started.running;
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await running.stop();
    await server.close();
  };
  cleanups.push(stop);
  await until(() => peers.length === 1);
  const clock = new Clock(Date.now());
  const name = running.peer.name;
  const greet = async (peer: Peer) => {
    await until(() => peer.got.some((e) => e.header.action === "stop_sync_request"));
    const request = peer.got.find((e) => e.header.action === "stop_sync_request")!;
    peer.socket.write(frame(fromSupervisor(clock, name, "stop_sync_reply", { challenge: (request.body as { challenge: string }).challenge }, { stop_generation: 0 })));
    await until(() => peer.got.some((e) => e.header.action === "hello"));
    return peer;
  };
  // 감독과의 연결을 끊는다. rejoin은 다시 붙은 연결을 맞추고 peer를 그 연결로 바꾼다.
  const cut = async () => {
    booted.peer.socket.destroy();
    await until(() => running.peer.epoch() === null);
  };
  const rejoin = async () => {
    const retry = () => timers.findLast((t) => !t.done && t.ms === 1_000);
    await until(() => retry() !== undefined);
    const known = peers.length;
    retry()!.done = true;
    timers.findLast((t) => t.ms === 1_000)!.fire();
    await until(() => peers.length > known);
    booted.peer = await greet(peers.at(-1)!);
  };
  const booted = { ...p, running, peer: await greet(peers[0]!), timers, timerFault, ahead, mono, logs, clock, name, stop, store: () => store!, cut, rejoin };
  return booted;
}

type Booted = Awaited<ReturnType<typeof boot>>;

// session_start와 같은 연결의 자격 값으로 실행 하나를 시작 영수증까지 띄운다.
async function startRun(r: Booted): Promise<string> {
  const runId = randomUUID();
  const start = fromSupervisor(
    r.clock,
    r.name,
    "session_start",
    {
      run_id: runId,
      generation_marker_digest: markerDigest(r.marker),
      takeover_receipt_id: null,
      rule_check_id: r.ruleCheckId,
      profile_revision: "session-profile-r1",
      policy_revision: "policy-r1",
      handoff_digest: null,
      credential: { account: "main", method: "subscription", revision: "account-r1", digest: sha256(SECRET) },
    },
    { stop_generation: 0, run_generation: RUN_GENERATION },
  );
  r.peer.socket.write(frame(start));
  // 앞 세대의 영수증이 outbox에서 다시 올 수 있어 이 실행의 것만 본다.
  const ofRun = (action: string) => r.peer.got.some((e) => e.header.action === action && (e.body as { run_id?: string }).run_id === runId);
  await until(() => ofRun("receipt_accepted"));
  const credential = encodeCredentialFrame(runId, sha256(SECRET), new TextEncoder().encode(SECRET));
  if (!credential.ok) throw new Error(credential.reason);
  r.peer.socket.write(credential.frame);
  await until(() => ofRun("receipt_started"));
  return runId;
}

interface Delivery {
  runId: string;
  inputId: string;
  jobId: string;
  text: string;
  expiresAt: number;
}

const delivery = (runId: string, change: Partial<Delivery> = {}): Delivery => ({
  runId,
  inputId: randomUUID(),
  jobId: randomUUID(),
  text: textOf(),
  expiresAt: Date.now() + 168 * HOUR,
  ...change,
});

function metaOf(r: Booted, d: Delivery, options: { issuedAt?: number; digest?: string } = {}): IoEnvelope {
  const bytes = new TextEncoder().encode(d.text);
  return sealSessionEnvelope(
    {
      sender: "supervisor",
      recipient: r.name,
      action: "session_input",
      request_id: randomUUID(),
      stop_generation: 0,
      run_generation: RUN_GENERATION,
      issued_at: options.issuedAt ?? Date.now(),
      nonce: randomBytes(16).toString("hex"),
      body: { run_id: d.runId, input_id: d.inputId, input_job_id: d.jobId, value_digest: options.digest ?? valueDigestOf(bytes), value_length: bytes.length, expires_at: d.expiresAt },
    },
    supervisorKeys.privateKey,
  );
}

function valueFrame(id: string, text: string) {
  const bytes = new TextEncoder().encode(text);
  const made = encodeValueFrame(id, valueDigestOf(bytes), bytes);
  if (!made.ok) throw new Error(made.reason);
  return made.frame;
}

function send(r: Booted, d: Delivery, options: { value?: string | null; issuedAt?: number } = {}) {
  r.peer.socket.write(frame(metaOf(r, d, options.issuedAt === undefined ? {} : { issuedAt: options.issuedAt })));
  if (options.value !== null) r.peer.socket.write(valueFrame(d.inputId, options.value ?? d.text));
}

function withdraw(r: Booted, runId: string, inputId: string) {
  const envelope = sealSessionEnvelope(
    {
      sender: "supervisor",
      recipient: r.name,
      action: "session_input_withdraw",
      request_id: randomUUID(),
      stop_generation: 0,
      run_generation: RUN_GENERATION,
      issued_at: Date.now(),
      nonce: randomBytes(16).toString("hex"),
      body: { run_id: runId, input_id: inputId },
    },
    supervisorKeys.privateKey,
  );
  r.peer.socket.write(frame(envelope));
}

const receipts = (r: Booted) => r.peer.got.filter((e) => (e.header.action as string) === "receipt_input");

// 감독 쪽 규칙으로 영수증을 검증하고 본문을 돌려준다.
async function asSupervisor(r: Booted, envelope: Envelope, runId: string) {
  const verified = await verifySessionEnvelope(envelope, {
    now: Date.now(),
    expectedRecipient: "supervisor",
    publicKeyFor: (sender: string) => (sender === r.name ? signing.publicKey : undefined),
    stopGeneration: 0,
    stopSyncChallenge: null,
    runGeneration: (id: string) => (id === runId ? RUN_GENERATION : undefined),
    nonces: { consume: () => true },
  });
  if (!verified.ok || verified.action !== "receipt_input") throw new Error(verified.ok ? verified.action : verified.reason);
  return verified.body;
}

async function receiptFor(r: Booted, inputId: string, runId: string, nth = 1) {
  await until(() => receipts(r).filter((e) => (e.body as { input_id: string }).input_id === inputId).length >= nth);
  const found = receipts(r).filter((e) => (e.body as { input_id: string }).input_id === inputId);
  return asSupervisor(r, found[nth - 1]!, runId);
}

function hits(dir: string, value: string): number {
  let count = 0;
  for (const entry of readdirSync(dir, { recursive: true }) as string[]) {
    const path = join(dir, entry);
    if (statSync(path).isFile() && readFileSync(path).includes(value)) count++;
  }
  return count;
}

test("세션 입력: 메타와 값 틀을 받아 본체에 한 번 넣고 inserted 영수증을 낸다. 같은 전달은 같은 영수증, 같은 input_job_id의 새 전달은 넣지 않고 inserted다", async () => {
  const p = await prepared();
  const body = fakeBody();
  const r = await boot(body.port, p);
  const runId = await startRun(r);
  const d = delivery(runId);
  send(r, d);
  const first = await receiptFor(r, d.inputId, runId);
  expect(first).toMatchObject({ run_id: runId, input_id: d.inputId, outcome: "inserted", refusal: null });
  expect(body.inserted).toEqual([d.text]);

  // 같은 전달의 메타가 다시 온다(감독의 재전송: 같은 본문, 새 봉투). 같은 receipt_id를 다시 내고 넣지 않는다.
  send(r, d);
  const again = await receiptFor(r, d.inputId, runId, 2);
  expect(again.receipt_id).toBe(first.receipt_id);

  // 같은 입력의 새 전달(다른 input_id, 같은 input_job_id): 넣지 않고 새 영수증 inserted.
  const resent = { ...d, inputId: randomUUID() };
  send(r, resent);
  const second = await receiptFor(r, resent.inputId, runId);
  expect(second).toMatchObject({ outcome: "inserted", refusal: null });
  expect(second.receipt_id).not.toBe(first.receipt_id);
  expect(body.inserted).toEqual([d.text]);

  // 원문은 저장소·로그에 없다. 저장소에는 그 입력의 ID·만료만 있다.
  expect(hits(r.dir, markerIn(d.text))).toBe(0);
  expect(r.logs.filter((line) => line.includes(markerIn(d.text)))).toEqual([]);
  expect(r.store().input(d.jobId)).toEqual({ input_job_id: d.jobId, run_id: runId, expires_at: d.expiresAt, marker_digest: markerDigest(r.marker) });
  expect(r.store().earliestInputExpiry(markerDigest(r.marker))).toBe(d.expiresAt);
});

test("세션 입력: 앞 실행이 넣은 입력을 새 실행에 다시 보내면 처음 맡은 실행의 영수증과 이번 실행의 영수증을 이 차례로 적고, 다시 붙어도 둘을 ack까지 다시 보낸다. 앞 실행의 것은 연결 다섯에서 확인이 없으면 그만 보낸다", async () => {
  const p = await prepared();
  const r = await boot(fakeBody().port, p);
  const runId = await startRun(r);
  const d = delivery(runId);
  send(r, d);
  await receiptFor(r, d.inputId, runId);
  r.peer.socket.write(frame(fromSupervisor(r.clock, r.name, "session_stop", { run_id: runId, reason: "daily_rotation" }, { stop_generation: 0, run_generation: RUN_GENERATION })));
  await r.running.done;
  await r.stop();

  const body = fakeBody();
  const second = { ...p, marker: sha256(randomUUID()) };
  const next = await boot(body.port, second);
  const ruleCheckId = next.store().outboxAll().filter((event) => event.action === "report_rule_check").at(-1)!.id;
  const runId2 = await startRun({ ...next, ruleCheckId });
  const ackAll = async (ids: string[]) => {
    next.peer.socket.write(frame(fromSupervisor(next.clock, next.name, "ack", { ids }, { stop_generation: 0 })));
    await until(() => ids.every((id) => next.store().event(id)?.acked === true));
  };
  const runsOf = (inputId: string) => receipts(next).map((e) => e.body as { input_id: string; run_id: string }).filter((b) => b.input_id === inputId).map((b) => b.run_id);
  const again = { ...d, runId: runId2, inputId: randomUUID() };
  send(next, again);
  // 감독 쪽 검증이 앞 실행의 세대로 지난다.
  const first = await receiptFor(next, again.inputId, runId);
  expect(first).toMatchObject({ run_id: runId, input_id: again.inputId, outcome: "inserted", refusal: null });
  const own = await receiptFor(next, again.inputId, runId2, 2);
  expect(own).toMatchObject({ run_id: runId2, input_id: again.inputId, outcome: "inserted", refusal: null });

  // 저장한 꼴은 앞 판이 읽는 그대로다: 앞 판은 모르는 칸이 있거나 사건의 실행이 본문과 다르면 store_corrupt로 뜨지 못한다.
  const saved = JSON.parse(readFileSync(join(p.dir, "session.json"), "utf8")) as { outbox: { id: string; seq: number; run_id: string; body: { run_id: string; input_id?: string } }[] };
  expect(Object.keys(saved).sort()).toEqual(["inputs", "outbox", "rule", "runs", "takeovers"]);
  const pair = saved.outbox.filter((event) => event.body.input_id === again.inputId);
  expect(pair).toEqual(
    ([[first, runId], [own, runId2]] as const).map(([receipt, run], i) => ({ id: receipt.receipt_id, seq: pair[0]!.seq + i, action: "receipt_input", run_id: run, run_generation: RUN_GENERATION, body: receipt, acked: false })) as never,
  );

  // ack가 오기 전에 연결이 바뀌면 둘이 같은 receipt_id로 같은 차례로 다시 온다.
  await next.cut();
  await next.rejoin();
  expect(await receiptFor(next, again.inputId, runId)).toEqual(first);
  expect(await receiptFor(next, again.inputId, runId2, 2)).toEqual(own);
  await ackAll([first.receipt_id, own.receipt_id]);

  // 받음 확인이 있었으므로 새 전달의 앞 실행 영수증은 처음부터 다섯 연결을 센다. 이 연결이 첫째다.
  const third = { ...again, inputId: randomUUID() };
  send(next, third);
  await until(() => runsOf(third.inputId).length === 2);
  for (let connection = 2; connection <= 6; connection++) {
    await next.cut();
    await next.rejoin();
    await until(() => runsOf(third.inputId).includes(runId2));
    expect(runsOf(third.inputId), String(connection)).toEqual(connection <= 5 ? [runId, runId2] : [runId2]);
    expect(runsOf(again.inputId)).toEqual([]);
  }
  await until(() => next.store().inputReceipts(third.inputId)[0]!.acked);
  expect(next.store().inputReceipts(third.inputId).map((event) => [event.run_id, event.acked])).toEqual([[runId, true], [runId2, false]]);
  // 그만둔 뒤 같은 입력이 또 와도 이번 실행의 것만 보내고, 뒷말은 들어간다.
  const fourth = { ...again, inputId: randomUUID() };
  send(next, fourth);
  await until(() => runsOf(fourth.inputId).length > 0);
  const later = delivery(runId2);
  send(next, later);
  expect(await receiptFor(next, later.inputId, runId2)).toMatchObject({ outcome: "inserted" });
  expect(runsOf(fourth.inputId)).toEqual([runId2]);
  expect(body.inserted).toEqual([later.text]);
  await next.stop();

  // 다시 뜬 실행기도 그만둔 것을 다시 보내지 않는다.
  const last = await boot(fakeBody().port, second);
  await receiptFor(last, later.inputId, runId2);
  const resent = receipts(last).map((e) => e.body as { input_id: string; run_id: string }).filter((b) => b.input_id !== d.inputId);
  expect(resent.map((b) => [b.input_id, b.run_id])).toEqual([third, fourth, later].map(({ inputId }) => [inputId, runId2]));
});

test("세션 입력: 영수증은 ack 전까지 outbox에 남아 다시 뜬 제어가 같은 receipt_id로 다시 보내고, 다시 뜬 제어도 그 input_job_id를 다시 넣지 않는다", async () => {
  const p = await prepared();
  const first = fakeBody();
  const r1 = await boot(first.port, p);
  const runId = await startRun(r1);
  const d = delivery(runId);
  send(r1, d);
  const receipt = await receiptFor(r1, d.inputId, runId);
  await r1.stop();

  const second = fakeBody();
  const r2 = await boot(second.port, p);
  const resentReceipt = await receiptFor(r2, d.inputId, runId);
  expect(resentReceipt).toEqual(receipt);
  // 인사의 받지 못한 목록에도 그 영수증이 있다.
  const hello = r2.peer.got.find((e) => e.header.action === "hello")!;
  expect((hello.body as { unacked_ids: string[] }).unacked_ids).toContain(receipt.receipt_id);

  const resent = { ...d, inputId: randomUUID() };
  send(r2, resent);
  expect(await receiptFor(r2, resent.inputId, runId)).toMatchObject({ outcome: "inserted", refusal: null });
  expect(second.inserted).toEqual([]);

  // ack를 받으면 다시 보내지 않는다.
  r2.peer.socket.write(frame(fromSupervisor(r2.clock, r2.name, "ack", { ids: [receipt.receipt_id] }, { stop_generation: 0 })));
  await until(() => r2.store().event(receipt.receipt_id)?.acked === true);
});

test("세션 입력: 넣기 직전에 지난 만료는 expired, 넣기 전 철회는 withdrawn, 값이 메타와 다르면 value_mismatch, 본체가 idle이 아니면 busy이고 그 입력은 새 전달로 넣을 수 있다", async () => {
  const p = await prepared();
  const body = fakeBody([{ kind: "refused", reason: "not_idle" }]);
  const r = await boot(body.port, p);
  const runId = await startRun(r);

  const expired = delivery(runId, { expiresAt: Date.now() + 200 });
  send(r, expired, { issuedAt: Date.now() - 100, value: null });
  await Bun.sleep(400);
  r.peer.socket.write(valueFrame(expired.inputId, expired.text));
  expect(await receiptFor(r, expired.inputId, runId)).toMatchObject({ outcome: "refused", refusal: "expired" });

  const withdrawn = delivery(runId);
  send(r, withdrawn, { value: null });
  withdraw(r, runId, withdrawn.inputId);
  expect(await receiptFor(r, withdrawn.inputId, runId)).toMatchObject({ outcome: "refused", refusal: "withdrawn" });
  // 철회 뒤에 온 값은 버린다.
  r.peer.socket.write(valueFrame(withdrawn.inputId, withdrawn.text));

  // 아직 받지 않은 전달의 철회: 뒤에 온 그 입력은 withdrawn이다(계약 "철회").
  const early = delivery(runId);
  withdraw(r, runId, early.inputId);
  send(r, early);
  expect(await receiptFor(r, early.inputId, runId)).toMatchObject({ outcome: "refused", refusal: "withdrawn" });

  const mismatched = delivery(runId);
  send(r, mismatched, { value: `${mismatched.text}!` });
  expect(await receiptFor(r, mismatched.inputId, runId)).toMatchObject({ outcome: "refused", refusal: "value_mismatch" });

  const busy = delivery(runId);
  send(r, busy);
  expect(await receiptFor(r, busy.inputId, runId)).toMatchObject({ outcome: "refused", refusal: "busy" });
  // 넣지 않은 것이 확실하므로 그 입력의 기록이 없다. 새 전달은 넣는다.
  expect(r.store().input(busy.jobId)).toBeUndefined();
  const retry = { ...busy, inputId: randomUUID() };
  send(r, retry);
  expect(await receiptFor(r, retry.inputId, runId)).toMatchObject({ outcome: "inserted", refusal: null });
  expect(body.inserted).toEqual([busy.text, busy.text]);
  expect(receipts(r).filter((e) => (e.body as { input_id: string }).input_id === withdrawn.inputId)).toHaveLength(1);
});

test("세션 입력: 메타 봉투의 시한까지 값 틀이 오지 않으면 value_missing이고, 넣었는지 모르는 끝은 넣은 것으로 보아 다시 넣지 않는다", async () => {
  const p = await prepared();
  const body = fakeBody([{ kind: "unconfirmed", reason: "no_answer" }]);
  const r = await boot(body.port, p);
  const runId = await startRun(r);

  const missing = delivery(runId);
  const before = r.timers.length;
  send(r, missing, { value: null });
  await until(() => r.timers.slice(before).some((t) => !t.done && t.ms > 29_000 && t.ms <= 30_000));
  r.timers.slice(before).find((t) => !t.done && t.ms > 29_000 && t.ms <= 30_000)!.fire();
  expect(await receiptFor(r, missing.inputId, runId)).toMatchObject({ outcome: "refused", refusal: "value_missing" });

  const unsure = delivery(runId);
  send(r, unsure);
  expect(await receiptFor(r, unsure.inputId, runId)).toMatchObject({ outcome: "inserted", refusal: null });
  expect(r.logs).toContain(`세션 입력 ${unsure.inputId}: 넣었는지 모른다(no_answer). 넣은 것으로 본다`);
  const resent = { ...unsure, inputId: randomUUID() };
  send(r, resent);
  expect(await receiptFor(r, resent.inputId, runId)).toMatchObject({ outcome: "inserted" });
  expect(body.inserted).toEqual([unsure.text]);
  // 넣기 한 번의 상한 타이머가 걸렸다.
  expect(r.timers.some((t) => t.ms === INSERT_WAIT_MS)).toBe(true);
});

// 같은 처리 자리에서 정지를 적는다(조립은 정지를 적으면 94로 끝나므로 저장소에 직접 적는다).
const writeStop = (r: Booted, runId: string) =>
  r.store().commit((doc) => ({
    doc: {
      ...doc,
      runs: doc.runs.map((run) =>
        run.run_id === runId ? { ...run, stops: [{ request_id: randomUUID(), digest: sha256("stop"), reason: "session_broken" as const, receipt_id: randomUUID(), marker_digest: markerDigest(r.marker) }] } : run,
      ),
    },
  }));

test("세션 입력: session_stop을 받은 실행의 입력은 stopping이고 넣지 않는다", async () => {
  const p = await prepared();
  const body = fakeBody();
  const r = await boot(body.port, p);
  const runId = await startRun(r);
  await writeStop(r, runId);
  const stopped = delivery(runId);
  send(r, stopped);
  expect(await receiptFor(r, stopped.inputId, runId)).toMatchObject({ outcome: "refused", refusal: "stopping" });
  expect(body.inserted).toEqual([]);
});

test("세션 입력: 접수했지만 첫 idle 전인 실행의 입력은 busy이고 넣지 않는다", async () => {
  const p = await prepared();
  const inserted: string[] = [];
  const port: BodyPort = {
    launch: ({ signal }) => new Promise((resolve) => signal.addEventListener("abort", () => resolve({ kind: "failed", reason: "aborted" }))),
    insert: {
      read: () => Promise.resolve({ kind: "ready", ticket: TICKET }),
      send: ({ text }) => {
        inserted.push(text);
        return Promise.resolve({ kind: "inserted" });
      },
    },
  };
  const r = await boot(port, p);
  const runId = randomUUID();
  r.peer.socket.write(
    frame(
      fromSupervisor(
        r.clock,
        r.name,
        "session_start",
        {
          run_id: runId,
          generation_marker_digest: markerDigest(r.marker),
          takeover_receipt_id: null,
          rule_check_id: r.ruleCheckId,
          profile_revision: "session-profile-r1",
          policy_revision: "policy-r1",
          handoff_digest: null,
          credential: { account: "main", method: "subscription", revision: "account-r1", digest: sha256(SECRET) },
        },
        { stop_generation: 0, run_generation: RUN_GENERATION },
      ),
    ),
  );
  await until(() => r.peer.got.some((e) => e.header.action === "receipt_accepted"));
  const d = delivery(runId);
  send(r, d);
  expect(await receiptFor(r, d.inputId, runId)).toMatchObject({ outcome: "refused", refusal: "busy" });
  expect(inserted).toEqual([]);
  expect(r.store().input(d.jobId)).toBeUndefined();
});


test("세션 입력: 본체 상태를 읽는 사이 만료·철회·깨짐 보고가 오면 보내지 않고 각각 expired·withdrawn·stopping이며 넣기 전 기록을 남기지 않는다", async () => {
  const p = await prepared();
  const body = heldBody();
  const r = await boot(body.port, p);
  const runId = await startRun(r);
  const reach = async (d: Delivery) => {
    send(r, d);
    await until(body.reading);
    // 상태를 읽는 중에는 넣기 전 기록을 아직 적지 않았다.
    expect(r.store().input(d.jobId)).toBeUndefined();
  };

  const anchor = delivery(runId);
  await reach(anchor);
  body.release();
  expect(await receiptFor(r, anchor.inputId, runId)).toMatchObject({ outcome: "inserted", refusal: null });

  const expiring = delivery(runId, { expiresAt: Date.now() + 1_000 });
  await reach(expiring);
  await Bun.sleep(Math.max(0, expiring.expiresAt - Date.now()) + 50);
  body.release();
  expect(await receiptFor(r, expiring.inputId, runId)).toMatchObject({ outcome: "refused", refusal: "expired" });
  expect(r.store().input(expiring.jobId)).toBeUndefined();

  const withdrawing = delivery(runId);
  await reach(withdrawing);
  withdraw(r, runId, withdrawing.inputId);
  // 같은 연결의 봉투는 차례대로 처리된다: 뒤에 보낸 앞 전달의 메타가 같은 영수증을 다시 내면 철회도 처리됐다.
  send(r, anchor, { value: null });
  await receiptFor(r, anchor.inputId, runId, 2);
  body.release();
  expect(await receiptFor(r, withdrawing.inputId, runId)).toMatchObject({ outcome: "refused", refusal: "withdrawn" });
  expect(r.store().input(withdrawing.jobId)).toBeUndefined();

  const breaking = delivery(runId);
  await reach(breaking);
  await r.store().commit((doc) => ({
    doc: { ...doc, runs: doc.runs.map((run) => (run.run_id === runId && run.start !== null ? { ...run, start: { ...run.start, broken_report_id: randomUUID() } } : run)) },
  }));
  body.release();
  expect(await receiptFor(r, breaking.inputId, runId)).toMatchObject({ outcome: "refused", refusal: "stopping" });
  expect(r.store().input(breaking.jobId)).toBeUndefined();

  expect(body.sent).toEqual([anchor.text]);
});

test("세션 입력: 본체 상태를 읽는 사이 메타를 받은 연결이 끊기면 보내지 않고 busy 영수증을 적으며 넣기 전 기록을 남기지 않는다", async () => {
  const p = await prepared();
  const body = heldBody();
  const r = await boot(body.port, p);
  const runId = await startRun(r);
  const d = delivery(runId);
  send(r, d);
  await until(body.reading);
  r.peer.socket.destroy();
  await until(() => r.running.peer.epoch() === null);
  body.release();
  // 지금 연결이 없어 영수증은 저장소(outbox)에만 있고 다음 연결의 재전송이 싣는다.
  await until(() => r.store().inputReceipts(d.inputId).length > 0);
  expect(r.store().inputReceipts(d.inputId)[0]!.body).toMatchObject({ input_id: d.inputId, outcome: "refused", refusal: "busy" });
  expect(r.store().input(d.jobId)).toBeUndefined();
  expect(body.sent).toEqual([]);
});


// 실제 본체 포트(src/session/body-port.ts)를 가짜 hc·가짜 본체 프로세스에 잇는다(start.test.ts의 realBody와 같은 조립).
function realBody(options: { failLog?: (line: string) => boolean } = {}) {
  const root = scratch("olive-session-input-body-");
  const { hcBin, bodyScript } = installFakes(root);
  const sessionDir = join(root, "sessions");
  const relayDir = join(root, "relay");
  const logs: string[] = [];
  const port = createBodyProcessPort({
    hcBin,
    sessionDir,
    relayDir,
    bodyUid: process.getuid!(),
    pollMs: 50,
    graceMs: 5_000,
    setTimer: (ms, fire) => {
      const handle = setTimeout(fire, ms);
      return () => clearTimeout(handle);
    },
    log: (line) => {
      logs.push(line);
      if (options.failLog?.(line) === true) throw new Error("주입한 로그 실패");
    },
  });
  cleanups.push(() => port.stop());
  const fake = spawnFakeBody(bodyScript, relayDir);
  cleanups.push(async () => fake.kill());
  // 실행 폴더는 launch가 만든다. startRun 뒤에 부른다.
  const hc = () => fakeHcFiles(join(sessionDir, readdirSync(sessionDir)[0]!, "home"));
  let handler: ToolHandler | null = null;
  const attachTools = (h: ToolHandler) => {
    handler = h;
    port.attachTools!(h);
  };
  // 연결기처럼 넣은 말의 턴이 끝났다고 알린다. 알리기 전에는 다음 말을 넣지 않는다.
  const turnEnded = async () => {
    const turn = randomUUID();
    for (const report of [{ event: "start", turn }, { event: "end", turn, error: null }] as const) await handler!(TURN_REPORT, encodeTurnReport(report), new AbortController().signal);
  };
  return { port: { ...port, attachTools }, logs, hc, turnEnded };
}

// 가짜 hc의 다음 상태 읽기(hc get)를 붙든 채 입력 하나를 보내, 포트가 상태를 읽는 자리까지 오게 한다.
async function heldAtRead(r: Booted, hc: ReturnType<typeof fakeHcFiles>, runId: string, d: Delivery = delivery(runId)): Promise<Delivery> {
  hc.holdGet();
  send(r, d);
  await until(hc.getHeld, 10_000);
  return d;
}

// 가짜 시계: from 뒤에 걸린 넣기 상한 타이머(읽기·보내기)마다 ms만큼 시간을 흘리고, 다 찬 것을 부른다. 걸린 뒤 흘린 만큼만 센다.
function advance(r: Booted, from: number, ms: number) {
  for (const timer of r.timers.slice(from)) {
    if (timer.done || (timer.ms !== INSERT_READ_WAIT_MS && timer.ms !== INSERT_WAIT_MS)) continue;
    timer.elapsed += ms;
    if (timer.elapsed >= timer.ms) {
      timer.done = true;
      timer.fire();
    }
  }
}

// 감독이 같은 입력을 새 전달로 다시 보내고, 실행기가 그 값 틀까지 받아 넣기 줄에 세운 뒤에 돌아온다(값을 받으면 메타 시한 타이머가 거둬진다).
async function resend(r: Booted, d: Delivery): Promise<Delivery> {
  const again = { ...d, inputId: randomUUID() };
  const from = r.timers.length;
  send(r, again);
  await until(() => r.timers.slice(from).some((t) => t.done && t.ms > 29_000 && t.ms <= 30_000), 10_000);
  return again;
}

test("세션 입력(실제 본체 포트): 상태를 읽는 사이 session_stop을 접수해 읽기가 끊기면 보내지 않고 stopping 영수증을 적으며 넣기 전 기록을 남기지 않는다", async () => {
  const p = await prepared();
  const body = realBody();
  const r = await boot(body.port, p);
  const runId = await startRun(r);
  const hc = body.hc();
  const d = await heldAtRead(r, hc, runId);
  r.peer.socket.write(frame(fromSupervisor(r.clock, r.name, "session_stop", { run_id: runId, reason: "daily_rotation" }, { stop_generation: 0, run_generation: RUN_GENERATION })));
  expect(await r.running.done).toBe(94);
  await until(() => r.store().inputReceipts(d.inputId).length > 0, 10_000);
  expect(r.store().inputReceipts(d.inputId)[0]!.body).toMatchObject({ input_id: d.inputId, outcome: "refused", refusal: "stopping" });
  expect(r.store().input(d.jobId)).toBeUndefined();
  expect(existsSync(hc.dir)).toBe(true);
  expect(hc.calls().filter((call) => call[0] === "connect")).toEqual([]);
}, 30_000);

test("세션 입력(실제 본체 포트): 상태를 읽는 사이 core가 끝나 깨짐 보고를 적었으면 보내지 않고 stopping 영수증을 적으며 넣기 전 기록을 남기지 않는다", async () => {
  const p = await prepared();
  const body = realBody();
  const r = await boot(body.port, p);
  const runId = await startRun(r);
  const hc = body.hc();
  const d = await heldAtRead(r, hc, runId);
  hc.die();
  await until(() => (r.store().run(runId)?.start?.broken_report_id ?? null) !== null, 10_000);
  hc.releaseGet();
  expect(await receiptFor(r, d.inputId, runId)).toMatchObject({ outcome: "refused", refusal: "stopping" });
  expect(r.store().input(d.jobId)).toBeUndefined();
  expect(hc.calls().filter((call) => call[0] === "connect")).toEqual([]);
}, 30_000);

// 리뷰 재현: 상태 읽기를 풀지 않은 채 core가 끝나고(깨짐 보고) 감독의 정지로 실행기가 끝난다. 운영 진입점은 running.done에 곧바로 끝나므로
// 그 순간의 저장소를 복사해 다음 세대가 그 복사본으로 뜬다(끝난 뒤의 영수증 저장은 운영에서 일어나지 않는다).
test("세션 입력(실제 본체 포트): 상태를 읽는 사이 core가 끝나고 정지로 실행기가 끝나도 그 입력의 넣기 전 기록이 남지 않아, 다음 세대가 같은 입력을 본체에 정확히 한 번 넣는다", async () => {
  const p = await prepared();
  const body = realBody();
  const r = await boot(body.port, p);
  const runId = await startRun(r);
  const hc = body.hc();
  const first = delivery(runId);
  send(r, first);
  expect(await receiptFor(r, first.inputId, runId)).toMatchObject({ outcome: "inserted", refusal: null });

  const d = await heldAtRead(r, hc, runId);
  const snapshot = join(scratch("olive-session-input-exit-"), "store");
  const exited = r.running.done.then((code) => {
    cpSync(p.dir, snapshot, { recursive: true });
    return code;
  });
  hc.die();
  await until(() => (r.store().run(runId)?.start?.broken_report_id ?? null) !== null, 10_000);
  r.peer.socket.write(frame(fromSupervisor(r.clock, r.name, "session_stop", { run_id: runId, reason: "session_broken" }, { stop_generation: 0, run_generation: RUN_GENERATION })));
  expect(await exited).toBe(94);
  await r.stop();
  const left = await SessionStore.open(snapshot);
  expect(left.inputReceipts(d.inputId).length > 0 || left.input(d.jobId) === undefined).toBe(true);
  expect(hc.calls().filter((call) => call[0] === "connect")).toHaveLength(1);

  // 다음 세대: 감독이 같은 입력(같은 input_job_id)을 새 실행에 새 전달로 보낸다.
  const nextBody = realBody();
  const r2 = await boot(nextBody.port, { ...p, dir: snapshot, marker: sha256(randomUUID()) });
  const ruleCheckId = r2.store().outboxAll().filter((event) => event.action === "report_rule_check").at(-1)!.id;
  const runId2 = await startRun({ ...r2, ruleCheckId });
  const again = { ...d, runId: runId2, inputId: randomUUID() };
  send(r2, again);
  expect(await receiptFor(r2, again.inputId, runId2)).toMatchObject({ outcome: "inserted", refusal: null });
  expect(nextBody.hc().sends().map((s) => s.sha)).toEqual([sha256(d.text)]);
}, 60_000);

// 리뷰 재현: 첫 입력을 처리 중인 모델이 둘째 입력의 상태 읽기 중에 request_reply를 부른다. 그 tool_call은 첫 입력의 input_job_id를 싣는다
// (감독은 처리 위치와 다른 input_job_id의 답을 not_own_input으로 거절한다: src/supervisor/frontdoor/reply-tool.ts).
test("세션 입력(실제 본체 포트): 둘째 입력의 상태를 읽는 사이 부른 도구 호출은 첫 입력의 input_job_id를 싣고, 둘째 입력은 그 뒤에 한 번 넣는다", async () => {
  const p = await prepared();
  const body = realBody();
  let handler: ToolHandler | null = null;
  const port: BodyPort = {
    ...body.port,
    attachTools: (h) => {
      handler = h;
      body.port.attachTools(h);
    },
  };
  const r = await boot(port, p);
  const runId = await startRun(r);
  const hc = body.hc();
  const first = delivery(runId);
  send(r, first);
  expect(await receiptFor(r, first.inputId, runId)).toMatchObject({ outcome: "inserted", refusal: null });

  const second = await heldAtRead(r, hc, runId);
  void handler!("request_reply", new TextEncoder().encode(JSON.stringify({ text: "첫 턴의 답" })), new AbortController().signal);
  await until(() => r.peer.got.some((e) => (e.header.action as string) === "tool_call"));
  const call = r.peer.got.find((e) => (e.header.action as string) === "tool_call")!;
  expect((call.body as { input_job_id: string | null }).input_job_id).toBe(first.jobId);
  expect(hc.sends().map((s) => s.sha)).toEqual([sha256(first.text)]);

  // 그 호출의 답을 기다리는 동안은 상태가 받을 수 있는 낱말이어도 넣지 않는다. 호출이 끝난 뒤의 새 전달을 넣는다.
  hc.releaseGet();
  expect(await receiptFor(r, second.inputId, runId)).toMatchObject({ outcome: "refused", refusal: "busy" });
  expect(r.store().input(second.jobId)).toBeUndefined();
  r.timers.findLast((t) => t.ms === TOOL_WAIT_MS && !t.done)!.fire();
  await body.turnEnded();
  const again = { ...second, inputId: randomUUID() };
  send(r, again);
  expect(await receiptFor(r, again.inputId, runId)).toMatchObject({ outcome: "inserted", refusal: null });
  expect(hc.sends().map((s) => s.sha)).toEqual([sha256(first.text), sha256(second.text)]);
}, 30_000);

test("세션 입력(실제 본체 포트): 상태를 읽는 사이 넣기 상한만 지나면 busy이고, 읽은 뒤 넣기 직전 검사가 던지면 보내지 않고 기록도 남기지 않아 새 전달로 넣는다", async () => {
  const p = await prepared();
  const body = realBody();
  const r = await boot(body.port, p);
  const runId = await startRun(r);
  const hc = body.hc();
  // 이 조립이 실제로 넣는 것을 먼저 본다.
  const anchor = delivery(runId);
  send(r, anchor);
  expect(await receiptFor(r, anchor.inputId, runId)).toMatchObject({ outcome: "inserted", refusal: null });
  expect(hc.sends().map((s) => s.sha)).toEqual([sha256(anchor.text)]);

  // 상한: SessionInputs가 이 읽기에 건 INSERT_READ_WAIT_MS 타이머를 부른다.
  const from = r.timers.length;
  const capped = await heldAtRead(r, hc, runId);
  r.timers.slice(from).find((t) => !t.done && t.ms === INSERT_READ_WAIT_MS)!.fire();
  expect(await receiptFor(r, capped.inputId, runId)).toMatchObject({ outcome: "refused", refusal: "busy" });
  expect(r.store().input(capped.jobId)).toBeUndefined();
  hc.releaseGet();

  // 검사의 예외: 읽는 사이부터 저장소의 runs()(recheck가 부른다)가 던지게 한다. 아직 아무것도 적지 않았으므로 영수증 없이 끝나고,
  // 감독의 새 전달이 그 입력을 넣는다.
  const thrown = await heldAtRead(r, hc, runId);
  const store = r.store();
  const runs = store.runs.bind(store);
  let throwing = true;
  store.runs = () => {
    if (throwing) throw new Error("주입한 예외");
    return runs();
  };
  const failures = r.logs.filter((line) => line === "세션 입력 처리가 던졌다").length;
  hc.releaseGet();
  await until(() => r.logs.filter((line) => line === "세션 입력 처리가 던졌다").length > failures);
  throwing = false;
  expect(store.inputReceipts(thrown.inputId)).toEqual([]);
  expect(store.input(thrown.jobId)).toBeUndefined();
  expect(hc.sends().map((s) => s.sha)).toEqual([sha256(anchor.text)]);
  await body.turnEnded();
  const resent = { ...thrown, inputId: randomUUID() };
  send(r, resent);
  expect(await receiptFor(r, resent.inputId, runId)).toMatchObject({ outcome: "inserted", refusal: null });
  expect(hc.sends().map((s) => s.sha)).toEqual([sha256(anchor.text), sha256(thrown.text)]);
}, 30_000);


// 리뷰 재현: 상태 읽기가 그 상한 가까이 걸리고 보내기도 조금 늦게 끝난다. 보내기 상한은 보내기 직전부터 재므로 hc connect를 끊지 않고
// hc의 답을 받는다. 읽기부터 한 상한으로 재면 둘의 합이 그 상한을 넘겨 hc connect를 띄운 직후 끊고, 넣었는지 모르는 채 inserted가 된다.
test("세션 입력(실제 본체 포트): 상태 읽기에 쓴 시간이 보내기 상한을 깎지 않아, 읽기가 상한 가까이 걸리고 보내기가 늦어도 hc의 답을 받아 inserted다", async () => {
  const p = await prepared();
  const body = realBody();
  const r = await boot(body.port, p);
  const runId = await startRun(r);
  const hc = body.hc();
  const from = r.timers.length;
  hc.holdConnect();
  const d = await heldAtRead(r, hc, runId);
  advance(r, from, INSERT_READ_WAIT_MS - 1);
  hc.releaseGet();
  await until(() => hc.sends().length === 1, 10_000);
  // 읽기와 보내기를 합치면 INSERT_WAIT_MS를 1초 넘는다. 보내기만으로는 넘지 않는다.
  advance(r, from, INSERT_WAIT_MS - INSERT_READ_WAIT_MS + 1_000);
  hc.releaseConnect();
  expect(await receiptFor(r, d.inputId, runId)).toMatchObject({ outcome: "inserted", refusal: null });
  expect(r.logs.filter((line) => line.includes("넣었는지 모른다"))).toEqual([]);
  expect(r.store().input(d.jobId)).toBeDefined();
  expect(hc.sends().map((s) => s.sha)).toEqual([sha256(d.text)]);
}, 30_000);

// 경계: 기록 저장을 붙든 채 시간을 흘려도 보내기 상한은 보내기 직전부터 재므로, 보내기에서 29,999ms에는 hc의 답을 기다리고 1ms 뒤 끊는다.
// 보내기 상한이 없거나 읽기·저장부터 재면 이 두 단언 중 하나에서 실패한다.
test("세션 입력(실제 본체 포트): 보내기 상한은 기록 저장 뒤 보내기 직전부터 30초라, 저장에 시간을 써도 보내기 29,999ms에는 기다리고 1ms 뒤 끊는다", async () => {
  const p = await prepared();
  const body = realBody();
  const r = await boot(body.port, p);
  const runId = await startRun(r);
  const hc = body.hc();
  // 넣기 전 기록을 적는 commit(inputs가 하나 느는 것) 하나를 시험이 풀 때까지 붙든다.
  const store = r.store();
  const commit = store.commit.bind(store);
  let releaseClaim: (() => void) | null = null;
  let armed = true;
  store.commit = (change) => {
    let claims = false;
    try {
      const next = armed ? change({ inputs: [] } as unknown as Parameters<typeof change>[0]) : "unchanged";
      claims = next !== "unchanged" && next.doc.inputs.length === 1;
    } catch {
      claims = false;
    }
    if (!claims) return commit(change);
    armed = false;
    return new Promise<void>((resolve) => (releaseClaim = resolve)).then(() => commit(change));
  };
  const from = r.timers.length;
  hc.holdConnect();
  cleanups.push(async () => hc.releaseConnect());
  const d = await heldAtRead(r, hc, runId);
  advance(r, from, INSERT_READ_WAIT_MS - 1);
  hc.releaseGet();
  await until(() => releaseClaim !== null, 10_000);
  // 저장에 보내기 상한만큼 시간을 쓴다.
  advance(r, from, INSERT_WAIT_MS);
  releaseClaim!();
  await until(() => hc.sends().length === 1, 10_000);

  advance(r, from, INSERT_WAIT_MS - 1);
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(receipts(r).filter((e) => (e.body as { input_id: string }).input_id === d.inputId)).toEqual([]);
  expect(r.logs.filter((line) => line.includes("넣었는지 모른다"))).toEqual([]);

  advance(r, from, 1);
  await until(() => r.logs.includes(`세션 입력 ${d.inputId}: 넣었는지 모른다(aborted). 넣은 것으로 본다`), 5_000);
  expect(await receiptFor(r, d.inputId, runId)).toMatchObject({ outcome: "inserted", refusal: null });
  expect(hc.sends().map((s) => s.sha)).toEqual([sha256(d.text)]);
}, 30_000);

// 상한 타이머 자체의 예외. 걸기가 던지면 그 단계를 부르지 않은 것이 확실하므로 보내지 않은 거절이고, 단계가 끝난 뒤 풀기가 던져도
// 받은 결과를 그대로 쓴다. 보내기 자체의 예외는 지금처럼 넣었는지 모르는 끝이다(위의 session_stop 시험).
test("세션 입력(실제 본체 포트): 넣기 단계의 상한을 걸지 못하면 그 단계를 부르지 않고 busy이며, 끝난 뒤 상한을 풀지 못해도 받은 답을 그대로 쓴다", async () => {
  const p = await prepared();
  const body = realBody();
  const r = await boot(body.port, p);
  const runId = await startRun(r);
  const hc = body.hc();
  const calls = (name: string) => hc.calls().filter((call) => call[0] === name).length;
  // 메타 시한 타이머가 INSERT_WAIT_MS와 같은 ms로 걸리지 않게 1초 전에 낸 봉투로 보낸다.
  const old = { issuedAt: Date.now() - 1_000 };
  const never = () => false;

  // 보내기 상한을 걸지 못함: hc connect를 띄우지 않고 넣기 전 기록을 지워 busy, 새 전달이 넣는다.
  r.timerFault.set = (ms) => ms === INSERT_WAIT_MS;
  const unset = delivery(runId);
  send(r, unset, old);
  expect(await receiptFor(r, unset.inputId, runId)).toMatchObject({ outcome: "refused", refusal: "busy" });
  expect(r.store().input(unset.jobId)).toBeUndefined();
  expect(calls("connect")).toBe(0);
  r.timerFault.set = never;
  const again = { ...unset, inputId: randomUUID() };
  send(r, again, old);
  expect(await receiptFor(r, again.inputId, runId)).toMatchObject({ outcome: "inserted", refusal: null });
  expect(hc.sends().map((s) => s.sha)).toEqual([sha256(unset.text)]);

  await body.turnEnded();

  // 읽기 상한을 걸지 못함: hc get을 띄우지 않고 기록 없이 busy.
  const gets = calls("get");
  r.timerFault.set = (ms) => ms === INSERT_READ_WAIT_MS;
  const unread = delivery(runId);
  send(r, unread, old);
  expect(await receiptFor(r, unread.inputId, runId)).toMatchObject({ outcome: "refused", refusal: "busy" });
  expect(calls("get")).toBe(gets);
  expect(r.store().input(unread.jobId)).toBeUndefined();
  r.timerFault.set = never;

  // 넣은 답 뒤 두 상한을 풀지 못함: 넣었는지 모르는 끝이 아니라 hc의 답대로 inserted.
  r.timerFault.cancel = (ms) => ms === INSERT_READ_WAIT_MS || ms === INSERT_WAIT_MS;
  const placed = delivery(runId);
  send(r, placed, old);
  expect(await receiptFor(r, placed.inputId, runId)).toMatchObject({ outcome: "inserted", refusal: null });
  expect(r.logs.filter((line) => line.includes("넣었는지 모른다"))).toEqual([]);
  await body.turnEnded();

  // 넣지 않았다는 답 뒤 보내기 상한을 풀지 못함: 기록을 지우고 busy.
  hc.answer(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "body is working, not idle", data: { kind: "status_mismatch" } } }));
  const declined = delivery(runId);
  send(r, declined, old);
  expect(await receiptFor(r, declined.inputId, runId)).toMatchObject({ outcome: "refused", refusal: "busy" });
  expect(r.store().input(declined.jobId)).toBeUndefined();
  expect(calls("connect")).toBe(3);
  expect(r.logs.filter((line) => line.includes("넣었는지 모른다"))).toEqual([]);
  expect(r.logs.filter((line) => line.endsWith("상한을 풀지 못했다"))).toHaveLength(4);
}, 30_000);

test("세션 입력(실제 본체 포트): 보내는 중에 session_stop을 접수하면 정지가 hc connect를 끊어 넣었는지 모르는 끝이 된다", async () => {
  const p = await prepared();
  const body = realBody();
  const r = await boot(body.port, p);
  const runId = await startRun(r);
  const hc = body.hc();
  hc.holdConnect();
  cleanups.push(async () => hc.releaseConnect());
  const d = delivery(runId);
  send(r, d);
  await until(() => hc.sends().length === 1, 10_000);
  r.peer.socket.write(frame(fromSupervisor(r.clock, r.name, "session_stop", { run_id: runId, reason: "daily_rotation" }, { stop_generation: 0, run_generation: RUN_GENERATION })));
  expect(await r.running.done).toBe(94);
  await until(() => r.logs.includes(`세션 입력 ${d.inputId}: 넣었는지 모른다(aborted). 넣은 것으로 본다`), 10_000);
}, 30_000);

// 읽기와 보내기 상한의 합이 감독의 영수증 기다림보다 짧아도, 전달·저장이 늦으면 감독이 같은 입력을 새 전달로 다시 보낸다. 그 전달이 앞 전달의
// 상태 읽기나 보내기와 겹쳐도 넣기는 한 줄로 돌고 뒤 전달은 앞 전달의 넣기 전 기록을 보므로, 본체에는 한 번만 들어간다.
test("세션 입력(실제 본체 포트): 감독의 다시 보내기가 앞 전달의 상태 읽기·보내기와 겹쳐도 같은 입력을 한 번만 넣는다", async () => {
  expect(INSERT_READ_WAIT_MS + INSERT_WAIT_MS).toBeLessThan(INPUT_RECEIPT_WAIT_MS);
  const p = await prepared();
  const body = realBody();
  const r = await boot(body.port, p);
  const runId = await startRun(r);
  const hc = body.hc();
  const gets = () => hc.calls().filter((call) => call[0] === "get").length;

  // 상태 읽기와 겹침: 뒤 전달은 앞 전달의 읽기가 끝나기 전에 상태를 읽지 않는다.
  const reading = await heldAtRead(r, hc, runId);
  const readGets = gets();
  const duringRead = await resend(r, reading);
  expect(gets()).toBe(readGets);
  hc.releaseGet();
  expect(await receiptFor(r, reading.inputId, runId)).toMatchObject({ outcome: "inserted", refusal: null });
  expect(await receiptFor(r, duringRead.inputId, runId)).toMatchObject({ outcome: "inserted", refusal: null });
  expect(r.logs).toContain(`세션 입력 ${duringRead.inputId}: 이미 넣은 입력이다(input_job_id ${reading.jobId}). 다시 넣지 않는다`);
  expect(hc.sends().map((s) => s.sha)).toEqual([sha256(reading.text)]);

  await body.turnEnded();

  // 보내기와 겹침: 앞 전달이 hc의 답을 기다리는 사이 온 전달도 넣지 않는다.
  hc.holdConnect();
  const sending = delivery(runId);
  send(r, sending);
  await until(() => hc.sends().length === 2, 10_000);
  const duringSend = await resend(r, sending);
  hc.releaseConnect();
  expect(await receiptFor(r, sending.inputId, runId)).toMatchObject({ outcome: "inserted", refusal: null });
  expect(await receiptFor(r, duringSend.inputId, runId)).toMatchObject({ outcome: "inserted", refusal: null });
  expect(hc.sends().map((s) => s.sha)).toEqual([sha256(reading.text), sha256(sending.text)]);
  expect(hc.calls().filter((call) => call[0] === "connect")).toHaveLength(2);
}, 30_000);

test("세션 입력(실제 본체 포트): hc가 넣지 않았다고 답한 뒤 포트와 실행기의 진단 로그가 던져도 busy이고 넣기 전 기록을 지워, 새 전달이 다시 보낸다", async () => {
  const p = await prepared();
  let thrown = 0;
  const failLog = (line: string) => {
    const fail = line.startsWith("hc가 넣지 않았다(") || line.includes("본체가 받지 않았다(");
    if (fail) thrown++;
    return fail;
  };
  const body = realBody({ failLog });
  const r = await boot(body.port, p, { failLog });
  const runId = await startRun(r);
  const hc = body.hc();
  hc.answer(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "body is working, not idle", data: { kind: "status_mismatch" } } }));
  const d = delivery(runId);
  send(r, d);
  expect(await receiptFor(r, d.inputId, runId)).toMatchObject({ outcome: "refused", refusal: "busy" });
  expect(r.store().input(d.jobId)).toBeUndefined();
  const again = { ...d, inputId: randomUUID() };
  send(r, again);
  expect(await receiptFor(r, again.inputId, runId)).toMatchObject({ outcome: "refused", refusal: "busy" });
  expect(r.store().input(d.jobId)).toBeUndefined();
  expect(hc.calls().filter((call) => call[0] === "connect")).toHaveLength(2);
  // 전달마다 포트의 거절 로그와 실행기의 거절 로그가 하나씩 던졌다.
  expect(thrown).toBe(4);
}, 30_000);

// ---- 턴이 오류로 끝난 뒤 ----

const BUSY = { outcome: "refused", refusal: "busy" };
const STOPPING = { outcome: "refused", refusal: "stopping" };
const INSERTED = { outcome: "inserted", refusal: null };
const MINUTE = 60_000;

// 시작된 실행 하나와, 연결기 대신 턴의 끝을 알리는 자리. 상태는 가짜 hc의 보고로 정하고, 감독은 답 글마다 supervisor.outcome으로 바로 답한다
// (null이면 답을 미룬다). knows가 false면 까닭 칸을 모르는 앞 감독처럼 그 칸이 든 글을 거절한다. 다른 도구에는 ask가 정한 답을 준다. letters는 감독에 닿은
// 답 글과 그 글이 묶인 말이고, why는 까닭 칸의 값이다.
const REF = randomUUID();
async function failing() {
  const body = realBody();
  let handler: ToolHandler | null = null;
  const supervisor = { outcome: "ok" as string | null, next: null as object | null, knows: true };
  const letters: { jobId: string; text: string; why: unknown; answer: (outcome: string, reason?: string) => void }[] = [];
  const onCall = (peer: Peer, callId: string) => {
    const envelope = peer.got.find((e) => (e.header.action as string) === "tool_call" && (e.body as { call_id?: string }).call_id === callId)!;
    const call = envelope.body as { run_id: string; input_job_id: string; tool: string };
    const respond = (value: object) => {
      const text = JSON.stringify(value);
      const bytes = new TextEncoder().encode(text);
      const meta = sealSessionEnvelope(
        {
          sender: "supervisor",
          recipient: envelope.header.sender,
          action: "tool_result",
          request_id: randomUUID(),
          stop_generation: 0,
          run_generation: RUN_GENERATION,
          issued_at: Date.now(),
          nonce: randomBytes(16).toString("hex"),
          body: { call_id: callId, run_id: call.run_id, value_digest: valueDigestOf(bytes), value_length: bytes.length },
        },
        supervisorKeys.privateKey,
      );
      peer.socket.write(frame(meta));
      peer.socket.write(valueFrame(callId, text));
    };
    if (call.tool !== "request_reply") return respond(supervisor.next!);
    const answer = (outcome: string, reason?: string) => respond({ outcome, tool: "request_reply", reason });
    const { text, turn_failure: why } = JSON.parse(peer.values.get(callId)!);
    letters.push({ jobId: call.input_job_id, text, why, answer });
    if (!supervisor.knows && why !== undefined) return respond({ outcome: "refused", tool: "request_reply", reason: "unknown_field", field: "turn_failure" });
    if (supervisor.outcome !== null) answer(supervisor.outcome);
  };
  const r = await boot({ ...body.port, attachTools: (h) => (handler = h) }, await prepared(), { onCall });
  const runId = await startRun(r);
  const hc = body.hc();
  const state = (word: string, records: unknown[] = []) => hc.setState({ reported: true, status: { state: word }, records });
  const tool = (name: string, args: Uint8Array) => handler!(name, args, new AbortController().signal);
  const reply = (text: string) => tool("request_reply", new TextEncoder().encode(JSON.stringify({ text })));
  // 작업자나 게시의 도구를 부르고 감독이 answer로 답한다.
  const ask = (answer: ToolAnswer | PublicationAnswer, args: object = { ref: REF }) => {
    supervisor.next = answer;
    return tool(answer.tool, new TextEncoder().encode(JSON.stringify(args)));
  };
  // 연결기처럼 시작을 먼저 알린다.
  const report = async (error: StopFailure | null, turn: string = randomUUID()) => {
    await tool(TURN_REPORT, encodeTurnReport({ event: "start", turn }));
    return tool(TURN_REPORT, encodeTurnReport({ event: "end", turn, error }));
  };
  // 연결기처럼 알린다: 오류면 실패 글의 답을 받은 뒤에 보고한다.
  const ended = async (error: StopFailure | null) => {
    if (error !== null) await tool("request_reply", noticeArgs(FAILURE_NOTICES[FAILURE_KINDS[error]], error));
    expect((await report(error)).kind).toBe("result");
  };
  const put = async (d: Delivery = delivery(runId)) => {
    send(r, d);
    return { d, receipt: await receiptFor(r, d.inputId, runId) };
  };
  // 감독이 같은 말을 새 전달로 다시 보낸다.
  const again = (d: Delivery) => put({ ...d, inputId: randomUUID() });
  // 말 하나를 본체에 넣는다(그 턴이 돈다).
  const talk = async () => {
    state("idle");
    const { d, receipt } = await put();
    expect(receipt).toMatchObject(INSERTED);
    return d;
  };
  // 걸린 타이머 하나의 시간이 지난다.
  const lapse = async (match: (ms: number) => boolean) => {
    const waiting = () => r.timers.findLast((t) => match(t.ms) && !t.done);
    await until(() => waiting() !== undefined, 10_000);
    const timer = waiting()!;
    timer.done = true;
    timer.fire();
  };
  const broken = () => r.peer.got.filter((e) => e.header.action === "report_session_broken").map((e) => (e.body as { cause: string }).cause);
  const textsTo = (d: Delivery) => letters.filter((l) => l.jobId === d.jobId).map((l) => l.text);
  const whys = () => letters.filter((l) => FIXED_NOTICES.includes(l.text)).map((l) => l.why);
  const alerts = (line: string) => r.logs.filter((l) => l === line).length;
  const spaced = (count: number, last_at = Date.now()) => r.store().saveReopens({ count, last_at });
  return { r, runId, hc, state, tool, reply, ask, report, ended, put, again, talk, lapse, broken, letters, textsTo, whys, alerts, spaced, supervisor, sent: () => hc.sends().length };
}

test("오류로 끝난 턴 뒤(실제 본체 포트): 서버 일시 오류의 error는 턴이 끝난 것을 본 뒤 한 번만 받고, 도는 턴이 있거나 새 보고가 없으면 넣지 않는다", async () => {
  const f = await failing();
  const first = await f.talk();
  await f.ended("server_error");
  for (const [word, records] of [["working", []], ["error", [{ state: "working" }]], ["error", [{ state: "blocked" }]], ["blocked", []]] as const) {
    f.state(word, [...records]);
    expect((await f.put()).receipt, word).toMatchObject(BUSY);
  }
  expect(f.sent()).toBe(1);
  f.state("error");
  const { d: second, receipt } = await f.put();
  expect(receipt).toMatchObject(INSERTED);
  expect(f.hc.sends().map((s) => s.keys)).toEqual([["terminal", "text"], ["terminal", "text"]].map((keys, i) => (i === 0 ? ["if", ...keys] : keys)));

  // 넣은 뒤의 error는 앞 턴의 것일 수 있다. 그 턴의 끝을 볼 때까지 넣지 않는다.
  expect((await f.put()).receipt).toMatchObject(BUSY);
  expect(f.sent()).toBe(2);
  await f.ended("overloaded");
  expect((await f.put()).receipt).toMatchObject(INSERTED);
  expect(f.broken()).toEqual([]);
  for (const d of [first, second]) expect(f.textsTo(d)).toEqual([FAILURE_NOTICES.error]);
}, 30_000);

test("오류로 끝난 턴 뒤(실제 본체 포트): hc가 넣지 않았다고 답했으면 턴이 끝난 것을 본 기억이 남아 다음 전달을 넣는다", async () => {
  const f = await failing();
  await f.talk();
  f.state("error");
  await f.ended("overloaded");
  f.hc.answer(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "no terminal", data: { kind: "unavailable" } } }));
  expect((await f.put()).receipt).toMatchObject(BUSY);
  f.hc.answer(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { status: "error" } }));
  expect((await f.put()).receipt).toMatchObject(INSERTED);
}, 30_000);

test("오류로 끝난 턴 뒤(실제 본체 포트): 넣었는지 모르는 끝이면 앞 턴의 기억을 되살리지 않아, 상태가 아직 error인 사이의 말을 도는 턴에 겹쳐 넣지 않는다", async () => {
  const f = await failing();
  await f.talk();
  f.state("error");
  await f.ended("server_error");
  f.hc.answer("읽지 못할 답");
  const { d, receipt } = await f.put();
  expect(receipt).toMatchObject(INSERTED);
  expect(f.r.logs.filter((line) => line.startsWith(`세션 입력 ${d.inputId}: 넣었는지 모른다`))).toHaveLength(1);
  expect((await f.put()).receipt).toMatchObject(BUSY);
  expect(f.sent()).toBe(2);
}, 30_000);

const endOf = (error: StopFailure) => encodeTurnReport({ event: "end", turn: "t", error });
// 기대값의 근거: 사용 한도로 거절된 뒤에는 화면에 유료 크레딧으로 바꾸는 선택지가 든 메뉴가 열릴 수 있어, 서버 일시 오류로 확인된 까닭이 아니면 상태를 믿지 않는다.
for (const [name, bytes, notice] of [
  ["rate_limit", endOf("rate_limit"), WAITING_NOTICES.limit],
  ["billing_error", endOf("billing_error"), WAITING_NOTICES.account],
  ["invalid_request", endOf("invalid_request"), WAITING_NOTICES.error],
  ["unknown", endOf("unknown"), WAITING_NOTICES.error],
  ["모르는 새 이름", new TextEncoder().encode(JSON.stringify({ event: "end", turn: "t", error: "new_error_name" })), WAITING_NOTICES.error],
  ["읽지 못한 보고", new TextEncoder().encode("{"), WAITING_NOTICES.error],
  ["턴 식별자가 없는 보고", new TextEncoder().encode(JSON.stringify({ error: null })), WAITING_NOTICES.error],
] as const) {
  test(`오류로 끝난 턴 뒤(실제 본체 포트): ${name}로 끝난 세션에는 상태가 무엇이든 아무것도 넣지 않고, 온 말마다 까닭에 맞는 글 하나를 낸다`, async () => {
    const f = await failing();
    const first = await f.talk();
    await f.spaced(1);
    await f.reply("실패 글");
    await f.tool(TURN_REPORT, bytes.slice());
    const words: Delivery[] = [];
    for (const word of ["idle", "done", "error", "blocked", "working"]) {
      f.state(word);
      const { d, receipt } = await f.put();
      expect(receipt, word).toMatchObject(INSERTED);
      words.push(d);
    }
    await until(() => f.letters.length === 1 + words.length, 10_000);
    expect(f.sent()).toBe(1);
    expect(f.textsTo(first)).toEqual(["실패 글"]);
    for (const d of words) expect(f.textsTo(d)).toEqual([notice]);
    expect(f.broken()).toEqual([]);
  }, 30_000);
}

test("오류로 끝난 턴 뒤(실제 본체 포트): 로그인·계정·까닭 모름은 상태를 보지 않고 바로 새로 열고, 그 뒤의 말은 stopping이다", async () => {
  for (const error of ["authentication_failed", "account_on_hold", "unknown"] as const) {
    const f = await failing();
    const first = await f.talk();
    await f.ended(error);
    await until(() => f.broken().length === 1, 10_000);
    expect(f.broken(), error).toEqual(["main_exited"]);
    expect((await f.put()).receipt).toMatchObject(STOPPING);
    expect(f.textsTo(first)).toEqual([FAILURE_NOTICES[FAILURE_KINDS[error]]]);
    expect(f.sent()).toBe(1);
  }
}, 60_000);

test("오류로 끝난 턴 뒤(실제 본체 포트): 사용 한도는 처음에도 10분을 기다려 새로 열고, 기다리는 동안 온 말에는 한도라고 말하는 글을 낸다", async () => {
  const f = await failing();
  await f.talk();
  await f.ended("rate_limit");
  const { d, receipt } = await f.put();
  expect(receipt).toMatchObject(INSERTED);
  await until(() => f.textsTo(d).length === 1, 10_000);
  expect(f.textsTo(d)[0]).toContain("모델 사용이 제한돼 있어요");
  expect(f.broken()).toEqual([]);
  expect(f.r.timers.filter((t) => !t.done && t.ms > 9 * MINUTE && t.ms <= 10 * MINUTE)).toHaveLength(1);
}, 30_000);

test("오류로 끝난 턴 뒤(실제 본체 포트): 간격이 남은 동안 온 말은 영수증 뒤에 답할 수 없다는 글을 하나씩 차례로 내고, 간격이 지나면 말이 없어도 새로 연다", async () => {
  const f = await failing();
  await f.talk();
  const due = Date.now() + 5_000;
  expect(await f.spaced(1, due - 10 * MINUTE)).toBe(true);
  await f.ended("authentication_failed");
  await until(() => f.r.logs.some((line) => line.startsWith("실패한 턴 뒤 새 세션을 열기까지")), 10_000);

  f.supervisor.outcome = null;
  const { d, receipt } = await f.put();
  expect(receipt).toMatchObject(INSERTED);
  await until(() => f.textsTo(d).length === 1, 10_000);
  const actions = f.r.peer.got.map((e) => e.header.action as string);
  expect(actions.lastIndexOf("tool_call")).toBeGreaterThan(actions.lastIndexOf("receipt_input"));

  // 앞 글의 답을 받기 전에는 뒤의 말을 적지 않는다: 적으면 앞 글이 뒤의 말의 답이 된다.
  const next = delivery(f.runId);
  send(f.r, next);
  await Bun.sleep(500);
  expect(f.r.store().input(next.jobId)).toBeUndefined();
  f.letters.at(-1)!.answer("ok");
  expect(await receiptFor(f.r, next.inputId, f.runId)).toMatchObject(INSERTED);
  await until(() => f.textsTo(next).length === 1, 10_000);
  f.letters.at(-1)!.answer("ok");
  for (const word of [d, next]) expect(f.textsTo(word)).toEqual([WAITING_NOTICES.login]);
  expect(f.sent()).toBe(1);
  expect(f.broken()).toEqual([]);

  await Bun.sleep(Math.max(0, due - Date.now()) + 50);
  await f.lapse((ms) => ms <= 5_000 && ms > 0 && ms !== INSERT_READ_WAIT_MS);
  await until(() => f.broken().length === 1, 10_000);
  expect(f.r.store().reopens().count).toBe(2);
}, 30_000);

test("오류로 끝난 턴 뒤(실제 본체 포트): 다시 볼 타이머를 걸지 못했어도 간격이 지난 뒤 온 말이 새로 연다", async () => {
  const f = await failing();
  await f.talk();
  const due = Date.now() + 1_000;
  await f.spaced(1, due - 10 * MINUTE);
  f.r.timerFault.set = (ms) => ms <= 1_000;
  await f.ended("authentication_failed");
  await until(() => f.r.logs.includes("세션을 다시 볼 타이머를 걸지 못했다"), 10_000);
  f.r.timerFault.set = () => false;
  await Bun.sleep(Math.max(0, due - Date.now()) + 50);
  expect(f.broken()).toEqual([]);
  expect((await f.put()).receipt).toMatchObject(STOPPING);
  expect(f.broken()).toEqual(["main_exited"]);
}, 30_000);

test("오류로 끝난 턴 뒤(실제 본체 포트): 일시 오류가 이어서 세 번이면 새로 열고, 사이에 마친 턴이 있으면 다시 센다. 간격이 남았으면 같은 세션이 계속 받는다", async () => {
  const f = await failing();
  await f.talk();
  f.state("error");
  for (const error of ["server_error", "overloaded", null, "server_error", "overloaded"] as const) await f.ended(error);
  expect((await f.put()).receipt).toMatchObject(INSERTED);
  await until(() => f.r.store().reopens().count === 0);
  await f.spaced(1);
  await f.ended("server_error");
  expect((await f.put()).receipt).toMatchObject(INSERTED);
  expect(f.sent()).toBe(3);
  expect(f.broken()).toEqual([]);
  await f.spaced(0, 0);
  await f.ended("server_error");
  await until(() => f.broken().length === 1, 10_000);
}, 30_000);

test("보고 없는 blocked(실제 본체 포트): 잠깐이면 다음 전달을 그대로 넣고, 이어지면 온 말마다 경보 한 줄과 글 하나를 내며 세션은 끝내지 않는다", async () => {
  const f = await failing();
  f.state("blocked");
  const flash = await f.put();
  expect(flash.receipt).toMatchObject(BUSY);
  f.state("idle");
  await f.lapse((ms) => ms === REPORT_WAIT_MS);
  expect((await f.again(flash.d)).receipt).toMatchObject(INSERTED);
  await f.ended(null);
  expect(f.alerts(BLOCKED_ALERT)).toBe(0);

  f.state("blocked");
  const { d } = await f.put();
  await f.lapse((ms) => ms === REPORT_WAIT_MS);
  await until(() => f.alerts(BLOCKED_ALERT) === 1, 10_000);
  expect((await f.again(d)).receipt).toMatchObject(INSERTED);
  const { d: next, receipt } = await f.put();
  expect(receipt).toMatchObject(INSERTED);
  await until(() => f.letters.length === 2, 10_000);
  for (const word of [d, next]) expect(f.textsTo(word)).toEqual([BLOCKED_NOTICE]);
  expect(f.alerts(BLOCKED_ALERT)).toBe(3);
  expect(f.alerts(ERROR_ALERT)).toBe(0);
  expect(f.sent()).toBe(1);
  expect(f.broken()).toEqual([]);

  // 막힘이 풀리면 다시 넣는다.
  f.state("done");
  expect((await f.put()).receipt).toMatchObject(INSERTED);
  expect(f.sent()).toBe(2);
}, 30_000);

test("보고 없는 blocked(실제 본체 포트): 넣은 말의 턴이 막히면 다음 말이 없어도 그 말에 글 하나를 내고, 뒤늦은 본체의 답은 받지 않는다", async () => {
  const f = await failing();
  const first = await f.talk();
  f.state("blocked");
  await f.lapse((ms) => ms === TURN_CHECK_MS);
  await f.lapse((ms) => ms === REPORT_WAIT_MS);
  await until(() => f.letters.length === 1, 10_000);
  const { d } = await f.put();
  await until(() => f.letters.length === 2, 10_000);
  expect(await f.reply("뒤늦은 답")).toEqual({ kind: "error", code: "stopping" });
  expect(f.letters.map(({ jobId, text }) => ({ jobId, text }))).toEqual([
    { jobId: first.jobId, text: FAILURE_NOTICES.error },
    { jobId: d.jobId, text: BLOCKED_NOTICE },
  ]);
  expect(f.broken()).toEqual([]);

  // 막힘이 풀려도 그 턴이 끝났다는 보고가 와야 넣는다. 새로 넣은 말의 답은 받는다.
  f.state("done");
  expect((await f.put()).receipt).toMatchObject(BUSY);
  await f.report(null);
  const { d: last } = await f.put();
  expect((await f.reply("답")).kind).toBe("result");
  expect(f.textsTo(last)).toEqual(["답"]);
}, 30_000);

test("보고 없는 blocked(실제 본체 포트): 막힌 동안 같은 경보 줄을 어느 한 시간에도 두 번 넘게 다시 내고, 사람에게 보내는 글은 되풀이하지 않는다", async () => {
  const f = await failing();
  const first = await f.talk();
  f.state("blocked");
  await f.lapse((ms) => ms === TURN_CHECK_MS);
  await f.lapse((ms) => ms === REPORT_WAIT_MS);
  // 상태를 한 번 볼 때마다 2분이 흐른다. 다음 타이머가 걸렸으면 그 판단이 끝났다.
  const look = async () => {
    f.r.ahead.ms += 2 * MINUTE;
    f.r.mono.ms += 2 * MINUTE;
    await f.lapse((ms) => ms === TURN_CHECK_MS);
    await until(() => f.r.timers.some((t) => !t.done && t.ms === TURN_CHECK_MS), 10_000);
    return f.alerts("경보: 까닭을 모르는 blocked라 세션 입력을 넣지 않는다");
  };
  await until(() => f.r.timers.some((t) => !t.done && t.ms === TURN_CHECK_MS), 10_000);
  const counts = [f.alerts(BLOCKED_ALERT)];
  for (let n = 0; n < 60; n += 1) counts.push(await look());
  expect(counts[0]).toBe(1);
  for (let from = 0; from + 30 < counts.length; from += 1) expect(counts[from + 30]! - counts[from]!, `${from * 2}분부터 한 시간`).toBeGreaterThanOrEqual(2);
  // 볼 때마다 내지는 않는다.
  expect(counts.at(-1)!).toBeLessThanOrEqual(10);
  expect(f.letters.map(({ jobId, text }) => ({ jobId, text }))).toEqual([{ jobId: first.jobId, text: FAILURE_NOTICES.error }]);

  // 벽시계가 뒤로 가도 한 시간 안에 다시 낸다.
  f.r.ahead.ms -= 24 * HOUR;
  const before = f.alerts(BLOCKED_ALERT);
  for (let n = 0; n < 30; n += 1) await look();
  expect(f.alerts(BLOCKED_ALERT)).toBeGreaterThan(before);

  // 막힘이 풀려 일하는 동안에는 내지 않는다.
  f.state("working");
  await look();
  const eased = f.alerts(BLOCKED_ALERT);
  for (let n = 0; n < 30; n += 1) await look();
  expect(f.alerts(BLOCKED_ALERT)).toBe(eased);
  expect(f.letters).toHaveLength(1);
  expect(f.sent()).toBe(1);
  expect(f.broken()).toEqual([]);
}, 60_000);

test("보고 없는 blocked(실제 본체 포트): 세션을 닫은 뒤와 정지한 뒤에는 경보 줄을 다시 내지 않는다", async () => {
  for (const end of ["닫음", "정지", "상태를 읽는 사이의 정지"] as const) {
    const f = await failing();
    await f.talk();
    f.state("blocked");
    await f.lapse((ms) => ms === TURN_CHECK_MS);
    await f.lapse((ms) => ms === REPORT_WAIT_MS);
    await until(() => f.alerts(BLOCKED_ALERT) === 1, 10_000);
    await until(() => f.r.timers.some((t) => !t.done && t.ms === TURN_CHECK_MS), 10_000);
    const check = f.r.timers.findLast((t) => !t.done && t.ms === TURN_CHECK_MS)!;
    f.r.ahead.ms += HOUR;
    f.r.mono.ms += HOUR;
    if (end === "상태를 읽는 사이의 정지") f.hc.holdGet();
    else if (end === "정지") await writeStop(f.r, f.runId);
    else await f.report("rate_limit");
    // 거둔 타이머가 늦게 불려도 같다.
    check.done = true;
    check.fire();
    if (end === "상태를 읽는 사이의 정지") {
      await until(f.hc.getHeld, 10_000);
      await writeStop(f.r, f.runId);
      f.hc.releaseGet();
    }
    await Bun.sleep(500);
    expect(f.alerts(BLOCKED_ALERT), end).toBe(1);
  }
}, 60_000);

test("보고 없는 blocked(실제 본체 포트): 벽시계가 한 시간씩 오가도 실제로 간격이 지나기 전에는 경보 줄을 다시 내지 않는다", async () => {
  const f = await failing();
  await f.talk();
  f.state("blocked");
  await f.lapse((ms) => ms === TURN_CHECK_MS);
  await f.lapse((ms) => ms === REPORT_WAIT_MS);
  const looked = () => until(() => f.r.timers.some((t) => !t.done && t.ms === TURN_CHECK_MS), 10_000);
  await looked();
  for (let n = 0; n < 6; n += 1) {
    f.r.ahead.ms = n % 2 === 0 ? HOUR : 0;
    await f.lapse((ms) => ms === TURN_CHECK_MS);
    await looked();
  }
  expect(f.alerts(BLOCKED_ALERT)).toBe(1);
  f.r.mono.ms += 30 * MINUTE;
  await f.lapse((ms) => ms === TURN_CHECK_MS);
  await looked();
  expect(f.alerts(BLOCKED_ALERT)).toBe(2);
}, 30_000);

// 넣은 말의 턴이 막혔는데 감독과 연결이 없어 그 말의 글을 싣지 못하고 있다. error가 있으면 막힘을 확인하기 전에 그 까닭으로 턴이 끝났다.
// retry는 ms가 흐른 뒤 글을 한 번 다시 내 보고, step은 그 뒤의 상태 읽기까지 기다린다.
async function unsentWhileBlocked(error: StopFailure | null = null) {
  const f = await failing();
  const first = await f.talk();
  await f.r.cut();
  if (error === null) {
    f.state("blocked");
    await f.lapse((ms) => ms === TURN_CHECK_MS);
    await f.lapse((ms) => ms === REPORT_WAIT_MS);
  } else {
    f.state("error", [{ state: "blocked" }]);
    await f.report(error);
  }
  const tried = () => f.r.logs.filter((line) => line.endsWith("답을 받지 못했다(supervisor_unavailable)")).length;
  await until(() => tried() === 1, 10_000);
  const retry = async (ms: number) => {
    const before = tried();
    f.r.mono.ms += ms;
    await f.lapse((wait) => wait === OWED_RETRY_MS);
    await until(() => tried() > before, 10_000);
  };
  const step = async (ms: number) => {
    await retry(ms);
    await looked(f);
  };
  await looked(f);
  return { ...f, first, tried, retry, step, reads: () => readsOf(f) };
}

type Failing = Awaited<ReturnType<typeof failing>>;
const readsOf = (f: Failing) => f.hc.calls().filter(([command]) => command === "get").length;
// 하던 상태 읽기가 끝날 때까지 기다린다: 읽기마다 상한 타이머를 걸고 끝나면 거둔다.
async function looked(f: Failing) {
  await Bun.sleep(5);
  await until(() => f.r.timers.every((t) => t.done || t.ms !== INSERT_READ_WAIT_MS), 10_000);
  await Bun.sleep(5);
}

test("보고 없는 blocked(실제 본체 포트): 막혔다는 글을 감독에 싣지 못하는 동안에도 같은 경보 줄을 어느 한 시간에도 두 번 넘게 다시 내고, 글은 다시 연결된 뒤 하나만 나간다", async () => {
  const f = await unsentWhileBlocked();
  const counts = [f.alerts(BLOCKED_ALERT)];
  const read = f.reads();
  for (let n = 0; n < 60; n += 1) {
    await f.retry(2 * MINUTE);
    counts.push(f.alerts(BLOCKED_ALERT));
  }
  expect(counts[0]).toBe(1);
  for (let from = 0; from + 30 < counts.length; from += 1) expect(counts[from + 30]! - counts[from]!, `${from * 2}분부터 한 시간`).toBeGreaterThanOrEqual(2);
  expect(counts.at(-1)!).toBeLessThanOrEqual(10);
  // 글을 다시 내 볼 때마다 상태를 읽지는 않는다.
  expect(f.reads() - read).toBeLessThanOrEqual(10);

  // 막힘이 풀렸으면 내지 않고, 다시 읽는 것도 평소의 간격이다.
  f.state("working");
  await f.retry(0);
  const [eased, last] = [f.alerts(BLOCKED_ALERT), f.reads()];
  await f.retry(HOUR);
  for (let n = 0; n < 5; n += 1) await f.retry(0);
  expect(f.alerts(BLOCKED_ALERT)).toBe(eased);
  expect(f.reads() - last).toBe(1);

  expect(f.letters).toEqual([]);
  expect(f.r.store().unacked().map((event) => event.action)).not.toContain("report_session_broken");
  await f.r.rejoin();
  await f.lapse((ms) => ms === OWED_RETRY_MS);
  await until(() => f.letters.length === 1, 10_000);
  await Bun.sleep(200);
  expect(f.letters.map(({ jobId, text }) => ({ jobId, text }))).toEqual([{ jobId: f.first.jobId, text: FAILURE_NOTICES.error }]);
  expect(f.sent()).toBe(1);
  expect(f.broken()).toEqual([]);
}, 60_000);

test("보고 없는 blocked(실제 본체 포트): 글을 싣지 못하는 동안 다시 낼 상태를 읽는 사이 정지나 턴의 끝이 오면 경보 줄을 내지 않는다", async () => {
  for (const end of ["정지", "턴의 끝"] as const) {
    const f = await unsentWhileBlocked();
    f.hc.holdGet();
    await f.retry(HOUR);
    await until(f.hc.getHeld, 10_000);
    if (end === "정지") await writeStop(f.r, f.runId);
    else await f.report("rate_limit");
    f.hc.releaseGet();
    await Bun.sleep(500);
    expect(f.alerts(BLOCKED_ALERT), end).toBe(1);
    expect(f.letters, end).toEqual([]);
  }
}, 60_000);

test("보고 없는 blocked(실제 본체 포트): 막힘을 확인하기 전이나 첫 경보 뒤에 일시 오류로 끝난 턴의 글을 싣지 못해도 경보 줄을 내고, 다시 연결되면 글 하나만 나가며 줄이 겹치지 않는다", async () => {
  for (const error of ["server_error", "overloaded"] as const) {
    for (const alerted of [false, true]) {
      const f = await unsentWhileBlocked(alerted ? null : error);
      if (alerted) {
        f.state("error", [{ state: "blocked" }]);
        await f.report(error);
        await until(() => f.tried() === 2, 10_000);
        await looked(f);
      }
      const base = alerted ? 1 : 0;
      const read = f.reads();
      // 10초가 지나기 전의 막힘 하나로는 내지 않는다.
      await f.step(5_000);
      expect(f.alerts(BLOCKED_ALERT)).toBe(base);
      await f.step(6_000);
      const counts = [f.alerts(BLOCKED_ALERT)];
      expect(counts[0]).toBe(base + 1);
      for (let n = 0; n < 60; n += 1) {
        await f.step(2 * MINUTE);
        counts.push(f.alerts(BLOCKED_ALERT));
      }
      for (let from = 0; from + 30 < counts.length; from += 1) expect(counts[from + 30]! - counts[from]!, `${from * 2}분부터 한 시간`).toBeGreaterThanOrEqual(2);
      expect(counts.at(-1)!).toBeLessThanOrEqual(10);
      expect(f.reads() - read).toBeLessThanOrEqual(10);
      expect(f.letters).toEqual([]);
      expect(f.r.store().unacked().map((event) => event.action)).not.toContain("report_session_broken");

      const told = f.alerts(BLOCKED_ALERT);
      await f.r.rejoin();
      if (alerted) await f.lapse((ms) => ms === OWED_RETRY_MS);
      // 줄만을 위한 확인은 온 말을 막힌 세션의 말로 다루게 하지 않는다. 다시 연결된 뒤의 첫 판단이 이 말이어도 같다.
      expect((await f.put()).receipt).toMatchObject(BUSY);
      await f.lapse((ms) => ms === REPORT_WAIT_MS);
      await looked(f);
      expect(f.alerts(BLOCKED_ALERT)).toBe(told);
      f.r.mono.ms += 20 * MINUTE;
      await f.lapse((ms) => ms === TURN_CHECK_MS);
      await looked(f);
      expect(f.alerts(BLOCKED_ALERT)).toBe(told + 1);
      expect(f.letters.map(({ jobId, text }) => ({ jobId, text }))).toEqual([{ jobId: f.first.jobId, text: FAILURE_NOTICES.error }]);
      expect(f.broken()).toEqual([]);

      f.state("done");
      expect((await f.put()).receipt).toMatchObject(INSERTED);
      expect(f.sent()).toBe(2);
    }
  }
}, 120_000);

test("보고 없는 blocked(실제 본체 포트): 글을 싣지 못하는 동안 막힘을 한 번만 본 채 다시 연결되면 줄과 글이 하나씩이고, 사이에 풀린 막힘은 이어진 것으로 세지 않는다", async () => {
  const f = await unsentWhileBlocked("server_error");
  await f.r.rejoin();
  await f.lapse((ms) => ms === OWED_RETRY_MS);
  await f.lapse((ms) => ms === REPORT_WAIT_MS);
  await until(() => f.alerts(BLOCKED_ALERT) === 1, 10_000);
  await looked(f);
  expect(f.alerts(BLOCKED_ALERT)).toBe(1);
  expect(f.textsTo(f.first)).toEqual([FAILURE_NOTICES.error]);

  const g = await unsentWhileBlocked("server_error");
  g.state("error", [{ state: "working" }]);
  await g.step(11_000);
  const read = g.reads();
  // 막힘이 아니면 글을 다시 내 볼 때마다 읽지 않는다.
  for (let n = 0; n < 3; n += 1) await g.step(3_000);
  expect(g.reads()).toBe(read);
  g.state("error", [{ state: "blocked" }]);
  await g.step(12_000);
  expect(g.reads()).toBe(read + 1);
  expect(g.alerts(BLOCKED_ALERT)).toBe(0);
  await g.step(11_000);
  expect(g.alerts(BLOCKED_ALERT)).toBe(1);
  // 막힘이 풀려도 감독과 끊긴 채면 줄이 늘지 않는다.
  g.state("error");
  for (let n = 0; n < 6; n += 1) await g.step(21 * MINUTE);
  expect(g.alerts(BLOCKED_ALERT)).toBe(1);
  expect(g.letters).toEqual([]);
}, 60_000);

test("보고 없는 blocked(실제 본체 포트): 글을 싣지 못하는 동안 막힘을 확인하는 둘째 읽기 사이에 정지나 턴의 끝이 오면 그 읽기로 경보 줄을 내지 않는다", async () => {
  for (const end of ["정지", "세션을 끝내는 끝"] as const) {
    const f = await unsentWhileBlocked("server_error");
    f.hc.holdGet();
    await f.retry(11_000);
    await until(f.hc.getHeld, 10_000);
    if (end === "정지") await writeStop(f.r, f.runId);
    else await f.report("rate_limit");
    f.hc.releaseGet();
    await looked(f);
    expect(f.alerts(BLOCKED_ALERT), end).toBe(0);
    if (end === "정지") continue;
    // 새로 열 세션의 상태는 더 보지 않는다.
    const read = f.reads();
    for (let n = 0; n < 3; n += 1) await f.step(21_000);
    expect(f.reads()).toBe(read);
    expect(f.alerts(BLOCKED_ALERT)).toBe(0);
  }

  // 이어 쓸 수 있는 끝이면 그 뒤의 두 읽기로 처음부터 다시 확인한다.
  const f = await unsentWhileBlocked();
  f.hc.holdGet();
  await f.retry(21 * MINUTE);
  await until(f.hc.getHeld, 10_000);
  await f.report("server_error");
  f.hc.releaseGet();
  await until(() => f.tried() === 3, 10_000);
  await looked(f);
  expect(f.alerts(BLOCKED_ALERT)).toBe(1);
  await f.step(11_000);
  expect(f.alerts(BLOCKED_ALERT)).toBe(2);
}, 60_000);

// 기대값의 근거: 막힘은 REPORT_WAIT_MS를 기다려 다시 본 뒤에만 확인한 것이고, 그 전에는 온 말을 거절해 감독이 다시 보내게 한다.
// 다음 말이 앞선 일 뒤에 줄을 서는 사이 다른 판단이 그 말 뒤에 줄을 선다. 그 판단은 말이 방금 세운 의심을 기다림 없이 확인하면 안 된다.
for (const behind of ["싣지 못한 글의 재시도", "20초마다 보는 확인", "일시 오류로 끝난 턴의 판단"] as const) {
  test(`보고 없는 blocked(실제 본체 포트): 다음 말이 막힘을 처음 본 바로 뒤에 앞선 판단(${behind})이 돌아도, 10초 안에 풀린 막힘이면 그 말을 본체에 넣고 경보와 거절 글을 내지 않는다`, async () => {
    const f = await failing();
    const first = await f.talk();
    const d = delivery(f.runId);
    // 값 틀까지 받아 줄에 섰다: 뒤따라 보낸 짝 없는 값 틀을 버린 줄이 보인다.
    const queued = async () => {
      send(f.r, d);
      f.r.peer.socket.write(valueFrame(randomUUID(), "짝 없는 값"));
      await until(() => f.r.logs.includes("기다리는 메타가 없는 값 틀을 버린다"), 10_000);
    };
    if (behind === "싣지 못한 글의 재시도") {
      await f.r.cut();
      f.state("error", [{ state: "blocked" }]);
      f.hc.holdGet();
      await f.report("server_error");
      await until(f.hc.getHeld, 10_000);
      await f.r.rejoin();
      await queued();
      await f.lapse((ms) => ms === OWED_RETRY_MS);
    } else {
      if (behind === "일시 오류로 끝난 턴의 판단") await f.reply(FAILURE_NOTICES.error);
      f.state("error", [{ state: "blocked" }]);
      f.hc.holdGet();
      await queued();
      await until(f.hc.getHeld, 10_000);
      if (behind === "20초마다 보는 확인") await f.lapse((ms) => ms === TURN_CHECK_MS);
      else await f.report("server_error");
    }
    f.hc.releaseGet();
    const verdict = ({ outcome, refusal }: Record<string, unknown>) => ({ outcome, refusal });
    const early = [await receiptFor(f.r, d.inputId, f.runId), (await f.again(d)).receipt].map(verdict);
    if (behind === "20초마다 보는 확인") await f.ended("server_error");
    f.state("done");
    const eased = verdict((await f.again(d)).receipt);
    await looked(f);
    const seen = { early, eased, sent: f.sent(), alerts: f.alerts(BLOCKED_ALERT), toFirst: f.textsTo(first), toNext: f.textsTo(d), broken: f.broken() };
    expect(seen).toEqual({ early: [BUSY, BUSY], eased: INSERTED, sent: 2, alerts: 0, toFirst: [FAILURE_NOTICES.error], toNext: [], broken: [] });
  }, 30_000);
}

test("막히지 않은 대화(실제 본체 포트): 다시 연결된 뒤 넣은 말 뒤에 남은 재시도는 상태를 더 읽지 않는다", async () => {
  const f = await failing();
  await f.talk();
  await f.r.cut();
  f.state("error");
  const from = readsOf(f);
  f.hc.holdGet();
  await f.report("server_error");
  await until(f.hc.getHeld, 10_000);
  await f.r.rejoin();
  const d = delivery(f.runId);
  send(f.r, d);
  f.r.peer.socket.write(valueFrame(randomUUID(), "짝 없는 값"));
  await until(() => f.r.logs.includes("기다리는 메타가 없는 값 틀을 버린다"), 10_000);
  await f.lapse((ms) => ms === OWED_RETRY_MS);
  f.hc.releaseGet();
  expect(await receiptFor(f.r, d.inputId, f.runId)).toMatchObject(INSERTED);
  await looked(f);
  // 경보를 위한 읽기와 넣기 전 읽기다.
  expect(readsOf(f) - from).toBe(2);
  expect(f.sent()).toBe(2);
}, 30_000);

test("막히지 않은 대화(실제 본체 포트): 상태는 말을 넣기 전, 넣고 20초마다, 오류로 끝난 뒤에만 한 번씩 읽고 막힘 경보 줄은 없다", async () => {
  const f = await failing();
  const steps: [string, number][] = [];
  let from = readsOf(f);
  const mark = async (what: string) => {
    await looked(f);
    f.r.mono.ms += HOUR;
    steps.push([what, readsOf(f) - from]);
    from = readsOf(f);
  };
  await f.talk();
  await mark("넣음");
  f.state("working");
  await f.lapse((ms) => ms === TURN_CHECK_MS);
  await mark("일하는 중 20초");
  await f.reply("답");
  await f.report(null);
  f.state("done");
  await mark("마침");
  expect((await f.put()).receipt).toMatchObject(INSERTED);
  await mark("다음 말");
  f.state("working");
  await f.r.cut();
  await mark("끊김");
  await f.lapse((ms) => ms === TURN_CHECK_MS);
  await mark("끊긴 채 일하는 중 20초");
  await f.r.rejoin();
  await mark("다시 연결");
  f.state("error");
  await f.ended("server_error");
  await mark("일시 오류로 끝남");
  expect((await f.put()).receipt).toMatchObject(INSERTED);
  await mark("오류 뒤의 말");
  await f.r.cut();
  f.state("done");
  await f.report(null);
  await mark("끊긴 채 마침");
  expect(steps).toEqual([
    ["넣음", 1],
    ["일하는 중 20초", 1],
    ["마침", 0],
    ["다음 말", 1],
    ["끊김", 0],
    ["끊긴 채 일하는 중 20초", 1],
    ["다시 연결", 0],
    ["일시 오류로 끝남", 1],
    ["오류 뒤의 말", 1],
    ["끊긴 채 마침", 0],
  ]);
  expect(f.alerts(BLOCKED_ALERT)).toBe(0);
  expect(f.broken()).toEqual([]);
}, 30_000);

test("보고를 잃은 error(실제 본체 포트): 기다린 뒤에도 그대로면 까닭 모름으로 끝난 턴으로 보고 경보 한 줄과 함께 새로 연다. 실패한 말에는 글이 하나다", async () => {
  // 연결기의 글만 닿고 보고를 잃었거나, 둘 다 잃었다.
  for (const noticed of [true, false]) {
    const f = await failing();
    const first = await f.talk();
    if (noticed) await f.reply(FAILURE_NOTICES.error);
    f.state("error");
    await f.lapse((ms) => ms === TURN_CHECK_MS);
    // 그 사이 온 말은 다시 보내게 하고, 아직 경보를 내지 않는다.
    const { d, receipt } = await f.put();
    expect(receipt).toMatchObject(BUSY);
    expect(f.alerts(ERROR_ALERT)).toBe(0);
    await f.lapse((ms) => ms === REPORT_WAIT_MS);
    await until(() => f.broken().length === 1, 10_000);
    expect(f.alerts(ERROR_ALERT)).toBe(1);
    expect(f.alerts(BLOCKED_ALERT)).toBe(0);
    if (!noticed) expect(await f.reply("뒤늦은 실패 글")).toEqual({ kind: "error", code: "stopping" });
    expect(f.letters.map(({ jobId, text }) => ({ jobId, text }))).toEqual([{ jobId: first.jobId, text: FAILURE_NOTICES.error }]);
    expect((await f.again(d)).receipt).toMatchObject(STOPPING);
    expect(f.sent()).toBe(1);
  }
}, 60_000);

test("보고를 잃은 error(실제 본체 포트): 그 말 없이 다음 말이 먼저 봐도 기다린 뒤 새로 열고, 보고가 제때 오면 그 까닭을 따른다", async () => {
  const f = await failing();
  await f.talk();
  f.state("error");
  expect((await f.put()).receipt).toMatchObject(BUSY);
  await f.ended("overloaded");
  const { d, receipt } = await f.put();
  expect(receipt).toMatchObject(INSERTED);
  expect(f.alerts(ERROR_ALERT)).toBe(0);
  const from = f.letters.length;
  expect((await f.put()).receipt).toMatchObject(BUSY);
  await f.lapse((ms) => ms === REPORT_WAIT_MS);
  await until(() => f.broken().length === 1, 10_000);
  expect(f.letters.slice(from).map((l) => l.jobId)).toEqual([d.jobId]);
}, 30_000);

test("턴 끝의 실패 글(실제 본체 포트): 연결기의 글이 감독의 답을 기다리는 동안에는 상태가 idle이어도 넣지 않고, 연결기가 내지 못한 글은 제어가 하나 낸다", async () => {
  const f = await failing();
  const first = await f.talk();
  f.supervisor.outcome = null;
  const ending = f.ended("rate_limit");
  await until(() => f.letters.length === 1, 10_000);
  const { d, receipt } = await f.put();
  expect(receipt).toMatchObject(BUSY);
  expect(f.r.store().input(d.jobId)).toBeUndefined();
  f.supervisor.outcome = "ok";
  f.letters[0]!.answer("ok");
  await ending;
  expect((await f.again(d)).receipt).toMatchObject(INSERTED);
  await until(() => f.letters.length === 2, 10_000);
  expect(f.sent()).toBe(1);
  expect(f.textsTo(first)).toEqual([FAILURE_NOTICES.limit]);
  expect(f.textsTo(d)).toEqual([WAITING_NOTICES.limit]);

  const g = await failing();
  const silent = await g.talk();
  await g.report("server_error");
  g.state("error");
  expect((await g.put()).receipt).toMatchObject(INSERTED);
  expect(g.letters.map(({ jobId, text }) => ({ jobId, text }))).toEqual([{ jobId: silent.jobId, text: FAILURE_NOTICES.error }]);
}, 60_000);

test("답할 수 없다는 글(실제 본체 포트): 감독이 받았다고 답한 때만 냈다고 적고, 거절·모름이면 그 이름을 적는다", async () => {
  const f = await failing();
  await f.talk();
  await f.spaced(1);
  await f.ended("authentication_failed");
  for (const outcome of ["ok", "refused", "unknown"]) {
    f.supervisor.outcome = outcome;
    const { d } = await f.put();
    const line = () => f.r.logs.find((l) => l.startsWith(`세션 입력 ${d.inputId}: 본체에 넣지 않고`));
    await until(() => line() !== undefined, 10_000);
    expect(line()!.endsWith("글을 냈다"), outcome).toBe(outcome === "ok");
    expect(line()!.includes(outcome), outcome).toBe(outcome !== "ok");
  }
}, 30_000);

test("답할 수 없다는 글(실제 본체 포트): 영수증을 적지 못하면 글을 내지 않고, 다시 온 전달은 글과 함께 받은 것으로 적는다", async () => {
  const f = await failing();
  await f.talk();
  await f.spaced(1);
  await f.ended("authentication_failed");
  const from = f.letters.length;
  // 영수증이 든 쓰기만 실패한다(저장소가 가득 참).
  const store = f.r.store();
  const commit = store.commit.bind(store);
  const full = new Error("ENOSPC");
  let failed = 0;
  store.commit = async (change) => {
    try {
      return await commit((doc) => {
        const next = change(doc);
        if (next !== "unchanged" && next.events?.some((event) => event.action === "receipt_input") === true) throw full;
        return next;
      });
    } catch (error) {
      if (error !== full) throw error;
      failed += 1;
      return false;
    }
  };
  const d = delivery(f.runId);
  send(f.r, d);
  await until(() => failed === 1, 10_000);
  store.commit = commit;
  expect((await f.again(d)).receipt).toMatchObject(INSERTED);
  await until(() => f.letters.length > from, 10_000);
  expect(f.textsTo(d)).toEqual([WAITING_NOTICES.login]);
  // 적지 못한 때 낸 글은 앞의 말에 묶인다.
  expect(f.letters).toHaveLength(from + 1);
  expect(receipts(f.r).filter((e) => (e.body as { input_id: string }).input_id === d.inputId)).toEqual([]);
}, 30_000);

test("턴 끝 보고(실제 본체 포트): 줄에 선 판단이 있으면 보고가 여럿 와도 판단을 더 쌓지 않는다", async () => {
  const f = await failing();
  await f.talk();
  await f.spaced(1);
  await f.reply("실패 글");
  f.hc.holdGet();
  const d = delivery(f.runId);
  send(f.r, d);
  await until(f.hc.getHeld, 10_000);
  const gets = () => f.hc.calls().filter((call) => call[0] === "get").length;
  const before = gets();
  for (let n = 0; n < 20; n += 1) await f.report("server_error");
  f.hc.releaseGet();
  expect(await receiptFor(f.r, d.inputId, f.runId)).toMatchObject(INSERTED);
  // 앞의 줄이 모두 끝난 뒤에 이 말의 영수증이 온다. 상태는 판단 하나와 이 말이 한 번씩 읽는다.
  await f.put();
  expect(gets() - before).toBe(2);
}, 30_000);

// 실제 MCP 연결기를 같은 도구 처리기에 잇고, Claude Code처럼 관리 훅으로 턴의 시작과 끝을 알린다. held가 풀릴 때까지 턴 끝의 보고는 제어에 닿지 않는다.
function hooked(f: Awaited<ReturnType<typeof failing>>, held: Promise<void> = Promise.resolve(), log: (line: string) => void = () => {}, starts = false) {
  const server = createMcpServer({
    ...(starts ? { starts } : {}),
    call: f.tool,
    report: async (report) => {
      if (report.event === "end") await held;
      return f.tool(TURN_REPORT, encodeTurnReport(report));
    },
    write: () => {},
    log,
  });
  let rpc = 0;
  const call = (name: string, args: object) => server.handle(JSON.stringify({ jsonrpc: "2.0", id: ++rpc, method: "tools/call", params: { name, arguments: args } }));
  return {
    start: (prompt_id?: string) => call(TURN_START, { prompt_id }),
    stop: (prompt_id: string, active = false) => call(TURN_END, { event: "Stop", prompt_id, stop_hook_active: String(active) }),
    fail: (prompt_id: string | undefined, error: StopFailure) => call(TURN_END, { event: "StopFailure", prompt_id, error }),
    reply: (text: string) => call("request_reply", { text }),
    call,
  };
}

test("한도로 끝난 턴 뒤(실제 연결기와 본체 포트): 앞 턴의 끝 훅이 다시 와도 그 뒤의 말은 그 세션의 모델에 닿지 않고, 말마다 까닭에 맞는 글이 하나다", async () => {
  const f = await failing();
  const hooks = hooked(f);
  await f.talk();
  await hooks.start("A");
  f.state("error");
  await hooks.fail("A", "server_error");
  const { d: b, receipt } = await f.put();
  expect(receipt).toMatchObject(INSERTED);
  await hooks.start("B");
  await hooks.fail("A", "server_error");
  // B의 턴은 끝났지만 그 보고는 아직 오지 않았다.
  const { d: c, receipt: early } = await f.put();
  await hooks.fail("B", "rate_limit");
  if (early.outcome === "refused") expect((await f.again(c)).receipt).toMatchObject(INSERTED);
  await until(() => f.textsTo(c).length > 0, 10_000);
  expect(f.sent()).toBe(2);
  expect(f.textsTo(b)).toEqual([FAILURE_NOTICES.limit]);
  expect(f.textsTo(c)).toEqual([WAITING_NOTICES.limit]);
}, 30_000);

for (const word of ["idle", "done"]) {
  test(`한도로 끝난 턴 뒤(실제 연결기와 본체 포트): 실패 글이 나가고 보고가 오기 전에 상태가 ${word}로 바뀌어도 다음 말은 그 세션의 모델에 닿지 않는다`, async () => {
    const f = await failing();
    const report = Promise.withResolvers<void>();
    const hooks = hooked(f, report.promise);
    const a = await f.talk();
    void hooks.start("A");
    const ending = hooks.fail("A", "rate_limit");
    await until(() => f.textsTo(a).length === 1, 10_000);
    f.state(word);
    const { d: b, receipt } = await f.put();
    report.resolve();
    await ending;
    if (receipt.outcome === "refused") expect((await f.again(b)).receipt).toMatchObject(INSERTED);
    await until(() => f.textsTo(b).length > 0, 10_000);
    expect(f.sent()).toBe(1);
    expect(f.textsTo(a)).toEqual([FAILURE_NOTICES.limit]);
    expect(f.textsTo(b)).toEqual([WAITING_NOTICES.limit]);
  }, 30_000);
}

test("턴 끝 보고(실제 본체 포트): 넣은 말마다 끝을 한 번만 받아, 이미 끝난 턴이나 다른 턴의 성공 보고가 다음 말을 넣게 하거나 실패 글을 막지 않는다", async () => {
  const f = await failing();
  await f.talk();
  await f.reply("답");
  await f.report(null, "A");
  const b = await f.talk();
  await f.tool(TURN_REPORT, encodeTurnReport({ event: "start", turn: "B" }));
  f.state("done");
  await f.report(null, "A");
  await f.report(null, "X");
  expect((await f.put()).receipt).toMatchObject(BUSY);
  await f.report("rate_limit", "B");
  await until(() => f.textsTo(b).length === 1, 10_000);
  expect(f.textsTo(b)).toEqual([FAILURE_NOTICES.limit]);
  expect(f.sent()).toBe(2);
}, 30_000);

// 관측 쪽이 이 글로 멈춤을 푼다.
const ACCEPTED = "정상으로 끝난 턴의 보고를 받아들였다";

test("턴 끝 보고(실제 본체 포트): 지금 말의 성공을 받아들인 때에만 정한 줄 하나를 남기고, 다른 턴의 성공과 오류로 끝난 턴에는 남기지 않는다", async () => {
  const f = await failing();
  await f.talk();
  await f.report(null, "A");
  expect(f.alerts(ACCEPTED)).toBe(1);
  // 이미 받은 끝이 다시 왔다.
  await f.report(null, "A");
  await f.talk();
  await f.tool(TURN_REPORT, encodeTurnReport({ event: "start", turn: "B" }));
  await f.report(null, "A");
  await f.report(null, "X");
  await f.report("server_error", "B");
  expect(f.alerts(ACCEPTED)).toBe(1);
  await f.talk();
  await f.report(null, "C");
  expect(f.alerts(ACCEPTED)).toBe(2);
}, 30_000);

test("턴 끝 보고(실제 연결기와 본체 포트): 보고를 잃은 턴으로 세션을 닫은 뒤 늦게 온 성공은 본체가 턴을 놓아주어도 받아들였다는 줄을 남기지 않는다", async () => {
  const f = await failing();
  const body: string[] = [];
  const hooks = hooked(f, undefined, (line) => body.push(line));
  await f.talk();
  await f.spaced(1);
  await hooks.start("A");
  await hooks.reply("답");
  f.state("done");
  await f.lapse((ms) => ms === TURN_CHECK_MS);
  await f.lapse((ms) => ms === REPORT_WAIT_MS);
  await until(() => f.alerts(SILENT_ALERT) === 1, 10_000);
  await hooks.stop("A");
  expect(body).toContain("턴을 놓아준다(답 호출 1번)");
  expect(f.alerts(ACCEPTED)).toBe(0);
  expect(f.broken()).toEqual([]);
}, 30_000);

test("턴 끝 보고(실제 본체 포트): 세션을 끝내기로 한 뒤의 성공 보고는 저장한 간격을 지우지 않는다", async () => {
  // 간격이 남아 기다리는 중이거나, 이미 깨짐을 적었다.
  for (const count of [2, 0]) {
    const f = await failing();
    await f.talk();
    await f.reply("답");
    await f.report(null, "A");
    await f.talk();
    await f.spaced(count, count === 0 ? 0 : Date.now());
    await f.ended("billing_error");
    if (count === 0) await until(() => f.broken().length === 1, 10_000);
    else await until(() => f.r.logs.some((line) => line.startsWith("실패한 턴 뒤 새 세션을 열기까지")), 10_000);
    const kept = f.r.store().reopens();
    expect(kept.count).toBe(count === 0 ? 1 : count);
    await f.report(null, "A");
    await f.report(null, "X");
    await Bun.sleep(100);
    expect((await SessionStore.open(f.r.dir)).reopens()).toEqual(kept);
  }
}, 60_000);

test("한도로 끝난 턴 뒤(실제 연결기와 본체 포트): 답 없는 턴을 되돌린 끝 훅이 한 번 더 와도 그 턴의 한도 실패를 버리지 않는다", async () => {
  const f = await failing();
  const hooks = hooked(f);
  const a = await f.talk();
  await hooks.start("A");
  await hooks.stop("A");
  await hooks.stop("A");
  await hooks.fail("A", "rate_limit");
  f.state("done");
  const { d: c } = await f.put();
  expect(f.sent()).toBe(1);
  await until(() => f.textsTo(c).length > 0, 10_000);
  expect(f.textsTo(a)).toEqual([FAILURE_NOTICES.limit]);
  expect(f.textsTo(c)).toEqual([WAITING_NOTICES.limit]);
}, 30_000);

test("한도로 끝난 턴 뒤(실제 연결기와 본체 포트): 식별자 없이 온 앞 턴의 끝은 다음 말을 넣게 하지 않고, 식별자 없이 온 한도 실패는 받는다", async () => {
  const f = await failing();
  const hooks = hooked(f);
  await f.talk();
  await hooks.start("A");
  f.state("error");
  await hooks.fail("A", "server_error");
  const { d: b, receipt } = await f.put();
  expect(receipt).toMatchObject(INSERTED);
  await hooks.start(undefined);
  await hooks.fail(undefined, "server_error");
  const { d: c, receipt: early } = await f.put();
  await hooks.fail(undefined, "rate_limit");
  if (early.outcome === "refused") await f.again(c);
  expect(f.sent()).toBe(2);
  await until(() => f.textsTo(c).length > 0, 10_000);
  expect(f.textsTo(b)).toEqual([FAILURE_NOTICES.limit]);
  expect(f.textsTo(c)).toEqual([WAITING_NOTICES.limit]);
}, 30_000);

test("한도로 끝난 턴 뒤(실제 연결기와 본체 포트): 턴을 아무리 많이 마친 뒤에도 옛 턴의 시작과 끝 훅이 그대로 다시 와서 다음 말을 넣게 하지 않는다", async () => {
  const f = await failing();
  const hooks = hooked(f);
  await f.talk();
  await hooks.start("A");
  f.state("error");
  await hooks.fail("A", "server_error");
  for (let n = 0; n < 300; n += 1) {
    await hooks.start(`m${n}`);
    await hooks.stop(`m${n}`, true);
  }
  f.state("done");
  const { d: b, receipt } = await f.put();
  expect(receipt).toMatchObject(INSERTED);
  f.state("error");
  await hooks.start("A");
  await hooks.fail("A", "server_error");
  // 연결기가 새로 떠서 거르지 못해도 같다.
  await f.report("server_error", "A");
  const { d: c, receipt: early } = await f.put();
  await hooks.fail("B", "rate_limit");
  if (early.outcome === "refused") await f.again(c);
  expect(f.sent()).toBe(2);
  await until(() => f.textsTo(c).length > 0, 10_000);
  expect(f.textsTo(b)).toEqual([FAILURE_NOTICES.limit]);
  expect(f.textsTo(c)).toEqual([WAITING_NOTICES.limit]);
}, 60_000);

test("턴 시작 보고(실제 연결기와 본체 포트): 식별자가 없는 시작은 일하는 세션을 끝내지 않고, 그 말의 답도 막지 않는다", async () => {
  const f = await failing();
  await f.talk();
  f.state("working");
  await hooked(f).start("");
  await f.tool(TURN_REPORT, new TextEncoder().encode(JSON.stringify({ event: "start", turn: "" })));
  expect((await f.put()).receipt).toMatchObject(BUSY);
  expect((await f.reply("답")).kind).toBe("result");
  expect(f.broken()).toEqual([]);
}, 30_000);

test("턴 식별자의 되풀이(실제 연결기와 본체 포트): 첫 답이 성공해도 새로 열기의 간격이 남아, 끝을 확인하지 못한 세션을 잇달아 새로 열지 않는다", async () => {
  const f = await failing();
  const hooks = hooked(f);
  await f.spaced(1);
  const say = async () => {
    await f.talk();
    await hooks.start("same");
    await hooks.reply("답");
    await hooks.stop("same");
    f.state("done");
  };
  await say();
  await say();
  expect((await f.put()).receipt).toMatchObject(BUSY);
  await f.lapse((ms) => ms === REPORT_WAIT_MS);
  await until(() => f.alerts(SILENT_ALERT) === 1, 10_000);
  const { d, receipt } = await f.put();
  expect(receipt).toMatchObject(INSERTED);
  await until(() => f.textsTo(d).length === 1, 10_000);
  expect(f.textsTo(d)).toEqual([WAITING_NOTICES.error]);
  expect(f.broken()).toEqual([]);
}, 30_000);

test("보고를 잃은 idle·done(실제 본체 포트): 기다린 뒤에도 그대로면 까닭 모름으로 끝난 턴으로 보고 경보 한 줄과 글 하나를 내며 새로 연다", async () => {
  for (const word of ["idle", "done"]) {
    const f = await failing();
    const first = await f.talk();
    f.state(word);
    const { d, receipt } = await f.put();
    expect(receipt).toMatchObject(BUSY);
    expect(f.broken()).toEqual([]);
    await f.lapse((ms) => ms === REPORT_WAIT_MS);
    await until(() => f.broken().length === 1, 10_000);
    expect(f.alerts(SILENT_ALERT)).toBe(1);
    expect(f.textsTo(first)).toEqual([FAILURE_NOTICES.error]);
    expect((await f.again(d)).receipt).toMatchObject(STOPPING);
    expect(f.sent()).toBe(1);
  }
}, 60_000);

test("보고 없이 일하는 본체(실제 본체 포트): 하위 기록이 error여도 오래 걸리는 턴을 끝내지 않고, 끝났다는 보고가 오면 다음 말을 넣는다", async () => {
  for (const records of [[], [{ state: "error" }]]) {
    const f = await failing();
    await f.talk();
    f.state("working", records);
    for (let n = 0; n < 3; n += 1) await f.lapse((ms) => ms === TURN_CHECK_MS);
    expect((await f.put()).receipt).toMatchObject(BUSY);
    expect(f.r.timers.filter((t) => !t.done && t.ms === REPORT_WAIT_MS)).toEqual([]);
    await f.reply("답");
    await f.report(null);
    f.state("done");
    expect((await f.put()).receipt).toMatchObject(INSERTED);
    for (const alert of [ERROR_ALERT, SILENT_ALERT, BLOCKED_ALERT]) expect(f.alerts(alert)).toBe(0);
    expect(f.broken()).toEqual([]);
  }
}, 60_000);

test("보고 없는 blocked(실제 본체 포트): 하위 기록이 error여도 확인창을 기다리는 세션으로 다루어 끝내지 않는다", async () => {
  const f = await failing();
  await f.talk();
  f.state("blocked", [{ state: "error" }]);
  await f.lapse((ms) => ms === TURN_CHECK_MS);
  await f.lapse((ms) => ms === REPORT_WAIT_MS);
  await until(() => f.alerts(BLOCKED_ALERT) === 1, 10_000);
  await f.lapse((ms) => ms === TURN_CHECK_MS);
  await f.put();
  expect(f.alerts(ERROR_ALERT)).toBe(0);
  expect(f.broken()).toEqual([]);
}, 30_000);

test("실패 글(실제 연결기와 본체 포트): 감독과 연결이 없어 싣지 못한 글은 다시 연결되면 그 말에 한 번 내고, 그 뒤에야 다음 말을 적거나 새로 연다", async () => {
  for (const next of ["말", "시간"]) {
    const f = await failing();
    const hooks = hooked(f);
    const a = await f.talk();
    await hooks.start("A");
    await f.r.cut();
    f.state("error");
    await hooks.fail("A", next === "말" ? "rate_limit" : "authentication_failed");
    await until(() => f.r.logs.some((line) => line.endsWith("답을 받지 못했다(supervisor_unavailable)")), 10_000);
    expect(f.letters).toEqual([]);
    expect(f.r.store().unacked().map((event) => event.action)).not.toContain("report_session_broken");
    await f.r.rejoin();
    const mine = () => f.letters.map(({ jobId, text }) => ({ jobId, text }));
    if (next === "말") {
      const { d: b, receipt } = await f.put();
      expect(receipt).toMatchObject(INSERTED);
      await until(() => f.textsTo(b).length === 1, 10_000);
      expect(mine()).toEqual([
        { jobId: a.jobId, text: FAILURE_NOTICES.limit },
        { jobId: b.jobId, text: WAITING_NOTICES.limit },
      ]);
    } else {
      await f.lapse((ms) => ms === OWED_RETRY_MS);
      await until(() => f.broken().length === 1, 10_000);
      expect(mine()).toEqual([{ jobId: a.jobId, text: FAILURE_NOTICES.login }]);
    }
    expect(f.sent()).toBe(1);
  }
}, 60_000);

test("실패 글(실제 연결기와 본체 포트): 실은 뒤 연결이 끊긴 글은 다시 연결돼도 다시 내지 않는다", async () => {
  const f = await failing();
  const hooks = hooked(f);
  const a = await f.talk();
  await hooks.start("A");
  f.supervisor.outcome = null;
  const ending = hooks.fail("A", "rate_limit");
  await until(() => f.letters.length === 1, 10_000);
  await f.r.cut();
  await ending;
  f.supervisor.outcome = "ok";
  await f.r.rejoin();
  const { d: b } = await f.put();
  await until(() => f.textsTo(b).length === 1, 10_000);
  expect(f.textsTo(a)).toEqual([FAILURE_NOTICES.limit]);
}, 30_000);

test("실패 글(실제 본체 포트): 게시 전에 거절된 답 호출만 있었던 말에는 글을 내고, 게시됐을 수 있는 거절이 있었으면 내지 않는다", async () => {
  for (const [reason, expected] of [["malformed_argument", [FAILURE_NOTICES.limit]], ["front_door_refused", []]] as const) {
    const f = await failing();
    const a = await f.talk();
    f.supervisor.outcome = null;
    const call = f.reply("답");
    await until(() => f.letters.length === 1, 10_000);
    f.letters[0]!.answer("refused", reason);
    await call;
    f.supervisor.outcome = "ok";
    await f.report("rate_limit");
    const { d: b } = await f.put();
    await until(() => f.textsTo(b).length === 1, 10_000);
    expect(f.textsTo(a).slice(1), reason).toEqual([...expected]);
  }
}, 60_000);

// ---- 답을 낸 뒤 실패한 턴 ----

// 관리자와 정한 글이다. 앞부분은 답 없이 끝난 턴의 글과 같다.
const ASK_AGAIN = "맡긴 일의 결과는 전해 드리지 못하니, 필요하면 다시 부탁해 주세요.";
const CHECK_GITHUB = "부탁한 PR이나 리뷰는 올라갔을 수 있으니, 다시 부탁하기 전에 GitHub에서 확인해 주세요.";
const LIMIT = "지금은 답하지 못했어요. 모델 사용이 제한돼 있어요.";
const ERROR = "지금은 답하지 못했어요. 모델을 쓰는 중에 오류가 났어요.";
const NOTE = "조사를 시작했어요. 길면 7분쯤 걸려요.";

type Asked = { readonly answer: ToolAnswer | PublicationAnswer; readonly args?: object };
const OTHER = randomUUID();
const started = (ref = REF): Asked => ({ answer: { outcome: "ok", tool: "start_worker", ref, phase: "queued" }, args: { role: "diagnosis", task: { purpose: "diagnose", brief: "질문" } } });
const finished = (ref = REF): Asked => ({ answer: { outcome: "ok", tool: "worker_result", ref, result: { outcome: "completed", summary: "요약", items: [], refs: [] } }, args: { ref } });
const refusedWith = (tool: string, reason: Extract<ToolAnswer, { outcome: "refused" }>["reason"], ref?: string): Asked => ({ answer: { outcome: "refused", tool, reason, field: null, ...(ref === undefined ? {} : { ref }) } });
const unknownTo = (tool: string): Asked => ({ answer: { outcome: "unknown", tool } });
// 결과의 보고보다 끝났다는 확인이 먼저 온 작업은 거둘 것이 없고 결과는 아직이다. 본체의 지시는 그때 한 번 더 묻고 답하라고 한다.
const alreadyEnded = (ref = REF): Asked => ({ ...refusedWith("cancel_worker", "already_ended"), args: { ref } });
const notReady = (ref = REF): Asked => ({ ...refusedWith("worker_result", "result_not_ready"), args: { ref } });
const cancelled: Asked = { answer: { outcome: "ok", tool: "cancel_worker", ref: REF, cancel: "accepted", phase: "running" } };
const published: Asked = { answer: { outcome: "ok", tool: "request_publication", job_id: randomUUID(), delivery: "pending" } };
const publicationUnknown: Asked = { answer: { outcome: "unknown", tool: "request_publication" } };
// 게시되기 전에 거절된 답 글이다.
const REJECTED = Symbol("거절된 답");

// 글(string)은 게시된 답이다. notice가 null이면 그 말에 글이 더 나가지 않는다.
for (const [name, steps, notice] of [
  ["맡기고 시작을 알린 뒤", [started(), NOTE], ASK_AGAIN],
  ["이미 맡긴 작업이 있다는 거절을 받고 시작을 알린 뒤", [refusedWith("start_worker", "retry_conflict", REF), NOTE], ASK_AGAIN],
  ["아직이라는 답과 모름만 받은 뒤", [started(), NOTE, refusedWith("worker_result", "result_not_ready"), refusedWith("worker_result", "result_cleanup_pending"), unknownTo("worker_result")], ASK_AGAIN],
  ["아직이라는 답을 받고 글을 하나 더 낸 뒤", [started(), NOTE, refusedWith("worker_result", "result_not_ready"), "조금 더 걸려요."], ASK_AGAIN],
  ["결과를 받고 답하기 전", [started(), NOTE, finished()], ASK_AGAIN],
  ["실패한 결과를 받고 답하기 전", [started(), NOTE, refusedWith("worker_result", "result_check_failed")], ASK_AGAIN],
  ["기한이 지난 결과라는 답을 받고 답하기 전", [started(), NOTE, refusedWith("worker_result", "result_expired"), REJECTED], ASK_AGAIN],
  ["기한이 지난 결과라는 답까지 전한 뒤", [started(), NOTE, refusedWith("worker_result", "result_expired"), "답"], null],
  ["결과의 답이 게시 전에 거절된 뒤", [started(), NOTE, finished(), REJECTED], ASK_AGAIN],
  ["답한 뒤 새로 맡기고", [started(), NOTE, finished(), "답", started(OTHER)], ASK_AGAIN],
  ["둘을 맡기고 하나만 답한 뒤", [started(), started(OTHER), NOTE, finished(), "답"], ASK_AGAIN],
  ["거둔 일을 알리기 전", [started(), NOTE, cancelled], ASK_AGAIN],
  ["거둘 것이 없다는 거절 뒤 다시 묻지 않고 글을 낸 뒤", [started(), NOTE, notReady(), alreadyEnded(), "조금 더 걸려요."], ASK_AGAIN],
  ["거둘 것이 없다는 거절 뒤 다시 물어 모름을 받고 글을 낸 뒤", [started(), NOTE, alreadyEnded(), unknownTo("worker_result"), "조금 더 걸려요."], ASK_AGAIN],
  ["거둘 것이 없다는 거절 뒤 다시 물어도 아직이고 답하기 전", [started(), NOTE, alreadyEnded(), notReady()], ASK_AGAIN],
  ["맡기지 않은 작업에 거둘 것이 없다는 거절을 받고 글을 낸 뒤", [started(), NOTE, alreadyEnded(OTHER), notReady(OTHER), notReady(), "조금 더 걸려요."], ASK_AGAIN],
  ["게시를 부탁한 뒤", [started(), NOTE, finished(), published], CHECK_GITHUB],
  ["게시를 부탁하고 모름을 받은 뒤", [started(), NOTE, finished(), publicationUnknown], CHECK_GITHUB],
  ["게시까지 답한 뒤 새로 맡기고", [started(), NOTE, finished(), published, "답", started(OTHER)], CHECK_GITHUB],

  ["결과까지 답한 뒤", [started(), NOTE, finished(), "답"], null],
  ["실패한 결과까지 답한 뒤", [started(), NOTE, refusedWith("worker_result", "result_check_failed"), "답"], null],
  ["답한 결과를 다시 물은 뒤", [started(), NOTE, finished(), "답", finished()], null],
  ["거둔 일까지 알린 뒤", [started(), NOTE, cancelled, "결과를 받지 못했어요."], null],
  ["거둘 것이 없다는 거절 뒤 다시 물어도 아직이라고 답한 뒤", [started(), NOTE, notReady(), alreadyEnded(), notReady(), "끝내 결과를 받지 못했어요."], null],
  ["게시까지 답한 뒤", [started(), NOTE, finished(), published, "답"], null],
  ["맡기기 전에 시작 글만 낸 뒤", [NOTE], null],
  ["맡기지 못했다고 답한 뒤", [refusedWith("start_worker", "account_not_allowed"), unknownTo("start_worker"), "맡기지 못했어요."], null],
  ["답한 뒤 다른 도구를 부르고", ["답", { answer: { outcome: "ok", tool: "worker_status", ref: REF, phase: "running" } }, refusedWith("cancel_worker", "already_ended")], null],
] as const satisfies readonly (readonly [string, readonly (string | typeof REJECTED | Asked)[], string | null])[]) {
  test(`답을 낸 뒤 실패한 턴(실제 본체 포트): ${name} 실패하면 ${notice === null ? "글을 더 내지 않는다" : "남은 일을 알리는 글이 하나 나간다"}`, async () => {
    const f = await failing();
    const first = await f.talk();
    for (const step of steps) {
      if (typeof step === "string") await f.reply(step);
      else if (step === REJECTED) {
        f.supervisor.outcome = null;
        const at = f.letters.length;
        const call = f.reply("거절될 답");
        await until(() => f.letters.length > at, 10_000);
        f.letters[at]!.answer("refused", "malformed_argument");
        await call;
        f.supervisor.outcome = "ok";
      } else expect((await f.ask(step.answer, "args" in step ? step.args : undefined)).kind).toBe("result");
    }
    const before = f.textsTo(first).length;
    // 같은 끝이 두 번 와도 글은 하나다.
    await f.report("rate_limit");
    await f.report("rate_limit");
    // 다음 말의 글은 앞 말에 더 나갈 글보다 뒤에 나간다.
    const { d: next } = await f.put();
    await until(() => f.textsTo(next).length === 1, 10_000);
    expect(f.textsTo(first).slice(before)).toEqual(notice === null ? [] : [`${LIMIT} ${notice}`]);
    expect(f.textsTo(next)).toEqual([WAITING_NOTICES.limit]);
    expect(f.sent()).toBe(1);
  }, 30_000);
}

test("답을 낸 뒤 실패한 턴(실제 연결기와 본체 포트): 맡긴 뒤 답 없이 실패하면 연결기의 글 하나만 나가고, 그 글이 게시 전에 거절됐으면 제어가 하나 낸다", async () => {
  for (const rejected of [false, true]) {
    const f = await failing();
    const hooks = hooked(f);
    const a = await f.talk();
    await hooks.start("A");
    f.supervisor.next = started().answer;
    await hooks.call("start_worker", started().args!);
    if (rejected) f.supervisor.outcome = null;
    const ending = hooks.fail("A", "rate_limit");
    await until(() => f.letters.length >= 1, 10_000);
    if (rejected) f.letters[0]!.answer("refused", "malformed_argument");
    f.supervisor.outcome = "ok";
    await ending;
    const { d: b } = await f.put();
    await until(() => f.textsTo(b).length === 1, 10_000);
    expect(f.textsTo(a)).toEqual(rejected ? [LIMIT, LIMIT] : [LIMIT]);
  }
}, 60_000);

for (const [name, steps, nudged, notice] of [
  ["결과를 받기 전에", [], false, ASK_AGAIN],
  ["되돌려져 결과를 받은 뒤", [finished()], true, ASK_AGAIN],
  ["되돌려져 게시를 부탁한 뒤", [finished(), published], true, CHECK_GITHUB],
] as const satisfies readonly (readonly [string, readonly Asked[], boolean, string])[]) {
  test(`시작 알림만 보낸 턴(실제 연결기와 본체 포트): ${name} 실패하면 남은 일을 알리는 제어의 글 하나만 나간다`, async () => {
    const f = await failing();
    const hooks = hooked(f, undefined, undefined, true);
    const a = await f.talk();
    await hooks.start("A");
    f.supervisor.next = started().answer;
    await hooks.call("start_worker", started().args!);
    await hooks.call("request_reply", { text: NOTE, purpose: "start" });
    if (nudged) await hooks.stop("A");
    for (const step of steps) expect((await f.ask(step.answer, "args" in step ? step.args : undefined)).kind).toBe("result");
    await hooks.fail("A", "rate_limit");
    const { d: b } = await f.put();
    await until(() => f.textsTo(b).length === 1, 10_000);
    expect(f.textsTo(a)).toEqual([NOTE, `${LIMIT} ${notice}`]);
  }, 30_000);
}

test("답을 낸 뒤 실패한 턴(실제 본체 포트): 싣지 못한 답은 답한 것이 아니고, 싣지 못한 글은 다시 연결된 뒤 그 말에 한 번만 나가며 다음 말에는 붙지 않는다", async () => {
  const f = await failing();
  const a = await f.talk();
  await f.ask(started().answer);
  await f.reply(NOTE);
  await f.ask(finished().answer);
  await f.r.cut();
  expect(await f.reply("닿지 않는 답")).toEqual({ kind: "error", code: "supervisor_unavailable" });
  f.state("error");
  await f.report("server_error");
  await until(() => f.r.logs.some((line) => line.endsWith("답을 받지 못했다(supervisor_unavailable)")), 10_000);
  await f.r.rejoin();
  const { d: b, receipt } = await f.put();
  expect(receipt).toMatchObject(INSERTED);
  await f.reply("답");
  await f.report("rate_limit");
  const { d: c } = await f.put();
  await until(() => f.textsTo(c).length === 1, 10_000);
  expect(f.letters.map(({ jobId, text }) => ({ jobId, text }))).toEqual([
    { jobId: a.jobId, text: NOTE },
    { jobId: a.jobId, text: `${ERROR} ${ASK_AGAIN}` },
    { jobId: b.jobId, text: "답" },
    { jobId: c.jobId, text: WAITING_NOTICES.limit },
  ]);
}, 30_000);

test("답을 낸 뒤 실패한 턴(실제 본체 포트): 연결이 없어 싣지 못한 게시 부탁은 부탁한 것이 아니다", async () => {
  const f = await failing();
  const a = await f.talk();
  await f.ask(started().answer);
  await f.reply(NOTE);
  await f.ask(finished().answer);
  await f.r.cut();
  expect(await f.ask(published.answer)).toEqual({ kind: "error", code: "supervisor_unavailable" });
  await f.r.rejoin();
  await f.report("rate_limit");
  await until(() => f.textsTo(a).length === 2, 10_000);
  expect(f.textsTo(a)).toEqual([NOTE, `${LIMIT} ${ASK_AGAIN}`]);
}, 30_000);

for (const word of ["idle", "error", "blocked"]) {
  test(`답을 낸 뒤 멈춘 턴(실제 본체 포트): 끝의 보고 없이 ${word}로 멈춘 말에는 남은 일이 있어도 글을 더 내지 않는다`, async () => {
    const f = await failing();
    const a = await f.talk();
    await f.ask(started().answer);
    await f.reply(NOTE);
    await f.ask(finished().answer);
    f.state(word);
    await f.lapse((ms) => ms === TURN_CHECK_MS);
    await f.lapse((ms) => ms === REPORT_WAIT_MS);
    if (word === "blocked") {
      await until(() => f.alerts(BLOCKED_ALERT) === 1, 10_000);
      const { d } = await f.put();
      await until(() => f.textsTo(d).length === 1, 10_000);
      expect(f.textsTo(d)).toEqual([BLOCKED_NOTICE]);
    } else await until(() => f.broken().length === 1, 10_000);
    expect(f.textsTo(a)).toEqual([NOTE]);
  }, 30_000);
}

test("답을 낸 뒤 실패한 턴(실제 본체 포트): 막힌 동안 연결이 끊긴 채 그 턴이 실패로 끝나면 다시 연결된 뒤 그 까닭과 남은 일을 알린다", async () => {
  const f = await failing();
  const a = await f.talk();
  await f.ask(started().answer);
  await f.reply(NOTE);
  await f.r.cut();
  f.state("blocked");
  await f.lapse((ms) => ms === TURN_CHECK_MS);
  await f.lapse((ms) => ms === REPORT_WAIT_MS);
  await until(() => f.alerts(BLOCKED_ALERT) === 1, 10_000);
  await f.report("rate_limit");
  await until(() => f.r.logs.some((line) => line.endsWith("답을 받지 못했다(supervisor_unavailable)")), 10_000);
  await f.r.rejoin();
  const { d } = await f.put();
  await until(() => f.textsTo(d).length === 1, 10_000);
  expect(f.textsTo(a)).toEqual([NOTE, `${LIMIT} ${ASK_AGAIN}`]);
}, 30_000);

// 실패를 본 때와 글을 싣는 때 사이. 상태 읽기가 넣기 줄을 쥔 동안에도 본체의 호출은 감독에 닿고, 세션을 닫는 보고는 다른 턴의 것도 받는다.
for (const [name, before, between, notice] of [
  ["게시를 부탁하면 GitHub부터 확인하라고 한다", [started(), NOTE, finished()], [published], CHECK_GITHUB],
  ["결과를 받기만 하면 남은 일을 알린다", [started(), NOTE], [finished()], ASK_AGAIN],
  ["일을 거두기만 하면 남은 일을 알린다", [started(), NOTE], [cancelled], ASK_AGAIN],
  ["결과를 답하면 더 내지 않는다", [started(), NOTE, finished()], ["답"], null],
  ["게시를 부탁하고 답하면 더 내지 않는다", [started(), NOTE, finished()], [published, "답"], null],
] as const satisfies readonly (readonly [string, readonly (string | Asked)[], readonly (string | Asked)[], string | null])[]) {
  test(`답을 낸 뒤 실패한 턴(실제 본체 포트): 실패를 본 뒤 글을 싣기 전에 ${name}`, async () => {
    const f = await failing();
    const a = await f.talk();
    const run = async (steps: readonly (string | Asked)[]) => {
      for (const step of steps) expect((await (typeof step === "string" ? f.reply(step) : f.ask(step.answer, step.args))).kind).toBe("result");
    };
    await run(before);
    f.hc.holdGet();
    await f.lapse((ms) => ms === TURN_CHECK_MS);
    await until(f.hc.getHeld, 10_000);
    await f.report("rate_limit");
    await run(between);
    const told = f.textsTo(a).length;
    f.hc.releaseGet();
    const { d } = await f.put();
    await until(() => f.textsTo(d).length === 1, 10_000);
    expect(f.textsTo(a).slice(told)).toEqual(notice === null ? [] : [`${LIMIT} ${notice}`]);
  }, 30_000);
}

// 말 하나가 도구를 부른 뒤 막힌 것을 확인했다. cut이면 그 전에 감독과 끊긴다.
async function blockedAfter(steps: readonly (string | Asked)[], cut: boolean) {
  const f = await failing();
  const a = await f.talk();
  for (const step of steps) await (typeof step === "string" ? f.reply(step) : f.ask(step.answer, step.args));
  if (cut) await f.r.cut();
  f.state("blocked");
  await f.lapse((ms) => ms === TURN_CHECK_MS);
  await f.lapse((ms) => ms === REPORT_WAIT_MS);
  await until(() => f.alerts(BLOCKED_ALERT) === 1, 10_000);
  await looked(f);
  return { ...f, a };
}

test("답을 낸 뒤 실패한 턴(실제 본체 포트): 막힘이 풀려 턴이 정상으로 끝나면 답을 낸 말에는 글이 없고 다음 말을 넣으며, 답이 한 번도 없던 말의 글은 나간다", async () => {
  for (const [steps, texts] of [
    [[started(), NOTE], [NOTE]],
    [[started()], [ERROR]],
  ] as const) {
    const f = await blockedAfter(steps, true);
    f.state("idle");
    await f.report(null);
    expect(f.alerts(TURN_ACCEPTED)).toBe(1);
    await f.r.rejoin();
    expect((await f.put()).receipt).toMatchObject(INSERTED);
    expect(f.textsTo(f.a)).toEqual([...texts]);
    expect(f.sent()).toBe(2);
  }
}, 60_000);

test("답을 낸 뒤 막힌 턴(실제 본체 포트): 막힘이 풀려 결과를 받은 뒤 상태를 다시 보아도 글을 내지 않고, 본체의 결과 답이 나간다", async () => {
  for (const cut of [true, false]) {
    const f = await blockedAfter([started(), NOTE], cut);
    f.state("working");
    if (cut) await f.r.rejoin();
    expect((await f.ask(finished().answer)).kind).toBe("result");
    await f.lapse((ms) => ms === OWED_RETRY_MS || ms === TURN_CHECK_MS);
    await looked(f);
    expect((await f.reply("답")).kind).toBe("result");
    f.state("idle");
    await f.report(null);
    expect((await f.put()).receipt).toMatchObject(INSERTED);
    expect(f.textsTo(f.a)).toEqual([NOTE, "답"]);
  }
}, 60_000);

// 시작을 본 말이 도는 동안 앞선 다른 턴의 늦은 실패 보고가 왔다. 새 세션을 여는 간격이 남아 그 말의 턴은 이어진다.
const WAITS = "실패한 턴 뒤 새 세션을 열기까지";

test("다른 턴의 늦은 실패(실제 연결기와 본체 포트): 첫 답이 감독의 답을 기다릴 때 왔고 그 답이 게시 전에 거절되면 고친 답이 나간다", async () => {
  const f = await failing();
  const a = await f.talk();
  await hooked(f).start("A");
  f.hc.holdGet();
  await f.lapse((ms) => ms === TURN_CHECK_MS);
  await until(f.hc.getHeld, 10_000);
  f.supervisor.outcome = null;
  const first = f.reply("");
  await until(() => f.letters.length === 1, 10_000);
  await f.report("rate_limit", "X");
  f.letters[0]!.answer("refused", "malformed_argument");
  await first;
  f.supervisor.outcome = "ok";
  f.hc.releaseGet();
  await until(() => f.r.logs.some((line) => line.startsWith(WAITS)), 10_000);
  expect((await f.reply("고친 답")).kind).toBe("result");
  const { d: b } = await f.put();
  await until(() => f.textsTo(b).length === 1, 10_000);
  expect(f.textsTo(a)).toEqual(["", "고친 답"]);
  expect(f.textsTo(b)).toEqual([WAITING_NOTICES.limit]);
}, 30_000);

test("다른 턴의 늦은 실패(실제 연결기와 본체 포트): 답을 낸 말은 결과 답을 낼 수 있고, 답하지 못한 채 다음 말이 와도 글을 더 내지 않는다. 식별자 없는 실패도 같다", async () => {
  for (const [other, answers] of [["X", true], ["X", false], [undefined, false]] as const) {
    const f = await failing();
    const hooks = hooked(f);
    const a = await f.talk();
    await hooks.start("A");
    await f.ask(started().answer);
    await f.reply(NOTE);
    await hooks.fail(other, "rate_limit");
    await until(() => f.r.logs.some((line) => line.startsWith(WAITS)), 10_000);
    expect((await f.ask(finished().answer)).kind).toBe("result");
    if (answers) expect((await f.reply("답")).kind).toBe("result");
    const { d: b } = await f.put();
    await until(() => f.textsTo(b).length === 1, 10_000);
    expect(f.textsTo(a)).toEqual(answers ? [NOTE, "답"] : [NOTE]);
    expect(f.textsTo(b)).toEqual([WAITING_NOTICES.limit]);
  }
}, 60_000);

test("다른 턴의 늦은 실패(실제 연결기와 본체 포트): 아직 답이 없던 말이 글을 싣기 전에 시작을 알리면 그 글을 내지 않고, 결과 답이 나간다", async () => {
  const f = await failing();
  const a = await f.talk();
  await hooked(f).start("A");
  await f.ask(started().answer);
  f.hc.holdGet();
  await f.lapse((ms) => ms === TURN_CHECK_MS);
  await until(f.hc.getHeld, 10_000);
  await f.report("rate_limit", "X");
  await f.reply(NOTE);
  f.hc.releaseGet();
  await until(() => f.r.logs.some((line) => line.startsWith(WAITS)), 10_000);
  expect((await f.ask(finished().answer)).kind).toBe("result");
  expect((await f.reply("답")).kind).toBe("result");
  expect(f.textsTo(a)).toEqual([NOTE, "답"]);
}, 30_000);

// 새로 열기의 간격을 적는 저장을 잡아 둔다. 그동안 세션은 살아 있고 본체의 호출은 감독에 닿는다.
function heldReopen(f: Failing) {
  const store = f.r.store();
  const save = store.saveReopens.bind(store);
  const gate = Promise.withResolvers<void>();
  const held = { saving: false, release: () => gate.resolve() };
  store.saveReopens = async (reopens) => {
    held.saving = true;
    await gate.promise;
    return save(reopens);
  };
  return held;
}
// 새로 열 때까지의 간격. 이름 있는 다른 타이머의 시간과 겹치지 않아야 그 타이머를 가려 울릴 수 있다.
const REOPENS_IN = 4_500;
async function reopensAt(f: Failing, due: number) {
  await Bun.sleep(Math.max(0, due - Date.now()) + 50);
  await f.lapse((ms) => ms <= REOPENS_IN && ms > OWED_RETRY_MS);
}

test("다른 턴의 늦은 실패(실제 연결기와 본체 포트): 첫 답이 게시 전에 거절된 채 새로 열 때가 와도 글을 내지 않고, 간격을 적는 동안 고친 답이 나간다", async () => {
  const f = await failing();
  const a = await f.talk();
  await hooked(f).start("A");
  const due = Date.now() + REOPENS_IN;
  await f.spaced(1, due - 10 * MINUTE);
  const held = heldReopen(f);
  f.supervisor.outcome = null;
  const first = f.reply("");
  await until(() => f.letters.length === 1, 10_000);
  await f.report("authentication_failed", "X");
  await until(() => f.r.logs.some((line) => line.startsWith(WAITS)), 10_000);
  f.letters[0]!.answer("refused", "malformed_argument");
  await first;
  f.supervisor.outcome = "ok";
  await reopensAt(f, due);
  await until(() => held.saving || f.letters.length > 1, 10_000);
  expect((await f.reply("고친 답")).kind).toBe("result");
  held.release();
  await until(() => f.broken().length === 1, 10_000);
  expect(f.textsTo(a)).toEqual(["", "고친 답"]);
}, 30_000);

test("다른 턴의 늦은 실패(실제 연결기와 본체 포트): 답을 낸 말에 일이 남은 채 새로 열 때가 와도 글을 내지 않고, 간격을 적는 동안 결과 답이 나간다", async () => {
  const f = await failing();
  const a = await f.talk();
  await hooked(f).start("A");
  await f.reply("앞의 결과");
  const due = Date.now() + REOPENS_IN;
  await f.spaced(1, due - 10 * MINUTE);
  const held = heldReopen(f);
  await f.report("authentication_failed", "X");
  await until(() => f.r.logs.some((line) => line.startsWith(WAITS)), 10_000);
  await f.ask(started().answer);
  await f.reply(NOTE);
  await f.ask(finished().answer);
  await reopensAt(f, due);
  await until(() => held.saving || f.letters.length > 2, 10_000);
  expect((await f.reply("답")).kind).toBe("result");
  held.release();
  await until(() => f.broken().length === 1, 10_000);
  expect(f.textsTo(a)).toEqual(["앞의 결과", NOTE, "답"]);
}, 30_000);

test("답을 낸 뒤 끝의 보고 없이 멈춘 턴(실제 본체 포트): 간격이 남은 동안 온 다음 말은 앞 말의 글을 기다리지 않고 받은 것으로 적히며, 새 세션으로 넘어가지 않는다", async () => {
  const f = await failing();
  const a = await f.talk();
  await f.ask(started().answer);
  await f.reply(NOTE);
  const due = Date.now() + REOPENS_IN;
  await f.spaced(1, due - 10 * MINUTE);
  await f.lapse((ms) => ms === TURN_CHECK_MS);
  await f.lapse((ms) => ms === REPORT_WAIT_MS);
  await until(() => f.r.logs.some((line) => line.startsWith(WAITS)), 10_000);
  // 감독은 글의 답을 간격이 끝난 뒤에 준다.
  f.supervisor.outcome = null;
  const b = delivery(f.runId);
  send(f.r, b);
  await until(() => f.letters.length === 2, 10_000);
  await Bun.sleep(Math.max(0, due - Date.now()) + 50);
  f.letters[1]!.answer("ok");
  f.supervisor.outcome = "ok";
  expect(await receiptFor(f.r, b.inputId, f.runId)).toMatchObject(INSERTED);
  await until(() => f.textsTo(b).length === 1, 10_000);
  expect(f.textsTo(a)).toEqual([NOTE]);
  expect(f.textsTo(b)).toEqual([WAITING_NOTICES.error]);
}, 30_000);

test("답을 낸 뒤 실패한 턴: 거둘 것이 없다는 거절을 듣기 전에 물은 결과가 아직이라고 와도 그 일은 남아 있다", () => {
  const bytes = (value: object) => new TextEncoder().encode(JSON.stringify(value));
  const word = new Word();
  const call = ({ answer, args = { ref: REF } }: Asked) => {
    const settle = word.call(answer.tool, bytes(args));
    return () => settle(true, { kind: "result", value: bytes(answer) });
  };
  const say = () => word.call("request_reply", bytes({ text: NOTE }))(true, { kind: "result", value: bytes({ outcome: "ok" }) });
  call(started())();
  const asked = call(notReady());
  call(alreadyEnded())();
  asked();
  say();
  expect(word.unheard()).toBe("work");
  call(notReady())();
  say();
  expect(word.unheard()).toBeNull();
});

test("지우기 확인의 부탁은 답으로 센다: 답을 기다리는 동안과 ok 뒤에는 낼 글이 없고, ok가 아니거나 감독이 받지 못했으면 답 없는 말이다", () => {
  const bytes = (value: object) => new TextEncoder().encode(JSON.stringify(value));
  const erase = (word: Word) => word.call("ask_forget", bytes({}));
  const result = (value: object) => ({ kind: "result", value: bytes(value) }) as const;
  const ok = result({ outcome: "ok", tool: "ask_forget" });
  const no = result({ outcome: "refused", tool: "ask_forget", reason: "front_door_refused", field: null });
  const waiting = new Word();
  const settle = erase(waiting);
  expect(waiting.unheard()).toBeNull();
  settle(true, ok);
  expect(waiting.unheard()).toBeNull();
  for (const [label, sent, reply] of [
    ["거절", true, no],
    ["모름", true, result({ outcome: "unknown", tool: "ask_forget" })],
    ["시간 초과", true, { kind: "error", code: "timeout" }],
    ["보내지 못함", false, { kind: "error", code: "supervisor_unavailable" }],
  ] as const) {
    const word = new Word();
    erase(word)(sent, reply);
    expect([label, word.unheard()]).toEqual([label, "silent"]);
    // 답 글이나 받은 부탁이 하나라도 있으면 그것이 답이다.
    word.call("request_reply", bytes({ text: NOTE }))(true, result({ outcome: "ok" }));
    expect([label, word.unheard()]).toEqual([label, null]);
  }
  const twice = new Word();
  erase(twice)(true, ok);
  erase(twice)(true, no);
  expect(twice.unheard()).toBeNull();
});

// ---- 실패 글의 까닭 칸 ----
// 기대값의 근거: 감독은 이 칸이 든 글을 받은 때를 실패한 때로 적고 unknown으로는 계정 상태를 바꾸지 않는다(src/supervisor/accounts/account-judge.md).
// 그래서 진짜 이름은 실패마다 한 번, 실패한 뒤 1분 안에만 가야 하고, 나머지 고정 글은 모두 unknown이다.

test("까닭 칸(실제 본체 포트): 제어가 낼 수 있는 고정 글 전부에 이름이 있고, 진짜 이름은 그 실패의 첫 글에만 있다", async () => {
  const seen = new Set<string>();
  const collect = (f: Failing) => {
    for (const { text } of f.letters) if (FIXED_NOTICES.includes(text)) seen.add(text);
  };
  for (const error of STOP_FAILURE_ERRORS) {
    for (const left of [null, started(), published]) {
      const f = await failing();
      const a = await f.talk();
      if (left !== null) {
        await f.reply(NOTE);
        await f.ask(left.answer, left.args);
      }
      await f.report(error);
      await until(() => f.whys().length === 1, 10_000);
      expect(f.letters.at(-1), error).toMatchObject({ jobId: a.jobId, why: error });
      if (["overloaded", "server_error"].includes(error)) {
        collect(f);
        continue;
      }
      // 바로 새로 여는 까닭은 이 말이 새 세션의 것이 되므로 한도에서만 다음 말의 글을 본다. 나머지 갈래는 아래에서 간격을 두고 본다.
      if (error === "rate_limit") {
        await f.put();
        await until(() => f.whys().length === 2, 10_000);
        expect(f.whys()).toEqual([error, "unknown"]);
      }
      collect(f);
    }
  }
  for (const error of ["authentication_failed", "billing_error", "invalid_request"] as const) {
    const f = await failing();
    await f.spaced(1);
    await f.talk();
    await f.report(error);
    await f.put();
    await until(() => f.whys().length === 2, 10_000);
    expect(f.whys()).toEqual([error, "unknown"]);
    collect(f);
  }
  const f = await failing();
  await f.talk();
  f.state("blocked");
  await f.lapse((ms) => ms === TURN_CHECK_MS);
  await f.lapse((ms) => ms === REPORT_WAIT_MS);
  await until(() => f.whys().length === 1, 10_000);
  await f.put();
  await until(() => f.whys().length === 2, 10_000);
  expect(f.whys()).toEqual(["unknown", "unknown"]);
  collect(f);
  expect([...seen].sort()).toEqual([...FIXED_NOTICES].sort());
}, 120_000);

test("까닭 칸(실제 본체 포트): 글 없이 닫힌 세션의 실패는 1분 안에 온 첫 말의 글이 한 번 싣고, 그 뒤에 온 말의 글은 싣지 않는다", async () => {
  for (const [wait, first] of [[59_000, "rate_limit"], [61_000, "unknown"]] as const) {
    const f = await failing();
    await f.talk();
    // 할 말을 다 한 뒤 실패해 그 말에는 실패 글이 없다.
    await f.reply("답");
    await f.report("rate_limit");
    f.r.mono.ms += wait;
    for (let n = 1; n <= 2; n += 1) {
      const { d } = await f.put();
      await until(() => f.textsTo(d).length === 1, 10_000);
    }
    expect(f.whys(), String(wait)).toEqual([first, "unknown"]);
  }
}, 60_000);

test("까닭 칸(실제 연결기와 본체 포트): 싣지 못한 까닭은 1분 안에 다시 연결된 글이 싣고, 늦었거나 감독에 한 번 실었으면 답을 받지 못했거나 거절됐어도 다시 싣지 않는다", async () => {
  const cases: [string, unknown[]][] = [
    ["끊긴 채 실패하고 곧 다시 연결", ["rate_limit", "unknown"]],
    ["끊긴 채 실패하고 1분 뒤 다시 연결", ["unknown", "unknown"]],
    ["실은 뒤 끊김", ["rate_limit", "unknown"]],
    ["게시 전에 거절", ["rate_limit", "unknown", "unknown"]],
  ];
  for (const [name, expected] of cases) {
    const f = await failing();
    const hooks = hooked(f);
    await f.talk();
    await hooks.start("A");
    if (name.startsWith("끊긴")) {
      await f.r.cut();
      await hooks.fail("A", "rate_limit");
      await until(() => f.r.logs.some((line) => line.endsWith("답을 받지 못했다(supervisor_unavailable)")), 10_000);
      if (name.includes("1분")) f.r.mono.ms += 61_000;
      await f.r.rejoin();
    } else {
      f.supervisor.outcome = null;
      const ending = hooks.fail("A", "rate_limit");
      await until(() => f.letters.length === 1, 10_000);
      f.supervisor.outcome = "ok";
      if (name === "게시 전에 거절") f.letters[0]!.answer("refused", "malformed_argument");
      else await f.r.cut();
      await ending;
      if (name !== "게시 전에 거절") await f.r.rejoin();
    }
    const { d } = await f.put();
    await until(() => f.textsTo(d).length === 1, 10_000);
    expect(f.whys(), name).toEqual(expected);
  }
}, 60_000);

test("까닭 칸(실제 연결기와 본체 포트): 칸을 모르는 앞 감독이 글을 거절하면 제어가 칸 없이 한 번 더 내어 말마다 글이 하나씩 게시된다", async () => {
  const f = await failing();
  f.supervisor.knows = false;
  const hooks = hooked(f);
  const a = await f.talk();
  await hooks.start("A");
  await hooks.fail("A", "rate_limit");
  const { d: b } = await f.put();
  await until(() => f.textsTo(b).length === 2, 10_000);
  await Bun.sleep(50);
  const posted = f.letters.filter((l) => l.why === undefined).map(({ jobId, text }) => ({ jobId, text }));
  expect(posted).toEqual([{ jobId: a.jobId, text: FAILURE_NOTICES.limit }, { jobId: b.jobId, text: WAITING_NOTICES.limit }]);
  // 연결기의 글, 제어의 글과 칸 없는 글, 다음 말의 글과 칸 없는 글이다.
  expect(f.letters).toHaveLength(5);
}, 30_000);
