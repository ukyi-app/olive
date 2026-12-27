// 끝난 공개 PR 리뷰 하나를 현관에 낼 내용(PR 리뷰 내용 v1, src/contract/v2/reviews.ts)으로 짓는다. 파일, 시계, 장부를 읽지 않는다. 칸마다의 출처는 publication-tool.md에 있다.
// 게시 도구가 낼 때와 현관이 내용을 물을 때 같은 결과와 부탁으로 이 함수를 다시 부른다. 그래서 같은 입력에는 늘 같은 바이트여야 한다.
// 지적의 글은 남의 코드를 읽은 모델이 쓴 것이다. 고치거나 덧붙이지 않고, 실을 수 없으면 그 지적을 통째로 빼고 수로 남긴다.
import type { Result } from "../../contract/v1/index.ts";
import { type ReviewContent, reviewContentOf } from "../../contract/v2/index.ts";
import type { PullRequest } from "../../reviewer/pull-request.ts";
import { readPullResult } from "../../reviewer/pull-result.ts";
import { sha256Hex } from "../../transport/artifact.ts";
import { pullReviewOutcome } from "../scheduler/pull-review-result.ts";

export type PullReviewContent = { readonly ok: true; readonly digest: string; readonly bytes: Uint8Array } | { readonly ok: false; readonly detail: string };

// released는 비밀 검사를 지난 결과, request는 배정 때 저장한 부탁이다. 판정이 없는 리뷰는 짓지 않고, detail은 본체에 준 상태의 이름이다.
export function pullReviewContent(released: Result, request: PullRequest | null): PullReviewContent {
  const { state } = pullReviewOutcome(released, request);
  const review = state === "reviewed" && request !== null ? readPullResult(released, request) : null;
  if (review === null || request === null) return { ok: false, detail: state };
  const { repository, repository_id, number, head_commit } = request;
  const { verdict, severities, omitted, findings, findings_left_out } = review;
  const about = { repository, repository_id, number, head_commit, verdict, omitted } as const;
  // 현관은 지적 하나만 틀려도 리뷰 전체를 거절한다. git의 파일 이름에는 제어 문자나 보이지 않는 글자가 들 수 있다.
  const isSendable = (finding: ReviewContent["findings"][number]) =>
    reviewContentOf({ ...about, verdict: "cannot_review", counts: { P0: 0, P1: 0, P2: 0, P3: 0, [finding.severity]: 1 }, left_out: 0, findings: [finding] }) !== null;
  const sent = findings.filter(isSendable);
  const bytes = reviewContentOf({ ...about, counts: severities, left_out: findings_left_out + findings.length - sent.length, findings: sent });
  return bytes === null ? { ok: false, detail: "content" } : { ok: true, digest: sha256Hex(bytes), bytes };
}
