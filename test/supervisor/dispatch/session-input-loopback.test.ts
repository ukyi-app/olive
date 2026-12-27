// 세션 입출력 받기와 보내기를 실제 연결 서버에 이은 한 바퀴. 루프백(127.0.0.1)의 실제 상호 TLS로 연 감독 연결 서버에 가짜 세션 실행기가
// 맞춤·인사로 붙고, 실제 임시 장부의 세션(세션 박자로 연 running 실행)에 현관 입력을 넣은 뒤 실제 세션 입력 송신기로 보낸다.
// 실행기의 receipt_input은 서버 → 연결 판단(세션 입출력 판 갈래) → session_io 전달 → 송신기의 onReceipt로 장부 처리 위치에 닿는다.
// 시계는 손으로 옮기는 가짜 시계이고, 인증서는 실제 시계(TLS 라이브러리)와 가짜 시계 둘 다의 기간 안에 들게 메모리에서 만든다.
// 기대값은 세션 입출력 판(src/contract/session-io.md의 동작 표·receipt_input 거절 표·"구현이 지킬 것"), 장부 문서의 처리 위치,
// session-input.md의 영수증 표에서 정한다. 기다리는 것은 소켓·서버의 사건뿐이다(시간을 재서 맞추지 않는다).
import { afterEach, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, getRandomValues, type KeyObject } from "node:crypto";
import { checkValue, type Envelope as SessionEnvelope, sealSessionEnvelope, valueMetaOf, verifySessionEnvelope } from "../../../src/contract/session-io/index.ts";
import { type Envelope, limits, parsePrincipal, rawPublicKey, sealEnvelope, verifyEnvelope } from "../../../src/contract/v1/index.ts";
import type { Ledger } from "../../../src/ledger/index.ts";
import { createSessionInput, type SessionInputSender, type SessionInputSourceRead } from "../../../src/supervisor/dispatch/session-input.ts";
import { type SessionLoopPolicy, sessionTick } from "../../../src/supervisor/dispatch/session-loop.ts";
import { createSessionForgotten } from "../../../src/supervisor/dispatch/session-source.ts";
import { RegistryState } from "../../../src/supervisor/transport/registry.ts";
import { type ConnectionServer, type Delivered, type ServerNote, startConnectionServer } from "../../../src/supervisor/transport/server.ts";
import { createSessionFrameDecoder, encodeFrame, encodeValueFrame } from "../../../src/transport/framing.ts";
import { createTlsClient } from "../../../src/transport/tls-client.ts";
import { EKU_CLIENT, EKU_SERVER, issue, SUPERVISOR_DNS, SUPERVISOR_URI } from "../../transport/certs.ts";
import { digest, id, must, NOW, open, ready, ruleCheckInput, SESSION_EXECUTOR, tempPath } from "../../ledger/helpers.ts";

const HOST = "127.0.0.1";
const HOUR = 3_600_000;
// 감독의 정지 세대. ready()가 장부에 적는 0과 같다(알려진 0은 유효한 세대다).
const GEN = 0;
// 활성 인스턴스는 등록표에서 하나뿐이라 세션 실행기(인스턴스 0)와 다른 인스턴스를 쓴다.
const WORKER_EXECUTOR = "executor/diagnosis/1/store-a";
const SESSION_URI = "spiffe://olive.internal/ns/olive-session/executor/session";
const READER_URI = "spiffe://olive.internal/ns/olive-reader/executor/reader";
const TARGETS = [
  { target: "session", namespace: "olive-session", roles: ["session" as const] },
  { target: "reader", namespace: "olive-reader", roles: ["diagnosis" as const] },
];
const LOOP_POLICY: SessionLoopPolicy = { executorId: SESSION_EXECUTOR, account: { account: "acct-a", method: "subscription" }, policyRevision: "policy-1", deadlineMs: 600_000 };
const CREDENTIAL = { account: "acct-a", method: "subscription", revision: "cred-3", digest: digest("cred") };

const supervisorKeys = generateKeyPairSync("ed25519");
const sessionKeys = generateKeyPairSync("ed25519");
const workerKeys = generateKeyPairSync("ed25519");

