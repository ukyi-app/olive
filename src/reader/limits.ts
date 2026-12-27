// 읽기 모델 한 번의 상한. 프로세스를 띄우는 코드(claude.ts)와 따로 둔다: 감독도 예산의 바닥을 이 값에서 읽는다(src/supervisor/runtime/reader-assign.ts).
import type { AskLimits } from "../claude/ask.ts";
import { LIMITS } from "../diagnosis/limits.ts";

// 시간과 토큰은 진단 한 번의 상한이다. 진단은 여러 응답에 나눠 쓰고 읽기는 응답 하나에 다 쓴다.
export const READER_LIMITS: AskLimits = {
  totalMs: LIMITS.totalMs,
  graceMs: LIMITS.graceMs,
  tokens: LIMITS.tokens,
  outputTokens: LIMITS.outputTokens,
  lineBytes: 1024 * 1024,
  streamBytes: 16 * 1024 * 1024,
};
