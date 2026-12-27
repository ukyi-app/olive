// 리뷰할 공개 PR의 고정 커밋을 현관에 묻는다. PR 리뷰의 접수가 부른다. 두 커밋과 트리는 현관이 GitHub에서 읽은 것만 쓴다: 모델이나 작업자가 낸 커밋을
// 받는 인자를 두지 않는다. 어느 저장소를 리뷰해도 되는지도 현관이 정한다.
import type { NoAnswerCause, PullUnavailableReason } from "../../contract/v2/index.ts";
import type { PullRequest } from "../../reviewer/pull-request.ts";
import type { FrontDoorLink } from "./link.ts";
import { isSamePull, readNamedPull } from "./named-pull.ts";
import type { RepositoryBaseOptions } from "./repository-base.ts";

// unavailable은 현관이 답한 것이고, unknown은 답을 받지 못한 것이다(끊김, 시간 초과, 이 묻기를 모르는 앞 판의 현관). 둘을 섞지 않는다.
export type PullRequestRead =
  | { readonly kind: "pinned"; readonly request: PullRequest }
  | { readonly kind: "unavailable"; readonly reason: PullUnavailableReason }
  | { readonly kind: "unknown"; readonly cause: NoAnswerCause | "source_unread" };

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

// 관리자의 말이 이 PR 하나만 가리키는가. source는 검사를 지난 입력 자료(isInputContent)다. 옮겨 온 글(quoted)과 기록(record)은 보지 않는다: 남이
// 쓴 글의 링크가 리뷰할 PR을 정하게 된다. 저장소 없이 번호만 적은 말은 어느 PR인지 정하지 못한 것이다.
export function namesPull(source: Uint8Array, repository: string, number: number): boolean {
  const { request } = JSON.parse(new TextDecoder().decode(source)) as { readonly request: string };
  const named = readNamedPull(request);
  const [owner = "", repo = ""] = repository.split("/");
  return named.state === "one" && isSamePull(named.pull, { owner, repo, number });
}

export interface AskedPullDeps {
  // 입력 원문 요청기(sources.ts). 원문은 견준 뒤 바로 지운다.
  readonly source: { read(inputJobId: string, options?: { readonly signal?: AbortSignal; readonly deadlineMs?: number }): Promise<{ readonly kind: "complete"; readonly bytes: Uint8Array } | { readonly kind: "unavailable" | "no_source" | "unknown" | "rejected" }> };
  readonly link: Parameters<typeof readPullPin>[0];
  // 경과 시간 시계(ms). 두 묻기가 options.waitMs 하나를 나눠 쓴다.
  readonly elapsed: () => number;
}
export type AskedPullRead = PullRequestRead | { readonly kind: "not_named" };
export type AskedPullOptions = RepositoryBaseOptions & { readonly waitMs: number };

// 그 입력에서 관리자가 말한 PR과 같을 때만 현관에 묻는다. not_named는 관리자의 말이 이 PR 하나를 가리키지 않는다는 뜻이다. 원문을 읽지 못하면
// 견줄 수 없어 묻지 않고 unknown이다.
export async function readAskedPull({ source, link, elapsed }: AskedPullDeps, inputJobId: string, repository: string, number: number, { signal, waitMs }: AskedPullOptions): Promise<AskedPullRead> {
  const from = elapsed();
  const read = await source.read(inputJobId, { signal, deadlineMs: waitMs });
  if (read.kind !== "complete") return { kind: "unknown", cause: "source_unread" };
  let named: boolean;
  try {
    named = namesPull(read.bytes, repository, number);
  } finally {
    read.bytes.fill(0);
  }
  if (!named) return { kind: "not_named" };
  const left = Math.floor(waitMs - (elapsed() - from));
  return left > 0 ? await readPullPin(link, repository, number, { signal, waitMs: left }) : { kind: "unknown", cause: "timeout" };
}
