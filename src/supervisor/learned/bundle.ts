// 현관이 묻는 배운 문장 묶음의 답. undefined면 현관의 그 물음에 답하지 않는다.
import type { LearnedPiece, LearnedPorts } from "./types.ts";

// rejected는 관리자가 병합하지 않고 닫은 문장의 번호다. null이면 답하지 않는다.
export type AnswerLearned = (rejected: readonly string[]) => LearnedPiece | null;

export function createLearnedAnswer(_ports: LearnedPorts): AnswerLearned | undefined {
  return undefined;
}
