// 세션 입력 보내기(session-input.ts). 실제 임시 장부에 세션 박자(session-loop.ts)로 세션을 열어 running으로 올리고, 현관 입력은 장부의
// 현관 적용으로 넣는다. 세션 실행기 연결은 서버의 쓰기 면을 흉내 낸 가짜이고, 넘긴 틀은 실제 세션 디코더와 계약 검증기로 읽는다.
// 기대값은 세션 입출력 판(src/contract/session-io.md의 동작 표와 receipt_input 거절 표), 장부 문서(ledger.md "지금 세션"·처리 위치),
// D-232(원문 사본 없음)에서 정한다.
import { expect, test } from "bun:test";
import { createHash, generateKeyPairSync, getRandomValues } from "node:crypto";
import { readFileSync } from "node:fs";
import { checkValue, type Envelope as SessionEnvelope, type InputRefusal, sealSessionEnvelope, valueMetaOf, verifySessionEnvelope } from "../../../src/contract/session-io/index.ts";
import { type Envelope, executorName, parsePrincipal, sealEnvelope, verifyEnvelope } from "../../../src/contract/v1/index.ts";
import type { FrontDoorInputSubmitInput, Ledger } from "../../../src/ledger/index.ts";
import { SessionInputs } from "../../../src/session/input.ts";
import { type SessionEvent, SessionStore } from "../../../src/session/store.ts";
import { ledgerCandidates } from "../../../src/supervisor/frontdoor/candidates.ts";
import { createFrontDoorOutputs } from "../../../src/supervisor/frontdoor/outputs.ts";
import { publicationFields } from "../../../src/supervisor/frontdoor/publication-output.ts";
import { createPublicationTool } from "../../../src/supervisor/frontdoor/publication-tool.ts";
import { replyContent, replyRequestDigest } from "../../../src/supervisor/frontdoor/reply-candidates.ts";
import { openMemoFiles } from "../../../src/supervisor/memos/files.ts";
import { createMemoKeeper, createMemoSweep, type MemoNote } from "../../../src/supervisor/memos/memos.ts";
import type { SourceReader } from "../../../src/supervisor/frontdoor/sources.ts";
import { createStoreSweeps, SWEEP_EVERY_MS } from "../../../src/supervisor/runtime/store-sweeps.ts";
import { openArtifactStore } from "../../../src/supervisor/scheduler/artifact-store.ts";
import { storeReply } from "../../../src/supervisor/scheduler/result-store.ts";
import { createFileResultBackend } from "../../../src/supervisor/scheduler/result-store-file.ts";
import { BUSY_REST_FIRST_MS, BUSY_REST_MAX_MS, checkSessionIo, createSessionInput, INPUT_RECEIPT_WAIT_MS, type SessionInputNote, type SessionInputPolicy, type SessionInputSender, type SessionInputSource, type SessionInputSourceRead } from "../../../src/supervisor/dispatch/session-input.ts";
import { DAILY_ROTATION, rotationBoundaryAt, type SessionLoopPolicy, type SessionLoopPorts, sessionTick } from "../../../src/supervisor/dispatch/session-loop.ts";
import type { SendEnd, WriteFrameOptions, WriteFrameResult } from "../../../src/supervisor/transport/server.ts";
import { createSessionFrameDecoder } from "../../../src/transport/framing.ts";
import { MemoryNonces } from "../../contract/support.ts";
import { diagnosis, readKept, result as diagnosed } from "../memos/memo-world.ts";
import { digest, id, must, NOW, open, ready, ruleCheckInput, SESSION_EXECUTOR, takeoverInput, tempDir, tempPath, WORKER_EXECUTOR, worker } from "../../ledger/helpers.ts";

// 원문 표본. 이름·UUID·digest 어디에도 나올 수 없는 꼴이다. 새는지는 불리언으로만 단언한다(실패 진단문에 표본이 실리지 않게).
const SAMPLE = "INPUT-ZQ8V-M3KT-W7RD-C5HX";
const HOUR = 3_600_000;
const supervisorKeys = generateKeyPairSync("ed25519");
const executorKeys = generateKeyPairSync("ed25519");
const POLICY: SessionInputPolicy = { executorId: SESSION_EXECUTOR };
const LOOP_POLICY: SessionLoopPolicy = { executorId: SESSION_EXECUTOR, account: { account: "acct-a", method: "subscription" }, policyRevision: "policy-1", deadlineMs: 600_000 };
const CREDENTIAL = { account: "acct-a", method: "subscription", revision: "cred-3", digest: digest("cred") };

const forms = (text: string) => [text, Buffer.from(text).toString("hex"), Buffer.from(text).toString("base64"), Buffer.from(text).toString("base64url")];
const leaks = (value: unknown, sample = SAMPLE): boolean => {
  const text = JSON.stringify(value, (_k, v: unknown) => (ArrayBuffer.isView(v) ? Buffer.from(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)).toString("latin1") : v)) ?? "";
  return forms(sample).some((form) => text.includes(form));
};

interface Handed {
  readonly connection: number;
  readonly copy: Uint8Array;
  readonly frame: Uint8Array;
  readonly settled: (end: SendEnd) => void;
}

function world(path = tempPath()) {
  // unreadable이면 잊음을 묻는 읽기만 실패한다. 실제 장부의 읽기 안에서 던져, 그 실패가 장부와 접수에 남기는 것까지 드러난다.
  const state = { now: NOW, unreadable: false };
  let asking = false;
  const faults = {
    at(point: string) {
      if (point === "read" && asking && state.unreadable) throw new Error("읽기 오류");
    },
  };
  const ledger: Ledger = ready(open(path, { clock: () => state.now, faults }));
  const sessionSource = ledger.sessionSource.bind(ledger);
  ledger.sessionSource = (query) => {
    asking = true;
    try {
      return sessionSource(query);
    } finally {
      asking = false;
    }
  };
  const sentV1: Envelope[] = [];
  const loopPorts: SessionLoopPorts = {
    ledger,
    intake: { intakeOpen: () => ledger.intakeOpen(), stopGeneration: () => 0 },
    connections: {
      candidates: () => ({
        known: true,
        value: [{ connection: 1, target: "session", principal: parsePrincipal(SESSION_EXECUTOR)!, keyId: "k", hello: { profile_revision: "profile-1", policy_revision: "policy-1" } }],
      }),
    },
    credentials: { reference: async () => ({ known: true, credential: CREDENTIAL }) },
    random: { bytes: (n) => getRandomValues(new Uint8Array(n)) },
    signer: { seal: (input) => sealEnvelope(input, supervisorKeys.privateKey) },
    sink: { send: async (envelope) => (sentV1.push(envelope), "sent") },
    unsettled: (runId, now) => built.sender.unsettled(runId, now),
  };
  const wire = {
    connection: 1 as number | null,
    handed: [] as Handed[],
    refusals: [] as string[],
    // 쓰기 직전(lastCheck 앞)에 부를 함수. 원문 읽기 await 뒤의 변화를 흉내 낸다.
    beforeCheck: null as (() => void) | null,
    // lastCheck가 쓴다고 답한 뒤 finalCheck 앞에 부를 함수. 서버가 인정을 다시 보는 사이의 변화를 흉내 낸다.
    beforeFinal: null as (() => void) | null,
    recognized: (principal: string) => (principal === SESSION_EXECUTOR ? wire.connection : null),
    writeFrame(connection: number, principal: string, frame: Uint8Array, options: WriteFrameOptions): WriteFrameResult {
      if (principal !== SESSION_EXECUTOR || connection !== wire.connection) return { kind: "not_written", reason: "not_recognized" };
      wire.beforeCheck?.();
      const last = options.lastCheck();
      if (last === null) wire.beforeFinal?.();
      const verdict = last ?? options.finalCheck?.() ?? null;
      if (verdict !== null) {
        wire.refusals.push(verdict);
        return { kind: "not_written", reason: "refused", refusal: verdict };
      }
      wire.handed.push({ connection, copy: frame.slice(), frame, settled: options.settled });
      return { kind: "written" };
    },
  };
  const lent: Uint8Array[] = [];
  const reads: string[] = [];
  const sources = new Map<string, string>();
  let sourceHook: (() => unknown) | null = null;
  const notes: SessionInputNote[] = [];
  const intake = { open: true, generation: 0 as number | null };
  // 넘긴 말을 받는 쪽. 시험이 바꿔 끼운다.
  const after = { handed: (_: unknown): void => {}, served: (_: string): boolean => false };
  const make = () =>
    createSessionInput({
      ledger,
      gate: { stopGeneration: () => intake.generation, intakeOpen: () => intake.open && ledger.intakeOpen() },
      source: {
        async read(inputJobId: string): Promise<SessionInputSourceRead> {
          reads.push(inputJobId);
          await sourceHook?.();
          const text = sources.get(inputJobId);
          if (text === undefined) return { kind: "no_source" };
          const bytes = new TextEncoder().encode(text);
          lent.push(bytes);
          return { kind: "complete", bytes };
        },
      },
      signer: { seal: (input) => sealSessionEnvelope(input, supervisorKeys.privateKey) },
      ackSigner: { seal: (input) => sealEnvelope(input, supervisorKeys.privateKey) },
      wire,
      clock: { now: () => state.now },
      random: { bytes: (n) => getRandomValues(new Uint8Array(n)) },
      observe: (note) => notes.push(note),
      handed: (word) => after.handed(word),
      served: (runId) => after.served(runId),
    });
  const built = {
    after,
    path,
    state,
    ledger,
    sentV1,
    wire,
    lent,
    reads,
    notes,
    intake,
    sender: make(),
    make,
    sourceHook: (hook: (() => unknown) | null) => (sourceHook = hook),
    sources: (jobId: string, text: string) => void sources.set(jobId, text),
    loop: () => sessionTick(loopPorts, LOOP_POLICY, state.now),
    // 현관이 확정한 입력 한 건(원문 digest를 장부에 적는다). 원문은 원문 요청기 흉내가 준다.
    submit(text = SAMPLE, over: Partial<FrontDoorInputSubmitInput> = {}) {
      const jobId = id();
      const sourceDigest = createHash("sha256").update(text).digest("hex");
      must(
        ledger.applyFrontDoorInput({
          sender: "front-door",
          jobId,
          requestDigest: digest(`input_submit ${jobId}`),
          stopGeneration: 0,
          source: "admin",
          sourceRef: { ref: `source-store/${id()}`, digest: sourceDigest, expiresAt: state.now + HOUR },
          now: state.now,
          ...over,
        }),
      );
      sources.set(jobId, text);
      return jobId;
    },
  };
  return built;
}
type World = ReturnType<typeof world>;

// 원문 요청기 포트의 꼴이 실제 요청기와 갈라지면 타입 검사(bun run check)가 여기서 실패한다.
export const realReaderFits = (reader: SourceReader): SessionInputSource => reader;

