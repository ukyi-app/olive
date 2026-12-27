// 추가 과금의 판정에 넣는 rate_limit_info 표본. 세 역할의 스트림 시험이 함께 쓴다.
// 첫 표본의 칸은 추가 과금이 꺼진 계정의 정상 턴에서 실제로 온 것이다. 시각은 지어낸 값이다. overageEnabled는 공식 문서의 꼴(경고 때만)이다.
const RESET = 1_900_000_000;
const MEASURED = {
  status: "allowed", resetsAt: RESET, rateLimitType: "seven_day", overageStatus: "rejected", isUsingOverage: false,
  unifiedWindows: { five_hour: { status: "allowed", resetsAt: RESET + 900 }, seven_day: { status: "allowed", resetsAt: RESET } },
};
const WARNING = { status: "allowed_warning", resetsAt: RESET, utilization: 0.9 };

// 판정이 끝을 바꾸면 안 되는 것.
export const CREDITS_OFF: readonly (readonly [string, unknown])[] = [
  ["실측한 정상 턴", MEASURED],
  ["경고, 꺼짐", { ...WARNING, overageEnabled: false }],
  ["칸이 없음", { status: "allowed" }],
  ["null", { ...WARNING, overageEnabled: null, isUsingOverage: null }],
  ["글자", { ...WARNING, overageEnabled: "true", isUsingOverage: "true" }],
  ["수", { ...WARNING, overageEnabled: 1, isUsingOverage: 1 }],
  ["객체", { ...WARNING, overageEnabled: {}, isUsingOverage: [true] }],
  ["비슷한 다른 칸", { ...WARNING, overageStatus: "allowed", canUserPurchaseCredits: true, hasChargeableSavedPaymentMethod: true }],
  ["정보가 null", null],
  ["정보가 없음", undefined],
  ["정보가 글자", "overageEnabled"],
];
export const CREDITS_ON: readonly (readonly [string, unknown])[] = [
  ["켜짐", { ...WARNING, overageEnabled: true }],
  ["쓰는 중", { ...MEASURED, isUsingOverage: true }],
  ["켜졌지만 쓰지 않음", { ...MEASURED, overageEnabled: true }],
  ["거절된 한도", { status: "rejected", resetsAt: RESET, overageEnabled: true }],
];
export const limitEvent = (info: unknown, session?: string) => ({ type: "rate_limit_event", ...(session === undefined ? {} : { session_id: session }), rate_limit_info: info });
// 줄 사이의 모든 자리에 하나씩 넣은 흐름들과, 모든 자리에 한꺼번에 넣은 흐름.
export function placed<T>(events: readonly T[], extra: T): T[][] {
  const each = Array.from({ length: events.length + 1 }, (_, at) => [...events.slice(0, at), extra, ...events.slice(at)]);
  return [...each, [extra, ...events.flatMap((event) => [event, extra])]];
}