// 인증서 기간: 실제 시계(TLS 라이브러리)와 가짜 시계(NOW 근처, 서버의 만료 판정) 둘 다 안에 든다.
const realNow = Date.now();
const window = { notBefore: new Date(Math.min(realNow, NOW) - HOUR), notAfter: new Date(Math.max(realNow, NOW) + 24 * HOUR) };
const ca = issue({ subject: "olive-internal-ca-g1", ca: true, ...window });
const leaf = (uri: string, server = false) =>
  issue({ subject: server ? "supervisor" : "executor", issuer: ca, ...window, ekus: [server ? EKU_SERVER : EKU_CLIENT], uris: [uri], ...(server ? { dns: [SUPERVISOR_DNS] } : {}) });
const material = (cert: { pem: string; keyPem: string }) => ({ certificatePem: cert.pem, privateKeyPem: cert.keyPem, trustBundlePem: ca.pem });
const supervisorLeaf = leaf(SUPERVISOR_URI, true);
const sessionLeaf = leaf(SESSION_URI);
const readerLeaf = leaf(READER_URI);

const registry = (() => {
  const doc = new TextEncoder().encode(
    JSON.stringify({
      environment: "home",
      revision: 1,
      executors: [
        { target: "session", role: "session", instance: "0", storage: "store-s", public_key: rawPublicKey(sessionKeys.publicKey), active: true },
        { target: "reader", role: "diagnosis", instance: "1", storage: "store-a", public_key: rawPublicKey(workerKeys.publicKey), active: true },
      ],
    }),
  );
  const applied = RegistryState.start({ environment: "home", targets: TARGETS }).apply({ kind: "content", content: doc });
  if (applied.kind !== "applied") throw new Error(`시험 등록표가 적용되지 않았다: ${applied.kind === "rejected" ? applied.reason : applied.kind}`);
  return applied.state;
})();

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const nonce = () => hex(getRandomValues(new Uint8Array(16)));

// 소켓·서버 사건이 올 때까지 이벤트 고리를 넘긴다. 시간을 재지 않고 차례만 넘기며, 너무 오래 오지 않으면 실패로 끝낸다.
async function until(ready: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 200_000; i += 1) {
    if (ready()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`오지 않음: ${label}`);
}

interface Supervisor {
  readonly ledger: Ledger;
  readonly server: ConnectionServer;
  readonly sender: SessionInputSender;
  readonly notes: ServerNote[];
  readonly delivered: Delivered[];
  readonly receipts: ReturnType<SessionInputSender["onReceipt"]>[];
  readonly sources: Map<string, string>;
  // 게시된 복원기를 같은 세대의 새 객체로 바꾼다(다시 복원한 감독의 흉내).
  swapRestorer(): void;
}

