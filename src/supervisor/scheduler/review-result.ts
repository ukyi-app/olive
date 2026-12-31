// 자체 리뷰의 결과를 본체에 줄 상태로 읽는다. 결과에 적힌 판정은 믿지 않는다: 영수증이 부탁이 가리킨 그 묶음의 것일 때만 판정이다.
// 이름표의 뜻은 src/reviewer/role.md에 있다.
import { readBundle } from "../../author/bundle.ts";
import { allowsCards, targetOf } from "../../author/request.ts";
import { receiptIn } from "../../author/result.ts";
import { opensWhen } from "../../claude/limit-reset.ts";
import type { Result } from "../../contract/v1/index.ts";
import type { Severity } from "../../reviewer/instructions.ts";
import { SELF_FAILURES } from "../../reviewer/pull-reasons.ts";
import type { ReviewRequest } from "../../reviewer/request.ts";
import { severitiesIn, type Stage } from "../../reviewer/result.ts";
import { type Receipt, readReceipt } from "../../reviewer/review.ts";
import type { ArtifactStore } from "./artifact-store.ts";
import { CUT_MARK, WITHHELD_SUMMARY } from "./result-release.ts";

export const REVIEW_STATES = ["reviewed", "failed", "bundle_lost", "unverified", "withheld"] as const;
export type ReviewOutcome =
  // 통과는 verdict가 pass인 것 하나뿐이다. findings는 지적 전체의 수다. 지적의 제목은 믿지 못할 코드를 읽은 모델이 쓴 글이라 싣지 않는다: 그 글에 옮겨 온
  // 파일 이름이나 지시는 걸러도 다른 표기로 남는다.
  | { readonly state: "reviewed"; readonly verdict: Receipt["verdict"]; readonly findings: number; readonly severities: Readonly<Record<Severity, number>> }
  // 리뷰하지 못했다. stage와 reason은 역할이 낼 수 있는 이름이고, 없거나 표에 없으면 null이다. limit_opens는 사용 한도가 풀리는 때의 글이고, 말할 수 있는 때가 없으면 칸이 없다.
  | { readonly state: "failed"; readonly stage: Stage | null; readonly reason: string | null; readonly limit_opens?: string }
  // 영수증이 가리키는지 견줄 묶음이 보관소에 없다.
  | { readonly state: "bundle_lost" }
  // 끝까지 돌았지만 판정으로 믿을 근거가 맞지 않는다.
  | { readonly state: "unverified"; readonly reason: string }
  // 비밀로 보이는 글이 있어 결과 전체를 막았다.
  | { readonly state: "withheld" };

const SECONDS = /^[1-9][0-9]{0,11}$/;

// 역할은 믿지 못할 코드를 읽는 모델과 같은 파드에서 돈다. 그래서 역할의 글을 옮기지 않고, 초를 적은 숫자 하나만 받아 관리자에게 보일 글을 여기서 짓는다.
function limitOpens(items: Result["items"], now: number): string | null {
  const [code, ...others] = items.flatMap(({ text }) => (text.startsWith("code: ") ? [text.slice("code: ".length)] : []));
  return code !== undefined && others.length === 0 && SECONDS.test(code) ? opensWhen(Number(code), now) : null;
}

// 역할이 적은 글을 표의 이름으로만 옮긴다. 까닭은 그 단계가 낼 수 있는 것만 받는다: 본체는 까닭의 이름에 뜻을 붙여 말한다.
function failedAt(items: Result["items"]): { readonly stage: Stage | null; readonly reason: string | null } {
  const textOf = (label: string) => items.find(({ text }) => text.startsWith(`${label}: `))?.text.slice(label.length + 2);
  const [stageText, reason] = [textOf("stage"), textOf("reason")];
  const stage = (Object.keys(SELF_FAILURES) as Stage[]).find((name) => name === stageText) ?? null;
  return { stage, reason: stage !== null && reason !== undefined && Object.hasOwn(SELF_FAILURES[stage], reason) ? reason : null };
}

// released는 비밀 검사를 지난 결과여야 한다. authorRunId는 부탁의 키가 가리키는 작성 실행이다. 보관소를 읽지 못했으면 "unknown"이다.
// now는 본체가 묻는 때(밀리초)다: 결과를 늦게 읽어 이미 지난 때는 말하지 않는다. cardPaths는 이 감독의 스위치(OLIVE_CARD_PATHS)다.
export function reviewOutcome(released: Result, authorRunId: string, request: ReviewRequest | null, artifacts: Pick<ArtifactStore, "read">, now: number, cardPaths = false): ReviewOutcome | "unknown" {
  const { summary, items } = released;
  if (summary === WITHHELD_SUMMARY) return { state: "withheld" };
  const unverified = (reason: string): ReviewOutcome => ({ state: "unverified", reason });
  const receipt = receiptIn(released);
  if (receipt === null) {
    // 상한에 맞추느라 항목을 뺀 결과다. 빠진 것이 영수증일 수 있어 리뷰하지 못한 것과 가른다.
    if (summary.endsWith(CUT_MARK)) return unverified("result_cut");
    if (released.outcome !== "failed") return unverified("receipt_missing");
    const { stage, reason } = failedAt(items);
    const opens = stage === "reviewer" && reason === "rate_limit" ? limitOpens(items, now) : null;
    return { state: "failed", stage, reason, ...(opens === null ? {} : { limit_opens: opens }) };
  }
  const target = request === null ? null : targetOf(request.repository);
  if (request === null || target === null) return unverified("request_unreadable");
  const stored = artifacts.read(authorRunId, request.bundle_digest);
  if (stored.status !== "ok") return stored.status === "unknown" ? "unknown" : { state: "bundle_lost" };
  const bundle = readBundle(stored.bytes, [], target.id, allowsCards(cardPaths, request));
  if (!bundle.ok) return unverified("bundle_rejected");
  const read = readReceipt(receipt, stored.bytes, bundle.head);
  if (!read.ok) return unverified(read.reason);
  const { verdict, findings } = read.receipt;
  // 영수증의 끝과 실행의 끝이 다르면 어느 쪽이 맞는지 모른다. 끝은 셋이라 failed인지만 견주면 needs_input이 통과로 읽힌다.
  if (released.outcome !== (verdict === "cannot_review" ? "failed" : "completed")) return unverified("outcome_mismatch");
  const severities = severitiesIn(released, read.receipt);
  if (severities === null) return unverified("counts_mismatch");
  return { state: "reviewed", verdict, findings, severities };
}
