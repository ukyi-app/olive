// 다시 내기 루프(output-retry.ts) 시험: retryStep 갈래마다 루프가 고르는 걸음(같은 job_id 묻기, 같은 본문 다시 내기, 처음 걸음, 기다림, 버림,
// 확정), 생산자의 halt·unknown, 쉼 포트의 그만두기, 정지 중 계속(접수 닫힘·세대 앎)에서 걸음 0, 게시 반영 거절 갈래의 기록. 걸음은 가짜이고
// job_id·digest는 이 시험이 지어낸 값이다.
import { expect, test } from "bun:test";
import type { JobStatus } from "../../../src/contract/v2/index.ts";
import { gateRetryNow, type RetryInput, type RetryNote, runOutputRetry } from "../../../src/supervisor/frontdoor/output-retry.ts";
import type { OutputAttempt, OutputOutcome, RetryNow } from "../../../src/supervisor/frontdoor/outputs.ts";

const attempt: OutputAttempt = {
  job: { job_id: "11111111-1111-4111-8111-111111111111", action: "reply_candidate", request_digest: "a".repeat(64) },
  body: {},
  stopGeneration: 0,
  executionGeneration: 1,
};
const OPEN: RetryNow = { intakeOpen: true, stopGeneration: 0, executionGeneration: 1 };
const CONFIRMED: JobStatus = { state: "confirmed", result: { outcome: "posted" } };
const answered = (status: JobStatus): OutputOutcome => ({ kind: "answered", attempt, via: "reply", status, publication: null });

// 걸음마다 무엇을 불렀는지 적는다. replies는 걸음이 차례로 낼 값, nows는 걸음 앞에서 읽을 지금 값(다 쓰면 마지막 값), pauses는 쉼의 답.
function harness(options: { replies?: RetryInput[]; nows?: RetryNow[]; pauses?: (boolean | "throw")[] } = {}) {
  const calls: string[] = [];
  const notes: RetryNote[] = [];
  const replies = [...(options.replies ?? [])];
  const nows = [...(options.nows ?? [OPEN])];
  const pauses = [...(options.pauses ?? [])];
  const next = (name: string, seen?: OutputAttempt) => {
    calls.push(seen === undefined ? name : `${name}:${seen === attempt ? "same" : "other"}`);
    const reply = replies.shift();
    if (reply === undefined) throw new Error(`걸음 ${name}에 줄 값이 없다`);
    return Promise.resolve(reply);
  };
  return {
    calls,
    notes,
    ports: {
      lookup: (a: OutputAttempt) => next("lookup", a),
      resend: (a: OutputAttempt) => next("resend", a),
      fresh: () => next("fresh"),
      now: () => (nows.length > 1 ? (nows.shift() as RetryNow) : (nows[0] as RetryNow)),
      pause: async (step: string, round: number) => {
        calls.push(`pause:${step}:${round}`);
        // 끝나지 않는 루프를 시험 실패로 바꾼다(쉼이 던지면 루프는 paused_out으로 끝난다).
        if (calls.length > 50) throw new Error("걸음이 끝나지 않는다");
        const answer = pauses.length === 0 ? true : pauses.shift();
        if (answer === "throw") throw new Error("쉼 실패");
        return answer as boolean;
      },
      observe: (note: RetryNote) => notes.push(note),
    },
  };
}

test("쉼 포트의 fresh: 등록하지 못한 결과 뒤에만 참이고, 접수가 닫혀 같은 wait로 쉬는 동안에도 등록한 글과 가른다", async () => {
  for (const now of [OPEN, { ...OPEN, intakeOpen: false }]) {
    for (const [first, expected] of [
      [{ kind: "unknown", stage: "store" }, true],
      [{ kind: "not_prepared", reason: "generation_unknown" }, true],
      [{ kind: "not_recorded", attempt, reason: "intake_closed" }, true],
      [{ kind: "not_sent", attempt, reason: "intake_closed" }, false],
      [{ kind: "unanswered", attempt, cause: "timeout" }, false],
      [answered({ state: "pending" }), false],
      [answered({ state: "unknown" }), false],
    ] as [RetryInput, boolean][]) {
      const seen: boolean[] = [];
      const pause = async (_step: string, _round: number, fresh: boolean) => (seen.push(fresh), false);
      await runOutputRetry(first, { ...harness({ nows: [now] }).ports, pause });
      expect([first.kind, seen]).toEqual([first.kind, [expected]]);
    }
  }
});

test("done: 확정 답이면 걸음도 쉼도 없이 끝낸다", async () => {
  const h = harness();
  expect(await runOutputRetry(answered(CONFIRMED), h.ports)).toEqual({ kind: "done", last: answered(CONFIRMED) });
  expect(h.calls).toEqual([]);
});

test("lookup: 답을 못 받았거나 pending이면 쉰 뒤 같은 attempt로 묻고, 다시 내지 않는다", async () => {
  const h = harness({ replies: [answered({ state: "pending" }), answered(CONFIRMED)] });
  const end = await runOutputRetry({ kind: "unanswered", attempt, cause: "timeout" }, h.ports);
  expect(end.kind).toBe("done");
  expect(h.calls).toEqual(["pause:lookup:1", "lookup:same", "pause:lookup:2", "lookup:same"]);
});

