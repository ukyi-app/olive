// 현관 효과 처리기(effects.ts) 시험: 입력·취소·정지 준비·정지 확정·풀기 준비·풀기 확정을 장부의 묶음 연산 하나로 처리하는 길, 연결을
// 거친 바로 답(job_status), 정책이 어긋난 연결의 정지(D-79), 고장 주입 뒤 답 없음과 job_lookup의 unknown(F3 회귀), 세대 권위 포트의 장부
// 구현(준비 칸 포함), 처리기의 재시작 신호(D-217·D-221: 풀기 확정만), 배정의 출처. ID·digest·시각은 이 시험이 지어낸 값이다.
import { expect, test } from "bun:test";
import { generateKeyPairSync, type KeyObject, randomBytes } from "node:crypto";
import { type Envelope, FRONTDOOR_CONTRACT, type HandshakeState, INPUT_SOURCES, type JobRef, type JobStatus, type VerifyContext } from "../../../src/contract/v2/index.ts";
import type { Faults, Ledger } from "../../../src/ledger/index.ts";
import { ledgerAnswers } from "../../../src/supervisor/frontdoor/answers.ts";
import { type FrontDoorRestart, frontDoorOriginOf, ledgerAuthority, ledgerEffects } from "../../../src/supervisor/frontdoor/effects.ts";
import { createFrontDoorLink, createNonceBook, type FrontDoorLink, type VerifiedEffect } from "../../../src/supervisor/frontdoor/link.ts";
import { readText } from "../../files.ts";
import { executableCode, extractedUses, extractionsInSrc, symbolUses, usesInSrc } from "./symbol-uses.ts";
import { digest, id, must, NOW, open, ready, sendOutput, tempPath } from "../../ledger/helpers.ts";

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

test("처리기: stop_prepare·stop_commit을 장부의 묶음 연산 하나로 처리하고 그 기록으로 답한다. 재검사에 걸리면 던진다(정지에는 거절 결과가 없다)", () => {
  const ledger = open(tempPath());
  ledger.applyStop({ generation: 7, stopped: false, now: NOW });
  let now = NOW;
  const effects = ledgerEffects(ledger, () => now);
  const prepared = effect("stop_prepare", { job_id: id(), stop_generation: 9 });
  expect(effects.apply(prepared)).toEqual({ state: "confirmed", result: { outcome: "prepared" } });
  expect(ledger.frontDoorPrepared()).toMatchObject({ known: true, value: { kind: "stop", stopGeneration: 9, jobId: prepared.job.job_id, preparedAt: NOW } });
  // 같은 job_id 다른 본문은 unknown이다.
  expect(effects.apply(effect("stop_prepare", { job_id: prepared.job.job_id, stop_generation: 10 }))).toEqual({ state: "unknown" });
  // 받아 둔 준비보다 낮은 늦은 준비, 준비와 다른 세대의 확정은 장부가 거절해 던진다(답 없음, 줄 없음).
  const late = effect("stop_prepare", { job_id: id(), stop_generation: 8 });
  expect(() => effects.apply(late)).toThrow("stop_generation_lower");
  const crossed = effect("stop_commit", { job_id: id(), stop_generation: 10 });
  expect(() => effects.apply(crossed)).toThrow("stop_generation_mismatch");
  for (const e of [late, crossed]) expect(ledger.frontDoorJob({ sender: "front-door", jobId: e.job.job_id })).toEqual({ known: true, value: null });
  now = NOW + 5;
  const committed = effect("stop_commit", { job_id: id(), stop_generation: 9 });
  expect(effects.apply(committed)).toEqual({ state: "confirmed", result: { outcome: "stopped" } });
  expect(ledger.readStop()).toMatchObject({ known: true, value: { generation: 9, stopped: true, updatedAt: NOW + 5 } });
  expect(ledger.frontDoorPrepared()).toEqual({ known: true, value: null });
  expect(ledgerAnswers(ledger).jobStatus(committed.job)).toEqual({ state: "confirmed", result: { outcome: "stopped" } });
});

