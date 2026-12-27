// 후보 내용 조회(candidate_fetch)의 답 시험: 장부의 판정 읽기(frontDoorCandidateRef, 이 현관에 낸 후보만), 결과 보관소의 32KiB 조각,
// 줄 수 없음의 한 값(낸 적 없음·모름·지움), 답하지 않음(보관소 모름·묻기 상한), 연결을 거친 candidate_chunk, 내용이 기록에 남지 않음.
// ID·digest·시각·내용은 이 시험이 지어낸 값이다.
import { expect, test } from "bun:test";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { executorName, limits as v1Limits } from "../../../src/contract/v1/index.ts";
import { assembleCandidate, type CandidateFetchOutcome, type CandidatePiece, type Envelope, FRONTDOOR_CONTRACT, limits } from "../../../src/contract/v2/index.ts";
import type { Ledger } from "../../../src/ledger/index.ts";
import { ledgerAnswers } from "../../../src/supervisor/frontdoor/answers.ts";
import { CANDIDATE_FETCH_MAX_PER_WINDOW, CANDIDATE_FETCH_WINDOW_MS, type CandidateNote, IntakeUnopened, ledgerCandidates, type PublicationBytes } from "../../../src/supervisor/frontdoor/candidates.ts";
import { type CandidateReply, createFrontDoorLink, createNonceBook, type FrontDoorCandidates, HELD_FETCH_MS, HELD_FETCHES_MAX } from "../../../src/supervisor/frontdoor/link.ts";
import { createFrontDoorOutputs } from "../../../src/supervisor/frontdoor/outputs.ts";
import { type PublicationKind, publicationFields } from "../../../src/supervisor/frontdoor/publication-output.ts";
import { openArtifactStore } from "../../../src/supervisor/scheduler/artifact-store.ts";
import { createFileResultBackend } from "../../../src/supervisor/scheduler/result-store-file.ts";
import { deleteStored, type ResultBackend, storeResult } from "../../../src/supervisor/scheduler/result-store.ts";
import { digest, id, must, NOW, open, ready, sendOutput, startedWorker, tempDir, tempPath, worker } from "../../ledger/helpers.ts";

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const UNAVAILABLE: CandidatePiece = { state: "unavailable" };

// 결과 하나를 보관소에 두고 장부에 그 결과 보고(stored_ref·result_digest)를 적는다. 낸 출력은 적지 않는다.
function stored(content: Uint8Array) {
  const ledger = open(tempPath());
  const made = createFileResultBackend({ dir: tempDir(), maxRecordBytes: 2 * 1024 * 1024 });
  if (made.status !== "ok") throw new Error("backend");
  const backend: ResultBackend = made.backend;
  const s = startedWorker(ledger);
  const contentDigest = sha(content);
  const kept = storeResult(backend, { runId: s.runId, owner: id(), digest: contentDigest, body: content, now: NOW });
  if (kept.status !== "stored") throw new Error(`store: ${kept.status}`);
  must(ledger.applyReceipt({ action: "receipt_accepted", receiptId: id(), runId: s.runId, instructionRequestId: s.requestId, instruction: "task_start", bodyDigest: digest("accepted"), now: NOW }, s.from));
  must(ledger.applyReceipt({ action: "receipt_started", receiptId: id(), runId: s.runId, instructionRequestId: s.requestId, bodyDigest: digest("started"), now: NOW }, s.from));
  must(ledger.applyReceipt({ action: "receipt_stopped", receiptId: id(), runId: s.runId, exit: "completed", bodyDigest: digest("stopped"), now: NOW + 1 }, s.from));
  must(ledger.recordReport({ reportId: id(), action: "report_result", runId: s.runId, bodyDigest: digest("report"), storedRef: kept.ref, resultDigest: contentDigest, signal: null, now: NOW + 2 }, s.from));
  return { ledger, backend, contentDigest, ref: kept.ref, runId: s.runId };
}

function port(ledger: Ledger, backend: ResultBackend, now: () => number = () => NOW) {
  const notes: CandidateNote[] = [];
  return { candidates: ledgerCandidates({ ledger, backend, gate: { intakeOpen: () => true, stopGeneration: () => 0 }, now, observe: (note) => notes.push(note) }), notes };
}

