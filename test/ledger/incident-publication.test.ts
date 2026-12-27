// 장애 색인(판 19)의 PR 번호와 결과: 게시의 확정과 병합의 관측이 어느 진단의 줄을 채우고 언제 비워 두는지. 실행, 게시, 병합은 실제 임시 장부의
// 쓰기로 옮긴다. ID, 번호, 시각은 이 시험이 지어낸 값이다.
import { expect, test } from "bun:test";
import { type AdmitRunInput, type Ledger, loadMigrations, type OpenOptions } from "../../src/ledger/index.ts";
import { digest, id, must, NOW, open, ready, sendOutput, startedWorker, tempPath } from "./helpers.ts";

const PR = 17;
const FRONT = "front-door";
const SOURCE = `inbox/${id()}`;
const BEFORE_INDEX = () => loadMigrations().slice(0, loadMigrations().findIndex((m) => m.name === "0019-incident-diagnoses.sql"));

const input = (ledger: Ledger, ref = `inbox/${id()}`): string => {
  const jobId = id();
  must(ledger.applyFrontDoorInput({ sender: FRONT, jobId, requestDigest: digest(jobId), stopGeneration: 0, source: "admin", sourceRef: { ref, digest: digest(ref), expiresAt: NOW + 3_600_000 }, now: NOW }));
  return jobId;
};

// 끝까지 돌고 자리를 놓은 작업자 실행. failed면 결과 없이 실패로 끝난다.
function finished(ledger: Ledger, role: NonNullable<AdmitRunInput["role"]>, inputRequestId: string | null, { failed = false } = {}): string {
  const s = startedWorker(ledger, { role, inputRequestId, executorId: `executor/${role}/0/store-a` });
  must(ledger.applyReceipt({ action: "receipt_accepted", receiptId: id(), runId: s.runId, instructionRequestId: s.requestId, instruction: "task_start", bodyDigest: digest("accepted"), now: NOW }, s.from));
  must(ledger.applyReceipt({ action: "receipt_started", receiptId: id(), runId: s.runId, instructionRequestId: s.requestId, bodyDigest: digest("started"), now: NOW }, s.from));
  must(ledger.applyReceipt({ action: "receipt_stopped", receiptId: id(), runId: s.runId, exit: failed ? "failed" : "completed", bodyDigest: digest("stopped"), now: NOW }, s.from));
  if (!failed) {
    const reportId = id();
    must(ledger.recordReport({ reportId, action: "report_result", runId: s.runId, bodyDigest: digest("report"), storedRef: `results/${s.runId}`, resultDigest: digest("result"), signal: null, now: NOW }, s.from));
    must(ledger.markResult({ runId: s.runId, resultDigest: digest("result"), reportId, now: NOW }));
  }
  const requestId = id();
  must(ledger.recordFinalizeInstruction({ runId: s.runId, requestId, stopGeneration: 0, now: NOW }));
  must(ledger.applyReceipt({ action: "receipt_cleaned", receiptId: id(), runId: s.runId, instructionRequestId: requestId, bodyDigest: digest("cleaned"), now: NOW }, s.from));
  return s.runId;
}

const publish = (ledger: Ledger, runId: string | null): string => sendOutput(ledger, "publication_candidate", { runId }).job.jobId;
const posted = (ledger: Ledger, jobId: string, prNumber = PR) => must(ledger.settleFrontDoorPublication({ recipient: FRONT, jobId, outcome: "posted", prNumber, now: NOW }));
const notPosted = (ledger: Ledger, jobId: string) => must(ledger.settleFrontDoorPublication({ recipient: FRONT, jobId, outcome: "not_posted", prNumber: null, now: NOW }));
// 현관의 게시 알림. PR 번호가 없다.
let seq = 0;
const notice = (ledger: Ledger, publicationJobId: string) =>
  must(ledger.applyFrontDoorPublication({ sender: FRONT, jobId: id(), requestDigest: digest(id()), publicationJobId, candidateDigest: digest("candidate"), seq: ++seq, state: "posted", now: NOW }));