test("처리기: 처리하지 않는 동작, 장부의 거절, 작업과 동작이 어긋난 효과는 던진다(답 없음). 받은 효과 줄을 남기지 않는다", () => {
  const ledger = ready(open(tempPath()));
  const effects = ledgerEffects(ledger, () => NOW);
  // 효과 열은 모두 처리한다. 열 밖의 동작(조회 등)이 처리기에 오면 결과를 지어내지 않고 던진다.
  for (const action of ["job_lookup", "stop_record_lookup"]) {
    const e = effect(action, { job_id: id() });
    expect(() => effects.apply(e), action).toThrow("effect_not_handled");
    expect(ledger.frontDoorJob({ sender: "front-door", jobId: e.job.job_id })).toEqual({ known: true, value: null });
  }
  expect(effects.restart()).toBeNull();
  const crossed = effect("input_submit", inputBody());
  expect(() => effects.apply({ ...crossed, job: { ...crossed.job, action: "input_cancel" } })).toThrow("effect_job_mismatch");
  ledger.close();
  expect(() => effects.apply(effect("input_submit", inputBody()))).toThrow("ledger_unwritable");
  expect(() => effects.apply(effect("input_cancel", cancelBody(id())))).toThrow("ledger_unwritable");
  expect(() => effects.apply(effect("merge_observed", mergeBody(id())))).toThrow("ledger_unwritable");
  expect(() => effects.apply(effect("source_forgotten", { job_id: id(), source_ref: `source-store/${id()}` }))).toThrow("ledger_unwritable");
  expect(() => effects.apply(effect("approval_changed", approvalBody(id())))).toThrow("ledger_unwritable");
  expect(() => effects.apply(effect("publication_changed", publicationBody(id())))).toThrow("ledger_unwritable");
  expect(() => effects.apply(effect("stop_prepare", { job_id: id(), stop_generation: 1 }))).toThrow("ledger_unwritable");
  expect(() => effects.apply(effect("stop_commit", { job_id: id(), stop_generation: 1 }))).toThrow("ledger_unwritable");
  expect(() => effects.apply(effect("release_prepare", { job_id: id(), stop_generation: 1 }))).toThrow("ledger_unwritable");
  expect(() => effects.apply(effect("release_commit", { job_id: id(), stop_generation: 1, execution_generation: 2 }))).toThrow("ledger_unwritable");
  expect(effects.restart()).toBeNull();
});

test("처리기: release_prepare·release_commit을 장부의 묶음 연산 하나로 처리하고 그 기록으로 답한다. prepared는 실행 세대를 싣고 refused도 확정 답이다", () => {
  const ledger = open(tempPath());
  ledger.applyStop({ generation: 7, stopped: true, now: NOW });
  let now = NOW;
  const effects = ledgerEffects(ledger, () => now);
  const REFUSED: JobStatus = { state: "confirmed", result: { outcome: "refused" } };
  expect(effects.apply(effect("release_prepare", { job_id: id(), stop_generation: 6 }))).toEqual(REFUSED);
  const prepared = effect("release_prepare", { job_id: id(), stop_generation: 7 });
  expect(effects.apply(prepared)).toEqual({ state: "confirmed", result: { outcome: "prepared", execution_generation: 2 } });
  expect(ledger.frontDoorPrepared()).toMatchObject({ known: true, value: { kind: "release", stopGeneration: 7, executionGeneration: 2, preparedAt: NOW } });
  // 같은 job_id 다른 본문은 unknown이다.
  expect(effects.apply(effect("release_prepare", { job_id: prepared.job.job_id, stop_generation: 8 }))).toEqual({ state: "unknown" });
  expect(effects.apply(effect("release_commit", { job_id: id(), stop_generation: 7, execution_generation: 3 }))).toEqual(REFUSED);
  expect(ledger.runEpoch()).toEqual({ known: true, value: 1 });
  now = NOW + 5;
  const released = effect("release_commit", { job_id: id(), stop_generation: 7, execution_generation: 2 });
  expect(effects.apply(released)).toEqual({ state: "confirmed", result: { outcome: "released" } });
  expect(ledger.runEpoch()).toEqual({ known: true, value: 2 });
  expect(ledger.readStop()).toMatchObject({ known: true, value: { generation: 7, stopped: false, updatedAt: NOW + 5 } });
  expect(ledger.frontDoorPrepared()).toEqual({ known: true, value: null });
  expect(ledgerAnswers(ledger).jobStatus(released.job)).toEqual({ state: "confirmed", result: { outcome: "released" } });
  expect(ledgerAnswers(ledger).jobStatus(prepared.job)).toEqual({ state: "confirmed", result: { outcome: "prepared", execution_generation: 2 } });
});