test("장부 판정(frontDoorCandidateRef): 이 현관에 낸 출력의 후보 digest이고 그 digest를 보관한 자리가 있을 때만 자리를 낸다", () => {
  const s = stored(new TextEncoder().encode("답 글 내용"));
  // 보관은 됐지만 현관에 낸 적이 없다.
  expect(s.ledger.frontDoorCandidateRef({ recipient: "front-door", candidateDigest: s.contentDigest })).toEqual({ known: true, value: null });
  sendOutput(s.ledger, "reply_candidate", { candidateDigest: s.contentDigest });
  expect(s.ledger.frontDoorCandidateRef({ recipient: "front-door", candidateDigest: s.contentDigest })).toEqual({ known: true, value: { ref: s.ref } });
  // 냈지만 보관한 자리가 없는 digest.
  const orphan = digest("보관 안 된 후보");
  sendOutput(s.ledger, "approval_card_request", { candidateDigest: orphan });
  expect(s.ledger.frontDoorCandidateRef({ recipient: "front-door", candidateDigest: orphan })).toEqual({ known: true, value: null });
  // 진행 표시는 후보가 없어 아무 digest도 열지 않는다.
  sendOutput(s.ledger, "progress_update");
  expect(s.ledger.frontDoorCandidateRef({ recipient: "front-door", candidateDigest: digest("candidate") })).toEqual({ known: true, value: null });
});

test("조각: 낸 후보의 내용을 물은 위치부터 32KiB까지 주고 현관의 조립이 완료로 판정한다. 내용 밖의 위치는 줄 수 없음이다", () => {
  // 결과 보관소가 받는 가장 큰 본문(계약 v1 결과 상한 16KiB)이다. 조각 상한(32KiB)보다 작아 지금의 후보는 한 조각이다.
  expect(v1Limits.RESULT_MAX_BYTES).toBeLessThanOrEqual(limits.CANDIDATE_MAX_BYTES);
  const content = new Uint8Array(randomBytes(v1Limits.RESULT_MAX_BYTES));
  const s = stored(content);
  sendOutput(s.ledger, "publication_candidate", { candidateDigest: s.contentDigest, runId: s.runId });
  const { candidates } = port(s.ledger, s.backend);
  const outcomes: CandidateFetchOutcome[] = [];
  for (let offset = 0; offset < content.length; offset += limits.CANDIDATE_CHUNK_MAX_BYTES) {
    const piece = candidates.piece(s.contentDigest, offset);
    expect(piece).toMatchObject({ state: "chunk", total: content.length });
    expect(Buffer.from((piece as { chunk_b64url: string }).chunk_b64url, "base64url").length).toBe(Math.min(limits.CANDIDATE_CHUNK_MAX_BYTES, content.length - offset));
    outcomes.push({ answered: true, reply: { in_reply_to: id(), candidate_digest: s.contentDigest, offset, piece: piece as CandidatePiece } });
  }
  expect(outcomes.length).toBe(Math.ceil(content.length / limits.CANDIDATE_CHUNK_MAX_BYTES));
  const assembled = assembleCandidate(s.contentDigest, outcomes);
  expect(assembled.kind).toBe("complete");
  expect(sha((assembled as { bytes: Uint8Array }).bytes)).toBe(s.contentDigest);
  // 중간 위치는 그 위치부터 끝까지다(현관이 앞 조각의 끝을 다음 위치로 쓴다).
  expect(candidates.piece(s.contentDigest, 100)).toEqual({ state: "chunk", total: content.length, chunk_b64url: Buffer.from(content.subarray(100)).toString("base64url") });
  expect(candidates.piece(s.contentDigest, content.length)).toEqual(UNAVAILABLE);

  const small = stored(new TextEncoder().encode("짧은 답"));
  sendOutput(small.ledger, "reply_candidate", { candidateDigest: small.contentDigest });
  const short = port(small.ledger, small.backend).candidates;
  expect(short.piece(small.contentDigest, 0)).toEqual({ state: "chunk", total: 10, chunk_b64url: Buffer.from("짧은 답").toString("base64url") });
  expect(short.piece(small.contentDigest, 10)).toEqual(UNAVAILABLE);
});

