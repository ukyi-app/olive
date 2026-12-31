// 작성 작업의 결과를 본체에 줄 상태로 읽는다. 역할이 통과했다고 적은 말은 믿지 않는다: 보관한 묶음, 결과에 실린 영수증, 장부에 고정한 부탁이
// 서로 맞을 때만 changed다. 이름표의 뜻은 src/author/author.md에 있다.
import { readBundle } from "../../author/bundle.ts";
import { allowsCards, type AuthorRequest, targetOf } from "../../author/request.ts";
import { receiptIn } from "../../author/result.ts";
import { readReceipt } from "../../author/verify.ts";
import type { Result } from "../../contract/v1/index.ts";
import { artifactClaim } from "../../transport/artifact.ts";
import type { ArtifactStore } from "./artifact-store.ts";
import { type AuthorNotes, authorNotes } from "./author-notes.ts";
import { CUT_MARK, WITHHELD_SUMMARY } from "./result-release.ts";

// 작성 작업의 끝. 묶음의 바이트, 파일의 내용, 보관한 자리는 싣지 않는다. words는 작성 모델이 쓴 글이고 비밀 검사를 지난 뒤의 글이다.
// 묶음에서 온 글은 author_notes 하나뿐이고, 비밀 검사를 마쳤고 확인하지 않은 설명이라고 표시한 것이다.
export const CHANGE_STATES = ["changed", "no_changes", "needs_input", "failed", "bundle_lost", "unverified", "withheld"] as const;
export type AuthorChange =
  // 검증을 통과한 묶음이 보관돼 있고, 영수증과 부탁의 기준이 그 묶음과 맞다.
  | { readonly state: "changed"; readonly bundle_digest: string; readonly changed_files: number; readonly verification: "passed"; readonly author_notes?: AuthorNotes }
  | { readonly state: "no_changes" }
  | { readonly state: "needs_input"; readonly words: readonly string[] }
  // stage와 reason은 역할이 낸 이름이다(src/author/author.md). 까닭 없이 끝났으면 둘 다 null이다. details는 역할이 덧붙인 것이다(아래 DETAILS).
  | { readonly state: "failed"; readonly stage: string | null; readonly reason: string | null; readonly details: Readonly<Record<string, string>>; readonly words: readonly string[] }
  // 역할은 통과했다고 하는데 그 묶음이 보관돼 있지 않다.
  | { readonly state: "bundle_lost" }
  // 묶음은 있지만 통과했다고 믿을 근거가 맞지 않는다.
  | { readonly state: "unverified"; readonly reason: string }
  // 비밀로 보이는 글이 있어 결과 전체를 막았다. 어떻게 끝났는지도 모른다.
  | { readonly state: "withheld" };

// 본체에 옮기는 이름표. 역할이 내는 path는 저장소의 파일 이름이라 뺀다.
const DETAILS = ["code", "file", "rule", "why", "cleanup"] as const;
const NAME = /^[a-z][a-z0-9_]{0,63}$/;

// released는 비밀 검사를 지난 결과여야 한다. request는 저장한 부탁이고 읽을 수 없게 됐으면 null이다. 보관소를 읽지 못했으면 "unknown"이다.
// cardPaths는 이 감독의 스위치(OLIVE_CARD_PATHS)다.
// withNotes는 본체에 줄 답을 지을 때만 참이다(OLIVE_CHANGE_NOTES). 게시 판정도 이 함수를 부르므로, 고친 내용의 글은 상태를 바꾸지 않는다: 바꾸면 설명 때문에 PR이 막힌다.
export function authorChange(released: Result, runId: string, request: AuthorRequest | null, artifacts: Pick<ArtifactStore, "read">, cardPaths = false, withNotes = false): AuthorChange | "unknown" {
  const { outcome, summary, items, refs } = released;
  if (summary === WITHHELD_SUMMARY) return { state: "withheld" };
  const labelled = (label: string) => items.flatMap(({ text }) => (text.startsWith(`${label}: `) ? [text.slice(label.length + 2)] : []));
  const name = (label: string) => labelled(label).find((text) => NAME.test(text)) ?? null;
  const words = labelled("model");
  if (outcome === "needs_input") return { state: "needs_input", words };
  if (outcome === "failed") {
    const details = Object.fromEntries(DETAILS.flatMap((label) => labelled(label).slice(0, 1).map((text) => [label, text])));
    return { state: "failed", stage: name("stage"), reason: name("reason"), details, words };
  }
  if (name("reason") === "no_changes") return { state: "no_changes" };

  const unverified = (reason: string): AuthorChange => ({ state: "unverified", reason });
  // 상한에 맞추느라 참조나 항목을 뺀 결과다. 빠진 것이 묶음 참조일 수 있어 잃은 묶음과 가른다.
  if (summary.endsWith(CUT_MARK)) return unverified("result_cut");
  const receipt = receiptIn(released);
  if (receipt === null) return unverified("receipt_missing");
  const claim = artifactClaim(refs);
  if (claim === null || claim === "invalid") return { state: "bundle_lost" };
  const stored = artifacts.read(runId, claim.digest);
  if (stored.status !== "ok") return stored.status === "unknown" ? "unknown" : { state: "bundle_lost" };
  const target = request === null ? null : targetOf(request.repository);
  if (request === null || target === null) return unverified("request_unreadable");
  const bundle = readBundle(stored.bytes, [], target.id, allowsCards(cardPaths, request));
  if (!bundle.ok) return unverified("bundle_rejected");
  const { head } = bundle;
  const read = readReceipt(receipt, stored.bytes, head);
  if (!read.ok) return unverified(read.reason);
  if (read.receipt.outcome !== "passed") return unverified("receipt_not_passed");
  if (head.base_commit !== request.base_commit || head.base_tree !== request.base_tree) return unverified("other_base");
  return { state: "changed", bundle_digest: read.receipt.bundle_digest, changed_files: head.entries.length, verification: "passed", ...(withNotes ? { author_notes: authorNotes(head) } : {}) };
}
