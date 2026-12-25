// 질의의 글에 든 정규식 되풀이({n}, {n,}, {n,m})를 펼친 크기를 센다. 두 저장소가 쓰는 Go의 regexp는 되풀이를 그 수만큼 펼쳐 올리므로, 짧은 글도 메모리를 많이 쓴다.
// 완전한 파서가 아니라 넘치게 세는 쪽이다: 글자 하나나 [...] 뒤가 아니면 무엇을 되풀이하는지 찾지 않고 앞의 글 전체를 되풀이한 것으로 센다.

const ESCAPES = /\\(?:x([0-9A-Fa-f]{2})|u([0-9A-Fa-f]{4})|U([0-9A-Fa-f]{8})|([0-7]{3})|([^]))/g;
// Go는 1,000을 넘는 되풀이를 틀린 정규식으로 본다.
const REPEAT = /\{(\d{1,4})(?:,(\d{0,4}))?\}/g;
const REPEAT_LIMIT = 1_000;

// 따옴표 속의 글을 저장소가 읽는 글로 푼다. {를 이스케이프로 적으면(\x7b) 되풀이가 숨는다. 역따옴표 속은 풀지 않는다.
function unquote(text: string): string {
  const inner = text.slice(1, -1);
  if (text.startsWith("`")) return inner;
  return inner.replace(ESCAPES, (_, x?: string, u?: string, long?: string, octal?: string, plain?: string) => {
    if (plain !== undefined) return plain === "\\" || /["']/.test(plain) ? plain : `\\${plain}`;
    const code = octal === undefined ? Number.parseInt((x ?? u ?? long)!, 16) : Number.parseInt(octal, 8);
    return code <= 0x10ffff ? String.fromCodePoint(code) : "";
  });
}

export function repeatSize(quoted: string): number {
  // 빈 \Q\E는 아무것도 아니어서, 그 뒤의 되풀이는 앞의 괄호나 되풀이에 걸린다.
  const text = unquote(quoted).replace(/\\[QE]/g, "");
  let size = 0;
  for (const match of text.matchAll(REPEAT)) {
    const times = Number(match[2] || match[1]);
    if (times > REPEAT_LIMIT) continue;
    size += times * (")}*+?".includes(text[match.index - 1] ?? "") ? match.index + size : 1);
  }
  return size;
}
