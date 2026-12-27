// 세션 실행기의 도구 호출을 실제 연결 서버에 이은 한 바퀴. 루프백(127.0.0.1)의 실제 상호 TLS로 연 감독 연결 서버에 가짜 세션 실행기가
// 맞춤·인사로 붙고, 실제 임시 장부의 세션(세션 박자로 연 running 실행)이 현관 입력 하나를 처리 중일 때 tool_call(서명 메타)과 값 틀을 보낸다.
// 서버 → 연결 판단(세션 입출력 판 갈래) → session_io 전달 → 도구 호출 모듈(값 짝짓기) → request_reply 처리기(잇기 조각) → 가짜 현관 링크로
// 답 글이 나가고, tool_result(서명 메타)와 값 틀이 같은 연결로 돌아온다. 다시 내기 루프의 쉼은 손으로 거는 가짜 타이머다.
// 기대값은 세션 입출력 판(src/contract/session-io.md의 동작 표·"구현이 지킬 것"), reply-tool.ts의 답 꼴, tool-calls.ts의 거절 표에서 정한다.
// 기다리는 것은 소켓·서버의 사건뿐이다(시간을 재서 맞추지 않는다).
import { afterEach, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, getRandomValues, type KeyObject, randomBytes } from "node:crypto";
import { checkValue, sealSessionEnvelope, valueDigestOf, valueMetaOf, verifySessionEnvelope } from "../../../src/contract/session-io/index.ts";
import { type Envelope, limits, parsePrincipal, rawPublicKey, sealEnvelope } from "../../../src/contract/v1/index.ts";
import { type Envelope as FrontEnvelope, FRONTDOOR_CONTRACT, type JobStatus } from "../../../src/contract/v2/index.ts";
import type { Ledger } from "../../../src/ledger/index.ts";
import { BUSY_REST_FIRST_MS, createSessionInput, type SessionInputSender } from "../../../src/supervisor/dispatch/session-input.ts";
import { type SessionLoopPolicy, sessionTick } from "../../../src/supervisor/dispatch/session-loop.ts";
import { createToolCalls, RECEIPT_WAIT_MS, type ToolCallNote, type ToolCalls } from "../../../src/supervisor/dispatch/tool-calls.ts";
import { createTurnEnds, type TurnEnds } from "../../../src/supervisor/dispatch/turn-ends.ts";
import { ledgerAnswers } from "../../../src/supervisor/frontdoor/answers.ts";
import { ledgerCandidates } from "../../../src/supervisor/frontdoor/candidates.ts";
import { type IntakeGate, ledgerAuthority } from "../../../src/supervisor/frontdoor/effects.ts";
import { createFrontDoorLink, createNonceBook, type FrontDoorLink } from "../../../src/supervisor/frontdoor/link.ts";
import { type AnswerLines, type AnswerNote, createAnswerLines } from "../../../src/supervisor/runtime/answers.ts";
import { createQueryBook } from "../../../src/supervisor/runtime/query-book.ts";
import { createWireSink } from "../../../src/supervisor/runtime/sink.ts";
import { createReplyWiring, type ReplyFollowNote, type ReplyWiring } from "../../../src/supervisor/runtime/reply-tool-wiring.ts";
import { createFileResultBackend } from "../../../src/supervisor/scheduler/result-store-file.ts";
import { RegistryState } from "../../../src/supervisor/transport/registry.ts";
import { type ConnectionServer, type ServerNote, startConnectionServer } from "../../../src/supervisor/transport/server.ts";
import { createSessionFrameDecoder, encodeFrame, encodeValueFrame } from "../../../src/transport/framing.ts";
import { createTlsClient } from "../../../src/transport/tls-client.ts";
import { EKU_CLIENT, EKU_SERVER, issue, SUPERVISOR_DNS, SUPERVISOR_URI } from "../../transport/certs.ts";
import { digest, id, must, NOW, open, ready, ruleCheckInput, SESSION_EXECUTOR, tempDir, tempPath } from "../../ledger/helpers.ts";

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

const POLICY = "policy-7";
const CONFIRMED: JobStatus = { state: "confirmed", result: { outcome: "posted" } };
const EVERY_MS = 1_000;
const MAX_BEATS = 64;
// 답 글 원문의 표지. 기록·서버 사건에 정확히 이 글자가 나오면 안 된다.
const SECRET_TEXT = "답글원문-표지-7f3a9c";

// 가짜 현관: 감독 v2 봉투를 받아 job_status로 답한다(답의 꼴은 respond가 정한다). 감독 프로세스마다 새 링크다.
interface FrontDoor {
  readonly link: FrontDoorLink;
  readonly sent: FrontEnvelope[];
  readonly respond: { effect: () => JobStatus | null; lookup: () => JobStatus | null };
}

