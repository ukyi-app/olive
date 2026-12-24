// 부탁의 원본 참조 가운데 아직 읽어야 하는 것(toolRequestSourcesInUse). 저장한 질문의 정리가 이 목록에 없는 것만 지우므로, 시작할 수
// 있거나 도는 부탁이 빠지면 질문을 잃고, 끝난 부탁이 남으면 기한이 지난 질문이 지워지지 않는다. 실제 장부 파일로 본다.
import { expect, test } from "bun:test";
import { type AssignToolRequestInput, type Ledger, LedgerInputError } from "../../src/ledger/index.ts";
import { digest, from, id, must, NOW, open, ready, tempPath, worker } from "./helpers.ts";

const EXPIRES = NOW + 3_600_000;
const DEADLINE = NOW + 600_000;

function asked(ledger: Ledger, expiresAt = EXPIRES): { owner: string; ref: string; source: string } {
  const owner = id();
  const source = `results/${id()}`;
  must(ledger.enqueueInput({ requestId: owner, source: "admin-dm", sourceRef: { ref: `inbox/${owner}`, expiresAt }, receivedAt: NOW }));
  const { request } = must(
    ledger.recordToolRequest({
      ref: id(),
      owner,
      dedupeKey: `start_worker:${owner}:diagnose`,
      role: "diagnosis",
      purpose: "diagnose",
      sourceRef: source,
      inputDigest: digest("question"),
      sessionId: "session-1",
      callId: id(),
      now: NOW,
    }),
  );
  return { owner, ref: request.ref, source };
}

function assigned(ledger: Ledger, ref: string) {
  const w = worker();
  const input: AssignToolRequestInput = {
    ref,
    runId: id(),
    snapshotDigest: w.snapshotDigest as string,
    profileRevision: w.profileRevision,
    policyRevision: w.policyRevision,
    executorId: w.executorId,
    credential: w.credential,
    deadlineAt: DEADLINE,
    budgetLeft: w.budgetLeft,
    now: NOW,
  };
  return must(ledger.assignToolRequest(input)).run;
}

const inUse = (ledger: Ledger, now = NOW) => ledger.toolRequestSourcesInUse({ now });

test("대기 부탁의 참조는 소유자 입력이 살아 있는 동안만 쓰는 중이다: 만료 정각, 입력 취소, 부탁 취소에서 빠진다", () => {
  const ledger = ready(open(tempPath()));
  expect(inUse(ledger)).toEqual({ known: true, value: [] });
  const waiting = asked(ledger);
  const cancelledInput = asked(ledger);
  const cancelledRequest = asked(ledger);
  must(ledger.cancelInput(cancelledInput.owner, NOW));
  must(ledger.cancelToolRequest({ owner: cancelledRequest.owner, ref: cancelledRequest.ref, sessionId: "session-1", callId: id(), now: NOW }));
  expect(inUse(ledger)).toEqual({ known: true, value: [waiting.source] });
  expect(inUse(ledger, EXPIRES - 1)).toEqual({ known: true, value: [waiting.source] });
  expect(inUse(ledger, EXPIRES)).toEqual({ known: true, value: [] });
});

test("이은 실행의 참조는 시작 전부터 도는 동안 쓰는 중이고, 실행 기한 정각이나 종료 확인 뒤에는 아니다", () => {
  const ledger = ready(open(tempPath()));
  const a = asked(ledger);
  const run = assigned(ledger, a.ref);
  const using = { known: true, value: [a.source] };
  expect(inUse(ledger)).toEqual(using as never);
  const requestId = id();
  must(ledger.startRun({ runId: run.runId, requestId, stopGeneration: 0, now: NOW }));
  expect(inUse(ledger)).toEqual(using as never);
  must(ledger.applyReceipt({ action: "receipt_started", receiptId: id(), runId: run.runId, instructionRequestId: requestId, bodyDigest: digest("started"), now: NOW }, from(run)));
  expect(ledger.getRun(run.runId)).toMatchObject({ value: { state: "running" } });
  expect(inUse(ledger, DEADLINE - 1)).toEqual(using as never);
  expect(inUse(ledger, DEADLINE)).toEqual({ known: true, value: [] });
  // 끊겨 모르는 실행도 돌고 있을 수 있어 기한까지는 쓰는 중이다.
  must(ledger.markLost(NOW));
  expect(ledger.getRun(run.runId)).toMatchObject({ value: { state: "unknown_running" } });
  expect(inUse(ledger)).toEqual(using as never);
  must(ledger.applyReceipt({ action: "receipt_stopped", receiptId: id(), runId: run.runId, exit: "failed", bodyDigest: digest("stopped"), now: NOW }, from(run)));
  expect(inUse(ledger)).toEqual({ known: true, value: [] });
});

test("시작 전에 취소된 실행의 참조는 쓰는 중이 아니다", () => {
  const ledger = ready(open(tempPath()));
  const a = asked(ledger);
  assigned(ledger, a.ref);
  must(ledger.cancelToolRequest({ owner: a.owner, ref: a.ref, sessionId: "session-1", callId: id(), now: NOW }));
  expect(ledger.readToolRequest({ owner: a.owner, ref: a.ref })).toMatchObject({ value: { phase: "not_started" } });
  expect(inUse(ledger)).toEqual({ known: true, value: [] });
});

test("읽지 못하면 빈 목록이 아니라 known: false이고, 시각의 꼴이 틀리면 던진다", () => {
  let fail = false;
  const ledger = ready(
    open(tempPath(), {
      faults: {
        at(point) {
          if (fail && point === "read") throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" });
        },
      },
    }),
  );
  asked(ledger);
  expect(() => ledger.toolRequestSourcesInUse({ now: 0 })).toThrow(LedgerInputError);
  fail = true;
  expect(inUse(ledger)).toMatchObject({ known: false });
});
