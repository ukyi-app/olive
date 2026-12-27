// 진단 메모 시험의 공용 도구: 관리자의 말, 세션, 진단의 부탁과 결과를 실제 장부와 실제 파일 보관소에 둔다.
import { join } from "node:path";
import { type Result, resultDigest } from "../../../src/contract/v1/index.ts";
import type { Ledger } from "../../../src/ledger/index.ts";
import { type ResultBackend, resultBody, storeBrief, storeResult } from "../../../src/supervisor/scheduler/result-store.ts";
import type { MemoFiles } from "../../../src/supervisor/memos/files.ts";
import { listMemos, readMemo } from "../../../src/supervisor/memos/memos.ts";
import { digest, from, id, must, NOW } from "../../ledger/helpers.ts";

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
export const QUESTION = "어제 밤부터 결제 화면이 자꾸 멈춘다고 고객이 화를 냈다. 원인을 찾아 줘";

export const result = (over: Partial<Result> = {}): Result => ({
  role: "diagnosis",
  outcome: "completed",
  summary: "web-0이 메모리 상한에 닿아 되풀이해 죽는다.",
  items: [
    { kind: "finding", text: "관찰: web-0의 마지막 종료 사유는 OOMKilled다." },
    { kind: "question", text: "추정: 메모리 상한이 낮다." },
    { kind: "next_step", text: "다음: 상한을 올린다." },
  ],
  refs: [],
  ...over,
});

const stored = (answer: { status: string; ref?: string }): string => {
  if (answer.status !== "stored" || answer.ref === undefined) throw new Error(answer.status);
  return answer.ref;
};

// 관리자의 말 하나. 받은 때는 at이다.
export function ask(ledger: Ledger, at = NOW, expiresAt = at + 168 * HOUR) {
  const owner = id();
  const sourceRef = `source-store/${id()}`;
  must(ledger.applyFrontDoorInput({ sender: "front-door", jobId: owner, requestDigest: digest(owner), stopGeneration: 0, source: "admin", sourceRef: { ref: sourceRef, digest: digest("source"), expiresAt }, now: at }));
  return { owner, sourceRef };
}

export const forget = (ledger: Ledger, sourceRef: string, now = NOW) => must(ledger.applyFrontDoorForget({ sender: "front-door", jobId: id(), requestDigest: digest(`forget ${sourceRef}`), sourceRef, now }));

// 그 말로 부탁한 진단. 종료까지 확인하고 결과는 아직 오지 않았다.
export function diagnosis(ledger: Ledger, backend: ResultBackend, { owner, sessionId, question = QUESTION, now = NOW }: { owner: string; sessionId: string; question?: string; now?: number }) {
  const retryKey = `start_worker:${id()}`;
  const body = new TextEncoder().encode(question);
  const brief = storeBrief(backend, { owner, retryKey, body, now, expiresAt: now + 100 * HOUR });
  if (brief.status !== "stored") throw new Error(brief.status);
  const { ref } = must(ledger.recordToolRequest({ ref: id(), owner, dedupeKey: retryKey, role: "diagnosis", purpose: "diagnose", sourceRef: brief.ref, inputDigest: brief.digest, sessionId, callId: id(), now })).request;
  const { run } = must(
    ledger.assignToolRequest({
      ref,
      runId: id(),
      snapshotDigest: digest("snapshot"),
      profileRevision: "profile-1",
      policyRevision: "policy-1",
      executorId: "executor/diagnosis/0/store-a",
      credential: { account: "acct-a", method: "subscription", revision: "cred-1", digest: digest("cred-1") },
      deadlineAt: now + 600_000,
      budgetLeft: 100,
      now,
    }),
  );
  const { runId } = run;
  const requestId = id();
  must(ledger.startRun({ runId, requestId, stopGeneration: 0, now }));
  must(ledger.applyReceipt({ action: "receipt_accepted", instruction: "task_start", receiptId: id(), runId, instructionRequestId: requestId, bodyDigest: digest("accepted"), now }, from(run)));
  must(ledger.applyReceipt({ action: "receipt_stopped", receiptId: id(), runId, exit: "completed", bodyDigest: digest("stopped"), now }, from(run)));
  // 결과를 보관하고 보고를 적는다. settle이 거짓이면 판정은 하지 않는다.
  const report = (value: Result = result(), at = now, settle = true) => {
    const storedRef = stored(storeResult(backend, { runId, owner, digest: resultDigest(value), body: resultBody(value), now: at }));
    const reportId = id();
    must(ledger.recordReport({ reportId, action: "report_result", runId, bodyDigest: digest("report"), storedRef, resultDigest: resultDigest(value), signal: null, now: at }, from(run)));
    if (settle) must(ledger.markResult({ runId, resultDigest: resultDigest(value), reportId, now: at }));
    return storedRef;
  };
  // 확정과 정리까지 마쳐 작업자 자리를 놓는다.
  const finish = (at = now) => {
    const finalize = id();
    must(ledger.recordFinalizeInstruction({ runId, requestId: finalize, stopGeneration: 0, now: at }));
    must(ledger.applyReceipt({ action: "receipt_cleaned", receiptId: id(), runId, instructionRequestId: finalize, bodyDigest: digest("cleaned"), now: at }, from(run)));
  };
  return { runId, owner, brief: brief.ref, report, finish };
}

// 지금 목록에 있는 메모 하나를 읽는다. 목록에 없으면 absent다.
export function readKept({ ledger, files }: { ledger: Ledger; files: MemoFiles }, { runId, now }: { runId: string; now: number }) {
  const listed = listMemos(ledger, now);
  if (listed.status !== "ok") return listed;
  const entry = listed.memos.find((each) => each.runId === runId);
  if (entry === undefined) return { status: "absent" as const };
  const { askedAt, keptAt, expiresAt } = entry;
  const read = readMemo(files, entry);
  return read.status === "ok" ? { ...read, runId, askedAt, keptAt, expiresAt } : read;
}

export const memoPath = (resultDir: string, runId: string) => join(resultDir, "memos", runId);