async function frontDoor(ledger: Ledger, intake: IntakeGate, clock: { now: number }, backend: ReturnType<typeof makeBackend>): Promise<FrontDoor> {
  const supervisorKey = generateKeyPairSync("ed25519");
  const frontKey = generateKeyPairSync("ed25519");
  const sent: FrontEnvelope[] = [];
  const respond = { effect: (): JobStatus | null => CONFIRMED, lookup: (): JobStatus | null => ({ state: "unknown" }) };
  const fromFront = (action: string, body: unknown): FrontEnvelope =>
    FRONTDOOR_CONTRACT.seal({ sender: "front-door", recipient: "supervisor", action, request_id: id(), issued_at: clock.now, nonce: randomBytes(16).toString("hex"), body }, frontKey.privateKey);
  let link!: FrontDoorLink;
  link = createFrontDoorLink({
    now: () => clock.now,
    frontDoorKey: () => frontKey.publicKey,
    seal: (input) => FRONTDOOR_CONTRACT.seal(input, supervisorKey.privateKey),
    random: { bytes: (n) => new Uint8Array(randomBytes(n)) },
    policyRevision: POLICY,
    authority: ledgerAuthority(ledger, intake),
    nonces: createNonceBook(() => clock.now),
    send: (envelope) => {
      sent.push(envelope);
      const action = envelope.header.action;
      if (action === "handshake_reply" || action === "candidate_chunk") return;
      const body = envelope.body as { job_id: string; action?: string; request_digest?: string };
      const isLookup = action === "job_lookup";
      const job = isLookup ? { job_id: body.job_id, action: body.action as string, request_digest: body.request_digest as string } : { job_id: body.job_id, action, request_digest: envelope.header.body_digest };
      const status = (isLookup ? respond.lookup : respond.effect)();
      if (status === null) return;
      queueMicrotask(() => void link.receive(fromFront("job_status", { in_reply_to: envelope.header.request_id, ...job, status })));
    },
    answers: ledgerAnswers(ledger),
    effects: { apply: () => ({ state: "unknown" }) },
    candidates: ledgerCandidates({ ledger, backend, gate: intake, now: () => clock.now, observe: () => undefined }),
    setTimer: (ms, fire) => {
      const t = setTimeout(fire, ms);
      return () => clearTimeout(t);
    },
    replyWaitMs: 50,
  });
  await link.receive(fromFront("handshake", { policy_revision: POLICY }));
  sent.length = 0;
  return { link, sent, respond };
}

function makeBackend() {
  const made = createFileResultBackend({ dir: tempDir(), maxRecordBytes: 64 * 1024 });
  if (made.status !== "ok") throw new Error("backend");
  return made.backend;
}

interface Supervisor {
  readonly ledger: Ledger;
  readonly server: ConnectionServer;
  readonly front: FrontDoor;
  readonly calls: ToolCalls;
  readonly wiring: ReplyWiring;
  readonly notes: (ServerNote | ToolCallNote | ReplyFollowNote | AnswerNote)[];
  // 다시 내기 루프가 건 쉼(가짜 타이머). fire는 걸린 차례대로 하나를 깨운다.
  readonly timers: { ms: number; fire: () => void; cancelled: boolean }[];
  // 세션 입력 송신기와 그 원문(입력 job_id → 글).
  readonly inputs: SessionInputSender;
  readonly texts: Map<string, string>;
  // 도구 호출이 입력 영수증을 기다리며 건 상한(가짜 타이머).
  readonly waits: { ms: number; fire: () => void; cancelled: boolean }[];
  readonly lines: AnswerLines;
  readonly turnEnds: TurnEnds;
  // 장부의 디스크. touched는 장부가 닿은 읽기와 쓰기 자리다. common은 연결 서버가 봉투마다 하는 공통 검증(정지 세대, 실행 세대)의 읽기인가다.
  // on인 동안 공통 검증의 읽기가 아닌 모든 자리가 SQLITE_IOERR를 던진다. changes는 이 감독이 연 뒤 바꾼 줄 수다(장부는 배타로 열려 다른 연결이 볼 수 없다).
  readonly disk: { on: boolean; readonly touched: { point: string; common: boolean }[]; changes: () => number };
  close(): Promise<void>;
}