const merged = (ledger: Ledger, publicationJobId: string, commit = "a") =>
  must(ledger.applyFrontDoorMerge({ sender: FRONT, jobId: id(), requestDigest: digest(id()), publicationJobId, mergeCommit: commit.repeat(40), mergedAt: NOW, now: NOW }));
const forget = (ledger: Ledger, sourceRef: string) => must(ledger.applyFrontDoorForget({ sender: FRONT, jobId: id(), requestDigest: digest(id()), sourceRef, now: NOW }));

function filled(ledger: Ledger, runId: string) {
  const read = ledger.diagnosisIncident({ runId });
  if (!read.known) throw new Error(read.reason);
  return read.value === null ? null : [read.value.prNumber, read.value.outcome];
}

// 진단 하나와 그 뒤의 작성 하나를 한 입력이 맡겼고, 작성의 변경을 게시 후보로 낸 장부.
function world(options: Partial<OpenOptions> = {}) {
  const path = tempPath();
  const ledger = ready(open(path, options));
  const owner = input(ledger, SOURCE);
  const diagnosis = finished(ledger, "diagnosis", owner);
  const author = finished(ledger, "code_author", owner);
  return { path, ledger, owner, diagnosis, author, job: publish(ledger, author) };
}

test("게시가 확정되면 PR 번호만, 병합이 관측되면 결과까지 채워진다. 병합 전의 결과는 빈칸이다", () => {
  const { ledger, diagnosis, job } = world();
  expect(filled(ledger, diagnosis)).toEqual([null, null]);
  posted(ledger, job);
  expect(filled(ledger, diagnosis)).toEqual([PR, null]);
  merged(ledger, job);
  expect(filled(ledger, diagnosis)).toEqual([PR, "pr_merged"]);
});

const STEPS = { 확정: posted, 알림: notice, 병합: merged } as const;
type Step = keyof typeof STEPS;
const ORDERS: Step[][] = [
  ["확정", "알림", "병합"],
  ["확정", "병합", "알림"],
  ["알림", "확정", "병합"],
  ["알림", "병합", "확정"],
  ["병합", "확정", "알림"],
  ["병합", "알림", "확정"],
];
for (const order of ORDERS) {
  test(`순서: ${order.join(" → ")}. 저마다 두 번 와도 끝 값이 같고, 번호를 알기 전에는 두 칸이 모두 빈칸이다`, () => {
    const { ledger, diagnosis, job } = world();
    const seen = new Set<Step>();
    for (const step of order) {
      seen.add(step);
      for (let i = 0; i < 2; i += 1) {
        STEPS[step](ledger, job);
        expect(filled(ledger, diagnosis)).toEqual(seen.has("확정") ? [PR, seen.has("병합") ? "pr_merged" : null] : [null, null]);
      }
    }
    // 다른 커밋의 병합(conflict)도 적힌 값을 바꾸지 않는다.
    merged(ledger, job, "b");
    expect(filled(ledger, diagnosis)).toEqual([PR, "pr_merged"]);
  });
}

test("거절된 게시와 모르는 게시는 빈칸이다. 어긋난 병합이 뒤에 와도 결과를 적지 않는다", () => {
  const refused = world();
  notPosted(refused.ledger, refused.job);
  merged(refused.ledger, refused.job);
  expect(filled(refused.ledger, refused.diagnosis)).toEqual([null, null]);
  const unknown = world();
  must(unknown.ledger.settlePublication(unknown.job, { kind: "unknown" }, NOW));
  expect(filled(unknown.ledger, unknown.diagnosis)).toEqual([null, null]);
});

test("잊은 입력의 줄에는 적지 않는다. 잊기 전에 적은 번호는 남고, 게시와 병합의 기록은 그대로 된다", () => {
  const before = world();
  forget(before.ledger, SOURCE);
  posted(before.ledger, before.job);
  merged(before.ledger, before.job);
  expect(filled(before.ledger, before.diagnosis)).toEqual([null, null]);
  expect(before.ledger.frontDoorSentOutput({ recipient: FRONT, jobId: before.job })).toMatchObject({ known: true, value: { prNumber: PR } });
  const between = world();
  posted(between.ledger, between.job);
  forget(between.ledger, SOURCE);
  merged(between.ledger, between.job);
  expect(filled(between.ledger, between.diagnosis)).toEqual([PR, null]);
});

