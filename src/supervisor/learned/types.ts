// 배운 문장의 꼴과 상한. 줄의 꼴과 상태는 장부의 것이고(ledger/learned.ts) 이 폴더의 파일은 여기서만 가져다 쓴다.
import type { Ledger } from "../../ledger/index.ts";
import type { AssignLoopPolicy } from "../dispatch/assign-loop.ts";
import type { Random } from "../dispatch/ports.ts";
import type { SourceReader } from "../frontdoor/sources.ts";
import { createHash } from "node:crypto";
import type { Knowledge } from "../knowledge/knowledge.ts";
import type { PeekableClock } from "../runtime/shared-clock.ts";
import type { LearnedFiles } from "./files.ts";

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

// 병합된 배운 글의 경로. 줄마다 끝에 문장의 번호가 있다.
export const LEARNED_PAGE = "lessons/learned.md";

// 문장의 글자(코드 포인트) 수.
export const LEARN_SENTENCE_CHARS = 200;
// 그 문장의 UTF-8 바이트 상한.
export const LEARN_SENTENCE_BYTES = LEARN_SENTENCE_CHARS * 4;
// 세션에 보이는 날짜. 늘 한국 날짜다.
export const koreanDay = (at: number): string => new Date(at + 9 * 3_600_000).toISOString().slice(0, 10);
// 지식 글에 단 표시(replacesDigest). 세션의 판에 든 글의 것이다. 표시를 다는 쪽과 걸렸는지 보는 쪽이 다른 바이트를 재면 옛 글이 가려지지 않는다.
export const pageDigest = (text: string): string => createHash("sha256").update(text).digest("hex");

// 현관이 묻는 배운 문장 묶음의 조각 하나(bundle_digest는 묶음 전체의 SHA-256), 또는 지금은 내주지 않는다는 답.
export type LearnedPiece =
  | { readonly state: "chunk"; readonly bundle_digest: string; readonly chunk_b64url: string }
  | { readonly state: "unavailable"; readonly reason: "held" };

// 조립이 부품에 넘기는 것.
export interface LearnedPorts {
  readonly ledger: Ledger;
  readonly files: LearnedFiles;
  readonly originOf: AssignLoopPolicy["originOf"];
  // 하한을 올리지 않는 읽기만 쓴다(memory/search-memory.ts와 같은 까닭).
  readonly clock: Pick<PeekableClock, "peek">;
  readonly monoNow: () => number;
  readonly setTimer: (ms: number, fire: () => void) => () => void;
  readonly random: Random;
  // 아래 둘은 조립의 뒤에서 생긴다. 부를 때마다 묻고, 없으면 null이다(실제 현관이나 세션 정책이 없는 감독).
  readonly source: () => SourceReader | null;
  readonly knowledge: () => Knowledge | null;
  // 문장의 글을 싣지 않는다.
  readonly log: (event: string, fields: Readonly<Record<string, string | number | boolean | null>>) => void;
}

// 그 실행의 세션에 내준 문장을 적는다.
export type ServeLearned = (runId: string, noteIds: readonly string[]) => void;
