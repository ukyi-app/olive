// 가림 표시([masked:종류])를 만들고 알아보는 곳. 규칙과 머리글 읽기가 모두 이것을 쓴다.
// 검사하는 글에는 앞선 검사가 남긴 표시도, 표시를 흉내 낸 글도 들어온다. 둘은 갈리지 않으므로 표시뿐인 값만 이미 가린 것으로 보고, 표시에 글이 붙은 값은 붙은 글까지 가린다.
export const MARK = "\\[masked(?::[a-z_]{1,20})?\\]";

export const maskOf = (kind: string): string => `[masked:${kind}]`;

// 값의 자리에서 이미 가린 값을 건너뛴다. 규칙마다 값의 끝으로 보는 글자가 달라, 여기 없는 글자가 이어지면 규칙은 표시를 값으로 읽는다. 그 값은 isMark가 거른다.
export const NOT_MASKED = `(?!${MARK}(?:[\\s"'&;,)}\\]\\\\]|$))`;
// 주소의 자격 자리에서는 가린 표시 뒤에 @가 온다.
export const NOT_MASKED_USER = `(?!${MARK}@)`;

const WHOLE = new RegExp(`^${MARK}$`);
const ANY = new RegExp(MARK);
export const isMark = (value: string): boolean => WHOLE.test(value);
export const hasMark = (value: string): boolean => ANY.test(value);
export const withoutMarks = (text: string): string => text.replace(new RegExp(MARK, "g"), "");

const AT = new RegExp(MARK, "y");
// at에서 시작하는 표시의 끝. 표시가 없으면 at 그대로다.
export function markEnd(text: string, at: number): number {
  AT.lastIndex = at;
  return AT.test(text) ? AT.lastIndex : at;
}
