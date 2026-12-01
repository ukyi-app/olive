// 현관 효과 처리기(effects.ts) 시험: 입력·취소를 장부의 묶음 연산 하나로 처리하는 길, 연결을 거친 바로 답(job_status), 고장 주입 뒤
// 답 없음과 job_lookup의 unknown(F3 회귀), 세대 권위 포트의 장부 구현, 배정의 출처. ID·digest·시각은 이 시험이 지어낸 값이다.
import { expect, test } from "bun:test";
import { generateKeyPairSync, type KeyObject, randomBytes } from "node:crypto";
import { type Envelope, FRONTDOOR_CONTRACT, type HandshakeState, INPUT_SOURCES, type JobRef, type JobStatus, type VerifyContext } from "../../../src/contract/v2/index.ts";
import type { Faults, Ledger } from "../../../src/ledger/index.ts";
import { ledgerAnswers } from "../../../src/supervisor/frontdoor/answers.ts";
import { frontDoorOriginOf, ledgerAuthority, ledgerEffects } from "../../../src/supervisor/frontdoor/effects.ts";
import { createFrontDoorLink, createNonceBook, type FrontDoorLink, type VerifiedEffect } from "../../../src/supervisor/frontdoor/link.ts";
import { list, readText } from "../../files.ts";
import { digest, id, must, NOW, open, ready, tempPath } from "../../ledger/helpers.ts";

const HOUR = 3_600_000;
const POLICY = "policy-7";
const QUEUED: JobStatus = { state: "confirmed", result: { outcome: "queued" } };

const inputBody = (overrides: Record<string, unknown> = {}) => ({
  job_id: id(),
  stop_generation: 0,
  source: "admin",
  source_ref: { ref: `source-store/${id()}`, digest: digest("원문"), expires_at: NOW + 24 * HOUR },
  ...overrides,
});
const cancelBody = (inputJobId: string) => ({ job_id: id(), input_job_id: inputJobId });
const mergeBody = (publicationJobId: string) => ({ job_id: id(), publication_job_id: publicationJobId, merge_commit: "d".repeat(40), merged_at: NOW - 60_000 });
const RECORDED: JobStatus = { state: "confirmed", result: { outcome: "recorded" } };
const approvalBody = (cardJobId: string, overrides: Record<string, unknown> = {}) => ({
  job_id: id(),
  stop_generation: 0,
  card_job_id: cardJobId,
  candidate_digest: digest("후보"),
  seq: 1,
  state: "approved",
  ...overrides,
});
const publicationBody = (publicationJobId: string, overrides: Record<string, unknown> = {}) => ({
  job_id: id(),
  publication_job_id: publicationJobId,
  candidate_digest: digest("후보"),
  seq: 1,
  state: "posted",
  ...overrides,
});
// 처리기 단위 시험의 검증된 효과. 처리기는 digest를 다시 계산하지 않으므로 본문의 JSON digest를 그 자리에 쓴다.
const effect = (action: string, body: { job_id: string; [field: string]: unknown }): VerifiedEffect => ({ action, body, job: { job_id: body.job_id, action, request_digest: digest(JSON.stringify(body)) } });
const inputs = (ledger: Ledger) => {
  const read = ledger.listInputs();
  if (!read.known) throw new Error("listInputs 모름");
  return read.value;
};

test("처리기: input_submit·input_cancel을 장부의 묶음 연산 하나로 처리하고 그 기록으로 답한다. 같은 본문은 같은 확정, 같은 job_id 다른 본문은 unknown이다", () => {
  const ledger = ready(open(tempPath()));
  const effects = ledgerEffects(ledger, () => NOW);
  const body = inputBody();
  const submit = effect("input_submit", body);
  expect(effects.apply(submit)).toEqual(QUEUED);
  expect(effects.apply(submit)).toEqual(QUEUED);
  expect(inputs(ledger)).toEqual([{ requestId: body.job_id, seq: 1, source: "admin", receivedAt: NOW, expiresAt: body.source_ref.expires_at, cancelled: false }]);
  expect(effects.apply(effect("input_submit", { ...body, source: "alert" }))).toEqual({ state: "unknown" });
  expect(inputs(ledger)).toMatchObject([{ requestId: body.job_id, source: "admin" }]);
  // 현관의 job_lookup도 같은 기록을 읽는다.
  expect(ledgerAnswers(ledger).jobStatus(submit.job)).toEqual(QUEUED);
  const cancelled = effect("input_cancel", cancelBody(body.job_id));
  expect(effects.apply(cancelled)).toEqual({ state: "confirmed", result: { outcome: "cancelled" } });
  expect(effects.apply(effect("input_cancel", cancelBody(id())))).toEqual({ state: "confirmed", result: { outcome: "not_found" } });
  expect(ledgerAnswers(ledger).jobStatus(cancelled.job)).toEqual({ state: "confirmed", result: { outcome: "cancelled" } });
  expect(inputs(ledger)).toMatchObject([{ requestId: body.job_id, cancelled: true }]);
});