// 감독 한 프로세스의 흉내: 장부 열기 하나, 연결 서버 하나, 송신기 하나. 조립(boot.ts)처럼 session_io만 송신기로 넘긴다.
async function supervisor(path: string, clock: { now: number }, sources = new Map<string, string>()): Promise<Supervisor> {
  const ledger = ready(open(path, { clock: () => clock.now }));
  const makeRestorer = () => ({ stopGeneration: () => GEN, intakeOpen: () => ledger.intakeOpen() });
  let restorer = makeRestorer();
  const notes: ServerNote[] = [];
  const delivered: Delivered[] = [];
  const receipts: ReturnType<SessionInputSender["onReceipt"]>[] = [];
  const box: { sender: SessionInputSender | null } = { sender: null };
  let counter = 0;
  const started = await startConnectionServer({
    host: HOST,
    port: 0,
    material: material(supervisorLeaf),
    clock: () => clock.now,
    registry,
    restorer: () => restorer,
    runGeneration: (runId) => {
      const run = ledger.getRun(runId);
      return run.known && run.value !== null ? run.value.runGeneration : undefined;
    },
    nonces: ledger.nonceStore(),
    reply: {
      seal: (input) => sealEnvelope(input, supervisorKeys.privateKey),
      requestId: () => `00000000-0000-4000-8000-${(++counter).toString(16).padStart(12, "0")}`,
      nonce,
    },
    deliver: (output) => {
      delivered.push(output);
      if (output.kind === "session_io" && output.verified.action === "receipt_input") receipts.push(box.sender!.onReceipt(output.connection, output.verified));
    },
    observe: (note) => notes.push(note),
    maxPendingWriteBytes: limits.MAX_MESSAGE_BYTES * 4,
    sessionTargets: ["session"],
  });
  if (!started.ok) throw new Error(`서버가 시작하지 않았다: ${started.failure.kind}`);
  const server = started.server;
  cleanup.push(() => server.close());
  box.sender = createSessionInput({
    ledger,
    forgotten: createSessionForgotten(ledger),
    gate: { stopGeneration: () => restorer.stopGeneration(), intakeOpen: () => restorer.intakeOpen() },
    source: {
      async read(inputJobId: string): Promise<SessionInputSourceRead> {
        const text = sources.get(inputJobId);
        return text === undefined ? { kind: "no_source" } : { kind: "complete", bytes: new TextEncoder().encode(text) };
      },
    },
    signer: { seal: (input) => sealSessionEnvelope(input, supervisorKeys.privateKey) },
    ackSigner: { seal: (input) => sealEnvelope(input, supervisorKeys.privateKey) },
    wire: server,
    clock: { now: () => clock.now },
    random: { bytes: (n) => getRandomValues(new Uint8Array(n)) },
  });
  return { ledger, server, sender: box.sender, notes, delivered, receipts, sources, swapRestorer: () => void (restorer = makeRestorer()) };
}

interface Peer {
  readonly envelopes: { header: Record<string, unknown>; body: Record<string, unknown>; raw: unknown }[];
  readonly values: { id: string; digest: string; value: Uint8Array }[];
  readonly closed: () => boolean;
  put(frame: Uint8Array): void;
  send(envelope: unknown): void;
  end(): void;
}

// 실행기 흉내: 실제 TLS 클라이언트와 세션 틀 디코더(자격 틀도 받는 쪽)로 받은 틀을 모은다.
async function connect(port: number, cert: { pem: string; keyPem: string }): Promise<Peer> {
  const client = createTlsClient({ address: HOST, port, supervisorDnsName: SUPERVISOR_DNS, supervisorUri: SUPERVISOR_URI, material: material(cert), now: () => Date.now() });
  cleanup.push(() => client.close());
  const socket = (await client.connect()).socket;
  socket.on("error", () => {});
  let closed = false;
  socket.on("close", () => (closed = true));
  const decoder = createSessionFrameDecoder({ credential: true });
  const peer: Peer = {
    envelopes: [],
    values: [],
    closed: () => closed,
    put: (frame) => void socket.write(frame),
    send(envelope) {
      const encoded = encodeFrame(new TextEncoder().encode(JSON.stringify(envelope)));
      if (!encoded.ok) throw new Error(encoded.reason);
      socket.write(encoded.frame);
    },
    end: () => void socket.destroy(),
  };
  socket.on("data", (chunk: Buffer) => {
    const step = decoder.push(new Uint8Array(chunk));
    expect(step.rejected).toBeNull();
    for (const frame of step.frames) {
      if (frame.kind === "envelope") {
        const raw = frame.envelope.value as { header: Record<string, unknown>; body: Record<string, unknown> };
        peer.envelopes.push({ header: raw.header, body: raw.body, raw });
      } else if (frame.kind === "value") peer.values.push(frame.value);
    }
  });
  return peer;
}

const v1From = (sender: string, key: KeyObject, at: number, action: string, body: unknown, runGeneration = 0) =>
  sealEnvelope({ sender, recipient: "supervisor", action, request_id: id(), stop_generation: GEN, run_generation: runGeneration, issued_at: at, nonce: nonce(), body } as never, key);

