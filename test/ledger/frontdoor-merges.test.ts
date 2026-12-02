// 현관 사실 둘의 적용: 병합 관측(merge_observed, 판 12의 병합 사실 표)과 원문 잊기(source_forgotten, 판 없이 입력의 원문 만료를 당김).
// 기록·적용·확정이 한 트랜잭션인지, 감독이 모르는 대상의 사실(D-214), 받은 사실만 적는 병합(D-215), 시작 전에만 막는 잊기(D-216)를 본다.
// ID·digest·커밋·시각은 이 시험이 지어낸 값이다.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type { JobStatus } from "../../src/contract/v2/index.ts";
import { type Faults, type FrontDoorForgetInput, type FrontDoorMergeInput, type FrontDoorSentAction, type Ledger, LedgerInputError, loadMigrations } from "../../src/ledger/index.ts";
import { ledgerAnswers } from "../../src/supervisor/frontdoor/answers.ts";
import { digest, id, must, NOW, open, ready, sendOutput, startedWorker, tempPath, worker } from "./helpers.ts";

const COMMIT = "a".repeat(40);
const OTHER_COMMIT = "b".repeat(40);
const MERGED_AT = NOW - 60_000;
const RECORDED: JobStatus = { state: "confirmed", result: { outcome: "recorded" } };
// 판 12(병합 사실 표)를 모르는 판 목록. 판 번호는 이 이름 하나에서 나온다(뒤에 판이 더해져도 고치지 않는다).
const MERGE_FILE = "0012-frontdoor-merges.sql";
const MERGE_VERSION = loadMigrations().findIndex((m) => m.name === MERGE_FILE) + 1;
const BEFORE_MERGES = () => loadMigrations().slice(0, MERGE_VERSION - 1);

const merge = (publicationJobId: string, overrides: Partial<FrontDoorMergeInput> = {}): FrontDoorMergeInput => {
  const jobId = overrides.jobId ?? id();
  return { sender: "front-door", jobId, requestDigest: digest(`merge ${jobId}`), publicationJobId, mergeCommit: COMMIT, mergedAt: MERGED_AT, now: NOW, ...overrides };
};
const forget = (sourceRef: string, overrides: Partial<FrontDoorForgetInput> = {}): FrontDoorForgetInput => {
  const jobId = overrides.jobId ?? id();
  return { sender: "front-door", jobId, requestDigest: digest(`forget ${jobId}`), sourceRef, now: NOW, ...overrides };
};
const asJob = (input: { jobId: string; requestDigest: string }, action: string) => ({ job_id: input.jobId, action, request_digest: input.requestDigest });

// 감독이 낸 게시 요청(보낸 효과 줄). 병합 관측이 가리킬 수 있는 대상은 이것뿐이다(D-83).
function published(ledger: Ledger, action: FrontDoorSentAction = "publication_candidate"): string {
  return sendOutput(ledger, action).job.jobId;
}

function merges(ledger: Ledger) {
  const read = ledger.frontDoorMerges();
  if (!read.known) throw new Error("frontDoorMerges 모름");
  return read.value;
}

function expiries(ledger: Ledger): Record<string, number> {
  const read = ledger.listInputs();
  if (!read.known) throw new Error("listInputs 모름");
  return Object.fromEntries(read.value.map((row) => [row.requestId, row.expiresAt]));
}

function submit(ledger: Ledger, ref: string, expiresAt = NOW + 3_600_000): string {
  const jobId = id();
  const applied = must(ledger.applyFrontDoorInput({ sender: "front-door", jobId, requestDigest: digest(`input ${jobId}`), stopGeneration: 0, source: "admin", sourceRef: { ref, digest: digest(`source ${jobId}`), expiresAt }, now: NOW - 1_000 }));
  expect(applied.job.outcome).toBe("queued");
  return jobId;
}