// 감독 한 프로세스의 흉내: 장부 열기 하나, 연결 서버 하나, 도구 호출 모듈 하나, request_reply 잇기 조각 하나. 조립(boot.ts)처럼 session_io의
// tool_call을 도구 호출 모듈로, receipt_input을 세션 입력 송신기로, 서버의 값 틀을 도구 호출 모듈의 onValue로 넘긴다.
// 다른 v1 봉투(영수증, 턴의 끝 보고)는 조립처럼 답 줄로 넘긴다.
async function supervisor(path: string, clock: { now: number }, backend: ReturnType<typeof makeBackend>, take?: TurnEnds["take"]): Promise<Supervisor> {
  const disk = { on: false, touched: [] as { point: string; common: boolean }[], changes: () => 0 };
  let checking = 0;
  const common = <T>(read: () => T): T => {
    checking += 1;
    try {
      return read();
    } finally {
      checking -= 1;
    }
  };
  const ledger = ready(
    open(path, {
      clock: () => clock.now,
      faults: {
        onOpen: (db) => void (disk.changes = () => (db.query("SELECT total_changes() AS n").get() as { n: number }).n),
        at: (point) => {
          disk.touched.push({ point, common: checking > 0 });
          if (!disk.on || checking > 0) return;
          throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" });
        },
      },
    }),
  );
  const intake: IntakeGate = { intakeOpen: () => ledger.intakeOpen(), stopGeneration: () => GEN };
  // 실제 복원기처럼 정지 세대를 물을 때마다 장부를 읽는다. 값은 GEN으로 고정이다: 장부에만 적은 정지가 연결을 닫지 않아야 하는 시험이 있다.
  const restorer = { stopGeneration: () => (ledger.readStop().known ? GEN : null), intakeOpen: () => ledger.intakeOpen() };
  const checkedRestorer = { ...restorer, stopGeneration: () => common(restorer.stopGeneration) };
  const notes: (ServerNote | ToolCallNote | ReplyFollowNote | AnswerNote)[] = [];
  const turnEnds = createTurnEnds(clock.now);
  const timers: { ms: number; fire: () => void; cancelled: boolean }[] = [];
  const waits: { ms: number; fire: () => void; cancelled: boolean }[] = [];
  const texts = new Map<string, string>();
  const box: { calls: ToolCalls | null; inputs: SessionInputSender | null; lines: AnswerLines | null } = { calls: null, inputs: null, lines: null };
  let counter = 0;
  const started = await startConnectionServer({
    host: HOST,
    port: 0,
    material: material(supervisorLeaf),
    clock: () => clock.now,
    registry,
    restorer: () => checkedRestorer,
    runGeneration: (runId) => common(() => ledger.runGeneration(runId)),
    nonces: ledger.nonceStore(),
    turnEndNonces: createNonceBook(() => clock.now),
    reply: {
      seal: (input) => sealEnvelope(input, supervisorKeys.privateKey),
      requestId: () => `00000000-0000-4000-8000-${(++counter).toString(16).padStart(12, "0")}`,
      nonce,
    },
    deliver: (output) => {
      if (output.kind === "session_io" && output.verified.action === "tool_call") box.calls!.onCall(output.connection, output.verified);
      if (output.kind === "session_io" && output.verified.action === "receipt_input") box.inputs!.onReceipt(output.connection, output.verified);
      if (output.kind === "forward") box.lines!.deliver(output);
    },
    values: (connection, value) => box.calls!.onValue(connection, value),
    observe: (note) => notes.push(note),
    maxPendingWriteBytes: limits.MAX_MESSAGE_BYTES * 4,
    sessionTargets: ["session"],
  });
  if (!started.ok) throw new Error(`서버가 시작하지 않았다: ${started.failure.kind}`);
  const server = started.server;
  const front = await frontDoor(ledger, intake, clock, backend);
  const random = { bytes: (n: number) => getRandomValues(new Uint8Array(n)) };
  const wiring = createReplyWiring({
    ledger,
    replies: { ledger, backend, gate: intake, current: () => front.link, now: () => clock.now, random },
    pace: {
      everyMs: EVERY_MS,
      maxBeats: MAX_BEATS,
      setTimer: (ms, fire) => {
        const timer = { ms, fire, cancelled: false };
        timers.push(timer);
        return () => void (timer.cancelled = true);
      },
    },
    observe: (note) => notes.push(note),
  });
  const inputs = createSessionInput({
    ledger,
    gate: intake,
    source: {
      async read(inputJobId) {
        const text = texts.get(inputJobId);
        return text === undefined ? { kind: "no_source" } : { kind: "complete", bytes: new TextEncoder().encode(text) };
      },
    },
    signer: { seal: (input) => sealSessionEnvelope(input, supervisorKeys.privateKey) },
    ackSigner: { seal: (input) => sealEnvelope(input, supervisorKeys.privateKey) },
    wire: server,
    clock: { now: () => clock.now },
    random,
  });
  box.inputs = inputs;
  box.calls = createToolCalls({
    ledger,
    gate: { stopGeneration: () => GEN },
    signer: { seal: (input) => sealSessionEnvelope(input, supervisorKeys.privateKey) },
    wire: server,
    clock: { now: () => clock.now },
    random,
    handlers: wiring.handlers,
    watchReceipt: inputs.watchReceipt,
    setTimer: (ms, fire) => {
      const timer = { ms, fire, cancelled: false };
      waits.push(timer);
      return () => void (timer.cancelled = true);
    },
    observe: (note) => notes.push(note),
  });
  const queries = createQueryBook();
  const lines = createAnswerLines({
    table: () => server.table(),
    restorer: () => restorer,
    ledger,
    results: { backend, ledger },
    random,
    signer: { seal: (input) => sealEnvelope(input, supervisorKeys.privateKey) },
    clock: { now: () => clock.now },
    wire: createWireSink({ server, restorer: () => restorer, withheld: { executors: () => ({ known: true, value: [] }) }, clock: { now: () => clock.now }, queries }),
    queries,
    cycle: { noteCandidate: () => {} },
    observationsSettled: () => true,
    turnEnds: { take: take ?? turnEnds.take },
    observe: (note) => notes.push(note),
  });
  box.lines = lines;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await box.calls!.stop();
    await wiring.stop();
    await server.close();
    ledger.close();
  };
  cleanup.push(close);
  return { ledger, server, front, calls: box.calls, wiring, notes, timers, inputs, texts, waits, lines, turnEnds, disk, close };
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
  return jobId;
}


const callFrom = (at: number, runGeneration: number, body: { call_id: string; run_id: string; input_job_id: string | null; tool: string; value_digest: string; value_length: number }) =>
  sealSessionEnvelope(
    { sender: SESSION_EXECUTOR, recipient: "supervisor", action: "tool_call", request_id: id(), stop_generation: GEN, run_generation: runGeneration, issued_at: at, nonce: nonce(), body },
    sessionKeys.privateKey,
  );

interface CallOptions {
  readonly callId?: string;
  readonly inputJobId?: string | null;
  // 메타의 digest를 값과 다르게 싣는다(값 대조 실패).
  readonly wrongDigest?: boolean;
}

