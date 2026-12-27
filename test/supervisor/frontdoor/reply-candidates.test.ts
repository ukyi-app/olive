// 감독이 만든 답 글 후보(D-233)의 끝까지 시험: 실제 파일 결과 보관소 + 실제 장부 + 실제 현관 링크에서 내부 연산(reply-candidates.ts)이
// 저장·등록·송신하고, 작업자 보고 없이 현관의 candidate_fetch가 같은 후보를 읽어 B-F04 벡터(37바이트)로 조립되는지. 줄 수 없음·답하지
// 않음의 갈래(파일만 있음, 결과 보고만 있음, 다른 입력 연계, 만료 입력, 고아·손상·장애, 같은 고정 문구를 A·B에 낸 뒤 잊기, 등록 없는
// 파일, 거짓 결과 보고 0건)와 중단·재시도(최초 저장 전, 등록 전, 등록 뒤 송신 전, 다시 연 장부, 같은 호출 키 중복)에서 파일·출력·송신
// 수를 대조한다. 송신 경계(조각 읽기·장부 커밋 중 정각), 시계 후퇴 뒤의 닫힘, 같은 digest의 다음 등록, 낸 본문과 등록 입력의 대조, 다른
// 입력의 기록·손상·접수 문 장애의 응답을 따로 본다. 현관 쪽은 계약 공개 면으로 봉한 봉투로 흉내 낸다. ID·시각은 이 시험이 지어낸 값이다.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assembleCandidate, type CandidatePiece, type Envelope, FRONTDOOR_CONTRACT, type JobStatus } from "../../../src/contract/v2/index.ts";
import type { FrontDoorInputSubmitInput, Ledger } from "../../../src/ledger/index.ts";
import { ledgerAnswers } from "../../../src/supervisor/frontdoor/answers.ts";
import { type CandidateNote, ledgerCandidates } from "../../../src/supervisor/frontdoor/candidates.ts";
import { type IntakeGate, ledgerAuthority } from "../../../src/supervisor/frontdoor/effects.ts";
import { createFrontDoorLink, createNonceBook, type FrontDoorLink } from "../../../src/supervisor/frontdoor/link.ts";
import { type OutputOutcome, retryStep } from "../../../src/supervisor/frontdoor/outputs.ts";
import { createReplyCandidates, ledgerReplyClosures, type ReplyLedger, type ReplyRequest, replyContent, replyRequestDigest } from "../../../src/supervisor/frontdoor/reply-candidates.ts";
import { createFileResultBackend } from "../../../src/supervisor/scheduler/result-store-file.ts";
import { type ResultBackend, storeReply, storeResult, sweepReplies } from "../../../src/supervisor/scheduler/result-store.ts";
import { RESTORE_KEY } from "../../../src/ledger/ledger.ts";
import { beginSession, digest, id, must, NOW, open, ready, sendOutput, startedWorker, tempDir, tempPath } from "../../ledger/helpers.ts";

const POLICY = "policy-7";
const HOUR = 3_600_000;
const TEXT = "시험 답입니다.";
const VECTOR = JSON.parse(readFileSync("contracts/fixtures/v2/content/b-f04-reply-v1.json", "utf8")) as { bytes_b64url: string; byte_length: number; sha256: string };
const VECTOR_BYTES = new Uint8Array(Buffer.from(VECTOR.bytes_b64url, "base64url"));
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const POSTED: JobStatus = { state: "confirmed", result: { outcome: "posted" } };

interface World {
  ledger: Ledger;
  dir: string;
  link: FrontDoorLink;
  replies: ReturnType<typeof createReplyCandidates>;
  sent: Envelope[];
  gate: { open: boolean; stop: number | null; fail?: boolean };
  intake: IntakeGate;
  respond: { effect: (e: Envelope) => JobStatus | null; lookup: (e: Envelope) => JobStatus | null };
  fault: Partial<ResultBackend>;
  backend: ResultBackend;
  notes: CandidateNote[];
  clock: { now: number };
  // 링크(봉투)의 시계만 따로 고정할 때(장부 시계만 무효로 만드는 사례). null이면 장부와 같은 시계다.
  linkClock: { fixed: number | null };
  fetch(candidateDigest: string, offset?: number): Promise<CandidatePiece | undefined>;
}

async function world(options: { path?: string; dir?: string; clock?: { now: number }; at?: (point: string) => void } = {}): Promise<World> {
  const clock = options.clock ?? { now: NOW };
  const ledger = ready(open(options.path ?? tempPath(), { clock: () => clock.now, faults: { at: (point) => options.at?.(point) } }));
  const dir = options.dir ?? tempDir();
  const made = createFileResultBackend({ dir, maxRecordBytes: 64 * 1024 });
  if (made.status !== "ok") throw new Error("backend");
  const real = made.backend;
  const fault: Partial<ResultBackend> = {};
  const backend: ResultBackend = {
    putNew: (k, b) => (fault.putNew ?? real.putNew)(k, b),
    read: (k) => (fault.read ?? real.read)(k),
    readRange: (k, o, l) => (fault.readRange ?? real.readRange)(k, o, l),
    remove: (k) => (fault.remove ?? real.remove)(k),
    has: (k) => (fault.has ?? real.has)(k),
    keys: (p) => (fault.keys ?? real.keys)(p),
    pendingKeys: (p) => real.pendingKeys(p),
    readPendingRange: (k, o, l) => real.readPendingRange(k, o, l),
  };
  const supervisor = generateKeyPairSync("ed25519");
  const front = generateKeyPairSync("ed25519");
  const sent: Envelope[] = [];
  const gate: World["gate"] = { open: true, stop: 0 };
  const respond: World["respond"] = { effect: () => POSTED, lookup: () => ({ state: "unknown" }) };
  const notes: CandidateNote[] = [];
  const intake: IntakeGate = {
    intakeOpen: () => {
      if (gate.fail === true) throw new Error("문 읽기 실패");
      return gate.open;
    },
    stopGeneration: () => gate.stop,
  };
  const linkClock: World["linkClock"] = { fixed: null };
  const fromFront = (action: string, body: unknown): Envelope =>
    FRONTDOOR_CONTRACT.seal({ sender: "front-door", recipient: "supervisor", action, request_id: id(), issued_at: linkClock.fixed ?? clock.now, nonce: randomBytes(16).toString("hex"), body }, front.privateKey);
  let link!: FrontDoorLink;
  link = createFrontDoorLink({
    // 조립처럼 장부와 같은 시계다: 봉투의 issued_at과 마지막 장부 확인의 기한을 같은 시계로 잰다.
    now: () => linkClock.fixed ?? clock.now,
    frontDoorKey: () => front.publicKey,
    seal: (input) => FRONTDOOR_CONTRACT.seal(input, supervisor.privateKey),
    random: { bytes: (n) => new Uint8Array(randomBytes(n)) },
    policyRevision: POLICY,
    authority: ledgerAuthority(ledger, intake),
    nonces: createNonceBook(() => NOW),
    send: (envelope) => {
      sent.push(envelope);
      const action = envelope.header.action;
      if (action === "handshake_reply" || action === "candidate_chunk") return;
      const body = envelope.body as { job_id: string; action?: string; request_digest?: string };
      const isLookup = action === "job_lookup";
      const job = isLookup ? { job_id: body.job_id, action: body.action as string, request_digest: body.request_digest as string } : { job_id: body.job_id, action, request_digest: envelope.header.body_digest };
      const status = (isLookup ? respond.lookup : respond.effect)(envelope);
      if (status === null) return;
      queueMicrotask(() => void link.receive(fromFront("job_status", { in_reply_to: envelope.header.request_id, ...job, status })));
    },
    answers: ledgerAnswers(ledger),
    effects: { apply: () => ({ state: "unknown" }) },
    candidates: ledgerCandidates({ ledger, backend, gate: intake, now: () => clock.now, observe: (note) => notes.push(note) }),
    setTimer: (ms, fire) => {
      const t = setTimeout(fire, ms);
      return () => clearTimeout(t);
    },
    replyWaitMs: 20,
  });
  await link.receive(fromFront("handshake", { policy_revision: POLICY }));
  sent.length = 0;
  const replies = createReplyCandidates({ ledger, gate: intake, current: () => link, now: () => clock.now, random: { bytes: (n) => new Uint8Array(randomBytes(n)) }, backend });
  const fetch = async (candidateDigest: string, offset = 0) => {
    const before = sent.length;
    await link.receive(fromFront("candidate_fetch", { candidate_digest: candidateDigest, offset }));
    const chunk = sent.slice(before).find((e) => e.header.action === "candidate_chunk");
    return chunk === undefined ? undefined : (chunk.body as { piece: CandidatePiece }).piece;
  };
  return { ledger, dir, link, replies, sent, gate, intake, respond, fault, backend, notes, clock, linkClock, fetch };
}