function rows(path: string, sql: string): unknown[] {
  const db = new Database(path, { readonly: true });
  try {
    return db.query(sql).all();
  } finally {
    db.close();
  }
}

function failAt(point: string): Faults {
  return {
    at(reached) {
      if (reached === point) throw new Error(`주입한 실패: ${point}`);
    },
  };
}

// ---- 병합 관측 ----

test("병합: 감독이 낸 게시 요청을 가리키면 그 게시의 병합으로 적고(applied) recorded로 확정한다. 같은 본문의 재전달은 existing이고 줄은 하나다", () => {
  const ledger = ready(open(tempPath()));
  const publication = published(ledger);
  const fact = merge(publication);
  const first = must(ledger.applyFrontDoorMerge(fact));
  expect(first.outcome).toBe("applied");
  expect(first.job).toMatchObject({ action: "merge_observed", state: "confirmed", outcome: "recorded", executionGeneration: null });
  expect(merges(ledger)).toEqual([
    { sender: "front-door", jobId: fact.jobId, publicationJobId: publication, mergeCommit: COMMIT, mergedAt: MERGED_AT, disposition: "applied", recordedAt: NOW },
  ]);
  expect(must(ledger.applyFrontDoorMerge({ ...fact, now: NOW + 5 })).outcome).toBe("existing");
  expect(merges(ledger).length).toBe(1);
  expect(ledgerAnswers(ledger).jobStatus(asJob(fact, "merge_observed"))).toEqual(RECORDED);
  // 같은 job_id에 다른 본문: 아무것도 적지 않는다(처리기는 unknown으로 답한다).
  const crossed = must(ledger.applyFrontDoorMerge({ ...fact, requestDigest: digest("다른 본문"), mergeCommit: OTHER_COMMIT }));
  expect(crossed.outcome).toBe("conflict");
  expect(merges(ledger).length).toBe(1);
});

test("병합(D-214): 감독이 낸 적 없는 게시 작업 번호(보낸 줄 없음, 게시가 아닌 보낸 줄)는 recorded로 확정하고 대상 모름으로 적으며 적용하지 않는다", () => {
  const ledger = ready(open(tempPath()));
  const card = published(ledger, "approval_card_request");
  const stranger = id();
  for (const target of [stranger, card]) {
    const fact = merge(target);
    expect(must(ledger.applyFrontDoorMerge(fact)).job).toMatchObject({ state: "confirmed", outcome: "recorded" });
    expect(ledgerAnswers(ledger).jobStatus(asJob(fact, "merge_observed"))).toEqual(RECORDED);
  }
  const byTarget = Object.fromEntries(merges(ledger).map((m) => [m.publicationJobId, [m.disposition, m.mergeCommit, m.mergedAt]]));
  expect(byTarget).toEqual({ [stranger]: ["unknown_target", COMMIT, MERGED_AT], [card]: ["unknown_target", COMMIT, MERGED_AT] });
  expect(merges(ledger).filter((m) => m.disposition === "applied")).toEqual([]);
  // 같은 작업 번호의 게시 요청을 뒤에 내도 앞의 대상 모름 줄은 그대로다(고치지 않는다). 그 뒤의 새 사실만 적용된다.
  sendOutput(ledger, "publication_candidate", { jobId: stranger });
  const late = merge(stranger);
  must(ledger.applyFrontDoorMerge(late));
  expect(merges(ledger).filter((m) => m.publicationJobId === stranger).map((m) => m.disposition).sort()).toEqual(["applied", "unknown_target"]);
});

