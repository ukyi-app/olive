// 판 13의 현관 사실 둘(승인 변화·게시 변화)의 적용: 받은 효과 줄 기록 → 사실 줄 → recorded 확정이 한 트랜잭션이고, 모르는 대상(D-214)은
// recorded로 적되 아무것에도 적용하지 않는다. 대상마다 늦은 순번을 버리고, 승인의 유효는 지금 정지 세대와 대조한다(D-81). 게시의 applied
// posted·not_posted는 아직 확정되지 않은 게시 연결을 확정한다. ID·digest·시각은 이 시험이 지어낸 값이다.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { APPROVAL_STATES, PUBLICATION_STATES } from "../../src/contract/v2/index.ts";
import {
  APPROVAL_FACT_STATES,
  type FrontDoorApprovalInput,
  type FrontDoorPublicationInput,
  type Ledger,
  LedgerInputError,
  loadMigrations,
  MIGRATIONS_DIR,
  PUBLICATION_FACT_STATES,
} from "../../src/ledger/index.ts";
import { ledgerAnswers } from "../../src/supervisor/frontdoor/answers.ts";
import { digest, grant, id, must, NOW, open, ready, sendOutput, tempPath } from "./helpers.ts";

// 판 13의 이관 파일. 판 번호가 바뀌면 이 이름과 ledger-v13.test.ts의 이름만 바꾼다.
const FILE = "0013-frontdoor-facts.sql";
const FACTS_VERSION = loadMigrations().findIndex((m) => m.name === FILE) + 1;
// 낸 출력의 묶음 쓰기가 생긴 판(15). 그 앞의 판 목록으로 연 장부에서만 원 요청만 적은 낸 효과를 만들 수 있다.
const OUTPUTS_VERSION = loadMigrations().findIndex((m) => m.name === "0015-frontdoor-outputs.sql") + 1;
const FRONT = "front-door";
const RECORDED = { state: "confirmed", result: { outcome: "recorded" } } as const;

const approval = (cardJobId: string, overrides: Partial<FrontDoorApprovalInput> = {}): FrontDoorApprovalInput => {
  const jobId = id();
  return {
    sender: FRONT,
    jobId,
    requestDigest: digest(`approval_changed ${jobId}`),
    stopGeneration: 0,
    cardJobId,
    candidateDigest: digest("candidate"),
    seq: 1,
    state: "approved",
    now: NOW,
    ...overrides,
  };
};
const publication = (publicationJobId: string, overrides: Partial<FrontDoorPublicationInput> = {}): FrontDoorPublicationInput => {
  const jobId = id();
  return {
    sender: FRONT,
    jobId,
    requestDigest: digest(`publication_changed ${jobId}`),
    publicationJobId,
    candidateDigest: digest("candidate"),
    seq: 1,
    state: "posted",
    now: NOW,
    ...overrides,
  };
};
// 감독이 낸 확인 카드·게시(출력 조각이 만들 길을 장부의 묶음 쓰기로 대신한다). 낸 효과는 접수가 열려 있어야 적힌다(start). 게시는 게시
// 연결과 함께 적힌다. 후보 digest는 digest("candidate")다.
const sentCard = (ledger: Ledger) => sendOutput(ledger, "approval_card_request").job.jobId;
const sentPublication = (ledger: Ledger) => sendOutput(ledger, "publication_candidate").job.jobId;
const read = <T>(r: { known: true; value: T } | { known: false; reason: string }): T => {
  if (!r.known) throw new Error(`읽기 모름: ${r.reason}`);
  return r.value;
};
const disposition = (ledger: Ledger, jobId: string) => read(ledger.frontDoorFact({ sender: FRONT, jobId }))?.disposition;
const link = (ledger: Ledger, jobId: string) => read(ledger.publications()).find((p) => p.frontJobId === jobId);
const refOf = (j: { jobId: string; requestDigest: string }, action: string) => ({ job_id: j.jobId, action, request_digest: j.requestDigest });

function raw(path: string, run: (db: Database) => void): void {
  const db = new Database(path);
  try {
    db.run("PRAGMA foreign_keys = ON");
    run(db);
  } finally {
    db.close();
  }
}

