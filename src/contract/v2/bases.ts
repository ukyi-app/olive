// 저장소 기준 묶음: 감독이 작성 작업의 기준(커밋과 그 트리)을 현관에 묻고, 현관이 GitHub에서 읽어 답한다. 모델이나 작업자가 기준을
// 정하지 못하게 하는 자리라, 묻기에는 저장소 이름 하나만 있다. 어느 브랜치의 끝인지는 현관이 정한다(그 저장소의 기본 브랜치).
// 표는 v2.md "저장소 기준 조회".
import type { Awaited, Bundle, ExchangeSpec } from "./actions.ts";
import { int, isPlainObject, literal, object, oneOf, type Parser, pattern, SchemaError, uuid } from "./schema.ts";

// "소유 계정/저장소". 원본을 받는 쪽(src/github/get.ts의 REPOSITORY)과 같은 꼴이어야 한다: 여기서만 받는 이름은 압축본을 받을 때 거절된다.
// 계약은 다른 모듈을 import하지 않아 따로 적고, 같은지는 시험이 본다(test/contract/v2/bases.test.ts).
export const BASE_REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;
// 커밋과 트리의 Git 객체 이름(SHA-1).
export const BASE_OBJECT = /^[0-9a-f]{40}$/;

// repository_not_allowed: 현관의 정책이 이 저장소를 허용하지 않는다. not_configured: 읽을 기능이 꺼졌다. read_failed: GitHub의 오류나
// 한도, 규칙과 다른 응답이고 다시 물어도 된다. 오류의 원문·주소·상태 코드를 싣는 칸은 없다.
export const BASE_UNAVAILABLE_REASONS = ["repository_not_allowed", "not_configured", "read_failed"] as const;
export type BaseUnavailableReason = (typeof BASE_UNAVAILABLE_REASONS)[number];

export interface BaseLookup {
  repository: string;
}

export type RepositoryBase =
  | { state: "pinned"; repository_id: number; commit: string; tree: string }
  | { state: "unavailable"; reason: BaseUnavailableReason };

export interface BaseReply extends BaseLookup {
  in_reply_to: string;
  base: RepositoryBase;
}

const repository = pattern(BASE_REPOSITORY);
const parseLookup = object({ repository });
const parsePinned = object({ state: literal("pinned"), repository_id: int(1), commit: pattern(BASE_OBJECT), tree: pattern(BASE_OBJECT) });
const parseUnavailable = object({ state: literal("unavailable"), reason: oneOf(BASE_UNAVAILABLE_REASONS) });
const base: Parser<RepositoryBase> = (value, path) => {
  if (!isPlainObject(value)) throw new SchemaError("malformed", path);
  if (value.state === "pinned") return parsePinned(value, path);
  if (value.state === "unavailable") return parseUnavailable(value, path);
  throw new SchemaError("malformed", `${path}.state`);
};
const parseReply = object({ in_reply_to: uuid, repository, base });

// 답은 물은 저장소를 글자까지 되풀이해야 한다. 물은 본문을 보관하지 않은 기다림에는 어떤 답도 맞지 않는다: 다른 저장소의 커밋이 이
// 저장소의 기준으로 읽히지 않게 한다.
const sameRepository = (body: unknown, awaited: Awaited): boolean => isPlainObject(awaited.body) && awaited.body.repository === (body as BaseReply).repository;

const baseLookup: ExchangeSpec = {
  class: "query",
  from: ["supervisor"],
  duringClosedIntake: true,
  duringPolicyMismatch: false,
  parse: (body) => parseLookup(body, "body"),
};
const baseReply: ExchangeSpec = {
  class: "query",
  from: ["front-door"],
  duringClosedIntake: true,
  duringPolicyMismatch: false,
  parse: (body) => parseReply(body, "body"),
  answers: (awaitedAction) => awaitedAction === "base_lookup",
  matches: sameRepository,
};

// 이 묶음의 본문이 가질 수 있는 칸 이름 전부. 금지 이름과 부딪히지 않는다는 것을 시험이 본다.
export const BASE_FIELD_NAMES: readonly string[] = Object.freeze(["repository", "in_reply_to", "base", "state", "repository_id", "commit", "tree", "reason"]);

export const BASE_BUNDLE: Bundle = {
  name: "bases",
  actions: {
    base_lookup: baseLookup,
    base_reply: baseReply,
  },
};