test("바탕이 된 진단만 채운다: 다른 입력의 진단, 작성보다 뒤의 진단, 결과 없이 끝난 진단의 줄은 빈칸이다", () => {
  const ledger = ready(open(tempPath()));
  const owner = input(ledger);
  const other = finished(ledger, "diagnosis", input(ledger));
  const failed = finished(ledger, "diagnosis", owner, { failed: true });
  const basis = finished(ledger, "diagnosis", owner);
  const author = finished(ledger, "code_author", owner);
  const later = finished(ledger, "diagnosis", owner);
  const job = publish(ledger, author);
  posted(ledger, job);
  merged(ledger, job);
  expect([other, failed, basis, later].map((runId) => filled(ledger, runId))).toEqual([[null, null], [null, null], [PR, "pr_merged"], [null, null]]);
});

test("어느 진단인지 정할 수 없으면 적지 않는다: 앞선 진단이 둘, 작성이 아닌 실행의 게시, 실행 없는 게시", () => {
  const two = ready(open(tempPath()));
  const owner = input(two);
  const pair = [finished(two, "diagnosis", owner), finished(two, "diagnosis", owner)];
  const job = publish(two, finished(two, "code_author", owner));
  posted(two, job);
  merged(two, job);
  expect(pair.map((runId) => filled(two, runId))).toEqual([[null, null], [null, null]]);

  const one = ready(open(tempPath()));
  const asked = input(one);
  const diagnosis = finished(one, "diagnosis", asked);
  for (const runId of [finished(one, "pr_review", asked), null]) {
    const review = publish(one, runId);
    posted(one, review);
    merged(one, review);
  }
  expect(filled(one, diagnosis)).toEqual([null, null]);
});

test("다른 PR이 이미 적힌 줄은 바꾸지 않고, 그 게시와 병합의 기록은 그대로 된다", () => {
  const { ledger, owner, diagnosis, job } = world();
  posted(ledger, job);
  const second = publish(ledger, finished(ledger, "code_author", owner));
  expect(posted(ledger, second, PR + 1)).toMatchObject({ outcome: "settled", prNumber: PR + 1 });
  expect(merged(ledger, second).job.outcome).toBe("recorded");
  expect(filled(ledger, diagnosis)).toEqual([PR, null]);
  expect(ledger.health()).toEqual({ writable: true });
});

test("색인에 줄이 없는 지난 진단: 줄을 새로 만들지 않고 게시와 병합의 기록은 그대로 된다. 색인 전의 판으로 연 장부도 같다", () => {
  const { path, ledger, diagnosis, job } = world({ migrations: BEFORE_INDEX() });
  posted(ledger, job);
  expect(filled(ledger, diagnosis)).toBeNull();
  ledger.close();
  const upgraded = ready(open(path));
  expect(merged(upgraded, job).job.outcome).toBe("recorded");
  expect(filled(upgraded, diagnosis)).toBeNull();
  expect(upgraded.health()).toEqual({ writable: true });
});

test("한 트랜잭션: 게시나 병합의 기록이 커밋 전에 끊기면 색인도 그 앞 그대로이고, 다시 적으면 채워진다", () => {
  let armed = "";
  const { ledger, diagnosis, job } = world({ faults: { at: (point) => { if (point === armed) throw new Error(`주입한 실패: ${point}`); } } });
  armed = "frontdoor_publication_settle:before_commit";
  expect(ledger.settleFrontDoorPublication({ recipient: FRONT, jobId: job, outcome: "posted", prNumber: PR, now: NOW }).ok).toBe(false);
  expect(filled(ledger, diagnosis)).toEqual([null, null]);
  armed = "frontdoor_merge:before_commit";
  posted(ledger, job);
  expect(() => merged(ledger, job)).toThrow("ledger_unwritable");
  expect(filled(ledger, diagnosis)).toEqual([PR, null]);
  armed = "";
  merged(ledger, job);
  expect(filled(ledger, diagnosis)).toEqual([PR, "pr_merged"]);
});