test("병합: 같은 게시에 다른 job_id로 온 둘째 사실은 recorded이고, 커밋·시각이 같으면 duplicate, 다르면 conflict로 적으며 적용된 첫 병합은 그대로다", () => {
  const ledger = ready(open(tempPath()));
  const publication = published(ledger);
  const first = merge(publication);
  must(ledger.applyFrontDoorMerge(first));
  const same = merge(publication);
  const otherCommit = merge(publication, { mergeCommit: OTHER_COMMIT });
  const otherTime = merge(publication, { mergedAt: MERGED_AT + 1 });
  for (const fact of [same, otherCommit, otherTime]) expect(must(ledger.applyFrontDoorMerge(fact)).job.outcome).toBe("recorded");
  const byJob = Object.fromEntries(merges(ledger).map((m) => [m.jobId, m]));
  expect(byJob[first.jobId]).toMatchObject({ disposition: "applied", mergeCommit: COMMIT, mergedAt: MERGED_AT });
  expect(byJob[same.jobId]?.disposition).toBe("duplicate");
  expect(byJob[otherCommit.jobId]).toMatchObject({ disposition: "conflict", mergeCommit: OTHER_COMMIT });
  expect(byJob[otherTime.jobId]).toMatchObject({ disposition: "conflict", mergedAt: MERGED_AT + 1 });
  expect(merges(ledger).filter((m) => m.disposition === "applied").map((m) => m.jobId)).toEqual([first.jobId]);
});

test("병합: 사실이라 정지 중·접수 닫힘·장부 실패 뒤에도 적는다(쓰기 모드 continue). 꼴이 틀리면 트랜잭션 전에 LedgerInputError다", () => {
  const ledger = ready(open(tempPath()));
  const publication = published(ledger);
  must(ledger.applyStop({ generation: 1, stopped: true, now: NOW }));
  expect(ledger.intakeOpen()).toBe(false);
  expect(must(ledger.applyFrontDoorMerge(merge(publication))).outcome).toBe("applied");
  expect(merges(ledger).map((m) => m.disposition)).toEqual(["applied"]);
  for (const bad of [{ mergeCommit: "A".repeat(40) }, { mergeCommit: "a".repeat(39) }, { mergedAt: 0 }, { publicationJobId: "not-a-uuid" }, { sender: "supervisor" }]) {
    expect(() => ledger.applyFrontDoorMerge(merge(publication, bad as Partial<FrontDoorMergeInput>))).toThrow(LedgerInputError);
  }
  expect(() => ledger.applyFrontDoorMerge({ ...merge(publication), extra: 1 } as FrontDoorMergeInput)).toThrow(LedgerInputError);
});

test("병합(I1): 커밋 전에 끊기면 받은 효과 줄도 병합 줄도 없고 job_lookup은 unknown이다. 다시 연 장부에서 같은 재전달이 처음처럼 적용된다", () => {
  const path = tempPath();
  const broken = ready(open(path, { faults: failAt("frontdoor_merge:before_commit") }));
  const publication = published(broken);
  const fact = merge(publication);
  expect(broken.applyFrontDoorMerge(fact)).toEqual({ ok: false, reason: "ledger_unwritable" });
  expect(broken.frontDoorJob({ sender: "front-door", jobId: fact.jobId })).toEqual({ known: true, value: null });
  expect(merges(broken)).toEqual([]);
  expect(ledgerAnswers(broken).jobStatus(asJob(fact, "merge_observed"))).toEqual({ state: "unknown" });
  broken.close();
  const reopened = open(path);
  expect(must(reopened.applyFrontDoorMerge(fact)).outcome).toBe("applied");
  expect(merges(reopened).map((m) => [m.jobId, m.disposition])).toEqual([[fact.jobId, "applied"]]);
});