function input(ledger: Ledger, over: Partial<FrontDoorInputSubmitInput> = {}): FrontDoorInputSubmitInput {
  const jobId = id();
  const s: FrontDoorInputSubmitInput = {
    sender: "front-door",
    jobId,
    requestDigest: digest(`input_submit ${jobId}`),
    stopGeneration: 0,
    source: "admin",
    sourceRef: { ref: `source-store/${id()}`, digest: digest(`source ${jobId}`), expiresAt: NOW + HOUR },
    now: NOW,
    ...over,
  };
  expect(must(ledger.applyFrontDoorInput(s)).job.outcome).toBe("queued");
  return s;
}

const ask = (inputJobId: string, text = TEXT, key = inputJobId): ReplyRequest => ({ inputJobId, callKey: { producer: "test_reply", key }, text });
const files = (dir: string) => readdirSync(dir).sort();
const sends = (w: World, action = "reply_candidate") => w.sent.filter((e) => e.header.action === action).length;
function tableCounts(path: string) {
  const db = new Database(path, { readonly: true });
  try {
    return db
      .query(
        "SELECT (SELECT COUNT(*) FROM frontdoor_sent_outputs) AS outputs, (SELECT COUNT(*) FROM frontdoor_reply_candidates) AS replies, (SELECT COUNT(*) FROM deliveries WHERE action = 'report_result') AS reports",
      )
      .get();
  } finally {
    db.close();
  }
}

test("B-F04: 내부 연산의 답 글 바이트는 공용 벡터와 같은 37바이트·같은 SHA-256이다. 빈 글·짝 없는 서로게이트는 만들지 않는다", () => {
  const bytes = replyContent(TEXT) as Uint8Array;
  expect(bytes.length).toBe(VECTOR.byte_length);
  expect(Buffer.from(bytes).equals(Buffer.from(VECTOR_BYTES))).toBe(true);
  expect(sha(bytes)).toBe(VECTOR.sha256);
  expect(replyContent("")).toBeNull();
  expect(replyContent("\ud800")).toBeNull();
  expect(new TextDecoder().decode(replyContent('줄\n"따옴"\\') as Uint8Array)).toBe('{"v":1,"text":"줄\\n\\"따옴\\"\\\\"}');
});

test("완료 근거: 실제 파일 보관소 + 실제 장부 + 실제 링크에서 작업자 보고 없이 낸 답 글을 현관이 candidate_fetch로 읽어 B-F04 벡터로 조립한다. 거짓 결과 보고는 0건이다", async () => {
  const path = tempPath();
  const w = await world({ path });
  const s = input(w.ledger);
  const outcome = await w.replies.answer(ask(s.jobId));
  expect(outcome).toMatchObject({ kind: "answered", via: "reply", status: POSTED });
  const envelope = w.sent.find((e) => e.header.action === "reply_candidate") as Envelope;
  expect(envelope.body).toMatchObject({ input_job_id: s.jobId, purpose: "answer", candidate_digest: VECTOR.sha256, stop_generation: 0, execution_generation: 1 });
  expect(Object.keys(envelope.body as object).sort()).toEqual(["candidate_digest", "execution_generation", "input_job_id", "job_id", "purpose", "stop_generation"]);
  const piece = await w.fetch(VECTOR.sha256);
  expect(piece).toMatchObject({ state: "chunk", total: 37 });
  const assembled = assembleCandidate(VECTOR.sha256, [{ answered: true, reply: { in_reply_to: id(), candidate_digest: VECTOR.sha256, offset: 0, piece: piece as CandidatePiece } }]);
  expect(assembled.kind).toBe("complete");
  expect(Buffer.from((assembled as { bytes: Uint8Array }).bytes).equals(Buffer.from(VECTOR_BYTES))).toBe(true);
  expect(await w.fetch(VECTOR.sha256, 37)).toEqual({ state: "unavailable" });
  expect(files(w.dir).length).toBe(1);
  expect(w.notes).toEqual([]);
  w.ledger.close();
  expect(tableCounts(path)).toEqual({ outputs: 1, replies: 1, reports: 0 });
});

test("줄 수 없음(unavailable): 등록 없는 파일만 있음, 결과 보고만 있음(낸 출력 없음), 같은 digest의 낸 출력은 있지만 보관 자리 없음, 등록된 파일이 지워짐", async () => {
  const w = await world();
  const s = input(w.ledger);
  const loose = replyContent("등록 없는 답") as Uint8Array;
  expect(storeReply(w.backend, { outputJobId: id(), inputJobId: s.jobId, digest: sha(loose), body: loose, now: NOW, expiresAt: NOW + HOUR }).status).toBe("stored");
  expect(await w.fetch(sha(loose))).toEqual({ state: "unavailable" });
  // 결과 보고만 있음: 같은 바이트를 작업자 결과로 보관하고 보고를 적었지만 이 현관에 낸 출력이 없다.
  const reported = replyContent("보고만 있는 답") as Uint8Array;
  const run = startedWorker(w.ledger);
  const kept = storeResult(w.backend, { runId: run.runId, owner: id(), digest: sha(reported), body: reported, now: NOW }) as { ref: string };
  must(w.ledger.applyReceipt({ action: "receipt_accepted", receiptId: id(), runId: run.runId, instructionRequestId: run.requestId, instruction: "task_start", bodyDigest: digest("a"), now: NOW }, run.from));
  must(w.ledger.applyReceipt({ action: "receipt_started", receiptId: id(), runId: run.runId, instructionRequestId: run.requestId, bodyDigest: digest("s"), now: NOW }, run.from));
  must(w.ledger.applyReceipt({ action: "receipt_stopped", receiptId: id(), runId: run.runId, exit: "completed", bodyDigest: digest("t"), now: NOW + 1 }, run.from));
  must(w.ledger.recordReport({ reportId: id(), action: "report_result", runId: run.runId, bodyDigest: digest("r"), storedRef: kept.ref, resultDigest: sha(reported), signal: null, now: NOW + 2 }, run.from));
  expect(await w.fetch(sha(reported))).toEqual({ state: "unavailable" });
  // 낸 출력만 있음(작업자 갈래, 보관 자리 없음).
  const issuedOnly = digest("낸 출력만");
  sendOutput(w.ledger, "reply_candidate", { candidateDigest: issuedOnly });
  expect(await w.fetch(issuedOnly)).toEqual({ state: "unavailable" });
  // 등록된 답 글의 파일이 지워짐.
  expect(await w.replies.answer(ask(s.jobId))).toMatchObject({ kind: "answered" });
  expect(await w.fetch(VECTOR.sha256)).toMatchObject({ state: "chunk" });
  const reg = w.ledger.frontDoorReplyCandidate({ producerKind: "test_reply", dedupeKey: s.jobId });
  if (!reg.known || reg.value === null) throw new Error("등록 없음");
  expect(w.backend.remove(`result/${reg.value.storedRef.slice(8)}`).status).toBe("removed");
  expect(await w.fetch(VECTOR.sha256)).toEqual({ state: "unavailable" });
  expect(w.notes).toEqual([]);
});

test("기한·취소·정지: 입력의 원문 만료 1ms 전은 주고 정각은 unavailable이다. 정각에 본 닫힘은 남아 시계를 되돌려도 unavailable이고, 취소된 입력·접수 닫힘·정지 세대가 다른 문은 unavailable이다", async () => {
  const w = await world();
  const s = input(w.ledger);
  expect(await w.replies.answer(ask(s.jobId))).toMatchObject({ kind: "answered" });
  w.clock.now = NOW + HOUR - 1;
  expect(await w.fetch(VECTOR.sha256)).toMatchObject({ state: "chunk" });
  w.clock.now = NOW + HOUR;
  expect(await w.fetch(VECTOR.sha256)).toEqual({ state: "unavailable" });
  w.clock.now = NOW;
  expect(await w.fetch(VECTOR.sha256)).toEqual({ state: "unavailable" });
  expect(w.notes).toEqual([]);

  const u = await world();
  const t = input(u.ledger);
  expect(await u.replies.answer(ask(t.jobId))).toMatchObject({ kind: "answered" });
  expect(await u.fetch(VECTOR.sha256)).toMatchObject({ state: "chunk" });
  u.gate.open = false;
  expect(await u.fetch(VECTOR.sha256)).toEqual({ state: "unavailable" });
  u.gate.open = true;
  u.gate.stop = 1;
  expect(await u.fetch(VECTOR.sha256)).toEqual({ state: "unavailable" });
  u.gate.stop = 0;
  must(u.ledger.applyFrontDoorCancel({ sender: "front-door", jobId: id(), requestDigest: digest("cancel"), inputJobId: t.jobId, now: NOW }));
  expect(await u.fetch(VECTOR.sha256)).toEqual({ state: "unavailable" });
  expect(u.notes).toEqual([]);
});