// 맞춤 → 인사. 인사가 반영되면 서버가 그 주체의 연결을 인정한다.
async function greet(sup: Supervisor, peer: Peer, principal: string, key: KeyObject, at: number): Promise<number> {
  const before = peer.envelopes.length;
  peer.send(v1From(principal, key, at, "stop_sync_request", { challenge: nonce() }));
  await until(() => peer.envelopes.length > before, "stop_sync_reply");
  expect(peer.envelopes[before]!.header.action).toBe("stop_sync_reply");
  peer.send(v1From(principal, key, at, "hello", { profile_revision: "profile-1", policy_revision: "policy-1", runs: [], unacked_ids: [] }));
  await until(() => sup.server.recognized(principal) !== null, "hello 인정");
  return sup.server.recognized(principal)!;
}

// 규칙 확인으로 세션을 열고(세션 박자) 접수·시작 영수증을 장부에 적어 running으로 올린다.
async function runningSession(sup: Supervisor, at: number) {
  must(sup.ledger.applyRuleCheck(ruleCheckInput(digest(`marker:${id()}`), id()), { sender: SESSION_EXECUTOR }));
  const sent: Envelope[] = [];
  const tick = await sessionTick(
    {
      ledger: sup.ledger,
      intake: { intakeOpen: () => sup.ledger.intakeOpen(), stopGeneration: () => GEN },
      connections: {
        candidates: () => ({
          known: true,
          value: [{ connection: 1, target: "session", principal: parsePrincipal(SESSION_EXECUTOR)!, keyId: "k", hello: { profile_revision: "profile-1", policy_revision: "policy-1" } }],
        }),
      },
      credentials: { reference: async () => ({ known: true, credential: CREDENTIAL }) },
      random: { bytes: (n) => getRandomValues(new Uint8Array(n)) },
      signer: { seal: (input) => sealEnvelope(input, supervisorKeys.privateKey) },
      sink: { send: async (envelope) => (sent.push(envelope), "sent") },
      unsettled: () => [],
      forgotten: createSessionForgotten(sup.ledger),
    },
    LOOP_POLICY,
    at,
  );
  expect(tick).toMatchObject({ kind: "started" });
  const start = sent.at(-1)!;
  const runId = (start.body as { run_id: string }).run_id;
  const runGeneration = start.header.run_generation as number;
  const requestId = start.header.request_id as string;
  const from = { sender: SESSION_EXECUTOR, runGeneration };
  must(sup.ledger.applyReceipt({ action: "receipt_accepted", instruction: "session_start", receiptId: id(), runId, instructionRequestId: requestId, bodyDigest: digest(`acc:${runId}`), now: at }, from));
  must(sup.ledger.applyReceipt({ action: "receipt_started", receiptId: id(), runId, instructionRequestId: requestId, bodyDigest: digest(`started:${runId}`), now: at }, from));
  expect(sup.ledger.getRun(runId)).toMatchObject({ known: true, value: { state: "running" } });
  return { runId, runGeneration };
}

// 현관이 확정한 입력 한 건(장부에 원문 digest를 적는다). 원문은 원문 요청기 흉내가 준다.
function submit(sup: Supervisor, at: number, text: string): string {
  const jobId = id();
  must(
    sup.ledger.applyFrontDoorInput({
      sender: "front-door",
      jobId,
      requestDigest: digest(`input_submit ${jobId}`),
      stopGeneration: GEN,
      source: "admin",
      sourceRef: { ref: `source-store/${id()}`, digest: createHash("sha256").update(text).digest("hex"), expiresAt: at + HOUR },
      now: at,
    }),
  );
  sup.sources.set(jobId, text);
  return jobId;
}

const pending = (sup: Supervisor) => {
  const view = sup.ledger.queueView();
  if (!view.known) throw new Error("대기열을 읽지 못함");
  return view.value.inputs.pending.map((p) => p.requestId);
};