test("병합: 판 12 전의 판 목록으로 연 장부는 transition_denied이고 아무 줄도 남기지 않으며 읽기는 빈 목록이다", () => {
  expect(MERGE_VERSION).toBe(Number.parseInt(MERGE_FILE, 10));
  expect(BEFORE_MERGES().length).toBe(MERGE_VERSION - 1);
  expect(BEFORE_MERGES().some((m) => m.name === MERGE_FILE)).toBe(false);
  const ledger = ready(open(tempPath(), { migrations: BEFORE_MERGES() }));
  // 판 15 전의 장부라 낸 효과는 판 11의 쓰기로 적는다.
  const target = id();
  must(ledger.recordFrontDoorSentJob({ recipient: "front-door", jobId: target, action: "publication_candidate", requestDigest: digest("sent"), now: NOW }));
  const fact = merge(target);
  expect(ledger.applyFrontDoorMerge(fact)).toEqual({ ok: false, reason: "transition_denied" });
  expect(ledger.frontDoorJob({ sender: "front-door", jobId: fact.jobId })).toEqual({ known: true, value: null });
  expect(merges(ledger)).toEqual([]);
});

test("병합 사실 표의 트리거: 받은 효과 줄 없이·확정된 줄에·다른 동작의 줄에·처리 결과를 바꿔 넣지 못하고, 고치거나 지우지 못한다", () => {
  const path = tempPath();
  const ledger = ready(open(path));
  const publication = published(ledger);
  const fact = merge(publication);
  must(ledger.applyFrontDoorMerge(fact));
  const input = submit(ledger, `source-store/${id()}`);
  // 처리기를 거치지 않고 따로 기록·확정한 병합 관측 줄(병합 줄 없음): 확정된 뒤에는 병합 줄을 붙이지 못한다.
  const settledOnly = { sender: "front-door", jobId: id(), action: "merge_observed", requestDigest: digest("settled"), now: NOW };
  must(ledger.recordFrontDoorJob(settledOnly));
  must(ledger.settleFrontDoorJob({ ...settledOnly, outcome: "recorded", executionGeneration: null }));
  ledger.close();
  const db = new Database(path);
  try {
    const insert = (jobId: string, disposition: string, target = publication) =>
      db
        .query("INSERT INTO frontdoor_merge_facts (sender, job_id, publication_job_id, merge_commit, merged_at, disposition, recorded_at) VALUES ('front-door', ?, ?, ?, ?, ?, ?)")
        .run(jobId, target, COMMIT, MERGED_AT, disposition, NOW);
    const pending = (jobId: string, action = "merge_observed") =>
      db
        .query("INSERT INTO frontdoor_received_jobs (sender, job_id, action, request_digest, state, received_at, updated_at) VALUES ('front-door', ?, ?, ?, 'pending', ?, ?)")
        .run(jobId, action, digest(jobId), NOW, NOW);
    db.run("PRAGMA foreign_keys = ON");
    // 받은 효과 줄이 없다 / 확정된 줄이다 / 입력의 줄이다.
    expect(() => insert(id(), "duplicate")).toThrow();
    expect(() => insert(fact.jobId, "duplicate")).toThrow();
    expect(() => insert(input, "duplicate")).toThrow();
    expect(() => insert(settledOnly.jobId, "duplicate")).toThrow("frontdoor_merge_unproven");
    // pending 줄이 있어도 처리 결과가 장부의 사실과 다르면 막는다.
    const next = id();
    pending(next);
    for (const wrong of ["applied", "unknown_target", "conflict"]) expect(() => insert(next, wrong), wrong).toThrow("frontdoor_merge_unproven");
    const stranger = id();
    pending(stranger);
    expect(() => insert(stranger, "applied", id())).toThrow("frontdoor_merge_unproven");
    insert(next, "duplicate");
    expect(() => db.run("UPDATE frontdoor_merge_facts SET disposition = 'conflict' WHERE job_id = ?", [next])).toThrow("frontdoor_merge_fixed");
    expect(() => db.run("UPDATE frontdoor_merge_facts SET merged_at = merged_at + 1")).toThrow("frontdoor_merge_fixed");
    expect(() => db.run("DELETE FROM frontdoor_merge_facts")).toThrow("frontdoor_merge_fixed");
    expect(() => db.run("INSERT OR REPLACE INTO frontdoor_merge_facts SELECT * FROM frontdoor_merge_facts WHERE job_id = ?", [next])).toThrow("frontdoor_merge_fixed");
  } finally {
    db.close();
  }
  expect(rows(path, "SELECT disposition FROM frontdoor_merge_facts ORDER BY disposition")).toEqual([{ disposition: "applied" }, { disposition: "duplicate" }]);
});