test("처리기: 처리하지 않는 효과 넷, 장부의 거절, 작업과 동작이 어긋난 효과는 던진다(답 없음). 받은 효과 줄을 남기지 않는다", () => {
  const ledger = ready(open(tempPath()));
  const effects = ledgerEffects(ledger, () => NOW);
  for (const action of ["stop_prepare", "stop_commit", "release_prepare", "release_commit"]) {
    const e = effect(action, { job_id: id() });
    expect(() => effects.apply(e), action).toThrow("effect_not_handled");
    expect(ledger.frontDoorJob({ sender: "front-door", jobId: e.job.job_id })).toEqual({ known: true, value: null });
  }
  const crossed = effect("input_submit", inputBody());
  expect(() => effects.apply({ ...crossed, job: { ...crossed.job, action: "input_cancel" } })).toThrow("effect_job_mismatch");
  ledger.close();
  expect(() => effects.apply(effect("input_submit", inputBody()))).toThrow("ledger_unwritable");
  expect(() => effects.apply(effect("input_cancel", cancelBody(id())))).toThrow("ledger_unwritable");
  expect(() => effects.apply(effect("merge_observed", mergeBody(id())))).toThrow("ledger_unwritable");
  expect(() => effects.apply(effect("source_forgotten", { job_id: id(), source_ref: `source-store/${id()}` }))).toThrow("ledger_unwritable");
  expect(() => effects.apply(effect("approval_changed", approvalBody(id())))).toThrow("ledger_unwritable");
  expect(() => effects.apply(effect("publication_changed", publicationBody(id())))).toThrow("ledger_unwritable");
});

test("처리기: merge_observed·source_forgotten을 장부의 묶음 연산 하나로 처리하고 recorded로 답한다. 모르는 게시도 recorded이고 적용하지 않는다", () => {
  const ledger = ready(open(tempPath()));
  const effects = ledgerEffects(ledger, () => NOW);
  const publication = id();
  ledger.recordFrontDoorSentJob({ recipient: "front-door", jobId: publication, action: "publication_candidate", requestDigest: digest("publication"), now: NOW });
  const known = effect("merge_observed", mergeBody(publication));
  expect(effects.apply(known)).toEqual(RECORDED);
  expect(effects.apply(known)).toEqual(RECORDED);
  expect(effects.apply(effect("merge_observed", mergeBody(id())))).toEqual(RECORDED);
  const merges = ledger.frontDoorMerges();
  expect(merges.known && merges.value.map((m) => [m.jobId === known.job.job_id, m.disposition, m.mergedAt]).sort()).toEqual([
    [false, "unknown_target", NOW - 60_000],
    [true, "applied", NOW - 60_000],
  ]);
  expect(effects.apply(effect("merge_observed", { ...mergeBody(publication), job_id: known.job.job_id, merged_at: NOW }))).toEqual({ state: "unknown" });
  // 잊기: 그 참조를 쓰는 입력의 원문 만료가 처리기 시계의 값으로 당겨진다.
  const body = inputBody();
  expect(effects.apply(effect("input_submit", body))).toEqual(QUEUED);
  expect(effects.apply(effect("source_forgotten", { job_id: id(), source_ref: body.source_ref.ref }))).toEqual(RECORDED);
  expect(inputs(ledger)).toMatchObject([{ requestId: body.job_id, expiresAt: NOW }]);
});

