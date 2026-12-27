// 공개 PR 리뷰의 역할이 부르는 쪽에 내놓는 값(src/reviewer/pull-limits.ts, pull-reasons.ts)이 역할의 실제 상한, 단계와 맞는지 본다.
// 부르는 쪽은 역할의 실행 코드를 가져오지 않아 두 값이 갈라져도 모른다.
import { expect, test } from "bun:test";
import { FETCH_LIMITS } from "../../src/author/fetch.ts";
import { REVIEW_LIMITS } from "../../src/reviewer/claude.ts";
import { PULL_LIMITS } from "../../src/reviewer/pull-limits.ts";
import { PULL_FAILURES } from "../../src/reviewer/pull-reasons.ts";

test("역할의 상한은 두 압축본 받기와 리뷰어 부르기의 상한을 이은 것보다 길다", () => {
  expect(PULL_LIMITS.totalMs).toBeGreaterThan(2 * FETCH_LIMITS.deadlineMs + REVIEW_LIMITS.totalMs + REVIEW_LIMITS.graceMs);
});

test("실패의 이름은 본체와 사람에게 그대로 보여도 되는 닫힌 낱말뿐이고 자체 리뷰에만 있는 묶음의 단계는 없다", () => {
  const names = Object.values(PULL_FAILURES).flatMap((reasons) => Object.keys(reasons));
  expect(names.filter((name) => !/^[a-z][a-z0-9_]*$/.test(name))).toEqual([]);
  expect(Object.keys(PULL_FAILURES)).not.toContain("bundle");
});
