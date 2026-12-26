// 입력 원문 묶음(D-232): 감독이 지금 세션에 배정할 입력 하나를 고른 뒤, 그 입력을 접수시킨 현관에 같은 연결로 원문을 묻고,
// 현관이 조각으로 답한다. input_submit에는 계속 참조·원문 digest·만료만 오가고, 원문 바이트(B-F05 입력 자료)가 선로를 지나는 자리는
// source_chunk의 chunk_b64url 하나뿐이다. 감독은 받은 바이트를 메모리에서만 이어 붙이고 그 SHA-256을 장부에 적힌 원문 digest와
// 스스로 대조한다. 어느 입력을 줄지(만료·잊음·같은 대화)는 현관 처리기의 일이다. 표는 v2.md "입력 원문 조회".
import { createHash } from "node:crypto";
import type { Awaited, Bundle, ExchangeSpec } from "./actions.ts";
import { SOURCE_CHUNK_MAX_BYTES, SOURCE_MAX_BYTES, SOURCE_QUOTED_MAX } from "./limits.ts";
import { int, isPlainObject, literal, object, type Parser, SchemaError, sha256, sourceRefId, uuid } from "./schema.ts";

// 원문을 싣는 유일한 칸. 후보 내용 조각과 같은 이름이고 같은 이유로 금지 목록에 넣지 않는다(candidates.ts의 CANDIDATE_CONTENT_FIELD).
export const SOURCE_CONTENT_FIELD = "chunk_b64url";

// input_job_id는 현관이 원래 보낸 input_submit의 job_id, source_ref·source_digest는 그 제출의 source_ref.ref·digest 그대로다.
// 대화 ID·경로·목적지·자격·새 만료를 싣지 않는다: 현관은 input_job_id로 자기 발행 기록을 찾고 나머지 둘은 그 기록과 대조할 뿐이다.
export interface SourceFetch {
  input_job_id: string;
  source_ref: string;
  source_digest: string;
  offset: number;
}

// unavailable: 현관이 이 원문을 주지 않는다(미발행·다른 대화·다른 참조나 지문·삭제·잊음·기한 경과·정지). 이유를 가르지 않는다:
// 가르면 다른 대화의 입력이 있었는지가 샌다. 현관이 근거를 읽지 못했으면 이 값이 아니라 답하지 않는다(감독에는 모름).
export type SourcePiece = { state: "chunk"; total: number; chunk_b64url: string } | { state: "unavailable" };

export interface SourceChunkReply extends SourceFetch {
  in_reply_to: string;
  piece: SourcePiece;
}

// 원문 digest: B-F05 바이트 그대로의 SHA-256(소문자 16진). 다시 직렬화한 바이트로 맞추지 않는다.
export function sourceDigestOf(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

const offset = int(0, SOURCE_MAX_BYTES - 1);
const B64URL = /^[A-Za-z0-9_-]+$/;
const MAX_CHUNK_CHARS = Math.ceil((SOURCE_CHUNK_MAX_BYTES * 4) / 3);

// 조각 바이트의 base64url(패딩 없음). 길이를 먼저 보아 틀을 넘는 문자열은 풀지 않고, 다시 써서 같은 표기만 받는다.
const chunkData: Parser<string> = (value, path) => {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_CHUNK_CHARS || !B64URL.test(value)) throw new SchemaError("malformed", path);
  const bytes = Buffer.from(value, "base64url");
  if (bytes.length === 0 || bytes.length > SOURCE_CHUNK_MAX_BYTES || bytes.toString("base64url") !== value) throw new SchemaError("malformed", path);
  return value;
};

const parseFetch = object({ input_job_id: uuid, source_ref: sourceRefId, source_digest: sha256, offset });
const parseChunkPiece = object({ state: literal("chunk"), total: int(1, SOURCE_MAX_BYTES), chunk_b64url: chunkData });
const parseUnavailable = object({ state: literal("unavailable") });
const parseReplyShape = object({ in_reply_to: uuid, input_job_id: uuid, source_ref: sourceRefId, source_digest: sha256, offset, piece: (value: unknown) => value });

// 끝 표시는 offset + 길이 === total 하나다(따로 last 칸을 두지 않는다: 두 표시가 어긋나는 답을 다룰 일이 없게). 그래서 끝에 못 미치는
// 조각은 SOURCE_CHUNK_MAX_BYTES를 꽉 채워야 한다. 덜 찬 조각이 끝이 아니라고 하면 다음 위치를 정할 수 없다.
function parseSourceChunk(body: unknown, path: string): SourceChunkReply {
  const parsed = parseReplyShape(body, path);
  const raw = parsed.piece;
  if (!isPlainObject(raw)) throw new SchemaError("malformed", `${path}.piece`);
  let piece: SourcePiece;
  if (raw.state === "chunk") {
    const chunk = parseChunkPiece(raw, `${path}.piece`);
    const length = Buffer.from(chunk.chunk_b64url, "base64url").length;
    if (parsed.offset + length > chunk.total) throw new SchemaError("malformed", `${path}.piece.total`);
    if (parsed.offset + length < chunk.total && length !== SOURCE_CHUNK_MAX_BYTES) throw new SchemaError("malformed", `${path}.piece.chunk_b64url`);
    piece = chunk;
  } else if (raw.state === "unavailable") {
    piece = parseUnavailable(raw, `${path}.piece`);
  } else {
    throw new SchemaError("malformed", `${path}.piece.state`);
  }
  return { ...parsed, piece };
}

