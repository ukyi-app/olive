// 배운 문장 묶음: 현관이 감독에게, 관리자에게서 배운 문장 가운데 아직 병합되지 않은 것을 묻고 감독이 조각 하나로 답한다.
// 묻기의 rejected는 조회인데도 감독의 장부를 바꾼다. 쓰지 않는 쪽으로 닫기만 하고 여러 번 받아도 결과가 같아, 작업 ID와 영수증을 두지 않는다.
// 조각의 digest를 대조하고 묶음의 글을 해석하는 것은 부르는 쪽의 일이다. 표와 묶음의 바이트 모양은 v2.md "배운 문장 조회".
import type { Bundle, ExchangeSpec } from "./actions.ts";
import { LEARNED_ASK_MAX, LEARNED_MAX_BYTES, LEARNED_REJECTED_MAX } from "./limits.ts";
import { isPlainObject, literal, object, oneOf, type Parser, SchemaError, sha256, uuid } from "./schema.ts";

// rejected: 관리자가 병합하지 않고 닫은 PR의 문장 가운데 main에 없는 번호. ask: 현관이 지워야 하는지 알고 싶은 문장의 번호이고 읽기만 한다.
export interface LearnedFetch {
  rejected: string[];
  ask: string[];
}

// held: 사본에서 되살린 장부의 대조가 끝나지 않아 지금은 줄 수 없다. 그 밖의 까닭은 답하지 않는 것(모름)이라 싣는 이름이 없다.
export type LearnedPiece = { state: "chunk"; bundle_digest: string; chunk_b64url: string } | { state: "unavailable"; reason: "held" };

export interface LearnedChunkReply {
  in_reply_to: string;
  piece: LearnedPiece;
}

// 조각의 바이트가 담는 묶음. 이 모듈은 해석하지 않고, 짓는 쪽과 읽는 쪽이 v2.md의 표로 저마다 본다.
export interface LearnedNote {
  note_id: string;
  input_job_ids: string[];
  said_at: number;
  expires_at: number;
  kind: "fact" | "rule" | "preference" | "cause";
  grade: "said" | "arranged";
  replaces: string | null;
  sentence: string;
}
export interface LearnedBundle {
  v: 1;
  ledger: string;
  notes: LearnedNote[];
  erase: string[];
}

// 오름차순이고 거듭되지 않는 번호의 목록. 같은 물음은 늘 같은 본문이다. 소문자 UUID는 모두 같은 길이의 ASCII라 글자의 비교가 곧 차례다.
const noteIds =
  (max: number): Parser<string[]> =>
  (value, path) => {
    if (!Array.isArray(value) || value.length > max) throw new SchemaError("malformed", path);
    const ids: string[] = [];
    for (let at = 0; at < value.length; at++) {
      const noteId = uuid(value[at], `${path}[${at}]`);
      if (at > 0 && !(ids[at - 1]! < noteId)) throw new SchemaError("malformed", `${path}[${at}]`);
      ids.push(noteId);
    }
    return ids;
  };

const B64URL = /^[A-Za-z0-9_-]+$/;
const MAX_CHUNK_CHARS = Math.ceil((LEARNED_MAX_BYTES * 4) / 3);

// 묶음 바이트의 base64url(패딩 없음). 길이를 먼저 보아 틀을 넘는 문자열은 풀지 않고, 다시 써서 같은 표기만 받는다.
const chunkData: Parser<string> = (value, path) => {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_CHUNK_CHARS || !B64URL.test(value)) throw new SchemaError("malformed", path);
  const bytes = Buffer.from(value, "base64url");
  if (bytes.length === 0 || bytes.length > LEARNED_MAX_BYTES || bytes.toString("base64url") !== value) throw new SchemaError("malformed", path);
  return value;
};

const parseFetch: Parser<LearnedFetch> = object({ rejected: noteIds(LEARNED_REJECTED_MAX), ask: noteIds(LEARNED_ASK_MAX) });
const parseChunkPiece = object({ state: literal("chunk"), bundle_digest: sha256, chunk_b64url: chunkData });
const parseUnavailable = object({ state: literal("unavailable"), reason: oneOf(["held"]) });
const parsePiece: Parser<LearnedPiece> = (value, path) => {
  if (!isPlainObject(value)) throw new SchemaError("malformed", path);
  if (value.state === "unavailable") return parseUnavailable(value, path);
  if (value.state === "chunk") return parseChunkPiece(value, path);
  throw new SchemaError("malformed", `${path}.state`);
};
const parseChunk: Parser<LearnedChunkReply> = object({ in_reply_to: uuid, piece: parsePiece });

const learnedFetch: ExchangeSpec = {
  class: "query",
  from: ["front-door"],
  duringClosedIntake: true,
  duringPolicyMismatch: false,
  parse: (body) => parseFetch(body, "body"),
};
// 답이 묶음 하나의 전부라 이어 붙일 위치가 없다. 그래서 물은 본문을 되풀이하지 않고 기다리는 요청만 가리킨다.
const learnedChunk: ExchangeSpec = {
  class: "query",
  from: ["supervisor"],
  duringClosedIntake: true,
  duringPolicyMismatch: false,
  parse: (body) => parseChunk(body, "body"),
  answers: (awaitedAction) => awaitedAction === "learned_fetch",
};

// 이 묶음의 본문이 가질 수 있는 칸 이름 전부. 금지 이름과 부딪히지 않는다는 것을 시험이 본다.
export const LEARNED_FIELD_NAMES = ["rejected", "ask", "in_reply_to", "piece", "state", "bundle_digest", "chunk_b64url", "reason"] as const;

export const LEARNED_BUNDLE: Bundle = {
  name: "learned",
  actions: {
    learned_fetch: learnedFetch,
    learned_chunk: learnedChunk,
  },
};
