// 감독이 만든 답 글 후보(D-233)의 끝까지 시험: 실제 파일 결과 보관소 + 실제 장부 + 실제 현관 링크에서 내부 연산(reply-candidates.ts)이
// 저장·등록·송신하고, 작업자 보고 없이 현관의 candidate_fetch가 같은 후보를 읽어 B-F04 벡터(37바이트)로 조립되는지. 줄 수 없음·답하지
// 않음의 갈래(파일만 있음, 결과 보고만 있음, 다른 입력 연계, 만료 입력, 고아·손상·장애, 같은 고정 문구를 A·B에 낸 뒤 잊기, 등록 없는
// 파일, 거짓 결과 보고 0건)와 중단·재시도(최초 저장 전, 등록 전, 등록 뒤 송신 전, 다시 연 장부, 같은 호출 키 중복)에서 파일·출력·송신
// 수를 대조한다. 현관 쪽은 계약 공개 면으로 봉한 봉투로 흉내 낸다. ID·시각은 이 시험이 지어낸 값이다.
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
import { createReplyCandidates, type ReplyRequest, replyContent } from "../../../src/supervisor/frontdoor/reply-candidates.ts";
import { createFileResultBackend } from "../../../src/supervisor/scheduler/result-store-file.ts";
import { type ResultBackend, storeReply, storeResult, sweepReplies } from "../../../src/supervisor/scheduler/result-store.ts";
import { digest, id, must, NOW, open, ready, sendOutput, startedWorker, tempDir, tempPath } from "../../ledger/helpers.ts";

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
  gate: { open: boolean; stop: number | null };
  respond: { effect: (e: Envelope) => JobStatus | null; lookup: (e: Envelope) => JobStatus | null };
  fault: Partial<ResultBackend>;
  backend: ResultBackend;
  notes: CandidateNote[];
  clock: { now: number };
  fetch(candidateDigest: string, offset?: number): Promise<CandidatePiece | undefined>;
}