test("줄 수 없음은 한 값이다: 낸 적 없는 digest, 모르는 digest, 낸 뒤 보관소에서 지운 내용은 모두 같은 unavailable이다", () => {
  const s = stored(new TextEncoder().encode("보관만 된 결과"));
  const { candidates, notes } = port(s.ledger, s.backend);
  const answers = [candidates.piece(s.contentDigest, 0), candidates.piece(digest("아무도 모르는 글"), 0)];
  sendOutput(s.ledger, "reply_candidate", { candidateDigest: s.contentDigest });
  expect(candidates.piece(s.contentDigest, 0)).toMatchObject({ state: "chunk" });
  expect(deleteStored(s.backend, s.ref)).toEqual({ status: "deleted" });
  answers.push(candidates.piece(s.contentDigest, 0));
  expect(answers).toEqual([UNAVAILABLE, UNAVAILABLE, UNAVAILABLE]);
  expect(notes).toEqual([]);
});

test("답하지 않음: 보관소를 읽지 못하면 모름이고(unavailable로 바꾸지 않는다), 묻기는 감독 전체에서 창마다 상한까지만 답한다", () => {
  const s = stored(new TextEncoder().encode("답 글"));
  sendOutput(s.ledger, "reply_candidate", { candidateDigest: s.contentDigest });
  const broken: ResultBackend = { ...s.backend, read: () => ({ status: "unknown" }) };
  const failing = port(s.ledger, broken);
  expect(failing.candidates.piece(s.contentDigest, 0)).toBeUndefined();
  expect(failing.notes).toEqual([{ kind: "unknown", cause: "store" }]);

  let now = NOW;
  const limited = port(s.ledger, s.backend, () => now);
  for (let i = 0; i < CANDIDATE_FETCH_MAX_PER_WINDOW; i++) expect(limited.candidates.piece(i % 2 === 0 ? s.contentDigest : digest(`추측 ${i}`), 0)).toBeDefined();
  expect(limited.candidates.piece(s.contentDigest, 0)).toBeUndefined();
  expect(limited.notes).toEqual([{ kind: "limited" }]);
  now = NOW + CANDIDATE_FETCH_WINDOW_MS - 1;
  expect(limited.candidates.piece(s.contentDigest, 0)).toBeUndefined();
  now = NOW + CANDIDATE_FETCH_WINDOW_MS;
  expect(limited.candidates.piece(s.contentDigest, 0)).toMatchObject({ state: "chunk" });
});

// 묶음을 보관하는 시간(168시간).
const KEPT_MS = 168 * 3_600_000;

