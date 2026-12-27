// 읽기 모델 한 번의 상한. 프로세스를 띄우는 claude.ts와 따로 둔다: 감독도 예산의 바닥을 이 값에서 읽는다(src/supervisor/runtime/reader-assign.ts).
import { LIMITS } from "../diagnosis/limits.ts";

export interface ReaderLimits {
  // 띄운 때부터 끝내라고 할 때까지.
  readonly totalMs: number;
  // SIGTERM 뒤 SIGKILL까지.
  readonly graceMs: number;
  // 모델 한 번의 입력과 출력의 합.
  readonly tokens: number;
  // 그 가운데 출력의 몫. 보이지 않는 생각도 든다.
  readonly outputTokens: number;
  readonly lineBytes: number;
  // 표준 출력 전체. 답의 조각마다 한 줄이 오므로 답보다 훨씬 크다.
  readonly streamBytes: number;
}

// 시간과 토큰은 진단 한 번의 상한이다. 진단은 여러 응답에 나눠 쓰고 읽기는 응답 하나에 다 쓴다.
export const READER_LIMITS: ReaderLimits = {
  totalMs: LIMITS.totalMs,
  graceMs: LIMITS.graceMs,
  tokens: LIMITS.tokens,
  outputTokens: LIMITS.outputTokens,
  lineBytes: 1024 * 1024,
  streamBytes: 16 * 1024 * 1024,
};
