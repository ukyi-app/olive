// 작성 실행 하나의 변경을 PR 후보로 내도 되는지 정한다. 파일, 장부, 시계를 부르지 않는다. 거절의 표와 까닭은 publication-tool.md에 있다.
// 작성 결과, 리뷰 결과, 본체의 말은 믿지 않는다. 보관한 묶음의 바이트에서 지문을 다시 세고, 두 영수증이 그 지문을 가리킬 때만 낸다.
import { readBundle, type BundleHead } from "../../author/bundle.ts";
import { allowsCards, type AuthorRequest, TARGET_NAMES, type TargetName, TARGETS } from "../../author/request.ts";
import { receiptIn } from "../../author/result.ts";
import type { Result, Role } from "../../contract/v1/index.ts";
import { REVIEWER } from "../../reviewer/model.ts";
import { severitiesIn } from "../../reviewer/result.ts";
import { readReceipt } from "../../reviewer/review.ts";
import { scanText } from "../../secret-scan/scan.ts";
import type { ArtifactStore } from "../scheduler/artifact-store.ts";
import { authorChange } from "../scheduler/author-result.ts";
import { AUTHOR_ROLE } from "../scheduler/tools.ts";
import { publicRisk } from "./public-check.ts";

const REVIEW_ROLE = "pr_review" satisfies Role;

// 저장소마다 더하는 보호 경로. 어느 저장소든 막는 이름은 readBundle이 늘 본다. 봇도 제 목록(homelab-bot의 src/change-policy.ts)을 가지므로
// 봇의 판정을 담은 표본과 시험이 견준다. cardPaths면 여기 적은 것은 거절하지 않고 봇이 확인 카드로 묻는다.
// 고칠 수 있는 저장소를 더하면 여기에 줄이 없어 타입 검사가 실패한다.
export const REPOSITORY_PROTECTED: Readonly<Record<TargetName, readonly string[]>> = { "homelab-smoke": [] };

export const JUDGE_REFUSALS = [
  // 배정 때 저장한 부탁을 읽을 수 없다. 무엇을 기준으로 만든 변경인지 견줄 수 없다.
  "request_unreadable",
  "repository_not_allowed",
  // 작성 실행이 변경을 내지 않았다. detail은 그 끝(author-result.ts의 state)이고, 작성 실행이 아니면 role이다.
  "not_changed",
  "bundle_lost",
  "bundle_rejected",
  "too_large",
  // detail은 걸린 보호 목록의 글자다.
  "protected_path",
  // 묶음의 기준 커밋이나 트리가 배정 때의 것이 아니다.
  "other_base",
  // 검증 영수증이 없거나, 이 묶음의 것이 아니거나, 통과가 아니다.
  "verification_rejected",
  "review_missing",
  "review_rejected",
  "changes_requested",
  "cannot_review",
  // 통과시킨 도구, 판, 모델이 이 감독이 아는 리뷰어가 아니다.
  "reviewer_not_accepted",
  // PR에 그대로 실릴 글(detail: title, body, path)에 비밀로 보이는 값이 있다.
  "secret_in_text",
  // 봇의 공개 검사가 막을 글이다. detail은 위와 같다.
  "not_public",
] as const;
export type JudgeRefusal = (typeof JUDGE_REFUSALS)[number];

export interface PublicationEvidence {
  readonly runId: string;
  // 배정 때 저장한 부탁. 읽을 수 없게 됐으면 null이다.
  readonly request: AuthorRequest | null;
  // 비밀 검사(scheduler/result-release.ts)를 지난 결과.
  readonly author: Result;
  // 작성 결과의 참조로 보관소에서 읽은 것.
  readonly bundle: ReturnType<ArtifactStore["read"]>;
  // 그 묶음을 본 리뷰 실행의 결과. 비밀 검사를 지난 것이고, 리뷰가 없거나 끝나지 않았으면 null이다.
  readonly review: Result | null;
  // 이 감독의 스위치(OLIVE_CARD_PATHS). 없으면 보호 경로를 모두 거절한다.
  readonly cardPaths?: boolean;
}

export type Refused = { readonly verdict: "refused"; readonly reason: JudgeRefusal; readonly detail: string | null };
// digest가 후보의 지문이다. 후보의 바이트는 보관한 묶음 그대로다.
export type PublicationJudgement = { readonly verdict: "publish"; readonly digest: string } | Refused | { readonly verdict: "unknown" };

const refuse = (reason: JudgeRefusal, detail: string | null = null): Refused => ({ verdict: "refused", reason, detail });