// 입력 하나가 맡긴 작성 실행과 보관된 묶음. 후보는 실제 송신기로 장부에 적는다(붙은 링크가 없어 싣지는 않는다).
function bundled(bytes: Uint8Array = new TextEncoder().encode("변경 묶음")) {
  const time = { at: NOW };
  const real = ready(open(tempPath(), { clock: () => time.at }));
  const owner = id();
  const source = { ref: `source-store/${id()}`, digest: digest("원문"), expiresAt: NOW + 3_600_000 };
  must(real.applyFrontDoorInput({ sender: "front-door", jobId: owner, requestDigest: digest("입력"), stopGeneration: 0, source: "admin", sourceRef: source, now: NOW }));
  const dir = tempDir();
  const made = createFileResultBackend({ dir, maxRecordBytes: 32_768 });
  const opened = openArtifactStore(dir, createFileResultBackend);
  if (made.status !== "ok" || !opened.ok) throw new Error("보관소");
  const store = opened.store;
  const contentDigest = sha(bytes);
  // 작성 실행 하나를 받고 그 묶음을 보관한다.
  const author = (inputRequestId: string | null = owner, storedAt = NOW) => {
    const { runId } = must(real.admitRun(worker({ role: "code_author", executorId: executorName("code_author", "0", "store-a"), inputRequestId }))).run;
    expect(store.keep({ runId, digest: contentDigest, bytes }, owner, storedAt)).toBeNull();
    return runId;
  };
  const runId = author();
  const gate = { open: true, stop: 0, broken: false, unopened: false };
  const state = { reading: () => {}, store: "real" as "real" | "unknown" | "missing", overrides: {} as Record<string, unknown> };
  const reads: string[] = [];
  const ledger = new Proxy(real, {
    get(target, name) {
      const value = Reflect.get(target, name, target);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => (reads.push(String(name)), Object.hasOwn(state.overrides, name) ? state.overrides[String(name)] : value.apply(target, args));
    },
  }) as Ledger;
  const outputs = createFrontDoorOutputs({ ledger: real, gate: { intakeOpen: () => true, stopGeneration: () => 0 }, current: () => undefined, now: () => time.at, random: { bytes: (n) => new Uint8Array(randomBytes(n)) } });
  const issue = async (run = runId, input = owner, kind: PublicationKind = "pull_request"): Promise<string> => {
    const sent = await outputs.issue({ action: "publication_candidate", fields: publicationFields(run, contentDigest, input, kind) });
    if (sent.kind !== "unanswered") throw new Error(sent.kind);
    return sent.attempt.job.job_id;
  };
  const notes: CandidateNote[] = [];
  const portOf = (withStore: boolean, reviews?: PublicationBytes) =>
    ledgerCandidates({
      ledger,
      backend: made.backend,
      ...(reviews === undefined ? {} : { reviews }),
      ...(withStore ? { artifacts: { read: (run: string, wanted: string) => (state.reading(), state.store === "real" ? store.read(run, wanted) : { status: state.store }) } } : {}),
      gate: {
        intakeOpen: () => {
          if (gate.broken) throw new Error("latched");
          if (gate.unopened) throw new IntakeUnopened();
          return gate.open;
        },
        stopGeneration: () => gate.stop,
        onOpened: () => () => {},
      },
      now: () => time.at,
      observe: (note) => notes.push(note),
    });
  const candidates = portOf(true);
  return { real, time, owner, source, runId, author, contentDigest, gate, state, reads, issue, notes, portOf, ask: (offset = 0) => given(candidates.piece(contentDigest, offset)) };
}
const given = (reply: ReturnType<FrontDoorCandidates["piece"]>): CandidateReply | undefined => {
  if (reply?.state === "unopened") throw new Error("접수를 열지 않았다");
  return reply;
};
type Bundled = ReturnType<typeof bundled>;
// 링크가 봉투에 옮기는 조각의 칸. 기한과 다시 판정은 싣지 않는다.
const onWire = (reply: CandidateReply | undefined): CandidatePiece => {
  if (reply?.state !== "chunk") throw new Error("조각이 아니다");
  return { state: "chunk", total: reply.total, chunk_b64url: reply.chunk_b64url };
};

test("게시 후보: 낸 묶음을 32KiB 조각으로 주고 현관의 조립이 같은 바이트로 끝난다. 내기 전에는 보관돼 있어도 주지 않는다", async () => {
  const bytes = new Uint8Array(randomBytes(70_000));
  const w = bundled(bytes);
  expect(w.ask()).toEqual(UNAVAILABLE);
  await w.issue();
  const outcomes = [0, 32_768, 65_536].map((offset): CandidateFetchOutcome => ({ answered: true, reply: { in_reply_to: id(), candidate_digest: w.contentDigest, offset, piece: onWire(w.ask(offset)) } }));
  const assembled = assembleCandidate(w.contentDigest, outcomes);
  expect(assembled.kind === "complete" && Buffer.compare(assembled.bytes, bytes)).toBe(0);
  expect(w.ask(70_000)).toEqual(UNAVAILABLE);
  expect(w.notes).toEqual([]);
});

test("게시 후보: 지문이 같아도 낸 출력의 작업, 실행, 입력이 그 게시 줄의 것이 아니면 주지 않는다", async () => {
  const cases: [string, (w: Bundled) => unknown][] = [
    ["출력 없이 게시 줄만 있음", (w) => must(w.real.recordPublication({ frontJobId: id(), candidateDigest: w.contentDigest, runId: w.runId, now: NOW }))],
    ["실행이 없는 출력", (w) => sendOutput(w.real, "publication_candidate", { candidateDigest: w.contentDigest })],
    ["본문이 그 실행의 것이 아닌 출력", (w) => sendOutput(w.real, "publication_candidate", { candidateDigest: w.contentDigest, runId: w.runId })],
    ["다른 입력으로 낸 출력", (w) => w.issue(w.runId, id())],
    ["맡긴 입력이 없는 실행", (w) => w.issue(w.author(null))],
    ["답 글로 낸 같은 지문", (w) => sendOutput(w.real, "reply_candidate", { candidateDigest: w.contentDigest })],
  ];
  for (const [label, prepare] of cases) {
    const w = bundled();
    await prepare(w);
    expect([label, w.ask(), w.notes]).toEqual([label, UNAVAILABLE, []]);
  }
});