// 규칙 확인으로 첫 세션을 열고 세션 실행기의 접수·시작 영수증으로 running까지 올린다.
async function runningSession(w: World, marker = digest(`marker:${id()}`), permit = id()) {
  must(w.ledger.applyRuleCheck(ruleCheckInput(marker, permit), { sender: SESSION_EXECUTOR }));
  expect(await w.loop()).toMatchObject({ kind: "started", start: { kind: "sent" } });
  const start = w.sentV1.at(-1)!;
  const runId = (start.body as { run_id: string }).run_id;
  const runGeneration = start.header.run_generation as number;
  const from = { sender: SESSION_EXECUTOR, runGeneration };
  const requestId = start.header.request_id as string;
  must(w.ledger.applyReceipt({ action: "receipt_accepted", instruction: "session_start", receiptId: id(), runId, instructionRequestId: requestId, bodyDigest: digest(`acc:${runId}`), now: w.state.now }, from));
  expect(w.ledger.liveSession()).toMatchObject({ known: true, value: { runId } });
  return { runId, runGeneration, requestId, from };
}
function makeRunning(w: World, s: { runId: string; requestId: string; from: { sender: string; runGeneration: number } }) {
  must(w.ledger.applyReceipt({ action: "receipt_started", receiptId: id(), runId: s.runId, instructionRequestId: s.requestId, bodyDigest: digest(`started:${s.runId}`), now: w.state.now }, s.from));
  expect(w.ledger.getRun(s.runId)).toMatchObject({ known: true, value: { state: "running" } });
}
async function running(w: World) {
  const s = await runningSession(w);
  makeRunning(w, s);
  return s;
}

// 정지를 적은 세션을 다음 세대가 인수해 새 세션을 running까지 올린다.
async function nextRunning(w: World, previous: { runId: string; from: { sender: string; runGeneration: number } }) {
  const marker = digest(`marker:${id()}`);
  const permit = id();
  must(w.ledger.applyReceipt(takeoverInput(previous.runId, marker, permit), previous.from));
  const s = await runningSession(w, marker, permit);
  makeRunning(w, s);
  return s;
}
const stopSession = (w: World, runId: string) =>
  must(w.ledger.recordStopInstruction({ runId, requestId: id(), action: "session_stop", stopGeneration: 0, now: w.state.now, reason: "session_broken" }));
const forgetSource = (w: World, ref: string) => {
  const jobId = id();
  must(w.ledger.applyFrontDoorForget({ sender: "front-door", jobId, requestDigest: digest(`forget ${jobId}`), sourceRef: ref, now: w.state.now }));
};
// 참조를 아는 입력 한 건.
function said(w: World, text: string, left = HOUR) {
  const ref = `source-store/${id()}`;
  const jobId = w.submit(text, { sourceRef: { ref, digest: createHash("sha256").update(text).digest("hex"), expiresAt: w.state.now + left } });
  return { jobId, ref };
}
const resultEnded = (w: World, requestId: string) => {
  const read = w.ledger.inputSource({ requestId, now: w.state.now, scope: "result" });
  return read.known && read.value !== null ? read.value.ended : read;
};

// 그 말에 대화 도구의 답 글 하나를 등록한다. 돌려주는 함수는 현관이 그 글의 첫 조각을 물었을 때의 답과 보존 목록의 닫힘이다.
function replyTo(w: World, inputJobId: string) {
  const made = createFileResultBackend({ dir: tempDir(), maxRecordBytes: 64 * 1024 });
  if (made.status !== "ok") throw new Error("backend");
  const body = replyContent("뒷말의 답") as Uint8Array;
  const candidateDigest = createHash("sha256").update(body).digest("hex");
  const source = w.ledger.inputSource({ requestId: inputJobId, now: w.state.now, scope: "input" });
  const epoch = w.ledger.runEpoch();
  if (!source.known || source.value === null || !epoch.known) throw new Error("입력이나 실행 세대를 읽지 못함");
  const { expiresAt } = source.value;
  const jobId = id();
  const stored = storeReply(made.backend, { outputJobId: jobId, inputJobId, digest: candidateDigest, body, now: w.state.now, expiresAt });
  if (stored.status !== "stored") throw new Error(stored.status);
  const generations = { stopGeneration: 0, executionGeneration: epoch.value };
  must(
    w.ledger.recordFrontDoorOutput({
      recipient: "front-door",
      jobId,
      action: "reply_candidate",
      requestDigest: replyRequestDigest({ inputJobId, candidateDigest, jobId, ...generations })!,
      candidateDigest,
      ...generations,
      publication: null,
      now: w.state.now,
      selfCandidate: { inputJobId, storedRef: stored.ref, expiresAt, producerKind: "tool", dedupeKey: id() },
    }),
  );
  const candidates = ledgerCandidates({ ledger: w.ledger, backend: made.backend, gate: { intakeOpen: () => true, stopGeneration: () => 0 }, now: () => w.state.now });
  return () => candidates.piece(candidateDigest, 0)?.state;
}

const pendingIds = (w: World) => {
  const view = w.ledger.queueView();
  if (!view.known) throw new Error("대기열을 읽지 못함");
  return view.value.inputs.pending.map((p) => p.requestId);
};

// 가짜 세션 실행기: 넘긴 틀을 실제 세션 디코더(자격 틀도 받는 쪽)로 읽고 봉투를 계약 검증기로 검증한다.
async function executorReads(w: World, from = 0) {
  const decoder = createSessionFrameDecoder({ credential: true });
  const out: { envelope: { raw: unknown; action: string; body: Record<string, unknown>; header: Record<string, unknown> }[]; values: { id: string; digest: string; value: Uint8Array }[] } = { envelope: [], values: [] };
  for (const h of w.wire.handed.slice(from)) {
    const step = decoder.push(h.copy);
    expect(step.rejected).toBeNull();
    for (const frame of step.frames) {
      if (frame.kind === "value") out.values.push(frame.value);
      else if (frame.kind === "envelope") {
        const raw = frame.envelope.value as { header: Record<string, unknown>; body: Record<string, unknown> };
        out.envelope.push({ raw, action: raw.header.action as string, body: raw.body, header: raw.header });
      }
    }
  }
  return out;
}

const verifyCtx = (w: World, recipient: string, key: "supervisor" | "executor", nonces = new MemoryNonces()) => ({
  now: w.state.now,
  expectedRecipient: recipient,
  publicKeyFor: (sender: string) => (key === "supervisor" ? (sender === "supervisor" ? supervisorKeys.publicKey : undefined) : sender === SESSION_EXECUTOR || sender === WORKER_EXECUTOR ? executorKeys.publicKey : undefined),
  stopGeneration: 0,
  stopSyncChallenge: null,
  runGeneration: (runId: string) => {
    const run = w.ledger.getRun(runId);
    return run.known && run.value !== null ? run.value.runGeneration : undefined;
  },
  nonces,
});

// 세션 실행기가 낼 receipt_input을 봉하고 감독의 판 고르기·검증(checkSessionIo)을 지나게 한다.
async function receipt(w: World, s: { runId: string; runGeneration: number }, inputId: string, outcome: "inserted" | InputRefusal, over: { receiptId?: string; runId?: string } = {}) {
  const envelope = sealSessionEnvelope(
    {
      sender: SESSION_EXECUTOR,
      recipient: "supervisor",
      action: "receipt_input",
      request_id: id(),
      stop_generation: 0,
      run_generation: s.runGeneration,
      issued_at: w.state.now,
      nonce: Buffer.from(getRandomValues(new Uint8Array(16))).toString("hex"),
      body: { receipt_id: over.receiptId ?? id(), run_id: over.runId ?? s.runId, input_id: inputId, outcome: outcome === "inserted" ? "inserted" : "refused", refusal: outcome === "inserted" ? null : outcome, decided_at: w.state.now },
    },
    executorKeys.privateKey,
  );
  const checked = await checkSessionIo(envelope, SESSION_EXECUTOR, verifyCtx(w, "supervisor", "executor"));
  if (checked.kind !== "verified") throw new Error(`receipt_input 검증 실패: ${checked.kind}`);
  return w.sender.onReceipt(w.wire.connection ?? 1, checked.verified);
}

const inputIdOf = (result: Awaited<ReturnType<World["sender"]["tick"]>>) => {
  if (result.kind !== "sent") throw new Error(`보내지 않음: ${result.kind}`);
  return result.inputId;
};

test("세션 정책이 null이면 어떤 포트도 읽지 않고 쓰지 않는다", async () => {
  const touched: string[] = [];
  const trap = new Proxy({}, { get: (_t, key) => (touched.push(String(key)), () => { throw new Error("닿음"); }) });
  const sender = createSessionInput({ ledger: trap as never, gate: trap as never, source: trap as never, signer: trap as never, ackSigner: trap as never, wire: trap as never, clock: trap as never, random: trap as never, observe: () => touched.push("observe") });
  expect(await sender.tick(null)).toEqual({ kind: "skipped", reason: "no_session_target" });
  expect(touched).toEqual([]);
});

test("running인 지금 세션에 첫 대기 입력을 session_input 메타와 값 틀로 보낸다. 메타에는 원문이 없고 값 틀은 메타와 맞는다", async () => {
  const w = world();
  const s = await running(w);
  const jobId = w.submit();
  // 기록 출구(console)를 붙잡아 원문 정확 일치가 0건인지 본다.
  const logged: string[] = [];
  const methods = ["log", "info", "warn", "error", "debug"] as const;
  const saved = methods.map((m) => console[m]);
  for (const m of methods) console[m] = (...args: unknown[]) => void logged.push(args.map((a) => (typeof a === "string" ? a : Bun.inspect(a))).join(" "));
  let result: Awaited<ReturnType<World["sender"]["tick"]>>;
  try {
    result = await w.sender.tick(POLICY);
    await receipt(w, s, result.kind === "sent" ? result.inputId : id(), "busy");
  } finally {
    methods.forEach((m, i) => (console[m] = saved[i]!));
  }
  expect(logged.filter((line) => leaks(line)).length).toBe(0);
  expect(result).toMatchObject({ kind: "sent", inputJobId: jobId, runId: s.runId });
  const got = await executorReads(w);
  expect(got.envelope.map((e) => e.action)).toEqual(["session_input", "ack"]);
  const meta = got.envelope[0]!;
  // 세션 실행기 쪽 계약 검증을 지난다: 받는 쪽 이름·정지 세대·실행 세대(장부의 그 실행)·서명.
  const verified = await verifySessionEnvelope(meta.raw, verifyCtx(w, SESSION_EXECUTOR, "supervisor"));
  expect(verified.ok).toBe(true);
  expect(meta.header.run_generation).toBe(s.runGeneration);
  const expected = createHash("sha256").update(SAMPLE).digest("hex");
  expect(meta.body).toEqual({ run_id: s.runId, input_id: inputIdOf(result), input_job_id: jobId, value_digest: expected, value_length: SAMPLE.length, expires_at: NOW + HOUR });
  expect(got.values).toHaveLength(1);
  expect(checkValue(valueMetaOf("session_input", meta.body as never), got.values[0]!)).toEqual({ ok: true });
  // 원문은 값 틀에만 있다: 메타 틀의 바이트·결과·기록에 어느 표기로도 없다.
  expect(leaks(Buffer.from(w.wire.handed[0]!.copy).toString("latin1"))).toBe(false);
  expect(leaks(result)).toBe(false);
  expect(leaks(w.notes)).toBe(false);
  expect(Buffer.from(w.wire.handed[1]!.copy).toString("latin1").includes(SAMPLE)).toBe(true);
  // 값 틀과 빌린 원문은 settled 뒤에 0으로 채운다.
  expect(w.lent[0]!.some((b) => b !== 0)).toBe(true);
  w.wire.handed[1]!.settled("flushed");
  expect(w.lent[0]!.every((b) => b === 0)).toBe(true);
  expect(w.wire.handed[1]!.frame.every((b) => b === 0)).toBe(true);
});