test("재시작과 시계 후퇴: 정각에 닫힌 것을 본 뒤 파일을 둔 채 더 이른 시계로 장부·접수를 다시 열어도 조회는 닫혀 있다", async () => {
  const path = tempPath();
  const clock = { now: NOW };
  const w = await world({ path, clock });
  const s = input(w.ledger);
  expect(await w.replies.answer(ask(s.jobId))).toMatchObject({ kind: "answered" });
  clock.now = NOW + HOUR;
  expect(await w.fetch(VECTOR.sha256)).toEqual({ state: "unavailable" });
  w.ledger.close();
  const again = await world({ path, dir: w.dir, clock: { now: NOW + HOUR - 1 } });
  expect(files(again.dir).length).toBe(1);
  expect(await again.fetch(VECTOR.sha256)).toEqual({ state: "unavailable" });
  // 등록된 작업을 다시 내지도 않는다.
  expect(await again.replies.answer(ask(s.jobId))).toEqual({ kind: "withheld", reason: "input_closed" });
  expect(again.notes).toEqual([]);
});

test("송신 경계(조각): 파일 읽기를 기한 1ms 전에 시작해 정각에 끝내면 본문 0바이트(unavailable)이고 묻기 횟수를 더 세지 않는다", async () => {
  const w = await world();
  const s = input(w.ledger);
  expect(await w.replies.answer(ask(s.jobId))).toMatchObject({ kind: "answered" });
  w.clock.now = NOW + HOUR - 1;
  w.fault.read = (key) => {
    delete w.fault.read;
    const got = w.backend.read(key);
    w.clock.now = NOW + HOUR;
    return got;
  };
  const before = w.sent.length;
  expect(await w.fetch(VECTOR.sha256)).toEqual({ state: "unavailable" });
  expect(w.sent.slice(before).filter((e) => e.header.action === "candidate_chunk").map((e) => (e.body as { piece: CandidatePiece }).piece)).toEqual([{ state: "unavailable" }]);
  expect(w.notes).toEqual([]);
});

test("송신 경계(출력): 장부 커밋을 기한 1ms 전에 시작해 정각에 끝내면 새 출력 요청은 실리지 않는다(input_closed). 다시 불러도 싣지 않는다", async () => {
  const w = await world();
  const s = input(w.ledger);
  w.clock.now = NOW + HOUR - 1;
  const l = w.ledger;
  const ledger: ReplyLedger = {
    recordFrontDoorOutput: (i) => {
      const written = l.recordFrontDoorOutput(i);
      w.clock.now = NOW + HOUR;
      return written;
    },
    settleFrontDoorPublication: (i) => l.settleFrontDoorPublication(i),
    runEpoch: () => l.runEpoch(),
    frontDoorInputSource: (q) => l.frontDoorInputSource(q),
    peekForgottenBeside: (q) => l.peekForgottenBeside(q),
    peekForgottenBesideStrict: (q) => l.peekForgottenBesideStrict(q),
    frontDoorReplyCandidate: (q) => l.frontDoorReplyCandidate(q),
    frontDoorReplyRefRegistered: (q) => l.frontDoorReplyRefRegistered(q),
    frontDoorSelfCandidateOpen: (q) => l.frontDoorSelfCandidateOpen(q),
    closeExpiredFrontDoorReplies: (q) => l.closeExpiredFrontDoorReplies(q),
  };
  const replies = createReplyCandidates({ ledger, gate: w.intake, current: () => w.link, now: () => w.clock.now, random: { bytes: (n) => new Uint8Array(randomBytes(n)) }, backend: w.backend });
  expect(await replies.answer(ask(s.jobId))).toMatchObject({ kind: "not_sent", reason: "input_closed" });
  expect(sends(w)).toBe(0);
  expect(await replies.answer(ask(s.jobId))).toEqual({ kind: "withheld", reason: "input_closed" });
  expect(sends(w)).toBe(0);
});

test("응답 구분: 등록 입력과 다른 입력의 온전한 기록은 unavailable이고, 실제 본문 손상은 답하지 않는다", async () => {
  const w = await world();
  const s = input(w.ledger);
  const other = input(w.ledger);
  // 다른 입력(other)의 표식으로 보관한 온전한 파일을 s의 등록으로 적는다(낸 본문은 s의 정상 본문).
  const jobId = id();
  const stored = storeReply(w.backend, { outputJobId: jobId, inputJobId: other.jobId, digest: VECTOR.sha256, body: VECTOR_BYTES, now: NOW, expiresAt: NOW + HOUR }) as { ref: string };
  const requestDigest = replyRequestDigest({ inputJobId: s.jobId, candidateDigest: VECTOR.sha256, jobId, stopGeneration: 0, executionGeneration: 1 }) as string;
  must(
    w.ledger.recordFrontDoorOutput({
      recipient: "front-door",
      jobId,
      action: "reply_candidate",
      requestDigest,
      candidateDigest: VECTOR.sha256,
      stopGeneration: 0,
      executionGeneration: 1,
      publication: null,
      now: NOW,
      selfCandidate: { inputJobId: s.jobId, storedRef: stored.ref, expiresAt: NOW + HOUR, producerKind: "tool", dedupeKey: id() },
    }),
  );
  expect(await w.fetch(VECTOR.sha256)).toEqual({ state: "unavailable" });
  expect(w.notes).toEqual([]);

  const v = await world();
  const t = input(v.ledger);
  expect(await v.replies.answer(ask(t.jobId))).toMatchObject({ kind: "answered" });
  const [name] = files(v.dir);
  const bytes = readFileSync(join(v.dir, name as string));
  bytes[bytes.length - 1] ^= 1;
  expect(v.backend.remove(`result/${name}`).status).toBe("removed");
  writeFileSync(join(v.dir, name as string), bytes);
  expect(await v.fetch(VECTOR.sha256)).toBeUndefined();
  expect(v.notes.at(-1)).toEqual({ kind: "unknown", cause: "corrupt" });
});

test("응답 구분: 정상으로 닫힌 접수 문은 unavailable이고, 접수 문을 읽지 못하면(판정 불능) 답하지 않는다. 보관소 장애·장부 시계 무효도 답하지 않는다", async () => {
  const w = await world();
  const s = input(w.ledger);
  expect(await w.replies.answer(ask(s.jobId))).toMatchObject({ kind: "answered" });
  w.gate.open = false;
  expect(await w.fetch(VECTOR.sha256)).toEqual({ state: "unavailable" });
  w.gate.open = true;
  w.gate.fail = true;
  expect(await w.fetch(VECTOR.sha256)).toBeUndefined();
  expect(w.notes.at(-1)).toEqual({ kind: "unknown", cause: "gate" });
  w.gate.fail = false;
  w.fault.read = () => ({ status: "unknown" });
  expect(await w.fetch(VECTOR.sha256)).toBeUndefined();
  expect(w.notes.at(-1)).toEqual({ kind: "unknown", cause: "store" });
  delete w.fault.read;
  w.linkClock.fixed = NOW;
  w.clock.now = Number.NaN;
  expect(await w.fetch(VECTOR.sha256)).toBeUndefined();
  expect(w.notes.at(-1)).toEqual({ kind: "unknown", cause: "clock" });
  w.clock.now = NOW;
  w.linkClock.fixed = null;
  expect(await w.fetch(VECTOR.sha256)).toMatchObject({ state: "chunk" });
});

test("낸 본문과 등록 입력의 대조: 등록과 파일은 입력 B를 가리키지만 낸 효과 줄의 request_digest가 입력 A의 본문이면 본문 0바이트다. A가 닫히고 B가 열려 있어도 같다", async () => {
  const w = await world();
  const a = input(w.ledger);
  const b = input(w.ledger);
  const jobId = id();
  const stored = storeReply(w.backend, { outputJobId: jobId, inputJobId: b.jobId, digest: VECTOR.sha256, body: VECTOR_BYTES, now: NOW, expiresAt: NOW + HOUR }) as { ref: string };
  const ofA = replyRequestDigest({ inputJobId: a.jobId, candidateDigest: VECTOR.sha256, jobId, stopGeneration: 0, executionGeneration: 1 }) as string;
  must(
    w.ledger.recordFrontDoorOutput({
      recipient: "front-door",
      jobId,
      action: "reply_candidate",
      requestDigest: ofA,
      candidateDigest: VECTOR.sha256,
      stopGeneration: 0,
      executionGeneration: 1,
      publication: null,
      now: NOW,
      selfCandidate: { inputJobId: b.jobId, storedRef: stored.ref, expiresAt: NOW + HOUR, producerKind: "tool", dedupeKey: id() },
    }),
  );
  must(w.ledger.applyFrontDoorCancel({ sender: "front-door", jobId: id(), requestDigest: digest("cancel a"), inputJobId: a.jobId, now: NOW }));
  expect(await w.fetch(VECTOR.sha256)).toEqual({ state: "unavailable" });
  expect(w.notes).toEqual([]);
});

