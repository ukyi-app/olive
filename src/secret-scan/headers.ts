// HTTP 머리글의 자격(Cookie, Set-Cookie, Authorization, X-…-Key 등)과 curl의 쿠키 인자에서 가릴 값의 자리를 찾는다. 자르는 곳은 scan.ts다.
// 값이 어디서 끝나는지는 적힌 꼴마다 다르다: 줄 글은 줄 끝까지, 따옴표·JSON·Go의 map은 닫는 표시까지, logfmt는 공백까지다. 정규식 하나로는 가를 수 없어 앞에서부터 읽는다.
// 끝이 분명하지 않으면 더 가린다. WWW-Authenticate는 서버가 묻는 방식과 realm이라 보지 않는다.

import { markEnd, withoutMarks } from "./mark.ts";

export interface HeaderValue {
  readonly nameAt: number;
  readonly start: number;
  readonly end: number;
  // 값 바로 뒤의 따옴표(역슬래시까지). 없으면 undefined다.
  readonly quote: string | undefined;
}

// 구분자를 뺀 칸 이름(redact.ts)에도 그대로 듣도록 구분자는 모두 있어도 없어도 되는 꼴로 적는다.
export const COOKIE_NAME = "cookies?2?(?:[ _-]?(?:value|header|string|raw))?";
export const AUTHORIZATION_NAME = "authorization(?:[ _-]?(?:value|header))?";
// 로그인 세션과 위조 방지 값의 이름. session, sid처럼 넓은 이름은 앱의 실행이나 연결도 뜻해 쿠키 안에서만 가린다.
export const SESSION_NAME =
  "(?:sess(?:ion)?[_-]?id(?!_used)|connect\\.?sid|(?:grafana|laravel|rails|django|flask|ci|auth|user|login|web|app)_?session|[cx]srf|code_?verifier)(?![A-Za-z])";
// 쿠키의 설정이지 값이 아닌 이름.
const ATTRIBUTES = "name|path|domain|secure|http_?only|same_?-?site|(?:original_?)?max_?-?age|_?expires|signed|partitioned|priority|enabled|policy|count|size|prefix|jar|file|consent";
// 쿠키 묶음에서 하나를 짚은 이름(cookies.sid, cookies["sid"], cookie_session). 소스 파일 이름(cookie.ts:12)은 아니다.
export const COOKIE_MEMBER =
  "cookies?(?:_(?:session|sid|sess|auth|jwt|user|id)(?![A-Za-z0-9])|(?:\\.|\\[\\\\{0,3}[\"']?)" +
  `(?!(?:[\\w.-]{0,32}[._-])?(?:${ATTRIBUTES}|[jt]sx?|[cm]js|go|py|rb|rs|php|java)(?![A-Za-z0-9]))[\\w.-]{1,32}(?:\\\\{0,3}["']?\\])?)`;
const ATTRIBUTE = new RegExp(`^(?:${ATTRIBUTES})$`, "i");
export const isCookieAttribute = (name: string): boolean => ATTRIBUTE.test(name);

