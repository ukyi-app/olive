// 2단계 전 인사 모으기(early-hellos.ts, D-178)의 순수 시험. 장부·서버 없이 점유 답을 넣고 꺼낸다.
import { expect, test } from "bun:test";
import type { RunStatus } from "../../../src/contract/v1/index.ts";
import type { OccupancyAnswer } from "../../../src/ledger/index.ts";
import { createEarlyHellos, EARLY_HELLO_KEYS_MAX } from "../../../src/supervisor/runtime/early-hellos.ts";

const A = "executor/diagnosis/0/store-a";
const B = "executor/diagnosis/1/store-a";
const RUN = "cba41caf-f9a6-4d38-b1e7-5953b22896a0";
const run = (state: RunStatus["state"], runId = RUN, generation: number | null = 1): RunStatus =>
  state === "not_known" ? { run_id: runId, state, run_generation: null, last_receipt_id: null } : { run_id: runId, state, run_generation: generation, last_receipt_id: null };
const full = (executorId: string, runs: RunStatus[]): OccupancyAnswer => ({ executorId, coverage: "full", runs });
// 서로 다른 실행 ID n개. 시험이 고른 값이다.
const runIds = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `00000000-0000-4000-8000-${String(from + i).padStart(12, "0")}`);

test("같은 (실행 ID, 세대)의 상태는 모두 남긴다: 나중 인사가 앞 상태를 지우지 않는다", () => {
  const book = createEarlyHellos();
  book.note(full(A, [run("cleanup_pending")]));
  book.note(full(A, []));
  book.note(full(A, [run("not_started")]));
  book.note(full(A, [run("cleanup_pending")]));
  expect(book.hellos()).toEqual([
    {
      executorId: A,
      runs: [
        { run_id: RUN, state: "cleanup_pending", run_generation: 1 },
        { run_id: RUN, state: "not_started", run_generation: 1 },
      ],
      overflowed: false,
    },
  ]);
});

test("세대가 다르면 다른 열쇠이고, 실행기마다 따로 모은다", () => {
  const book = createEarlyHellos();
  book.note(full(A, [run("running", RUN, 1), run("running", RUN, 2)]));
  book.note(full(B, [run("preparing", RUN, 1)]));
  expect(book.hellos()).toEqual([
    { executorId: A, runs: [{ run_id: RUN, state: "running", run_generation: 1 }, { run_id: RUN, state: "running", run_generation: 2 }], overflowed: false },
    { executorId: B, runs: [{ run_id: RUN, state: "preparing", run_generation: 1 }], overflowed: false },
  ]);
});

test("partial(상태 보고)과 not_known은 모으지 않는다. 빈 full은 실행기 줄만 남긴다", () => {
  const book = createEarlyHellos();
  book.note({ executorId: A, coverage: "partial", runs: [run("running")] });
  expect(book.hellos()).toEqual([]);
  book.note(full(A, [run("not_known")]));
  expect(book.hellos()).toEqual([{ executorId: A, runs: [], overflowed: false }]);
});

test(`상한: 실행기마다 열쇠 ${EARLY_HELLO_KEYS_MAX}개까지 모으고, 넘치면 그 실행기를 넘침으로 표시한다(다른 실행기는 그대로)`, () => {
  expect(EARLY_HELLO_KEYS_MAX).toBe(64);
  const book = createEarlyHellos();
  const ids = runIds(EARLY_HELLO_KEYS_MAX + 1);
  for (let i = 0; i < EARLY_HELLO_KEYS_MAX; i += 8) book.note(full(A, ids.slice(i, i + 8).map((runId) => run("running", runId))));
  book.note(full(B, [run("running")]));
  expect(book.hellos().map((h) => [h.executorId, h.runs.length, h.overflowed])).toEqual([
    [A, EARLY_HELLO_KEYS_MAX, false],
    [B, 1, false],
  ]);
  // 65번째 열쇠는 넣지 않고 넘침만 남긴다. 이미 있는 열쇠의 새 상태는 계속 더한다(열쇠 수는 늘지 않는다).
  book.note(full(A, [run("running", ids[EARLY_HELLO_KEYS_MAX]!), run("cleanup_pending", ids[0]!)]));
  const [a, b] = book.hellos();
  expect(a!.overflowed).toBe(true);
  expect(new Set(a!.runs.map((r) => r.run_id)).size).toBe(EARLY_HELLO_KEYS_MAX);
  expect(a!.runs.some((r) => r.run_id === ids[EARLY_HELLO_KEYS_MAX])).toBe(false);
  expect(a!.runs.filter((r) => r.run_id === ids[0]).map((r) => r.state)).toEqual(["running", "cleanup_pending"]);
  expect(b).toEqual({ executorId: B, runs: [{ run_id: RUN, state: "running", run_generation: 1 }], overflowed: false });
});

test("넣은 답과 꺼낸 목록은 사본이다: 어느 쪽을 바꿔도 모은 것은 그대로다", () => {
  const book = createEarlyHellos();
  const answer = full(A, [run("running")]);
  book.note(answer);
  (answer.runs[0] as { state: string }).state = "finalized";
  answer.runs.push(run("preparing", runIds(1)[0]!));
  const first = book.hellos();
  first[0]!.runs.length = 0;
  first[0]!.overflowed = true;
  expect(book.hellos()).toEqual([{ executorId: A, runs: [{ run_id: RUN, state: "running", run_generation: 1 }], overflowed: false }]);
});