// 실행기가 받은 session_input 하나를 계약 검증기로 검증하고 짝인 값 틀을 checkValue로 대조한다.
async function readInput(peer: Peer, from: number, at: number, runGeneration: (runId: string) => number | undefined) {
  const metaOf = () => peer.envelopes.slice(from).find((e) => e.header.action === "session_input");
  await until(() => metaOf() !== undefined && peer.values.some((v) => v.id === metaOf()!.body.input_id), "session_input과 값 틀");
  const meta = metaOf()!;
  const verified = await verifySessionEnvelope(meta.raw, {
    now: at,
    expectedRecipient: SESSION_EXECUTOR,
    publicKeyFor: (sender) => (sender === "supervisor" ? supervisorKeys.publicKey : undefined),
    stopGeneration: GEN,
    stopSyncChallenge: null,
    runGeneration,
    nonces: { consume: () => true },
  });
  if (!verified.ok || verified.action !== "session_input") throw new Error(`session_input 검증 실패: ${verified.ok ? verified.action : verified.reason}`);
  const value = peer.values.find((v) => v.id === verified.body.input_id)!;
  expect(checkValue(valueMetaOf("session_input", verified.body), value)).toEqual({ ok: true });
  return { body: verified.body, text: new TextDecoder().decode(value.value) };
}

const receiptFrom = (at: number, runGeneration: number, body: { run_id: string; input_id: string; receipt_id?: string; outcome?: "inserted" | "refused"; refusal?: string | null }): SessionEnvelope =>
  sealSessionEnvelope(
    {
      sender: SESSION_EXECUTOR,
      recipient: "supervisor",
      action: "receipt_input",
      request_id: id(),
      stop_generation: GEN,
      run_generation: runGeneration,
      issued_at: at,
      nonce: nonce(),
      body: { receipt_id: body.receipt_id ?? id(), run_id: body.run_id, input_id: body.input_id, outcome: body.outcome ?? "inserted", refusal: body.refusal ?? null, decided_at: at },
    } as never,
    sessionKeys.privateKey,
  );

const acksOf = (peer: Peer) => peer.envelopes.filter((e) => e.header.action === "ack").map((e) => e.body.ids as string[]);

