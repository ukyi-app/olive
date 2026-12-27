// 턴의 끝 보고를 두는 메모리(turn-ends.ts)의 시험. 장부와 연결을 지나는 길은 tool-calls-loopback.test.ts와 test/e2e/session-roundtrip.test.ts가 본다.
import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { limits } from "../../../src/contract/v1/index.ts";
import { createTurnEnds, TURN_END_RUNS_MAX, TURN_ENDS_PER_RUN } from "../../../src/supervisor/dispatch/turn-ends.ts";
import { NOW, SESSION_EXECUTOR } from "../../ledger/helpers.ts";

const LATER = NOW + limits.CLOCK_SKEW_MS + 1;
type Report = Parameters<ReturnType<typeof createTurnEnds>["take"]>[0];

function report(runId: string, over: Partial<Report["body"]> = {}, issuedAt = LATER): Report {
  const body = { report_id: randomUUID(), run_id: runId, session_id: runId, prompt_id: randomUUID(), event: "StopFailure", error: "rate_limit", observed_at: NOW + 5, ...over };
  return { ok: true, action: "report_hook_event", header: { sender: SESSION_EXECUTOR, run_generation: 4, issued_at: issuedAt }, body } as unknown as Report;
}

test("보고의 정한 칸만 두고, 턴을 모르는 보고(prompt_id가 보고의 ID)는 턴이 null이다", () => {
  const book = createTurnEnds(NOW);
  const runId = randomUUID();
  const known = report(runId);
  const id = randomUUID();
  const blind = report(runId, { report_id: id, prompt_id: id, event: "Stop", error: null });
  expect([book.take(known, LATER + 1), book.take(blind, LATER + 2)]).toEqual(["kept", "kept"]);
  const common = { executorId: SESSION_EXECUTOR, runId, runGeneration: 4, observedAt: NOW + 5 };
  expect(book.recent(runId)).toEqual({
    ends: [
      { ...common, reportId: known.body.report_id, turnId: known.body.prompt_id, event: "StopFailure", error: "rate_limit", receivedAt: LATER + 1 },
      { ...common, reportId: id, turnId: null, event: "Stop", error: null, receivedAt: LATER + 2 },
    ],
    dropped: 0,
  });
  expect(book.recent(randomUUID())).toEqual({ ends: [], dropped: 0 });
});

test("같은 보고 ID는 한 번만 두고, 내준 목록을 고쳐도 둔 것은 그대로다", () => {
  const book = createTurnEnds(NOW);
  const runId = randomUUID();
  const one = report(runId);
  expect([book.take(one, LATER), book.take(one, LATER + 9)]).toEqual(["kept", "duplicate"]);
  (book.recent(runId).ends as unknown[]).length = 0;
  expect(book.recent(runId).ends.map((end) => [end.reportId, end.receivedAt])).toEqual([[one.body.report_id, LATER]]);
});

test("실행마다의 상한을 넘으면 오래된 것부터 버리고 수를 센다. 실행의 상한을 넘으면 가장 오래 소식이 없던 실행을 버린다", () => {
  const book = createTurnEnds(NOW);
  const busy = randomUUID();
  const reports = Array.from({ length: TURN_ENDS_PER_RUN + 3 }, () => report(busy));
  for (const one of reports) book.take(one, LATER);
  expect(book.recent(busy).ends.map((end) => end.reportId)).toEqual(reports.slice(3).map((one) => one.body.report_id));
  expect([book.recent(busy).dropped, book.dropped()]).toEqual([3, 3]);

  const quiet = randomUUID();
  book.take(report(quiet), LATER);
  book.take(report(busy), LATER);
  const others = Array.from({ length: TURN_END_RUNS_MAX - 1 }, () => randomUUID());
  for (const runId of others) book.take(report(runId), LATER);
  expect(book.recent(quiet)).toEqual({ ends: [], dropped: 0 });
  expect([busy, ...others].map((runId) => book.recent(runId).ends.length)).toEqual([TURN_ENDS_PER_RUN, ...others.map(() => 1)]);
  // busy가 넷째 보고를 버렸고 quiet의 보고 하나를 버렸다.
  expect(book.dropped()).toBe(5);
});

test("앞 감독이 받았을 수 있는 때(뜬 때 + 시계 차이까지)에 발행된 봉투는 두지 않는다", () => {
  const book = createTurnEnds(NOW);
  const runId = randomUUID();
  const edge = NOW + limits.CLOCK_SKEW_MS;
  expect([NOW - 1, edge, edge + 1].map((at) => book.take(report(runId, {}, at), LATER))).toEqual(["early", "early", "kept"]);
  expect(book.recent(runId).ends).toHaveLength(1);
});
