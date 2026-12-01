// 관리 통로 status의 현관 이상 신호(unknown_target·conflict·candidate_mismatch 건수) 시험: 장부의 고장 표시 없는 읽기(peekStatus)가 세고,
// 상태 읽기·명령·말이 그 수를 옮기며, CLI가 칸을 정확히 대조하는 상태 한 줄(v1)은 그대로다. 경보 판정은 하지 않는다(O16).
import { expect, test } from "bun:test";
import { createAdminHandlers } from "../../../src/supervisor/admin/commands.ts";
import { encodeReply, parseReply, STATUS_MAX_COUNT, statusLine } from "../../../src/supervisor/admin/protocol.ts";
import { readStatus } from "../../../src/supervisor/admin/status.ts";
import { digest, id, must, NOW, open, ready, sendOutput, tempPath } from "../../ledger/helpers.ts";

function withSignals() {
  const ledger = ready(open(tempPath()));
  const issued = sendOutput(ledger, "publication_candidate").job.jobId;
  const fact = { sender: "front-door", requestDigest: digest("fact"), now: NOW };
  // 모르는 대상 셋: 낸 적 없는 카드의 승인, 낸 적 없는 게시의 게시 변화와 병합.
  must(ledger.applyFrontDoorApproval({ ...fact, jobId: id(), stopGeneration: 0, cardJobId: id(), candidateDigest: digest("candidate"), seq: 1, state: "approved" }));
  must(ledger.applyFrontDoorPublication({ ...fact, jobId: id(), publicationJobId: id(), candidateDigest: digest("candidate"), seq: 1, state: "posted" }));
  must(ledger.applyFrontDoorMerge({ ...fact, jobId: id(), publicationJobId: id(), mergeCommit: "a".repeat(40), mergedAt: NOW - 1, now: NOW }));
  // 낸 게시와 후보가 다른 게시 변화 하나, 적용된 병합과 다른 병합 하나.
  must(ledger.applyFrontDoorPublication({ ...fact, jobId: id(), publicationJobId: issued, candidateDigest: digest("다른 후보"), seq: 1, state: "posted" }));
  must(ledger.applyFrontDoorMerge({ ...fact, jobId: id(), publicationJobId: issued, mergeCommit: "b".repeat(40), mergedAt: NOW - 1, now: NOW }));
  must(ledger.applyFrontDoorMerge({ ...fact, jobId: id(), publicationJobId: issued, mergeCommit: "c".repeat(40), mergedAt: NOW - 1, now: NOW }));
  return ledger;
}

test("장부: peekStatus가 적용하지 않은 현관 사실을 갈래마다 세고 cap에서 멈춘다. 사실이 없으면 0이다", () => {
  expect(ready(open(tempPath())).peekStatus(STATUS_MAX_COUNT, null)).toMatchObject({ known: true, value: { frontDoorSignals: { unknownTarget: 0, conflict: 0, candidateMismatch: 0 } } });
  const ledger = withSignals();
  expect(ledger.peekStatus(STATUS_MAX_COUNT, null)).toMatchObject({ known: true, value: { frontDoorSignals: { unknownTarget: 3, conflict: 1, candidateMismatch: 1 } } });
  expect(ledger.peekStatus(2, null)).toMatchObject({ known: true, value: { frontDoorSignals: { unknownTarget: 2, conflict: 1, candidateMismatch: 1 } } });
  // 읽기가 장부를 바꾸지 않는다: 고장 표시 없음, 쓰기 가능 그대로.
  expect(ledger.health().writable).toBe(true);
});

test("관리 통로: status 답이 이상 신호를 싣고, 말을 오가도 같으며, CLI가 읽는 상태 한 줄(v1)에는 칸이 늘지 않는다", () => {
  const ledger = withSignals();
  const sources = { progress: () => ({ restored: true, alive: true, granted: false }), view: (cap: number) => ledger.peekStatus(cap, null), now: () => ({ state: "ok" as const, at: NOW }) };
  const answer = readStatus(sources);
  expect(answer).toMatchObject({ known: true, signals: { unknownTarget: 3, conflict: 1, candidateMismatch: 1 } });
  const reply = createAdminHandlers(sources).status({}, Number.POSITIVE_INFINITY);
  expect(reply).toMatchObject({ kind: "status", signals: { unknownTarget: 3, conflict: 1, candidateMismatch: 1 } });
  const line = encodeReply(reply);
  expect(parseReply(line.trimEnd())).toEqual(reply);
  if (reply.kind !== "status") throw new Error("status");
  expect(Object.keys(JSON.parse(statusLine(reply.status)))).toEqual(["schema", "alive", "queued", "running", "diagnosis", "stop", "stopGeneration", "intakeOpen"]);
  // 신호 칸이 없는 답(앞 판의 감독)도 읽고, 꼴이 틀린 신호는 답 전체를 버린다.
  expect(parseReply(JSON.stringify({ reply: "status", status: JSON.parse(statusLine(reply.status)) }))).toEqual({ kind: "status", status: reply.status });
  expect(parseReply(JSON.stringify({ reply: "status", status: JSON.parse(statusLine(reply.status)), signals: { unknownTarget: -1, conflict: 0, candidateMismatch: 0 } }))).toBeNull();
  expect(parseReply(JSON.stringify({ reply: "status", status: JSON.parse(statusLine(reply.status)), signals: { unknownTarget: 0, conflict: 0 } }))).toBeNull();
});

test("상태 읽기: 이상 신호가 상한에 닿으면 STATUS_MAX_COUNT − 1에서 포화하고 상태는 알려진 값이다. 꼴이 틀린 수만 모름(out_of_range)이다", () => {
  const ledger = ready(open(tempPath()));
  const peek = ledger.peekStatus(STATUS_MAX_COUNT, null);
  if (!peek.known) throw new Error("peek");
  const sourcesWith = (frontDoorSignals: { unknownTarget: number; conflict: number; candidateMismatch: number }) => ({
    progress: () => ({ restored: true, alive: true, granted: false }),
    view: () => ({ known: true as const, value: { ...peek.value, frontDoorSignals } }),
    now: () => ({ state: "ok" as const, at: NOW }),
  });
  const full = sourcesWith({ unknownTarget: STATUS_MAX_COUNT, conflict: STATUS_MAX_COUNT + 5, candidateMismatch: 2 });
  const known = readStatus(full);
  expect(known).toMatchObject({ known: true, status: { alive: true }, signals: { unknownTarget: STATUS_MAX_COUNT - 1, conflict: STATUS_MAX_COUNT - 1, candidateMismatch: 2 } });
  // 포화한 값은 말의 꼴을 지나 오간다.
  const reply = createAdminHandlers(full).status({}, Number.POSITIVE_INFINITY);
  expect(reply).toMatchObject({ kind: "status", signals: { unknownTarget: STATUS_MAX_COUNT - 1 } });
  expect(parseReply(encodeReply(reply).trimEnd())).toEqual(reply);
  expect(readStatus(sourcesWith({ unknownTarget: -1, conflict: 0, candidateMismatch: 0 }))).toEqual({ known: false, reason: "out_of_range" });
  expect(readStatus(sourcesWith({ unknownTarget: 0, conflict: 0.5, candidateMismatch: 0 }))).toEqual({ known: false, reason: "out_of_range" });
});