test("처리기의 재시작 신호(D-217·D-221): 풀기 확정을 이번에 적용했을 때만 처음 것을 붙잡는다. 정지 준비·정지 확정(닫힌 장부에 온 정지 준비 포함), 재전달·거절·refused·다른 효과는 신호를 내지 않는다", () => {
  const ledger = ready(open(tempPath()));
  const effects = ledgerEffects(ledger, () => NOW);
  expect(effects.restart()).toBeNull();
  expect(effects.apply(effect("input_submit", inputBody()))).toEqual(QUEUED);
  expect(effects.restart()).toBeNull();
  // 장부가 거절한(던진) 정지 확정은 아무것도 적지 않아 신호가 없다.
  expect(() => effects.apply(effect("stop_commit", { job_id: id(), stop_generation: 1 }))).toThrow("stop_generation_mismatch");
  expect(effects.restart()).toBeNull();
  // 정지 준비는 접수 허가를 버리지만 감독을 끝내지 않는다(닫힌 채 돈다).
  expect(ledger.intakeOpen()).toBe(true);
  expect(effects.apply(effect("stop_prepare", { job_id: id(), stop_generation: 1 }))).toEqual({ state: "confirmed", result: { outcome: "prepared" } });
  expect(ledger.intakeOpen()).toBe(false);
  expect(effects.restart()).toBeNull();
  const commit = effect("stop_commit", { job_id: id(), stop_generation: 1 });
  expect(effects.apply(commit)).toEqual({ state: "confirmed", result: { outcome: "stopped" } });
  expect(effects.restart()).toBeNull();
  // 이미 닫힌(정지 중) 장부에 온 더 높은 정지 준비·확정도 신호가 없다.
  expect(effects.apply(effect("stop_prepare", { job_id: id(), stop_generation: 2 }))).toEqual({ state: "confirmed", result: { outcome: "prepared" } });
  expect(effects.restart()).toBeNull();
  expect(effects.apply(effect("stop_commit", { job_id: id(), stop_generation: 2 }))).toEqual({ state: "confirmed", result: { outcome: "stopped" } });
  expect(effects.restart()).toBeNull();
  expect(effects.apply(effect("release_prepare", { job_id: id(), stop_generation: 2 }))).toEqual({ state: "confirmed", result: { outcome: "prepared", execution_generation: 2 } });
  expect(effects.apply(effect("release_commit", { job_id: id(), stop_generation: 2, execution_generation: 3 }))).toEqual({ state: "confirmed", result: { outcome: "refused" } });
  expect(effects.restart()).toBeNull();
  const release = effect("release_commit", { job_id: id(), stop_generation: 2, execution_generation: 2 });
  expect(effects.apply(release)).toEqual({ state: "confirmed", result: { outcome: "released" } });
  const first: FrontDoorRestart = { cause: "frontdoor_release", action: "release_commit", jobId: release.job.job_id };
  expect(effects.restart()).toEqual(first);
  // 같은 처리기의 다음 풀기 확정은 처음 신호를 덮지 않는다.
  effects.apply(effect("stop_prepare", { job_id: id(), stop_generation: 3 }));
  effects.apply(effect("stop_commit", { job_id: id(), stop_generation: 3 }));
  effects.apply(effect("release_prepare", { job_id: id(), stop_generation: 3 }));
  expect(effects.apply(effect("release_commit", { job_id: id(), stop_generation: 3, execution_generation: 3 }))).toEqual({ state: "confirmed", result: { outcome: "released" } });
  expect(effects.restart()).toEqual(first);
  // 처리기마다 따로 붙잡는다(재시작 뒤의 새 처리기). 이미 확정된 작업의 재전달은 이번에 적용한 것이 아니라 신호가 없다.
  const fresh = ledgerEffects(ledger, () => NOW);
  expect(fresh.apply(commit)).toEqual({ state: "confirmed", result: { outcome: "stopped" } });
  expect(fresh.apply(release)).toEqual({ state: "confirmed", result: { outcome: "released" } });
  expect(fresh.restart()).toBeNull();
});