// 실행기 흉내의 도구 호출 하나: 메타 → 값 틀을 보내고, 같은 call_id의 tool_result를 계약 검증기로 검증한 뒤 짝인 값 틀을 checkValue로
// 대조해 결과 JSON을 읽는다.
async function callTool(peer: Peer, at: number, run: { runId: string; runGeneration: number }, tool: string, args: string, options: CallOptions = {}) {
  const callId = options.callId ?? id();
  const bytes = new TextEncoder().encode(args);
  const real = valueDigestOf(bytes);
  const metaDigest = options.wrongDigest === true ? digest("다른 값") : real;
  const from = peer.envelopes.length;
  peer.send(callFrom(at, run.runGeneration, { call_id: callId, run_id: run.runId, input_job_id: options.inputJobId === undefined ? null : options.inputJobId, tool, value_digest: metaDigest, value_length: bytes.length }));
  const frame = encodeValueFrame(callId, real, bytes);
  if (!frame.ok) throw new Error(frame.reason);
  peer.put(frame.frame);
  const metaOf = () => peer.envelopes.slice(from).find((e) => e.header.action === "tool_result" && e.body.call_id === callId);
  await until(() => metaOf() !== undefined && peer.values.some((v) => v.id === callId), `tool_result ${tool}`);
  const meta = metaOf()!;
  const verified = await verifySessionEnvelope(meta.raw, {
    now: at,
    expectedRecipient: SESSION_EXECUTOR,
    publicKeyFor: (sender) => (sender === "supervisor" ? supervisorKeys.publicKey : undefined),
    stopGeneration: GEN,
    stopSyncChallenge: null,
    runGeneration: (runId) => (runId === run.runId ? run.runGeneration : undefined),
    nonces: { consume: () => true },
  });
  if (!verified.ok || verified.action !== "tool_result") throw new Error(`tool_result 검증 실패: ${verified.ok ? verified.action : verified.reason}`);
  expect(verified.body).toMatchObject({ call_id: callId, run_id: run.runId });
  const value = peer.values.filter((v) => v.id === callId).at(-1)!;
  expect(checkValue(valueMetaOf("tool_result", verified.body), value)).toEqual({ ok: true });
  return { callId, answer: JSON.parse(new TextDecoder().decode(value.value)) as Record<string, unknown> };
}

// 세션이 그 입력을 처리 중이게 한다: 세션 입력 보내기가 inserted 영수증에서 하는 장부 쓰기(setProcessedSeq) 그대로다.
function processing(sup: Supervisor, jobId: string): void {
  const live = sup.ledger.liveSession();
  if (!live.known || live.value === null) throw new Error("지금 세션이 없음");
  const inputs = sup.ledger.listInputs();
  if (!inputs.known) throw new Error("입력을 읽지 못함");
  const seq = inputs.value.find((input) => input.requestId === jobId)!.seq;
  must(sup.ledger.setProcessedSeq({ sessionId: live.value.sessionId, processedSeq: seq }));
}

const replySends = (front: FrontDoor) => front.sent.filter((e) => e.header.action === "reply_candidate").length;
const lookups = (front: FrontDoor) => front.sent.filter((e) => e.header.action === "job_lookup").length;
const answerArgs = (text: string) => JSON.stringify({ text });
// 기록·서버 사건에 원문 표지가 나온 수(정확 일치).
const leaks = (sup: Supervisor) => JSON.stringify(sup.notes).split(SECRET_TEXT).length - 1;

async function world(options: { backend?: ReturnType<typeof makeBackend>; take?: TurnEnds["take"] } = {}) {
  const clock = { now: NOW };
  const path = tempPath();
  const backend = options.backend ?? makeBackend();
  const sup = await supervisor(path, clock, backend, options.take);
  const peer = await connect(sup.server.port, sessionLeaf);
  await greet(sup, peer, SESSION_EXECUTOR, sessionKeys.privateKey, clock.now);
  const run = await runningSession(sup, clock.now);
  const jobId = submit(sup, clock.now, "input-a");
  processing(sup, jobId);
  return { clock, path, backend, sup, peer, run, jobId };
}

test("request_reply 한 바퀴: tool_call과 값 틀 → 처리기 → 현관에 답 글 한 번 → 같은 연결로 tool_result(ok, confirmed). 같은 call_id를 다시 보내면 같은 job_id이고 답 글은 더 나가지 않는다", async () => {
  const w = await world();
  const first = await callTool(w.peer, w.clock.now, w.run, "request_reply", answerArgs(SECRET_TEXT), { inputJobId: w.jobId });
  expect(first.answer).toMatchObject({ outcome: "ok", tool: "request_reply", delivery: "confirmed" });
  expect(typeof first.answer.job_id).toBe("string");
  expect(replySends(w.sup.front)).toBe(1);
  // 같은 호출 ID의 새 봉투(실행기가 같은 연결로 다시 보냄): 장부의 호출 키로 같은 작업을 묻고(job_lookup) 새로 싣지 않는다.
  w.sup.front.respond.lookup = () => CONFIRMED;
  const again = await callTool(w.peer, w.clock.now, w.run, "request_reply", answerArgs(SECRET_TEXT), { inputJobId: w.jobId, callId: first.callId });
  expect(again.answer).toEqual(first.answer);
  expect(replySends(w.sup.front)).toBe(1);
  expect(lookups(w.sup.front)).toBe(1);
  expect(w.peer.closed()).toBe(false);
  expect(leaks(w.sup)).toBe(0);
});

