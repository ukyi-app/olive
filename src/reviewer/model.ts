// 무엇이 리뷰하는가. 모델을 바꿀 때 고칠 곳은 여기 하나다: 역할의 실행(claude.ts), 게시 판정(src/supervisor/frontdoor/publication-judge.ts), 시험이 이 값을 읽는다.
// 프로세스를 띄우는 코드와 따로 둔다: 감독도 가져온다.
import { CLAUDE_VERSION } from "../claude/version.ts";
import type { Reviewer } from "./review.ts";

// 별칭(sonnet 따위)을 적지 않는다. 바꾸면 role-measure.ts로 다시 재고, 감독과 리뷰 이미지를 같은 커밋으로 올린다(role.md).
// homelab의 CI가 아래 선언 줄을 글로 읽어 모델 중계의 허용 모델과 견준다. 줄을 나누거나 칸의 차례를 바꾸면 읽지 못한다.
export const REVIEW_MODEL = { name: "claude-sonnet-5-6", effort: "high" } as const;

// 답을 받은 실행에서는 확인한 값이다: 다른 판이나 모델이면 실행 틀이 답을 버린다(src/claude/ask-stream.ts).
export const REVIEWER = { tool: "claude", version: CLAUDE_VERSION, model: REVIEW_MODEL.name } as const satisfies Reviewer;

// 작성한 모델이 제 변경을 보면 같은 실수를 놓치기 쉬워, 역할은 이것이 참이면 시작하지 않는다. 날짜가 붙은 이름(claude-x-20260101)도 같은 모델이다.
export function isSameModel(one: string, other: string): boolean {
  const undated = (name: string) => name.replace(/-\d{8}$/, "");
  return undated(one) === undated(other);
}