test("모르는 대상(D-214): 감독이 낸 적 없는 카드·게시를 가리키는 사실은 recorded로 확정하고 unknown_target으로 적으며, 승인·게시 연결 어디에도 적용하지 않는다", () => {
  const ledger = ready(open(tempPath()));
  // 게시 연결은 있지만 낸 효과(게시 후보)가 없다: 출력 조각 전의 장부와 같다.
  const linkOnly = id();
  must(ledger.recordPublication({ frontJobId: linkOnly, candidateDigest: digest("candidate"), runId: null, now: NOW }));
  const card = id();
  const a = approval(card);
  const applied = must(ledger.applyFrontDoorApproval(a));
  expect(applied).toMatchObject({ outcome: "applied", job: { action: "approval_changed", state: "confirmed", outcome: "recorded" } });
  expect(read(ledger.frontDoorFact({ sender: FRONT, jobId: a.jobId }))).toEqual({
    sender: FRONT,
    jobId: a.jobId,
    action: "approval_changed",
    targetJobId: card,
    seq: 1,
    state: "approved",
    candidateDigest: a.candidateDigest,
    stopGeneration: 0,
    disposition: "unknown_target",
    receivedAt: NOW,
  });
  expect(read(ledger.frontDoorApproval({ sender: FRONT, cardJobId: card }))).toBeNull();
  const p = publication(linkOnly);
  expect(must(ledger.applyFrontDoorPublication(p)).job).toMatchObject({ action: "publication_changed", state: "confirmed", outcome: "recorded" });
  expect(disposition(ledger, p.jobId)).toBe("unknown_target");
  expect(read(ledger.frontDoorPublicationFact({ sender: FRONT, publicationJobId: linkOnly }))).toBeNull();
  expect(link(ledger, linkOnly)).toMatchObject({ state: "pending", outcome: null });
  // 다른 동작으로 낸 같은 job_id(카드를 게시로, 게시를 카드로)도 그 동작의 대상이 아니다.
  const progress = sendOutput(ledger, "progress_update").job.jobId;
  const crossedCard = sentPublication(ledger);
  const crossedPublication = sentCard(ledger);
  for (const target of [progress, crossedCard]) expect(disposition(ledger, must(ledger.applyFrontDoorApproval(approval(target))).job.jobId)).toBe("unknown_target");
  for (const target of [progress, crossedPublication]) expect(disposition(ledger, must(ledger.applyFrontDoorPublication(publication(target))).job.jobId)).toBe("unknown_target");
  // 현관의 job_lookup도 같은 기록(recorded)을 읽는다.
  expect(ledgerAnswers(ledger).jobStatus(refOf(a, "approval_changed"))).toEqual(RECORDED);
  expect(ledgerAnswers(ledger).jobStatus(refOf(p, "publication_changed"))).toEqual(RECORDED);
});

test("승인 순번: 낸 카드의 사실은 적용한 순번보다 클 때만 applied(그 카드의 지금 상태)이고, 같거나 작으면 stale로 적고 버린다. 건너뛴 순번은 받는다", () => {
  const ledger = ready(open(tempPath()));
  const card = sentCard(ledger);
  const other = sentCard(ledger);
  const first = approval(card, { seq: 2, state: "approved" });
  must(ledger.applyFrontDoorApproval(first));
  expect(disposition(ledger, first.jobId)).toBe("applied");
  expect(read(ledger.frontDoorApproval({ sender: FRONT, cardJobId: card }))).toMatchObject({ fact: { jobId: first.jobId, seq: 2, state: "approved" }, valid: true });
  for (const [seq, state] of [
    [2, "declined"],
    [1, "invalidated"],
  ] as const) {
    const late = approval(card, { seq, state });
    expect(must(ledger.applyFrontDoorApproval(late)).job).toMatchObject({ state: "confirmed", outcome: "recorded" });
    expect(disposition(ledger, late.jobId)).toBe("stale");
  }
  expect(read(ledger.frontDoorApproval({ sender: FRONT, cardJobId: card }))?.fact.jobId).toBe(first.jobId);
  // 순번은 카드마다다: 다른 카드의 1은 적용된다.
  const otherFirst = approval(other, { seq: 1, state: "expired" });
  must(ledger.applyFrontDoorApproval(otherFirst));
  expect(disposition(ledger, otherFirst.jobId)).toBe("applied");
  const jumped = approval(card, { seq: 9, state: "declined" });
  must(ledger.applyFrontDoorApproval(jumped));
  expect(disposition(ledger, jumped.jobId)).toBe("applied");
  expect(read(ledger.frontDoorApproval({ sender: FRONT, cardJobId: card }))).toMatchObject({ fact: { seq: 9, state: "declined" }, valid: false });
  // 늦은 순번이 stale로 남은 뒤에도 그 사이 순번은 적용한 최대(9)보다 작아 버린다.
  const between = approval(card, { seq: 5, state: "approved" });
  must(ledger.applyFrontDoorApproval(between));
  expect(disposition(ledger, between.jobId)).toBe("stale");
  expect(read(ledger.frontDoorApproval({ sender: FRONT, cardJobId: card }))).toMatchObject({ fact: { seq: 9, state: "declined" }, valid: false });
});