// 다음 현관 입력을 세션 입력 송신기로 세션 실행기에 보내고 그 전달의 input_id를 낸다. 영수증은 아직 없다.
type World = Awaited<ReturnType<typeof world>>;
async function deliver(w: World, jobId: string): Promise<string> {
  const from = w.peer.envelopes.length;
  expect(await w.sup.inputs.tick({ executorId: SESSION_EXECUTOR })).toMatchObject({ kind: "sent", inputJobId: jobId });
  const sent = () => w.peer.envelopes.slice(from).find((e) => e.header.action === "session_input" && e.body.input_job_id === jobId);
  await until(() => sent() !== undefined, "session_input");
  return sent()!.body.input_id as string;
}
async function delivered(w: World, text: string) {
  const jobId = submit(w.sup, w.clock.now, text);
  w.sup.texts.set(jobId, text);
  return { jobId, inputId: await deliver(w, jobId) };
}
function sendReceipt(w: World, inputId: string, refusal: "busy" | null = null): void {
  const body = { receipt_id: id(), run_id: w.run.runId, input_id: inputId, outcome: refusal === null ? ("inserted" as const) : ("refused" as const), refusal, decided_at: w.clock.now };
  w.peer.send(
    sealSessionEnvelope(
      { sender: SESSION_EXECUTOR, recipient: "supervisor", action: "receipt_input", request_id: id(), stop_generation: GEN, run_generation: w.run.runGeneration, issued_at: w.clock.now, nonce: nonce(), body },
      sessionKeys.privateKey,
    ),
  );
}
const matched = (sup: Supervisor) => sup.notes.filter((n) => n.kind === "value" && n.outcome === "matched").length;
const reply = (w: World, jobId: string) => callTool(w.peer, w.clock.now, w.run, "request_reply", answerArgs(SECRET_TEXT), { inputJobId: jobId });
const NOT_OWN = { outcome: "refused", tool: "request_reply", reason: "not_own_input", field: null };

test("영수증보다 먼저 온 답: 보낸 입력의 답 호출은 inserted 영수증을 기다렸다가 그 입력에 한 번 나간다", async () => {
  const w = await world();
  const b = await delivered(w, "input-b");
  const before = matched(w.sup);
  const call = reply(w, b.jobId);
  await until(() => matched(w.sup) > before, "값 짝짓기");
  expect(replySends(w.sup.front)).toBe(0);
  sendReceipt(w, b.inputId);
  expect((await call).answer).toMatchObject({ outcome: "ok", delivery: "confirmed" });
  expect(w.sup.front.sent.filter((e) => e.header.action === "reply_candidate").map((e) => (e.body as { input_job_id: string }).input_job_id)).toEqual([b.jobId]);
  expect(w.sup.waits.map((t) => [t.ms, t.cancelled])).toEqual([[RECEIPT_WAIT_MS, true]]);
  expect(leaks(w.sup)).toBe(0);
});

test("영수증이 거절이면 기다리던 답은 not_own_input이고, 같은 입력이 다시 들어가도 그 답은 나가지 않아 답이 겹치지 않는다", async () => {
  const w = await world();
  const b = await delivered(w, "input-b");
  const call = reply(w, b.jobId);
  await until(() => w.sup.waits.length === 1, "영수증 기다림");
  sendReceipt(w, b.inputId, "busy");
  expect((await call).answer).toEqual(NOT_OWN);
  // 거절을 받고 다시 보내기 전의 호출은 기다릴 전달이 없어 바로 거절된다.
  expect((await reply(w, b.jobId)).answer).toEqual(NOT_OWN);
  expect(w.sup.waits).toHaveLength(1);
  w.clock.now += BUSY_REST_FIRST_MS;
  const again = await deliver(w, b.jobId);
  sendReceipt(w, again);
  expect((await reply(w, b.jobId)).answer).toMatchObject({ outcome: "ok" });
  expect(replySends(w.sup.front)).toBe(1);
});

test("영수증이 상한까지 오지 않으면 not_own_input이고, 늦은 영수증이 와도 그 답은 나가지 않는다", async () => {
  const w = await world();
  const b = await delivered(w, "input-b");
  const call = reply(w, b.jobId);
  await until(() => w.sup.waits.length === 1, "영수증 기다림");
  w.sup.waits[0]!.fire();
  expect((await call).answer).toEqual(NOT_OWN);
  sendReceipt(w, b.inputId);
  expect((await reply(w, b.jobId)).answer).toMatchObject({ outcome: "ok" });
  expect(replySends(w.sup.front)).toBe(1);
});

test("영수증을 기다리는 전달이 있어도 다른 입력의 답은 기다리지 않는다: 보내지 않은 입력·모르는 입력·앞 입력은 바로 not_own_input이다", async () => {
  const w = await world();
  const b = await delivered(w, "input-b");
  sendReceipt(w, b.inputId);
  expect((await reply(w, b.jobId)).answer).toMatchObject({ outcome: "ok" });
  const c = await delivered(w, "input-c");
  const unsent = submit(w.sup, w.clock.now, "input-d");
  const waits = w.sup.waits.length;
  for (const jobId of [unsent, id(), w.jobId]) expect((await reply(w, jobId)).answer).toEqual(NOT_OWN);
  expect(w.sup.waits).toHaveLength(waits);
  expect(replySends(w.sup.front)).toBe(1);
  // 대조: 같은 때 보낸 입력의 답은 기다린다.
  const call = reply(w, c.jobId);
  await until(() => w.sup.waits.length === waits + 1, "영수증 기다림");
  sendReceipt(w, c.inputId);
  expect((await call).answer).toMatchObject({ outcome: "ok" });
});