test("처리기: 승인·게시 변화는 장부의 묶음 연산 하나로 처리하고 recorded로 답한다. 모르는 대상은 적용 0, 낸 대상은 순번대로 적용한다", () => {
  const ledger = ready(open(tempPath()));
  const effects = ledgerEffects(ledger, () => NOW);
  const unknownCard = effect("approval_changed", approvalBody(id()));
  expect(effects.apply(unknownCard)).toEqual(RECORDED);
  expect(ledger.frontDoorFact({ sender: "front-door", jobId: unknownCard.job.job_id })).toMatchObject({ known: true, value: { disposition: "unknown_target", seq: 1, stopGeneration: 0 } });
  const card = id();
  must(ledger.recordFrontDoorSentJob({ recipient: "front-door", jobId: card, action: "approval_card_request", requestDigest: digest("card"), now: NOW }));
  const approved = effect("approval_changed", approvalBody(card, { seq: 2 }));
  expect(effects.apply(approved)).toEqual(RECORDED);
  expect(effects.apply(approved)).toEqual(RECORDED);
  expect(effects.apply(effect("approval_changed", approvalBody(card, { seq: 1, state: "declined" })))).toEqual(RECORDED);
  expect(ledger.frontDoorApproval({ sender: "front-door", cardJobId: card })).toMatchObject({ known: true, value: { fact: { jobId: approved.job.job_id, seq: 2 }, valid: true } });
  // 같은 job_id 다른 본문은 unknown이다.
  expect(effects.apply(effect("approval_changed", { ...(approved.body as { job_id: string }), seq: 3 }))).toEqual({ state: "unknown" });
  const publication = id();
  must(ledger.recordFrontDoorSentJob({ recipient: "front-door", jobId: publication, action: "publication_candidate", requestDigest: digest("publication"), now: NOW }));
  must(ledger.recordPublication({ frontJobId: publication, candidateDigest: digest("후보"), runId: null, now: NOW }));
  expect(effects.apply(effect("publication_changed", publicationBody(publication, { state: "not_posted" })))).toEqual(RECORDED);
  expect(ledger.publications()).toMatchObject({ known: true, value: [{ frontJobId: publication, state: "confirmed", outcome: "not_posted" }] });
  expect(ledgerAnswers(ledger).jobStatus(approved.job)).toEqual(RECORDED);
});

test("처리기: 받은 시각은 장부 시계 포트의 값이고 원문 만료의 재검사도 그 값으로 한다(정확히 168시간은 받는다)", () => {
  const ledger = ready(open(tempPath()));
  let now = NOW;
  const effects = ledgerEffects(ledger, () => now);
  const expiresAt = NOW + 168 * HOUR;
  expect(effects.apply(effect("input_submit", inputBody({ source_ref: { ref: `source-store/${id()}`, digest: digest("원문"), expires_at: expiresAt } })))).toEqual(QUEUED);
  now = NOW - 1;
  expect(effects.apply(effect("input_submit", inputBody({ source_ref: { ref: `source-store/${id()}`, digest: digest("원문"), expires_at: expiresAt } })))).toEqual({
    state: "confirmed",
    result: { outcome: "refused" },
  });
  expect(inputs(ledger).map((row) => row.receivedAt)).toEqual([NOW]);
});

test("배정의 출처: 계약의 출처 이름(admin·alert)은 같은 이름의 Origin이고 그 밖은 모름(undefined)이다", () => {
  expect([...INPUT_SOURCES]).toEqual(["admin", "alert"]);
  expect(frontDoorOriginOf("admin")).toBe("admin");
  expect(frontDoorOriginOf("alert")).toBe("alert");
  for (const other of ["test-front-door", "Admin", "", "operator"]) expect(frontDoorOriginOf(other)).toBeUndefined();
});

test("세대 권위 포트: 정지 세대는 접수 문이 준 값(모르면 known: false), 실행 세대는 장부 run_epoch, 준비는 늘 null이고, 포트가 던지거나 장부를 읽지 못하면 닫힌 쪽이다", () => {
  const ledger = open(tempPath());
  let stop: number | null = null;
  let intake = false;
  let throws = false;
  const authority = ledgerAuthority(ledger, {
    intakeOpen: () => {
      if (throws) throw new Error("gate");
      return intake;
    },
    stopGeneration: () => {
      if (throws) throw new Error("gate");
      return stop;
    },
  });
  const epoch = { known: true, current: 1, prepared: null };
  expect(authority()).toEqual({ intakeOpen: false, generations: { stop: { known: false }, execution: epoch } });
  stop = 7;
  intake = true;
  expect(authority()).toEqual({ intakeOpen: true, generations: { stop: { known: true, current: 7, prepared: null }, execution: epoch } });
  for (const bad of [-1, 1.5, Number.NaN]) {
    stop = bad;
    expect(authority().generations.stop).toEqual({ known: false });
  }
  stop = 0;
  throws = true;
  expect(authority()).toEqual({ intakeOpen: false, generations: { stop: { known: false }, execution: epoch } });
  throws = false;
  ledger.close();
  expect(authority()).toEqual({ intakeOpen: true, generations: { stop: { known: true, current: 0, prepared: null }, execution: { known: false } } });
});