test("승인의 유효(D-81): approved이고 사실의 정지 세대가 지금 정지 세대이고 정지가 아닐 때만 유효다. 정지 세대가 바뀌면 지우지 않고 무효로 읽힌다", () => {
  const ledger = ready(open(tempPath()));
  const card = sentCard(ledger);
  const granted = approval(card, { seq: 1, state: "approved", stopGeneration: 0 });
  must(ledger.applyFrontDoorApproval(granted));
  expect(read(ledger.frontDoorApproval({ sender: FRONT, cardJobId: card }))?.valid).toBe(true);
  // 같은 세대의 정지: 무효. 정지가 풀려도 세대가 바뀌었으면(정지를 건너옴) 무효다.
  must(ledger.applyStop({ generation: 0, stopped: true, now: NOW }));
  expect(read(ledger.frontDoorApproval({ sender: FRONT, cardJobId: card }))?.valid).toBe(false);
  must(ledger.applyStop({ generation: 1, stopped: true, now: NOW }));
  must(ledger.releaseStop({ generation: 1, now: NOW }));
  expect(ledger.readStop()).toMatchObject({ known: true, value: { generation: 1, stopped: false } });
  expect(read(ledger.frontDoorApproval({ sender: FRONT, cardJobId: card }))).toMatchObject({ fact: { jobId: granted.jobId, stopGeneration: 0 }, valid: false });
  // 받은 줄은 그대로다(지우지 않는다).
  expect(disposition(ledger, granted.jobId)).toBe("applied");
  // 정지 전에 낸 카드에 새 세대의 승인(더 큰 순번)이 와도 무효다(D-219: 카드 세대 0 ≠ 사실 세대 1). 새 세대에 낸 카드의 승인은 유효다.
  const again = approval(card, { seq: 2, state: "approved", stopGeneration: 1 });
  must(ledger.applyFrontDoorApproval(again));
  expect(read(ledger.frontDoorApproval({ sender: FRONT, cardJobId: card }))).toMatchObject({ fact: { jobId: again.jobId }, valid: false });
  expect(grant(ledger)).toBe(true);
  const fresh = sentCard(ledger);
  must(ledger.applyFrontDoorApproval(approval(fresh, { seq: 2, state: "approved", stopGeneration: 1 })));
  expect(read(ledger.frontDoorApproval({ sender: FRONT, cardJobId: fresh }))?.valid).toBe(true);
  // 승인 밖의 상태는 세대가 같아도 무효다.
  for (const [seq, state] of [
    [3, "declined"],
    [4, "expired"],
    [5, "invalidated"],
  ] as const) {
    must(ledger.applyFrontDoorApproval(approval(fresh, { seq, state, stopGeneration: 1 })));
    expect(read(ledger.frontDoorApproval({ sender: FRONT, cardJobId: fresh }))).toMatchObject({ fact: { state }, valid: false });
  }
});

