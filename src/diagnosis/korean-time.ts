// 메모를 읽는 관리자는 한국에 있다. 조회와 자료의 시각은 UTC이고, 사람이 읽을 글에 실을 때만 여기서 바꾼다.
// 한국은 서머타임이 없어 차이가 늘 같다. 서버의 시간대(TZ)는 읽지 않는다.
const OFFSET_MS = 9 * 3_600_000;

// "YYYY-MM-DD HH:mm". 분 아래는 버린다.
export const koreanMinute = (at: number): string => new Date(at + OFFSET_MS).toISOString().slice(0, 16).replace("T", " ");

// 조회한 창이나 한 시점. 중계가 최근의 창만 받으므로(relay-routes.ts의 RECENT_MS) 해는 적지 않는다: 해가 바뀌는 창도 날짜 둘로 앞뒤가 갈린다.
export function koreanWindow({ start, end }: { readonly start: string; readonly end: string }): string {
  const [from, to] = [Date.parse(start), Date.parse(end)];
  // 읽지 못하는 시각을 바꾸려 하면 던져서 메모 전체가 사라진다. 받은 글자 그대로 둔다.
  if (Number.isNaN(from) || Number.isNaN(to)) return start === end ? start : `${start}~${end}`;
  const [first, last] = [koreanMinute(from).slice(5), koreanMinute(to).slice(5)];
  const [day, time] = last.split(" ") as [string, string];
  const rest = first === last ? "" : `~${first.startsWith(day) ? time : last}`;
  // 붙여 쓴다: 띄우면 시각만으로 네 낱말이 되어, 같은 시각을 물은 질문을 옮긴 글로 읽혀 30일 메모에서 빠진다(supervisor/memos/content.ts의 QUOTE_WORDS).
  return `${first}${rest} 한국시간`;
}