for (const [when, change, reason] of [
  ["입력이 취소됨", (w: World, jobId: string) => must(w.sup.ledger.applyFrontDoorCancel({ sender: "front-door", jobId: id(), requestDigest: digest("cancel"), inputJobId: jobId, now: w.clock.now })), "input_closed"],
  ["정지됨", (w: World) => must(w.sup.ledger.applyStop({ generation: 1, stopped: true, now: w.clock.now })), "stopped"],
  ["세션이 끝남", (w: World) => must(w.sup.ledger.recordStopInstruction({ runId: w.run.runId, requestId: id(), action: "session_stop", stopGeneration: GEN, now: w.clock.now })), "session_retired"],
] as const) {
  test(`영수증을 기다리는 사이 ${when}: 영수증이 와도 ${reason}으로 거절하고 답을 싣지 않는다`, async () => {
    const w = await world();
    const b = await delivered(w, "input-b");
    const call = reply(w, b.jobId);
    await until(() => w.sup.waits.length === 1, "영수증 기다림");
    change(w, b.jobId);
    sendReceipt(w, b.inputId);
    expect((await call).answer).toEqual({ ...NOT_OWN, reason });
    expect(replySends(w.sup.front)).toBe(0);
  });
}

test("영수증을 기다리는 사이 입력이 만료되면 영수증이 와도 input_closed으로 거절하고 답을 싣지 않는다", async () => {
  const w = await world();
  const b = await delivered(w, "input-b");
  // 답 봉투는 앞으로 간 시계로 봉하므로 보낸 때의 시각으로 검증하는 callTool 대신 감독의 기록에서 답의 갈래를 읽는다.
  const call = reply(w, b.jobId).catch(() => {});
  await until(() => w.sup.waits.length === 1, "영수증 기다림");
  w.clock.now += HOUR;
  sendReceipt(w, b.inputId);
  const labels = () => w.sup.notes.flatMap((n) => (n.kind === "answer" ? [n.answer] : []));
  await until(() => labels().length > 0, "답");
  expect(labels()).toEqual(["refused:input_closed"]);
  expect(replySends(w.sup.front)).toBe(0);
  await call;
});

test("거절 꼴: 모르는 도구·처리기가 없는 도구는 unknown_tool, 처리 중 입력 없음·남의 입력은 not_own_input, 값 대조 실패는 value_mismatch, JSON이 아닌 값은 malformed_argument. 어느 것도 현관에 싣지 않고 연결을 닫지 않는다", async () => {
  const w = await world();
  const refusal = (tool: string, reason: string) => ({ outcome: "refused", tool, reason, field: null });
  expect((await callTool(w.peer, w.clock.now, w.run, "no_such_tool", "{}")).answer).toEqual(refusal("no_such_tool", "unknown_tool"));
  expect((await callTool(w.peer, w.clock.now, w.run, "worker_status", JSON.stringify({ ref: id() }))).answer).toEqual(refusal("worker_status", "unknown_tool"));
  expect((await callTool(w.peer, w.clock.now, w.run, "request_reply", answerArgs(SECRET_TEXT))).answer).toEqual(refusal("request_reply", "not_own_input"));
  expect((await callTool(w.peer, w.clock.now, w.run, "request_reply", answerArgs(SECRET_TEXT), { inputJobId: id() })).answer).toEqual(refusal("request_reply", "not_own_input"));
  expect((await callTool(w.peer, w.clock.now, w.run, "request_reply", answerArgs(SECRET_TEXT), { inputJobId: w.jobId, wrongDigest: true })).answer).toEqual(refusal("request_reply", "value_mismatch"));
  expect((await callTool(w.peer, w.clock.now, w.run, "request_reply", "not json", { inputJobId: w.jobId })).answer).toEqual(refusal("request_reply", "malformed_argument"));
  expect(replySends(w.sup.front)).toBe(0);
  expect(w.peer.closed()).toBe(false);
  expect(leaks(w.sup)).toBe(0);
});

test("끝난 실행(session_stop을 적은 세션)의 호출은 처리기에 닿지 않고 session_retired다", async () => {
  const w = await world();
  must(w.sup.ledger.recordStopInstruction({ runId: w.run.runId, requestId: id(), action: "session_stop", stopGeneration: GEN, now: w.clock.now }));
  expect(w.sup.ledger.liveSession()).toEqual({ known: true, value: null });
  const answer = (await callTool(w.peer, w.clock.now, w.run, "request_reply", answerArgs(SECRET_TEXT), { inputJobId: w.jobId })).answer;
  expect(answer).toEqual({ outcome: "refused", tool: "request_reply", reason: "session_retired", field: null });
  expect(replySends(w.sup.front)).toBe(0);
});

test("감독이 다시 떠도 같은 판단: 같은 장부로 새 서버·새 처리기를 띄우고 같은 call_id를 보내면 새 답 글을 싣지 않고 같은 job_id를 묻는다", async () => {
  const w = await world();
  const first = await callTool(w.peer, w.clock.now, w.run, "request_reply", answerArgs(SECRET_TEXT), { inputJobId: w.jobId });
  expect(first.answer).toMatchObject({ outcome: "ok", delivery: "confirmed" });
  await w.sup.close();
  const next = await supervisor(w.path, w.clock, w.backend);
  next.front.respond.lookup = () => CONFIRMED;
  const peer = await connect(next.server.port, sessionLeaf);
  await greet(next, peer, SESSION_EXECUTOR, sessionKeys.privateKey, w.clock.now);
  const again = await callTool(peer, w.clock.now, w.run, "request_reply", answerArgs(SECRET_TEXT), { inputJobId: w.jobId, callId: first.callId });
  expect(again.answer).toEqual(first.answer);
  expect(replySends(next.front)).toBe(0);
  expect(lookups(next.front)).toBe(1);
  expect(leaks(next)).toBe(0);
});