test("게시 후보: 취소, 잊기, 확정, 세대가 바뀐 뒤에는 주지 않고, 만료 뒤에는 준다. 읽지 못하거나 접수가 닫혀 있으면 답하지 않는다", async () => {
  const chunk = { state: "chunk", total: 13, chunk_b64url: Buffer.from("변경 묶음").toString("base64url"), closesAt: NOW + KEPT_MS, expired: expect.any(Function) };
  const settle = (outcome: "posted" | "not_posted") => (w: Bundled, jobId: string) =>
    must(w.real.settleFrontDoorPublication({ recipient: "front-door", jobId, outcome, prNumber: outcome === "posted" ? 17 : null, now: NOW }));
  const unread = (name: string) => (w: Bundled) => void (w.state.overrides[name] = { known: false, reason: "io_error" });
  const silent = (cause: string) => [undefined, [{ kind: "unknown", cause }]];
  const cases: [string, (w: Bundled, jobId: string) => unknown, unknown][] = [
    ["그대로", () => undefined, [chunk, []]],
    ["만료", (w) => void (w.time.at = w.source.expiresAt + 1), [chunk, []]],
    ["취소", (w) => must(w.real.cancelInput(w.owner, NOW)), [UNAVAILABLE, []]],
    ["잊기", (w) => must(w.real.applyFrontDoorForget({ sender: "front-door", jobId: id(), requestDigest: digest("잊기"), sourceRef: w.source.ref, now: NOW })), [UNAVAILABLE, []]],
    ["올림", settle("posted"), [UNAVAILABLE, []]],
    ["올리지 않음", settle("not_posted"), [UNAVAILABLE, []]],
    ["정지 세대가 바뀜", (w) => void (w.gate.stop = 1), [UNAVAILABLE, []]],
    ["실행 세대가 바뀜", (w) => void (w.state.overrides.runEpoch = { known: true, value: 2 }), [UNAVAILABLE, []]],
    ["보관소에서 지워짐", (w) => void (w.state.store = "missing"), [UNAVAILABLE, []]],
    ["접수가 닫힘", (w) => void (w.gate.open = false), silent("gate")],
    ["접수 문을 읽지 못함", (w) => void (w.gate.broken = true), silent("gate")],
    ["보관소를 읽지 못함", (w) => void (w.state.store = "unknown"), silent("store")],
    ...["publications", "getRun", "frontDoorSentOutput", "frontDoorSentJob", "inputSource", "runEpoch"].map((name): [string, (w: Bundled) => unknown, unknown] => [name, unread(name), silent("ledger")]),
  ];
  for (const [label, change, expected] of cases) {
    const w = bundled();
    await change(w, await w.issue());
    expect<unknown[]>([label, w.ask(), w.notes]).toEqual([label, ...(expected as unknown[])]);
  }
});

test("게시 후보: 보관 기한 정각부터는 정리가 지우기 전이라도 주지 않는다. 읽는 동안 지났거나 봉하기 직전에 지난 것도 같고, 시각을 모르면 답하지 않는다", async () => {
  const until = NOW + KEPT_MS;
  const w = bundled();
  await w.issue();
  w.time.at = until - 1;
  const last = w.ask()!;
  expect(last).toMatchObject({ state: "chunk", closesAt: until });
  // 링크가 본 시각이 이 포트의 시계보다 앞서도 그 시각으로 다시 판정한다.
  expect(last.expired!(until)).toEqual(UNAVAILABLE);
  w.state.reading = () => void (w.time.at = until);
  expect(w.ask()).toEqual(UNAVAILABLE);
  expect(w.ask()).toEqual(UNAVAILABLE);
  expect(w.notes).toEqual([]);

  const blind = bundled();
  await blind.issue();
  blind.state.reading = () => void (blind.time.at = Number.NaN);
  expect(blind.ask()).toBeUndefined();
  expect(blind.notes).toEqual([{ kind: "unknown", cause: "clock" }]);

  // 같은 묶음을 나중에 보관한 실행이 있으면 그것으로 준다.
  const two = bundled();
  await two.issue();
  await two.issue(two.author(two.owner, NOW + 1));
  two.time.at = until;
  expect(two.ask()).toMatchObject({ state: "chunk", closesAt: until + 1 });
});

