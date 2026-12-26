// 자체 리뷰의 결과를 본체에 줄 상태로 읽는다. 결과에 적힌 판정은 믿지 않는다: 영수증이 부탁이 가리킨 그 묶음의 것일 때만 판정이다.
// 이름표의 뜻은 src/reviewer/role.md에 있다.
import { readBundle } from "../../author/bundle.ts";
import { foldPath } from "../../author/paths.ts";
import { targetOf } from "../../author/request.ts";
import { receiptIn } from "../../author/result.ts";
import type { Result } from "../../contract/v1/index.ts";
import type { ReviewRequest } from "../../reviewer/request.ts";
import { type Receipt, readReceipt } from "../../reviewer/review.ts";
import { scanText, withoutInvisible } from "../../secret-scan/scan.ts";
import type { ArtifactStore } from "./artifact-store.ts";
import { CUT_MARK, WITHHELD_SUMMARY } from "./result-release.ts";

export const REVIEW_STATES = ["reviewed", "failed", "bundle_lost", "unverified", "withheld"] as const;
export type ReviewOutcome =
  // 통과는 verdict가 pass인 것 하나뿐이다. findings는 지적 전체의 수, titles는 "P1 제목" 꼴이고 리뷰 모델이 쓴 글이다. left_out은 제목을 싣지 않은 지적의 수다.
  | { readonly state: "reviewed"; readonly verdict: Receipt["verdict"]; readonly findings: number; readonly titles: readonly string[]; readonly left_out: number }
  // 리뷰하지 못했다. stage와 reason은 역할이 낸 이름이고 없으면 null이다.
  | { readonly state: "failed"; readonly stage: string | null; readonly reason: string | null }
  // 영수증이 가리키는지 견줄 묶음이 보관소에 없다.
  | { readonly state: "bundle_lost" }
  // 끝까지 돌았지만 판정으로 믿을 근거가 맞지 않는다.
  | { readonly state: "unverified"; readonly reason: string }
  // 비밀로 보이는 글이 있어 결과 전체를 막았다.
  | { readonly state: "withheld" };

const NAME = /^[a-z][a-z0-9_]{0,63}$/;
// 요금제의 이름을 붙인 까닭(src/reviewer/codex-config.ts의 PlanProblem). 본체에는 앞의 이름만 준다.
const PLAN = /^plan_unsupported:[a-z0-9_]{1,63}$/;
// "finding 1/3: P1 file 2 new 10-12 | 제목". 파일의 번호와 줄은 본체가 풀 수 없어 옮기지 않는다.
const FINDING = /^finding \d+\/\d+: (P[0-3]) [^|]*\| (.+)$/s;

// 변경한 파일의 이름이 든 제목을 뺀다. 경로에는 마지막 이름이 들어 있어 그것만 찾는다. 낱말의 경계는 보지 않으므로 이름이 짧으면 더 많이 빠진다.
function withoutFileNames(titles: readonly (readonly [severity: string, title: string])[], paths: readonly string[]): readonly string[] {
  const names = paths.map((path) => foldPath(path.slice(path.lastIndexOf("/") + 1)));
  const kept = titles.filter(([, title]) => {
    const folded = foldPath(withoutInvisible(title));
    return !names.some((name) => folded.includes(name));
  });
  // 사이의 제목이 빠지면 떨어져 있던 두 조각이 이어져 비밀의 꼴이 될 수 있다. 어느 것 때문인지 가를 수 없어 모두 뺀다.
  const texts = kept.map(([, title]) => title);
  if (![texts.join("\n"), texts.join("")].every((text) => scanText(text).verdict === "clean")) return [];
  return kept.map(([severity, title]) => `${severity} ${title}`);
}

// released는 비밀 검사를 지난 결과여야 한다. authorRunId는 부탁의 키가 가리키는 작성 실행이다. 보관소를 읽지 못했으면 "unknown"이다.
export function reviewOutcome(released: Result, authorRunId: string, request: ReviewRequest | null, artifacts: Pick<ArtifactStore, "read">): ReviewOutcome | "unknown" {
  const { summary, items } = released;
  if (summary === WITHHELD_SUMMARY) return { state: "withheld" };
  const unverified = (reason: string): ReviewOutcome => ({ state: "unverified", reason });
  const receipt = receiptIn(released);
  if (receipt === null) {
    // 상한에 맞추느라 항목을 뺀 결과다. 빠진 것이 영수증일 수 있어 리뷰하지 못한 것과 가른다.
    if (summary.endsWith(CUT_MARK)) return unverified("result_cut");
    if (released.outcome !== "failed") return unverified("receipt_missing");
    const name = (label: string) => items.map(({ text }) => (text.startsWith(`${label}: `) ? text.slice(label.length + 2) : "")).map((text) => (PLAN.test(text) ? "plan_unsupported" : text)).find((text) => NAME.test(text)) ?? null;
    return { state: "failed", stage: name("stage"), reason: name("reason") };
  }
  const target = request === null ? null : targetOf(request.repository);
  if (request === null || target === null) return unverified("request_unreadable");
  const stored = artifacts.read(authorRunId, request.bundle_digest);
  if (stored.status !== "ok") return stored.status === "unknown" ? "unknown" : { state: "bundle_lost" };
  const bundle = readBundle(stored.bytes, [], target.id);
  if (!bundle.ok) return unverified("bundle_rejected");
  const read = readReceipt(receipt, stored.bytes, bundle.head);
  if (!read.ok) return unverified(read.reason);
  const { verdict, findings } = read.receipt;
  // 영수증의 끝과 실행의 끝이 다르면 어느 쪽이 맞는지 모른다. 끝은 셋이라 failed인지만 견주면 needs_input이 통과로 읽힌다.
  if (released.outcome !== (verdict === "cannot_review" ? "failed" : "completed")) return unverified("outcome_mismatch");
  const found = items.flatMap(({ text }) => {
    const parts = FINDING.exec(text);
    return parts === null ? [] : [[parts[1]!, parts[2]!] as const];
  });
  const titles = withoutFileNames(found, bundle.head.entries.map(({ path }) => path));
  return { state: "reviewed", verdict, findings, titles, left_out: Math.max(0, findings - titles.length) };
}
