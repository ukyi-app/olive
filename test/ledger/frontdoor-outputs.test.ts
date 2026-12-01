// 판 15의 낸 출력: 묶음 쓰기(recordFrontDoorOutput)가 게시 연결·내용 줄·낸 효과 줄을 한 트랜잭션에 적는지, 본문의 세대·시각을 장부 안에서
// 닫는지, 승인의 유효가 낸 카드의 정지 세대(D-219)·후보 digest와 대조되는지, 게시의 확정 답이 게시 연결과 PR 번호를 함께 적는지 본다.
// ID·digest·시각은 이 시험이 지어낸 값이다.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { type FrontDoorApprovalInput, type FrontDoorOutputInput, type Ledger, LedgerInputError, loadMigrations } from "../../src/ledger/index.ts";
import { digest, grant, id, must, NOW, open, ready, sendOutput, startedWorker, tempPath } from "./helpers.ts";

const FRONT = "front-door";
const OUTPUTS_VERSION = loadMigrations().findIndex((m) => m.name === "0015-frontdoor-outputs.sql") + 1;

const output = (action: string, overrides: Partial<FrontDoorOutputInput> = {}): FrontDoorOutputInput => {
  const jobId = id();
  return {
    recipient: FRONT,
    jobId,
    action,
    requestDigest: digest(`${action} ${jobId}`),
    candidateDigest: action === "progress_update" ? null : digest("candidate"),
    stopGeneration: 0,
    executionGeneration: 1,
    publication: action === "publication_candidate" ? { runId: null } : null,
    now: NOW,
    ...overrides,
  };
};
const approval = (cardJobId: string, overrides: Partial<FrontDoorApprovalInput> = {}): FrontDoorApprovalInput => {
  const jobId = id();
  return { sender: FRONT, jobId, requestDigest: digest(`approval ${jobId}`), stopGeneration: 0, cardJobId, candidateDigest: digest("candidate"), seq: 1, state: "approved", now: NOW, ...overrides };
};
const read = <T>(r: { known: true; value: T } | { known: false; reason: string }): T => {
  if (!r.known) throw new Error(`읽기 모름: ${r.reason}`);
  return r.value;
};
const link = (ledger: Ledger, jobId: string) => read(ledger.publications()).find((p) => p.frontJobId === jobId);
const sent = (ledger: Ledger, jobId: string) => read(ledger.frontDoorSentJob({ recipient: FRONT, jobId }));
const content = (ledger: Ledger, jobId: string) => read(ledger.frontDoorSentOutput({ recipient: FRONT, jobId }));
const approvalOf = (ledger: Ledger, cardJobId: string) => read(ledger.frontDoorApproval({ sender: FRONT, cardJobId }));
// 장부가 열려 있는 동안은 파일을 잠그므로 닫은 뒤에만 부른다.
const counts = (path: string) => {
  const db = new Database(path, { readonly: true });
  try {
    return ["publications", "frontdoor_sent_outputs", "frontdoor_sent_jobs", "frontdoor_publication_numbers"].map(
      (table) => (db.query(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n,
    );
  } finally {
    db.close();
  }
};

test("묶음 쓰기: 게시는 게시 연결·내용 줄·낸 효과 줄을 한 번에 적고(created), 같은 본문은 existing, 하나라도 다르면 conflict이고 아무것도 쓰지 않는다", () => {
  const path = tempPath();
  const ledger = ready(open(path));
  const p = output("publication_candidate");
  const created = must(ledger.recordFrontDoorOutput(p));
  expect(created).toEqual({
    ok: true,
    outcome: "created",
    job: { recipient: FRONT, jobId: p.jobId, action: "publication_candidate", requestDigest: p.requestDigest, recordedAt: NOW },
    output: { recipient: FRONT, jobId: p.jobId, action: "publication_candidate", candidateDigest: digest("candidate"), stopGeneration: 0, executionGeneration: 1, recordedAt: NOW, prNumber: null },
  });
  expect(link(ledger, p.jobId)).toEqual({ frontJobId: p.jobId, candidateDigest: digest("candidate"), runId: null, state: "pending", outcome: null });
  // 진행 표시는 후보가 없고, 카드·답은 후보가 있다.
  for (const action of ["progress_update", "approval_card_request", "reply_candidate"]) {
    const o = output(action);
    expect(must(ledger.recordFrontDoorOutput(o)).output).toMatchObject({ action, candidateDigest: o.candidateDigest });
    expect(link(ledger, o.jobId)).toBeUndefined();
  }
  expect(must(ledger.recordFrontDoorOutput({ ...p, now: NOW - 1 }))).toEqual({ ...created, outcome: "existing" });
  for (const changed of [
    { requestDigest: digest("other") },
    { candidateDigest: digest("other") },
    { stopGeneration: 1 },
    { executionGeneration: 2 },
    { publication: { runId: id() } },
    { action: "approval_card_request", publication: null },
  ]) {
    expect(must(ledger.recordFrontDoorOutput({ ...p, ...changed })), JSON.stringify(changed)).toEqual({ ...created, outcome: "conflict" });
  }
  expect(link(ledger, p.jobId)).toMatchObject({ runId: null, candidateDigest: digest("candidate") });
  ledger.close();
  expect(counts(path)).toEqual([1, 4, 4, 0]);
});

test("묶음 쓰기(한 트랜잭션): 커밋 전에 끊기면 게시 연결·내용 줄·낸 효과 줄이 모두 없고, 다시 연 장부에서 같은 쓰기가 처음처럼 된다", () => {
  const path = tempPath();
  let armed = false;
  const ledger = ready(open(path, { faults: { at: (point: string) => { if (armed && point === "frontdoor_output:before_commit") throw new Error("injected"); } } }));
  const p = output("publication_candidate");
  armed = true;
  expect(ledger.recordFrontDoorOutput(p)).toEqual({ ok: false, reason: "ledger_unwritable" });
  ledger.close();
  expect(counts(path)).toEqual([0, 0, 0, 0]);
  const reopened = ready(open(path));
  expect(must(reopened.recordFrontDoorOutput(p)).outcome).toBe("created");
  expect(link(reopened, p.jobId)).toMatchObject({ state: "pending", candidateDigest: digest("candidate") });
  expect(content(reopened, p.jobId)).toMatchObject({ stopGeneration: 0 });
  reopened.close();
  expect(counts(path)).toEqual([1, 1, 1, 0]);
});

test("묶음 쓰기(실행이 있는 게시): 시작된 작업자 실행의 게시를 내면 created이고, 낸 출력 줄과 게시 연결에 그 실행을 적는다", () => {
  const path = tempPath();
  const ledger = open(path);
  const { runId } = startedWorker(ledger);
  const p = output("publication_candidate", { publication: { runId } });
  expect(must(ledger.recordFrontDoorOutput(p)).outcome).toBe("created");
  ledger.close();
  // 낸 출력의 읽기(FrontDoorSentOutput)는 실행을 싣지 않아 원 SQL로 본다. 실행을 잘못 적으면 게시 연결과의 대조 트리거가 막는다.
  const db = new Database(path, { readonly: true });
  try {
    expect(db.query("SELECT run_id FROM frontdoor_sent_outputs WHERE recipient = ? AND job_id = ?").get(FRONT, p.jobId)).toEqual({ run_id: runId });
    expect(db.query("SELECT run_id FROM publications WHERE front_job_id = ?").get(p.jobId)).toEqual({ run_id: runId });
  } finally {
    db.close();
  }
});

test("묶음 쓰기(장부 안에서 닫기): 본문의 두 세대가 장부와 다르면 거절하고, 정지 중·접수 닫힘이면 start의 거절이며, 적은 시각은 장부 시계를 넘지 않는다", () => {
  const path = tempPath();
  const ledger = open(path);
  expect(ledger.recordFrontDoorOutput(output("approval_card_request"))).toEqual({ ok: false, reason: "stop_unknown" });
  must(ledger.applyStop({ generation: 0, stopped: false, now: NOW }));
  expect(ledger.recordFrontDoorOutput(output("approval_card_request"))).toEqual({ ok: false, reason: "intake_closed" });
  ready(ledger);
  expect(ledger.recordFrontDoorOutput(output("approval_card_request", { stopGeneration: 1 }))).toEqual({ ok: false, reason: "stop_generation_mismatch" });
  expect(ledger.recordFrontDoorOutput(output("publication_candidate", { executionGeneration: 2 }))).toEqual({ ok: false, reason: "run_generation_mismatch" });
  expect(read(ledger.publications())).toEqual([]);
  // 부르는 쪽의 시각이 장부 시계(NOW)보다 앞서도 장부 시계를 적는다. 뒤면 그 값이다.
  const ahead = must(ledger.recordFrontDoorOutput(output("publication_candidate", { now: NOW + 60_000 })));
  expect([ahead.job.recordedAt, ahead.output?.recordedAt]).toEqual([NOW, NOW]);
  expect(must(ledger.recordFrontDoorOutput(output("reply_candidate", { now: NOW - 5 }))).job.recordedAt).toBe(NOW - 5);
  must(ledger.applyStop({ generation: 1, stopped: true, now: NOW }));
  expect(ledger.recordFrontDoorOutput(output("approval_card_request", { stopGeneration: 1 }))).toEqual({ ok: false, reason: "stopped" });
  ledger.close();
  // 거절된 쓰기는 아무 줄도 남기지 않았다(적힌 것은 위의 둘뿐). 게시 연결의 시각도 장부 시계다.
  expect(counts(path)).toEqual([1, 2, 2, 0]);
  const db = new Database(path, { readonly: true });
  expect(db.query("SELECT updated_at FROM publications WHERE front_job_id = ?").get(ahead.job.jobId)).toEqual({ updated_at: NOW });
  db.close();
});

test("묶음 쓰기(게시 연결이 이미 있음): 같은 후보·실행이고 확정 전이면 그 줄을 쓰고, 다르면 publication_conflict, 확정이면 publication_confirmed이며 둘 다 아무것도 쓰지 않는다", () => {
  const path = tempPath();
  const ledger = ready(open(path));
  const same = output("publication_candidate");
  must(ledger.recordPublication({ frontJobId: same.jobId, candidateDigest: digest("candidate"), runId: null, now: NOW - 9 }));
  expect(must(ledger.recordFrontDoorOutput(same)).outcome).toBe("created");
  expect(link(ledger, same.jobId)).toMatchObject({ state: "pending", candidateDigest: digest("candidate") });
  const other = output("publication_candidate");
  must(ledger.recordPublication({ frontJobId: other.jobId, candidateDigest: digest("other"), runId: null, now: NOW }));
  const confirmed = output("publication_candidate");
  must(ledger.recordPublication({ frontJobId: confirmed.jobId, candidateDigest: digest("candidate"), runId: null, now: NOW }));
  must(ledger.settlePublication(confirmed.jobId, { kind: "confirmed", outcome: "not_posted" }, NOW));
  expect(ledger.recordFrontDoorOutput(other)).toEqual({ ok: false, reason: "publication_conflict" });
  expect(ledger.recordFrontDoorOutput(confirmed)).toEqual({ ok: false, reason: "publication_confirmed" });
  for (const refused of [other, confirmed]) {
    expect(sent(ledger, refused.jobId)).toBeNull();
    expect(content(ledger, refused.jobId)).toBeNull();
  }
  expect(link(ledger, other.jobId)).toMatchObject({ state: "pending", candidateDigest: digest("other") });
  ledger.close();
  expect(counts(path)).toEqual([3, 1, 1, 0]);
});

test("묶음 쓰기의 입력: 꼴이 틀리면 트랜잭션을 열기 전에 LedgerInputError이고, 판 15 전의 장부는 transition_denied, 읽기는 없음이다", () => {
  const ledger = ready(open(tempPath()));
  for (const bad of [
    output("progress_update", { candidateDigest: digest("c") }),
    output("approval_card_request", { candidateDigest: null }),
    output("reply_candidate", { candidateDigest: "글" }),
    output("reply_candidate", { executionGeneration: 0 }),
    output("reply_candidate", { stopGeneration: -1 }),
    output("reply_candidate", { publication: { runId: null } }),
    output("publication_candidate", { publication: null }),
    output("publication_candidate", { publication: { runId: "run" } }),
    output("stop_prepare"),
    { ...output("reply_candidate"), text: "글" },
  ]) {
    expect(() => ledger.recordFrontDoorOutput(bad as FrontDoorOutputInput), JSON.stringify(bad)).toThrow(LedgerInputError);
  }
  expect(() => ledger.frontDoorSentOutput({ recipient: FRONT, jobId: "job" })).toThrow(LedgerInputError);
  const old = ready(open(tempPath(), { migrations: loadMigrations().slice(0, OUTPUTS_VERSION - 1) }));
  const o = output("reply_candidate");
  expect(old.recordFrontDoorOutput(o)).toEqual({ ok: false, reason: "transition_denied" });
  expect(old.frontDoorSentOutput({ recipient: FRONT, jobId: o.jobId })).toEqual({ known: true, value: null });
});

test("승인의 유효(D-219): 정지 중에 받은 승인은 정지 전에 낸 카드면 풀린 뒤에도 무효이고, 풀린 뒤 새로 낸 카드의 같은 세대 승인은 유효다", () => {
  const ledger = ready(open(tempPath()));
  const before = sendOutput(ledger, "approval_card_request").job.jobId;
  // 정지 1이 확정되고, 정지 중에 현관이 정지 전 카드의 승인(본문 세대 1, 계약 current)을 보낸다.
  must(ledger.applyStop({ generation: 1, stopped: true, now: NOW }));
  const during = approval(before, { stopGeneration: 1 });
  must(ledger.applyFrontDoorApproval(during));
  expect(read(ledger.frontDoorFact({ sender: FRONT, jobId: during.jobId }))?.disposition).toBe("applied");
  expect(approvalOf(ledger, before)?.valid).toBe(false);
  must(ledger.releaseStop({ generation: 1, now: NOW }));
  expect(ledger.readStop()).toMatchObject({ known: true, value: { generation: 1, stopped: false } });
  expect(approvalOf(ledger, before)).toMatchObject({ fact: { jobId: during.jobId, stopGeneration: 1 }, valid: false, card: { stopGeneration: 0 } });
  // 풀린 뒤 새로 낸 카드(세대 1)의 승인(세대 1)은 유효다.
  expect(grant(ledger)).toBe(true);
  const after = sendOutput(ledger, "approval_card_request").job.jobId;
  must(ledger.applyFrontDoorApproval(approval(after, { stopGeneration: 1 })));
  expect(approvalOf(ledger, after)).toMatchObject({ valid: true, card: { stopGeneration: 1, candidateDigest: digest("candidate") } });
});

test("승인의 유효(D-219, 큰 세대): 카드를 낸 세대보다 큰 정지 세대의 승인은 장부가 그 세대에 닿아 풀려도 무효다", () => {
  const ledger = ready(open(tempPath()));
  const card = sendOutput(ledger, "approval_card_request").job.jobId;
  // 권위 값이 장부보다 앞서 계약을 지난 승인(본문 세대 5)이 적힌다.
  must(ledger.applyFrontDoorApproval(approval(card, { stopGeneration: 5 })));
  expect(approvalOf(ledger, card)?.valid).toBe(false);
  must(ledger.applyStop({ generation: 5, stopped: true, now: NOW }));
  must(ledger.releaseStop({ generation: 5, now: NOW }));
  expect(approvalOf(ledger, card)).toMatchObject({ fact: { stopGeneration: 5 }, valid: false, card: { stopGeneration: 0 } });
});

test("승인의 유효(D-219 한계, 지금 동작): 복원 1단계 mergeStop이 같은 세대의 권위 정지를 적고 그 세대로 풀리면, 정지 전·정지 중에 받은 승인이 풀린 뒤 유효로 남는다", () => {
  // 같은 세대 정지는 카드 세대와의 대조로 닫히지 않는다(ledger.md "승인의 유효"의 한계). 이 시험은 그 길의 지금 값을 고정한다:
  // 그 길의 동작을 바꾸면 이 기대도 함께 바뀌어야 한다.
  const ledger = ready(open(tempPath()));
  const early = sendOutput(ledger, "approval_card_request").job.jobId;
  const late = sendOutput(ledger, "approval_card_request").job.jobId;
  // 정지 전 승인(세대 0).
  must(ledger.applyFrontDoorApproval(approval(early)));
  expect(approvalOf(ledger, early)?.valid).toBe(true);
  // 권위가 (0, 정지)이고 장부가 (0, 풀림)이면 복원 1단계가 같은 세대로 정지를 적는다.
  expect(ledger.mergeStop({ generation: 0, stopped: true }, NOW)).toMatchObject({ ok: true, source: "authority", record: { generation: 0, stopped: true } });
  expect(approvalOf(ledger, early)?.valid).toBe(false);
  // 정지 중 승인(세대 0).
  const during = approval(late);
  must(ledger.applyFrontDoorApproval(during));
  expect(read(ledger.frontDoorFact({ sender: FRONT, jobId: during.jobId }))?.disposition).toBe("applied");
  expect(approvalOf(ledger, late)?.valid).toBe(false);
  must(ledger.releaseStop({ generation: 0, now: NOW }));
  expect(ledger.readStop()).toMatchObject({ known: true, value: { generation: 0, stopped: false } });
  expect(approvalOf(ledger, early)).toMatchObject({ valid: true, card: { stopGeneration: 0 } });
  expect(approvalOf(ledger, late)).toMatchObject({ fact: { jobId: during.jobId, stopGeneration: 0 }, valid: true, card: { stopGeneration: 0 } });
});

test("승인의 후보 대조: 낸 카드의 후보 digest와 다른 승인은 무효로 읽힌다(받을 때의 disposition은 판 13 그대로 순번만 본다). 같은 후보의 더 큰 순번은 유효다", () => {
  const ledger = ready(open(tempPath()));
  const card = sendOutput(ledger, "approval_card_request", { candidateDigest: digest("A") }).job.jobId;
  const other = approval(card, { seq: 1, candidateDigest: digest("B") });
  must(ledger.applyFrontDoorApproval(other));
  expect(read(ledger.frontDoorFact({ sender: FRONT, jobId: other.jobId }))?.disposition).toBe("applied");
  expect(approvalOf(ledger, card)).toMatchObject({ fact: { jobId: other.jobId }, valid: false, card: { candidateDigest: digest("A") } });
  const right = approval(card, { seq: 2, candidateDigest: digest("A") });
  must(ledger.applyFrontDoorApproval(right));
  expect(approvalOf(ledger, card)).toMatchObject({ fact: { jobId: right.jobId }, valid: true });
  must(ledger.applyFrontDoorApproval(approval(card, { seq: 3, candidateDigest: digest("B") })));
  expect(approvalOf(ledger, card)?.valid).toBe(false);
  // 카드가 아닌 낸 출력(같은 job_id의 답)은 승인의 대상이 아니다(판 13의 unknown_target).
  const reply = sendOutput(ledger, "reply_candidate").job.jobId;
  const crossed = approval(reply);
  must(ledger.applyFrontDoorApproval(crossed));
  expect(read(ledger.frontDoorFact({ sender: FRONT, jobId: crossed.jobId }))?.disposition).toBe("unknown_target");
  expect(approvalOf(ledger, reply)).toBeNull();
});

test("게시 확정 답: 게시 연결을 확정하고 posted면 PR 번호를 함께 적는다. 같은 답은 existing, 다른 번호는 publication_conflict, 다른 결과는 publication_confirmed이고 아무것도 바꾸지 않는다", () => {
  const path = tempPath();
  const ledger = ready(open(path));
  const p = sendOutput(ledger, "publication_candidate").job.jobId;
  const settle = (jobId: string, outcome: string, prNumber: number | null, now = NOW) => ledger.settleFrontDoorPublication({ recipient: FRONT, jobId, outcome, prNumber, now });
  expect(must(settle(p, "posted", 42, NOW + 60_000))).toEqual({
    ok: true,
    outcome: "settled",
    publication: { frontJobId: p, candidateDigest: digest("candidate"), runId: null, state: "confirmed", outcome: "posted" },
    prNumber: 42,
  });
  expect(content(ledger, p)?.prNumber).toBe(42);
  expect(must(settle(p, "posted", 42)).outcome).toBe("existing");
  expect(settle(p, "posted", 43)).toEqual({ ok: false, reason: "publication_conflict" });
  expect(settle(p, "not_posted", null)).toEqual({ ok: false, reason: "publication_confirmed" });
  expect(content(ledger, p)?.prNumber).toBe(42);
  // not_posted는 번호 없이 확정하고, 뒤의 posted는 publication_confirmed다.
  const q = sendOutput(ledger, "publication_candidate").job.jobId;
  expect(must(settle(q, "not_posted", null))).toMatchObject({ outcome: "settled", publication: { state: "confirmed", outcome: "not_posted" }, prNumber: null });
  expect(must(settle(q, "not_posted", null)).outcome).toBe("existing");
  expect(settle(q, "posted", 5)).toEqual({ ok: false, reason: "publication_confirmed" });
  expect(content(ledger, q)?.prNumber).toBeNull();
  ledger.close();
  // 번호의 시각도 장부 시계를 넘지 않는다(답의 now는 NOW + 60초였다).
  const db = new Database(path, { readonly: true });
  expect(db.query("SELECT job_id, recorded_at FROM frontdoor_publication_numbers").all()).toEqual([{ job_id: p, recorded_at: NOW }]);
  db.close();
});

test("게시 확정 답(사실이 먼저): 현관의 게시 변화가 이미 posted로 확정한 게시 연결에는 번호만 적고(오류가 아니다), not_posted로 확정한 연결의 posted 답은 publication_confirmed다", () => {
  const ledger = ready(open(tempPath()));
  const fact = (publicationJobId: string, state: string) => {
    const jobId = id();
    must(ledger.applyFrontDoorPublication({ sender: FRONT, jobId, requestDigest: digest(`fact ${jobId}`), publicationJobId, candidateDigest: digest("candidate"), seq: 1, state, now: NOW }));
  };
  const posted = sendOutput(ledger, "publication_candidate").job.jobId;
  fact(posted, "posted");
  expect(link(ledger, posted)).toMatchObject({ state: "confirmed", outcome: "posted" });
  expect(must(ledger.settleFrontDoorPublication({ recipient: FRONT, jobId: posted, outcome: "posted", prNumber: 7, now: NOW }))).toMatchObject({ outcome: "settled", prNumber: 7 });
  expect(content(ledger, posted)?.prNumber).toBe(7);
  const notPosted = sendOutput(ledger, "publication_candidate").job.jobId;
  fact(notPosted, "not_posted");
  expect(ledger.settleFrontDoorPublication({ recipient: FRONT, jobId: notPosted, outcome: "posted", prNumber: 9, now: NOW })).toEqual({ ok: false, reason: "publication_confirmed" });
  expect(content(ledger, notPosted)?.prNumber).toBeNull();
});

test("게시 확정 답: 낸 게시가 아니면 unknown_instruction이고, 정지 중에도 적으며(continue), 커밋 전에 끊기면 확정·번호가 함께 없다. 꼴이 틀리면 LedgerInputError다", () => {
  const path = tempPath();
  let armed = false;
  const ledger = ready(open(path, { faults: { at: (point: string) => { if (armed && point === "frontdoor_publication_settle:before_commit") throw new Error("injected"); } } }));
  const card = sendOutput(ledger, "approval_card_request").job.jobId;
  const p = sendOutput(ledger, "publication_candidate").job.jobId;
  const settle = (jobId: string, outcome: string, prNumber: number | null) => ledger.settleFrontDoorPublication({ recipient: FRONT, jobId, outcome, prNumber, now: NOW });
  expect(settle(card, "posted", 1)).toEqual({ ok: false, reason: "unknown_instruction" });
  expect(settle(id(), "posted", 1)).toEqual({ ok: false, reason: "unknown_instruction" });
  for (const [outcome, prNumber] of [
    ["posted", null],
    ["posted", 0],
    ["posted", 1.5],
    ["not_posted", 3],
    ["closed", null],
  ] as const) {
    expect(() => settle(p, outcome, prNumber), `${outcome} ${prNumber}`).toThrow(LedgerInputError);
  }
  must(ledger.applyStop({ generation: 1, stopped: true, now: NOW }));
  armed = true;
  expect(settle(p, "posted", 11)).toEqual({ ok: false, reason: "ledger_unwritable" });
  ledger.close();
  armed = false;
  const reopened = open(path);
  expect(link(reopened, p)).toMatchObject({ state: "pending", outcome: null });
  expect(content(reopened, p)?.prNumber).toBeNull();
  expect(must(reopened.settleFrontDoorPublication({ recipient: FRONT, jobId: p, outcome: "posted", prNumber: 11, now: NOW })).outcome).toBe("settled");
  expect(content(reopened, p)?.prNumber).toBe(11);
});