test("승인의 유효: 정지 기록이 없으면(모름) 무효다", () => {
  // 낸 효과는 접수가 열려야 적히므로(start) 정지 기록이 없는 장부에는 장부 쓰기로 카드를 낼 수 없다. 원 SQL로 낸 카드 줄만 넣는다.
  // 판 15부터는 원 SQL로도 정지 기록 없이 카드를 낼 수 없어(내용 줄의 트리거) 그 앞의 판 목록으로 연다.
  const path = tempPath();
  const before15 = { migrations: loadMigrations().slice(0, OUTPUTS_VERSION - 1) };
  open(path, before15).close();
  const card = id();
  raw(path, (db) => {
    db.query("INSERT INTO frontdoor_sent_jobs (recipient, job_id, action, request_digest, recorded_at) VALUES ('front-door', ?, 'approval_card_request', ?, 1)").run(card, digest("card"));
  });
  const ledger = open(path, before15);
  expect(ledger.readStop()).toEqual({ known: true, value: null });
  const a = approval(card);
  must(ledger.applyFrontDoorApproval(a));
  expect(disposition(ledger, a.jobId)).toBe("applied");
  expect(read(ledger.frontDoorApproval({ sender: FRONT, cardJobId: card }))).toMatchObject({ fact: { jobId: a.jobId, state: "approved" }, valid: false });
});

test("게시 변화: 낸 게시의 applied posted·not_posted는 아직 확정되지 않은(pending·unknown) 게시 연결을 확정하고, closed와 확정 뒤의 다른 결과는 사실 표에만 남는다", () => {
  const ledger = ready(open(tempPath()));
  const posted = sentPublication(ledger);
  const p1 = publication(posted, { seq: 1, state: "posted", now: NOW + 3 });
  expect(must(ledger.applyFrontDoorPublication(p1)).job).toMatchObject({ outcome: "recorded" });
  expect(disposition(ledger, p1.jobId)).toBe("applied");
  expect(link(ledger, posted)).toEqual({ frontJobId: posted, candidateDigest: digest("candidate"), runId: null, state: "confirmed", outcome: "posted" });
  const closed = publication(posted, { seq: 2, state: "closed" });
  must(ledger.applyFrontDoorPublication(closed));
  expect(disposition(ledger, closed.jobId)).toBe("applied");
  expect(read(ledger.frontDoorPublicationFact({ sender: FRONT, publicationJobId: posted }))).toMatchObject({ jobId: closed.jobId, seq: 2, state: "closed" });
  expect(link(ledger, posted)).toMatchObject({ state: "confirmed", outcome: "posted" });
  const notPosted = publication(posted, { seq: 3, state: "not_posted" });
  must(ledger.applyFrontDoorPublication(notPosted));
  expect(link(ledger, posted)).toMatchObject({ state: "confirmed", outcome: "posted" });
  // 모름(unknown)으로 적힌 게시 연결도 확정한다.
  const unknown = sentPublication(ledger);
  must(ledger.settlePublication(unknown, { kind: "unknown" }, NOW));
  must(ledger.applyFrontDoorPublication(publication(unknown, { state: "not_posted" })));
  expect(link(ledger, unknown)).toMatchObject({ state: "confirmed", outcome: "not_posted" });
  // closed만 온 게시 연결은 pending 그대로다.
  const onlyClosed = sentPublication(ledger);
  must(ledger.applyFrontDoorPublication(publication(onlyClosed, { state: "closed" })));
  expect(link(ledger, onlyClosed)).toMatchObject({ state: "pending", outcome: null });
  // 게시 연결 줄 없이 낸 게시(판 15 전의 쓰기로만 생긴다): 사실은 적용하고(지금 상태) 확정할 연결은 없다. 판 15의 장부에서 이 상태가
  // 생기지 않는 것은 ledger-v15.test.ts가 본다.
  const old = ready(open(tempPath(), { migrations: loadMigrations().slice(0, OUTPUTS_VERSION - 1) }));
  const noLink = id();
  must(old.recordFrontDoorSentJob({ recipient: FRONT, jobId: noLink, action: "publication_candidate", requestDigest: digest("publication"), now: NOW }));
  const bare = publication(noLink);
  must(old.applyFrontDoorPublication(bare));
  expect(disposition(old, bare.jobId)).toBe("applied");
  expect(link(old, noLink)).toBeUndefined();
});

