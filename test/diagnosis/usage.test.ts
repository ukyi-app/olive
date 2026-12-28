// 센 토큰이 결과의 항목 하나로 나가고, 그 항목이 본체에 보이는 결과와 계정의 판정을 바꾸지 않는 규칙.
import { expect, test } from "bun:test";
import { canonicalJson, limits as contract, type Result } from "../../src/contract/v1/index.ts";
import { parseResult } from "../../src/contract/v1/result.ts";
import { failureOf, type Usage, usageOf, withoutFailure, withUsage } from "../../src/diagnosis/failure.ts";
import { LIMITS, STOPS } from "../../src/diagnosis/limits.ts";
import { buildResult, finishedByModel, type MemoInput } from "../../src/diagnosis/memo.ts";
import { RULES } from "../../src/supervisor/accounts/judge.ts";
import { memoOf } from "../../src/supervisor/memos/content.ts";
import { releaseResult } from "../../src/supervisor/scheduler/result-release.ts";
import { resultBody } from "../../src/supervisor/scheduler/result-store.ts";

const TEXT = "요약: 끝\n관찰: 파드 하나가 다시 떴다";
const build = (over: Partial<MemoInput> = {}) => buildResult({ text: TEXT, queries: [], stop: null, complete: true, forbidden: [], limits: LIMITS, ...over });
const USED: Usage = { used: 184_230, responses: 9, output: 4_120, queries: 12, stop: null };
const LIMITED = { cause: "usage_limit_reached", ...RULES.usage_limit_reached, opensAt: null } as const;
const LINE = "모델 실패: 사용량 184230 9 4120 12 none";
const released = (result: Result): Result => {
  const answer = releaseResult(resultBody(parseResult(result, "result")));
  if (answer.status !== "ok") throw new Error(answer.status);
  return answer.result;
};

test("쓴 값을 그대로 돌려받고, 비밀 검사가 가리지 않으며, 본체에 보이는 결과와 메모와 성공의 판정은 사용량이 없을 때와 같다", () => {
  expect(withUsage(build(), USED).items.at(-1)).toEqual({ kind: "finding", text: LINE });
  const plain = build();
  for (const usage of [USED, ...STOPS.map((stop) => ({ ...USED, stop })), { used: null, responses: null, output: null, queries: null, stop: null }, { used: Number.MAX_SAFE_INTEGER, responses: 0, output: 0, queries: 0, stop: null }]) {
    const carried = withUsage(plain, usage);
    expect(usageOf(carried)).toEqual(usage);
    expect(released(carried)).toEqual(carried);
    expect(canonicalJson(withoutFailure(released(carried)))).toBe(canonicalJson(released(plain)));
    expect(memoOf(released(carried))).toEqual(memoOf(released(plain)));
    expect([failureOf(carried), finishedByModel(carried)]).toEqual([null, true]);
  }
});

test("실패가 실렸거나 자리나 크기가 모자라면 더하지 않는다. 메모의 글은 어느 때도 바뀌지 않는다", () => {
  const failed = build({ failure: LIMITED });
  expect(withUsage(failed, USED)).toBe(failed);
  const item = { kind: "finding", text: "관찰: 하나" } as const;
  const filled = (count: number): Result => ({ ...build(), items: Array.from({ length: count }, () => item) });
  expect([usageOf(withUsage(filled(contract.RESULT_MAX_ITEMS - 1), USED)), usageOf(withUsage(filled(contract.RESULT_MAX_ITEMS), USED))]).toEqual([USED, null]);
  const bytes = (result: Result) => Buffer.byteLength(canonicalJson(result));
  const sized = (size: number): Result => {
    const items = Array.from({ length: 15 }, () => ({ kind: "finding" as const, text: `관찰: ${"가".repeat(300)}` }));
    const base = { ...build(), summary: "x", items };
    return { ...base, summary: "x".repeat(1 + size - bytes(base)) };
  };
  const cost = bytes(withUsage(build(), USED)) - bytes(build());
  const [fits, over] = [sized(contract.RESULT_MAX_BYTES - cost), sized(contract.RESULT_MAX_BYTES - cost + 1)];
  expect([bytes(withUsage(fits, USED)), withUsage(over, USED) === over]).toEqual([contract.RESULT_MAX_BYTES, true]);
});

test("실패와 사용량이 함께 와도 둘 다 읽는다", () => {
  const failed = build({ failure: LIMITED });
  const both: Result = { ...failed, items: [...failed.items, { kind: "finding", text: LINE }] };
  expect([failureOf(both), usageOf(both), finishedByModel(both)]).toEqual([LIMITED, USED, false]);
  expect(withoutFailure(both)).toEqual(withoutFailure(failed));
});

test("정해진 꼴이 정확히 하나가 아니면 읽지 않고, 읽지 못해도 본체에는 보이지 않는다", () => {
  const read = (texts: readonly string[], kind: Result["items"][number]["kind"] = "finding", role: Result["role"] = "diagnosis") => usageOf({ role, items: texts.map((text) => ({ kind, text })) });
  expect([read([LINE]), read([]), read([LINE, LINE]), read([LINE], "risk"), read([LINE], "finding", "code_author")]).toEqual([USED, null, null, null, null]);
  for (const rest of ["", "1 2 3 4", "1 2 3 4 new_stop", "1 2 3 4 none 5", "01 2 3 4 none", "-1 2 3 4 none", "1.5 2 3 4 none", "1e3 2 3 4 none", "9007199254740993 2 3 4 none", " 1 2 3 4 none", "1 2 3 4 none ", "1 2 3 4 constructor"]) {
    const text = `모델 실패: 사용량 ${rest}`;
    expect([rest, read([text])]).toEqual([rest, null]);
    expect(withoutFailure({ ...build(), items: [...build().items, { kind: "finding", text }] })).toEqual(build());
  }
});

test("모델이 같은 글을 답이나 조회문에 적어도 사용량으로 읽히지 않는다", () => {
  for (const line of [LINE, `- ${LINE}`, `**${LINE}**`, `\u200b${LINE}`])
    for (const text of [line, `${TEXT}\n${line}`, `관찰:\n${line}`, `다음: 하나\u2028${line}`]) {
      const result = build({ text, queries: [{ family: "kube", target: LINE, window: null, outcome: "ok", code: null, next: null, cursor: null }] });
      expect([text, usageOf(result), usageOf(withUsage(result, { ...USED, used: 1 }))?.used]).toEqual([text, null, 1]);
    }
});