test("말의 두 틀을 넘긴 뒤에만 그 말과 세션을 알린다. 받는 쪽이 던져도 보낸 것이고 다음 말까지 그대로 간다", async () => {
  const w = world();
  const s = await running(w);
  const told: unknown[] = [];
  w.after.handed = (word) => {
    told.push([word, w.wire.handed.length]);
    throw new Error("뒤따르는 일의 실패");
  };
  const [first, second] = [w.submit(), w.submit("둘째 말")];
  w.wire.beforeCheck = () => void (w.intake.open = false);
  expect((await w.sender.tick(POLICY)).kind).toBe("not_sent");
  expect(told).toEqual([]);
  w.wire.beforeCheck = null;
  w.intake.open = true;
  const sent = await w.sender.tick(POLICY);
  await receipt(w, s, inputIdOf(sent), "inserted");
  const [before, next] = [w.wire.handed.length, await w.sender.tick(POLICY)];
  expect([sent, next]).toMatchObject([{ kind: "sent", inputJobId: first }, { kind: "sent", inputJobId: second }]);
  const live = w.ledger.liveSession();
  if (!live.known || live.value === null) throw new Error("세션 없음");
  const session = { id: live.value.sessionId, generation: live.value.generation };
  expect(told).toEqual([[{ session, inputJobId: first }, 2], [{ session, inputJobId: second }, before + 2]]);
});

test("inserted 영수증은 장부의 처리 위치를 그 입력까지 올리고 ack한다. 같은 영수증을 다시 받아도 같고, 다음 tick은 다음 입력을 보낸다", async () => {
  const w = world();
  const s = await running(w);
  const first = w.submit();
  const second = w.submit("second input body");
  const inputId = inputIdOf(await w.sender.tick(POLICY));
  // 답을 기다리는 동안은 다음 입력을 보내지 않는다(한 번에 한 건).
  expect(await w.sender.tick(POLICY)).toEqual({ kind: "skipped", reason: "awaiting_receipt" });
  const receiptId = id();
  expect(await receipt(w, s, inputId, "inserted", { receiptId })).toEqual({ kind: "applied", inputJobId: first, processedSeq: 1, ack: "written" });
  expect(pendingIds(w)).toEqual([second]);
  // ack는 v1 ack이고 그 영수증 ID를 싣는다. 세션 실행기 쪽 v1 검증을 지난다.
  const handedBefore = w.wire.handed.length;
  const ackFrame = await executorReads(w, handedBefore - 1);
  expect(ackFrame.envelope.map((e) => [e.action, e.body])).toEqual([["ack", { ids: [receiptId] }]]);
  expect((await verifyEnvelope(ackFrame.envelope[0]!.raw, { ...verifyCtx(w, SESSION_EXECUTOR, "supervisor"), runGeneration: () => undefined })).ok).toBe(true);
  // 재전송된 같은 영수증: 반영한 전달은 기억하지 않으므로 장부에 다시 적지 않고 ack만 한다.
  const acked = w.wire.handed.length;
  expect(await receipt(w, s, inputId, "inserted", { receiptId })).toEqual({ kind: "ignored", reason: "unknown_input" });
  expect((await executorReads(w, acked)).envelope.map((e) => [e.action, e.body])).toEqual([["ack", { ids: [receiptId] }]]);
  expect(pendingIds(w)).toEqual([second]);
  expect(await w.sender.tick(POLICY)).toMatchObject({ kind: "sent", inputJobId: second });
});

for (const refusal of ["busy", "value_missing", "value_mismatch"] as const) {
  test(`${refusal} 거절은 같은 입력을 새 input_id의 새 전달로 다시 보낸다`, async () => {
    const w = world();
    const s = await running(w);
    const jobId = w.submit();
    const firstId = inputIdOf(await w.sender.tick(POLICY));
    expect(await receipt(w, s, firstId, refusal)).toMatchObject({ kind: "refused", refusal, resend: true, ack: "written" });
    expect(pendingIds(w)).toEqual([jobId]);
    // busy만 쉬고, 나머지 둘은 바로 다음 tick에 다시 보낸다.
    if (refusal === "busy") w.state.now += BUSY_REST_FIRST_MS;
    const again = await w.sender.tick(POLICY);
    expect(again).toMatchObject({ kind: "sent", inputJobId: jobId });
    expect(inputIdOf(again)).not.toBe(firstId);
    const got = await executorReads(w);
    const metas = got.envelope.filter((e) => e.action === "session_input");
    expect(metas.map((e) => e.body.input_job_id)).toEqual([jobId, jobId]);
    expect(got.values.map((v) => v.id)).toEqual([firstId, inputIdOf(again)]);
  });
}

// 운영 박자(1초)로 턴 하나를 지난다. 턴이 도는 동안의 답은 busy, 끝난 뒤의 답은 inserted다. 낸 값은 보낸 시각(턴의 시작부터)이고 마지막이 들어간 전달이다.
async function throughTurn(w: World, s: { runId: string; runGeneration: number }, turnMs: number): Promise<number[]> {
  const start = w.state.now;
  const at: number[] = [];
  for (;;) {
    const result = await w.sender.tick(POLICY);
    if (result.kind === "sent") {
      const elapsed = w.state.now - start;
      at.push(elapsed);
      await receipt(w, s, result.inputId, elapsed < turnMs ? "busy" : "inserted");
      if (elapsed >= turnMs) return at;
    } else expect(result).toEqual({ kind: "skipped", reason: "session_busy" });
    w.state.now += 1_000;
  }
}

test("busy가 이어지면 다시 보내기의 쉼이 늘다가 5초에서 멈추고, 턴이 끝나면 기다리던 입력이 5초 안에 한 번 들어간다", async () => {
  const w = world();
  const s = await running(w);
  w.submit();
  const at = await throughTurn(w, s, 750_000);
  const gaps = at.slice(1).map((time, i) => time - at[i]!);
  expect(gaps).toEqual([...gaps].sort((a, b) => a - b));
  expect([gaps[0], gaps.at(-1)]).toEqual([1_000, 5_000]);
  expect(at.length).toBeLessThan(160);
  expect(at.at(-1)! - 750_000).toBeLessThanOrEqual(5_000);
  expect(pendingIds(w)).toEqual([]);
  // 쉬는 동안에는 현관에 원문을 묻지 않는다.
  expect(w.reads.length).toBe(at.length);
  // 다음 입력은 앞 입력의 쉼을 물려받지 않는다.
  const next = w.submit("next input body");
  expect(await w.sender.tick(POLICY)).toMatchObject({ kind: "sent", inputJobId: next });
});

// 쉼이 상한까지 자란 직후로 만든다: 지금부터 BUSY_REST_MAX_MS 동안 같은 전달은 나가지 않는다.
async function resting(w: World) {
  const s = await running(w);
  const jobId = w.submit();
  for (let i = 0; i < 6; i += 1) {
    await receipt(w, s, inputIdOf(await w.sender.tick(POLICY)), "busy");
    if (i < 5) w.state.now += BUSY_REST_MAX_MS;
  }
  w.state.now += BUSY_REST_MAX_MS - 1;
  expect(await w.sender.tick(POLICY)).toEqual({ kind: "skipped", reason: "session_busy" });
  return { ...s, jobId };
}

test("쉬는 동안 입력이 취소되면 그 입력은 다시 나가지 않고 다음 입력이 바로 나간다. 접수가 닫히면 쉼이 끝나도 보내지 않는다", async () => {
  const w = world();
  const s = await resting(w);
  const next = w.submit("next input body");
  must(w.ledger.cancelInput(s.jobId, w.state.now));
  w.intake.open = false;
  w.state.now += 1;
  expect(await w.sender.tick(POLICY)).toEqual({ kind: "skipped", reason: "intake_closed" });
  w.intake.open = true;
  w.state.now -= 1;
  expect(await w.sender.tick(POLICY)).toMatchObject({ kind: "sent", inputJobId: next });
});

test("쉬는 동안 입력이 만료되면 쉼이 끝나도 보내지 않는다", async () => {
  const w = world();
  await resting(w);
  const handed = w.wire.handed.length;
  w.state.now = NOW + HOUR;
  expect(await w.sender.tick(POLICY)).toEqual({ kind: "skipped", reason: "no_pending_input" });
  expect(w.wire.handed.length).toBe(handed);
});

test("쉼은 새 연결, 다시 뜬 감독, 새 세션으로 넘어가지 않는다: 같은 입력을 바로 한 번 보내고 답을 기다린다", async () => {
  const reconnected = world();
  const a = await resting(reconnected);
  reconnected.wire.connection = 2;
  expect(await reconnected.sender.tick(POLICY)).toMatchObject({ kind: "sent", inputJobId: a.jobId });
  expect(await reconnected.sender.tick(POLICY)).toEqual({ kind: "skipped", reason: "awaiting_receipt" });

  const restarted = world();
  const b = await resting(restarted);
  restarted.sender = restarted.make();
  expect(await restarted.sender.tick(POLICY)).toMatchObject({ kind: "sent", inputJobId: b.jobId });
  expect(await restarted.sender.tick(POLICY)).toEqual({ kind: "skipped", reason: "awaiting_receipt" });

  const replaced = world();
  const c = await resting(replaced);
  // 장부가 보는 지금 세션만 새 실행으로 바꾼다. 쉼을 정하는 것은 실행 ID다.
  const other = id();
  const { liveSession, getRun } = { liveSession: replaced.ledger.liveSession.bind(replaced.ledger), getRun: replaced.ledger.getRun.bind(replaced.ledger) };
  replaced.ledger.liveSession = () => {
    const live = liveSession();
    return live.known && live.value !== null ? { known: true, value: { ...live.value, runId: other } } : live;
  };
  replaced.ledger.getRun = (runId) => getRun(runId === other ? c.runId : runId);
  replaced.ledger.sessionSource = () => ({ known: true, value: { expiresAt: null, forgotten: false } });
  expect(await replaced.sender.tick(POLICY)).toMatchObject({ kind: "sent", inputJobId: c.jobId, runId: other });
  expect(await replaced.sender.tick(POLICY)).toEqual({ kind: "skipped", reason: "awaiting_receipt" });
});

test("답이 늦어 다시 보낸 뒤 앞 전달의 inserted가 오면 다음 입력을 바로 보내고, 뒤 전달의 늦은 영수증은 장부를 바꾸지 않는다", async () => {
  const w = world();
  const s = await running(w);
  w.submit();
  const next = w.submit("next input body");
  const first = inputIdOf(await w.sender.tick(POLICY));
  w.state.now += INPUT_RECEIPT_WAIT_MS;
  const second = inputIdOf(await w.sender.tick(POLICY));
  expect(await receipt(w, s, first, "inserted")).toMatchObject({ kind: "applied" });
  expect(await w.sender.tick(POLICY)).toMatchObject({ kind: "sent", inputJobId: next });
  expect(await receipt(w, s, second, "inserted")).toEqual({ kind: "ignored", reason: "unknown_input" });
  expect(pendingIds(w)).toEqual([next]);
});

for (const refusal of ["expired", "stopping", "withdrawn"] as const) {
  test(`${refusal} 거절을 받은 입력은 이 감독에서 다시 보내지 않고 처리 위치도 올리지 않는다`, async () => {
    const w = world();
    const s = await running(w);
    const jobId = w.submit();
    const firstId = inputIdOf(await w.sender.tick(POLICY));
    expect(await receipt(w, s, firstId, refusal)).toMatchObject({ kind: "refused", refusal, resend: false });
    expect(await w.sender.tick(POLICY)).toEqual({ kind: "skipped", reason: "refused_hold" });
    expect(pendingIds(w)).toEqual([jobId]);
  });
}