test("게시 변화의 순번과 후보: stale은 게시 연결을 바꾸지 않고, 게시 연결의 후보 digest와 다른 사실은 candidate_mismatch로 적용하지 않으며 순번도 세지 않는다", () => {
  const ledger = ready(open(tempPath()));
  const target = sentPublication(ledger);
  const mismatch = publication(target, { seq: 5, state: "posted", candidateDigest: digest("other candidate") });
  must(ledger.applyFrontDoorPublication(mismatch));
  expect(disposition(ledger, mismatch.jobId)).toBe("candidate_mismatch");
  expect(link(ledger, target)).toMatchObject({ state: "pending" });
  expect(read(ledger.frontDoorPublicationFact({ sender: FRONT, publicationJobId: target }))).toBeNull();
  const closed = publication(target, { seq: 2, state: "closed" });
  must(ledger.applyFrontDoorPublication(closed));
  expect(disposition(ledger, closed.jobId)).toBe("applied");
  const late = publication(target, { seq: 2, state: "posted" });
  must(ledger.applyFrontDoorPublication(late));
  expect(disposition(ledger, late.jobId)).toBe("stale");
  expect(link(ledger, target)).toMatchObject({ state: "pending", outcome: null });
  const earlier = publication(target, { seq: 1, state: "not_posted" });
  must(ledger.applyFrontDoorPublication(earlier));
  expect(disposition(ledger, earlier.jobId)).toBe("stale");
  expect(link(ledger, target)).toMatchObject({ state: "pending", outcome: null });
  expect(read(ledger.frontDoorPublicationFact({ sender: FRONT, publicationJobId: target }))).toMatchObject({ jobId: closed.jobId });
});

test("재전달과 충돌: 같은 본문은 기록된 recorded(사실 줄 하나, 다시 적용하지 않음), 같은 job_id 다른 본문·다른 동작은 conflict이고 아무것도 적지 않는다", () => {
  const ledger = ready(open(tempPath()));
  const card = sentCard(ledger);
  const a = approval(card, { seq: 1 });
  const first = must(ledger.applyFrontDoorApproval(a));
  expect(must(ledger.applyFrontDoorApproval({ ...a, now: NOW + 5 }))).toEqual({ ok: true, outcome: "existing", job: first.job });
  // 재전달이 stale로 다시 적히면 안 된다: 사실 줄은 처음 것 하나이고 applied 그대로다.
  expect(disposition(ledger, a.jobId)).toBe("applied");
  expect(must(ledger.applyFrontDoorApproval({ ...a, requestDigest: digest("other"), seq: 7, state: "declined" }))).toEqual({ ok: true, outcome: "conflict", job: first.job });
  expect(read(ledger.frontDoorApproval({ sender: FRONT, cardJobId: card }))).toMatchObject({ fact: { seq: 1, state: "approved" } });
  const target = sentPublication(ledger);
  expect(must(ledger.applyFrontDoorPublication({ ...publication(target), jobId: a.jobId }))).toEqual({ ok: true, outcome: "conflict", job: first.job });
  expect(link(ledger, target)).toMatchObject({ state: "pending" });
  const p = publication(target, { state: "closed" });
  const pFirst = must(ledger.applyFrontDoorPublication(p));
  expect(must(ledger.applyFrontDoorPublication(p))).toEqual({ ok: true, outcome: "existing", job: pFirst.job });
  expect(must(ledger.applyFrontDoorPublication({ ...p, requestDigest: digest("x"), state: "posted", seq: 9 }))).toMatchObject({ outcome: "conflict" });
  expect(link(ledger, target)).toMatchObject({ state: "pending" });
  // 앞서 기록만 된 pending 줄은 같은 본문이 오면 사실과 함께 확정한다(pending을 남기지 않는다).
  const pending = approval(card, { seq: 3 });
  must(ledger.recordFrontDoorJob({ sender: FRONT, jobId: pending.jobId, action: "approval_changed", requestDigest: pending.requestDigest, now: NOW - 1 }));
  expect(must(ledger.applyFrontDoorApproval(pending))).toMatchObject({ outcome: "applied", job: { state: "confirmed", outcome: "recorded", receivedAt: NOW - 1 } });
  expect(disposition(ledger, pending.jobId)).toBe("applied");
});