test("병합 사실 표의 트리거: pending인 다른 동작(input_submit)의 받은 효과 줄에는 처리 결과가 맞아도 넣지 못한다", () => {
  const path = tempPath();
  ready(open(path)).close();
  const db = new Database(path);
  try {
    db.run("PRAGMA foreign_keys = ON");
    const pending = (jobId: string, action: string) =>
      db
        .query("INSERT INTO frontdoor_received_jobs (sender, job_id, action, request_digest, state, received_at, updated_at) VALUES ('front-door', ?, ?, ?, 'pending', ?, ?)")
        .run(jobId, action, digest(jobId), NOW, NOW);
    // 보낸 줄이 없는 대상이라 다시 계산한 처리 결과는 unknown_target이다. 두 줄의 차이는 받은 효과 줄의 동작뿐이다.
    const insert = (jobId: string) =>
      db
        .query("INSERT INTO frontdoor_merge_facts (sender, job_id, publication_job_id, merge_commit, merged_at, disposition, recorded_at) VALUES ('front-door', ?, ?, ?, ?, 'unknown_target', ?)")
        .run(jobId, id(), COMMIT, MERGED_AT, NOW);
    const input = id();
    pending(input, "input_submit");
    expect(() => insert(input)).toThrow("frontdoor_merge_unproven");
    const observed = id();
    pending(observed, "merge_observed");
    insert(observed);
  } finally {
    db.close();
  }
  expect(rows(path, "SELECT disposition FROM frontdoor_merge_facts")).toEqual([{ disposition: "unknown_target" }]);
});

test("고장 난 장부(다시 열기 전): 병합 관측과 원문 잊기는 그대로 적용한다(쓰기 모드 continue)", () => {
  let armed = false;
  const ledger = ready(
    open(tempPath(), {
      faults: {
        at: (point: string) => {
          if (armed && point === "pause:before_commit") throw new Error("injected");
        },
      },
    }),
  );
  const publication = published(ledger);
  const ref = `source-store/${id()}`;
  const input = submit(ledger, ref);
  armed = true;
  expect(ledger.setPause(NOW + 1)).toEqual({ ok: false, reason: "ledger_unwritable" });
  expect(ledger.health().writable).toBe(false);
  expect(must(ledger.applyFrontDoorMerge(merge(publication))).outcome).toBe("applied");
  expect(merges(ledger).map((m) => m.disposition)).toEqual(["applied"]);
  expect(must(ledger.applyFrontDoorForget(forget(ref))).job.outcome).toBe("recorded");
  expect(expiries(ledger)[input]).toBe(NOW);
});

// ---- 원문 잊기 ----

test("잊기(D-216): 그 원문 참조를 쓰는 입력의 원문 만료를 받은 시각으로 당겨 recorded로 확정한다. 다른 참조와 이미 더 이른 만료는 그대로다", () => {
  const ledger = ready(open(tempPath()));
  const ref = `source-store/${id()}`;
  const other = `source-store/${id()}`;
  const a = submit(ledger, ref);
  const b = submit(ledger, ref, NOW + 7_200_000);
  const c = submit(ledger, other);
  // 이미 받은 시각보다 이른 만료(다른 길로 들어온 입력)는 늦추지 않는다.
  const early = id();
  must(ledger.enqueueInput({ requestId: early, source: "alert", sourceRef: { ref, expiresAt: NOW - 500 }, receivedAt: NOW - 1_000 }));
  const before = expiries(ledger);
  const fact = forget(ref);
  const applied = must(ledger.applyFrontDoorForget(fact));
  expect(applied.outcome).toBe("applied");
  expect(applied.job).toMatchObject({ action: "source_forgotten", state: "confirmed", outcome: "recorded" });
  expect(expiries(ledger)).toEqual({ ...before, [a]: NOW, [b]: NOW, [c]: before[c] as number, [early]: NOW - 500 });
  expect(ledgerAnswers(ledger).jobStatus(asJob(fact, "source_forgotten"))).toEqual(RECORDED);
  // 재전달은 기록된 결과다. 쓰는 입력이 없는 참조도 recorded다(적용할 것이 없을 뿐이다).
  expect(must(ledger.applyFrontDoorForget({ ...fact, now: NOW + 9 })).outcome).toBe("existing");
  expect(must(ledger.applyFrontDoorForget(forget(`source-store/${id()}`))).job.outcome).toBe("recorded");
  expect(expiries(ledger)).toEqual({ ...before, [a]: NOW, [b]: NOW, [c]: before[c] as number, [early]: NOW - 500 });
});