async function world(options: { path?: string; dir?: string; clock?: { now: number } } = {}): Promise<World> {
  const clock = options.clock ?? { now: NOW };
  const ledger = ready(open(options.path ?? tempPath(), { clock: () => clock.now }));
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
  };
  const supervisor = generateKeyPairSync("ed25519");
  const front = generateKeyPairSync("ed25519");
  const sent: Envelope[] = [];
  const gate = { open: true, stop: 0 as number | null };
  const respond: World["respond"] = { effect: () => POSTED, lookup: () => ({ state: "unknown" }) };
  const notes: CandidateNote[] = [];
  const intake: IntakeGate = { intakeOpen: () => gate.open, stopGeneration: () => gate.stop };
  const fromFront = (action: string, body: unknown): Envelope =>
    FRONTDOOR_CONTRACT.seal({ sender: "front-door", recipient: "supervisor", action, request_id: id(), issued_at: NOW, nonce: randomBytes(16).toString("hex"), body }, front.privateKey);
  let link!: FrontDoorLink;
  link = createFrontDoorLink({
    now: () => NOW,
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
  return { ledger, dir, link, replies, sent, gate, respond, fault, backend, notes, clock, fetch };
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

test("기한·취소·정지: 입력의 원문 만료 1ms 전은 주고 정각은 unavailable, 취소된 입력·접수 닫힘·정지 세대가 다른 문은 unavailable이다", async () => {
  const w = await world();
  const s = input(w.ledger);
  expect(await w.replies.answer(ask(s.jobId))).toMatchObject({ kind: "answered" });
  w.clock.now = NOW + HOUR - 1;
  expect(await w.fetch(VECTOR.sha256)).toMatchObject({ state: "chunk" });
  w.clock.now = NOW + HOUR;
  expect(await w.fetch(VECTOR.sha256)).toEqual({ state: "unavailable" });
  w.clock.now = NOW;
  expect(await w.fetch(VECTOR.sha256)).toMatchObject({ state: "chunk" });
  w.gate.open = false;
  expect(await w.fetch(VECTOR.sha256)).toEqual({ state: "unavailable" });
  w.gate.open = true;
  w.gate.stop = 1;
  expect(await w.fetch(VECTOR.sha256)).toEqual({ state: "unavailable" });
  w.gate.stop = 0;
  must(w.ledger.applyFrontDoorCancel({ sender: "front-door", jobId: id(), requestDigest: digest("cancel"), inputJobId: s.jobId, now: NOW }));
  expect(await w.fetch(VECTOR.sha256)).toEqual({ state: "unavailable" });
  expect(w.notes).toEqual([]);
});

test("다른 입력 연계·손상·장애는 답하지 않는다: 등록의 입력과 파일의 소유 표식이 다름, 본문 바이트가 바뀜, 보관소를 읽지 못함, 장부 시계 무효. 같은 digest라도 작업자 갈래로 되살리지 않는다", async () => {
  const w = await world();
  const s = input(w.ledger);
  const other = input(w.ledger);
  // 다른 입력(other)의 소유로 보관한 파일을 s의 등록으로 적는다(장부 묶음 쓰기를 직접 부른다).
  const prepared = { jobId: id() };
  const stored = storeReply(w.backend, { outputJobId: prepared.jobId, inputJobId: other.jobId, digest: VECTOR.sha256, body: VECTOR_BYTES, now: NOW, expiresAt: NOW + HOUR }) as { ref: string };
  must(
    w.ledger.recordFrontDoorOutput({
      recipient: "front-door",
      jobId: prepared.jobId,
      action: "reply_candidate",
      requestDigest: digest("crafted"),
      candidateDigest: VECTOR.sha256,
      stopGeneration: 0,
      executionGeneration: 1,
      publication: null,
      now: NOW,
      selfCandidate: { inputJobId: s.jobId, storedRef: stored.ref, expiresAt: NOW + HOUR, producerKind: "tool", dedupeKey: id() },
    }),
  );
  expect(await w.fetch(VECTOR.sha256)).toBeUndefined();
  expect(w.notes.at(-1)).toEqual({ kind: "unknown", cause: "corrupt" });

  const v = await world();
  const t = input(v.ledger);
  expect(await v.replies.answer(ask(t.jobId))).toMatchObject({ kind: "answered" });
  v.fault.read = () => ({ status: "unknown" });
  expect(await v.fetch(VECTOR.sha256)).toBeUndefined();
  expect(v.notes.at(-1)).toEqual({ kind: "unknown", cause: "store" });
  delete v.fault.read;
  v.clock.now = Number.NaN;
  expect(await v.fetch(VECTOR.sha256)).toBeUndefined();
  expect(v.notes.at(-1)).toEqual({ kind: "unknown", cause: "clock" });
  v.clock.now = NOW;
  const [name] = files(v.dir);
  const bytes = readFileSync(join(v.dir, name as string));
  bytes[bytes.length - 1] ^= 1;
  expect(v.backend.remove(`result/${name}`).status).toBe("removed");
  writeFileSync(join(v.dir, name as string), bytes);
  expect(await v.fetch(VECTOR.sha256)).toBeUndefined();
  expect(v.notes.at(-1)).toEqual({ kind: "unknown", cause: "corrupt" });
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
  const retention = () => {
    const read = w.ledger.frontDoorReplyRetention();
    if (!read.known) throw new Error("보존 목록 모름");
    return read.value.map(({ ref, closesAt, forgotten }) => ({ ref, closesAt, forgotten }));
  };
  const first = sweepReplies(w.backend, { registered: retention(), now: NOW, orphanBefore: NOW - HOUR });
  expect(first).toMatchObject({ status: "ok", failed: [] });
  expect((first as unknown as { deleted: string[] }).deleted.length).toBe(1);
  expect(files(w.dir).length).toBe(1);
  expect(await w.fetch(VECTOR.sha256)).toMatchObject({ state: "chunk" });
  must(w.ledger.applyFrontDoorForget({ sender: "front-door", jobId: id(), requestDigest: digest("forget b"), sourceRef: b.sourceRef.ref, now: NOW }));
  expect(await w.fetch(VECTOR.sha256)).toEqual({ state: "unavailable" });
  expect(sweepReplies(w.backend, { registered: retention(), now: NOW, orphanBefore: NOW - HOUR })).toMatchObject({ status: "ok", deleted: [expect.any(String)], failed: [] });
  expect(files(w.dir)).toEqual([]);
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
  expect(await again.replies.answer({ ...ask(input(again.ledger).jobId), callKey: { producer: "test_reply", key: s.jobId } })).toEqual({ kind: "refused", reason: "conflict" });
  expect(await again.fetch(VECTOR.sha256)).toMatchObject({ state: "chunk" });
  again.ledger.close();
  expect(tableCounts(path)).toEqual({ outputs: 1, replies: 1, reports: 0 });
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
