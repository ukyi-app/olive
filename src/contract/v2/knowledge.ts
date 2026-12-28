// 지식 글 묶음: 감독이 관리자가 병합한 지식 글의 묶음(커밋 하나의 글 전부)을 현관에 묻고, 현관이 GitHub에서 읽어 조각으로 답한다.
// 감독이나 모델이 병합 전의 글을 가리키지 못하게, 묻기에는 앞 답에서 받은 커밋과 위치만 있다. 저장소와 브랜치는 현관이 정한다.
// 받은 조각을 이어 붙여 digest를 대조하고 글을 해석하는 것은 부르는 쪽의 일이다. 표와 묶음의 바이트 모양은 v2.md "지식 글 조회".
import type { Awaited, Bundle, ExchangeSpec } from "./actions.ts";
import { BASE_OBJECT } from "./bases.ts";
import { KNOWLEDGE_CHUNK_MAX_BYTES, KNOWLEDGE_MAX_BYTES } from "./limits.ts";
import { int, isPlainObject, literal, object, oneOf, type Parser, pattern, SchemaError, sha256, uuid } from "./schema.ts";

// not_configured: 현관에서 이 조회가 꺼졌다. read_failed: GitHub의 오류나 한도, 규칙과 다른 응답이고 다시 물어도 된다. too_large: 글의
// 수나 합계가 상한을 넘는다. changed: 물은 커밋의 묶음을 현관이 더 쥐고 있지 않다(처음부터 다시 묻는다). 오류의 원문·주소·상태 코드를
// 싣는 칸은 없다.
export const KNOWLEDGE_UNAVAILABLE_REASONS = ["not_configured", "read_failed", "too_large", "changed"] as const;
export type KnowledgeUnavailableReason = (typeof KNOWLEDGE_UNAVAILABLE_REASONS)[number];

// commit은 첫 묻기에서 null이고(위치는 0), 그다음은 첫 답의 piece.commit이다. 현관은 이 값을 자기가 쥔 묶음과 견주기만 한다.
export interface KnowledgeFetch {
  commit: string | null;
  offset: number;
}

// bundle_digest는 묶음 전체 바이트의 SHA-256이다. 끝 표시는 offset + 길이 === total 하나다.
export type KnowledgePiece =
  | { state: "chunk"; commit: string; bundle_digest: string; total: number; chunk_b64url: string }
  | { state: "unavailable"; reason: KnowledgeUnavailableReason };

export interface KnowledgeChunkReply {
  in_reply_to: string;
  asked_commit: string | null;
  offset: number;
  piece: KnowledgePiece;
}

const commit = pattern(BASE_OBJECT);
const askedCommit: Parser<string | null> = (value, path) => (value === null ? null : commit(value, path));
const offset = int(0, KNOWLEDGE_MAX_BYTES - 1);
const B64URL = /^[A-Za-z0-9_-]+$/;
const MAX_CHUNK_CHARS = Math.ceil((KNOWLEDGE_CHUNK_MAX_BYTES * 4) / 3);

// 조각 바이트의 base64url(패딩 없음). 길이를 먼저 보아 틀을 넘는 문자열은 풀지 않고, 다시 써서 같은 표기만 받는다.
const chunkData: Parser<string> = (value, path) => {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_CHUNK_CHARS || !B64URL.test(value)) throw new SchemaError("malformed", path);
  const bytes = Buffer.from(value, "base64url");
  if (bytes.length === 0 || bytes.length > KNOWLEDGE_CHUNK_MAX_BYTES || bytes.toString("base64url") !== value) throw new SchemaError("malformed", path);
  return value;
};

const parseFetchShape = object({ commit: askedCommit, offset });
const parseReplyShape = object({ in_reply_to: uuid, asked_commit: askedCommit, offset, piece: (value: unknown) => value });
const parseChunkPiece = object({ state: literal("chunk"), commit, bundle_digest: sha256, total: int(1, KNOWLEDGE_MAX_BYTES), chunk_b64url: chunkData });
const parseUnavailable = object({ state: literal("unavailable"), reason: oneOf(KNOWLEDGE_UNAVAILABLE_REASONS) });

