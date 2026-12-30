// 끝난 공개 PR 리뷰를 현관에 낼 내용으로 짓기(src/supervisor/frontdoor/pull-review-content.ts). 결과는 역할의 코드(pullResultOf)로 만들어 비밀 검사(releaseResult)를 지난 것이고,
// 받는 쪽은 봇의 검사를 옮긴 대역이다. ID, 커밋, 글은 이 시험이 지어낸 값이다.
import { expect, test } from "bun:test";
import { withRoleUsage } from "../../../src/claude/role-usage.ts";
import type { Result } from "../../../src/contract/v1/index.ts";
import { changeDigest, type PullRequest } from "../../../src/reviewer/pull-request.ts";
import { pullResultOf } from "../../../src/reviewer/pull-result.ts";
import { resultOf } from "../../../src/reviewer/result.ts";
import { pullReviewContent } from "../../../src/supervisor/frontdoor/pull-review-content.ts";
import { releaseResult, WITHHELD_SUMMARY } from "../../../src/supervisor/scheduler/result-release.ts";
import { resultBody } from "../../../src/supervisor/scheduler/result-store.ts";
import { sha256Hex } from "../../../src/transport/artifact.ts";
import * as plants from "../../secret-scan/plants.ts";
import { botReads } from "./bot-review-content.ts";

const REQUEST: PullRequest = { repository: "example-org/example-app", repository_id: 77, number: 12, base_commit: "a".repeat(40), base_tree: "b".repeat(40), head_commit: "c".repeat(40), head_tree: "d".repeat(40) };
const P1 = { severity: "P1", path: "src/x.ts", from_line: 3, to_line: 4, title: "제목", detail: "첫 줄\n둘째 줄", fix: "고치는 법" } as const;
const P2 = { ...P1, severity: "P2", path: "docs/y.md", from_line: null, to_line: null } as const;
function reviewed(verdict: "pass" | "changes_requested" | "cannot_review", findings: readonly object[], left_out = { binary: 0, rules: 0 }): Result {
  const ending = { outcome: verdict === "cannot_review" ? "failed" : "completed", stage: "review", reason: null, reviewer: { tool: "reviewer", version: "1.0.0", model: "model-a" }, reviewed: { change: changeDigest(REQUEST), verdict, findings, left_out } };
  const read = releaseResult(resultBody(pullResultOf(ending as unknown as Parameters<typeof pullResultOf>[0])));
  if (read.status !== "ok") throw new Error(read.status);
  return read.result;
}
function written(result: Result) {
  const content = pullReviewContent(result, REQUEST);
  if (!content.ok) throw new Error(content.detail);
  expect(content.digest).toBe(sha256Hex(content.bytes));
  return botReads(content.bytes);
}

test("저장한 부탁의 PR과 머리 커밋, 결과의 판정과 수와 지적을 그대로 싣고, 같은 결과에서는 늘 같은 바이트다", () => {
  const result = reviewed("changes_requested", [P2, P1], { binary: 1, rules: 2 });
  const shown = ({ fix: _, ...finding }: { fix: string }) => ({ ...finding, cut: false });
  expect(written(result)).toEqual({
    v: 1, repository: "example-org/example-app", repository_id: 77, number: 12, head_commit: "c".repeat(40), verdict: "changes_requested",
    counts: { P0: 0, P1: 1, P2: 1, P3: 0 }, left_out: 0, omitted: { binary: 1, rules: 2 }, findings: [shown(P1), shown(P2)],
  });
  expect(pullReviewContent(structuredClone(result), { ...REQUEST })).toEqual(pullReviewContent(result, REQUEST));
  expect(pullReviewContent(withRoleUsage(result, { used: 2023, responses: 1, output: 416 }), REQUEST)).toEqual(pullReviewContent(result, REQUEST));
  expect(written(reviewed("pass", [P2]))).toMatchObject({ verdict: "pass", counts: { P1: 0, P2: 1 } });
  expect(written(reviewed("cannot_review", []))).toMatchObject({ verdict: "cannot_review", findings: [] });
});

test("경로나 제목에 현관이 거절할 글자가 있는 지적은 빼고 뺀 수에 더한다. 심각도마다의 수와 남은 지적은 그대로다", () => {
  for (const odd of ["src/\u0007x.ts", "src/x\n.ts", "src/\u200bx.ts", "src/\u{e0041}x.ts"]) {
    const review = written(reviewed("changes_requested", [{ ...P1, path: odd }, P2]));
    expect([odd, review]).toEqual([odd, expect.objectContaining({ verdict: "changes_requested", counts: { P0: 0, P1: 1, P2: 1, P3: 0 }, left_out: 1, findings: [expect.objectContaining({ path: P2.path })] })]);
  }
  // 역할의 검사는 제목의 탭을 받지만 현관은 받지 않는다.
  expect(written(reviewed("changes_requested", [{ ...P1, title: "제\t목" }]))).toMatchObject({ counts: { P1: 1 }, left_out: 1, findings: [] });
});

test("역할이 싣지 못한 지적의 수를 이어받고, 비밀로 보여 글을 뺀 지적과 뒤를 자른 설명도 현관이 받는 꼴이다", () => {
  const many = Array.from({ length: 30 }, (_, at) => ({ ...P1, path: `src/${at}.ts`, detail: "가".repeat(900) }));
  const review = written(reviewed("changes_requested", [...many, { ...P1, path: "src/\u200b.ts", severity: "P0" }]))! as { left_out: number; findings: { cut: boolean }[] };
  expect(review).toMatchObject({ counts: { P0: 1, P1: 30, P2: 0, P3: 0 } });
  expect(review.findings.length).toBeGreaterThan(0);
  expect(review.left_out + review.findings.length).toBe(31);
  expect(review.findings.some(({ cut }) => cut)).toBe(true);
  expect(written(reviewed("changes_requested", [{ ...P1, detail: plants.GITHUB_TOKEN }]))).toMatchObject({ findings: [{ path: P1.path, title: null, detail: null, cut: false }] });
});

test("판정이 없거나, 막혔거나, 이 부탁의 것이 아니거나, 앞뒤가 어긋난 결과는 짓지 않고 상태의 이름만 준다", () => {
  const good = reviewed("changes_requested", [P1]);
  const cases: [string, Result, PullRequest | null, string][] = [
    ["실패", resultOf({ outcome: "failed", stage: "reviewer", reason: "timed_out" }), REQUEST, "failed"],
    ["막힌 결과", { ...good, summary: WITHHELD_SUMMARY, items: [] }, REQUEST, "withheld"],
    ["다른 커밋의 결과", good, { ...REQUEST, head_commit: "e".repeat(40) }, "unverified"],
    ["읽을 수 없게 된 부탁", good, null, "unverified"],
    ["빠진 것이 있는 통과", reviewed("pass", [], { binary: 1, rules: 0 }), REQUEST, "unverified"],
    ["고칠 것이 있는 통과", reviewed("pass", [P1]), REQUEST, "unverified"],
  ];
  for (const [label, result, request, detail] of cases) expect([label, pullReviewContent(result, request)]).toEqual([label, { ok: false, detail }]);
});