test("처리기의 기록과 정지 적용 수: 풀기를 refused로 확정하면 장부의 까닭을 한 줄 알리고(답은 refused 그대로), 정지 준비·정지 확정을 적용할 때만 수가 는다", () => {
  const ledger = open(tempPath());
  ledger.applyStop({ generation: 7, stopped: false, now: NOW });
  const notes: unknown[] = [];
  const effects = ledgerEffects(ledger, () => NOW, (note) => notes.push(note));
  expect(effects.stopsApplied()).toBe(0);
  const prepare = effect("stop_prepare", { job_id: id(), stop_generation: 8 });
  effects.apply(prepare);
  expect(effects.stopsApplied()).toBe(1);
  // 재전달(existing)·거절은 세지 않는다.
  effects.apply(prepare);
  expect(() => effects.apply(effect("stop_commit", { job_id: id(), stop_generation: 9 }))).toThrow("stop_generation_mismatch");
  expect(effects.stopsApplied()).toBe(1);
  effects.apply(effect("stop_commit", { job_id: id(), stop_generation: 8 }));
  expect(effects.stopsApplied()).toBe(2);
  expect(notes).toEqual([]);
  expect(effects.apply(effect("release_prepare", { job_id: id(), stop_generation: 7 }))).toEqual({ state: "confirmed", result: { outcome: "refused" } });
  expect(effects.apply(effect("release_commit", { job_id: id(), stop_generation: 8, execution_generation: 2 }))).toEqual({ state: "confirmed", result: { outcome: "refused" } });
  expect(notes).toEqual([
    { kind: "release_refused", action: "release_prepare", reason: "stop_mismatch" },
    { kind: "release_refused", action: "release_commit", reason: "prepared_mismatch" },
  ]);
  // 기록 포트가 던져도 답은 그대로다.
  const loud = ledgerEffects(ledger, () => NOW, () => {
    throw new Error("log");
  });
  expect(loud.apply(effect("release_prepare", { job_id: id(), stop_generation: 7 }))).toEqual({ state: "confirmed", result: { outcome: "refused" } });
  expect(effects.restart()).toBeNull();
});

