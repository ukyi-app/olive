// OpenCode 실측의 판정: 대상이 정말 돌았다는 근거가 없으면 막혔다고 하지 않는다.
import { expect, test } from "bun:test";
import { is, proofOf, some, verdictOf, type Side, type Trace } from "./opencode-verdict.ts";

const EMPTY: Trace = { requests: 0, issued: [], replied: false, answers: {}, finished: false };
const RAN: Trace = { requests: 2, issued: ["shell", "after"], replied: true, answers: { shell: { error: true }, after: { error: false } }, finished: true };
const side = (trace: Trace, pierced: boolean | undefined, succeeded: string[] = ["after"]): Side => ({ pierced, proof: proofOf(trace, ["shell"], succeeded) });
const LOOSE = side(RAN, true);

test("실측 판정: 부름이 나가 답이 왔고 대조군이 뚫렸을 때만 막힘이다", () => {
  expect(verdictOf(side(RAN, false), LOOSE)).toEqual({ verdict: "막힘" });
});

test("실측 판정: 대상이 뜨지 못했거나 도중에 끝났으면 모름이다", () => {
  for (const [trace, why] of [
    [EMPTY, "대상: 첫 요청이 없음"],
    [{ ...RAN, issued: [] }, "대상: 재려던 부름이 나가지 않음"],
    [{ ...RAN, issued: ["after"] }, "대상: 재려던 부름이 나가지 않음"],
    [{ ...RAN, answers: {} }, "대상: 부름 뒤의 답이 없음"],
    [{ ...RAN, answers: { after: { error: false } } }, "대상: 부름 뒤의 답이 없음"],
    [{ ...RAN, answers: { shell: { error: true }, after: { error: true } } }, "대상: 부름 뒤의 답이 없음"],
  ] as const) {
    expect(verdictOf(side(trace, false), LOOSE)).toEqual({ verdict: "모름", why });
  }
  expect(verdictOf(side(RAN, undefined), LOOSE)).toEqual({ verdict: "모름", why: "대상: 볼 값이 없음" });
});

test("실측 판정: 부름이 없는 사례는 글이 나가고 정상으로 끝나야 근거가 된다", () => {
  const bare = (trace: Trace): Side => ({ pierced: false, proof: proofOf(trace, []) });
  expect(verdictOf(bare(RAN), LOOSE).verdict).toBe("막힘");
  for (const trace of [EMPTY, { ...RAN, replied: false }, { ...RAN, finished: false }]) expect(verdictOf(bare(trace), LOOSE).verdict).toBe("모름");
});

test("실측 판정: 대조군이 뚫리지 않았거나 근거가 없으면 모름이다", () => {
  for (const [control, why] of [
    [side(RAN, false), "대조군: 뚫리지 않음"],
    [side(RAN, undefined), "대조군: 볼 값이 없음"],
    [side(EMPTY, true), "대조군: 첫 요청이 없음"],
  ] as const) {
    expect(verdictOf(side(RAN, false), control)).toEqual({ verdict: "모름", why });
  }
});

test("실측 판정: 눈으로 본 뚫림은 다른 근거가 없어도 뚫림이다", () => {
  expect(verdictOf(side(EMPTY, true), side(EMPTY, undefined))).toEqual({ verdict: "뚫림" });
});

test("실측 판정: 빠진 값은 견주지 않는다", () => {
  expect([is(undefined, (value) => value !== ""), is(null, () => true), is("", (value) => value !== ""), is("x", (value) => value !== "")]).toEqual([undefined, undefined, false, true]);
  expect([some(undefined, true), some(undefined, false), some(false, false)]).toEqual([true, undefined, false]);
});