test("잊기(D-216): 잊은 참조의 대기 실행은 시작 전 검사가 input_expired로 막고, 이미 시작한 실행은 건드리지 않는다", () => {
  const ledger = ready(open(tempPath()));
  const ref = `source-store/${id()}`;
  const waiting = submit(ledger, ref);
  const running = submit(ledger, ref);
  const started = startedWorker(ledger, { inputRequestId: running, executorId: "executor/diagnosis/1/store-b" });
  const queued = must(ledger.admitRun(worker({ inputRequestId: waiting }))).run.runId;
  const state = (runId: string) => {
    const read = ledger.listRuns();
    if (!read.known) throw new Error("listRuns 모름");
    return read.value.find((run) => run.runId === runId)?.state;
  };
  const startedBefore = state(started.runId);
  must(ledger.applyFrontDoorForget(forget(ref)));
  expect(ledger.startRun({ runId: queued, requestId: id(), stopGeneration: 0, now: NOW })).toEqual({ ok: false, reason: "input_expired" });
  expect(state(queued)).toBe("queued");
  expect(state(started.runId)).toBe(startedBefore);
});

test("잊기: 정지 중·접수 닫힘에도 적용한다. 커밋 전에 끊기면 만료도 받은 효과 줄도 그대로다(job_lookup은 unknown)", () => {
  const path = tempPath();
  const ledger = ready(open(path, { faults: failAt("frontdoor_forget:before_commit") }));
  const ref = `source-store/${id()}`;
  const input = submit(ledger, ref);
  const before = expiries(ledger);
  const fact = forget(ref);
  expect(ledger.applyFrontDoorForget(fact)).toEqual({ ok: false, reason: "ledger_unwritable" });
  expect(expiries(ledger)).toEqual(before);
  expect(ledger.frontDoorJob({ sender: "front-door", jobId: fact.jobId })).toEqual({ known: true, value: null });
  expect(ledgerAnswers(ledger).jobStatus(asJob(fact, "source_forgotten"))).toEqual({ state: "unknown" });
  ledger.close();
  const reopened = open(path);
  must(reopened.applyStop({ generation: 1, stopped: true, now: NOW }));
  expect(reopened.intakeOpen()).toBe(false);
  expect(must(reopened.applyFrontDoorForget(fact)).outcome).toBe("applied");
  expect(expiries(reopened)[input]).toBe(NOW);
  expect(() => reopened.applyFrontDoorForget({ ...forget(ref), sourceRef: "not a ref" })).toThrow(LedgerInputError);
});

test("잊기: 잊기가 그 참조의 입력보다 먼저 오면 뒤에 온 입력은 queued다(판 없이 잊은 참조를 기억하지 않는다. 순서는 현관이 지킨다)", () => {
  const ledger = ready(open(tempPath()));
  const ref = `source-store/${id()}`;
  must(ledger.applyFrontDoorForget(forget(ref)));
  const input = submit(ledger, ref);
  expect(expiries(ledger)[input]).toBe(NOW + 3_600_000);
});