test("같은 digest의 자체 등록 둘: 기한이 긴 B의 파일이 확정 부재면 A의 파일로 주고, B를 읽다 장애면 답하지 않는다", async () => {
  const w = await world();
  const a = input(w.ledger);
  const b = input(w.ledger, { sourceRef: { ref: `source-store/${id()}`, digest: digest("b"), expiresAt: NOW + 2 * HOUR } });
  expect(await w.replies.answer(ask(a.jobId))).toMatchObject({ kind: "answered" });
  expect(await w.replies.answer(ask(b.jobId))).toMatchObject({ kind: "answered" });
  const regB = w.ledger.frontDoorReplyCandidate({ producerKind: "test_reply", dedupeKey: b.jobId });
  if (!regB.known || regB.value === null) throw new Error("등록 없음");
  const keyB = `result/${regB.value.storedRef.slice(8)}`;
  expect(await w.fetch(VECTOR.sha256)).toMatchObject({ state: "chunk" });
  w.fault.read = (key) => (key === keyB ? { status: "absent" } : (delete w.fault.read, w.backend.read(key)));
  expect(await w.fetch(VECTOR.sha256)).toMatchObject({ state: "chunk", total: 37 });
  w.fault.read = (key) => (key === keyB ? { status: "unknown" } : { status: "absent" });
  expect(await w.fetch(VECTOR.sha256)).toBeUndefined();
  expect(w.notes.at(-1)).toEqual({ kind: "unknown", cause: "store" });
});

test("같은 고정 문구를 대화 A·B에 낸다: A만 잊으면 B로 여전히 주고, 둘 다 잊으면 unavailable이다. 보존 정리는 잊은 둘의 파일을 지우고 폴더가 빈다", async () => {
  const w = await world();
  const a = input(w.ledger);
  const b = input(w.ledger);
  expect(await w.replies.answer(ask(a.jobId))).toMatchObject({ kind: "answered" });
  expect(await w.replies.answer(ask(b.jobId))).toMatchObject({ kind: "answered" });
  expect(files(w.dir).length).toBe(2);
  must(w.ledger.applyFrontDoorForget({ sender: "front-door", jobId: id(), requestDigest: digest("forget a"), sourceRef: a.sourceRef.ref, now: NOW }));
  expect(await w.fetch(VECTOR.sha256)).toMatchObject({ state: "chunk" });
  // 장부의 보존 목록을 고치지 않고 그대로 넘긴다.
  const retention = () => {
    const read = w.ledger.frontDoorReplyRetention();
    if (!read.known) throw new Error("보존 목록 모름");
    return read.value;
  };
  const first = sweepReplies(w.backend, { registered: retention(), now: NOW, orphanBefore: NOW - HOUR }, ledgerReplyClosures(w.ledger));
  expect(first).toMatchObject({ status: "ok", failed: [] });
  expect((first as unknown as { deleted: string[] }).deleted.length).toBe(1);
  expect(files(w.dir).length).toBe(1);
  expect(await w.fetch(VECTOR.sha256)).toMatchObject({ state: "chunk" });
  must(w.ledger.applyFrontDoorForget({ sender: "front-door", jobId: id(), requestDigest: digest("forget b"), sourceRef: b.sourceRef.ref, now: NOW }));
  expect(await w.fetch(VECTOR.sha256)).toEqual({ state: "unavailable" });
  expect(sweepReplies(w.backend, { registered: retention(), now: NOW, orphanBefore: NOW - HOUR }, ledgerReplyClosures(w.ledger))).toMatchObject({ status: "ok", deleted: [expect.any(String)], failed: [] });
  expect(files(w.dir)).toEqual([]);
});

test("같은 세션의 말을 잊으면 다른 말에 단 대화 도구의 답 글도 닫힌다: 조회, 다시 내기, 새로 내기, 보관이 모두 닫히고 세션이 바뀌어도 같다. 다른 세션의 답과 시험 고정 답은 남는다", async () => {
  const w = await world();
  // 세션 하나에 앞말과 뒷말, 다음 세션에 다른 말.
  const [a, b, c] = [input(w.ledger), input(w.ledger), input(w.ledger)];
  const first = beginSession(w.ledger);
  must(w.ledger.setProcessedSeq({ sessionId: first.sessionId, processedSeq: 2 }));
  const second = beginSession(w.ledger, { previous: first });
  must(w.ledger.setProcessedSeq({ sessionId: second.sessionId, processedSeq: 3 }));
  const tool = (inputJobId: string, text: string, key = id()): ReplyRequest => ({ inputJobId, callKey: { producer: "tool", key }, text });
  const quoting = tool(b.jobId, "앞말에서 옮긴 글");
  const elsewhere = tool(c.jobId, "다음 세션의 답");
  for (const request of [quoting, elsewhere, ask(b.jobId, "고정 답")]) expect(await w.replies.answer(request)).toMatchObject({ kind: "answered" });
  const states = async () => {
    const out: (string | undefined)[] = [];
    for (const text of [quoting.text, elsewhere.text, "고정 답"]) out.push((await w.fetch(sha(replyContent(text)!)))?.state);
    return out;
  };
  expect(await states()).toEqual(["chunk", "chunk", "chunk"]);

  const forgetJob = id();
  must(w.ledger.applyFrontDoorForget({ sender: "front-door", jobId: forgetJob, requestDigest: digest(`forget ${forgetJob}`), sourceRef: a.sourceRef.ref, now: NOW }));
  expect(await states()).toEqual(["unavailable", "chunk", "chunk"]);
  const sentBefore = sends(w);
  expect(await w.replies.answer(quoting)).toEqual({ kind: "withheld", reason: "input_closed" });
  expect(await w.replies.answer(tool(b.jobId, "또 옮긴 글"))).toEqual({ kind: "refused", reason: "input_closed" });
  expect(sends(w)).toBe(sentBefore);
  const list = w.ledger.frontDoorReplyRetention();
  if (!list.known) throw new Error("보존 목록 모름");
  expect(list.value.filter((row) => row.closed).map((row) => row.inputJobId)).toEqual([b.jobId]);
  expect(sweepReplies(w.backend, { registered: list.value, now: NOW, orphanBefore: 0 }, ledgerReplyClosures(w.ledger))).toMatchObject({ status: "ok", deleted: [expect.any(String)], failed: [] });
  expect(files(w.dir).length).toBe(2);
});

test("답 글을 보관하는 사이 같은 세션의 말을 잊으면 등록하지 않고 싣지 않으며 파일도 지운다", async () => {
  const w = await world();
  const [a, b] = [input(w.ledger), input(w.ledger)];
  const s = beginSession(w.ledger);
  must(w.ledger.setProcessedSeq({ sessionId: s.sessionId, processedSeq: 2 }));
  const made = createFileResultBackend({ dir: w.dir, maxRecordBytes: 64 * 1024 });
  if (made.status !== "ok") throw new Error("backend");
  w.fault.putNew = (key, bytes) => {
    must(w.ledger.applyFrontDoorForget({ sender: "front-door", jobId: id(), requestDigest: digest("forget"), sourceRef: a.sourceRef.ref, now: NOW }));
    return made.backend.putNew(key, bytes);
  };
  expect(await w.replies.answer({ inputJobId: b.jobId, callKey: { producer: "tool", key: id() }, text: "앞말에서 옮긴 글" })).toMatchObject({ kind: "not_recorded", reason: "input_expired" });
  expect(sends(w)).toBe(0);
  expect(files(w.dir)).toEqual([]);
});

test("같은 세션의 잊음을 읽지 못해도 대화 도구의 답 글은 나가고 현관이 받아 가며 보관이 남는다. 장부와 접수 허가도 그대로다", async () => {
  // 등록 전의 읽기 하나만, 또는 잊음을 가르는 모든 조회가 실패한다.
  for (const only of ["등록 전", "모두"] as const) {
    let asking = false;
    const w = await world({
      at: (point) => {
        if (only === "모두" ? point === "forget_read" : point === "read" && asking) throw new Error("읽기 오류");
      },
    });
    const b = input(w.ledger);
    const s = beginSession(w.ledger);
    must(w.ledger.setProcessedSeq({ sessionId: s.sessionId, processedSeq: 1, unsettled: [1] }));
    const peek = w.ledger.peekForgottenBeside.bind(w.ledger);
    w.ledger.peekForgottenBeside = (query) => {
      asking = true;
      try {
        return peek(query);
      } finally {
        asking = false;
      }
    };
    const request: ReplyRequest = { inputJobId: b.jobId, callKey: { producer: "tool", key: id() }, text: "보통 답" };
    expect(await w.replies.answer(request), only).toMatchObject({ kind: "answered" });
    expect((await w.fetch(sha(replyContent(request.text)!)))?.state, only).toBe("chunk");
    expect(w.ledger.frontDoorReplyRetention(), only).toMatchObject({ known: true, value: [{ closed: false }] });
    expect([w.ledger.health(), w.ledger.intakeOpen()], only).toEqual([{ writable: true }, true]);
  }
});

