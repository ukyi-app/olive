// 작업 부탁에서 이은 실행의 결과로 가는 읽기(toolRequestResult). 소유자가 다르면 없는 부탁과 같고, 확정한 결과 보고가 있을 때만 저장 자리를 낸다.
// 실제 장부 파일로 본다.
import { expect, test } from "bun:test";
import { type Ledger, LedgerInputError } from "../../src/ledger/index.ts";
import { digest, id, must, NOW, open, ready, tempPath, worker } from "./helpers.ts";

const RESULT = digest("result body");

function asked(ledger: Ledger): { owner: string; ref: string } {
  const owner = id();
  must(ledger.enqueueInput({ requestId: owner, source: "admin-dm", sourceRef: { ref: `inbox/${owner}`, expiresAt: NOW + 3_600_000 }, receivedAt: NOW }));
  const request = { ref: id(), owner, dedupeKey: `key:${owner}`, role: "diagnosis", purpose: "diagnose", sourceRef: `results/${id()}`, inputDigest: digest("q"), sessionId: "s-1", callId: id(), now: NOW };
  return { owner, ref: must(ledger.recordToolRequest(request)).request.ref };
}
function checking(ledger: Ledger, ref: string) {
  const { snapshotDigest, profileRevision, policyRevision, executorId, credential, deadlineAt, budgetLeft } = worker();
  const { run } = must(ledger.assignToolRequest({ ref, runId: id(), snapshotDigest: snapshotDigest as string, profileRevision, policyRevision, executorId, credential, deadlineAt, budgetLeft, now: NOW }));
  const { runId } = run;
  const requestId = id();
  const from = { sender: executorId, runGeneration: run.runGeneration };
  must(ledger.startRun({ runId, requestId, stopGeneration: 0, now: NOW }));
  must(ledger.applyReceipt({ action: "receipt_accepted", receiptId: id(), runId, instructionRequestId: requestId, instruction: "task_start", bodyDigest: digest("a"), now: NOW }, from));
  must(ledger.applyReceipt({ action: "receipt_stopped", receiptId: id(), runId, exit: "completed", bodyDigest: digest("b"), now: NOW + 1 }, from));
  return { runId, from };
}
const read = (ledger: Ledger, q: { owner: string; ref: string }) => ledger.toolRequestResult({ owner: q.owner, ref: q.ref });

test("판정 전에는 단계만, 판정 뒤에는 그 실행의 저장 자리와 digest를 낸다. 정리 대기로 옮겨도 같은 자리다", () => {
  const ledger = ready(open(tempPath()));
  const q = asked(ledger);
  expect(read(ledger, q)).toEqual({ known: true, value: { ...q, phase: "waiting_assignment", result: null } });
  const { runId, from } = checking(ledger, q.ref);
  const reportId = id();
  const storedRef = `results/${id()}`;
  must(ledger.recordReport({ reportId, action: "report_result", runId, bodyDigest: digest("r"), storedRef, resultDigest: RESULT, signal: null, now: NOW + 2 }, from));
  // 받아 두기만 한 보고는 확정한 결과가 아니다.
  expect(read(ledger, q)).toEqual({ known: true, value: { ...q, phase: "checking", result: null } });
  must(ledger.markResult({ runId, resultDigest: RESULT, reportId, now: NOW + 3 }));
  const result = { runId, resultDigest: RESULT, storedRef, storedAt: NOW + 2 };
  expect(read(ledger, q)).toEqual({ known: true, value: { ...q, phase: "ready_result", result } });
  must(ledger.markCleanupPending({ runId, now: NOW + 4 }));
  expect(read(ledger, q)).toEqual({ known: true, value: { ...q, phase: "cleanup_pending", result } });
});

test("결과 없이 끝난 실행은 단계가 그것을 말하고 저장 자리는 없다", () => {
  const ledger = ready(open(tempPath()));
  const q = asked(ledger);
  const { runId } = checking(ledger, q.ref);
  must(ledger.markResult({ runId, resultDigest: null, now: NOW + 3 }));
  expect(read(ledger, q)).toEqual({ known: true, value: { ...q, phase: "failed_stopped", result: null } });
});

test("남의 부탁과 없는 부탁은 같은 null이고, 읽지 못하면 known: false, 꼴이 틀린 물음은 던진다", () => {
  let fail = false;
  const faults = {
    at(point: string) {
      if (fail && point === "read") throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" });
    },
  };
  const ledger = ready(open(tempPath(), { faults }));
  const mine = asked(ledger);
  const others = asked(ledger);
  expect(read(ledger, { owner: mine.owner, ref: others.ref })).toEqual({ known: true, value: null });
  expect(read(ledger, { owner: mine.owner, ref: id() })).toEqual({ known: true, value: null });
  expect(() => read(ledger, { owner: "x", ref: mine.ref })).toThrow(LedgerInputError);
  fail = true;
  expect(read(ledger, mine)).toMatchObject({ known: false });
});
