// 이미 가린 값의 뒤를 보고, 값이 거기서 끝났다고 볼 수 없으면 남은 글까지 가릴 자리를 돌려준다. 관측 중계의 칸에만 쓴다(scan.ts의 scanField).
// 규칙이 잡는 값은 공백이나 따옴표에서 끊긴다. YAML은 더 들여 쓴 다음 줄을, 셸은 닫는 따옴표에 붙은 글자를 같은 값으로 읽으므로, 표시 뒤에 그런 글이 있으면 비밀의 뒷부분이다.
import type { HeaderValue } from "./headers.ts";
import { MARK } from "./mark.ts";
import { LOGIN_NAME, SENSITIVE_NAME, TOKEN_HEADER } from "./names.ts";

const NAME = `(?:${SENSITIVE_NAME}|${LOGIN_NAME}|${TOKEN_HEADER})`;
// 이름과 표시 사이. 값이 다음 줄에서 시작하는 YAML 꼴까지다.
const MASKED = new RegExp(
  `(?:${NAME}(?<close>\\\\{0,8}["'\`])?(?<sep>\\s?=\\s?|\\s?:[ \\t]{0,8}(?:[|>][+-]?\\d?[ \\t]{0,8})?(?:(?:\\r?\\n|\\\\n)[ \\t]{1,64})?)|--[a-z0-9-]{0,40}?${NAME}\\s{1,4})(?<quote>\\\\{0,8}["'])?${MARK}`,
  "gi",
);

const testAt = (pattern: RegExp, text: string, at: number): boolean => {
  pattern.lastIndex = at;
  return pattern.test(text);
};
const endAt = (pattern: RegExp, text: string, at: number): number => (testAt(pattern, text, at) ? pattern.lastIndex : at);

// 값이 끝났다고 보는 글: 구분 글자 뒤의 공백이나 글의 끝, 바깥 글을 닫는 따옴표, 다음 칸의 이름.
const ENDED = /[,;:.&)}\]>|]{0,8}(?:\s|$|\\{0,8}["'`](?=[\s,;:.)}\]]|$)|\\{0,8}["'`]?[\w.$@-]{1,64}\\{0,8}["'`]?\]?\s?[:=])|[,;][{["']/y;
// 셸이 한 낱말로 읽는 글. 닫히지 않은 따옴표는 글의 끝까지다.
const WORD = /(?:\\[\s\S]|"(?:\\[\s\S]|[^"\\])*"|'[^']*'|["'][\s\S]*|[^\s"'\\])+/y;
// Go가 묶음을 찍은 꼴({Password:"값", 나머지 Host:db})은 따옴표도 값의 글자라 다음 칸의 이름이나 닫는 괄호까지다.
const GO_FIELD = /[{[ ,][A-Za-z0-9_]{0,40}$/;
const GO_REST = /,[ \t](?!\\{0,8}["'`]?[\w.-]{1,64}\\{0,8}["'`]?\s?[:=])[^\n{}[\]]*?(?=\s[A-Za-z_]\w{0,40}:\S|[}\]\n]|$)/y;
const BLANK = /[ \t]*(?=\r?\n|$)/y;
const LINE = /[^\r\n]*/y;
// 들여 쓴 줄 하나. 빈 줄은 그 뒤에 들여 쓴 줄이 있을 때만 함께 삼킨다.
const DEEPER = /(?:\r?\n[ \t]*)*\r?\n([ \t]*)(?=[^\s])[^\r\n]*/y;
const INDENT = /[ \t]*(?:- +)*/y;
// 이름이 줄이나 따옴표 속 글의 맨 앞에 있으면 YAML의 칸이고, 그 값에는 공백이 들 수 있다.
const LINE_HEAD = /(?:^|\n|\\n|["'`])[ \t]*(?:- +)*[\w.-]{0,64}$/;

function closing(text: string, from: number, quote: string): number {
  const slashes = quote.length - 1;
  for (let at = text.indexOf(quote.at(-1)!, from); at >= 0; at = text.indexOf(quote.at(-1)!, at + 1)) {
    let level = 0;
    while (at - level > from && text[at - level - 1] === "\\") level += 1;
    if (level % (2 * (slashes + 1)) === slashes || level < slashes) return at + 1;
  }
  return text.length;
}

function endOf(text: string, nameAt: number, at: number, { sep, close, quote }: Readonly<Record<string, string | undefined>>): number {
  const head = text.slice(Math.max(0, nameAt - 160), nameAt);
  let end = at;
  if (quote !== undefined) {
    end = closing(text, at, quote);
    if (sep === ":" && GO_FIELD.test(head) && testAt(GO_REST, text, end)) return GO_REST.lastIndex;
  }
  if (!testAt(ENDED, text, end)) end = endAt(WORD, text, end);
  if (quote !== undefined || close !== undefined || !sep?.includes(":")) return end;
  if (/\s/.test(sep) && LINE_HEAD.test(head)) end = endAt(LINE, text, end);
  if (!testAt(BLANK, text, end)) return end;
  const lineAt = text.lastIndexOf("\n", nameAt - 1) + 1;
  const own = nameAt === 0 ? 0 : endAt(INDENT, text, lineAt) - lineAt;
  for (;;) {
    DEEPER.lastIndex = end;
    const next = DEEPER.exec(text);
    if (next === null || next[1]!.length <= own) return end;
    end = DEEPER.lastIndex;
  }
}

export function* openEnds(text: string): Generator<HeaderValue> {
  MASKED.lastIndex = 0;
  for (let found = MASKED.exec(text); found !== null; found = MASKED.exec(text)) {
    const at = MASKED.lastIndex;
    const { quote = "" } = found.groups!;
    const start = at - found[0].length + found[0].lastIndexOf("[masked");
    const end = endOf(text, found.index, at, found.groups!);
    const closed = quote === "" ? at : closing(text, at, quote);
    // 닫는 따옴표에서 끝났으면 따옴표를 남긴다. 뒤에 붙은 글까지 가릴 때는 여는 따옴표도 가린다: 짝 없이 남으면 다음 줄까지 따옴표 속으로 읽힌다.
    const value = end === closed && text.startsWith(quote, end - quote.length) ? { start, end: end - quote.length } : { start: start - quote.length, end };
    if (end > at && value.end > at) yield { nameAt: found.index, ...value, quote: undefined };
    MASKED.lastIndex = Math.max(at, end);
  }
}