// ---- 연결을 거친 처리 ----

interface Wired {
  link: FrontDoorLink;
  sent: Envelope[];
  front: KeyObject;
  supervisorKey: KeyObject;
}

async function wired(ledger: Ledger): Promise<Wired> {
  const front = generateKeyPairSync("ed25519");
  const supervisor = generateKeyPairSync("ed25519");
  const sent: Envelope[] = [];
  const link = createFrontDoorLink({
    now: () => NOW,
    frontDoorKey: () => front.publicKey,
    seal: (input) => FRONTDOOR_CONTRACT.seal(input, supervisor.privateKey),
    random: { bytes: (length) => new Uint8Array(randomBytes(length)) },
    policyRevision: POLICY,
    authority: ledgerAuthority(ledger, { intakeOpen: () => ledger.intakeOpen(), stopGeneration: () => 0 }),
    nonces: createNonceBook(() => NOW),
    send: (envelope) => {
      sent.push(envelope);
    },
    setTimer: () => () => {},
    answers: ledgerAnswers(ledger),
    effects: ledgerEffects(ledger, () => NOW),
    replyWaitMs: 5_000,
  });
  expect((await link.receive(fromFrontDoor(front.privateKey, "handshake", { policy_revision: POLICY }))).kind).toBe("handshake");
  return { link, sent, front: front.privateKey, supervisorKey: supervisor.publicKey };
}

function fromFrontDoor(key: KeyObject, action: string, body: unknown): Envelope {
  return FRONTDOOR_CONTRACT.seal({ sender: "front-door", recipient: "supervisor", action, request_id: id(), issued_at: NOW - 1_000, nonce: randomBytes(16).toString("hex"), body }, key);
}

// 현관 쪽 검증 문맥: 감독이 낸 답이 그 효과 요청을 기다리는 현관에서 계약대로 받아지는지 본다.
function frontDoorContext(supervisorKey: KeyObject, awaiting: Record<string, { action: string; job: JobRef | null }>, handshake: HandshakeState = "agreed"): VerifyContext {
  return {
    now: NOW,
    expectedRecipient: "front-door",
    publicKeyFor: (sender) => (sender === "supervisor" ? supervisorKey : undefined),
    handshake,
    intakeOpen: true,
    generations: { stop: { known: false }, execution: { known: false } },
    awaiting: (requestId) => awaiting[requestId],
    nonces: createNonceBook(() => NOW),
  };
}

test("연결: 입력의 바로 답은 job_status(in_reply_to = 효과의 request_id)이고 현관이 계약대로 받는다. 같은 본문의 새 봉투는 같은 결과이고 입력은 하나다", async () => {
  const ledger = ready(open(tempPath()));
  const w = await wired(ledger);
  const body = inputBody();
  const first = fromFrontDoor(w.front, "input_submit", body);
  const job = { job_id: body.job_id, action: "input_submit", request_digest: first.header.body_digest };
  expect(await w.link.receive(first)).toEqual({ kind: "effect", action: "input_submit", job, status: QUEUED, sent: true });
  const reply = w.sent.at(-1) as Envelope;
  expect(reply.header.action).toBe("job_status");
  expect(reply.body).toEqual({ in_reply_to: first.header.request_id, ...job, status: QUEUED });
  const accepted = await FRONTDOOR_CONTRACT.verify(reply, frontDoorContext(w.supervisorKey, { [first.header.request_id]: { action: "input_submit", job } }));
  expect(accepted.ok).toBe(true);
  // 재전달: 같은 본문을 새 봉투(새 request_id·nonce)에 담는다.
  const again = fromFrontDoor(w.front, "input_submit", body);
  expect(await w.link.receive(again)).toEqual({ kind: "effect", action: "input_submit", job, status: QUEUED, sent: true });
  expect((w.sent.at(-1) as Envelope).body).toMatchObject({ in_reply_to: again.header.request_id, status: QUEUED });
  expect(inputs(ledger).length).toBe(1);
  // 같은 job_id에 다른 본문: 답은 unknown이고 입력은 그대로다.
  const crossed = fromFrontDoor(w.front, "input_submit", { ...body, source: "alert" });
  expect(await w.link.receive(crossed)).toMatchObject({ kind: "effect", status: { state: "unknown" }, sent: true });
  expect(inputs(ledger)).toMatchObject([{ requestId: body.job_id, source: "admin" }]);
  // 취소는 정지 중에도 연결을 거쳐 처리된다.
  ledger.applyStop({ generation: 0, stopped: true, now: NOW });
  const cancel = fromFrontDoor(w.front, "input_cancel", cancelBody(body.job_id));
  expect(await w.link.receive(cancel)).toMatchObject({ kind: "effect", action: "input_cancel", status: { state: "confirmed", result: { outcome: "cancelled" } }, sent: true });
  expect(w.sent.map((e) => e.header.action)).toEqual(["handshake_reply", "job_status", "job_status", "job_status", "job_status"]);
});

