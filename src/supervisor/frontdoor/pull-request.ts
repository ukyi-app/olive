// 리뷰할 공개 PR의 고정 커밋을 현관에 묻는다. PR 리뷰의 접수가 부른다. 두 커밋과 트리는 현관이 GitHub에서 읽은 것만 쓴다: 모델이나 작업자가 낸 커밋을
// 받는 인자를 두지 않는다. 어느 저장소를 리뷰해도 되는지도 현관이 정한다.
import type { NoAnswerCause, PullUnavailableReason } from "../../contract/v2/index.ts";
import type { PullRequest } from "../../reviewer/pull-request.ts";
import type { FrontDoorLink } from "./link.ts";
import type { RepositoryBaseOptions } from "./repository-base.ts";

// unavailable은 현관이 답한 것이고, unknown은 답을 받지 못한 것이다(끊김, 시간 초과, 이 묻기를 모르는 앞 판의 현관). 둘을 섞지 않는다.
export type PullRequestRead =
  | { readonly kind: "pinned"; readonly request: PullRequest }
  | { readonly kind: "unavailable"; readonly reason: PullUnavailableReason }
  | { readonly kind: "unknown"; readonly cause: NoAnswerCause };

// link는 지금 붙은 현관 연결을 준다(없으면 undefined). 연결마다 새 연결이 생기므로 부를 때마다 고른다. 꼴이 틀린 이름이나 번호는 연결이 던진다.
// 함정: 한 번 물을 때마다 현관이 GitHub를 여러 번 읽는다. 여기서 되풀이해 묻지 않는다.
export async function readPullPin(link: () => Pick<FrontDoorLink, "lookupPullRequest"> | undefined, repository: string, number: number, options: RepositoryBaseOptions = {}): Promise<PullRequestRead> {
  const current = link();
  if (current === undefined) return { kind: "unknown", cause: "disconnected" };
  const outcome = await current.lookupPullRequest(repository, number, options);
  if (!outcome.answered) return { kind: "unknown", cause: outcome.cause };
  const { pull } = outcome;
  if (pull.state === "unavailable") return { kind: "unavailable", reason: pull.reason };
  const { repository_id, base, head } = pull;
  return { kind: "pinned", request: { repository, repository_id, number, base_commit: base.commit, base_tree: base.tree, head_commit: head.commit, head_tree: head.tree } };
}