test("잊기: 부르는 쪽이 장부 시계보다 늦은 now를 넘겨도 원문 만료는 장부 시계로 당겨져 잊은 참조의 대기 실행이 시작되지 않는다", () => {
  const ledger = ready(open(tempPath()));
  const ref = `source-store/${id()}`;
  const waiting = submit(ledger, ref);
  const queued = must(ledger.admitRun(worker({ inputRequestId: waiting }))).run.runId;
  must(ledger.applyFrontDoorForget(forget(ref, { now: NOW + 60_000 })));
  expect(expiries(ledger)[waiting]).toBe(NOW);
  expect(ledger.startRun({ runId: queued, requestId: id(), stopGeneration: 0, now: NOW })).toEqual({ ok: false, reason: "input_expired" });
});

test("잊기(D-218): 이미 처리 중인 요청이 새 작업자를 더 띄우는 배정(assignToolRequest)은 input_expired로 거절되고 실행 줄을 만들지 않는다. 돌고 있는 실행 줄은 그대로다", () => {
  const ledger = ready(open(tempPath()));
  const ref = `source-store/${id()}`;
  const owner = submit(ledger, ref);
  const running = startedWorker(ledger, { inputRequestId: owner, executorId: "executor/diagnosis/1/store-b" });
  const ask = (dedupeKey: string) =>
    must(
      ledger.recordToolRequest({ ref: id(), owner, dedupeKey, role: "diagnosis", purpose: "diagnose", sourceRef: ref, inputDigest: digest("input"), sessionId: "session-1", callId: id(), now: NOW }),
    ).request;
  const w = worker();
  const assignment = (toolRef: string, runId = id()) => ({
    ref: toolRef,
    runId,
    snapshotDigest: w.snapshotDigest as string,
    profileRevision: w.profileRevision,
    policyRevision: w.policyRevision,
    executorId: w.executorId,
    credential: w.credential,
    deadlineAt: w.deadlineAt,
    budgetLeft: w.budgetLeft,
    now: NOW,
  });
  // 잊기 전에는 같은 요청의 부탁이 배정된다.
  expect(must(ledger.assignToolRequest(assignment(ask(`start_worker:${owner}:diagnose`).ref))).outcome).toBe("assigned");
  const later = ask(`start_worker:${owner}:inspect`);
  const state = (runId: string) => {
    const read = ledger.getRun(runId);
    if (!read.known || read.value === null) throw new Error("getRun 모름");
    return read.value.state;
  };
  const runningBefore = state(running.runId);
  must(ledger.applyFrontDoorForget(forget(ref)));
  const refused = assignment(later.ref);
  expect(ledger.assignToolRequest(refused)).toEqual({ ok: false, reason: "input_expired" });
  expect(ledger.getRun(refused.runId)).toEqual({ known: true, value: null });
  expect(ledger.readToolRequest({ owner, ref: later.ref })).toMatchObject({ known: true, value: { phase: "waiting_assignment" } });
  expect(state(running.runId)).toBe(runningBefore);
});

test("잊기(D-218): 새 세션의 이어받기(queueView의 입력)는 잊은 참조의 입력을 만료로 내고 넘기지 않는다", () => {
  const ledger = ready(open(tempPath()));
  const ref = `source-store/${id()}`;
  const forgotten = submit(ledger, ref);
  const kept = submit(ledger, `source-store/${id()}`);
  const view = () => {
    const read = ledger.queueView();
    if (!read.known) throw new Error("queueView 모름");
    return read.value.inputs;
  };
  expect(view()).toMatchObject({ pending: [{ requestId: forgotten }, { requestId: kept }], cancelled: [], expired: [] });
  must(ledger.applyFrontDoorForget(forget(ref)));
  expect(view()).toMatchObject({ pending: [{ requestId: kept }], cancelled: [], expired: [forgotten] });
});
