// 지난 일 찾기의 범위 knowledge에 배운 문장을 더하는 답과, 병합된 번호의 기억. undefined면 찾기의 답은 배운 문장을 모른다.
import type { Edition } from "../knowledge/knowledge.ts";
import type { LearnedMerged } from "./sweep.ts";
import type { LearnedPorts, ServeLearned } from "./types.ts";

export const WAITING_LABEL = "관리자가 말함, 아직 병합 전";
export const MERGED_LABEL = "관리자가 병합함";
export const DISPUTED_LABEL = "관리자가 다르게 말함(근거로 쓰지 않음)";

export interface FoundLearned {
  readonly label: typeof WAITING_LABEL | typeof MERGED_LABEL;
  readonly note_id: string;
  readonly said_on: string;
  readonly kind: "fact" | "rule";
  readonly replaces: string | null;
  readonly sentence: string;
}
export interface Marked {
  readonly target: string;
  readonly by: string;
  readonly said_on: string;
}
export interface LearnedView {
  readonly learned: readonly FoundLearned[];
  readonly notShown: number;
  readonly marked: readonly Marked[];
  // 판의 글에서 쓰지 않기로 한 줄을 뺀 것. disputed는 관리자가 다르게 말한 글이다.
  readonly files: readonly { readonly path: string; readonly text: string; readonly disputed: boolean }[];
}
export interface LearnedSearch {
  // null이면 장부를 읽지 못했거나 사본의 대조를 기다린다(held). 부르는 쪽은 답 전체를 모름으로 한다: 가릴 것을 모르는 채 내주면 안 된다.
  view(edition: Edition, runId: string): LearnedView | null;
}

export interface LearnedAnswers {
  readonly search: LearnedSearch;
  readonly merged: LearnedMerged;
  readonly stop: () => void;
}

export function createLearnedSearch(_ports: LearnedPorts & { readonly serve: ServeLearned | undefined }): LearnedAnswers | undefined {
  return undefined;
}