test("다시 내기 루프: 현관이 받고 확정 전(pending)이면 ok·pending으로 답하고, 쉼(박자 주기 × 1) 뒤 같은 job_id를 물어 확정되면 끝난다. 끝 차례는 쉬는 루프를 깨워 끝낸다", async () => {
  const w = await world();
  w.sup.front.respond.effect = () => ({ state: "pending" });
  const first = await callTool(w.peer, w.clock.now, w.run, "request_reply", answerArgs(SECRET_TEXT), { inputJobId: w.jobId });
  expect(first.answer).toMatchObject({ outcome: "ok", delivery: "pending" });
  await until(() => w.sup.timers.length === 1, "첫 쉼");
  expect(w.sup.timers[0]!.ms).toBe(EVERY_MS);
  w.sup.front.respond.lookup = () => ({ state: "pending" });
  w.sup.timers[0]!.fire();
  await until(() => w.sup.timers.length === 2, "둘째 쉼");
  // 두 배씩 는다(상한 MAX_BEATS 박자).
  expect(w.sup.timers[1]!.ms).toBe(EVERY_MS * 2);
  w.sup.front.respond.lookup = () => CONFIRMED;
  w.sup.timers[1]!.fire();
  await until(() => w.sup.notes.some((n) => n.kind === "follow_end"), "루프 끝");
  expect(w.sup.notes.filter((n) => n.kind === "follow_end")).toEqual([{ kind: "follow_end", end: "done", reason: null }]);
  expect(replySends(w.sup.front)).toBe(1);
  expect(lookups(w.sup.front)).toBe(2);
  // 둘째 루프: 확정 전에 끝 차례가 오면 쉼이 false로 끝나 paused_out이다.
  w.sup.front.respond.lookup = () => ({ state: "pending" });
  const jobB = submit(w.sup, w.clock.now, "input-b");
  processing(w.sup, jobB);
  await callTool(w.peer, w.clock.now, w.run, "request_reply", answerArgs(SECRET_TEXT), { inputJobId: jobB });
  await until(() => w.sup.timers.length === 3, "셋째 쉼");
  await w.sup.wiring.stop();
  expect(w.sup.notes.filter((n) => n.kind === "follow_end").at(-1)).toEqual({ kind: "follow_end", end: "paused_out", reason: null });
  expect(leaks(w.sup)).toBe(0);
});

// 세션 실행기가 낸 훅 보고 하나의 봉투와, 그 확인이 온 수.
function turnEnd(w: World, reportId = id(), event = "StopFailure") {
  const body = { report_id: reportId, run_id: w.run.runId, session_id: w.run.runId, prompt_id: id(), event, error: event === "StopFailure" ? "server_error" : null, observed_at: w.clock.now };
  return v1From(SESSION_EXECUTOR, sessionKeys.privateKey, w.clock.now, "report_hook_event", body, w.run.runGeneration);
}
const acked = (peer: Peer, reportId: string) => peer.envelopes.filter((e) => e.header.action === "ack" && (e.body.ids as string[]).includes(reportId)).length;
const turnEndNotes = (sup: Supervisor) => sup.notes.flatMap((n) => (n.kind === "turn_end" ? [n.result] : []));
// 감독이 뜬 때의 봉투로 보지 않을 만큼 시계를 옮긴다.
const settle = (w: World) => void (w.clock.now += limits.CLOCK_SKEW_MS + 1);
// 보고 하나를 보내 감독이 둘 때까지 공통 검증 밖의 장부 읽기와 쓰기를 모두 고장 낸다. 고장은 그 뒤 풀리므로, 닿은 자리가 하나라도 있으면 접수가 닫힌
// 채로 남는다.
async function turnEndOnBrokenDisk(w: World): Promise<void> {
  const seen = turnEndNotes(w.sup).length;
  w.sup.disk.on = true;
  w.peer.send(turnEnd(w));
  await until(() => turnEndNotes(w.sup).length > seen, "보고의 기록");
  w.sup.disk.on = false;
  expect(turnEndNotes(w.sup).slice(seen)).toEqual(["kept"]);
}

test("턴의 끝 보고는 메모리에만 남는다: 보고가 없을 때와 견줘 더한 것은 공통 검증의 장부 읽기뿐이고, 쓰기와 감독이 보내는 봉투는 같다", async () => {
  const run = async (reports: number) => {
    const w = await world();
    settle(w);
    const from = { touched: w.sup.disk.touched.length, sent: w.peer.envelopes.length };
    const reportId = id();
    for (let n = 1; n <= reports; n += 1) {
      w.peer.send(turnEnd(w, reportId));
      await until(() => turnEndNotes(w.sup).length === n, "보고의 기록");
    }
    // 뒤의 답이 닿았으면 그 앞에 보낸 봉투도 모두 닿았다.
    await reply(w, w.jobId);
    const touched = w.sup.disk.touched.slice(from.touched);
    const of = (common: boolean) => touched.filter((t) => t.common === common).map((t) => t.point);
    return { w, reportId, own: of(false), common: of(true), sent: w.peer.envelopes.slice(from.sent).map((e) => e.header.action) };
  };
  const without = await run(0);
  const twice = await run(2);
  expect(without.own.filter((point) => point !== "read").length).toBeGreaterThan(0);
  expect(twice.own).toEqual(without.own);
  expect(twice.sent).toEqual(without.sent);
  expect(twice.common.length).toBeGreaterThan(without.common.length);
  expect(new Set(twice.common)).toEqual(new Set(["read"]));
  const { w, reportId } = twice;
  expect(turnEndNotes(w.sup)).toEqual(["kept", "duplicate"]);
  expect(w.sup.turnEnds.recent(w.run.runId).ends).toMatchObject([{ reportId, executorId: SESSION_EXECUTOR, runId: w.run.runId, runGeneration: w.run.runGeneration, event: "StopFailure", error: "server_error" }]);
});