// 값이 공백 없는 낱말 하나인 머리글.
const TOKEN_HEADER = "(?<![A-Za-z0-9])(?:x-(?:[a-z0-9]{1,20}-){0,4}(?:key|token|secret|auth|password|jwt|assertion|session)|private-token|api-key|cf-access-(?:token|jwt-assertion)|ocp-apim-subscription-key)";
// 이름과 값이 이웃한 글자로 찍힌 꼴(['Cookie', 'a=b'], (b'cookie', b'a=b'))의 사이. 묶음을 여러 줄로 찍으면 줄이 바뀐다.
const NEIGHBOR = `(?:[ \\t]{0,8}|(?:\\r?\\n|(?:\\\\{1,8}r)?\\\\{1,8}n)[ \\t]{1,64})b?(?=\\\\{0,8}["'])`;
// Node는 원형 없는 객체를 이렇게 찍는다.
const NULL_PROTOTYPE = "\\[Object: null prototype\\]\\s{0,8}\\{";
// 이름을 굵게 쓴 마크다운(**Cookie:** 값, **Cookie**: 값)의 별표는 값이 아니다.
const HEAD = new RegExp(
  `(?:(?<cookie>${COOKIE_NAME})|(?<authorization>${AUTHORIZATION_NAME})|${TOKEN_HEADER})(?<close>\\\\{0,8}["'\`])?\\]?(?:\\*{2}(?=:))?[ \\t]{0,8}(?:(?<sep>=>|=(?![=~])|:(?![:=]))(?:\\*{2}(?=[ \\t]))?(?<space>[ \\t]{0,8})|(?<neighbor>,)${NEIGHBOR}|(?=${NULL_PROTOTYPE}))`,
  "gi",
);
// 이웃한 글자가 값이 아니라 다른 머리글의 이름이거나 방식의 이름인 것. 머리글 이름만 늘어놓은 목록을 값으로 보지 않게 한다.
const LISTED = new RegExp(
  "(?:x-[a-z]+(?:-[a-z0-9]+)*|:[a-z]+|(?:accept|access-control|content|if|proxy|sec|cf|ocp|grpc|upgrade)-[a-z0-9-]+|accept|age|allow|alt-svc|api-?key|authorization|baggage|cache-control|connection|date|etag|expect|expires|forwarded|from|" +
    "host|idempotency-key|keep-alive|last-modified|link|location|origin|pragma|private-token|range|referer|retry-after|server|(?:set-)?cookie2?|te|traceparent|tracestate|trailer|transfer-encoding|upgrade|user-agent|vary|via|www-authenticate|" +
    "basic|bearer|digest|token|password|secret|session|jwt|oauth2?|header|query|user|username)[ \\t]{0,4}(?=\\\\{0,8}[\"'])",
  "iy",
);
const NAME_CHAR = /[A-Za-z0-9_.$-]/;
const NAME_MAX = 64;