test("내지 않음: 이 현관의 queued 입력이 아님·잊음·취소, 빈 글, 상한 초과, 꼴이 틀린 호출 키·원문 칸은 파일·출력·송신이 0이다", async () => {
  const path = tempPath();
  const w = await world({ path });
  const s = input(w.ledger);
  const forgotten = input(w.ledger);
  must(w.ledger.applyFrontDoorForget({ sender: "front-door", jobId: id(), requestDigest: digest("forget"), sourceRef: forgotten.sourceRef.ref, now: NOW }));
  expect(await w.replies.answer(ask(id()))).toEqual({ kind: "refused", reason: "input_closed" });
  expect(await w.replies.answer(ask(forgotten.jobId))).toEqual({ kind: "refused", reason: "input_closed" });
  expect(await w.replies.answer(ask(s.jobId, ""))).toEqual({ kind: "refused", reason: "invalid_request" });
  expect(await w.replies.answer(ask(s.jobId, "가".repeat(6000)))).toEqual({ kind: "refused", reason: "too_large" });
  expect(await w.replies.answer({ ...ask(s.jobId), callKey: { producer: "test_reply", key: "자유 문자열" } })).toEqual({ kind: "refused", reason: "invalid_request" });
  // 시험 고정 답은 입력마다 하나: 키가 그 입력 job_id가 아니면 받지 않는다.
  expect(await w.replies.answer(ask(s.jobId, TEXT, id()))).toEqual({ kind: "refused", reason: "invalid_request" });
  expect(await w.replies.answer({ ...ask(s.jobId), callKey: { producer: "operator", key: id() } } as never)).toEqual({ kind: "refused", reason: "invalid_request" });
  expect(await w.replies.answer({ ...ask(s.jobId), webhook: "https://example.invalid" } as never)).toEqual({ kind: "refused", reason: "invalid_request" });
  expect(files(w.dir)).toEqual([]);
  expect(w.sent).toEqual([]);
  w.ledger.close();
  expect(tableCounts(path)).toEqual({ outputs: 0, replies: 0, reports: 0 });
});

test("중단: 최초 저장 전(보관소 모름)은 파일·출력·송신 0, 저장 뒤 장부 실패는 이 호출의 파일을 지우고 출력·송신 0, 다시 부르면 처음처럼 한 벌을 낸다", async () => {
  const path = tempPath();
  const w = await world({ path });
  const s = input(w.ledger);
  w.fault.putNew = () => ({ status: "unknown" });
  expect(await w.replies.answer(ask(s.jobId))).toEqual({ kind: "unknown", stage: "store" });
  expect(files(w.dir)).toEqual([]);
  delete w.fault.putNew;
  // 저장은 되고 장부 묶음 쓰기가 거절한다(열린 정지 준비는 새 일을 닫는다).
  w.ledger.close();
  const closed = await world({ path, dir: w.dir });
  must(closed.ledger.applyFrontDoorStopPrepare({ sender: "front-door", jobId: id(), requestDigest: digest("stop prepare"), stopGeneration: 1, now: NOW }));
  expect(await closed.replies.answer(ask(s.jobId))).toMatchObject({ kind: "not_recorded" });
  expect(files(closed.dir)).toEqual([]);
  expect(closed.sent).toEqual([]);
  closed.ledger.close();
  expect(tableCounts(path)).toEqual({ outputs: 0, replies: 0, reports: 0 });
});

test("중단: 등록 뒤 송신 전(접수 문 닫힘)은 파일 1·출력 1·송신 0이다. 다시 연 장부에서 같은 호출 키는 같은 job_id로 먼저 묻고, 현관이 모르면 같은 본문을 다시 실어 파일·출력이 늘지 않는다", async () => {
  const path = tempPath();
  const w = await world({ path });
  const s = input(w.ledger);
  w.gate.open = false;
  const first = await w.replies.answer(ask(s.jobId));
  expect(first).toMatchObject({ kind: "not_sent", reason: "intake_closed" });
  const jobId = (first as { attempt: { job: { job_id: string; request_digest: string } } }).attempt.job;
  expect(files(w.dir).length).toBe(1);
  expect(sends(w)).toBe(0);
  w.ledger.close();

  const again = await world({ path, dir: w.dir });
  const resumed = await again.replies.answer(ask(s.jobId));
  expect(resumed).toMatchObject({ kind: "answered", via: "reply", status: POSTED });
  expect((resumed as { attempt: { job: unknown } }).attempt.job).toEqual(jobId);
  expect(again.sent.map((e) => e.header.action)).toEqual(["job_lookup", "reply_candidate"]);
  expect(again.sent[1]!.header.body_digest).toBe(jobId.request_digest);
  // 현관이 이미 확정했으면 다시 싣지 않는다.
  again.respond.lookup = () => POSTED;
  expect(await again.replies.answer(ask(s.jobId))).toMatchObject({ kind: "answered", via: "lookup", status: POSTED });
  expect(sends(again)).toBe(1);
  expect(files(again.dir).length).toBe(1);
  // 같은 호출 키에 다른 내용은 충돌이다.
  expect(await again.replies.answer(ask(s.jobId, "다른 답"))).toEqual({ kind: "refused", reason: "conflict" });
  expect(await again.replies.answer({ ...ask(input(again.ledger).jobId), callKey: { producer: "test_reply", key: s.jobId } })).toEqual({ kind: "refused", reason: "invalid_request" });
  // 대화 도구의 같은 호출 키를 다른 입력에 쓰면 충돌이다.
  const toolKey = id();
  expect(await again.replies.answer({ inputJobId: s.jobId, callKey: { producer: "tool", key: toolKey }, text: "도구 답" })).toMatchObject({ kind: "answered" });
  expect(await again.replies.answer({ inputJobId: input(again.ledger).jobId, callKey: { producer: "tool", key: toolKey }, text: "도구 답" })).toEqual({ kind: "refused", reason: "conflict" });
  expect(await again.fetch(VECTOR.sha256)).toMatchObject({ state: "chunk" });
  again.ledger.close();
  expect(tableCounts(path)).toEqual({ outputs: 2, replies: 2, reports: 0 });
});

test("목적: 낸 때의 목적이 장부의 digest로 남는다. 다시 연 장부에서 부탁에 목적이 없어도 이미 낸 start의 내용을 주고 start로 다시 낸다. answer로 낸 것도 같다", async () => {
  for (const [issued, later] of [["start", undefined], ["start", "answer"], ["answer", "start"]] as const) {
    const path = tempPath();
    const w = await world({ path });
    const s = input(w.ledger);
    // 현관의 답을 받지 못한 채 끝난다.
    w.respond.effect = () => null;
    expect(await w.replies.answer({ ...ask(s.jobId), purpose: issued })).toMatchObject({ kind: "answered", via: "lookup", status: { state: "unknown" } });
    const first = w.sent.find((e) => e.header.action === "reply_candidate") as Envelope;
    expect(first.body).toMatchObject({ purpose: issued });
    w.ledger.close();

    const again = await world({ path, dir: w.dir });
    expect(await again.fetch(VECTOR.sha256)).toMatchObject({ state: "chunk", total: 37 });
    expect(await again.replies.answer({ ...ask(s.jobId), ...(later === undefined ? {} : { purpose: later }) })).toMatchObject({ kind: "answered", via: "reply", status: POSTED });
    const resent = again.sent.filter((e) => e.header.action === "reply_candidate");
    expect(resent.map((e) => [e.body, e.header.body_digest])).toEqual([[first.body, first.header.body_digest]]);
    again.ledger.close();
    expect(tableCounts(path)).toEqual({ outputs: 1, replies: 1, reports: 0 });
  }
  const w = await world();
  expect(await w.replies.answer({ ...ask(input(w.ledger).jobId), purpose: "done" as never })).toEqual({ kind: "refused", reason: "invalid_request" });
});