test("루프백 한 바퀴: 보내기 → receipt_input(inserted) → 처리 위치 올림과 v1 ack. 연결이 끊겼다 다시 붙으면 같은 입력을 새 전달로, 감독이 다시 떠도 장부로 같은 입력을 고른다", async () => {
  const clock = { now: NOW };
  const path = tempPath();
  const sup = await supervisor(path, clock);
  const peer = await connect(sup.server.port, sessionLeaf);
  const first = await greet(sup, peer, SESSION_EXECUTOR, sessionKeys.privateKey, clock.now);
  const s = await runningSession(sup, clock.now);
  const runGen = (runId: string) => (runId === s.runId ? s.runGeneration : undefined);
  const jobA = submit(sup, clock.now, "input-a");
  const jobB = submit(sup, clock.now, "input-b");
  expect(pending(sup)).toEqual([jobA, jobB]);

  // 1. 보내기 → 영수증 → 처리 위치.
  const sentA = await sup.sender.tick({ executorId: SESSION_EXECUTOR });
  expect(sentA).toMatchObject({ kind: "sent", inputJobId: jobA, runId: s.runId });
  const a = await readInput(peer, 0, clock.now, runGen);
  expect(a.body).toMatchObject({ run_id: s.runId, input_job_id: jobA });
  expect(a.text).toBe("input-a");
  const receiptId = id();
  peer.send(receiptFrom(clock.now, s.runGeneration, { run_id: s.runId, input_id: a.body.input_id, receipt_id: receiptId }));
  await until(() => sup.receipts.length === 1 && acksOf(peer).length === 1, "영수증 반영과 ack");
  expect(sup.receipts[0]).toMatchObject({ kind: "applied", inputJobId: jobA, processedSeq: 1, ack: "written" });
  expect(acksOf(peer)).toEqual([[receiptId]]);
  const ack = peer.envelopes.find((e) => e.header.action === "ack")!;
  expect((await verifyEnvelope(ack.raw, { now: clock.now, expectedRecipient: SESSION_EXECUTOR, publicKeyFor: () => supervisorKeys.publicKey, stopGeneration: GEN, stopSyncChallenge: null, runGeneration: () => undefined, nonces: { consume: () => true } })).ok).toBe(true);
  expect(pending(sup)).toEqual([jobB]);
  // 받은 영수증이 연결을 닫지 않았다.
  expect(sup.server.recognized(SESSION_EXECUTOR)).toBe(first);

  // 2. 다음 입력을 보낸 뒤 영수증 없이 연결이 끊긴다. 다시 붙은 연결로 같은 입력이 새 input_id로 간다.
  const beforeB = peer.envelopes.length;
  const sentB = await sup.sender.tick({ executorId: SESSION_EXECUTOR });
  expect(sentB).toMatchObject({ kind: "sent", inputJobId: jobB });
  const b1 = await readInput(peer, beforeB, clock.now, runGen);
  expect([b1.body.input_job_id, b1.text]).toEqual([jobB, "input-b"]);
  const bFirst = b1.body.input_id;
  peer.end();
  await until(() => sup.server.recognized(SESSION_EXECUTOR) === null, "끊김 반영");
  const again = await connect(sup.server.port, sessionLeaf);
  const second = await greet(sup, again, SESSION_EXECUTOR, sessionKeys.privateKey, clock.now);
  expect(second).not.toBe(first);
  const resent = await sup.sender.tick({ executorId: SESSION_EXECUTOR });
  expect(resent).toMatchObject({ kind: "sent", inputJobId: jobB });
  const b2 = await readInput(again, 0, clock.now, runGen);
  expect([b2.body.input_job_id, b2.text]).toEqual([jobB, "input-b"]);
  expect(b2.body.input_id).not.toBe(bFirst);
  expect(pending(sup)).toEqual([jobB]);

  // 3. 감독이 다시 뜬다(같은 장부 파일, 새 서버·새 송신기). 처리 위치 뒤의 같은 입력을 새 전달로 고르고, 다시 뜨기 전 전달의 영수증은 반영하지 않는다.
  await sup.server.close();
  sup.ledger.close();
  const restarted = await supervisor(path, clock, sup.sources);
  const peer3 = await connect(restarted.server.port, sessionLeaf);
  await greet(restarted, peer3, SESSION_EXECUTOR, sessionKeys.privateKey, clock.now);
  expect(pending(restarted)).toEqual([jobB]);
  peer3.send(receiptFrom(clock.now, s.runGeneration, { run_id: s.runId, input_id: b2.body.input_id }));
  await until(() => restarted.receipts.length === 1, "옛 전달의 영수증");
  expect(restarted.receipts[0]).toEqual({ kind: "ignored", reason: "unknown_input" });
  expect(pending(restarted)).toEqual([jobB]);
  const afterRestart = await restarted.sender.tick({ executorId: SESSION_EXECUTOR });
  expect(afterRestart).toMatchObject({ kind: "sent", inputJobId: jobB, runId: s.runId });
  const b3 = await readInput(peer3, 0, clock.now, runGen);
  expect([b3.body.input_job_id, b3.text]).toEqual([jobB, "input-b"]);
  peer3.send(receiptFrom(clock.now, s.runGeneration, { run_id: s.runId, input_id: b3.body.input_id }));
  await until(() => restarted.receipts.length === 2, "새 전달의 영수증");
  expect(restarted.receipts[1]).toMatchObject({ kind: "applied", inputJobId: jobB, processedSeq: 2 });
  expect(pending(restarted)).toEqual([]);
});

