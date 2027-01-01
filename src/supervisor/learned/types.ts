// 배운 문장의 꼴과 상한. 줄의 꼴과 상태는 장부의 것이고(ledger/learned.ts) 이 폴더의 파일은 여기서만 가져다 쓴다.
export {
  LEARN_PER_INPUT,
  LEARN_RETENTION_MS,
  LEARN_WAITING_MAX,
  type LearnCause,
  type LearnedEntry,
  type LearnGrade,
  type LearnKind,
  type LearnState,
  stateOf,
} from "../../ledger/index.ts";

// 문장의 글자(코드 포인트) 수.
export const LEARN_SENTENCE_CHARS = 200;
// 그 문장의 UTF-8 바이트 상한.
export const LEARN_SENTENCE_BYTES = LEARN_SENTENCE_CHARS * 4;

// 현관이 묻는 배운 문장 묶음의 조각 하나(bundle_digest는 묶음 전체의 SHA-256), 또는 지금은 내주지 않는다는 답.
export type LearnedPiece =
  | { readonly state: "chunk"; readonly bundle_digest: string; readonly chunk_b64url: string }
  | { readonly state: "unavailable"; readonly reason: "held" };