test("게시 후보: 같은 묶음을 낸 실행이 둘이면 하나가 끝나도 다른 하나의 것으로 준다. 보관소가 없는 감독은 장부를 더 읽지 않는다", async () => {
  const w = bundled();
  const first = await w.issue();
  await w.issue(w.author());
  must(w.real.settleFrontDoorPublication({ recipient: "front-door", jobId: first, outcome: "not_posted", prNumber: null, now: NOW }));
  expect(w.ask()).toMatchObject({ state: "chunk" });
  w.reads.length = 0;
  expect(w.portOf(false).piece(w.contentDigest, 0)).toEqual(UNAVAILABLE);
  expect(w.reads).toEqual(["frontDoorSelfCandidate", "frontDoorCandidateRef"]);
});

test("PR 리뷰의 후보: 리뷰로 낸 것만 리뷰의 바이트로 주고 읽은 기한을 정각부터 지킨다. 종류가 다르거나 리뷰를 맡지 않는 감독이면 줄 수 없음이다", async () => {
  const until = NOW + 5_000;
  const asked: [string, string][] = [];
  const bytes = new TextEncoder().encode("변경 묶음");
  const reviews: PublicationBytes = { read: (run, wanted) => (asked.push([run, wanted]), { status: "ok", bytes, expiresAt: until }) };
  const w = bundled(bytes);
  const only = w.portOf(false, reviews);
  expect(only.piece(w.contentDigest, 0)).toEqual(UNAVAILABLE);
  await w.issue(w.runId, w.owner, "pull_request_review");
  const reply = only.piece(w.contentDigest, 0)!;
  expect(reply).toMatchObject({ state: "chunk", total: bytes.length, chunk_b64url: Buffer.from(bytes).toString("base64url"), closesAt: until });
  expect(asked).toEqual([[w.runId, w.contentDigest]]);
  expect(reply.state === "chunk" && reply.expired!(until)).toEqual(UNAVAILABLE);
  expect(w.portOf(true).piece(w.contentDigest, 0)).toEqual(UNAVAILABLE);
  expect(w.portOf(true, reviews).piece(w.contentDigest, 0)).toMatchObject({ closesAt: until });
  for (const [status, expected] of [["missing", UNAVAILABLE], ["unknown", undefined]] as const) expect(w.portOf(true, { read: () => ({ status }) }).piece(w.contentDigest, 0)).toEqual(expected);
  must(w.real.cancelInput(w.owner, NOW));
  expect(only.piece(w.contentDigest, 0)).toEqual(UNAVAILABLE);

  const change = bundled(bytes);
  await change.issue();
  expect(change.portOf(false, reviews).piece(change.contentDigest, 0)).toEqual(UNAVAILABLE);
});

test("PR 리뷰의 후보: 같은 내용을 낸 실행이 둘이면 어느 쪽이 없거나 읽히지 않아도 다른 쪽으로 준다. 줄 수 있는 것이 끝까지 없으면, 하나라도 읽지 못했을 때만 답하지 않는다", async () => {
  const bytes = new TextEncoder().encode("변경 묶음");
  const w = bundled(bytes);
  const runs = [w.runId, w.author()];
  for (const run of runs) await w.issue(run, w.owner, "pull_request_review");
  const unread: CandidateNote = { kind: "unknown", cause: "store" };
  const piece = (status: (run: string) => "ok" | "missing" | "unknown") => {
    w.notes.length = 0;
    const read: PublicationBytes["read"] = (run) => {
      const is = status(run);
      return is === "ok" ? { status: is, bytes, expiresAt: NOW + 5_000 } : { status: is };
    };
    return [w.portOf(false, { read }).piece(w.contentDigest, 0)?.state, [...w.notes]];
  };
  for (const lost of runs) {
    for (const status of ["unknown", "missing"] as const) expect(piece((run) => (run === lost ? status : "ok"))).toEqual(["chunk", []]);
    expect(piece((run) => (run === lost ? "unknown" : "missing"))).toEqual([undefined, [unread]]);
  }
  expect(piece(() => "unknown")).toEqual([undefined, [unread]]);
  expect(piece(() => "missing")).toEqual(["unavailable", []]);
});

