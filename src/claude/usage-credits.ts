// 계정의 추가 과금(usage credits)이 켜져 있거나 쓰이는 중이라고 적힌 한도 이벤트인지 판정하는 한 자리. Claude Code를 띄우는 역할이 모두 이것을 쓴다.
// 켜져 있으면 구독의 한도를 넘어서도 돈을 내며 계속 돈다. 이미 나간 과금은 되돌리지 못하므로, 부르는 쪽은 답을 버리고 멈춘다.
// 함정: overageStatus는 보지 않는다. 추가 과금이 꺼진 정상 턴에도 "rejected"로 온다. 칸이 없는 것은 꺼졌다는 근거가 아니다(ask.md "추가 과금").
export function creditsOn(event: Readonly<Record<string, unknown>>): boolean {
  if (event.type !== "rate_limit_event") return false;
  const info = event.rate_limit_info as { readonly overageEnabled?: unknown; readonly isUsingOverage?: unknown } | null | undefined;
  // 참이 아닌 꼴("true", 1)로 멈추면 꼴이 바뀐 판에서 정상 답까지 버린다.
  return info?.overageEnabled === true || info?.isUsingOverage === true;
}