const LITERAL = /(?:null|undefined|true|false|nil|none|-)(?=[\s,)}\]"'\\]|$)/iy;
// 방식 이름은 원인 찾기에 쓰므로 남긴다. single은 값이 낱말 하나인 방식이다.
const SCHEME = /(?:(?<single>bearer|basic|negotiate|ntlm)|digest|token|api-?key|aws4-hmac-sha256|hawk|oauth|signature|sso-key|key|dpop|scram-sha-\d{1,3}|hoba|mutual|vapid|bot)(?:\r?\n(?![ \t]{1,64}[\w.-]{1,128}:(?:\s|$)))?[ \t]{1,8}(?=[^\s"'\\])/iy;
// "cookie: not found", "authorization: denied"처럼 값이 아니라 까닭을 적은 글의 첫 낱말.
const REASONS = new Set(
  ("not no none null nil undefined true false missing invalid required denied failed failure error expired unexpected malformed illegal unable cannot could must should is was are has header headers value token empty unset unknown " +
    "unsupported disabled enabled optional present absent rejected forbidden unauthorized allowed allow deny rbac webhook named name the a too parse parsing set got expected for from in to with without and or cookie cookies session").split(" "),
);

// "="이나 숫자가 섞인 낱말, 긴 낱말이 하나라도 있으면 까닭이 아니라 값으로 본다.
function isReason(text: string, start: number): boolean {
  const rest = /^[^\n"'`\\]*/.exec(text.slice(start, start + 256))![0];
  const first = /^(?:[가-힣]|([A-Za-z]+)(?![A-Za-z0-9_=-]))/.exec(rest);
  if (first === null || (first[1] !== undefined && !REASONS.has(first[1].toLowerCase()))) return false;
  return !/[=%]|\d[A-Za-z]|[A-Za-z]\d|\S{24}/.test(rest);
}

// 값의 조각이 아니라 한글로 시작하는 설명인가. 가린 값 뒤에 설명을 이어도 되는지 볼 때 쓴다.
export const isKoreanProse = (text: string, start = 0): boolean => /[가-힣]/.test(text[start] ?? "") && isReason(text, start);

interface Quote {
  readonly char: string;
  readonly level: number;
}

const isQuote = (char: string | undefined): char is string => char === '"' || char === "'" || char === "`";

function quoteAt(text: string, at: number): Quote | null {
  let level = 0;
  while (level < 8 && text[at + level] === "\\") level += 1;
  const char = text[at + level];
  return isQuote(char) ? { char, level } : null;
}

function quoteBefore(text: string, at: number): Quote | null {
  const char = text[at - 1];
  if (!isQuote(char)) return null;
  let level = 0;
  while (level < 8 && text[at - 2 - level] === "\\") level += 1;
  return { char, level };
}

const testAt = (pattern: RegExp, text: string, at: number): boolean => {
  pattern.lastIndex = at;
  return pattern.test(text);
};

interface Region {
  readonly nameAt: number;
  // 닫는 표시로 볼 따옴표. 없으면 값 안에서 열지 않은 따옴표에서 멈춘다.
  readonly within?: Quote | null;
  // 값만 감싼 따옴표인가. 아니면 글자로 적힌 줄바꿈(\r\n) 뒤의 다음 머리글에서도 멈춘다.
  readonly own?: boolean;
  // 공백에서 멈추는가. "pairs"는 "a=b; c=d"처럼 구분 글자로 이어지는 데까지 간다.
  readonly spaces?: "through" | "stop" | "pairs";
  // Go가 묶음을 찍은 꼴이라 닫는 괄호에서 멈춘다. "field"는 다음 칸의 이름에서도 멈춘다.
  readonly map?: "field" | "list" | null;
}

// 되풀이되는 역슬래시마다 끝까지 다시 훑지 않게 앞 경계를 둔다.
const STOPS = /(?<!\\)(?<slashes>\\*)(?<quote>["'`])|(?<!\\)(?<escaped>(?:\\{1,8}[rn]){1,8})(?=[A-Za-z][\w-]{0,64}:|\\{0,8}["'`]|$)|(?<line>\r?\n)|(?<space>[ \t]+)|(?<bracket>[\]}])/g;
const EXPIRES_REST = /[ \t]{1,4}\d{1,2}[ -][A-Za-z]{3}[ -]\d{2,4}[ \t]{1,4}[\d:]{5,8}[ \t]{1,4}GMT/y;
// 닫는 괄호도 쿠키 값에 쓰는 글자다. 쿠키 값에 쓰지 않는 글자나 글의 끝이 이어질 때만 닫는 표시로 본다.
const CLOSED = /[\]})]{0,8}(?:[\s"\\,]|$)/y;
const NEXT_FIELD = /[ \t]{1,4}[A-Za-z_][\w-]{0,64}:\S/y;
// Java의 Map은 칸을 쉼표로 이어 쿠키의 묶음과 갈리지 않는다. 다음 비밀 머리글의 이름을 쿠키로 삼키면 그 값이 이름을 잃고 남는다.
const NEXT_HEADER = new RegExp(`[ \\t]{1,4}(?:${COOKIE_NAME}|${AUTHORIZATION_NAME}|${TOKEN_HEADER})=`, "iy");

// 머리글은 들여 쓴 다음 줄로 이어질 수 있다. 줄이 구분 글자나 역슬래시로 끝났거나, 머리글의 줄보다 깊게 들여 썼으면 이어진 것이다.
function continues(text: string, nameAt: number, lineAt: number, nextAt: number): boolean {
  let indent = 0;
  while (text[nextAt + indent] === " " || text[nextAt + indent] === "\t") indent += 1;
  const next = text[nextAt + indent];
  if (next === undefined || next === "\n" || next === "\r") return false;
  const last = text[lineAt - 1];
  if (last === "\\") return true;
  if (indent === 0) return false;
  if (last === ";" || last === ",") return true;
  let own = 0;
  while (text[nameAt - 1 - own] === " " || text[nameAt - 1 - own] === "\t") own += 1;
  return (nameAt === own || text[nameAt - 1 - own] === "\n") && indent > own;
}

// '와 `는 쿠키 값에도 쓰는 글자라, 머리글보다 앞에서 열려 있을 때만 닫는 표시로 본다.
function isOpen(text: string, nameAt: number, quote: string): boolean {
  const before = text.slice(Math.max(0, nameAt - 256), nameAt);
  return before.slice(before.lastIndexOf("\n") + 1).split(quote).length % 2 === 0;
}

function regionEnd(text: string, from: number, { nameAt, within = null, own = false, spaces = "through", map = null }: Region): number {
  let inner: Quote | null = null;
  // 가린 표시의 괄호를 닫는 괄호로 보지 않는다.
  STOPS.lastIndex = markEnd(text, from);
  for (let found = STOPS.exec(text); found !== null; found = STOPS.exec(text)) {
    const { slashes = "", quote, escaped, line, space } = found.groups!;
    const at = found.index;
    const next = STOPS.lastIndex;
    if (quote !== undefined) {
      const level = slashes.length;
      if (within !== null) {
        if (quote === within.char && (level < within.level || level % (2 * (within.level + 1)) === within.level)) return next - 1 - Math.min(level, within.level);
      } else if (inner !== null) {
        if (quote === inner.char && level === inner.level) inner = null;
      } else if (text[at - 1] === "=") inner = { char: quote, level };
      else if (!/[^\s,}\])\u0080-\uffff]/.test(text[next] ?? "") && (quote === '"' || isOpen(text, nameAt, quote))) return at;
    } else if (line !== undefined) {
      if (spaces === "stop" || !continues(text, nameAt, at, next)) return at;
      inner = null;
    } else if (escaped !== undefined) {
      if (!own) return at;
    } else if (inner !== null) {
      continue;
    } else if (space !== undefined) {
      if (map === "field" && testAt(NEXT_FIELD, text, at)) return at;
      if (spaces === "pairs" && testAt(NEXT_HEADER, text, at)) return /[;,]/.test(text[at - 1]!) ? at - 1 : at;
      if (spaces === "through") continue;
      if (spaces === "stop") return at;
      if (testAt(EXPIRES_REST, text, at)) STOPS.lastIndex = EXPIRES_REST.lastIndex;
      else if (!/[;,]/.test(text[at - 1]!)) return at;
    } else if (map !== null && testAt(CLOSED, text, next)) return at;
  }
  return text.length;
}

const OBJECT_MARK = /(?<!\\)(?<slashes>\\*)(?<quote>["'])|[{[]|[}\]]/g;
const ENTRY = new RegExp(`\\\\{0,8}["']?([\\w.%$-]{1,128})\\\\{0,8}["']?\\s{0,4}[:=]\\s{0,4}(\\\\{0,8}"[^"\\\\\\n]{0,512}\\\\{0,8}"|\\\\{0,8}'[^'\\\\\\n]{0,512}\\\\{0,8}'|[^,{}[\\]"'\\\\\\n]{0,512})`, "g");
const HARMLESS = /^\\{0,8}["']?(?:true|false|null)?\\{0,8}["']?\s*$/;

// 쿠키 묶음. 닫는 괄호가 없으면(잘린 글) 글의 끝까지다. 쿠키의 설정({secure: true, path: "/"})이나 이미 가린 값뿐이면 남긴다.
function objectValue(text: string, from: number): { readonly end: number; readonly masks: boolean } {
  let depth = 1;
  let end = text.length;
  let open: Quote | null = null;
  OBJECT_MARK.lastIndex = from;
  for (let found = OBJECT_MARK.exec(text); found !== null; found = OBJECT_MARK.exec(text)) {
    const { slashes = "", quote } = found.groups!;
    if (quote !== undefined) {
      if (open === null) open = { char: quote, level: slashes.length };
      else if (open.char === quote && open.level === slashes.length) open = null;
    } else if (open === null) {
      const masked = markEnd(text, found.index);
      if (masked > found.index) OBJECT_MARK.lastIndex = masked;
      else depth += found[0] === "{" || found[0] === "[" ? 1 : -1;
      if (depth === 0) {
        end = found.index;
        break;
      }
    }
  }
  const rest = withoutMarks(text.slice(from, end)).replace(ENTRY, (entry: string, name: string, value: string) => (isCookieAttribute(name) || HARMLESS.test(value) ? "" : entry));
  return { end, masks: !/^[\s,;{}[\]\\]*$/.test(rest) };
}

// JSON 배열의 글자 값들. 첫 값의 처음부터 마지막 값의 끝까지를 한 자리로 본다.
function listEnd(text: string, first: number, within: Quote, nameAt: number): number {
  for (let at = first; ; ) {
    const end = regionEnd(text, at, { nameAt, within, own: true });
    const between = /^\\{0,8}["']\s{0,8},\s{0,8}(?=\\{0,8}["'])/.exec(text.slice(end, end + 40));
    const quote = between === null ? null : quoteAt(text, end + between[0].length);
    if (between === null || quote === null || quote.level !== within.level) return end;
    at = end + between[0].length + quote.level + 1;
  }
}

const LIST_OPEN = /(?:\[\]string\{|\[)\s{0,8}(?=\\{0,8}["'])/y;
const OBJECT_OPEN = new RegExp(`map\\[|\\{|${NULL_PROTOTYPE}|\\[(?=\\s{0,8}[[({])`, "y");
const BARE = /[^\s,}]+/y;
const KEYED = /(?:map\[|\{)\s{0,8}\\{0,8}["']?[\w-]{1,64}\\{0,8}["']?\s{0,4}[:=]/y;
// 이름 뒤에서 줄이 바뀐 꼴. 다음 줄이 "이름:"이면 머리글의 값이 아니라 설정 묶음이다.
const NEXT_LINE = /\r?\n[ \t]{1,64}(?:- )?(?![\w.-]{1,128}:(?:\s|$))(?=\S)/y;

interface Found extends HeaderValue {
  // 거짓이면 이미 가렸거나 가릴 것이 없는 자리다. 다시 훑지 않게 끝만 알린다.
  readonly masks: boolean;
}

function headerValue(text: string, head: RegExpExecArray, valueAt: number): Found | null {
  const { cookie, authorization, close, sep, space, neighbor } = head.groups!;
  let nameAt = head.index;
  while (nameAt > 0 && head.index - nameAt < NAME_MAX && NAME_CHAR.test(text[nameAt - 1]!)) nameAt -= 1;
  let start = testAt(NEXT_LINE, text, valueAt) ? NEXT_LINE.lastIndex : valueAt;
  if (/^(?:[\r\n]|$)/.test(text.slice(start, start + 1)) || testAt(LITERAL, text, start)) return null;

  let spaces: Region["spaces"] = cookie === undefined && authorization === undefined ? "stop" : sep === "=" ? "pairs" : "through";
  let map: Region["map"] = null;
  let own: Quote | null = null;
  let isList = false;
  if (markEnd(text, start) === start) {
    if (testAt(LIST_OPEN, text, start)) {
      isList = true;
      start = LIST_OPEN.lastIndex;
    } else if (testAt(OBJECT_OPEN, text, start)) {
      const inside = OBJECT_OPEN.lastIndex;
      // authorization 아래의 묶음은 설정이거나, 안의 이름(token, credentials)으로 가려진다.
      return cookie === undefined && testAt(KEYED, text, start) ? null : { nameAt, start: inside, quote: undefined, ...objectValue(text, inside) };
    } else if (text[start] === "[") {
      map = "list";
      start += 1;
    }
    if (map === null) own = quoteAt(text, start);
    if (own !== null) start += own.level + 1;
    if (own !== null || map !== null) spaces = "through";
    if (testAt(LITERAL, text, start)) return null;
  }
  // 이웃한 글자는 머리글 이름의 목록일 수도 있어 값의 꼴까지 본다.
  if (neighbor !== undefined && (cookie === undefined ? testAt(LISTED, text, start) : !/^[^"'\n]{1,256}=/.test(text.slice(start, start + 300)))) return null;

  SCHEME.lastIndex = start;
  const scheme = authorization === undefined ? null : SCHEME.exec(text);
  if (scheme !== null) {
    start = SCHEME.lastIndex;
    // 셸의 $(명령)에는 공백 뒤로도 자격이 이어진다.
    if (own === null && map === null) spaces = scheme.groups!.single !== undefined && !/^(?:\$\(|`)/.test(text.slice(start, start + 2)) ? "stop" : "through";
  }
  if (isReason(text, start)) return null;
  // 가린 값 뒤로 설명이 이어진 글("Cookie: [masked:assignment] 원인은 …"). 여러 줄을 한 줄로 이은 메모에서 온다.
  const marked = markEnd(text, start);
  if (marked > start && isKoreanProse(text, marked + (/^\s{1,4}(?:\/\s{1,4})?/.exec(text.slice(marked, marked + 9))?.[0].length ?? text.length))) return { nameAt, start, end: marked, quote: undefined, masks: false };

  let end: number;
  if (isList && own !== null) end = listEnd(text, start, own, nameAt);
  // 따옴표로 감싼 JSON 이름 뒤의 맨값은 숫자라 다음 칸 앞까지다.
  else if (close !== undefined && sep === ":" && own === null && map === null) end = testAt(BARE, text, start) ? BARE.lastIndex : start;
  else {
    if (map === null && own === null && sep === ":" && space === "" && /[{[ ,]/.test(text[nameAt - 1] ?? "")) map = "field";
    end = regionEnd(text, start, { nameAt, within: own ?? (close === undefined ? quoteBefore(text, nameAt) : null), own: own !== null, spaces, map });
  }
  if (end <= start) return null;
  const after = quoteAt(text, end);
  return { nameAt, start, end, quote: after === null ? undefined : "\\".repeat(after.level) + after.char, masks: marked === start || !/^[\s,;)\]}]*$/.test(text.slice(marked, end)) };
}

function* headers(text: string): Generator<HeaderValue> {
  HEAD.lastIndex = 0;
  for (let head = HEAD.exec(text); head !== null; head = HEAD.exec(text)) {
    const at = HEAD.lastIndex;
    const value = headerValue(text, head, at);
    if (value?.masks) yield value;
    HEAD.lastIndex = Math.max(at, value?.end ?? 0);
  }
}

// curl의 -b와 --cookie는 "이름=값"이면 쿠키이고 아니면 파일 이름이다. -b는 다른 도구에서도 쓰므로 같은 명령 줄에 curl이 있을 때만 본다.
const CURL = /(?<curl>\bcurl\b)|(?<line>(?<!\\)\r?\n)|(?<=\s)(?:-[a-zA-Z]{0,8}b(?<short>[ \t]{0,4})|--cookie(?:=|[ \t]{1,4}))/g;

function* curlCookies(text: string): Generator<HeaderValue> {
  let inCurl = false;
  CURL.lastIndex = 0;
  for (let found = CURL.exec(text); found !== null; found = CURL.exec(text)) {
    const { curl, line, short } = found.groups!;
    if (curl !== undefined || line !== undefined) {
      inCurl = curl !== undefined;
      continue;
    }
    if (short !== undefined && !inCurl) continue;
    const nameAt = found.index;
    const at = CURL.lastIndex;
    const own = quoteAt(text, at);
    const start = own === null ? at : at + own.level + 1;
    const end = regionEnd(text, start, { nameAt, within: own, own: own !== null, spaces: own === null ? "stop" : "through" });
    if (text.slice(start, end).includes("=")) yield { nameAt, start, end, quote: own === null ? undefined : "\\".repeat(own.level) + own.char };
    CURL.lastIndex = Math.max(at, end);
  }
}

export type HeaderScan = (text: string) => Iterable<HeaderValue>;
export const HEADER_SCANS: readonly HeaderScan[] = [headers, curlCookies];
