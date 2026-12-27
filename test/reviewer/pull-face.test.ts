// 공개 PR 리뷰의 역할이 부르는 쪽에 내놓는 값(src/reviewer/pull-limits.ts, pull-reasons.ts)이 역할의 실제 상한, 단계와 맞는지 본다.
// 부르는 쪽은 역할의 실행 코드를 가져오지 않아 두 값이 갈라져도 모른다.
import { expect, test } from "bun:test";
import { FETCH_LIMITS } from "../../src/author/fetch.ts";
import { REVIEW_LIMITS } from "../../src/reviewer/claude.ts";
import { INSTRUCTIONS } from "../../src/reviewer/instructions.ts";
import { PULL_LIMITS } from "../../src/reviewer/pull-limits.ts";
import { PULL_FAILURES } from "../../src/reviewer/pull-reasons.ts";
import { checkReview } from "../../src/reviewer/review.ts";
import { answerOf, selfAnswerOf } from "./role-support.ts";
import { encode, sha256 } from "./support.ts";

test("역할의 상한은 두 압축본 받기와 리뷰어 부르기의 상한을 이은 것보다 길다", () => {
  expect(PULL_LIMITS.totalMs).toBeGreaterThan(2 * FETCH_LIMITS.deadlineMs + REVIEW_LIMITS.totalMs + REVIEW_LIMITS.graceMs);
});

test("실패의 이름은 본체와 사람에게 그대로 보여도 되는 닫힌 낱말뿐이고 자체 리뷰에만 있는 묶음의 단계는 없다", () => {
  const names = Object.values(PULL_FAILURES).flatMap((reasons) => Object.keys(reasons));
  expect(names.filter((name) => !/^[a-z][a-z0-9_]*$/.test(name))).toEqual([]);
  expect(Object.keys(PULL_FAILURES)).not.toContain("bundle");
});

// 자체 리뷰의 지시문과 한 함수에서 나온다. 그쪽을 고치다 이쪽의 글이 바뀌면 여기서 떨어진다. 일부러 바꿀 때는 결과의 판과 role-measure.ts의 실측을 함께 본다.
test("지시문과 답의 꼴은 v1 그대로다: 파일마다의 반례를 시키지도 받지도 않는다", () => {
  expect([sha256(INSTRUCTIONS), INSTRUCTIONS.includes("checked")]).toEqual(["b8cf202447a4d7d6c1510cf6d5059ec8839f9c7720ec34e9e1de5f2d3cc8cdb7", false]);
  const digest = "a".repeat(64);
  const material = { bundle_digest: digest, omitted: [], changed: new Map([["README.md", []], ["src/x.ts", []]]) };
  const read = (value: object) => checkReview(encode(value), material, { findingsMax: Infinity, placeOf: () => ({ side: "file", from_line: null, to_line: null }) });
  expect(read(answerOf(digest, "pass"))).toEqual({ ok: true, verdict: "pass", findings: [] });
  expect([read(selfAnswerOf(digest, "pass")), read({ ...answerOf(digest, "pass"), format: "olive-review-result/v2" })]).toEqual([{ ok: false, reason: "unknown_field" }, { ok: false, reason: "shape" }]);
});