test("답이 없으면 기다림 한도가 지난 뒤에만 새 전달을 보낸다. 연결이 바뀌면 바로 새 연결로 보낸다", async () => {
  const w = world();
  await running(w);
  const jobId = w.submit();
  const firstId = inputIdOf(await w.sender.tick(POLICY));
  w.state.now = NOW + INPUT_RECEIPT_WAIT_MS - 1;
  expect(await w.sender.tick(POLICY)).toEqual({ kind: "skipped", reason: "awaiting_receipt" });
  w.state.now = NOW + INPUT_RECEIPT_WAIT_MS;
  const second = await w.sender.tick(POLICY);
  expect(second).toMatchObject({ kind: "sent", inputJobId: jobId });
  expect(inputIdOf(second)).not.toBe(firstId);
  w.wire.connection = 2;
  const third = await w.sender.tick(POLICY);
  expect(third).toMatchObject({ kind: "sent", inputJobId: jobId });
  expect(w.wire.handed.at(-1)!.connection).toBe(2);
});

test("영수증 지켜보기: 보냈고 영수증을 반영하지 않은 입력만 지켜볼 수 있다. 다시 보낸 뒤에 온 앞 전달의 inserted로도 한 번 풀리고, 장부에 적지 못한 영수증은 풀지 않는다", async () => {
  const w = world();
  const s = await running(w);
  const job = w.submit();
  const later = w.submit("INPUT-LATER");
  let done = 0;
  const watch = (runId: string, jobId: string) => w.sender.watchReceipt(runId, jobId, () => (done += 1));
  expect(watch(s.runId, job)).toBeNull();
  const first = inputIdOf(await w.sender.tick(POLICY));
  expect(watch(s.runId, later)).toBeNull();
  expect(watch(id(), job)).toBeNull();
  const stop = watch(s.runId, job)!;
  expect(watch(s.runId, job)).not.toBeNull();
  stop();
  w.state.now += INPUT_RECEIPT_WAIT_MS;
  inputIdOf(await w.sender.tick(POLICY));

  const setProcessedSeq = w.ledger.setProcessedSeq.bind(w.ledger);
  // 던짐과 거절 답(실제 장부의 쓰기 실패)은 다른 갈래다.
  const failures: (typeof w.ledger.setProcessedSeq)[] = [
    () => {
      throw new Error("장부");
    },
    () => ({ ok: false, reason: "ledger_unwritable" }),
  ];
  for (const failure of failures) {
    w.ledger.setProcessedSeq = failure;
    expect(await receipt(w, s, first, "inserted")).toMatchObject({ kind: "ledger_refused" });
    expect(done).toBe(0);
  }
  w.ledger.setProcessedSeq = setProcessedSeq;
  expect(await receipt(w, s, first, "inserted")).toMatchObject({ kind: "applied" });
  expect(done).toBe(1);
  // 넣은 입력에는 답 없는 둘째 전달이 남아 있어도 더 기다릴 것이 없다.
  expect(watch(s.runId, job)).toBeNull();
});

test("감독이 다시 뜨면 장부만으로 같은 판단을 한다: 반영한 입력은 다시 보내지 않고, 반영 전 입력은 같은 입력을 새 전달로 보낸다", async () => {
  const w = world();
  const s = await running(w);
  const first = w.submit();
  const second = w.submit("second input body");
  const firstId = inputIdOf(await w.sender.tick(POLICY));
  expect(await receipt(w, s, firstId, "inserted")).toMatchObject({ kind: "applied" });
  const secondId = inputIdOf(await w.sender.tick(POLICY));

  // 다시 뜬 감독: 같은 장부 파일을 다시 열고 메모리가 빈 새 송신기.
  w.ledger.close();
  const again = world(w.path);
  again.state.now = w.state.now;
  again.sources(first, SAMPLE);
  again.sources(second, "second input body");
  const result = await again.sender.tick(POLICY);
  expect(result).toMatchObject({ kind: "sent", inputJobId: second, runId: s.runId });
  expect(inputIdOf(result)).not.toBe(secondId);
  expect(again.reads).toEqual([second]);
  // 다시 뜨기 전 전달의 영수증은 반영하지 않고 ack만 한다(처리 위치 그대로).
  const late = await (async () => {
    const envelope = sealSessionEnvelope(
      {
        sender: SESSION_EXECUTOR,
        recipient: "supervisor",
        action: "receipt_input",
        request_id: id(),
        stop_generation: 0,
        run_generation: s.runGeneration,
        issued_at: again.state.now,
        nonce: Buffer.from(getRandomValues(new Uint8Array(16))).toString("hex"),
        body: { receipt_id: id(), run_id: s.runId, input_id: secondId, outcome: "inserted", refusal: null, decided_at: again.state.now },
      },
      executorKeys.privateKey,
    );
    const checked = await checkSessionIo(envelope, SESSION_EXECUTOR, verifyCtx(again, "supervisor", "executor"));
    if (checked.kind !== "verified") throw new Error(checked.kind);
    return again.sender.onReceipt(1, checked.verified);
  })();
  expect(late).toEqual({ kind: "ignored", reason: "unknown_input" });
  expect(pendingIds(again)).toEqual([second]);
});

test("다시 뜬 감독이 넣은 줄 모르는 말을 잊으면, 같은 세션의 뒷말로 부탁한 진단의 메모는 담기지도 읽히지도 않고 지워진다. 결과의 판정은 그대로다", async () => {
  // 담은 뒤에 잊는 경우는 앞말을 취소해 뒷말이 먼저 나가게 한다.
  for (const when of ["before", "after"] as const) {
    const first = world();
    const s = await running(first);
    const a = said(first, "야간 배치가 세 번 중단됐다", 168 * HOUR);
    const lost = inputIdOf(await first.sender.tick(POLICY));
    first.ledger.close();

    const w = world(first.path);
    expect(await receipt(w, s, lost, "inserted")).toEqual({ kind: "ignored", reason: "unknown_input" });
    if (when === "before") forgetSource(w, a.ref);
    else must(w.ledger.cancelInput(a.jobId, w.state.now));
    const b = said(w, "앞서 말한 문제를 진단해 줘", 168 * HOUR);
    expect(await receipt(w, s, inputIdOf(await w.sender.tick(POLICY)), "inserted")).toMatchObject({ kind: "applied", inputJobId: b.jobId });

    const dir = tempDir();
    const made = createFileResultBackend({ dir, maxRecordBytes: 64 * 1024 });
    const live = w.ledger.liveSession();
    if (made.status !== "ok" || !live.known || live.value === null) throw new Error("보관소나 세션");
    const run = diagnosis(w.ledger, made.backend, { owner: b.jobId, sessionId: live.value.sessionId, question: "야간 배치가 멈추는 원인을 조사해 줘", now: w.state.now });
    run.report(diagnosed({ summary: "야간 배치가 세 번 중단됐다" }));
    const files = openMemoFiles(dir, createFileResultBackend);
    const notes: MemoNote[] = [];
    const keeper = createMemoKeeper({ ledger: w.ledger, backend: made.backend, files, clock: { peek: () => ({ state: "ok", at: w.state.now }) }, callsOpen: () => false, log: (_, note) => void notes.push(note) });
    for (let i = 0; i < 3; i += 1) keeper.tick();
    const read = () => readKept({ ledger: w.ledger, files }, { runId: run.runId, now: w.state.now }).status;
    const sweep = createMemoSweep({ ledger: w.ledger, files, purge: false, log: () => {} });
    if (when === "after") {
      expect([notes[0]?.outcome, read()]).toEqual(["kept", "ok"]);
      forgetSource(w, a.ref);
    } else expect(notes).toEqual([{ runId: run.runId, outcome: "skipped", reason: "withdrawn" }]);
    expect([when, read(), resultEnded(w, b.jobId)]).toEqual([when, "absent", false]);
    w.state.now += 8 * 24 * HOUR;
    expect([read(), sweep(w.state.now), files.list()]).toEqual(["absent", { deleted: when === "after" ? [run.runId] : [], failed: [], held: [] }, []]);
  }
});

test("다시 뜬 감독이 넣은 줄 모르는 말을 잊으면, 같은 세션의 뒷말로 맡긴 변경 묶음은 현관에 주지도 새로 올리지도 않고 확정 전이어도 지운다. 그 말의 취소와 만료로는 닫지 않고, 결과의 판정은 그대로다", async () => {
  // 낸 뒤에 잊는 경우는 앞말을 취소해 뒷말이 먼저 나가게 한다.
  for (const when of ["before", "after"] as const) {
    const first = world();
    const s = await running(first);
    const a = said(first, "야간 배치가 세 번 중단됐다");
    const lost = inputIdOf(await first.sender.tick(POLICY));
    first.ledger.close();

    const w = world(first.path);
    expect(await receipt(w, s, lost, "inserted")).toEqual({ kind: "ignored", reason: "unknown_input" });
    if (when === "before") forgetSource(w, a.ref);
    else must(w.ledger.cancelInput(a.jobId, w.state.now));
    const b = said(w, "앞서 말한 문제를 고쳐 줘", 168 * HOUR);
    expect(await receipt(w, s, inputIdOf(await w.sender.tick(POLICY)), "inserted")).toMatchObject({ kind: "applied", inputJobId: b.jobId });

    const dir = tempDir();
    const made = createFileResultBackend({ dir, maxRecordBytes: 64 * 1024 });
    const opened = openArtifactStore(dir, createFileResultBackend);
    if (made.status !== "ok" || !opened.ok) throw new Error("보관소");
    const { store } = opened;
    const bytes = new TextEncoder().encode("변경 묶음");
    const bundle = createHash("sha256").update(bytes).digest("hex");
    const { runId } = must(w.ledger.admitRun(worker({ role: "code_author", executorId: executorName("code_author", "0", "store-a"), inputRequestId: b.jobId }))).run;
    expect(store.keep({ runId, digest: bundle, bytes }, b.jobId, w.state.now)).toBeNull();
    const now = () => w.state.now;
    const gate = { intakeOpen: () => true, stopGeneration: () => 0 };
    const outputs = { ledger: w.ledger, gate, current: () => undefined, now, random: { bytes: (n: number) => getRandomValues(new Uint8Array(n)) } };
    expect(await createFrontDoorOutputs(outputs).issue({ action: "publication_candidate", fields: publicationFields(runId, bundle, b.jobId) })).toMatchObject({ kind: "unanswered" });

    const candidates = ledgerCandidates({ ledger: w.ledger, backend: made.backend, artifacts: store, gate, now });
    const session = { id: s.runId, generation: s.runGeneration };
    const tool = createPublicationTool({
      session: { context: () => ({ known: true, value: { session, inputJobId: b.jobId, callId: id() } }), liveSession: () => ({ known: true, value: session }), processingInput: () => ({ known: true, value: b.jobId }) },
      stop: () => ({ known: true, stopped: false }),
      // 입력이 열려 있어 근거를 찾기까지 가면 not_found다.
      work: () => ({ known: true, value: null }),
      artifacts: store,
      asked: async () => "unknown",
      replyWaitMs: 1_000,
      monoNow: now,
      outputs,
    });
    const sweeps = createStoreSweeps({ ledger: w.ledger, backend: made.backend, artifacts: store, clock: { read: () => ({ state: "ok", at: now() }) }, monoNow: now, log: () => {} });
    const seen = async () => {
      const answers = [candidates.piece(bundle, 0)?.state, await tool.call({}, { ref: id() })];
      w.state.now += SWEEP_EVERY_MS;
      for (let i = 0; i < 5; i += 1) sweeps.tick();
      return [when, ...answers, store.read(runId, bundle).status];
    };
    if (when === "after") {
      w.state.now += HOUR;
      expect(await seen()).toEqual([when, "chunk", expect.objectContaining({ reason: "not_found" }), "ok"]);
      forgetSource(w, a.ref);
    }
    expect(await seen()).toEqual([when, "unavailable", expect.objectContaining({ reason: "input_closed" }), "missing"]);
    expect(w.ledger.publications()).toMatchObject({ known: true, value: [{ runId, state: "pending" }] });
    expect(resultEnded(w, b.jobId)).toBe(false);
  }
});