// 현관 처리기가 답을 만들 때 쓰는 조각: offset부터 SOURCE_CHUNK_MAX_BYTES까지. 경계 밖이면 던진다(답하지 말고 처리기가 가른다).
// 내용 끝 이상이지만 계약 범위 안인 위치는 처리기가 unavailable로 답한다(이 함수는 던진다).
export function sourcePieceOf(content: Uint8Array, at: number): SourcePiece & { state: "chunk" } {
  if (content.length < 1 || content.length > SOURCE_MAX_BYTES) throw new RangeError("원문의 크기가 계약의 경계 밖이다");
  if (!Number.isSafeInteger(at) || at < 0 || at >= content.length) throw new RangeError("조각의 위치가 원문 밖이다");
  const end = Math.min(content.length, at + SOURCE_CHUNK_MAX_BYTES);
  return { state: "chunk", total: content.length, chunk_b64url: Buffer.from(content.subarray(at, end)).toString("base64url") };
}

// 짝 없는 서로게이트. JSON 이스케이프(\ud800)로 오면 UTF-8 검사를 지나고 JSON.stringify가 같은 표기로 되돌려 아래 대조도 지나므로 따로 본다.
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const wellFormed = (value: unknown): value is string => typeof value === "string" && !LONE_SURROGATE.test(value);

const texts = (value: unknown): value is string[] => Array.isArray(value) && value.every(wellFormed);

// B-F05 입력 자료 v1·v2의 엄격한 검사(v2.md "입력·취소·이벤트"의 B-F05와 공통 바이트 규칙). 받은 바이트가 그 규칙으로 한 번 직렬화한
// 꼴과 바이트까지 같을 때만 true다. 해석한 값에서 그 판의 칸만 규칙대로 다시 써서 원바이트와 비교하므로, 모르는 칸·중복 키(JSON.parse가
// 하나로 합친다)·키 순서·공백·비정규 이스케이프·숫자 표기(1.0)·BOM·끝 개행이 모두 다른 바이트가 되어 걸린다. 원문 digest 대조는 이
// 검사보다 먼저 부르는 쪽이 한다.
export function isInputContent(bytes: Uint8Array): boolean {
  if (!(bytes instanceof Uint8Array) || bytes.length < 1 || bytes.length > SOURCE_MAX_BYTES) return false;
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch {
    return false;
  }
  if (!isPlainObject(value)) return false;
  const { v, request, quoted, record } = value;
  if (!wellFormed(request) || !texts(quoted)) return false;
  let known: object;
  let pieces = quoted.length;
  if (v === 1) {
    known = { v, request, quoted };
  } else if (v === 2 && texts(record)) {
    known = { v, request, quoted, record };
    pieces += record.length;
  } else {
    return false;
  }
  if (pieces > SOURCE_QUOTED_MAX) return false;
  const again = new TextEncoder().encode(JSON.stringify(known));
  return again.length === bytes.length && again.every((byte, i) => byte === bytes[i]);
}

// 감독만 묻는다. 효과가 없고 세대를 싣지 않으므로 접수가 닫혀도 봉투는 받는다(조회의 공통 규칙). 다만 닫힌 접수에서 현관 처리기는
// 원문을 내주지 않고, 감독은 그 사이 도착한 바이트를 쓰지 않는다. 정책이 어긋난 연결에서는 받지 않는다: 원문은 계약 판이 뜻을 고정한
// 사실이 아니고, 그 연결에서는 원문을 쓸 새 일도 막힌다.
const sourceFetch: ExchangeSpec = {
  class: "query",
  from: ["supervisor"],
  duringClosedIntake: true,
  duringPolicyMismatch: false,
  parse: (body) => parseFetch(body, "body"),
};
// 현관만 답한다. in_reply_to가 이 연결에서 기다리는 source_fetch를 가리켜야 하고, 답의 네 칸(input_job_id·source_ref·source_digest·
// offset)이 그 묻기의 본문(Awaited.body)과 모두 같아야 한다(reply_mismatch). unavailable 답도 같다: 다른 입력·위치를 되풀이한
// unavailable이 이 묻기의 확정된 "줄 수 없음"으로 읽히지 않게.
const sameFetch = (body: unknown, awaited: Awaited): boolean => {
  const reply = body as SourceChunkReply;
  const asked = awaited.body;
  return (
    isPlainObject(asked) &&
    asked.input_job_id === reply.input_job_id &&
    asked.source_ref === reply.source_ref &&
    asked.source_digest === reply.source_digest &&
    asked.offset === reply.offset
  );
};
const sourceChunk: ExchangeSpec = {
  class: "query",
  from: ["front-door"],
  duringClosedIntake: true,
  duringPolicyMismatch: false,
  parse: (body) => parseSourceChunk(body, "body"),
  answers: (awaitedAction) => awaitedAction === "source_fetch",
  matches: sameFetch,
};

// 이 묶음의 본문이 가질 수 있는 칸 이름 전부. 금지 이름과 부딪히지 않는다는 것을 시험이 본다.
export const SOURCE_FIELD_NAMES: readonly string[] = Object.freeze(["input_job_id", "source_ref", "source_digest", "offset", "in_reply_to", "piece", "state", "total", SOURCE_CONTENT_FIELD]);

export const SOURCE_BUNDLE: Bundle = {
  name: "sources",
  actions: {
    source_fetch: sourceFetch,
    source_chunk: sourceChunk,
  },
};