test("연결(F3 회귀): 적용이 커밋 전에 실패하면 답하지 않고(status null) 아무 줄도 남지 않으며, 현관의 job_lookup은 unknown이다", async () => {
  const path = tempPath();
  const faults: Faults = {
    at(point) {
      if (point === "frontdoor_input:before_commit") throw new Error("injected");
    },
  };
  const ledger = ready(open(path, { faults }));
  const w = await wired(ledger);
  const body = inputBody();
  const submit = fromFrontDoor(w.front, "input_submit", body);
  const job = { job_id: body.job_id, action: "input_submit", request_digest: submit.header.body_digest };
  expect(await w.link.receive(submit)).toEqual({ kind: "effect", action: "input_submit", job, status: null, sent: false });
  expect(w.sent.map((e) => e.header.action)).toEqual(["handshake_reply"]);
  expect(ledger.frontDoorJob({ sender: "front-door", jobId: body.job_id })).toEqual({ known: true, value: null });
  expect(inputs(ledger)).toEqual([]);
  const lookup = fromFrontDoor(w.front, "job_lookup", job);
  expect(await w.link.receive(lookup)).toEqual({ kind: "replied", action: "job_lookup", sent: true });
  expect((w.sent.at(-1) as Envelope).body).toEqual({ in_reply_to: lookup.header.request_id, ...job, status: { state: "unknown" } });
});

test("연결: 병합 관측의 바로 답은 recorded의 job_status이고 현관이 계약대로 받는다. 정지 중에도 처리된다", async () => {
  const ledger = ready(open(tempPath()));
  const w = await wired(ledger);
  ledger.applyStop({ generation: 0, stopped: true, now: NOW });
  const body = mergeBody(id());
  const observed = fromFrontDoor(w.front, "merge_observed", body);
  const job = { job_id: body.job_id, action: "merge_observed", request_digest: observed.header.body_digest };
  expect(await w.link.receive(observed)).toEqual({ kind: "effect", action: "merge_observed", job, status: RECORDED, sent: true });
  const reply = w.sent.at(-1) as Envelope;
  expect(reply.body).toEqual({ in_reply_to: observed.header.request_id, ...job, status: RECORDED });
  const accepted = await FRONTDOOR_CONTRACT.verify(reply, frontDoorContext(w.supervisorKey, { [observed.header.request_id]: { action: "merge_observed", job } }));
  expect(accepted.ok).toBe(true);
});