test("running이 아닌 세션(접수만 된 preparing, session_stop을 적은 stopping)에는 보내지 않는다", async () => {
  const w = world();
  const s = await runningSession(w);
  w.submit();
  expect(await w.sender.tick(POLICY)).toEqual({ kind: "skipped", reason: "run_not_running" });
  makeRunning(w, s);
  must(w.ledger.recordStopInstruction({ runId: s.runId, requestId: id(), action: "session_stop", stopGeneration: 0, now: w.state.now, reason: "session_broken" }));
  expect(await w.sender.tick(POLICY)).toEqual({ kind: "skipped", reason: "no_live_session" });
  expect(w.wire.handed).toEqual([]);
  expect(w.reads).toEqual([]);
});

test("원문을 읽는 사이 세션에 session_stop이 적히면 쓰기 직전의 확인이 막고 원문을 0으로 채운다", async () => {
  const w = world();
  const s = await running(w);
  w.submit();
  w.sourceHook(() => must(w.ledger.recordStopInstruction({ runId: s.runId, requestId: id(), action: "session_stop", stopGeneration: 0, now: w.state.now, reason: "daily_rotation" })));
  expect(await w.sender.tick(POLICY)).toMatchObject({ kind: "not_sent", reason: "session_changed" });
  expect(w.wire.handed).toEqual([]);
  expect(w.lent[0]!.every((b) => b === 0)).toBe(true);
});

for (const [when, arm] of [
  ["원문을 읽는 사이", (w: World, act: () => void) => w.sourceHook(act)],
  ["틀을 쓰기 직전", (w: World, act: () => void) => void (w.wire.beforeCheck = act)],
] as const) {
  test(`${when} 앞말을 잊으면 뒷말을 옛 세션에 넣지 않는다. 그 세션은 다음 박자에 닫히고 뒷말은 새 세션이 받는다`, async () => {
    const w = world();
    const s = await running(w);
    const a = said(w, "앞말");
    const b = said(w, "뒷말");
    await receipt(w, s, inputIdOf(await w.sender.tick(POLICY)), "inserted");
    const handed = w.wire.handed.length;
    let forgotten = false;
    arm(w, () => {
      if (!forgotten) forgetSource(w, a.ref);
      forgotten = true;
    });
    expect(await w.sender.tick(POLICY)).toMatchObject({ kind: "not_sent", inputJobId: b.jobId });
    expect(w.wire.handed.length).toBe(handed);
    expect(await w.loop()).toMatchObject({ kind: "stopped", stops: [{ cause: "input_forgotten", runId: s.runId }] });
    expect(pendingIds(w)).toEqual([b.jobId]);
    const next = await nextRunning(w, s);
    const again = await w.sender.tick(POLICY);
    expect(again).toMatchObject({ kind: "sent", inputJobId: b.jobId, runId: next.runId });
    expect(await receipt(w, next, inputIdOf(again), "inserted")).toMatchObject({ kind: "applied" });
    expect(await w.loop()).toMatchObject({ kind: "idle", reason: "session_live", runId: next.runId });
  });
}

test("잊은 말에서 배운 문장을 받아 간 세션에는 말을 넣지 않는다. 넣은 말의 잊음을 읽지 못해도 그렇고, 받아 간 것을 읽지 못하면 그대로 보낸다", async () => {
  for (const unreadable of [false, true]) {
    const w = world();
    const s = await running(w);
    const a = said(w, "다음 말");
    w.state.unreadable = unreadable;
    const mark = () => void (w.after.served = (runId) => runId === s.runId);
    // 한 번은 원문을 읽기 전부터, 한 번은 읽는 사이에 잊는다.
    if (unreadable) mark();
    else w.sourceHook(mark);
    expect(await w.sender.tick(POLICY)).toEqual({ kind: "not_sent", inputJobId: a.jobId, reason: "input_forgotten" });
    expect(w.wire.handed).toEqual([]);
    w.sourceHook(null);
    w.after.served = () => {
      throw new Error("읽기 오류");
    };
    expect(await w.sender.tick(POLICY)).toMatchObject({ kind: "sent", inputJobId: a.jobId });
  }
});

test("그 세션에 잊은 말이 있는지 읽지 못하면 잊은 말이 없는 것으로 보고 뒷말을 바로 보낸다. 잊은 말이 있으면 읽히는 박자에 세션을 바꾼다", async () => {
  const w = world();
  const s = await running(w);
  const a = said(w, "앞말");
  const b = said(w, "뒷말");
  await receipt(w, s, inputIdOf(await w.sender.tick(POLICY)), "inserted");
  forgetSource(w, a.ref);
  w.state.unreadable = true;
  expect(await w.loop()).toEqual(live(s.runId));
  expect(await w.sender.tick(POLICY)).toMatchObject({ kind: "sent", inputJobId: b.jobId, runId: s.runId });
  expect([w.ledger.health(), w.ledger.intakeOpen()]).toEqual([{ writable: true }, true]);
  w.state.unreadable = false;
  expect(await w.loop()).toMatchObject({ kind: "stopped", stops: [{ cause: "input_forgotten", runId: s.runId }] });
});

test("원문을 읽는 사이의 박자가 잊음을 읽지 못해도 하루 교체는 그 박자에 정지를 적고, 읽던 말은 옛 세션이 아니라 새 세션이 받는다", async () => {
  const w = world();
  const s = await running(w);
  w.state.now = ROTATES_AT - 1;
  const b = said(w, "첫 말");
  let beat: Awaited<ReturnType<World["loop"]>> | null = null;
  w.sourceHook(async () => {
    if (beat !== null) return;
    w.state.now = ROTATES_AT;
    w.state.unreadable = true;
    beat = await w.loop();
    w.state.unreadable = false;
  });
  expect(await w.sender.tick(POLICY)).toEqual({ kind: "not_sent", inputJobId: b.jobId, reason: "session_changed" });
  expect(beat!).toMatchObject({ kind: "stopped", stops: [{ cause: "daily_rotation", runId: s.runId }] });
  expect(w.wire.handed.length).toBe(0);
  const next = await nextRunning(w, s);
  const sent = await w.sender.tick(POLICY);
  expect(sent).toMatchObject({ kind: "sent", inputJobId: b.jobId, runId: next.runId });
  expect(await receipt(w, next, inputIdOf(sent), "inserted")).toMatchObject({ kind: "applied", inputJobId: b.jobId });
});

test("원문 만료가 가까운 말의 메타를 쓴 뒤 값을 쓰기 직전에만 잊음을 읽지 못해도 값까지 보낸다", async () => {
  const w = world();
  const s = await running(w);
  const b = said(w, "첫 말", 20_000);
  let writes = 0;
  w.wire.beforeCheck = () => void (w.state.unreadable = (writes += 1) === 2);
  const sent = await w.sender.tick(POLICY);
  expect(sent).toMatchObject({ kind: "sent", inputJobId: b.jobId });
  expect(writes).toBe(2);
  expect(await receipt(w, s, inputIdOf(sent), "inserted")).toMatchObject({ kind: "applied", inputJobId: b.jobId });
});

test("앞 세션이 이미 넣은 말을 다시 보내면, 처음 맡은 실행을 가리킨 영수증이 그 앞 세션의 처리 위치를 올린다. 그 말을 잊으면 앞 세션의 결과만 닫힌다", async () => {
  const w = world();
  const s = await running(w);
  const before = said(w, "앞 세션의 다른 말");
  const a = said(w, "영수증을 잃은 말");
  const b = said(w, "새 세션의 말");
  await receipt(w, s, inputIdOf(await w.sender.tick(POLICY)), "inserted");
  inputIdOf(await w.sender.tick(POLICY));
  // a의 영수증이 오기 전에 감독이 다시 뜨고 세션이 바뀐다.
  w.sender = w.make();
  stopSession(w, s.runId);
  const next = await nextRunning(w, s);
  const resent = await w.sender.tick(POLICY);
  expect(resent).toMatchObject({ kind: "sent", inputJobId: a.jobId, runId: next.runId });
  // 거절은 이번 실행의 것만 본다.
  expect(await receipt(w, s, inputIdOf(resent), "stopping")).toEqual({ kind: "ignored", reason: "run_mismatch" });
  expect(await receipt(w, s, inputIdOf(resent), "inserted")).toMatchObject({ kind: "applied", inputJobId: a.jobId, ack: "written" });
  // 뒤이어 온 이번 실행의 영수증은 받음만 확인한다. 새 세션의 말로도 적으면 아래에서 새 세션의 결과까지 닫힌다.
  const acked = w.wire.handed.length;
  expect(await receipt(w, next, inputIdOf(resent), "inserted")).toEqual({ kind: "ignored", reason: "unknown_input" });
  expect(w.wire.handed.length).toBe(acked + 1);
  expect(await receipt(w, next, inputIdOf(await w.sender.tick(POLICY)), "inserted")).toMatchObject({ kind: "applied", inputJobId: b.jobId });
  forgetSource(w, a.ref);
  expect([before, a, b].map(({ jobId }) => resultEnded(w, jobId))).toEqual([true, true, false]);
  expect(await w.loop()).toMatchObject({ kind: "idle", reason: "session_live", runId: next.runId });
});

// 앞 실행을 가리킨 영수증을 모르는 판의 감독. 그 판은 전달과 실행이 다른 영수증을 장부에 쓰지도 ack하지도 않고 그 전달을 계속 기다리며, 끝낼 세션인지
// 보지 않고 보낸다.
function strictSupervisor(w: World): SessionInputSender {
  w.ledger.sessionSource = () => ({ known: true, value: { expiresAt: null, forgotten: false } }) as never;
  const inner = w.make();
  const waiting = new Map<string, string>();
  return {
    ...inner,
    async tick(policy) {
      const result = await inner.tick(policy);
      if (result.kind === "sent") waiting.set(result.inputId, result.runId);
      return result;
    },
    onReceipt(connection, verified) {
      const body = verified.body as { run_id: string; input_id: string };
      if ((waiting.get(body.input_id) ?? body.run_id) !== body.run_id) return { kind: "ignored", reason: "run_mismatch" };
      const result = inner.onReceipt(connection, verified);
      if (result.kind === "applied") waiting.delete(body.input_id);
      return result;
    },
  };
}

type Session = { runId: string; runGeneration: number };