test("재시도의 문: 등록된 작업은 세대가 바뀌었거나 입력이 닫혔거나 파일이 없으면 다시 내지 않고 새 job_id도 만들지 않는다", async () => {
  const path = tempPath();
  const w = await world({ path });
  const s = input(w.ledger);
  w.respond.effect = () => null;
  expect(await w.replies.answer(ask(s.jobId))).toMatchObject({ kind: "answered", via: "lookup", status: { state: "unknown" } });
  w.gate.stop = 1;
  expect(await w.replies.answer(ask(s.jobId))).toEqual({ kind: "withheld", reason: "generation_changed" });
  w.gate.stop = 0;
  const [name] = files(w.dir);
  expect(w.backend.remove(`result/${name}`).status).toBe("removed");
  expect(await w.replies.answer(ask(s.jobId))).toEqual({ kind: "withheld", reason: "stored_unavailable" });
  must(w.ledger.applyFrontDoorCancel({ sender: "front-door", jobId: id(), requestDigest: digest("cancel"), inputJobId: s.jobId, now: NOW }));
  expect(await w.replies.answer(ask(s.jobId))).toEqual({ kind: "withheld", reason: "input_closed" });
  expect(sends(w)).toBe(1);
  w.ledger.close();
  expect(tableCounts(path)).toEqual({ outputs: 1, replies: 1, reports: 0 });
});