// 감독 링크 하나와 현관 쪽 봉투. candidates가 없으면 후보 포트 없는 연결이다.
async function linked(candidates?: FrontDoorCandidates, now: () => number = () => NOW) {
  const supervisor = generateKeyPairSync("ed25519");
  const front = generateKeyPairSync("ed25519");
  const sent: Envelope[] = [];
  const ledger = open(tempPath());
  const link = createFrontDoorLink({
    now,
    frontDoorKey: () => front.publicKey,
    seal: (input) => FRONTDOOR_CONTRACT.seal(input, supervisor.privateKey),
    random: { bytes: (n) => new Uint8Array(randomBytes(n)) },
    policyRevision: "policy-7",
    authority: () => ({ intakeOpen: false, generations: { stop: { known: false }, execution: { known: false } } }),
    nonces: createNonceBook(() => NOW),
    send: (envelope) => void sent.push(envelope),
    answers: ledgerAnswers(ledger),
    effects: { apply: () => ({ state: "unknown" }) },
    ...(candidates !== undefined ? { candidates } : {}),
    setTimer: () => () => {},
    replyWaitMs: 1_000,
  });
  const fromFront = (action: string, body: unknown) =>
    FRONTDOOR_CONTRACT.seal({ sender: "front-door", recipient: "supervisor", action, request_id: id(), issued_at: now(), nonce: randomBytes(16).toString("hex"), body }, front.privateKey);
  await link.receive(fromFront("handshake", { policy_revision: "policy-7" }));
  sent.length = 0;
  return { link, sent, fromFront };
}

test("연결: candidate_fetch에 물은 digest·위치를 되풀이한 candidate_chunk로 답하고, 받은 결과에는 내용도 digest도 싣지 않는다", async () => {
  const content = new TextEncoder().encode("모델이 쓴 답 글 내용");
  const s = stored(content);
  sendOutput(s.ledger, "reply_candidate", { candidateDigest: s.contentDigest });
  const { candidates, notes } = port(s.ledger, s.backend);
  const w = await linked(candidates);
  const asked = w.fromFront("candidate_fetch", { candidate_digest: s.contentDigest, offset: 0 });
  const inbound = await w.link.receive(asked);
  expect(inbound).toEqual({ kind: "replied", action: "candidate_fetch", sent: true });
  expect(w.sent.map((e) => e.header.action)).toEqual(["candidate_chunk"]);
  expect(w.sent[0]!.body).toEqual({
    in_reply_to: asked.header.request_id,
    candidate_digest: s.contentDigest,
    offset: 0,
    piece: { state: "chunk", total: content.length, chunk_b64url: Buffer.from(content).toString("base64url") },
  });
  const unknown = await w.link.receive(w.fromFront("candidate_fetch", { candidate_digest: digest("낸 적 없음"), offset: 0 }));
  expect(unknown).toEqual({ kind: "replied", action: "candidate_fetch", sent: true });
  expect((w.sent[1]!.body as { piece: unknown }).piece).toEqual(UNAVAILABLE);
  // 기록에 갈 값(받은 결과, 처리기의 기록)에 내용·digest가 없다.
  const logged = JSON.stringify([inbound, unknown, notes]);
  expect(logged.includes(s.contentDigest)).toBe(false);
  expect(logged.includes(Buffer.from(content).toString("base64url"))).toBe(false);
});

test("연결: 후보 포트가 답하지 않으면 답을 싣지 않고, 후보 포트 없는 연결은 unhandled다", async () => {
  const silent = await linked({ piece: () => undefined });
  expect(await silent.link.receive(silent.fromFront("candidate_fetch", { candidate_digest: digest("x"), offset: 0 }))).toEqual({ kind: "replied", action: "candidate_fetch", sent: false });
  const throwing = await linked({
    piece: () => {
      throw new Error("boom");
    },
  });
  expect(await throwing.link.receive(throwing.fromFront("candidate_fetch", { candidate_digest: digest("x"), offset: 0 }))).toEqual({ kind: "replied", action: "candidate_fetch", sent: false });
  expect(silent.sent).toEqual([]);
  const bare = await linked();
  expect(await bare.link.receive(bare.fromFront("candidate_fetch", { candidate_digest: digest("x"), offset: 0 }))).toEqual({ kind: "unhandled", action: "candidate_fetch", job: null });
  expect(bare.sent).toEqual([]);
});