// 앞 실행(earlier)에 넣은 말 하나를 저장소에 둔 실제 세션 실행기의 넣기(src/session/input.ts). 감독이 넘긴 틀을 읽고, 실은 영수증을 봉하기 전의 꼴로 돌려준다.
async function sessionExecutor(w: World, dir: string, runs: { earlier: Session; live: Session; heldJobId: string }) {
  const marker = digest("지금 세대");
  const store = await SessionStore.open(dir, { now: () => w.state.now });
  if (store.runs().length === 0) {
    const run = (s: Session) => ({ run_id: s.runId, run_generation: s.runGeneration, takeover_receipt_id: null });
    const start = { request_id: id(), digest: digest("start"), marker_digest: marker, credential_digest: CREDENTIAL.digest, receipt_id: id(), started_receipt_id: id(), broken_report_id: null };
    const stop = { request_id: id(), digest: digest("stop"), reason: "daily_rotation" as const, receipt_id: id(), marker_digest: digest("앞 세대") };
    await store.commit((doc) => ({
      doc: {
        ...doc,
        runs: [{ ...run(runs.earlier), stops: [stop], start: null }, { ...run(runs.live), stops: [], start }],
        inputs: [{ input_job_id: runs.heldJobId, run_id: runs.earlier.runId, expires_at: NOW + HOUR, marker_digest: stop.marker_digest }],
      },
    }));
  }
  const link = { epoch: 1, state: "synced", close: () => {}, cutAfterNext: false };
  const inserted: string[] = [];
  const carried: SessionEvent[] = [];
  const inputs = new SessionInputs({
    store,
    markerDigest: marker,
    insert: { read: async () => ({ kind: "ready", ticket: {} as never }), send: async ({ text }) => (inserted.push(text), { kind: "inserted" }) },
    now: () => w.state.now,
    monoNow: () => w.state.now,
    setTimer: () => () => {},
    log: () => {},
    epoch: () => link.epoch,
    send(event, epoch) {
      if (epoch !== null && epoch !== link.epoch) return;
      carried.push(event);
      if (link.cutAfterNext) link.epoch += 1;
      link.cutAfterNext = false;
    },
    verifyContext: () => verifyCtx(w, SESSION_EXECUTOR, "supervisor"),
  });
  return {
    link,
    inserted,
    // 다음 저장 한 번이 실패한다. 실패한 저장은 메모리에도 남지 않는다(store.ts의 commit).
    failNextCommit() {
      const commit = store.commit.bind(store);
      store.commit = async () => {
        store.commit = commit;
        return false;
      };
    },
    // 다시 붙으면 다시 보낼 영수증. 감독이 지금까지 보낸 ack를 먼저 적는다.
    async unacked() {
      const acks = (await executorReads(w)).envelope.filter((e) => e.action === "ack");
      await store.ack(acks.flatMap((e) => e.body.ids as string[]));
      return store.unacked();
    },
    async take(from: number): Promise<SessionEvent[]> {
      const connection = { ...link };
      const got = await executorReads(w, from);
      for (const meta of got.envelope.filter((e) => e.action === "session_input")) await inputs.receive(meta.raw, connection, () => true);
      for (const value of got.values) inputs.offer(connection.epoch, value);
      await inputs.settled();
      return carried.splice(0);
    },
  };
}
// 실행기가 실은 영수증을 차례대로 감독에 넣는다.
async function carry(w: World, events: readonly SessionEvent[]) {
  const results: Awaited<ReturnType<typeof receipt>>[] = [];
  for (const event of events) {
    const body = event.body as { receipt_id: string; run_id: string; input_id: string; refusal: InputRefusal | null };
    results.push(await receipt(w, { runId: body.run_id, runGeneration: event.run_generation }, body.input_id, body.refusal ?? "inserted", { receiptId: body.receipt_id }));
  }
  return results;
}

for (const rules of ["앞 실행을 가리킨 영수증을 모르는 감독", "지금 감독"] as const) {
  // 두 말이 오래 묵어, 앞말의 영수증을 기다리는 한도(INPUT_RECEIPT_WAIT_MS)까지 가면 뒷말도 만료된다.
  async function resent() {
    const w = world();
    const s = await running(w);
    const waited = 60_000;
    const firstRef = `source-store/${id()}`;
    const old = (text: string, left: number, ref = `source-store/${id()}`) =>
      w.submit(text, { sourceRef: { ref, digest: createHash("sha256").update(text).digest("hex"), expiresAt: NOW + waited + left } });
    const a = old("앞말", 34_000, firstRef);
    const b = old("뒷말", 35_000);
    inputIdOf(await w.sender.tick(POLICY));
    // 앞 세션이 앞말을 넣었고, 그 영수증을 반영하기 전에 감독이 다시 뜨고 세션이 바뀐다.
    stopSession(w, s.runId);
    const live = await nextRunning(w, s);
    const supervisor = () => (rules === "지금 감독" ? w.make() : strictSupervisor(w));
    w.sender = supervisor();
    w.state.now = NOW + waited;
    const dir = tempDir();
    const boot = () => sessionExecutor(w, dir, { earlier: s, live, heldJobId: a });
    const executor = await boot();
    const resend = async () => {
      const from = w.wire.handed.length;
      expect(await w.sender.tick(POLICY)).toMatchObject({ kind: "sent", inputJobId: a, runId: live.runId });
      return from;
    };
    // 다음 박자에 뒷말이 나가고 실행기가 넣는다. 그때까지 앞말의 원문은 다시 보낼 때마다 한 번씩만 읽었다.
    const following = async (by: typeof executor, sendsOfA = 1) => {
      w.state.now += 1_000;
      const from = w.wire.handed.length;
      expect(await w.sender.tick(POLICY)).toMatchObject({ kind: "sent", inputJobId: b, runId: live.runId });
      expect(w.reads.slice(1)).toEqual([...Array<string>(sendsOfA).fill(a), b]);
      expect(await carry(w, await by.take(from))).toMatchObject([{ kind: "applied", inputJobId: b }]);
      expect(by.inserted).toEqual(["뒷말"]);
      expect(pendingIds(w)).toEqual([]);
    };
    // 뒷말의 답을 등록하고 앞말만 잊는다. 앞말이 앞 세션의 말로 적혔을 때만 뒷말의 답이 남는다.
    const forgetFirst = () => {
      const fetched = replyTo(w, b);
      expect(fetched()).toBe("chunk");
      forgetSource(w, firstRef);
      return { ended: [resultEnded(w, a), resultEnded(w, b)], reply: fetched() };
    };
    return { w, s, live, a, supervisor, boot, executor, resend, following, forgetFirst };
  }
  // 앞 판의 감독은 앞말을 이번 세션의 말로 적는다. 그 말을 잊으면 뒷말의 답까지 닫히는 것이 잊기를 늦게 켜는 까닭이다.
  const forgotten = rules === "지금 감독" ? { ended: [true, false], reply: "chunk" as const } : { ended: [true, true], reply: "unavailable" as const };
  const ignored = { kind: "ignored", reason: rules === "지금 감독" ? "unknown_input" : "run_mismatch" } as const;

  test(`${rules}: 앞 세션이 이미 넣은 말을 다시 보내도 만료가 가까운 뒷말이 다음 박자에 나간다. 두 영수증의 차례가 뒤집혀도 같다`, async () => {
    for (const reversed of [false, true]) {
      const r = await resent();
      const events = await r.executor.take(await r.resend());
      expect(events.map((event) => event.run_id)).toEqual([r.s.runId, r.live.runId]);
      const applied = { kind: "applied", inputJobId: r.a, ack: "written" };
      const results = await carry(r.w, reversed ? events.toReversed() : events);
      if (reversed) expect(results).toMatchObject([applied, { kind: "ignored", reason: "unknown_input" }]);
      else expect(results).toMatchObject(rules === "지금 감독" ? [applied, ignored] : [ignored, applied]);
      await r.following(r.executor);
      // 받음 확인을 받지 못한 영수증이 있어도 다시 붙으면 모르는 전달로 확인된다. 끝없이 다시 오지 않는다.
      const kept = await r.executor.unacked();
      expect(kept.map((event) => event.run_id)).toEqual(rules === "지금 감독" || reversed ? [] : [r.s.runId]);
      for (const result of await carry(r.w, kept)) expect(result).toEqual({ kind: "ignored", reason: "unknown_input" });
      expect(await r.executor.unacked()).toEqual([]);
    }
  });

  test(`${rules}: 첫 영수증만 싣고 연결이 끊기면 다시 붙은 연결에 두 영수증이 다시 와 뒷말이 나간다. 첫 영수증을 잃었거나 실행기가 다시 떴어도, 앞말만 잊은 뒤의 뒷말의 답이 같다`, async () => {
    for (const arrived of [true, false])
      for (const restarted of [false, true]) {
        const r = await resent();
        r.executor.link.cutAfterNext = true;
        const events = await r.executor.take(await r.resend());
        expect(events.map((event) => event.run_id)).toEqual([r.s.runId]);
        if (arrived) await carry(r.w, events);
        r.w.wire.connection = 2;
        const by = restarted ? await r.boot() : r.executor;
        const kept = await by.unacked();
        expect(kept.map((event) => event.run_id)).toEqual(arrived && rules === "지금 감독" ? [r.live.runId] : [r.s.runId, r.live.runId]);
        await carry(r.w, kept);
        await r.following(by);
        expect(r.forgetFirst(), `${arrived} ${restarted}`).toEqual(forgotten);
      }
  });

  test(`${rules}: 두 영수증을 반영하기 전에 감독만, 또는 감독과 실행기가 모두 다시 뜨면 앞말이 한 번 더 가고, 다시 온 두 영수증으로 뒷말이 나간다`, async () => {
    for (const both of [false, true]) {
      const r = await resent();
      await r.executor.take(await r.resend());
      r.w.sender = r.supervisor();
      const by = both ? await r.boot() : r.executor;
      const unknown = { kind: "ignored", reason: "unknown_input" };
      expect(await carry(r.w, await by.unacked())).toEqual([unknown, unknown] as never);
      expect(await by.unacked()).toEqual([]);
      const events = await by.take(await r.resend());
      expect(events.map((event) => event.run_id)).toEqual([r.s.runId, r.live.runId]);
      await carry(r.w, events);
      await r.following(by, 2);
      expect(r.forgetFirst(), String(both)).toEqual(forgotten);
    }
  });
}

test("보낸 적 없는 대기 말을 잊으면 뒤의 말을 넣어도 세션이 바뀌지 않는다", async () => {
  const w = world();
  const s = await running(w);
  said(w, "앞말");
  const waiting = said(w, "기다리는 말");
  said(w, "뒷말");
  await receipt(w, s, inputIdOf(await w.sender.tick(POLICY)), "inserted");
  forgetSource(w, waiting.ref);
  w.state.now += INPUT_RECEIPT_WAIT_MS;
  expect(await receipt(w, s, inputIdOf(await w.sender.tick(POLICY)), "inserted")).toMatchObject({ kind: "applied", processedSeq: 3 });
  expect(await w.loop()).toMatchObject({ kind: "idle", reason: "session_live" });
});

const live = (runId: string) => ({ kind: "idle", reason: "session_live", runId }) as const;
const awaiting = { kind: "skipped", reason: "awaiting_receipt" } as const;

test("실행기의 저장이 한 번 실패해 답을 모르는 앞말을 잊으면 뒷말을 넣기 전에 세션이 바뀌고, 뒷말은 새 세션이 받는다", async () => {
  // 박자가 먼저 보든 송신이 먼저 보든 같다.
  for (const beatFirst of [false, true]) {
    const w = world();
    const s = await running(w);
    const a = said(w, "앞말");
    const b = said(w, "뒷말");
    // 앞 세션이 앞말을 넣었고, 그 영수증을 반영하기 전에 감독이 다시 뜨고 세션이 바뀐다.
    inputIdOf(await w.sender.tick(POLICY));
    stopSession(w, s.runId);
    const second = await nextRunning(w, s);
    w.sender = w.make();
    const executor = await sessionExecutor(w, tempDir(), { earlier: s, live: second, heldJobId: a.jobId });
    const from = w.wire.handed.length;
    expect(await w.sender.tick(POLICY)).toMatchObject({ kind: "sent", inputJobId: a.jobId, runId: second.runId });
    executor.failNextCommit();
    expect(await executor.take(from)).toEqual([]);
    forgetSource(w, a.ref);
    // 답을 기다리는 동안에는 잊었어도 세션을 바꾸지 않는다.
    for (const at of [0, INPUT_RECEIPT_WAIT_MS - 1]) {
      w.state.now = NOW + at;
      expect(await w.sender.tick(POLICY)).toEqual(awaiting);
      expect(await w.loop()).toEqual(live(second.runId));
    }
    w.state.now = NOW + INPUT_RECEIPT_WAIT_MS;
    const handed = w.wire.handed.length;
    const stopped = { kind: "stopped", stops: [{ cause: "input_forgotten", runId: second.runId }] };
    if (beatFirst) expect(await w.loop()).toMatchObject(stopped);
    expect(await w.sender.tick(POLICY)).toEqual(beatFirst ? { kind: "skipped", reason: "no_live_session" } : { kind: "not_sent", inputJobId: b.jobId, reason: "input_forgotten" });
    expect(w.wire.handed.length).toBe(handed);
    if (!beatFirst) expect(await w.loop()).toMatchObject(stopped);
    expect(pendingIds(w)).toEqual([b.jobId]);
    const third = await nextRunning(w, second);
    const sent = await w.sender.tick(POLICY);
    expect(sent).toMatchObject({ kind: "sent", inputJobId: b.jobId, runId: third.runId });
    expect(await receipt(w, third, inputIdOf(sent), "inserted")).toMatchObject({ kind: "applied", inputJobId: b.jobId });
    expect(await w.loop()).toEqual(live(third.runId));
    expect(resultEnded(w, b.jobId)).toBe(false);
  }
});