test("고장 주입(I1): 사실 적용이 커밋 전에 실패하면 받은 효과 줄·사실 줄·게시 연결 확정이 모두 없고(job_lookup은 unknown), 다시 연 장부에서 같은 재전달이 처음처럼 처리된다", () => {
  const path = tempPath();
  let armed = false;
  const faults = {
    at(point: string) {
      if (armed && (point === "frontdoor_approval:before_commit" || point === "frontdoor_publication:before_commit")) throw new Error("injected");
    },
  };
  const ledger = ready(open(path, { faults }));
  const card = sentCard(ledger);
  const target = sentPublication(ledger);
  armed = true;
  const a = approval(card);
  const p = publication(target, { state: "posted" });
  expect(ledger.applyFrontDoorApproval(a)).toEqual({ ok: false, reason: "ledger_unwritable" });
  expect(ledger.applyFrontDoorPublication(p)).toEqual({ ok: false, reason: "ledger_unwritable" });
  for (const [j, action] of [
    [a, "approval_changed"],
    [p, "publication_changed"],
  ] as const) {
    expect(ledger.frontDoorJob({ sender: FRONT, jobId: j.jobId })).toEqual({ known: true, value: null });
    expect(ledger.frontDoorFact({ sender: FRONT, jobId: j.jobId })).toEqual({ known: true, value: null });
    expect(ledgerAnswers(ledger).jobStatus(refOf(j, action))).toEqual({ state: "unknown" });
  }
  expect(read(ledger.frontDoorApproval({ sender: FRONT, cardJobId: card }))).toBeNull();
  expect(link(ledger, target)).toMatchObject({ state: "pending", outcome: null });
  ledger.close();
  armed = false;
  const reopened = open(path);
  expect(must(reopened.applyFrontDoorApproval(a))).toMatchObject({ outcome: "applied", job: { state: "confirmed", outcome: "recorded" } });
  expect(must(reopened.applyFrontDoorPublication(p))).toMatchObject({ outcome: "applied", job: { state: "confirmed", outcome: "recorded" } });
  expect(disposition(reopened, a.jobId)).toBe("applied");
  expect(link(reopened, target)).toMatchObject({ state: "confirmed", outcome: "posted" });
});

test("쓰기 모드 continue: 사실은 정지 중·접수 닫힘·장부 실패 뒤에도 적는다(계약: 접수가 닫혀도 받는다)", () => {
  const path = tempPath();
  let armed = false;
  const ledger = ready(open(path, { faults: { at: (point: string) => { if (armed && point === "pause:before_commit") throw new Error("injected"); } } }));
  const card = sentCard(ledger);
  const target = sentPublication(ledger);
  must(ledger.applyStop({ generation: 0, stopped: true, now: NOW }));
  expect(ledger.intakeOpen()).toBe(false);
  const declined = approval(card, { state: "declined" });
  must(ledger.applyFrontDoorApproval(declined));
  expect(disposition(ledger, declined.jobId)).toBe("applied");
  armed = true;
  expect(ledger.setPause(NOW + 1)).toEqual({ ok: false, reason: "ledger_unwritable" });
  expect(ledger.health().writable).toBe(false);
  const p = publication(target, { state: "not_posted" });
  must(ledger.applyFrontDoorPublication(p));
  expect(disposition(ledger, p.jobId)).toBe("applied");
  expect(link(ledger, target)).toMatchObject({ state: "confirmed", outcome: "not_posted" });
});