test("접수를 아직 열지 않음: 자격 없는 묻기는 바로 줄 수 없음이고, 자격 있는 묻기의 다시 판정은 그때의 장부와 접수 문을 보며 묻기 상한을 세지 않는다", async () => {
  const w = bundled();
  w.gate.unopened = true;
  const candidates = w.portOf(true);
  expect(candidates.piece(w.contentDigest, 0)).toEqual(UNAVAILABLE);
  await w.issue();
  const asked = Array.from({ length: CANDIDATE_FETCH_MAX_PER_WINDOW - 1 }, () => candidates.piece(w.contentDigest, 0));
  expect(new Set(asked.map((reply) => reply?.state))).toEqual(new Set(["unopened"]));
  const first = asked[0];
  if (first?.state !== "unopened") throw new Error("들고 있을 묻기가 아니다");
  expect(first.again()).toBeUndefined();
  w.gate.unopened = false;
  expect(candidates.piece(w.contentDigest, 0)).toBeUndefined();
  expect(w.notes.at(-1)).toEqual({ kind: "limited" });
  expect(first.again()).toMatchObject({ state: "chunk" });
  w.gate.stop = 1;
  expect(first.again()).toEqual(UNAVAILABLE);
});

// 접수를 열지 않은 후보 포트. fires는 링크가 맡긴 부름이고, 다시 판정은 늘 줄 수 없음이다.
function unopened() {
  const fires = new Set<() => void>();
  const candidates: FrontDoorCandidates = {
    piece: () => ({
      state: "unopened",
      onOpened: (fire) => {
        fires.add(fire);
        return () => void fires.delete(fire);
      },
      again: () => ({ state: "unavailable" }),
    }),
  };
  return { candidates, fires };
}
const HELD = { kind: "replied", action: "candidate_fetch", sent: false } as const;

test("들고 있는 묻기: 받는 줄을 막지 않고, 상한까지만 들고 있다가 열리면 물은 차례로 한 번씩 답한다", async () => {
  const port = unopened();
  const w = await linked(port.candidates);
  const asked: string[] = [];
  for (let i = 0; i < HELD_FETCHES_MAX + 2; i += 1) {
    const fetch = w.fromFront("candidate_fetch", { candidate_digest: digest(`답 ${i}`), offset: 0 });
    asked.push(fetch.header.request_id);
    expect(await w.link.receive(fetch)).toEqual(HELD);
  }
  expect(await w.link.receive(w.fromFront("job_lookup", { job_id: id(), action: "input_submit", request_digest: digest("작업") }))).toMatchObject({ kind: "replied", sent: true });
  expect(w.sent.splice(0).map((e) => e.header.action)).toEqual(["job_status"]);
  for (const fire of port.fires) fire();
  // 뒤에 온 봉투의 처리가 끝났으면 그 앞에 선 답도 모두 실렸다.
  await w.link.receive(null);
  expect(w.sent.map((e) => (e.body as { in_reply_to: string }).in_reply_to)).toEqual(asked.slice(0, HELD_FETCHES_MAX));
});

test("들고 있는 묻기: 현관의 시한이 된 것은 답하지 않고 자리를 비운다. 연결이 닫히면 모두 버린다", async () => {
  let now = NOW;
  const port = unopened();
  const w = await linked(port.candidates, () => now);
  const ask = async () => {
    const fetch = w.fromFront("candidate_fetch", { candidate_digest: digest("답"), offset: 0 });
    expect(await w.link.receive(fetch)).toEqual(HELD);
    return fetch.header.request_id;
  };
  for (let i = 0; i < HELD_FETCHES_MAX; i += 1) await ask();
  now += HELD_FETCH_MS;
  await ask();
  expect(port.fires.size).toBe(1);
  now += 1;
  const last = await ask();
  now += HELD_FETCH_MS - 1;
  for (const fire of port.fires) fire();
  await w.link.receive(null);
  expect(w.sent.map((e) => (e.body as { in_reply_to: string }).in_reply_to)).toEqual([last]);

  await ask();
  const fires = [...port.fires];
  w.link.close();
  expect(port.fires.size).toBe(0);
  for (const fire of fires) fire();
  await w.link.receive(null);
  expect(w.sent).toHaveLength(1);
});