test("연결: 승인·게시 변화는 정지 중(접수 닫힘)에도 처리되고 바로 답은 recorded이며 현관이 계약대로 받는다. 적용이 커밋 전에 실패하면 답하지 않는다", async () => {
  const path = tempPath();
  let armed = false;
  const faults: Faults = {
    at(point) {
      if (armed && point === "frontdoor_approval:before_commit") throw new Error("injected");
    },
  };
  const ledger = ready(open(path, { faults }));
  const w = await wired(ledger);
  ledger.applyStop({ generation: 0, stopped: true, now: NOW });
  expect(ledger.intakeOpen()).toBe(false);
  for (const [action, body] of [
    ["approval_changed", approvalBody(id())],
    ["publication_changed", publicationBody(id(), { state: "closed" })],
  ] as const) {
    const envelope = fromFrontDoor(w.front, action, body);
    const job = { job_id: body.job_id, action, request_digest: envelope.header.body_digest };
    expect(await w.link.receive(envelope)).toEqual({ kind: "effect", action, job, status: RECORDED, sent: true });
    const reply = w.sent.at(-1) as Envelope;
    expect(reply.body).toEqual({ in_reply_to: envelope.header.request_id, ...job, status: RECORDED });
    expect((await FRONTDOOR_CONTRACT.verify(reply, frontDoorContext(w.supervisorKey, { [envelope.header.request_id]: { action, job } }))).ok).toBe(true);
    expect(ledger.frontDoorFact({ sender: "front-door", jobId: body.job_id })).toMatchObject({ known: true, value: { disposition: "unknown_target" } });
  }
  // 정지를 건너온 승인(본문의 정지 세대가 권위 값과 다름)은 계약이 거절하고 처리기에 닿지 않는다(아무 줄도 없다).
  const crossed = approvalBody(id(), { stop_generation: 1 });
  expect(await w.link.receive(fromFrontDoor(w.front, "approval_changed", crossed))).toEqual({ kind: "rejected", reason: "generation_mismatch" });
  expect(ledger.frontDoorJob({ sender: "front-door", jobId: crossed.job_id })).toEqual({ known: true, value: null });
  armed = true;
  const failed = approvalBody(id());
  const envelope = fromFrontDoor(w.front, "approval_changed", failed);
  expect(await w.link.receive(envelope)).toMatchObject({ kind: "effect", status: null, sent: false });
  expect(ledger.frontDoorJob({ sender: "front-door", jobId: failed.job_id })).toEqual({ known: true, value: null });
  expect(w.sent.map((e) => e.header.action)).toEqual(["handshake_reply", "job_status", "job_status"]);
});

test("정적(출력 전의 사실은 모두 모르는 대상): src/에서 감독이 낸 효과를 적는 곳(recordFrontDoorSentJob)이 없다. 그래서 지금 장부의 승인·게시 사실은 어느 것도 적용되지 않는다", async () => {
  // 감독이 카드·게시를 내는 출력 길이 생기면 이 시험을 그 길의 시험으로 바꾼다(그때부터 낸 대상의 사실이 적용된다).
  const writers: string[] = [];
  for (const path of await list("src/**/*.ts")) {
    if (/\.recordFrontDoorSentJob\s*\(/.test(await readText(path))) writers.push(path);
  }
  expect(writers).toEqual([]);
  // 같은 사실을 처리기로: 새 장부에서 승인·게시 변화는 모두 unknown_target이고 승인·게시 연결은 그대로다.
  const ledger = ready(open(tempPath()));
  const effects = ledgerEffects(ledger, () => NOW);
  const publication = id();
  must(ledger.recordPublication({ frontJobId: publication, candidateDigest: digest("후보"), runId: null, now: NOW }));
  const card = id();
  const facts = [effect("approval_changed", approvalBody(card)), effect("publication_changed", publicationBody(publication))];
  for (const fact of facts) {
    expect(effects.apply(fact)).toEqual(RECORDED);
    expect(ledger.frontDoorFact({ sender: "front-door", jobId: fact.job.job_id })).toMatchObject({ known: true, value: { disposition: "unknown_target" } });
  }
  expect(ledger.frontDoorApproval({ sender: "front-door", cardJobId: card })).toEqual({ known: true, value: null });
  expect(ledger.publications()).toMatchObject({ known: true, value: [{ frontJobId: publication, state: "pending" }] });
});

test("정적(pending 경로 0): src/에서 recordFrontDoorJob·settleFrontDoorJob을 부르는 곳이 없고, 처리기는 묶음 연산 여섯을 한 번씩만 부른다", async () => {
  const callers: string[] = [];
  for (const path of await list("src/**/*.ts")) {
    const source = await readText(path);
    if (/\.(recordFrontDoorJob|settleFrontDoorJob)\s*\(/.test(source)) callers.push(path);
  }
  expect(callers).toEqual([]);
  const effects = await readText("src/supervisor/frontdoor/effects.ts");
  expect(effects.match(/\.applyFrontDoor\w*\s*\(/g)).toEqual([".applyFrontDoorInput(", ".applyFrontDoorCancel(", ".applyFrontDoorMerge(", ".applyFrontDoorForget(", ".applyFrontDoorApproval(", ".applyFrontDoorPublication("]);
  expect(effects).not.toMatch(/pending/);
});