// 커밋을 고르지 않은 채 가운데부터 물으면 조각마다 다른 커밋의 글이 올 수 있다. 그래서 커밋 없는 묻기는 처음(0)뿐이다.
function firstAtZero(asked: string | null, at: number, path: string): void {
  if (asked === null && at !== 0) throw new SchemaError("malformed", `${path}.offset`);
}

function parseFetch(body: unknown, path: string): KnowledgeFetch {
  const parsed = parseFetchShape(body, path);
  firstAtZero(parsed.commit, parsed.offset, path);
  return parsed;
}

// 끝에 못 미치는 조각은 KNOWLEDGE_CHUNK_MAX_BYTES를 꽉 채워야 한다: 덜 찬 조각이 끝이 아니라고 하면 다음 위치를 정할 수 없다.
function parseChunk(body: unknown, path: string): KnowledgeChunkReply {
  const parsed = parseReplyShape(body, path);
  firstAtZero(parsed.asked_commit, parsed.offset, path);
  const raw = parsed.piece;
  if (!isPlainObject(raw)) throw new SchemaError("malformed", `${path}.piece`);
  if (raw.state === "unavailable") return { ...parsed, piece: parseUnavailable(raw, `${path}.piece`) };
  if (raw.state !== "chunk") throw new SchemaError("malformed", `${path}.piece.state`);
  const piece = parseChunkPiece(raw, `${path}.piece`);
  // 물은 커밋이 있으면 조각도 그 커밋의 것이어야 한다: 두 커밋의 글이 한 묶음으로 이어지지 않게.
  if (parsed.asked_commit !== null && piece.commit !== parsed.asked_commit) throw new SchemaError("malformed", `${path}.piece.commit`);
  const end = parsed.offset + Buffer.from(piece.chunk_b64url, "base64url").length;
  if (end > piece.total) throw new SchemaError("malformed", `${path}.piece.total`);
  if (end < piece.total && end - parsed.offset !== KNOWLEDGE_CHUNK_MAX_BYTES) throw new SchemaError("malformed", `${path}.piece.chunk_b64url`);
  return { ...parsed, piece };
}

// 답은 물은 커밋(첫 묻기면 null)과 위치를 그대로 되풀이해야 한다. 물은 본문을 보관하지 않은 기다림에는 어떤 답도 맞지 않는다: 다른
// 위치의 조각이나 다른 묻기의 "줄 수 없음"이 이 묻기의 답으로 읽히지 않게 한다.
const sameFetch = (body: unknown, awaited: Awaited): boolean => {
  const reply = body as KnowledgeChunkReply;
  return isPlainObject(awaited.body) && awaited.body.commit === reply.asked_commit && awaited.body.offset === reply.offset;
};

const knowledgeFetch: ExchangeSpec = {
  class: "query",
  from: ["supervisor"],
  duringClosedIntake: true,
  duringPolicyMismatch: false,
  parse: (body) => parseFetch(body, "body"),
};
const knowledgeChunk: ExchangeSpec = {
  class: "query",
  from: ["front-door"],
  duringClosedIntake: true,
  duringPolicyMismatch: false,
  parse: (body) => parseChunk(body, "body"),
  answers: (awaitedAction) => awaitedAction === "knowledge_fetch",
  matches: sameFetch,
};

// 이 묶음의 본문이 가질 수 있는 칸 이름 전부. 금지 이름과 부딪히지 않는다는 것을 시험이 본다.
export const KNOWLEDGE_FIELD_NAMES: readonly string[] = Object.freeze(["commit", "offset", "in_reply_to", "asked_commit", "piece", "state", "bundle_digest", "total", "chunk_b64url", "reason"]);

export const KNOWLEDGE_BUNDLE: Bundle = {
  name: "knowledge",
  actions: {
    knowledge_fetch: knowledgeFetch,
    knowledge_chunk: knowledgeChunk,
  },
};
