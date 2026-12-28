// 자체 리뷰 부탁의 꼴. 부탁을 짓는 감독과 읽는 역할 프로그램이 함께 가져온다. 칸의 뜻은 role.md의 "부탁"에 있다.
import { GIT_SHA } from "../author/git-object.ts";
import type { CardPaths } from "../author/request.ts";
import { QUESTION_MAX_BYTES } from "../diagnosis/settings.ts";
import { decodeJson, fieldsOf, matching, oneOf, pickOf, type Rejected, settle, type ShapeReason, stringOf } from "../reader/strict.ts";
import { scanText } from "../secret-scan/scan.ts";
import { REQUEST_MAX_CHARS } from "./instructions.ts";

export const REQUEST_FORMAT = "olive-review-request/v1";
// self_review: 작성 역할이 만든, 아직 게시하지 않은 묶음을 본다. pull_review: 공개 PR을 두 커밋으로 본다(pull-request.ts).
export type RequestKind = "self_review" | "pull_review";
export type RequestReason = ShapeReason | "kind_unknown";
const REQUEST_FIELDS = ["format", "kind", "repository", "base_commit", "base_tree", "bundle_digest", "request"] as const;

// card_paths는 작성의 부탁에 실린 표시를 그대로 옮긴 것이다.
export interface ReviewRequest extends CardPaths {
  // "소유 계정/저장소".
  readonly repository: string;
  readonly base_commit: string;
  readonly base_tree: string;
  readonly bundle_digest: string;
  // 사람이 부탁한 말.
  readonly request: string;
}

// 부탁의 칸. kind가 아닌 다른 종류면 kind_unknown이다. optional은 없어도 되는 칸이다.
export function fieldsOfKind<const N extends string, const O extends string = never>(input: Uint8Array, kind: RequestKind, names: readonly N[], refuse: (reason: RequestReason) => never, optional: readonly O[] = []): Readonly<Record<N, unknown> & Partial<Record<O, unknown>>> {
  const value = decodeJson(input, QUESTION_MAX_BYTES);
  // 다른 종류의 부탁은 칸도 다르다. 칸을 세기 전에 가른다.
  const given = pickOf(value, ["format", "kind"]);
  oneOf(given.format, [REQUEST_FORMAT]);
  if (typeof given.kind === "string" && given.kind !== kind) return refuse("kind_unknown");
  const fields = fieldsOf(value, [...names, ...optional.filter((name) => Object.hasOwn(given, name))]);
  oneOf(given.kind, [kind]);
  return fields;
}

export function readReviewRequest(input: Uint8Array): ({ readonly ok: true } & ReviewRequest) | Rejected<RequestReason> {
  return settle((refuse: (reason: RequestReason) => never) => {
    const fields = fieldsOfKind(input, "self_review", REQUEST_FIELDS, refuse, ["card_paths"]);
    const request = stringOf(fields.request);
    // makeMaterial도 거절하지만 그때는 원본을 이미 받은 뒤다.
    if (!request.isWellFormed() || request.trim() === "" || request.length > REQUEST_MAX_CHARS) return refuse("shape");
    return {
      repository: matching(fields.repository, /^[\x21-\x7e]{1,140}$/),
      base_commit: matching(fields.base_commit, GIT_SHA),
      base_tree: matching(fields.base_tree, GIT_SHA),
      bundle_digest: matching(fields.bundle_digest, /^[0-9a-f]{64}$/),
      request,
      ...(fields.card_paths === undefined ? {} : { card_paths: oneOf(fields.card_paths, ["on"]) }),
    };
  });
}

// 부탁의 글. 긴 부탁은 앞에서부터 상한까지만 싣는다. unreadable은 역할 프로그램이 읽지 못할 글이다.
export function reviewRequestText({ repository, base_commit, base_tree, bundle_digest, request, card_paths }: ReviewRequest): { readonly ok: true; readonly text: string } | { readonly ok: false; readonly reason: "secret_in_request" | "unreadable" } {
  // 자르기 전의 글을 본다. 자른 뒤에는 비밀을 알아볼 단서(주소의 @)가 잘려 나가고 값만 남을 수 있어, 역할 프로그램의 검사(outgoing.ts)도 놓친다.
  if (scanText(request).verdict !== "clean") return { ok: false, reason: "secret_in_request" };
  // 상한에서 자르면 두 칸짜리 글자가 갈라질 수 있어, 갈라진 앞쪽을 뺀다.
  const cut = request.slice(0, REQUEST_MAX_CHARS).replace(/[\ud800-\udbff]$/, "");
  const text = JSON.stringify({ format: REQUEST_FORMAT, kind: "self_review", repository, base_commit, base_tree, bundle_digest, request: cut, ...(card_paths === undefined ? {} : { card_paths }) });
  return readReviewRequest(new TextEncoder().encode(text)).ok ? { ok: true, text } : { ok: false, reason: "unreadable" };
}