test("트리거: 직접 SQL로도 받은 pending 줄 없이·맞지 않는 판정으로 사실을 넣거나, 고치거나, 지우거나, 같은 키로 덮을 수 없다(두 표 모두)", () => {
  const path = tempPath();
  const ledger = ready(open(path));
  const card = sentCard(ledger);
  const target = sentPublication(ledger);
  const a = approval(card, { seq: 2 });
  must(ledger.applyFrontDoorApproval(a));
  const p = publication(target, { seq: 2, state: "closed" });
  must(ledger.applyFrontDoorPublication(p));
  // pending 줄만 있는 작업(사실 줄을 붙일 수 있는 유일한 상태).
  const open1 = approval(card, { seq: 3 });
  must(ledger.recordFrontDoorJob({ sender: FRONT, jobId: open1.jobId, action: "approval_changed", requestDigest: open1.requestDigest, now: NOW }));
  const open2 = publication(target, { seq: 3 });
  must(ledger.recordFrontDoorJob({ sender: FRONT, jobId: open2.jobId, action: "publication_changed", requestDigest: open2.requestDigest, now: NOW }));
  // 사실 줄 없이 확정된 작업(따로 기록·확정한 줄): 확정 뒤에는 사실을 덧붙일 수 없다.
  const settledOnly = (action: "approval_changed" | "publication_changed") => {
    const jobId = id();
    const requestDigest = digest(`settled ${jobId}`);
    must(ledger.recordFrontDoorJob({ sender: FRONT, jobId, action, requestDigest, now: NOW }));
    must(ledger.settleFrontDoorJob({ sender: FRONT, jobId, action, requestDigest, outcome: "recorded", executionGeneration: null, now: NOW }));
    return jobId;
  };
  const settledApproval = settledOnly("approval_changed");
  const settledPublication = settledOnly("publication_changed");
  ledger.close();
  const approvalInsert = (jobId: string, cardJobId: string, seq: number, disposition: string): [string, ...(string | number)[]] => [
    "INSERT INTO frontdoor_approval_facts (sender, job_id, card_job_id, seq, state, candidate_digest, stop_generation, disposition, received_at) VALUES ('front-door', ?, ?, ?, 'approved', ?, 0, ?, 1)",
    jobId,
    cardJobId,
    seq,
    digest("candidate"),
    disposition,
  ];
  const publicationInsert = (jobId: string, publicationJobId: string, seq: number, disposition: string, candidate = digest("candidate")): [string, ...(string | number)[]] => [
    "INSERT INTO frontdoor_publication_facts (sender, job_id, publication_job_id, seq, state, candidate_digest, disposition, received_at) VALUES ('front-door', ?, ?, ?, 'posted', ?, ?, 1)",
    jobId,
    publicationJobId,
    seq,
    candidate,
    disposition,
  ];
  raw(path, (db) => {
    const denied: [string, ...(string | number)[]][] = [
      // 받은 효과 줄이 없거나, 이미 확정됐거나, 다른 동작이다.
      approvalInsert(id(), card, 3, "applied"),
      approvalInsert(a.jobId, card, 3, "applied"),
      approvalInsert(open2.jobId, card, 3, "applied"),
      publicationInsert(id(), target, 3, "applied"),
      publicationInsert(open1.jobId, target, 3, "applied"),
      approvalInsert(settledApproval, card, 3, "applied"),
      publicationInsert(settledPublication, target, 3, "applied"),
      // 판정이 장부와 다르다.
      approvalInsert(open1.jobId, card, 2, "applied"),
      approvalInsert(open1.jobId, card, 3, "stale"),
      approvalInsert(open1.jobId, card, 3, "unknown_target"),
      approvalInsert(open1.jobId, id(), 3, "applied"),
      publicationInsert(open2.jobId, target, 2, "applied"),
      publicationInsert(open2.jobId, target, 3, "stale"),
      publicationInsert(open2.jobId, target, 3, "applied", digest("other")),
      publicationInsert(open2.jobId, id(), 3, "applied"),
      // 고치기·지우기·덮기.
      ["UPDATE frontdoor_approval_facts SET disposition = 'stale' WHERE job_id = ?", a.jobId],
      ["UPDATE frontdoor_approval_facts SET seq = 1 WHERE job_id = ?", a.jobId],
      ["DELETE FROM frontdoor_approval_facts WHERE job_id = ?", a.jobId],
      ["INSERT OR REPLACE INTO frontdoor_approval_facts SELECT * FROM frontdoor_approval_facts WHERE job_id = ?", a.jobId],
      ["UPDATE frontdoor_publication_facts SET state = 'posted' WHERE job_id = ?", p.jobId],
      ["DELETE FROM frontdoor_publication_facts WHERE job_id = ?", p.jobId],
      ["INSERT OR REPLACE INTO frontdoor_publication_facts SELECT * FROM frontdoor_publication_facts WHERE job_id = ?", p.jobId],
    ];
    for (const [sql, ...params] of denied) expect(() => db.query(sql).run(...params), `${sql} ${params.join(" ")}`).toThrow();
    expect(db.query("SELECT job_id, disposition FROM frontdoor_approval_facts").all()).toEqual([{ job_id: a.jobId, disposition: "applied" }]);
    expect(db.query("SELECT job_id, disposition FROM frontdoor_publication_facts").all()).toEqual([{ job_id: p.jobId, disposition: "applied" }]);
    // 장부와 같은 판정이면 원 SQL로도 들어간다(트리거가 막는 것은 판정의 어긋남이다).
    for (const [sql, ...params] of [approvalInsert(open1.jobId, card, 3, "applied"), publicationInsert(open2.jobId, target, 3, "applied")]) db.query(sql).run(...params);
    expect(db.query("SELECT state, outcome FROM publications WHERE front_job_id = ?").get(target)).toEqual({ state: "confirmed", outcome: "posted" });
  });
});