test("루프백: tool_call과 그 값 틀은 연결을 닫지 않고, 값은 판단에 닿지 않고 버려진다. 답(tool_result)도 없다", async () => {
  const clock = { now: NOW };
  const sup = await supervisor(tempPath(), clock);
  const peer = await connect(sup.server.port, sessionLeaf);
  const conn = await greet(sup, peer, SESSION_EXECUTOR, sessionKeys.privateKey, clock.now);
  const s = await runningSession(sup, clock.now);
  const args = new TextEncoder().encode('{"text":"hi"}');
  const callId = id();
  const valueDigest = createHash("sha256").update(args).digest("hex");
  peer.send(
    sealSessionEnvelope(
      {
        sender: SESSION_EXECUTOR,
        recipient: "supervisor",
        action: "tool_call",
        request_id: id(),
        stop_generation: GEN,
        run_generation: s.runGeneration,
        issued_at: clock.now,
        nonce: nonce(),
        body: { call_id: callId, run_id: s.runId, input_job_id: null, tool: "request_reply", value_digest: valueDigest, value_length: args.length },
      } as never,
      sessionKeys.privateKey,
    ),
  );
  const frame = encodeValueFrame(callId, valueDigest, args);
  if (!frame.ok) throw new Error(frame.reason);
  peer.put(frame.frame);
  await until(() => sup.delivered.some((d) => d.kind === "session_io") && sup.notes.some((n) => n.kind === "value_dropped"), "tool_call 전달과 값 버림");
  const io = sup.delivered.filter((d) => d.kind === "session_io");
  expect(io.map((d) => (d.kind === "session_io" ? [d.connection, d.verified.action] : null))).toEqual([[conn, "tool_call"]]);
  expect(sup.notes.filter((n) => n.kind === "value_dropped")).toEqual([{ kind: "value_dropped", connection: conn }]);
  expect(sup.notes.filter((n) => n.kind === "closed")).toEqual([]);
  // 그 연결은 그대로 인정되고, 감독이 실은 것은 맞춤 답뿐이다(tool_result·ack 없음).
  expect(sup.server.recognized(SESSION_EXECUTOR)).toBe(conn);
  expect(peer.envelopes.map((e) => e.header.action)).toEqual(["stop_sync_reply"]);
  expect(peer.closed()).toBe(false);

  // 맞춤에 답한 복원기가 바뀐 뒤(같은 세대여도) 온 세션 입출력 판 봉투는 넘기지 않고 그 연결을 닫는다(v1 봉투와 같은 규칙).
  sup.swapRestorer();
  peer.send(receiptFrom(clock.now, s.runGeneration, { run_id: s.runId, input_id: id() }));
  await until(() => sup.notes.some((n) => n.kind === "closed"), "복원기 교체 뒤 닫힘");
  expect(sup.notes.filter((n) => n.kind === "closed")).toEqual([{ kind: "closed", connection: conn, cause: "judgment" }]);
  expect(sup.delivered.filter((d) => d.kind === "session_io")).toHaveLength(1);
  expect(sup.receipts).toEqual([]);
});

test("루프백: 장부가 모르는 앞 실행의 넣음 영수증은 그 봉투만 버린다. 뒤이은 이번 실행의 영수증이 같은 연결에서 반영되고 뒷말이 나간다. 복원기가 바뀐 뒤면 닫는다", async () => {
  const clock = { now: NOW };
  const sup = await supervisor(tempPath(), clock);
  const peer = await connect(sup.server.port, sessionLeaf);
  const conn = await greet(sup, peer, SESSION_EXECUTOR, sessionKeys.privateKey, clock.now);
  const s = await runningSession(sup, clock.now);
  const [a, b] = [submit(sup, clock.now, "앞말"), submit(sup, clock.now, "뒷말")];
  const first = await sup.sender.tick({ executorId: SESSION_EXECUTOR });
  if (first.kind !== "sent") throw new Error(first.kind);
  const stray = { run_id: id(), input_id: first.inputId, receipt_id: id() };
  peer.send(receiptFrom(clock.now, 7, stray));
  peer.send(receiptFrom(clock.now, s.runGeneration, { run_id: s.runId, input_id: first.inputId }));
  await until(() => sup.receipts.length > 0, "이번 실행의 영수증");
  expect(sup.receipts).toMatchObject([{ kind: "applied", inputJobId: a }]);
  expect(await sup.sender.tick({ executorId: SESSION_EXECUTOR })).toMatchObject({ kind: "sent", inputJobId: b });
  expect(sup.server.recognized(SESSION_EXECUTOR)).toBe(conn);
  // 버린 영수증은 확인하지 않는다.
  await until(() => peer.envelopes.some((e) => e.header.action === "ack"), "ack");
  expect(peer.envelopes.filter((e) => e.header.action === "ack").flatMap((e) => (e.body as { ids: string[] }).ids)).not.toContain(stray.receipt_id);
  sup.swapRestorer();
  peer.send(receiptFrom(clock.now, 7, { ...stray, receipt_id: id() }));
  await until(() => sup.notes.some((n) => n.kind === "closed"), "복원기 교체 뒤 닫힘");
  expect(sup.notes.filter((n) => n.kind === "closed")).toEqual([{ kind: "closed", connection: conn, cause: "judgment" }]);
});