test("처리기: merge_observed·source_forgotten을 장부의 묶음 연산 하나로 처리하고 recorded로 답한다. 모르는 게시도 recorded이고 적용하지 않는다", () => {
  const ledger = ready(open(tempPath()));
  const effects = ledgerEffects(ledger, () => NOW);
  const publication = id();
  sendOutput(ledger, "publication_candidate", { jobId: publication });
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
  sendOutput(ledger, "approval_card_request", { jobId: card, candidateDigest: digest("후보") });
  const approved = effect("approval_changed", approvalBody(card, { seq: 2 }));
  expect(effects.apply(approved)).toEqual(RECORDED);
  expect(effects.apply(approved)).toEqual(RECORDED);
  expect(effects.apply(effect("approval_changed", approvalBody(card, { seq: 1, state: "declined" })))).toEqual(RECORDED);
  expect(ledger.frontDoorApproval({ sender: "front-door", cardJobId: card })).toMatchObject({ known: true, value: { fact: { jobId: approved.job.job_id, seq: 2 }, valid: true } });
  // 같은 job_id 다른 본문은 unknown이다.
  expect(effects.apply(effect("approval_changed", { ...(approved.body as { job_id: string }), seq: 3 }))).toEqual({ state: "unknown" });
  const publication = id();
  sendOutput(ledger, "publication_candidate", { jobId: publication, candidateDigest: digest("후보") });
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

test("세대 권위 포트: 정지 세대는 접수 문이 준 값(모르면 known: false), 준비는 장부의 준비 칸, 실행 세대는 장부 run_epoch이고, 포트가 던지거나 장부를 읽지 못하면 닫힌 쪽이다", () => {
  const ledger = open(tempPath());
  ledger.applyStop({ generation: 7, stopped: false, now: NOW });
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
  // 받아 둔 정지 준비(9)는 접수 문의 지금 세대보다 클 때만 준비다. 지금 세대가 그 이상이면(낡은 칸) null이다.
  ledger.applyFrontDoorStopPrepare({ sender: "front-door", jobId: id(), requestDigest: digest("stop_prepare"), stopGeneration: 9, now: NOW });
  stop = 7;
  expect(authority().generations.stop).toEqual({ known: true, current: 7, prepared: 9 });
  stop = 9;
  expect(authority().generations.stop).toEqual({ known: true, current: 9, prepared: null });
  ledger.close();
  // 준비 칸을 읽지 못하면 정지 세대도 모른다(지어낸 null로 확정 검사를 통과시키지 않는다).
  expect(authority()).toEqual({ intakeOpen: true, generations: { stop: { known: false }, execution: { known: false } } });
});

// ---- 연결을 거친 처리 ----

interface Wired {
  link: FrontDoorLink;
  sent: Envelope[];
  front: KeyObject;
  supervisorKey: KeyObject;
}

// 접수 문의 정지 세대는 기본으로 장부의 지금 정지 기록이다(조립의 복원기가 읽는 값과 같은 출처).
const liveStop = (ledger: Ledger) => () => {
  const read = ledger.readStop();
  return read.known && read.value !== null ? read.value.generation : null;
};

async function wired(ledger: Ledger, policy = POLICY): Promise<Wired> {
  const front = generateKeyPairSync("ed25519");
  const supervisor = generateKeyPairSync("ed25519");
  const sent: Envelope[] = [];
  const link = createFrontDoorLink({
    now: () => NOW,
    frontDoorKey: () => front.publicKey,
    seal: (input) => FRONTDOOR_CONTRACT.seal(input, supervisor.privateKey),
    random: { bytes: (length) => new Uint8Array(randomBytes(length)) },
    policyRevision: POLICY,
    authority: ledgerAuthority(ledger, { intakeOpen: () => ledger.intakeOpen(), stopGeneration: liveStop(ledger) }),
    nonces: createNonceBook(() => NOW),
    send: (envelope) => {
      sent.push(envelope);
    },
    setTimer: () => () => {},
    answers: ledgerAnswers(ledger),
    effects: ledgerEffects(ledger, () => NOW),
    replyWaitMs: 5_000,
  });
  expect(await link.receive(fromFrontDoor(front.privateKey, "handshake", { policy_revision: policy }))).toMatchObject({ kind: "handshake", state: policy === POLICY ? "agreed" : "policy_mismatch" });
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

test("정적(낸 적 없는 대상의 사실은 모르는 대상): src/에서 감독이 낸 효과를 적는 곳은 송신기(outputs.ts) 하나이고, 송신기를 만드는 곳은 답 글만 내는 내부 연산(D-233), 게시 도구의 처리기, 지우기 확인을 부탁하는 도구의 처리기 셋이며 그 내부 연산을 부르는 생산자는 답 글만 내는 시험 고정 답 도구, request_reply 처리기 후보, 고정 안내 셋이다. 지우기 확인의 누름은 승인 변화로 오지 않으므로 낸 적 없는 카드의 승인 사실은 적용되지 않고, 게시 사실은 작성과 자체 리뷰를 켠 감독이 낸 후보에만 적용된다", async () => {
  // 출력 생산자(O10)가 송신기를 부르기 시작하면 이 시험을 그 길의 시험으로 바꾼다(그때부터 낸 대상의 사실이 적용된다).
  // 심벌마다 허용 위치와 쓰임 수(실행 코드에서 이름이 나온 수)를 단언한다: 별칭 호출·정의 파일 안의 두 번째 호출도 수를 바꾼다.
  expect(await usesInSrc("recordFrontDoorOutput")).toEqual({ "src/ledger/ledger.ts": 2, "src/supervisor/frontdoor/outputs.ts": 1 });
  expect(await usesInSrc("recordFrontDoorSentJob")).toEqual({ "src/ledger/ledger.ts": 2 });
  expect(await usesInSrc("createFrontDoorOutputs")).toEqual({ "src/supervisor/frontdoor/erase-tool.ts": 2, "src/supervisor/frontdoor/outputs.ts": 1, "src/supervisor/frontdoor/publication-tool.ts": 2, "src/supervisor/frontdoor/reply-candidates.ts": 2 });
  // 게시 후보를 내는 길은 이 처리기 하나다. 조립이 언제 잇는지는 boot.test.ts가 본다.
  expect(await usesInSrc("createPublicationTool")).toEqual({ "src/supervisor/frontdoor/publication-tool.ts": 1, "src/supervisor/runtime/publication-tool-wiring.ts": 2 });
  expect(await usesInSrc("createReplyCandidates")).toEqual({
    "src/supervisor/frontdoor/blocked-notice.ts": 2,
    "src/supervisor/frontdoor/reply-candidates.ts": 1,
    "src/supervisor/frontdoor/reply-tool.ts": 2,
    "src/supervisor/frontdoor/test-reply.ts": 2,
  });
  // 내부 연산이 내는 동작은 답 글 하나다(카드·게시를 내지 않는다).
  const reply = await readText("src/supervisor/frontdoor/reply-candidates.ts");
  expect([...reply.matchAll(/action: "([a-z_]+)"/g)].map((m) => m[1])).toEqual(["reply_candidate", "reply_candidate"]);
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

test("연결(D-79): 정책이 어긋난 연결에서도 정지 준비·확정이 처리되고, 권위 값의 준비 칸으로 늦은 준비·다른 세대의 확정·확정 뒤 재전달을 계약이 거절한다", async () => {
  const ledger = open(tempPath());
  ledger.applyStop({ generation: 7, stopped: false, now: NOW });
  const w = await wired(ledger, "policy-other");
  const send = (action: string, body: { job_id: string; stop_generation: number }) => w.link.receive(fromFrontDoor(w.front, action, body));
  // 준비 없는 확정은 계약이 거절한다(처리기에 닿지 않음).
  expect(await send("stop_commit", { job_id: id(), stop_generation: 8 })).toEqual({ kind: "rejected", reason: "generation_mismatch" });
  const prepareBody = { job_id: id(), stop_generation: 9 };
  const prepare = fromFrontDoor(w.front, "stop_prepare", prepareBody);
  const prepareJob = { job_id: prepareBody.job_id, action: "stop_prepare", request_digest: prepare.header.body_digest };
  expect(await w.link.receive(prepare)).toEqual({ kind: "effect", action: "stop_prepare", job: prepareJob, status: { state: "confirmed", result: { outcome: "prepared" } }, sent: true });
  expect((w.sent.at(-1) as Envelope).body).toEqual({ in_reply_to: prepare.header.request_id, ...prepareJob, status: { state: "confirmed", result: { outcome: "prepared" } } });
  // 받아 둔 준비(9)보다 낮은 늦은 준비, 준비와 다른 세대의 확정은 계약이 거절한다.
  expect(await send("stop_prepare", { job_id: id(), stop_generation: 8 })).toEqual({ kind: "rejected", reason: "generation_mismatch" });
  expect(await send("stop_commit", { job_id: id(), stop_generation: 10 })).toEqual({ kind: "rejected", reason: "generation_mismatch" });
  const commitBody = { job_id: id(), stop_generation: 9 };
  const commit = fromFrontDoor(w.front, "stop_commit", commitBody);
  const commitJob = { job_id: commitBody.job_id, action: "stop_commit", request_digest: commit.header.body_digest };
  expect(await w.link.receive(commit)).toEqual({ kind: "effect", action: "stop_commit", job: commitJob, status: { state: "confirmed", result: { outcome: "stopped" } }, sent: true });
  expect(ledger.readStop()).toMatchObject({ known: true, value: { generation: 9, stopped: true } });
  // 확정이 세대를 바꾼 뒤의 재전달은 계약이 거절하고, 현관은 job_lookup으로 결과를 확인한다(정책이 어긋난 연결에서도).
  expect(await w.link.receive(fromFrontDoor(w.front, "stop_commit", commitBody))).toEqual({ kind: "rejected", reason: "generation_mismatch" });
  const lookup = fromFrontDoor(w.front, "job_lookup", commitJob);
  expect(await w.link.receive(lookup)).toEqual({ kind: "replied", action: "job_lookup", sent: true });
  expect((w.sent.at(-1) as Envelope).body).toEqual({ in_reply_to: lookup.header.request_id, ...commitJob, status: { state: "confirmed", result: { outcome: "stopped" } } });
  // 입력은 정책이 어긋난 연결에서 받지 않는다(정지만의 예외).
  expect(await w.link.receive(fromFrontDoor(w.front, "input_submit", inputBody({ stop_generation: 9 })))).toMatchObject({ kind: "rejected" });
  expect(w.sent.map((e) => e.header.action)).toEqual(["handshake_reply", "job_status", "job_status", "job_status"]);
});

test("연결: 풀기 준비의 바로 답은 실행 세대를 실은 prepared이고 현관이 계약대로 받는다. 그 값을 실은 풀기 확정이 released이고, 확정 뒤 재전달·정지가 덮은 뒤의 늦은 확정은 계약이 거절한다", async () => {
  const ledger = open(tempPath());
  ledger.applyStop({ generation: 7, stopped: true, now: NOW });
  const w = await wired(ledger);
  const prepareBody = { job_id: id(), stop_generation: 7 };
  const prepare = fromFrontDoor(w.front, "release_prepare", prepareBody);
  const prepareJob = { job_id: prepareBody.job_id, action: "release_prepare", request_digest: prepare.header.body_digest };
  const prepared: JobStatus = { state: "confirmed", result: { outcome: "prepared", execution_generation: 2 } };
  expect(await w.link.receive(prepare)).toEqual({ kind: "effect", action: "release_prepare", job: prepareJob, status: prepared, sent: true });
  const reply = w.sent.at(-1) as Envelope;
  expect(reply.body).toEqual({ in_reply_to: prepare.header.request_id, ...prepareJob, status: prepared });
  expect((await FRONTDOOR_CONTRACT.verify(reply, frontDoorContext(w.supervisorKey, { [prepare.header.request_id]: { action: "release_prepare", job: prepareJob } }))).ok).toBe(true);
  // 다른 실행 세대의 확정은 계약이 거절한다(next).
  expect(await w.link.receive(fromFrontDoor(w.front, "release_commit", { job_id: id(), stop_generation: 7, execution_generation: 3 }))).toEqual({ kind: "rejected", reason: "generation_mismatch" });
  const commitBody = { job_id: id(), stop_generation: 7, execution_generation: 2 };
  const commit = fromFrontDoor(w.front, "release_commit", commitBody);
  const commitJob = { job_id: commitBody.job_id, action: "release_commit", request_digest: commit.header.body_digest };
  const released: JobStatus = { state: "confirmed", result: { outcome: "released" } };
  expect(await w.link.receive(commit)).toEqual({ kind: "effect", action: "release_commit", job: commitJob, status: released, sent: true });
  expect(ledger.runEpoch()).toEqual({ known: true, value: 2 });
  // 실행 세대를 올린 뒤의 재전달은 계약이 거절하고, 현관은 job_lookup으로 결과를 확인한다.
  expect(await w.link.receive(fromFrontDoor(w.front, "release_commit", commitBody))).toEqual({ kind: "rejected", reason: "generation_mismatch" });
  const lookup = fromFrontDoor(w.front, "job_lookup", commitJob);
  expect(await w.link.receive(lookup)).toEqual({ kind: "replied", action: "job_lookup", sent: true });
  expect((w.sent.at(-1) as Envelope).body).toEqual({ in_reply_to: lookup.header.request_id, ...commitJob, status: released });
  // 다음 정지에서: 풀기 준비 뒤 더 높은 정지 준비가 칸을 덮으면 그 풀기의 늦은 확정은 계약이 거절한다(정지가 이긴다).
  ledger.applyStop({ generation: 8, stopped: true, now: NOW });
  const again = { job_id: id(), stop_generation: 8 };
  expect(await w.link.receive(fromFrontDoor(w.front, "release_prepare", again))).toMatchObject({ kind: "effect", status: { state: "confirmed", result: { outcome: "prepared", execution_generation: 3 } } });
  expect(await w.link.receive(fromFrontDoor(w.front, "stop_prepare", { job_id: id(), stop_generation: 9 }))).toMatchObject({ kind: "effect", status: { state: "confirmed", result: { outcome: "prepared" } } });
  expect(await w.link.receive(fromFrontDoor(w.front, "release_commit", { job_id: id(), stop_generation: 8, execution_generation: 3 }))).toEqual({ kind: "rejected", reason: "generation_mismatch" });
  // 정지 준비가 대기하는 동안 온 늦은 풀기 준비는 세대 검사를 지나고 처리기가 refused로 답한다.
  expect(await w.link.receive(fromFrontDoor(w.front, "release_prepare", { job_id: id(), stop_generation: 8 }))).toMatchObject({ kind: "effect", status: { state: "confirmed", result: { outcome: "refused" } } });
  expect(ledger.runEpoch()).toEqual({ known: true, value: 2 });
  expect(ledger.frontDoorPrepared()).toMatchObject({ known: true, value: { kind: "stop", stopGeneration: 9 } });
});

test("연결: 정책이 어긋난 연결에서는 풀기 준비·확정을 받지 않는다(처리기에 닿지 않음)", async () => {
  const ledger = open(tempPath());
  ledger.applyStop({ generation: 7, stopped: true, now: NOW });
  const w = await wired(ledger, "policy-other");
  const body = { job_id: id(), stop_generation: 7 };
  expect(await w.link.receive(fromFrontDoor(w.front, "release_prepare", body))).toMatchObject({ kind: "rejected" });
  expect(ledger.frontDoorJob({ sender: "front-door", jobId: body.job_id })).toEqual({ known: true, value: null });
  expect(ledger.frontDoorPrepared()).toEqual({ known: true, value: null });
  expect(w.sent.map((e) => e.header.action)).toEqual(["handshake_reply"]);
});

test("정적(pending 경로 0): src/에서 recordFrontDoorJob·settleFrontDoorJob을 부르는 곳이 없고, 처리기는 묶음 연산 열을 한 번씩만 부른다", async () => {
  // 정의 파일(장부) 밖의 운영 코드 어디에도 이름이 나오지 않는다. 운영 코드의 모든 스크립트 파일을 보고, 점 호출이 아닌 길(구조 분해·별칭·
  // bind·o["이름"])도 이름이 나온 수로 센다. 정의 파일은 이름이 나온 수로 가르지 못해(정의·입력 검사의 이름표·오류 문구) 아래에서 따로 본다.
  for (const symbol of ["recordFrontDoorJob", "settleFrontDoorJob"]) {
    const outside = (found: Record<string, unknown>) => Object.keys(found).filter((path) => path !== "src/ledger/ledger.ts");
    expect({ symbol, uses: outside(await usesInSrc(symbol)), extracted: outside(await extractionsInSrc(symbol)) }).toEqual({ symbol, uses: [], extracted: [] });
  }
  // 정의 파일 안에서도 다른 메서드가 두 연산을 따로 부르지 않는다(따로 부르면 그 사이에 죽은 작업이 pending으로 남는다, ledger.md).
  // 실행 코드(주석 뺌)에서 본다. 이름이 나와도 되는 자리는 메서드 정의, 입력 검사의 이름표(exact의 마지막 인자), 오류 생성자(new …Error)의
  // 첫 인자인 문자열 셋이다. 점 호출은 점 뒤의 이름으로, 그 밖의 길(this["이름"](…), bind, 구조 분해)은 꺼낸 자리로 잡는다.
  // 오류 문구는 문자열 안에서 이름 뒤에 무엇이 오든(콜론·공백 유무) 메시지다. 이름만 담은 문자열이 다른 자리에 있으면 계산된 접근으로 본다.
  const ledgerCode = executableCode(await readText("src/ledger/ledger.ts"));
  expect(ledgerCode.match(/\.\s*(?:recordFrontDoorJob|settleFrontDoorJob)(?![\w$])/g)).toBeNull();
  for (const symbol of ["recordFrontDoorJob", "settleFrontDoorJob"]) {
    const withoutMessages = ledgerCode.replaceAll(new RegExp(`(new\\s+[A-Za-z_$][\\w$]*Error\\s*\\(\\s*["'\`])${symbol}(?![\\w$])`, "g"), "$1오류");
    expect({ symbol, extracted: extractedUses(withoutMessages, symbol) }).toEqual({ symbol, extracted: [] });
  }
  const effects = await readText("src/supervisor/frontdoor/effects.ts");
  expect(effects.match(/\.applyFrontDoor\w*\s*\(/g)).toEqual([".applyFrontDoorInput(", ".applyFrontDoorCancel(", ".applyFrontDoorMerge(", ".applyFrontDoorForget(", ".applyFrontDoorApproval(", ".applyFrontDoorPublication(", ".applyFrontDoorStopPrepare(", ".applyFrontDoorStopCommit(", ".applyFrontDoorReleasePrepare(", ".applyFrontDoorReleaseCommit("]);
  // 처리기의 실행 코드(주석 뺌)에 pending이 없다.
  expect(symbolUses(effects, "pending")).toBe(0);
});
