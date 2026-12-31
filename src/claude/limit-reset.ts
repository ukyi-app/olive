// 거절된 한도 이벤트에서 다시 쓸 수 있는 때를 고르는 규칙. 감독의 계정 판정(src/supervisor/accounts/judge.ts), 작성의 흐름(src/author/claude-stream.ts), 도구 없는 물음(ask-stream.ts)이 함께 쓴다.
// 그 때를 관리자에게 보일 글로 바꾸는 규칙도 여기 하나다. 작성 역할(src/author/run.ts)과 감독의 자체 리뷰 읽기(src/supervisor/scheduler/review-result.ts)가 쓴다.
import { koreanMinute } from "../diagnosis/korean-time.ts";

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

const MINUTE_MS = 60_000;
// 도구가 준 풀리는 시각을 믿는 범위. 가장 긴 한도가 한 달이라, 더 멀면 단위가 바뀐 값으로 본다. 감독이 믿는 범위(src/supervisor/accounts/choose.ts)와
// 같은지는 시험이 대조한다.
const OPENS_WITHIN_MS = 32 * 24 * 60 * MINUTE_MS;

// 관리자에게 보일 풀리는 때. resetsAt은 unix 초이고 now는 밀리초다. 모르거나 지났거나 너무 멀면 null이다.
// 해를 적는다: 며칠 뒤에 풀리는 한도가 해를 넘길 수 있다. 분 아래는 올린다: 내리면 아직 풀리지 않은 때를 말한다.
export function opensWhen(resetsAt: number | null, now: number): string | null {
  const at = resetsAt === null ? Number.NaN : resetsAt * 1000;
  return at > now && at <= now + OPENS_WITHIN_MS ? `${koreanMinute(Math.ceil(at / MINUTE_MS) * MINUTE_MS)}(한국 시간)쯤` : null;
}
