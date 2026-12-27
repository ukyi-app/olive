// 공개 PR 리뷰 부탁의 꼴. 부탁을 짓는 쪽과 읽는 역할 프로그램이 함께 가져온다. 칸의 뜻은 pull.md의 "부탁"에 있다.
// 글이나 주소를 받는 칸을 더하지 않는다: PR의 제목, 본문, 댓글은 남이 쓴 글이고, 주소가 있으면 남의 글이 고른 곳에서 코드를 받게 된다.
import { digestOf } from "../contract/v1/index.ts";
import { BASE_REPOSITORY } from "../contract/v2/index.ts";
import { matching, positive, type Rejected, settle } from "../reader/strict.ts";
import { fieldsOfKind, REQUEST_FORMAT, type RequestReason } from "./request.ts";

const FIELDS = ["format", "kind", "repository", "repository_id", "number", "base_commit", "base_tree", "head_commit", "head_tree"] as const;
// 0이 마흔 개인 이름은 git에서 "없음"을 뜻한다.
const OBJECT = /^(?!0{40}$)[0-9a-f]{40}$/;

export interface PullRequest {
  // "소유 계정/저장소".
  readonly repository: string;
  // GitHub의 숫자 ID.
  readonly repository_id: number;
  readonly number: number;
  // 차이의 두 끝. 기준은 PR이 갈라져 나온 커밋(merge base)이어야 GitHub가 보이는 차이와 같다.
  readonly base_commit: string;
  readonly base_tree: string;
  readonly head_commit: string;
  readonly head_tree: string;
}

export function readPullRequest(input: Uint8Array): ({ readonly ok: true } & PullRequest) | Rejected<RequestReason> {
  return settle((refuse: (reason: RequestReason) => never) => {
    const fields = fieldsOfKind(input, "pull_review", FIELDS, refuse);
    return {
      repository: matching(fields.repository, BASE_REPOSITORY),
      repository_id: positive(fields.repository_id),
      number: positive(fields.number),
      base_commit: matching(fields.base_commit, OBJECT),
      base_tree: matching(fields.base_tree, OBJECT),
      head_commit: matching(fields.head_commit, OBJECT),
      head_tree: matching(fields.head_tree, OBJECT),
    };
  });
}

const pinOf = ({ repository, repository_id, number, base_commit, base_tree, head_commit, head_tree }: PullRequest) => ({ repository, repository_id, number, base_commit, base_tree, head_commit, head_tree });

// 부탁의 글. readPullRequest가 읽지 못할 부탁은 짓지 않고 null이다.
export function pullRequestText(request: PullRequest): string | null {
  const text = JSON.stringify({ format: REQUEST_FORMAT, kind: "pull_review", ...pinOf(request) });
  return readPullRequest(new TextEncoder().encode(text)).ok ? text : null;
}

// 리뷰한 변경의 이름. 리뷰어가 옮겨 적고 결과에도 실려, 다른 PR이나 다른 커밋의 결과와 가른다.
export const changeDigest = (request: PullRequest): string => digestOf(pinOf(request));