test("resend: 현관이 모르고 세대가 그대로면 같은 attempt(같은 job_id·본문)를 다시 낸다", async () => {
  const h = harness({ replies: [answered(CONFIRMED)] });
  expect((await runOutputRetry(answered({ state: "unknown" }), h.ports)).kind).toBe("done");
  expect(h.calls).toEqual(["pause:resend:1", "resend:same"]);
});

test("new_job: 장부가 적지 않았고 접수가 열렸으면 처음 걸음을 다시 한다", async () => {
  const h = harness({ replies: [answered(CONFIRMED)] });
  expect((await runOutputRetry({ kind: "not_recorded", attempt, reason: "intake_closed" }, h.ports)).kind).toBe("done");
  expect(h.calls).toEqual(["pause:new_job:1", "fresh"]);
});

test("wait: 접수가 닫혀 있으면 쉬고 같은 결과로 규칙을 다시 본다. 다시 열리면 그때 고른 걸음을 한다", async () => {
  const closed = { ...OPEN, intakeOpen: false };
  const h = harness({ replies: [answered(CONFIRMED)], nows: [closed, closed, OPEN] });
  expect((await runOutputRetry({ kind: "not_sent", attempt, reason: "intake_closed" }, h.ports)).kind).toBe("done");
  expect(h.calls).toEqual(["pause:wait:1", "pause:wait:2", "pause:resend:3", "resend:same"]);
});

test("discard: 세대가 바뀌었거나 같은 본문이 늘 같은 거절을 받으면 걸음 없이 버린다", async () => {
  for (const [first, now] of [
    [answered({ state: "unknown" }), { ...OPEN, stopGeneration: 1 }],
    [{ kind: "not_recorded", attempt, reason: "conflict" }, OPEN],
    [{ kind: "not_sent", attempt, reason: "seal_refused" }, OPEN],
  ] as [OutputOutcome, RetryNow][]) {
    const h = harness({ nows: [now] });
    expect(await runOutputRetry(first, h.ports)).toEqual({ kind: "discarded", last: first });
    expect(h.calls).toEqual([]);
  }
});

test("생산자의 halt는 규칙 없이 끝내고, unknown은 쉰 뒤 처음 걸음부터 다시 본다", async () => {
  const halted = harness();
  expect(await runOutputRetry({ kind: "halt", reason: "input_closed" }, halted.ports)).toEqual({ kind: "halted", reason: "input_closed" });
  expect(halted.calls).toEqual([]);
  const h = harness({ replies: [{ kind: "halt", reason: "generation_changed" }] });
  expect(await runOutputRetry({ kind: "unknown", stage: "ledger" }, h.ports)).toEqual({ kind: "halted", reason: "generation_changed" });
  expect(h.calls).toEqual(["pause:wait:1", "fresh"]);
});

test("쉼 포트가 false를 내거나 던지면 그 자리에서 끝내고 걸음을 하지 않는다", async () => {
  for (const pause of [false, "throw"] as const) {
    const h = harness({ pauses: [pause] });
    const first: OutputOutcome = { kind: "unanswered", attempt, cause: "no_link" };
    expect(await runOutputRetry(first, h.ports)).toEqual({ kind: "paused_out", last: first });
    expect(h.calls).toEqual(["pause:lookup:1"]);
  }
});

test("정지 중 계속(접수 닫힘·세대 앎, 박자는 계속 돎): 쉼만 되풀이하고 묻기·싣기 걸음은 0이다", async () => {
  const h = harness({ nows: [{ ...OPEN, intakeOpen: false }], pauses: [true, true, true, true, false] });
  const first: OutputOutcome = { kind: "not_sent", attempt, reason: "intake_closed" };
  expect((await runOutputRetry(first, h.ports)).kind).toBe("paused_out");
  expect(h.calls).toEqual(["pause:wait:1", "pause:wait:2", "pause:wait:3", "pause:wait:4", "pause:wait:5"]);
});

test("바로 답은 확정인데 게시 반영을 장부가 거절한 갈래를 따로 기록하고 끝낸다(번호가 안 적혔을 수 있다)", async () => {
  const h = harness();
  const first: OutputOutcome = { kind: "answered", attempt, via: "reply", status: CONFIRMED, publication: { kind: "refused", reason: "transition_denied" } };
  expect((await runOutputRetry(first, h.ports)).kind).toBe("done");
  expect(h.notes).toEqual([
    { kind: "publication_unsettled", reason: "transition_denied" },
    { kind: "step", step: "done", outcome: "answered", reason: "confirmed" },
  ]);
});

test("지금 값을 읽지 못하면 기다림이다(접수 문·장부가 던지면 모름)", async () => {
  const read = gateRetryNow({ intakeOpen: () => { throw new Error("문"); }, stopGeneration: () => 0 }, { runEpoch: () => ({ known: true, value: 1 }) });
  expect(read()).toEqual({ intakeOpen: false, stopGeneration: null, executionGeneration: null });
  const unknownEpoch = gateRetryNow({ intakeOpen: () => true, stopGeneration: () => 0 }, { runEpoch: () => ({ known: false, reason: "closed" }) });
  expect(unknownEpoch()).toEqual({ intakeOpen: true, stopGeneration: 0, executionGeneration: null });
  const h = harness({ replies: [answered(CONFIRMED)], pauses: [true, false] });
  h.ports.now = () => { throw new Error("읽기"); };
  expect((await runOutputRetry(answered({ state: "unknown" }), h.ports)).kind).toBe("paused_out");
  expect(h.calls).toEqual(["pause:wait:1", "pause:wait:2"]);
});