test("입력의 꼴: 틀리면 트랜잭션을 열기 전에 LedgerInputError이고 아무것도 적지 않는다. 판 13 전의 장부는 transition_denied, 읽기는 기록 없음이다", () => {
  const ledger = ready(open(tempPath()));
  const card = id();
  for (const bad of [
    approval(card, { sender: "supervisor" }),
    approval(card, { jobId: id().toUpperCase() }),
    approval(card, { requestDigest: "x" }),
    approval(card, { stopGeneration: -1 }),
    approval("card"),
    approval(card, { candidateDigest: "글" }),
    approval(card, { seq: 0 }),
    approval(card, { seq: 1.5 }),
    approval(card, { state: "posted" }),
    { ...approval(card), text: "글" },
  ]) {
    expect(() => ledger.applyFrontDoorApproval(bad as FrontDoorApprovalInput)).toThrow(LedgerInputError);
  }
  for (const bad of [
    publication(card, { seq: 0 }),
    publication(card, { state: "approved" }),
    publication("게시"),
    { ...publication(card), stopGeneration: 0 },
  ]) {
    expect(() => ledger.applyFrontDoorPublication(bad as FrontDoorPublicationInput)).toThrow(LedgerInputError);
  }
  expect(() => ledger.frontDoorApproval({ sender: FRONT, cardJobId: "card" })).toThrow(LedgerInputError);
  const old = ready(open(tempPath(), { migrations: loadMigrations().slice(0, FACTS_VERSION - 1) }));
  const a = approval(card);
  expect(old.applyFrontDoorApproval(a)).toEqual({ ok: false, reason: "transition_denied" });
  expect(old.applyFrontDoorPublication(publication(card))).toEqual({ ok: false, reason: "transition_denied" });
  expect(old.frontDoorJob({ sender: FRONT, jobId: a.jobId })).toEqual({ known: true, value: null });
  expect(old.frontDoorFact({ sender: FRONT, jobId: a.jobId })).toEqual({ known: true, value: null });
  expect(old.frontDoorApproval({ sender: FRONT, cardJobId: card })).toEqual({ known: true, value: null });
  expect(old.frontDoorPublicationFact({ sender: FRONT, publicationJobId: card })).toEqual({ known: true, value: null });
});

test("대조: 장부의 사실 상태 목록은 계약(events.ts)의 목록과 같고, 판 13의 CHECK 목록과도 같다", () => {
  expect([...APPROVAL_FACT_STATES]).toEqual([...APPROVAL_STATES]);
  expect([...PUBLICATION_FACT_STATES]).toEqual([...PUBLICATION_STATES]);
  const sql = readFileSync(join(MIGRATIONS_DIR, FILE), "utf8");
  const statesIn = (table: string) => {
    const match = new RegExp(`CREATE TABLE ${table} \\([\\s\\S]*?state TEXT NOT NULL CHECK \\(state IN \\(([^)]*)\\)`).exec(sql);
    return [...(match?.[1] ?? "").matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
  };
  expect(statesIn("frontdoor_approval_facts")).toEqual([...APPROVAL_STATES]);
  expect(statesIn("frontdoor_publication_facts")).toEqual([...PUBLICATION_STATES]);
});

test("다시 연 장부: 적용한 순번과 승인·게시의 지금 상태가 남아, 재시작 뒤의 늦은 순번도 버린다", () => {
  const path = tempPath();
  const ledger = ready(open(path));
  const card = sentCard(ledger);
  must(ledger.applyFrontDoorApproval(approval(card, { seq: 4 })));
  ledger.close();
  const reopened = open(path);
  grant(reopened);
  const late = approval(card, { seq: 3, state: "invalidated" });
  must(reopened.applyFrontDoorApproval(late));
  expect(disposition(reopened, late.jobId)).toBe("stale");
  expect(read(reopened.frontDoorApproval({ sender: FRONT, cardJobId: card }))).toMatchObject({ fact: { seq: 4, state: "approved" }, valid: true });
});