test("턴의 끝이 아닌 훅 보고(UserPromptSubmit)는 메모리에 두지 않고, 다른 보고처럼 nonce와 함께 장부에 적고 확인한다", async () => {
  const w = await world();
  settle(w);
  const [prompt, stop] = [id(), id()];
  const envelopes = [turnEnd(w, prompt, "UserPromptSubmit"), turnEnd(w, stop, "Stop")];
  for (const envelope of envelopes) w.peer.send(envelope);
  await until(() => acked(w.peer, prompt) === 1 && turnEndNotes(w.sup).length === 1, "확인과 기록");
  expect(w.sup.turnEnds.recent(w.run.runId).ends.map((end) => end.reportId)).toEqual([stop]);
  expect(w.sup.ledger.pendingReports()).toMatchObject({ known: true, value: [{ reportId: prompt, signal: { kind: "hook", event: "UserPromptSubmit" } }] });
  expect(acked(w.peer, stop)).toBe(0);
  const nonces = w.sup.ledger.nonceStore();
  expect(envelopes.map(({ header }) => nonces.consume(SESSION_EXECUTOR, header.nonce, header.expires_at))).toEqual([false, true]);
});

test("턴의 끝 보고를 받는 동안 공통 검증 밖의 장부 읽기와 쓰기가 모두 실패해도 접수가 닫히지 않고, 처리 중인 입력의 답과 다음 입력의 답이 나간다", async () => {
  const w = await world();
  settle(w);
  await turnEndOnBrokenDisk(w);
  expect(w.sup.ledger.intakeOpen()).toBe(true);
  expect((await reply(w, w.jobId)).answer).toMatchObject({ outcome: "ok", delivery: "confirmed" });
  const b = await delivered(w, "input-b");
  const acks = () => w.peer.envelopes.filter((e) => e.header.action === "ack").length;
  const before = acks();
  sendReceipt(w, b.inputId);
  await until(() => acks() > before, "영수증의 확인");
  await turnEndOnBrokenDisk(w);
  expect((await reply(w, b.jobId)).answer).toMatchObject({ outcome: "ok", delivery: "confirmed" });
  expect(replySends(w.sup.front)).toBe(2);
});

test("보관이 한 번 실패한 안내가 다시 내기를 기다리는 사이 턴의 끝 보고가 오고 그때 공통 검증 밖의 장부 읽기와 쓰기가 모두 실패해도 안내는 한 번 나간다", async () => {
  const real = makeBackend();
  let failures = 1;
  const w = await world({ backend: { ...real, putNew: (key, bytes) => (failures-- > 0 ? { status: "unknown" } : real.putNew(key, bytes)) } as typeof real });
  settle(w);
  // 도구는 모른다고 답하고, 감독이 쉰 뒤 스스로 다시 낸다.
  expect((await reply(w, w.jobId)).answer).toMatchObject({ outcome: "unknown" });
  await until(() => w.sup.timers.length === 1, "다시 내기의 쉼");
  expect(replySends(w.sup.front)).toBe(0);
  await turnEndOnBrokenDisk(w);
  w.sup.timers[0]!.fire();
  await until(() => replySends(w.sup.front) > 0, "다시 낸 안내");
  expect(replySends(w.sup.front)).toBe(1);
});

test("턴의 끝 보고를 두다 예외가 나도 연결, 닫기의 증거, 뒤의 영수증과 답, 접수는 그대로다", async () => {
  const w = await world({
    take: () => {
      throw new Error("두기 실패");
    },
  });
  settle(w);
  const evidence = w.sup.lines.evidence.read(SESSION_EXECUTOR);
  const reportId = id();
  w.peer.send(turnEnd(w, reportId));
  await until(() => turnEndNotes(w.sup).length === 1, "실패의 기록");
  expect(turnEndNotes(w.sup)).toEqual(["failed"]);
  expect(w.sup.lines.evidence.read(SESSION_EXECUTOR)).toEqual(evidence);
  expect(evidence).toMatchObject({ known: true, tainted: false });
  const b = await delivered(w, "input-b");
  sendReceipt(w, b.inputId);
  expect((await reply(w, b.jobId)).answer).toMatchObject({ outcome: "ok", delivery: "confirmed" });
  expect(acked(w.peer, reportId)).toBe(0);
  expect(w.peer.closed()).toBe(false);
  expect(w.sup.ledger.intakeOpen()).toBe(true);
});

test("감독이 다시 뜨면 둔 보고가 사라진다. 앞 감독이 받은 봉투가 되풀이되면 두지 않고 연결은 남으며, 새로 봉한 보고는 둔다", async () => {
  const w = await world();
  settle(w);
  const reportId = id();
  const envelope = turnEnd(w, reportId);
  w.peer.send(envelope);
  await until(() => turnEndNotes(w.sup).length === 1, "앞 감독의 기록");
  await w.sup.close();
  const next = await supervisor(w.path, w.clock, w.backend);
  const peer = await connect(next.server.port, sessionLeaf);
  await greet(next, peer, SESSION_EXECUTOR, sessionKeys.privateKey, w.clock.now);
  peer.send(envelope);
  await until(() => turnEndNotes(next).length === 1, "되풀이의 기록");
  settle(w);
  peer.send(turnEnd(w, reportId));
  await until(() => turnEndNotes(next).length === 2, "새 봉투의 기록");
  expect(turnEndNotes(next)).toEqual(["early", "kept"]);
  expect(next.turnEnds.recent(w.run.runId).ends).toHaveLength(1);
  expect(peer.closed()).toBe(false);
});