test("넣지 않았다는 답이 온 말은 잊어도 세션이 바뀌지 않고 뒷말이 바로 나간다. 한도 뒤에 온 답도 같고, 넣었다는 답이면 바뀐다", async () => {
  for (const waited of [5_000, INPUT_RECEIPT_WAIT_MS])
    for (const outcome of ["busy", "expired", "stopping", "withdrawn", "value_missing", "inserted"] as const) {
      const w = world();
      const s = await running(w);
      const a = said(w, "앞말");
      const b = said(w, "뒷말");
      const first = inputIdOf(await w.sender.tick(POLICY));
      w.state.now += waited;
      await receipt(w, s, first, outcome);
      forgetSource(w, a.ref);
      const label = `${outcome} ${waited}`;
      if (outcome === "inserted") {
        expect(await w.sender.tick(POLICY), label).toEqual({ kind: "not_sent", inputJobId: b.jobId, reason: "input_forgotten" });
        expect(await w.loop(), label).toMatchObject({ kind: "stopped", stops: [{ cause: "input_forgotten" }] });
        continue;
      }
      expect(await w.loop(), label).toEqual(live(s.runId));
      expect(await receipt(w, s, inputIdOf(await w.sender.tick(POLICY)), "inserted"), label).toMatchObject({ kind: "applied", inputJobId: b.jobId });
      w.state.now += INPUT_RECEIPT_WAIT_MS;
      expect(await w.loop(), label).toEqual(live(s.runId));
    }
});

test("다시 보낸 전달이 본체에 없다고 거절되면 답을 잃은 앞 전달도 세지 않는다. 그 전달만 넣지 않았다는 거절이면 앞 전달은 남아, 그 말을 잊으면 세션이 바뀐다", async () => {
  for (const [refusal, swaps] of [["busy", false], ["value_missing", true]] as const) {
    const w = world();
    const s = await running(w);
    const a = said(w, "앞말");
    const b = said(w, "뒷말");
    inputIdOf(await w.sender.tick(POLICY));
    w.state.now += INPUT_RECEIPT_WAIT_MS;
    const again = await w.sender.tick(POLICY);
    expect(again).toMatchObject({ kind: "sent", inputJobId: a.jobId });
    forgetSource(w, a.ref);
    // 다시 보낸 전달의 답을 기다리는 동안에는 앞 전달로 끊지 않는다.
    expect(await w.loop(), refusal).toEqual(live(s.runId));
    await receipt(w, s, inputIdOf(again), refusal);
    expect(await w.loop(), refusal).toMatchObject(swaps ? { kind: "stopped", stops: [{ cause: "input_forgotten" }] } : live(s.runId));
    if (!swaps) expect(await w.sender.tick(POLICY)).toMatchObject({ kind: "sent", inputJobId: b.jobId });
  }
});

test("답을 기다리던 앞말을 잊은 뒤 연결이 바뀌면, 뒷말은 앞말의 답이나 기다림 한도를 기다린다. 취소한 말을 잊어도 같다. 그동안 뒷말의 원문은 읽지 않는다", async () => {
  for (const answered of [true, false])
    for (const cancelled of [true, false]) {
      const w = world();
      const s = await running(w);
      const a = said(w, "앞말");
      const b = said(w, "뒷말");
      const first = inputIdOf(await w.sender.tick(POLICY));
      if (cancelled) must(w.ledger.cancelInput(a.jobId, w.state.now));
      forgetSource(w, a.ref);
      w.wire.connection = 2;
      const held = { kind: "not_sent", inputJobId: b.jobId, reason: "input_forgotten" } as const;
      expect(await w.sender.tick(POLICY)).toEqual(held);
      expect(w.reads).toEqual([a.jobId]);
      expect(await w.loop()).toEqual(live(s.runId));
      if (answered) await receipt(w, s, first, "busy");
      else w.state.now += INPUT_RECEIPT_WAIT_MS;
      expect(await w.sender.tick(POLICY)).toMatchObject(answered ? { kind: "sent", inputJobId: b.jobId } : held);
      expect(await w.loop()).toMatchObject(answered ? live(s.runId) : { kind: "stopped", stops: [{ cause: "input_forgotten" }] });
    }
});

test("답을 모르는 말을 잊은 것과 하루 교체의 때가 겹쳐도 세션은 한 번만 바뀐다", async () => {
  const w = world();
  const s = await running(w);
  const due = rotationBoundaryAt(NOW) + 24 * HOUR + DAILY_ROTATION.turnWaitMs;
  w.state.now = due - INPUT_RECEIPT_WAIT_MS;
  const a = said(w, "앞말");
  const b = said(w, "뒷말");
  inputIdOf(await w.sender.tick(POLICY));
  forgetSource(w, a.ref);
  expect(await w.loop()).toEqual(live(s.runId));
  w.state.now = due;
  expect(await w.loop()).toMatchObject({ kind: "stopped", stops: [{ runId: s.runId }] });
  expect(await w.loop()).toMatchObject({ kind: "held" });
  const next = await nextRunning(w, s);
  expect(await receipt(w, next, inputIdOf(await w.sender.tick(POLICY)), "inserted")).toMatchObject({ kind: "applied", inputJobId: b.jobId });
  expect(await w.loop()).toEqual(live(next.runId));
});

// 잊은 말이 하나도 없는 대화 하나. 시각은 모두 초다. says는 [말, 만료까지, 접수한 때], answers는 그 말의 전달마다의 답과 걸린 시간(null은 답이 오지 않음)이다.
interface Talk {
  readonly name: string;
  readonly from?: number;
  readonly until: number;
  readonly says: readonly (readonly [string, number, number?])[];
  readonly does?: readonly (readonly [number, "끊김" | "붙음" | "못 읽음" | "읽힘" | `취소 ${string}`])[];
  readonly answers: Readonly<Record<string, readonly (readonly ["inserted" | InputRefusal, number] | null)[]>>;
  readonly order: readonly string[];
}
const ROTATES_AT = rotationBoundaryAt(NOW) + 24 * HOUR + DAILY_ROTATION.turnWaitMs;
const SWAP_SECONDS = 25;

// 1초마다 세션 박자 뒤에 송신을 돌리고, 보낸 말과 세션의 정지·시작을 일어난 차례로 적는다.
async function orderOf(talk: Talk): Promise<string[]> {
  const w = world();
  let session = await running(w);
  const jobs = new Map<string, string>();
  const nameOf = (jobId: string) => [...jobs].find(([, each]) => each === jobId)![0];
  const sends = new Map<string, number>();
  let due: { at: number; session: typeof session; inputId: string; outcome: "inserted" | InputRefusal }[] = [];
  let connection = 1;
  let swapAt: number | null = null;
  const order: string[] = [];
  const settle = async (at: number) => {
    if (w.wire.connection === null) return;
    const now = due.filter((each) => each.at <= at);
    due = due.filter((each) => each.at > at);
    for (const each of now) await receipt(w, each.session, each.inputId, each.outcome);
  };
  for (let at = 0; at <= talk.until; at += 1) {
    w.state.now = (talk.from ?? NOW) + at * 1_000;
    for (const [name, left, arrives = 0] of talk.says) if (arrives === at) jobs.set(name, said(w, name, left * 1_000).jobId);
    for (const [when, act] of talk.does ?? []) {
      if (when !== at) continue;
      if (act === "끊김") w.wire.connection = null;
      else if (act === "붙음") w.wire.connection = connection += 1;
      else if (act === "못 읽음" || act === "읽힘") w.state.unreadable = act === "못 읽음";
      else must(w.ledger.cancelInput(jobs.get(act.slice(3))!, w.state.now));
    }
    await settle(at);
    if (swapAt === at) {
      session = await nextRunning(w, session);
      order.push(`${at} 새 세션`);
    }
    const beat = await w.loop();
    if (beat.kind === "stopped") {
      order.push(`${at} 정지 ${beat.stops.map((stop) => stop.cause).join()}`);
      swapAt = at + SWAP_SECONDS;
    }
    const tick = await w.sender.tick(POLICY);
    if (tick.kind !== "sent") continue;
    const name = nameOf(tick.inputJobId);
    order.push(`${at} ${name}`);
    const nth = sends.get(name) ?? 0;
    sends.set(name, nth + 1);
    const answer = talk.answers[name]?.[nth];
    if (answer === undefined) throw new Error(`${talk.name}: ${name}의 ${nth + 1}번째 전달에 정한 답이 없다`);
    if (answer !== null) due.push({ at: at + answer[1], session, inputId: tick.inputId, outcome: answer[0] });
    await settle(at);
  }
  return order;
}