test("배정 job_id의 좁은 경로(assigned): test_reply만 싣고, 꼴이 틀리거나 입력과 같은 job_id는 받지 않으며, 표식 세대가 지금과 다르면 보관·장부 쓰기 전에 withheld, 등록이 다른 job_id면 conflict다", async () => {
  const path = tempPath();
  const w = await world({ path });
  const s = input(w.ledger);
  let reads = 0;
  let draws = 0;
  const counted = new Proxy(w.ledger, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (key === "frontDoorReplyCandidate") reads += 1;
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as Ledger;
  const random = {
    bytes: (n: number) => {
      draws += 1;
      return new Uint8Array(randomBytes(n));
    },
  };
  const replies = createReplyCandidates({ ledger: counted, gate: w.intake, current: () => w.link, now: () => w.clock.now, random, backend: w.backend });
  const assigned = (jobId: string = id(), stopGeneration = 0, executionGeneration = 1) => ({ jobId, stopGeneration, executionGeneration });
  // 대화 도구(tool)는 job_id를 정해 넘기지 못한다. 장부를 읽기 전에 거절한다.
  expect(await replies.answer({ inputJobId: s.jobId, callKey: { producer: "tool", key: id() }, text: TEXT, assigned: assigned() })).toEqual({ kind: "refused", reason: "invalid_request" });
  for (const jobId of [id().toUpperCase(), id().slice(0, 35), `${id()}\n`, s.jobId]) {
    expect({ jobId, outcome: await replies.answer({ ...ask(s.jobId), assigned: assigned(jobId) }) }).toEqual({ jobId, outcome: { kind: "refused", reason: "invalid_request" } });
  }
  expect(reads).toBe(0);
  // 표식의 세대가 지금 세대(정지 0, 실행 1)와 다르면 옛 표식의 답을 새 세대의 작업으로 내지 않는다.
  expect(await replies.answer({ ...ask(s.jobId), assigned: assigned(id(), 1, 1) })).toEqual({ kind: "withheld", reason: "generation_changed" });
  expect(await replies.answer({ ...ask(s.jobId), assigned: assigned(id(), 0, 2) })).toEqual({ kind: "withheld", reason: "generation_changed" });
  expect(files(w.dir)).toEqual([]);
  expect(w.sent).toEqual([]);
  // 배정 job_id로 처음 내면 난수를 쓰지 않고 그 job_id로 낸다.
  const first = assigned();
  expect(await replies.answer({ ...ask(s.jobId), assigned: first })).toMatchObject({ kind: "answered", attempt: { job: { job_id: first.jobId } } });
  expect(draws).toBe(0);
  // 같은 호출 키의 등록이 다른 job_id면 묻기·싣기 없이 conflict다.
  const before = w.sent.length;
  expect(await replies.answer({ ...ask(s.jobId), assigned: assigned() })).toEqual({ kind: "refused", reason: "conflict" });
  expect(w.sent.length).toBe(before);
  expect(files(w.dir).length).toBe(1);
  w.ledger.close();
  expect(tableCounts(path)).toEqual({ outputs: 1, replies: 1, reports: 0 });
});

test("같은 호출 키를 기다리지 않고 두 번 부르면 출력·등록·파일은 한 벌이다", async () => {
  const path = tempPath();
  const w = await world({ path });
  const s = input(w.ledger);
  const [one, two] = await Promise.all([w.replies.answer(ask(s.jobId)), w.replies.answer(ask(s.jobId))]);
  const jobOf = (o: unknown) => (o as { attempt: { job: { job_id: string } } }).attempt.job.job_id;
  expect(jobOf(one)).toBe(jobOf(two));
  expect(files(w.dir).length).toBe(1);
  w.ledger.close();
  expect(tableCounts(path)).toEqual({ outputs: 1, replies: 1, reports: 0 });
});

test("송신 경계(마지막 장부 확인): 확인 트랜잭션을 기한 1ms 전에 시작해 커밋 직전에 정각이 되면 링크가 그 닫힘을 장부에 적는다. 출력 요청 0건, 조각 묻기는 본문 없는 unavailable이고, 더 이른 시계로 다시 열어도 본문 0바이트다", async () => {
  // 출력: 묶음 쓰기는 기한 전, 마지막 확인(frontdoor_reply_check)이 커밋하는 사이 정각이 된다.
  const hook = { at: (_point: string) => {} };
  const path = tempPath();
  const w = await world({ path, at: (point) => hook.at(point) });
  const end = NOW + 20;
  const s = input(w.ledger, { sourceRef: { ref: `source-store/${id()}`, digest: digest("synthetic"), expiresAt: end } });
  w.clock.now = end - 1;
  hook.at = (point) => {
    if (point === "frontdoor_reply_check:before_commit") w.clock.now = end;
  };
  const issued = await w.replies.answer(ask(s.jobId));
  expect(issued).toMatchObject({ kind: "not_sent", reason: "input_closed" });
  hook.at = () => {};
  expect(sends(w)).toBe(0);
  expect(sends(w, "job_lookup")).toBe(0);
  expect(w.sent).toEqual([]);
  expect(retryStep(issued as OutputOutcome, { intakeOpen: true, stopGeneration: 0, executionGeneration: 1 })).toBe("discard");
  expect(w.ledger.frontDoorReplyRetention()).toMatchObject({ known: true, value: [{ closed: true }] });
  w.ledger.close();
  const restarted = await world({ path, dir: w.dir, clock: { now: end - 1 } });
  expect(restarted.ledger.frontDoorSelfCandidate({ recipient: "front-door", candidateDigest: VECTOR.sha256 })).toEqual({ known: true, value: [] });
  expect(await restarted.fetch(VECTOR.sha256)).toEqual({ state: "unavailable" });

  // 조각: 등록·송신은 기한 전에 끝났고, 묻기의 마지막 확인이 커밋하는 사이 정각이 된다. 처음부터 정각에 시작한 묻기와 같은 답이다.
  const hook2 = { at: (_point: string) => {} };
  const path2 = tempPath();
  const v = await world({ path: path2, at: (point) => hook2.at(point) });
  const t = input(v.ledger, { sourceRef: { ref: `source-store/${id()}`, digest: digest("synthetic"), expiresAt: end } });
  expect(await v.replies.answer(ask(t.jobId))).toMatchObject({ kind: "answered" });
  v.clock.now = end - 1;
  hook2.at = (point) => {
    if (point === "frontdoor_reply_check:before_commit") v.clock.now = end;
  };
  const before = v.sent.length;
  expect(await v.fetch(VECTOR.sha256)).toEqual({ state: "unavailable" });
  hook2.at = () => {};
  expect(v.sent.slice(before).map((e) => e.header.action)).toEqual(["candidate_chunk"]);
  expect(v.ledger.frontDoorReplyRetention()).toMatchObject({ known: true, value: [{ closed: true }] });
  v.ledger.close();
  const reopened = await world({ path: path2, dir: v.dir, clock: { now: end - 1 } });
  expect(await reopened.fetch(VECTOR.sha256)).toEqual({ state: "unavailable" });
  // 같은 사례에서 기한 전에 끝나면 37바이트를 준다(위 거절이 기한 대조 때문임을 보인다).
  const hook3 = { at: (_point: string) => {} };
  const u = await world({ at: (point) => hook3.at(point) });
  const r = input(u.ledger, { sourceRef: { ref: `source-store/${id()}`, digest: digest("synthetic"), expiresAt: end } });
  expect(await u.replies.answer(ask(r.jobId))).toMatchObject({ kind: "answered" });
  u.clock.now = end - 2;
  hook3.at = (point) => {
    if (point === "frontdoor_reply_check:before_commit") u.clock.now = end - 1;
  };
  expect(await u.fetch(VECTOR.sha256)).toMatchObject({ state: "chunk", total: 37 });
});

test("송신 경계: 같은 digest의 등록이 둘이면 링크가 본 만료로 앞 등록만 닫고 같은 묻기에 다음 등록의 조각을 준다", async () => {
  const hook = { at: (_point: string) => {} };
  const w = await world({ at: (point) => hook.at(point) });
  const end = NOW + 20;
  const a = input(w.ledger, { sourceRef: { ref: `source-store/${id()}`, digest: digest("a"), expiresAt: end } });
  const b = input(w.ledger, { sourceRef: { ref: `source-store/${id()}`, digest: digest("b"), expiresAt: end + HOUR } });
  expect(await w.replies.answer(ask(a.jobId))).toMatchObject({ kind: "answered" });
  expect(await w.replies.answer(ask(b.jobId))).toMatchObject({ kind: "answered" });
  // 늦게 닫히는 b가 먼저다. b를 읽지 못하게 해 a가 처음 고른 조각이 되게 한다.
  const kept = w.ledger.frontDoorReplyRetention();
  if (!kept.known) throw new Error("보존 목록 모름");
  const refB = kept.value.find((row) => row.inputJobId === b.jobId)?.ref as string;
  w.clock.now = end - 1;
  let checks = 0;
  const made = createFileResultBackend({ dir: w.dir, maxRecordBytes: 64 * 1024 });
  if (made.status !== "ok") throw new Error("backend");
  const direct = made.backend;
  let hidden = true;
  w.fault.read = (key) => (hidden && key.endsWith(refB.slice("results/".length)) ? { status: "absent" } : direct.read(key));
  // a의 마지막 확인이 커밋하는 사이 정각이 되고, 그 뒤로는 b를 읽을 수 있다.
  hook.at = (point) => {
    if (point !== "frontdoor_reply_check:before_commit") return;
    checks += 1;
    if (checks === 1) {
      w.clock.now = end;
      hidden = false;
    }
  };
  expect(await w.fetch(VECTOR.sha256)).toMatchObject({ state: "chunk", total: 37 });
  hook.at = () => {};
  const after = w.ledger.frontDoorReplyRetention();
  if (!after.known) throw new Error("보존 목록 모름");
  expect(after.value.map((row) => [row.inputJobId, row.closed]).sort()).toEqual([[a.jobId, true], [b.jobId, false]].sort());
});

test("송신 경계의 시계 장애: 마지막 확인 뒤 봉하기 직전 시계만 무효이면 만료로 확정하지 않는다. 출력은 eligibility_unknown(다시 냄), 조각 묻기는 답하지 않음이고 등록은 열린 채다", async () => {
  const hook = { at: (_point: string) => {} };
  const w = await world({ at: (point) => hook.at(point) });
  const s = input(w.ledger);
  hook.at = (point) => {
    if (point === "frontdoor_reply_check:before_commit") w.clock.now = Number.NaN;
  };
  const issued = await w.replies.answer(ask(s.jobId));
  hook.at = () => {};
  w.clock.now = NOW;
  expect(issued).toMatchObject({ kind: "not_sent", reason: "eligibility_unknown" });
  expect(w.sent).toEqual([]);
  expect(retryStep(issued as OutputOutcome, { intakeOpen: true, stopGeneration: 0, executionGeneration: 1 })).toBe("resend");
  expect(w.ledger.frontDoorReplyRetention()).toMatchObject({ known: true, value: [{ closed: false }] });
  expect(await w.replies.answer(ask(s.jobId))).toMatchObject({ kind: "answered" });

  hook.at = (point) => {
    if (point === "frontdoor_reply_check:before_commit") w.clock.now = Number.NaN;
  };
  const before = w.sent.length;
  expect(await w.fetch(VECTOR.sha256)).toBeUndefined();
  hook.at = () => {};
  w.clock.now = NOW;
  expect(w.sent.slice(before)).toEqual([]);
  expect(await w.fetch(VECTOR.sha256)).toMatchObject({ state: "chunk", total: 37 });
});

test("송신 경계: 링크가 본 만료의 닫힘을 장부가 적지 못하면 출력은 eligibility_unknown, 조각 묻기는 답하지 않는다", async () => {
  const hook = { at: (_point: string) => {} };
  const w = await world({ at: (point) => hook.at(point) });
  const end = NOW + 20;
  const s = input(w.ledger, { sourceRef: { ref: `source-store/${id()}`, digest: digest("synthetic"), expiresAt: end } });
  expect(await w.replies.answer(ask(s.jobId))).toMatchObject({ kind: "answered" });
  w.clock.now = end - 1;
  hook.at = (point) => {
    if (point === "frontdoor_reply_check:before_commit") w.clock.now = end;
    if (point === "frontdoor_reply_expire:before_commit") throw new Error("주입한 실패");
  };
  const before = w.sent.length;
  expect(await w.fetch(VECTOR.sha256)).toBeUndefined();
  expect(w.sent.slice(before)).toEqual([]);
  expect(w.notes.at(-1)).toEqual({ kind: "unknown", cause: "ledger" });
});

test("만료 정리: 정리기가 기한 경과를 판정하면 지우기 전에 닫힘 관측을 장부에 적는다. 지우기가 실패한 뒤 더 이른 시계로 다시 열어도 닫혀 있다", async () => {
  const path = tempPath();
  const w = await world({ path });
  const end = NOW + 20;
  const s = input(w.ledger, { sourceRef: { ref: `source-store/${id()}`, digest: digest("synthetic"), expiresAt: end } });
  expect(await w.replies.answer(ask(s.jobId))).toMatchObject({ kind: "answered" });
  w.clock.now = end;
  const list = w.ledger.frontDoorReplyRetention();
  if (!list.known) throw new Error("보존 목록 모름");
  expect(list.value).toMatchObject([{ closed: false, closesAt: end }]);
  w.fault.remove = () => ({ status: "unknown" });
  const swept = sweepReplies(w.backend, { registered: list.value, now: end, orphanBefore: 0 }, ledgerReplyClosures(w.ledger));
  expect(swept).toMatchObject({ status: "ok", deleted: [], failed: [list.value[0]?.ref] });
  expect(files(w.dir).length).toBe(1);
  const closed = w.ledger.frontDoorReplyRetention();
  expect(closed).toMatchObject({ known: true, value: [{ closed: true }] });
  w.ledger.close();
  const again = await world({ path, dir: w.dir, clock: { now: end - 1 } });
  expect(await again.fetch(VECTOR.sha256)).toEqual({ state: "unavailable" });
  // 다음 정리는 닫힌 등록의 파일을 지운다.
  const next = again.ledger.frontDoorReplyRetention();
  if (!next.known) throw new Error("보존 목록 모름");
  expect(sweepReplies(again.backend, { registered: next.value, now: end - 1, orphanBefore: 0 }, ledgerReplyClosures(again.ledger))).toMatchObject({ status: "ok", deleted: [list.value[0]?.ref], failed: [] });
  expect(files(again.dir)).toEqual([]);
});

test("만료 정리: 장부가 닫힘을 적지 않으면(장부 시각으로 아직 열림, 장부 실패) 지우지 않고 failed로 남긴다", async () => {
  const w = await world();
  const end = NOW + 20;
  const s = input(w.ledger, { sourceRef: { ref: `source-store/${id()}`, digest: digest("synthetic"), expiresAt: end } });
  expect(await w.replies.answer(ask(s.jobId))).toMatchObject({ kind: "answered" });
  const list = w.ledger.frontDoorReplyRetention();
  if (!list.known) throw new Error("보존 목록 모름");
  const ref = list.value[0]?.ref;
  // 정리기의 시계가 앞서도 장부 시각(end - 1)으로는 열려 있다.
  w.clock.now = end - 1;
  expect(sweepReplies(w.backend, { registered: list.value, now: end, orphanBefore: 0 }, ledgerReplyClosures(w.ledger))).toEqual({ status: "ok", deleted: [], failed: [ref], mismatched: [] });
  expect(sweepReplies(w.backend, { registered: list.value, now: end, orphanBefore: 0 }, { close: () => null })).toEqual({ status: "ok", deleted: [], failed: [ref], mismatched: [] });
  expect(sweepReplies(w.backend, { registered: list.value, now: end, orphanBefore: 0 }, { close: () => { throw new Error("장부 장애"); } })).toEqual({ status: "ok", deleted: [], failed: [ref], mismatched: [] });
  expect(files(w.dir).length).toBe(1);
  expect(await w.fetch(VECTOR.sha256)).toMatchObject({ state: "chunk", total: 37 });
});

test("만료 정리: 폴더 동기화나 파일 목록 읽기가 실패해도 그 전에 본 만료의 닫힘은 장부에 적혀 있다. 더 이른 시계로 다시 열어도 본문 0바이트다", async () => {
  for (const broken of ["sync", "keys"] as const) {
    const path = tempPath();
    const w = await world({ path });
    const end = NOW + 20;
    const s = input(w.ledger, { sourceRef: { ref: `source-store/${id()}`, digest: digest("synthetic"), expiresAt: end } });
    expect(await w.replies.answer(ask(s.jobId))).toMatchObject({ kind: "answered" });
    w.clock.now = end;
    const list = w.ledger.frontDoorReplyRetention();
    if (!list.known) throw new Error("보존 목록 모름");
    const backend: ResultBackend = { ...w.backend, [broken]: () => ({ status: "unknown" }) };
    expect({ broken, swept: sweepReplies(backend, { registered: list.value, now: end, orphanBefore: 0 }, ledgerReplyClosures(w.ledger)) }).toEqual({ broken, swept: { status: "unknown" } });
    expect(w.ledger.frontDoorReplyRetention()).toMatchObject({ known: true, value: [{ closed: true }] });
    expect(files(w.dir).length).toBe(1);
    w.ledger.close();
    const again = await world({ path, dir: w.dir, clock: { now: end - 1 } });
    expect({ broken, piece: await again.fetch(VECTOR.sha256) }).toEqual({ broken, piece: { state: "unavailable" } });
  }
});

test("후보 조회의 접수 문: 열려 있는데 정지 세대를 읽지 못하면(null) 세대 어긋남으로 보지 않고 답하지 않는다. 등록된 답 글의 다시 내기도 거두지 않고 모름이다", async () => {
  const w = await world();
  const s = input(w.ledger);
  expect(await w.replies.answer(ask(s.jobId))).toMatchObject({ kind: "answered" });
  w.gate.stop = null;
  const before = w.sent.length;
  expect(await w.fetch(VECTOR.sha256)).toBeUndefined();
  expect(w.sent.slice(before)).toEqual([]);
  expect(w.notes.at(-1)).toEqual({ kind: "unknown", cause: "gate" });
  expect(await w.replies.answer(ask(s.jobId))).toEqual({ kind: "unknown", stage: "ledger" });
  // 닫힌 문은 세대를 보지 않고 줄 수 없음이다.
  w.gate.open = false;
  expect(await w.fetch(VECTOR.sha256)).toEqual({ state: "unavailable" });
  w.gate.open = true;
  w.gate.stop = 0;
  expect(await w.fetch(VECTOR.sha256)).toMatchObject({ state: "chunk", total: 37 });
});

test("묻기의 쓰기: 자체 등록이 없는 digest와 열린 등록만 있는 묻기는 쓰기 트랜잭션을 열지 않고, 새 만료를 볼 때만 닫힘을 적는다. 다음 후보 동작은 그대로다", async () => {
  const points: string[] = [];
  const w = await world({ at: (point) => points.push(point) });
  const a = input(w.ledger);
  const b = input(w.ledger, { sourceRef: { ref: `source-store/${id()}`, digest: digest("b"), expiresAt: NOW + 2 * HOUR } });
  expect(await w.replies.answer(ask(a.jobId))).toMatchObject({ kind: "answered" });
  expect(await w.replies.answer(ask(b.jobId))).toMatchObject({ kind: "answered" });
  const lookups = () => points.filter((p) => p === "frontdoor_reply_lookup:before_commit").length;
  points.length = 0;
  expect(w.ledger.frontDoorSelfCandidate({ recipient: "front-door", candidateDigest: digest("없는 글") })).toEqual({ known: true, value: [] });
  expect(lookups()).toBe(0);
  const open = w.ledger.frontDoorSelfCandidate({ recipient: "front-door", candidateDigest: VECTOR.sha256 });
  expect(open).toMatchObject({ known: true, value: [{ inputJobId: b.jobId }, { inputJobId: a.jobId }] });
  expect(lookups()).toBe(0);
  // a만 기한이 지났다: 이 묻기 한 번만 쓰기이고 b는 그대로 준다.
  w.clock.now = NOW + HOUR;
  expect(w.ledger.frontDoorSelfCandidate({ recipient: "front-door", candidateDigest: VECTOR.sha256 })).toMatchObject({ known: true, value: [{ inputJobId: b.jobId }] });
  expect(lookups()).toBe(1);
  expect(w.ledger.frontDoorSelfCandidate({ recipient: "front-door", candidateDigest: VECTOR.sha256 })).toMatchObject({ known: true, value: [{ inputJobId: b.jobId }] });
  expect(lookups()).toBe(1);
  const kept = w.ledger.frontDoorReplyRetention();
  if (!kept.known) throw new Error("보존 목록 모름");
  expect(kept.value.map((row) => [row.inputJobId, row.closed]).sort()).toEqual([[a.jobId, true], [b.jobId, false]].sort());
  // 시계가 물러나도 a는 닫혀 있다.
  w.clock.now = NOW;
  expect(w.ledger.frontDoorSelfCandidate({ recipient: "front-door", candidateDigest: VECTOR.sha256 })).toMatchObject({ known: true, value: [{ inputJobId: b.jobId }] });
  expect(await w.fetch(VECTOR.sha256)).toMatchObject({ state: "chunk", total: 37 });
});

test("고아 정리: 거절된 호출이 만든 자리를 다른 호출이 재사용해 등록했으면 지우지 않는다(같은 출력 UUID)", async () => {
  const w = await world();
  const s = input(w.ledger);
  const same = createReplyCandidates({ ledger: w.ledger, gate: w.intake, current: () => w.link, now: () => w.clock.now, random: { bytes: (n) => new Uint8Array(n).fill(7) }, backend: w.backend });
  const call = (key: string): ReplyRequest => ({ inputJobId: s.jobId, text: TEXT, callKey: { producer: "tool", key } });
  const keyA = id();
  const keyB = id();
  w.ledger.beginRestore(RESTORE_KEY);
  const a = same.answer(call(keyA));
  ready(w.ledger);
  const b = same.answer(call(keyB));
  const [outA, outB] = await Promise.all([a, b]);
  expect(outA).toMatchObject({ kind: "not_recorded" });
  expect(outB).toMatchObject({ kind: "answered" });
  expect(w.ledger.frontDoorReplyCandidate({ producerKind: "tool", dedupeKey: keyB })).toMatchObject({ known: true, value: { dedupeKey: keyB } });
  expect(files(w.dir).length).toBe(1);
  expect(await w.fetch(VECTOR.sha256)).toMatchObject({ state: "chunk", total: 37 });
});

test("고아 정리: 등록을 읽지 못하면 지우지 않는다(기한 정리에 맡긴다). 등록이 없다고 읽히면 지운다", async () => {
  const w = await world();
  const s = input(w.ledger);
  const l = w.ledger;
  const refused = (i: Parameters<Ledger["recordFrontDoorOutput"]>[0]) => (void i, { ok: false as const, reason: "ledger_unwritable" as const });
  const base = {
    recordFrontDoorOutput: refused,
    settleFrontDoorPublication: (i: Parameters<Ledger["settleFrontDoorPublication"]>[0]) => l.settleFrontDoorPublication(i),
    runEpoch: () => l.runEpoch(),
    frontDoorInputSource: (q: Parameters<Ledger["frontDoorInputSource"]>[0]) => l.frontDoorInputSource(q),
    peekForgottenBeside: (q: Parameters<Ledger["peekForgottenBeside"]>[0]) => l.peekForgottenBeside(q),
    peekForgottenBesideStrict: (q: Parameters<Ledger["peekForgottenBesideStrict"]>[0]) => l.peekForgottenBesideStrict(q),
    frontDoorReplyCandidate: (q: Parameters<Ledger["frontDoorReplyCandidate"]>[0]) => l.frontDoorReplyCandidate(q),
    frontDoorSelfCandidateOpen: (q: Parameters<Ledger["frontDoorSelfCandidateOpen"]>[0]) => l.frontDoorSelfCandidateOpen(q),
    closeExpiredFrontDoorReplies: (q: Parameters<Ledger["closeExpiredFrontDoorReplies"]>[0]) => l.closeExpiredFrontDoorReplies(q),
  };
  const unknown: ReplyLedger = { ...base, frontDoorReplyRefRegistered: () => ({ known: false, reason: "db_error" }) };
  const make = (ledger: ReplyLedger) => createReplyCandidates({ ledger, gate: w.intake, current: () => w.link, now: () => w.clock.now, random: { bytes: (n) => new Uint8Array(randomBytes(n)) }, backend: w.backend });
  expect(await make(unknown).answer(ask(s.jobId))).toMatchObject({ kind: "not_recorded" });
  expect(files(w.dir).length).toBe(1);
  const absent: ReplyLedger = { ...base, frontDoorReplyRefRegistered: (q) => l.frontDoorReplyRefRegistered(q) };
  expect(await make(absent).answer(ask(s.jobId, "다른 답"))).toMatchObject({ kind: "not_recorded" });
  expect(files(w.dir).length).toBe(1);
});