test("루프백: 작업자 실행기 연결과 인사 전 연결의 세션 입출력 판 봉투는 nonce를 쓰지 않고 닫고, 작업자 연결의 값 틀은 봉투만 받는 디코더가 frame으로 닫는다", async () => {
  const clock = { now: NOW };
  const sup = await supervisor(tempPath(), clock);
  const peer = await connect(sup.server.port, readerLeaf);
  const conn = await greet(sup, peer, WORKER_EXECUTOR, workerKeys.privateKey, clock.now);
  const sealed = sealSessionEnvelope(
    {
      sender: SESSION_EXECUTOR,
      recipient: "supervisor",
      action: "receipt_input",
      request_id: id(),
      stop_generation: GEN,
      run_generation: 1,
      issued_at: clock.now,
      nonce: nonce(),
      body: { receipt_id: id(), run_id: id(), input_id: id(), outcome: "inserted", refusal: null, decided_at: clock.now },
    } as never,
    sessionKeys.privateKey,
  );
  peer.send(sealed);
  await until(() => sup.notes.some((n) => n.kind === "closed"), "작업자 연결 닫힘");
  expect(sup.notes.filter((n) => n.kind === "closed")).toEqual([{ kind: "closed", connection: conn, cause: "judgment" }]);
  expect(sup.delivered.filter((d) => d.kind === "session_io")).toEqual([]);
  // 검증하지 않았으므로 그 봉투의 nonce는 아직 쓰이지 않았다.
  expect(await sup.ledger.nonceStore().consume(SESSION_EXECUTOR, sealed.header.nonce as string, sealed.header.expires_at as number)).toBe(true);

  // 맞춤 답은 받았지만 인사 전인 세션 실행기 연결이 보낸 세션 입출력 판 봉투도 검증하지 않고(nonce 그대로) out_of_order로 닫는다.
  const early = await connect(sup.server.port, sessionLeaf);
  early.send(v1From(SESSION_EXECUTOR, sessionKeys.privateKey, clock.now, "stop_sync_request", { challenge: nonce() }));
  await until(() => early.envelopes.length === 1, "인사 전 맞춤 답");
  const before = sup.notes.filter((n) => n.kind === "closed").length;
  // 아는 실행의 봉투라 검증했다면 nonce까지 닿았을 것이다(검증하지 않았음을 nonce로 본다).
  const s = await runningSession(sup, clock.now);
  const pre = receiptFrom(clock.now, s.runGeneration, { run_id: s.runId, input_id: id() });
  early.send(pre);
  await until(() => sup.notes.filter((n) => n.kind === "closed").length === before + 1, "인사 전 연결 닫힘");
  expect(sup.notes.filter((n) => n.kind === "closed").at(-1)).toMatchObject({ kind: "closed", cause: "judgment" });
  expect(await sup.ledger.nonceStore().consume(SESSION_EXECUTOR, pre.header.nonce as string, pre.header.expires_at as number)).toBe(true);

  // 값 틀은 작업자 연결에서 받지 않는다(봉투만 받는 디코더).
  const worker2 = await connect(sup.server.port, readerLeaf);
  await greet(sup, worker2, WORKER_EXECUTOR, workerKeys.privateKey, clock.now);
  const value = encodeValueFrame(id(), "a".repeat(64), new Uint8Array([1, 2, 3]));
  if (!value.ok) throw new Error(value.reason);
  worker2.put(value.frame);
  await until(() => sup.notes.filter((n) => n.kind === "closed").length === 3, "값 틀로 닫힘");
  expect(sup.notes.filter((n) => n.kind === "closed").at(-1)).toMatchObject({ kind: "closed", cause: "frame" });
  expect(sup.notes.filter((n) => n.kind === "value_dropped")).toEqual([]);
});