// 기대값은 잊음을 모르던 판의 송신기와 박자가 같은 대화에서 낸 차례다. 이 표의 차례가 바뀌면 잊기와 상관없는 말의 답이 늦거나 사라질 수 있다.
const TALKS: readonly Talk[] = [
  { name: "세 말이 차례로 들어간다", until: 60, says: [["A", 3_600], ["B", 3_600], ["C", 3_600]], answers: { A: [["inserted", 0]], B: [["inserted", 3]], C: [["inserted", 0]] }, order: ["0 A", "1 B", "4 C"] },
  { name: "답을 모르는 말을 취소하고 다시 붙으면 만료가 가까운 뒷말이 바로 나간다", until: 100, says: [["A", 3_600], ["B", 90]], does: [[1, "끊김"], [1, "취소 A"], [5, "붙음"]], answers: { A: [null], B: [["inserted", 0]] }, order: ["0 A", "5 B"] },
  { name: "만료가 가까운 앞말을 다시 보내도 세션이 바뀌지 않고 뒷말이 나간다", until: 160, says: [["A", 100], ["B", 150]], answers: { A: [null, ["inserted", 0]], B: [["inserted", 0]] }, order: ["0 A", "41 A", "42 B"] },
  { name: "답을 모르는 채 만료된 말 뒤의 말은 기다림 한도에 나간다", until: 120, says: [["A", 34], ["B", 3_600]], answers: { A: [null], B: [["inserted", 0]] }, order: ["0 A", "41 B"] },
  { name: "답을 모르는 채 만료되고 다시 붙으면 뒷말이 바로 나간다", until: 60, says: [["A", 20], ["B", 3_600]], does: [[1, "끊김"], [25, "붙음"]], answers: { A: [null], B: [["inserted", 0]] }, order: ["0 A", "25 B"] },
  { name: "넣은 말의 만료가 닥친 때와 지난 뒤에도 같은 세션이 받는다", until: 90, says: [["A", 70], ["B", 3_600, 65], ["C", 3_600, 80]], answers: { A: [["inserted", 0]], B: [["inserted", 0]], C: [["inserted", 0]] }, order: ["0 A", "65 B", "80 C"] },
  { name: "다시 붙으면 답을 모르는 말을 바로 다시 보내고, 먼저 보낸 전달에 늦게 온 거절도 쉼을 끝낸다", until: 60, says: [["A", 3_600], ["B", 3_600]], does: [[1, "끊김"], [2, "붙음"]], answers: { A: [["busy", 12], ["busy", 0], ["busy", 0], ["busy", 0], ["busy", 0], ["busy", 0], ["inserted", 0]], B: [["inserted", 0]] }, order: ["0 A", "2 A", "3 A", "4 A", "6 A", "10 A", "12 A", "13 B"] },
  { name: "거절된 말은 다시 가거나, 취소될 때까지 뒷말을 막는다", until: 60, says: [["A", 3_600], ["B", 3_600], ["C", 3_600]], does: [[20, "취소 B"]], answers: { A: [["value_missing", 0], ["inserted", 0]], B: [["expired", 0]], C: [["inserted", 0]] }, order: ["0 A", "1 A", "2 B", "20 C"] },
  { name: "답을 모르는 말이 잇달아 취소되고 다시 붙는다", until: 120, says: [["A", 3_600], ["B", 3_600], ["C", 80]], does: [[10, "취소 A"], [45, "끊김"], [46, "취소 B"], [50, "붙음"]], answers: { A: [null], B: [null], C: [["inserted", 0]] }, order: ["0 A", "41 B", "50 C"] },
  { name: "하루 교체에서 기다리던 말은 새 세션이 받는다", from: ROTATES_AT - 10_000, until: 60, says: [["A", 60], ["B", 3_600]], answers: { A: [null, ["inserted", 0]], B: [["inserted", 0]] }, order: ["0 A", "10 정지 daily_rotation", "35 새 세션", "35 A", "36 B"] },
];
test("잊은 말이 하나도 없으면 잊음을 모르던 판과 같은 차례로 보내고 세션을 바꾼다", async () => {
  for (const talk of TALKS) expect(await orderOf(talk), talk.name).toEqual([...talk.order]);
});

test("잊음을 묻는 읽기가 어느 박자에 한 번 실패하거나 그때부터 줄곧 실패해도 같은 대화의 차례와 시각이 그대로다", async () => {
  for (const talk of TALKS)
    for (const at of new Set(talk.order.map((each) => Number(each.slice(0, each.indexOf(" "))))))
      for (const ends of [true, false]) {
        const does = [...(talk.does ?? []), [at, "못 읽음"] as const, ...(ends ? [[at + 1, "읽힘"] as const] : [])];
        expect(await orderOf({ ...talk, does }), `${talk.name}, ${at}초부터 ${ends ? "한 박자" : "끝까지"}`).toEqual([...talk.order]);
      }
}, 60_000);

test("요청기가 준 원문이 장부의 원문 digest와 다르면 보내지 않고 원문을 0으로 채운다", async () => {
  const w = world();
  await running(w);
  const jobId = w.submit();
  w.sources(jobId, "different body than the ledger digest");
  expect(await w.sender.tick(POLICY)).toEqual({ kind: "skipped", reason: "value_mismatch" });
  expect(w.wire.handed).toEqual([]);
  expect(w.lent[0]!.every((b) => b === 0)).toBe(true);
});

test("다른 실행의 영수증은 반영하지 않는다. 다른 실행기의 세션, 정지 세대를 모름, 접수 닫힘, 연결 없음, 대기 입력 없음은 보내지 않는다", async () => {
  const w = world();
  const s = await running(w);
  expect(await w.sender.tick(POLICY)).toEqual({ kind: "skipped", reason: "no_pending_input" });
  const jobId = w.submit();
  expect(await w.sender.tick({ executorId: "executor/session/0/store-other" })).toEqual({ kind: "skipped", reason: "other_executor" });
  w.intake.generation = null;
  expect(await w.sender.tick(POLICY)).toEqual({ kind: "skipped", reason: "stop_generation_unknown" });
  w.intake.generation = 0;
  w.intake.open = false;
  expect(await w.sender.tick(POLICY)).toEqual({ kind: "skipped", reason: "intake_closed" });
  w.intake.open = true;
  w.wire.connection = null;
  expect(await w.sender.tick(POLICY)).toEqual({ kind: "skipped", reason: "not_linked" });
  w.wire.connection = 1;
  const inputId = inputIdOf(await w.sender.tick(POLICY));
  // 같은 입력 ID를 다른 실행 ID로 답한 영수증(장부가 아는 다른 실행이라 검증은 지난다)은 반영하지 않는다.
  const other = must(w.ledger.admitRun(worker()));
  const otherGen = other.run.runGeneration;
  const result = await receipt(w, { runId: other.run.runId, runGeneration: otherGen }, inputId, "inserted");
  expect(result).toEqual({ kind: "ignored", reason: "run_mismatch" });
  expect(pendingIds(w)).toEqual([jobId]);
  expect(w.ledger.getRun(s.runId)).toMatchObject({ known: true, value: { state: "running" } });
});

test("판 고르기: 세션 입출력 판은 세션 실행기 연결에서만 검증하고(nonce를 쓰지 않고 거절), v1 봉투는 v1 경로로 넘긴다", async () => {
  const w = world();
  const s = await running(w);
  const body = { receipt_id: id(), run_id: s.runId, input_id: id(), outcome: "inserted" as const, refusal: null, decided_at: NOW };
  const head = { recipient: "supervisor", action: "receipt_input" as const, request_id: id(), stop_generation: 0, run_generation: s.runGeneration, issued_at: NOW, body };
  const fromSession = sealSessionEnvelope({ ...head, sender: SESSION_EXECUTOR, nonce: "a".repeat(32) }, executorKeys.privateKey);
  const nonces = new MemoryNonces();
  // 작업자 실행기 연결로 온 세션 입출력 판 봉투: 서명·nonce에 닿지 않고 거절.
  expect(await checkSessionIo(fromSession, WORKER_EXECUTOR, verifyCtx(w, "supervisor", "executor", nonces))).toEqual({ kind: "refused", reason: "not_session_executor" });
  expect(nonces.spent.size).toBe(0);
  // 다른 세션 실행기 이름의 연결로 온 봉투.
  expect(await checkSessionIo(fromSession, "executor/session/0/store-other", verifyCtx(w, "supervisor", "executor", nonces))).toMatchObject({ kind: "refused", reason: "principal_mismatch" });
  // 세션 실행기 연결: 검증한다.
  expect(await checkSessionIo(fromSession, SESSION_EXECUTOR, verifyCtx(w, "supervisor", "executor", new MemoryNonces()))).toMatchObject({ kind: "verified", verified: { action: "receipt_input" } });
  // 장부가 모르는 실행의 넣음 영수증만 따로 가른다. 서명, 주체, 정지 세대, 본문이 어긋났거나 다른 답과 다른 동작이면 다른 봉투처럼 거절한다.
  const stray = { ...body, run_id: id() };
  const sealed = (over: Record<string, unknown> = {}, sender = SESSION_EXECUTOR, key = executorKeys.privateKey) =>
    sealSessionEnvelope({ ...head, body: stray, sender, nonce: "b".repeat(32), ...over } as never, key);
  const checked = (envelope: unknown, principal = SESSION_EXECUTOR) => checkSessionIo(envelope, principal, verifyCtx(w, "supervisor", "executor"));
  expect(await checked(sealed())).toMatchObject({ kind: "unknown_run_receipt", header: { sender: SESSION_EXECUTOR } });
  expect(await checked(sealed({}, SESSION_EXECUTOR, supervisorKeys.privateKey))).toEqual({ kind: "rejected", reason: "bad_signature" });
  expect(await checked({ ...sealed(), body: { ...stray, input_id: id() } })).toEqual({ kind: "rejected", reason: "digest_mismatch" });
  expect(await checked(sealed({ stop_generation: 1 }))).toEqual({ kind: "rejected", reason: "stop_generation_mismatch" });
  expect(await checked(sealed(), "executor/session/0/store-other")).toEqual({ kind: "rejected", reason: "unknown_run" });
  expect(await checked(sealed({ body: { ...stray, outcome: "refused", refusal: "busy" } }))).toEqual({ kind: "rejected", reason: "unknown_run" });
  const call = { call_id: id(), run_id: id(), input_job_id: null, tool: "request_reply", value_digest: digest("값"), value_length: 1 };
  expect(await checked(sealed({ action: "tool_call", body: call }))).toEqual({ kind: "rejected", reason: "unknown_run" });
  // 감독이 내는 동작(session_input)을 세션 실행기가 보내면 계약이 wrong_direction으로 거절한다.
  // v1 봉투와 모르는 판.
  expect(await checkSessionIo(w.sentV1[0], SESSION_EXECUTOR, verifyCtx(w, "supervisor", "executor"))).toEqual({ kind: "v1" });
  expect(await checkSessionIo({ header: { contract: "olive-control/v9" } }, SESSION_EXECUTOR, verifyCtx(w, "supervisor", "executor"))).toEqual({ kind: "refused", reason: "unknown_contract" });
});

test("이 모듈을 쓰는 감독 코드는 연결 판단(판 고르기)·조립(송신기 하나)·서명 포트의 꼴 셋뿐이다", () => {
  const root = new URL("../../../", import.meta.url).pathname;
  const files = new Bun.Glob("src/**/*.ts").scanSync({ cwd: root });
  const users: string[] = [];
  for (const file of files) {
    if (file === "src/supervisor/dispatch/session-input.ts") continue;
    const text = readFileSync(root + file, "utf8");
    if (/session-input\.ts|createSessionInput|checkSessionIo/.test(text)) users.push(file);
  }
  expect(users.sort()).toEqual(["src/supervisor/runtime/boot.ts", "src/supervisor/runtime/signer.ts", "src/supervisor/transport/connections.ts"]);
  const code = (file: string) =>
    readFileSync(root + file, "utf8")
      .split("\n")
      .filter((line) => !line.trim().startsWith("//"))
      .join("\n");
  // 판 고르기는 연결 판단 한 자리, 송신기는 조립의 생성자 자리 하나, 서명 포트는 타입만 쓴다.
  expect(code("src/supervisor/transport/connections.ts").match(/\bcheckSessionIo\(/g)).toHaveLength(1);
  // import·생성자 표의 타입·기본 생성자 세 자리. 부르는 곳은 boot.test.ts가 make.sessionInput 한 자리로 고정한다.
  expect(code("src/supervisor/runtime/boot.ts").match(/\bcreateSessionInput\b/g)).toHaveLength(3);
  expect(code("src/supervisor/runtime/signer.ts")).toContain('import type { SessionSigner } from "../dispatch/session-input.ts";');
  // 원문을 읽는 await 하나 밖에 기다림이 없다(그 뒤 쓰기까지 사이에 다른 await가 없어 lastCheck의 재확인이 낡지 않는다). 자격 틀은 만들지 않는다.
  const self = readFileSync(root + "src/supervisor/dispatch/session-input.ts", "utf8").split("\n").filter((line) => !line.trim().startsWith("//")).join("\n");
  const tickBody = self.slice(self.indexOf("async function tickOnce("), self.indexOf("function ack("));
  expect(tickBody.match(/\bawait\b/g)).toEqual(["await"]);
  expect(tickBody.includes("await ports.source.read(")).toBe(true);
  expect(self.includes("encodeCredentialFrame")).toBe(false);
});
