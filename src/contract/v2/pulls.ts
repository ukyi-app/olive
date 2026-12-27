// PR 고정 묶음: 감독이 리뷰할 PR의 두 커밋과 그 트리를 현관에 묻고, 현관이 GitHub에서 읽어 답한다. 모델이나 작업자가 커밋을 정하지
// 못하게 하는 자리라, 묻기에는 저장소 이름과 PR 번호만 있다. 제목·본문·작성자·브랜치 이름은 남이 쓴 글이라 실을 칸이 없다.
// 표는 v2.md "PR 고정 조회".
import type { Awaited, Bundle, ExchangeSpec } from "./actions.ts";
import { BASE_OBJECT, BASE_REPOSITORY } from "./bases.ts";
import { int, isPlainObject, literal, object, oneOf, type Parser, pattern, SchemaError, uuid } from "./schema.ts";

// repository_not_allowed: 현관의 정책이 이 저장소의 리뷰를 허용하지 않는다. repository_not_public: 자격 없이는 읽을 수 없는 저장소다.
// not_configured: 현관에서 이 조회나 리뷰 정책이 꺼졌다. pull_not_found: 그 번호의 PR이 없다. pull_closed: 닫혔거나 병합됐다.
// pull_from_fork: 머리가 다른 저장소에 있거나 그 저장소가 지워졌다. pull_changed: 읽는 사이에 PR이 바뀌었다. read_failed: GitHub의
// 오류나 한도, 규칙과 다른 응답이다. 다시 물어도 되는 것은 뒤의 둘이다. 오류의 원문·주소·상태 코드를 싣는 칸은 없다.
export const PULL_UNAVAILABLE_REASONS = [
  "repository_not_allowed",
  "repository_not_public",
  "not_configured",
  "pull_not_found",
  "pull_closed",
  "pull_from_fork",
  "pull_changed",
  "read_failed",
] as const;
export type PullUnavailableReason = (typeof PULL_UNAVAILABLE_REASONS)[number];

export interface PullLookup {
  repository: string;
  number: number;
}

export interface PullCommit {
  commit: string;
  tree: string;
}

// pinned는 열린 PR만 뜻한다. base는 대상 브랜치의 끝이 아니라 두 갈래가 갈라진 커밋(merge base)이다: 끝과 견주면 그 뒤 대상 브랜치에
// 들어간 남의 변경이 거꾸로 섞인다.
export type PinnedPull =
  | { state: "pinned"; repository_id: number; draft: boolean; base: PullCommit; head: PullCommit }
  | { state: "unavailable"; reason: PullUnavailableReason };

export interface PullReply extends PullLookup {
  in_reply_to: string;
  pull: PinnedPull;
}

const repository = pattern(BASE_REPOSITORY);
const number = int(1);
const parseLookup = object({ repository, number });
const flag: Parser<boolean> = (value, path) => {
  if (typeof value !== "boolean") throw new SchemaError("malformed", path);
  return value;
};
const commit = object({ commit: pattern(BASE_OBJECT), tree: pattern(BASE_OBJECT) });
const parsePinned = object({ state: literal("pinned"), repository_id: int(1), draft: flag, base: commit, head: commit });
const parseUnavailable = object({ state: literal("unavailable"), reason: oneOf(PULL_UNAVAILABLE_REASONS) });
const pull: Parser<PinnedPull> = (value, path) => {
  if (!isPlainObject(value)) throw new SchemaError("malformed", path);
  if (value.state === "pinned") return parsePinned(value, path);
  if (value.state === "unavailable") return parseUnavailable(value, path);
  throw new SchemaError("malformed", `${path}.state`);
};
const parseReply = object({ in_reply_to: uuid, repository, number, pull });

// 답은 물은 저장소와 번호를 그대로 되풀이해야 한다. 물은 본문을 보관하지 않은 기다림에는 어떤 답도 맞지 않는다: 다른 PR의 커밋이 이 PR의
// 것으로 읽히지 않게 한다.
const samePull = (body: unknown, awaited: Awaited): boolean => {
  const reply = body as PullReply;
  return isPlainObject(awaited.body) && awaited.body.repository === reply.repository && awaited.body.number === reply.number;
};

const pullLookup: ExchangeSpec = {
  class: "query",
  from: ["supervisor"],
  duringClosedIntake: true,
  duringPolicyMismatch: false,
  parse: (body) => parseLookup(body, "body"),
};
const pullReply: ExchangeSpec = {
  class: "query",
  from: ["front-door"],
  duringClosedIntake: true,
  duringPolicyMismatch: false,
  parse: (body) => parseReply(body, "body"),
  answers: (awaitedAction) => awaitedAction === "pull_lookup",
  matches: samePull,
};

// 이 묶음의 본문이 가질 수 있는 칸 이름 전부. 금지 이름과 부딪히지 않는다는 것을 시험이 본다.
export const PULL_FIELD_NAMES: readonly string[] = Object.freeze([
  "repository",
  "number",
  "in_reply_to",
  "pull",
  "state",
  "repository_id",
  "draft",
  "base",
  "head",
  "commit",
  "tree",
  "reason",
]);

export const PULL_BUNDLE: Bundle = {
  name: "pulls",
  actions: {
    pull_lookup: pullLookup,
    pull_reply: pullReply,
  },
};