export function judgePublication({ runId, request, author, bundle, review, cardPaths = false }: PublicationEvidence): PublicationJudgement {
  if (author.role !== AUTHOR_ROLE) return refuse("not_changed", "role");
  if (request === null) return refuse("request_unreadable");
  const name = TARGET_NAMES.find((each) => TARGETS[each].repository === request.repository);
  if (name === undefined) return refuse("repository_not_allowed");

  // 본체에 "검증을 지난 변경"이라고 답하는 판정과 같은 함수다. 따로 적으면 본체에는 통과라 하고 여기서만 다르게 볼 수 있다.
  const change = authorChange(author, runId, request, { read: () => bundle }, cardPaths);
  if (change === "unknown") return { verdict: "unknown" };
  if (change.state === "unverified" && change.reason !== "bundle_rejected") return change.reason === "other_base" ? refuse("other_base") : refuse("verification_rejected", change.reason);
  if (change.state !== "changed" && change.state !== "unverified" && change.state !== "bundle_lost") return refuse("not_changed", change.state);
  if (change.state === "bundle_lost" || bundle.status !== "ok") return refuse("bundle_lost");

  const read = readBundle(bundle.bytes, REPOSITORY_PROTECTED[name], TARGETS[name].id, allowsCards(cardPaths, request));
  if (!read.ok) {
    if (read.reason === "protected_path") return refuse("protected_path", read.rule);
    return read.reason === "bundle_too_large" ? refuse("too_large") : refuse("bundle_rejected", read.reason);
  }
  if (change.state !== "changed") return refuse("bundle_rejected");
  return reviewRefusal(review, bundle.bytes, read.head) ?? textRefusal(read.head) ?? { verdict: "publish", digest: change.bundle_digest };
}

function reviewRefusal(review: Result | null, bundle: Uint8Array, head: BundleHead): Refused | null {
  if (review === null) return refuse("review_missing");
  if (review.role !== REVIEW_ROLE) return refuse("review_missing", "role");
  // 리뷰하지 못한 실행의 결과에는 영수증이 없다. "지적이 없다"는 말은 결과의 글일 뿐이라 보지 않는다.
  const bytes = receiptIn(review);
  if (bytes === null) return refuse("review_missing", "receipt");
  const read = readReceipt(bytes, bundle, head);
  if (!read.ok) return refuse("review_rejected", read.reason);
  const { verdict, tool, tool_version, model } = read.receipt;
  if (verdict !== "pass") return refuse(verdict);
  if (review.outcome !== "completed") return refuse("review_rejected", "outcome");
  // 본체에 판정을 주는 쪽(scheduler/review-result.ts)과 같은 함수다. 갈라지면 본체에는 근거가 맞지 않는다고 하고 여기서는 낸다.
  if (severitiesIn(review, read.receipt) === null) return refuse("review_rejected", "counts_mismatch");
  // 도구 없이 도는지를 이 판과 모델로만 쟀다(src/reviewer/role.md).
  return tool === REVIEWER.tool && tool_version === REVIEWER.version && model === REVIEWER.model ? null : refuse("reviewer_not_accepted");
}

// 제목과 본문은 묶음의 지문에 들어 있어 답 글처럼 가려서 낼 수 없다. 한 글자만 바꿔도 두 영수증이 다른 묶음의 것이 된다. 그래서 걸리면 거절한다.
// 파일의 내용은 보지 않는다. 기준에 이미 있던 줄을 가르려면 기준의 파일이 필요하고, 작성 역할의 검증과 리뷰 역할이 그것을 쥐고 본다.
function textRefusal({ title, body, entries }: BundleHead): Refused | null {
  const texts = [["title", title], ["body", body], ["body", `${title}\n${body}`]] as const;
  // 기준에 이미 있던 이름은 새로 나가는 것이 아니다(src/reviewer/outgoing.ts와 같은 규칙). 봇은 바뀐 파일의 이름을 모두 본다.
  const paths = entries.map(({ change, path }) => ({ path, isNew: change === "added" }));
  for (const [where, text] of texts) if (scanText(text).verdict !== "clean") return refuse("secret_in_text", where);
  if (paths.some(({ path, isNew }) => isNew && scanText(path).verdict !== "clean")) return refuse("secret_in_text", "path");
  for (const [where, text] of texts) if (publicRisk(text) !== null) return refuse("not_public", where);
  return paths.some(({ path }) => publicRisk(path) !== null) ? refuse("not_public", "path") : null;
}
