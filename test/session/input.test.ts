// 세션 입력(src/session/input.ts, 조립 runtime.ts, 소켓 values)을 루프백의 실제 상호 TLS 감독 흉내에 붙여 본다. 본체는 가짜 포트다.
// 기대값의 근거: 계약 src/contract/session-io.md(동작 표, receipt_input의 거절 이름 표, "구현이 지킬 것"), 감독 쪽 기록이 세션 실행기에 요구한
// 문장(같은 input_job_id는 한 번만 넣고 다시 오면 inserted, 영수증은 ack까지 같은 receipt_id, 이 판의 봉투는 인사 뒤), 설계 2.4·2.9(원문은
// 저장소에 없고 세대별 만료 최솟값을 남긴다). 영수증은 감독 쪽 규칙(verifySessionEnvelope)으로 검증한다.
import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { cpSync, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type * as tls from "node:tls";
import { type Envelope as IoEnvelope, sealSessionEnvelope, valueDigestOf, verifySessionEnvelope } from "../../src/contract/session-io/index.ts";
import type { Envelope } from "../../src/contract/v1/index.ts";
import { GENERATION_TARGET } from "../../src/main/agent-install.ts";
import { type SessionSettings, sessionSettingsFromEnv } from "../../src/session/config.ts";
import { createBodyProcessPort } from "../../src/session/body-port.ts";
import { markerDigest, settleGeneration } from "../../src/session/generation.ts";
import { BLOCKED_ALERT, INSERT_READ_WAIT_MS, INSERT_WAIT_MS, SETTLE_EVERY_MS, WAITING_NOTICES } from "../../src/session/input.ts";
import { type SessionDeps, startSessionExecutor } from "../../src/session/runtime.ts";
import type { BodyPort, InsertOutcome, InsertTicket, ToolHandler } from "../../src/session/start.ts";
import { SessionStore } from "../../src/session/store.ts";
import { TOOL_WAIT_MS } from "../../src/session/tools.ts";
import { encodeTurnReport, type StopFailure, TURN_REPORT } from "../../src/session/turn-report.ts";
import { INPUT_RECEIPT_WAIT_MS } from "../../src/supervisor/dispatch/session-input.ts";
import { startTlsServer, type TlsServer } from "../../src/supervisor/transport/tls-server.ts";
import { createSessionFrameDecoder, encodeCredentialFrame, encodeFrame, encodeValueFrame } from "../../src/transport/framing.ts";
import { createTlsClient } from "../../src/transport/tls-client.ts";
import { makePki, SUPERVISOR_DNS, SUPERVISOR_URI } from "../transport/certs.ts";
import { Clock, fromSupervisor, POD_UID, scratch, sha256, supervisorKeys, until } from "../executor/support.ts";
import { fakeHcFiles, installFakes, spawnFakeBody } from "./fake-body.ts";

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

// failLog가 참인 줄은 로그가 던진다(진단 로그 실패 주입).
async function boot(body: BodyPort, p: Prepared, options: { failLog?: (line: string) => boolean } = {}) {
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
      const peer: Peer = { socket: c.socket, got: [] };
      c.socket.on("data", (chunk: Uint8Array) => {
        for (const f of decoder.push(chunk).frames) if (f.kind === "envelope") peer.got.push(f.envelope.value as Envelope);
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
    wallNow: Date.now,
    monoNow: () => performance.now(),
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
  const peer = peers[0]!;
  await until(() => peer.got.some((e) => e.header.action === "stop_sync_request"));
  const request = peer.got.find((e) => e.header.action === "stop_sync_request")!;
  peer.socket.write(frame(fromSupervisor(clock, name, "stop_sync_reply", { challenge: (request.body as { challenge: string }).challenge }, { stop_generation: 0 })));
  await until(() => peer.got.some((e) => e.header.action === "hello"));
  return { ...p, running, peer, timers, timerFault, logs, clock, name, stop, store: () => store! };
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

test("세션 입력: session_stop을 받은 실행의 입력은 stopping이고 넣지 않는다", async () => {
  const p = await prepared();
  const body = fakeBody();
  const r = await boot(body.port, p);
  const runId = await startRun(r);
  // 같은 처리 자리에서 정지를 적는다(조립은 정지를 적으면 94로 끝나므로 저장소에 직접 적는다).
  const store = r.store();
  await store.commit((doc) => ({
    doc: {
      ...doc,
      runs: doc.runs.map((run) =>
        run.run_id === runId ? { ...run, stops: [{ request_id: randomUUID(), digest: sha256("stop"), reason: "session_broken" as const, receipt_id: randomUUID(), marker_digest: markerDigest(r.marker) }] } : run,
      ),
    },
  }));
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
  await until(() => r.store().inputReceipt(d.inputId) !== undefined);
  expect(r.store().inputReceipt(d.inputId)!.body).toMatchObject({ input_id: d.inputId, outcome: "refused", refusal: "busy" });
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
  return { port, logs, hc };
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
  await until(() => r.store().inputReceipt(d.inputId) !== undefined, 10_000);
  expect(r.store().inputReceipt(d.inputId)!.body).toMatchObject({ input_id: d.inputId, outcome: "refused", refusal: "stopping" });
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
  expect(left.inputReceipt(d.inputId) !== undefined || left.input(d.jobId) === undefined).toBe(true);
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
      body.port.attachTools!(h);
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

  hc.releaseGet();
  expect(await receiptFor(r, second.inputId, runId)).toMatchObject({ outcome: "inserted", refusal: null });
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
  expect(store.inputReceipt(thrown.inputId)).toBeUndefined();
  expect(store.input(thrown.jobId)).toBeUndefined();
  expect(hc.sends().map((s) => s.sha)).toEqual([sha256(anchor.text)]);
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

// 시작된 실행 하나와, 연결기 대신 턴의 끝을 알리는 자리. 상태는 가짜 hc의 보고로 정한다.
async function failing() {
  const body = realBody();
  let handler: ToolHandler | null = null;
  const r = await boot({ ...body.port, attachTools: (h) => (handler = h) }, await prepared());
  const runId = await startRun(r);
  const hc = body.hc();
  const state = (word: string, records: unknown[] = []) => hc.setState({ reported: true, status: { state: word }, records });
  const ended = async (error: StopFailure | null) => {
    expect((await handler!(TURN_REPORT, encodeTurnReport(error), new AbortController().signal)).kind).toBe("result");
  };
  const put = async () => {
    const d = delivery(runId);
    send(r, d);
    return { d, receipt: await receiptFor(r, d.inputId, runId) };
  };
  const broken = () => r.peer.got.filter((e) => e.header.action === "report_session_broken").map((e) => (e.body as { cause: string }).cause);
  return { r, runId, hc, state, ended, put, broken, sent: () => hc.sends().length };
}
const BUSY = { outcome: "refused", refusal: "busy" };
const INSERTED = { outcome: "inserted", refusal: null };

test("오류로 끝난 턴 뒤(실제 본체 포트): error는 턴이 끝난 것을 본 뒤 한 번만 받고, 도는 턴이 있거나 새 보고가 없으면 넣지 않는다", async () => {
  const f = await failing();
  // 턴의 끝을 보지 못한 error는 도는 턴이 없다는 증거가 아니다.
  f.state("error");
  expect((await f.put()).receipt).toMatchObject(BUSY);
  expect(f.sent()).toBe(0);

  await f.ended("server_error");
  for (const [word, records] of [["working", []], ["error", [{ state: "working" }]], ["error", [{ state: "blocked" }]]] as const) {
    f.state(word, [...records]);
    expect((await f.put()).receipt, word).toMatchObject(BUSY);
  }
  expect(f.sent()).toBe(0);
  f.state("error");
  expect((await f.put()).receipt).toMatchObject(INSERTED);
  expect(f.hc.sends().map((s) => s.keys)).toEqual([["terminal", "text"]]);

  // 넣은 뒤의 error는 앞 턴의 것일 수 있다. 그 턴의 끝을 볼 때까지 넣지 않는다.
  expect((await f.put()).receipt).toMatchObject(BUSY);
  expect(f.sent()).toBe(1);
  await f.ended("rate_limit");
  expect((await f.put()).receipt).toMatchObject(INSERTED);
  expect(f.broken()).toEqual([]);
}, 30_000);

test("오류로 끝난 턴 뒤(실제 본체 포트): hc가 넣지 않았다고 답했으면 턴이 끝난 것을 본 기억이 남아 다음 전달을 넣는다", async () => {
  const f = await failing();
  f.state("error");
  await f.ended("overloaded");
  f.hc.answer(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "no terminal", data: { kind: "unavailable" } } }));
  expect((await f.put()).receipt).toMatchObject(BUSY);
  f.hc.answer(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { status: "error" } }));
  expect((await f.put()).receipt).toMatchObject(INSERTED);
}, 30_000);

test("오류로 끝난 턴 뒤(실제 본체 포트): 로그인·계정 오류가 아닌 blocked는 넣지도 새로 열지도 않고, 거절마다 경보가 셀 같은 줄을 남긴다", async () => {
  const f = await failing();
  f.state("blocked");
  expect((await f.put()).receipt).toMatchObject(BUSY);
  await f.ended("rate_limit");
  expect((await f.put()).receipt).toMatchObject(BUSY);
  expect(f.r.logs.filter((line) => line === BLOCKED_ALERT)).toHaveLength(2);
  expect(f.sent()).toBe(0);
  expect(f.broken()).toEqual([]);
}, 30_000);

test("오류로 끝난 턴 뒤(실제 본체 포트): 인증 오류와 blocked가 함께일 때만 새로 연다. 상태가 훅보다 늦게 바뀌어도 기다려 보고, 그 뒤의 말은 stopping이다", async () => {
  const f = await failing();
  f.state("working");
  const from = f.r.timers.length;
  await f.ended("authentication_failed");
  const settle = () => f.r.timers.slice(from).find((t) => t.ms === SETTLE_EVERY_MS && !t.done);
  await until(() => settle() !== undefined, 10_000);
  expect(f.broken()).toEqual([]);
  f.state("blocked");
  settle()!.fire();
  await until(() => f.broken().length === 1, 10_000);
  expect(f.broken()).toEqual(["main_exited"]);
  expect((await f.put()).receipt).toMatchObject({ outcome: "refused", refusal: "stopping" });
  expect(f.r.logs).not.toContain(BLOCKED_ALERT);
}, 30_000);

test("오류로 끝난 턴 뒤(실제 본체 포트): 간격이 남은 동안 온 말은 본체에 넣지 않고 영수증 뒤에 답할 수 없다는 글을 그 말에 묶어 내며, 간격이 지나면 새로 연다", async () => {
  const f = await failing();
  f.state("blocked");
  const left = 5_000;
  const due = Date.now() + left;
  expect(await f.r.store().saveReopens({ count: 1, last_at: due - 10 * 60_000 })).toBe(true);
  const from = f.r.timers.length;
  await f.ended("authentication_failed");
  const wait = () => f.r.timers.slice(from).find((t) => !t.done && t.ms <= left && t.ms > SETTLE_EVERY_MS);
  await until(() => wait() !== undefined, 10_000);

  const { d, receipt } = await f.put();
  expect(receipt).toMatchObject(INSERTED);
  const actions = () => f.r.peer.got.map((e) => e.header.action as string);
  await until(() => actions().includes("tool_call"), 10_000);
  const call = f.r.peer.got.find((e) => (e.header.action as string) === "tool_call")!.body as Record<string, unknown>;
  const notice = new TextEncoder().encode(JSON.stringify({ text: WAITING_NOTICES.login }));
  expect(call).toMatchObject({ tool: "request_reply", input_job_id: d.jobId, value_digest: valueDigestOf(notice) });
  expect(actions().indexOf("tool_call")).toBeGreaterThan(actions().indexOf("receipt_input"));
  expect(f.sent()).toBe(0);
  expect(f.broken()).toEqual([]);

  // 감독의 답 대신 상한으로 그 글의 기다림을 끝낸다. 길이가 같은 소켓 타이머가 있어 가장 늦게 걸린 것을 고른다.
  f.r.timers.findLast((t) => t.ms === TOOL_WAIT_MS && !t.done)!.fire();
  await Bun.sleep(Math.max(0, due - Date.now()) + 50);
  wait()!.fire();
  await until(() => f.broken().length === 1, 10_000);
  expect(f.r.store().reopens().count).toBe(2);
}, 30_000);

test("오류로 끝난 턴 뒤(실제 본체 포트): error가 이어서 세 번이면 새로 열고, 사이에 마친 턴이 있으면 다시 센다", async () => {
  const f = await failing();
  f.state("error");
  for (const error of ["server_error", "overloaded", null, "server_error", "rate_limit"] as const) await f.ended(error);
  expect((await f.put()).receipt).toMatchObject(INSERTED);
  expect(f.broken()).toEqual([]);
  await f.ended("server_error");
  await until(() => f.broken().length === 1, 10_000);
}, 30_000);
