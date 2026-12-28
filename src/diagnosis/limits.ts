// 진단 한 번의 상한. 프로그램과 연결기가 함께 쓰고, 연결기는 프로그램이 적어 준 값을 받는다(shared.ts).
// 상한에 닿기 전에 조회부터 닫는다. 닫은 뒤의 몫(memo*)은 모델이 그때까지 본 것으로 메모를 쓰는 데 쓴다.
export interface Limits {
  // 뜬 때부터 결과를 내기까지. 실행기의 기한은 이보다 넉넉해야 한다: 기한을 넘겨 끝난 결과는 버려진다.
  readonly totalMs: number;
  readonly memoMs: number;
  // 모델을 끝내고 코드가 메모를 만들어 내는 몫.
  readonly finishMs: number;
  // SIGTERM 뒤 SIGKILL까지. finishMs보다 짧아야 한다.
  readonly graceMs: number;
  // 입력, 캐시 쓰기, 캐시 읽기, 출력을 모두 더한 값.
  readonly tokens: number;
  readonly outputTokens: number;
  readonly memoOutputTokens: number;
  // 응답 하나의 출력. 보이지 않는 생각의 토큰은 응답이 끝나야 세어지므로 한 번에 넘칠 수 있는 크기를 이것이 묶는다.
  readonly responseOutputTokens: number;
  readonly queries: number;
  // 중계가 준 답의 누적.
  readonly relayBytes: number;
  // 모델에게 한 번에 넘기는 답. Claude Code는 50,000자가 넘는 도구 답을 파일로 옮기고 모델에게 파일을 읽으라고 하는데, 이 모델은 파일을 읽지 못한다.
  readonly answerBytes: number;
}

export const LIMITS: Limits = {
  totalMs: 5 * 60_000,
  memoMs: 60_000,
  finishMs: 15_000,
  graceMs: 3_000,
  tokens: 200_000,
  outputTokens: 12_000,
  memoOutputTokens: 3_000,
  responseOutputTokens: 4_000,
  queries: 60,
  relayBytes: 4 * 1024 * 1024,
  answerBytes: 48 * 1024,
};

// 근거 등급의 칸(grade.ts)에서 모델이 채울 수 있는 만큼. 글자는 코드 포인트로 센다. 넘은 칸은 잘라 읽지 않고 통째로 거절한다: 잘린 뒤의 참조나 대안이 없는 것으로 읽혀 등급이 올라간다.
export const CLAIM_LIMITS = { evidence: 3, excluded: 3, excludedRefs: 3, alternatives: 3, refChars: 16, textChars: 200 } as const;

// 두 자료의 때가 이보다 벌어지면 같은 때의 일로 잇지 않는다. 장애 앞뒤로 먼저 읽는 로그의 폭(한쪽 10분)과 같다.
export const CONTINUITY_GAP_MS = 10 * 60_000;

// 모델과 effort. 위의 상한은 이 둘로 쟀다. 적지 않으면 Claude Code의 판이나 계정에 따라 바뀌고, 그때 같은 토큰과 시간으로 메모까지 닿는지 알 수 없다.
export const MODEL = { name: "claude-sonnet-5-6", effort: "medium" } as const;

// 정한 구절을 세는 부름 하나(log-phrases.ts)의 몫. 중계의 자리가 하나라 구절마다 차례로 묻는다.
// ms: 이만큼 지나면 남은 구절은 묻지 않는다. 저장소가 느린 때에 부름 하나가 진단의 시간을 다 쓰지 않게 한다.
// answerBytes: 이만큼 줄 자리가 없으면 시작하지 않고, 끝날 때까지 나란히 부른 조회에 내주지 않는다. 다 센 뒤에 자리가 모자라면 센 것을 버리게 된다.
export const PHRASE_CALL = { ms: 20_000, answerBytes: 4_096 } as const;

// 답의 바이트로 어림하는 토큰. JSON은 토큰 하나에 두세 바이트라 넘치게 잡는다. 다음 응답의 입력에서 실제 값으로 바뀐다.
export const tokensOfBytes = (bytes: number): number => Math.ceil(bytes / 2);

// 조회를 닫는 까닭과 모델을 끝내는 까닭. 앞의 다섯은 상한이다.
export const STOPS = ["time", "tokens", "output", "queries", "bytes", "usage_unknown", "tools_unexpected", "tools_missing", "model_refused", "model_limited", "model_throttled", "model_unavailable", "usage_credits"] as const;
export type Stop = (typeof STOPS)[number];
