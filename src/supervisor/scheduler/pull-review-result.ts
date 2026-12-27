// 공개 PR 리뷰의 결과를 본체에 줄 상태로 읽는다. 남의 코드를 읽은 모델이 쓴 글(지적, 파일 이름)은 싣지 않는다: 닫힌 이름과 수만 준다.
// 게시 후보를 짓는 쪽은 이 상태가 아니라 보관한 결과를 읽는다(src/supervisor/runtime/pull-assign.md "결과").
import type { Result } from "../../contract/v1/index.ts";
import type { Severity } from "../../reviewer/instructions.ts";
import { PULL_FAILURES, type PullStage } from "../../reviewer/pull-reasons.ts";
import type { PullRequest } from "../../reviewer/pull-request.ts";
import { readPullResult } from "../../reviewer/pull-result.ts";
import { resultOf } from "../../reviewer/result.ts";
import type { Verdict } from "../../reviewer/review.ts";
import { WITHHELD_SUMMARY } from "./result-release.ts";

export const PULL_REVIEW_STATES = ["reviewed", "failed", "unverified", "withheld"] as const;
export type PullReviewOutcome =
  // severities는 지적 전체의 수다. omitted는 자료에 싣지 못한 것(이진 파일, 규칙 파일)의 수다.
  | { readonly state: "reviewed"; readonly verdict: Verdict; readonly severities: Readonly<Record<Severity, number>>; readonly omitted: { readonly binary: number; readonly rules: number } }
  // 판정 없이 끝났다. 역할이 결과를 내지 못했으면 둘 다 null이다.
  | { readonly state: "failed"; readonly stage: PullStage | null; readonly reason: string | null }
  // 이 부탁의 결과라고 볼 수 없거나 역할이 낼 수 없는 꼴이라 전체를 버렸다.
  | { readonly state: "unverified" }
  // 비밀로 보이는 글이 있어 결과 전체를 막았다.
  | { readonly state: "withheld" };

const UNVERIFIED = { state: "unverified" } as const;

// released는 비밀 검사를 지난 결과여야 한다. request는 저장한 부탁이고, 읽을 수 없게 됐으면 null이다.
export function pullReviewOutcome(released: Result, request: PullRequest | null): PullReviewOutcome {
  if (released.summary === WITHHELD_SUMMARY) return { state: "withheld" };
  // 역할이 결과를 내지 못해 실행기가 대신 적은 실패다(src/executor/worker.ts의 failedResult).
  if (released.outcome === "failed" && released.items.length === 0 && released.refs.length === 0) return { state: "failed", stage: null, reason: null };
  if (released.refs.length > 0 || request === null) return UNVERIFIED;
  if (!released.items.some(({ text }) => text.startsWith("verdict: "))) return failureOf(released);
  const review = readPullResult(released, request);
  if (review === null) return UNVERIFIED;
  const { verdict, severities, omitted } = review;
  // 역할의 검사(src/reviewer/review.ts)가 버리는 판정이다. 여기까지 왔으면 역할이 낸 것이 아니다.
  const [serious, total] = [severities.P0 + severities.P1, Object.values(severities).reduce((sum, count) => sum + count, 0)];
  if ((verdict === "pass" && (serious > 0 || omitted.binary + omitted.rules > 0)) || (verdict === "changes_requested" && total === 0)) return UNVERIFIED;
  return { state: "reviewed", verdict, severities, omitted };
}

// 이름을 표에서 찾고, 그 이름으로 역할과 같은 함수가 지은 앞머리가 받은 것과 같을 때만 준다. 뒤의 항목(파일의 번호, 오류 코드)은 싣지 않는다.
function failureOf({ outcome, summary, items }: Result): PullReviewOutcome {
  const [stageText = "", reasonText = ""] = items.map(({ text }) => text);
  const stage = (Object.keys(PULL_FAILURES) as PullStage[]).find((name) => stageText === `stage: ${name}`);
  const given = reasonText.startsWith("reason: ") ? reasonText.slice("reason: ".length) : "";
  // 요금제의 이름은 떼고 준다.
  const reason = given.split(":")[0]!;
  if (stage === undefined || outcome !== "failed" || !Object.hasOwn(PULL_FAILURES[stage], reason)) return UNVERIFIED;
  const rebuilt = resultOf({ outcome, stage, reason: given });
  return rebuilt.summary === summary && rebuilt.items.every(({ text }, at) => text === items[at]?.text) ? { state: "failed", stage, reason } : UNVERIFIED;
}
