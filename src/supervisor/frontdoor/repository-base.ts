// 저장소의 기준(커밋과 그 커밋의 트리)을 현관에 묻는다. 작성 작업의 배정이 부른다. 두 값은 현관이 GitHub에서 읽은 것만 쓴다: 모델이나
// 작업자가 낸 커밋을 받는 인자를 두지 않는다.
import { BASE_REPOSITORY, type BaseUnavailableReason, type NoAnswerCause } from "../../contract/v2/index.ts";
import type { FrontDoorLink } from "./link.ts";

// unavailable은 현관이 답한 것이고, unknown은 답을 받지 못한 것이다(끊김, 시간 초과, 이 묻기를 모르는 앞 판의 현관). 둘을 섞지 않는다.
// read_failed와 unknown은 다시 물어도 된다.
export type RepositoryBaseRead =
  | { readonly kind: "pinned"; readonly repository: string; readonly repositoryId: number; readonly commit: string; readonly tree: string }
  | { readonly kind: "unavailable"; readonly reason: BaseUnavailableReason }
  | { readonly kind: "unknown"; readonly cause: NoAnswerCause };

export interface RepositoryBaseOptions {
  readonly signal?: AbortSignal;
  // 이 묻기의 상한(밀리초). 연결의 답 기다림(replyWaitMs)보다 길게 기다리지 않는다.
  readonly waitMs?: number;
}

// link는 지금 붙은 현관 연결을 준다(없으면 undefined). 연결마다 새 FrontDoorLink가 생기므로 부를 때마다 고른다.
export async function readRepositoryBase(link: () => FrontDoorLink | undefined, repository: string, options: RepositoryBaseOptions = {}): Promise<RepositoryBaseRead> {
  // GitHub의 저장소 이름이 될 수 없는 글은 어떤 정책도 허용할 수 없다. 묻지 않고 같은 까닭으로 끝낸다.
  if (!BASE_REPOSITORY.test(repository)) return { kind: "unavailable", reason: "repository_not_allowed" };
  const current = link();
  if (current === undefined) return { kind: "unknown", cause: "disconnected" };
  // 이 길을 넘기지 않는 감싸기는 조립의 잘못이다. 모름으로 돌려주면 부르는 쪽이 끝없이 다시 묻는다.
  if (current.lookupRepositoryBase === undefined) throw new TypeError("현관 연결에 lookupRepositoryBase가 없다");
  const outcome = await current.lookupRepositoryBase(repository, options);
  if (!outcome.answered) return { kind: "unknown", cause: outcome.cause };
  const { base } = outcome;
  if (base.state === "unavailable") return { kind: "unavailable", reason: base.reason };
  return { kind: "pinned", repository, repositoryId: base.repository_id, commit: base.commit, tree: base.tree };
}
