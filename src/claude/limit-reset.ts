// 거절된 한도 이벤트에서 다시 쓸 수 있는 때를 고르는 규칙. 감독의 계정 판정(src/supervisor/accounts/judge.ts), 작성의 흐름(src/author/claude-stream.ts), 도구 없는 물음(ask-stream.ts)이 함께 쓴다.
type Json = Readonly<Record<string, unknown>>;
const record = (value: unknown): Json => (typeof value === "object" && value !== null ? (value as Json) : {});
// 밀리초로 바꿔 쓰는 쪽이 있어, 바꾼 값까지 안전한 정수여야 한다.
const isSeconds = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0 && Number.isSafeInteger((value as number) * 1000);

// 거절된 창이 모두 풀리는 가장 늦은 때(unix 초). 거절이 아니거나, 거절된 창 가운데 하나라도 때를 모르면 null이다.
// 함정: 대표 칸(rate_limit_info.resetsAt)은 창 하나의 때다. 다른 창도 거절됐으면 그때 다시 불러도 또 막힌다.
export function latestResetSeconds(event: Json): number | null {
  const info = record(event.type === "rate_limit_event" ? event.rate_limit_info : null);
  if (info.status !== "rejected") return null;
  const windows = Object.values(record(info.unifiedWindows)).map(record);
  const resets = [info, ...windows.filter(({ status }) => status === "rejected")].map(({ resetsAt }) => resetsAt);
  return resets.every(isSeconds) ? Math.max(...resets) : null;
}
