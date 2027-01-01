// 비밀 검사: 글에서 자격, 쿠키와 인증 머리글의 값(headers.ts), 이메일, tailnet 이름, Tailscale 주소를 찾아 그 자리를 가린다. 관측 중계의 응답, 진단 메모, 결과 보관, 현관에 내는 답이 같은 규칙을 쓰고, 중계는 여기에 더 가리는 규칙을 더한다(scanField).
// 결과에는 종류와 수만 있고 원문이나 그 해시는 없다. 부르는 쪽은 "가려서 써도 됨"(masked)과 "글을 쓰면 안 됨"(blocked)을 verdict로 가른다.
// 이름을 보고 가리는 규칙만 자리표시뿐인 값($TOKEN, <토큰>, ****)을 남긴다. 받는 꼴은 아래 PLACEHOLDER에 있다.
// 꼴로 찾는 검사라 완전하지 않다. 이름도 꼴도 없는 값("login failed for hunter"), 소문자 16진 비밀(digest와 구별되지 않는다), 비밀을 뜻하지 않는 이름의 값(PIN=1234, 쿠키 밖의 session=…)은 못 잡는다. 그런 값은 나온 칸의 자리로 가려야 한다.
//
// 가릴 자리는 늘 받은 글의 자리로 기억하고(Draft), 자르는 것은 그 자리를 모두 모은 뒤 한 번이다. 다른 검사가 찾은 자리(scanField의 outside)도 같은 글의 자리로 받아 합친다.
// 한 검사가 먼저 지운 글을 다른 검사가 보면, 앞의 것이 지운 이름이나 값이 뒤의 것의 단서였을 때 나머지가 샌다.
import { HEADER_SCANS, type HeaderScan, type HeaderValue, NEIGHBOR } from "./headers.ts";
import { hasMark, isMark, markEnd, maskOf, NOT_MASKED, NOT_MASKED_USER } from "./mark.ts";
import { LOGIN_NAME, SENSITIVE_NAME, VALKEY_AUTH } from "./names.ts";
import { openEnds } from "./open-end.ts";

export type FindingKind = "credential" | "assignment" | "email" | "tailnet_host" | "tailscale_ip" | "opaque" | "encoded";

export interface Finding {
  readonly kind: FindingKind;
  readonly count: number;
}

export type ScanResult =
  | { readonly verdict: "clean"; readonly text: string }
  | { readonly verdict: "masked"; readonly text: string; readonly findings: readonly Finding[] }
  // split_credential: 조각을 이으면 자격이 되는데 가릴 자리를 짚을 수 없다. residual: 가린 뒤에도 비밀 꼴이 남았다.
  | { readonly verdict: "blocked"; readonly reason: "split_credential" | "residual"; readonly findings: readonly Finding[] };

// 글의 자리 [처음, 끝).
export type Range = readonly [start: number, end: number];

interface Rule {
  readonly kind: FindingKind;
  readonly pattern: RegExp;
  // 가릴 값 앞뒤에 남길 글의 묶음 이름은 before·after다. 없으면 맞은 글 전체를 가린다.
  readonly accept?: (match: string) => boolean;
}

// 값의 끝을 정규식 하나로 정할 수 없는 것. 가릴 자리만 돌려준다.
interface ScanRule {
  readonly kind: FindingKind;
  readonly scan: HeaderScan;
}

// 되풀이에는 모두 상한이 있거나 앞 경계(lookbehind)가 있다. 둘 다 없으면 긴 글에서 시작 자리마다 끝까지 훑어 제곱으로 느려진다.
const PREFIXED = [
  "gh[pousr]_[A-Za-z0-9]{16,255}",
  "github_pat_[A-Za-z0-9_]{16,255}",
  "glpat-[A-Za-z0-9_-]{16,255}",
  "sk-[A-Za-z0-9_-]{16,255}",
  "[rs]k_(?:live|test)_[A-Za-z0-9]{16,255}",
  "xox[abeoprs]-[A-Za-z0-9-]{8,255}",
  "xapp-[A-Za-z0-9-]{8,255}",
  "tskey-[A-Za-z0-9-]{8,255}",
  "(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])",
  "AIza[A-Za-z0-9_-]{20,255}",
  "ya29\\.[A-Za-z0-9_-]{16,2048}",
  "GOCSPX-[A-Za-z0-9_-]{16,255}",
  "gl(?:sa|c)_[A-Za-z0-9_=+/-]{16,1024}",
  "(?:npm|hf|dckr_pat)_[A-Za-z0-9_-]{16,255}",
  "AGE-SECRET-KEY-1[A-Z0-9]{16,255}",
  // 머리가 JSON 객체인 JWT. 서명 칸이 잘렸어도 본문에 주장이 남으므로 두 칸부터 잡는다.
  "eyJ[A-Za-z0-9_-]{8,4096}\\.[A-Za-z0-9_-]{8,8192}(?:\\.[A-Za-z0-9_-]{0,4096})?",
  // Discord 봇 토큰과 Telegram 봇 토큰.
  "[A-Za-z0-9]{23,28}\\.[A-Za-z0-9_-]{6,7}\\.[A-Za-z0-9_-]{27,45}",
  "[0-9]{8,10}:[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])",
].join("|");

// 주소 속 자격(스킴://이름:비밀번호@). 비밀번호에 @가 들 수 있어 마지막 @까지이고, "호스트:포트/이름@digest"는 자격이 아니다.
// 비밀번호에는 따옴표도 들 수 있다. 뒤에 닫는 표시나 다음 글자 묶음이 이어질 때만 주소를 감싼 따옴표로 본다.
const URL_SCHEME = /[a-z][a-z0-9+.-]{0,30}:\/\//gi;
const URL_NAME_MAX = 256;
const URL_PASSWORD_MAX = 512;
const URL_LOGIN = new RegExp(`[^\\s/:?#]{0,${URL_NAME_MAX}}(?::(?!\\d{1,5}[/?#])\\S{1,${URL_PASSWORD_MAX}}|[^\\s/?#]{0,${URL_NAME_MAX}})`, "y");
// URL_LOGIN이 맞을 수 있는 가장 긴 글: 이름, 콜론, 비밀번호.
const URL_LOGIN_MAX = URL_NAME_MAX + 1 + URL_PASSWORD_MAX;
const URL_CLOSED = /["'](?=[)\]}>.,;:]{0,8}(?:\s|$)|[)\]},;:]{1,8}\\*["'{[<])/g;

// from부터 pattern이 처음 맞는 자리(없으면 Infinity). from이 줄지 않게 불러야 한다: 찾은 자리를 지나기 전에는 다시 찾지 않아, 부르는 수가 많아도 글을 한 번만 훑는다.
function nextIn(text: string, pattern: RegExp): (from: number) => number {
  let at = -1;
  return (from) => {
    if (at < from) {
      pattern.lastIndex = from;
      at = pattern.exec(text)?.index ?? Infinity;
    }
    return at;
  };
}

function* urlLogins(text: string): Generator<HeaderValue> {
  URL_SCHEME.lastIndex = 0;
  // 스킴이 촘촘한 글에서 스킴마다 URL_LOGIN_MAX만큼 되풀이해 훑지 않게, 볼 자리를 먼저 찾아 둔다.
  const nextAt = nextIn(text, /@/g);
  const nextClosed = nextIn(text, URL_CLOSED);
  // 여는 따옴표가 스킴 바로 앞에 있으면 같은 따옴표 뒤의 >도 주소의 끝이다(<a href="주소">).
  const nextTagEnd: Readonly<Record<string, (from: number) => number>> = { '"': nextIn(text, /">/g), "'": nextIn(text, /'>/g) };
  for (let scheme = URL_SCHEME.exec(text); scheme !== null; scheme = URL_SCHEME.exec(text)) {
    const start = URL_SCHEME.lastIndex;
    const end = Math.min(start + URL_LOGIN_MAX, nextClosed(start), nextTagEnd[text[scheme.index - 1] ?? ""]?.(start) ?? Infinity);
    // 맨 앞의 @는 자격이 빈 주소라 세지 않는다.
    if (nextAt(start + 1) >= end) continue;
    const marked = markEnd(text, start);
    if (marked > start && text[marked] === "@") continue;
    URL_LOGIN.lastIndex = start;
    const at = (URL_LOGIN.exec(text)?.[0] ?? "").slice(0, end - start).lastIndexOf("@");
    if (at <= 0) continue;
    yield { nameAt: scheme.index, start, end: start + at, quote: undefined };
    URL_SCHEME.lastIndex = start + at;
  }
}

const CREDENTIAL_RULES: readonly (Rule | ScanRule)[] = [
  { kind: "credential", pattern: /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----|$)/g },
  { kind: "credential", pattern: /(?:https?:\/\/)?(?:discord(?:app)?\.com\/api(?:\/v\d{1,2})?\/webhooks|hooks\.slack\.com\/(?:services|workflows)|hc-ping\.com)\/[A-Za-z0-9_\/-]{8,512}/g },
  // ACME HTTP-01 경로의 토큰은 그 도메인의 발급 권한을 보이는 값이다. Ingress 규칙과 메시지에 그대로 나온다.
  { kind: "credential", pattern: /(?<before>\/\.well-known\/acme-challenge\/)(?!\[masked)[^\s"'<>]{1,512}/g },
  { kind: "credential", scan: urlLogins },
  // 스킴 없는 Go의 MySQL 접속 글(이름:비밀번호@tcp(주소)/DB).
  { kind: "credential", pattern: new RegExp(`(?<before>(?<![A-Za-z0-9_.-])(?!masked:[a-z_]{1,20}\\]@)[A-Za-z0-9_.-]{1,64}:)${NOT_MASKED_USER}[^\\s"']{1,256}(?=@(?:tcp6?|unix|udp)\\()`, "g") },
  // 명령줄 도구가 이름 없이 받는 비밀번호. 숫자끼리의 -u(uid:gid)는 자격이 아니다.
  { kind: "credential", pattern: new RegExp(`(?<before>(?<!\\S)(?:-u|--user)[ =]{0,2}(?!["']?\\d+:\\d+(?!\\S))(?<quote>\\\\?["'])[^\\s:"']{1,64}:)${NOT_MASKED}(?:(?!\\k<quote>)[^\\n]){1,256}`, "g") },
  { kind: "credential", pattern: new RegExp(`(?<before>(?<!\\S)(?:-u|--user)[ =]{0,2}(?!\\d+:\\d+(?!\\S))[^\\s:"']{1,64}:)${NOT_MASKED}[^\\s"']{1,256}`, "g") },
  { kind: "credential", pattern: new RegExp(`(?<before>\\b(?:(?:redis|valkey|keydb)-cli\\b[^\\n|;&]{0,256}?\\s-a\\s{1,4}|(?:mysql|mariadb)(?:dump|admin)?\\b[^\\n|;&]{0,256}?\\s-p|sshpass\\s{1,4}-p\\s{0,4})["']?)${NOT_MASKED}[^\\s"']{1,256}`, "g") },
  { kind: "credential", pattern: new RegExp(`(?<before>\\b(?:${VALKEY_AUTH})(?:\\\\{0,8}["'])?[ \\t=]{1,4}(?:\\\\{0,8}["'])?)${NOT_MASKED}(?:[^\\s"'\\\\]|\\\\(?!["'])){1,256}`, "gi") },
  { kind: "credential", pattern: new RegExp(`(?<![A-Za-z0-9_])(?:${PREFIXED})`, "g") },
  { kind: "credential", pattern: /(?<before>\b(?:bearer|basic)\s{1,4})(?=[^\s"',]{0,64}[0-9A-Z=])[A-Za-z0-9._~+\/=-]{8,8192}/gi, accept: (match) => /\s[^\s]*[0-9A-Z=]/.test(match) },
];

// 따옴표로 감싼 값의 글자들. 역슬래시는 뒤의 글자와 함께 읽어 값 속의 따옴표(ab\"cd)에서 멈추지 않는다. 글에 한 번 더 담긴 값(\"ab\\\"cd\")은 역슬래시도 두 개씩이다.
const IN_QUOTES = `(?:\\\\[^\\n]|(?!\\k<quote>)[^\\n\\\\]){1,4096}`;
const IN_ESCAPED_QUOTES = `(?:\\\\\\\\(?:\\\\[^\\n]|[^\\n\\\\])|(?!\\k<quote>)[^\\n]){1,4096}`;

// 목록으로 찍은 인자에서 옵션과 그 값(['--token', '값'], ["--token" "값"], ("--token", "값")). 값 없는 옵션 뒤에는 다음 옵션이 오므로 영문자뿐인 옵션 이름은 값으로 보지 않는다. 숫자가 섞이면 -로 시작하는 무작위 값과 갈리지 않는다.
const NOT_OPTION = `(?!(?:--[a-z-]{0,40}|-[a-z])(?:\\\\?["']|=))`;
const listedRules = (name: string): readonly Rule[] => [
  { kind: "assignment", pattern: new RegExp(`(?<before>(?<=["'])--?[\\w.-]{0,40}?${name}["'],?${NEIGHBOR}(?<quote>["'])${NOT_MASKED}${NOT_OPTION})${IN_QUOTES}`, "gi") },
  { kind: "assignment", pattern: new RegExp(`(?<before>(?<=["'])--?[\\w.-]{0,40}?${name}\\\\["'],?${NEIGHBOR}(?<quote>\\\\["'])${NOT_MASKED}${NOT_OPTION})${IN_ESCAPED_QUOTES}`, "gi") },
];

const assignmentRules = (name: string, next = `--|${name}\\\\{0,8}["']?\\s?[:=]`): readonly Rule[] => [
  // 이름="값", "이름":"값", 이스케이프된 따옴표까지. 닫는 따옴표가 없으면(잘린 글) 줄 끝까지다.
  { kind: "assignment", pattern: new RegExp(`(?<before>${name}\\\\?["']?\\s?[:=]\\s?(?<quote>["'])${NOT_MASKED})${IN_QUOTES}`, "gi") },
  { kind: "assignment", pattern: new RegExp(`(?<before>${name}\\\\?["']?\\s?[:=]\\s?(?<quote>\\\\["'])${NOT_MASKED})${IN_ESCAPED_QUOTES}`, "gi") },
  // ${이름}의 }는 값의 끝이 아니다. 거기서 끊으면 뒤에 붙은 값(${X}hunter2)이 남는다. 뒤에 값이 붙은 다음 비밀의 이름은 삼키지 않는다: 삼키면 그 값이 남는다.
  { kind: "assignment", pattern: new RegExp(`(?<before>${name}\\s?=\\s?)${NOT_MASKED}[^\\s"'&;,)}\\\\]{1,4096}(?:(?<=\\$\\{[^\\s"'{}]{0,256})\\}(?!${next})(?:(?!${next})[^\\s"'&;,)}\\\\]){0,4096}){0,64}`, "gi") },
  // Go가 묶음을 찍은 꼴({Password:값 Host:db}, map[token:값]). 값에 공백이 들 수 있어 다음 칸이나 닫는 괄호까지 보고, 없으면 낱말 하나다. 콜론 규칙보다 먼저 봐야 공백 앞의 첫 낱말만 가리고 끝나지 않는다.
  { kind: "assignment", pattern: new RegExp(`(?<before>(?<=[{\\[ ,][A-Za-z0-9_]{0,40})${name}:)${NOT_MASKED}(?![\\s/])(?:[^\\n{}\\[\\]]{1,512}?(?=\\s[A-Za-z_][A-Za-z0-9_]{0,40}:\\S|[}\\]])|[^\\s"',;{}\\[\\]]{1,4096})`, "gi") },
  // 콜론은 사람이 쓴 문장에도 나온다("invalid token: expired"). 값에 숫자가 있거나 그 줄이 "이름: 값"뿐일 때만 값으로 본다. "secret: 네임스페이스/이름: 까닭"은 Secret의 이름이다.
  { kind: "assignment", pattern: new RegExp(`(?<before>${name}:\\s?)${NOT_MASKED}(?=[^\\s"',;]{0,256}[0-9])[^\\s"',;]{6,4096}`, "gi"), accept: (match) => !/^secret:\s?[a-z0-9-]+\/[a-z0-9.-]+:$/.test(match) },
  // YAML에서 값이 다음 줄에 온 꼴. 이어지는 같은 들여쓰기의 줄까지다. 다음 줄이 "이름:"이면 묶음이다. 한 줄 규칙보다 먼저 봐야 "password: |"의 |만 가리고 끝나지 않는다.
  { kind: "assignment", pattern: new RegExp(`(?<before>${name}["']?:[ \\t]{0,8}(?:[|>][+-]?[ \\t]{0,8})?(?:\\r?\\n|\\\\n)(?<indent>[ \\t]{1,64}))${NOT_MASKED}(?![\\w.-]{1,128}:(?:\\s|$))[^\\s][^\\n]{0,4096}(?:\\n\\k<indent>[^\\n]{1,4096}){0,64}`, "gi") },
  { kind: "assignment", pattern: new RegExp(`(?<before>^[ \\t]{0,64}[A-Za-z0-9_.-]{0,64}?${name}:[ \\t]{1,8})${NOT_MASKED}(?![|>][+-]?[ \\t]{0,8}$)[^\\s"']{1,4096}(?=[ \\t]{0,8}$)`, "gim") },
  // 따옴표 없는 JSON 숫자.
  { kind: "assignment", pattern: new RegExp(`(?<before>${name}\\\\?["']\\s?:\\s?)-?[0-9][0-9.eE+-]{0,64}`, "gi") },
  // 긴 옵션 뒤에 공백을 두고 준 값. 따옴표로 감싼 것은 위의 이름="값"과 같은 규칙으로 읽는다.
  { kind: "assignment", pattern: new RegExp(`(?<before>--[a-z0-9-]{0,40}?${name}\\s{1,4}(?<quote>["'])${NOT_MASKED})${IN_QUOTES}`, "gi") },
  { kind: "assignment", pattern: new RegExp(`(?<before>--[a-z0-9-]{0,40}?${name}\\s{1,4}(?<quote>\\\\["'])${NOT_MASKED})${IN_ESCAPED_QUOTES}`, "gi") },
  { kind: "assignment", pattern: new RegExp(`(?<before>--[a-z0-9-]{0,40}?${name}\\s{1,4})${NOT_MASKED}(?!-|\\\\{1,8}["'])[^\\s"']{1,4096}`, "gi") },
  ...listedRules(name),
];

// SQL이 역할의 비밀번호를 정하는 꼴(ALTER ROLE app PASSWORD '값'). 이름과 값 사이에 =도 :도 없다. 값 속의 작은따옴표는 둘로 적는다.
const SQL_PASSWORD: Rule = { kind: "assignment", pattern: new RegExp(`(?<before>\\bPASSWORD\\s{1,8}(?<quote>\\\\?')${NOT_MASKED})(?:\\k<quote>\\k<quote>|(?!\\k<quote>)[^\\n]){1,4096}`, "gi") };
// PostgreSQL의 제약 오류(Key (id, token)=(3, 값) already exists.). 값마다 어느 칸인지 가를 수 없어(값에도 쉼표가 든다) 칸 하나라도 비밀을 뜻하면 모두 가린다. 칸은 식(lower(token))일 수 있다.
const KEY_COLUMNS = "(?:[^()\\n]|\\([^()\\n]{0,128}\\)){1,512}\\)=\\(";
const KEY_END = `\\)(?: (?:already exists|is |conflicts with )|\\.(?:\\\\?["']|\\n|$))`;
const SQL_KEY: Rule = {
  kind: "assignment",
  pattern: new RegExp(`(?<before>\\bKey \\((?=${KEY_COLUMNS})(?=(?:(?!\\)=\\()[^\\n]){0,512}?(?:${SENSITIVE_NAME}|${LOGIN_NAME})(?![A-Za-z0-9_]))${KEY_COLUMNS})${NOT_MASKED}(?:(?!${KEY_END})[^\\n]){1,4096}`, "gi"),
};

// 쿠키와 세션의 규칙은 비밀 이름의 규칙이 다 가린 글에 건다. 순서가 바뀌면 "session_id= token: 값"에서 token:까지를 세션 값으로 가려 뒤의 값이 이름을 잃고 남는다.
const ASSIGNMENT_RULES: readonly (Rule | ScanRule)[] = [
  ...assignmentRules(SENSITIVE_NAME),
  ...HEADER_SCANS.map((scan) => ({ kind: "assignment", scan }) as const),
  ...assignmentRules(LOGIN_NAME),
  SQL_PASSWORD,
  SQL_KEY,
  // OAuth의 인가 코드. code는 오류 번호나 나라에도 쓰는 이름이라 주소의 질의에서 여섯 자부터만 본다. JSON은 &를 \u0026으로도 적는다. 대문자와 밑줄뿐인 값(INVALID_ARGUMENT)은 오류의 이름이다.
  { kind: "assignment", pattern: new RegExp(`(?<before>(?:[?&]|&amp;|\\\\u0026)code=)${NOT_MASKED}[^\\s"'&#<>\\\\]{6,4096}`, "gi"), accept: (match) => !/^[^=]*=[A-Z_]+[),.;:\]}*`]*$/.test(match) },
  // curl -v가 받은 쿠키를 적는 줄. 값에도 따옴표가 들 수 있어 뒤의 고정 글까지다.
  { kind: "assignment", pattern: new RegExp(`(?<before>\\b(?:Added|Replaced) cookie [^\\s="]{1,256}=(?<quote>\\\\{0,8}"))${NOT_MASKED}(?:(?!\\k<quote> for domain )[^\\n]){1,8192}`, "g") },
];

// 자리표시로 보는 값. 새로 보이게 되는 글자가 이 꼴뿐이도록 낱말까지 닫아 둔다: "$ECRET123"이나 "<hunter2secret>" 같은 진짜 암호는 모양만으로 자리표시와 갈리지 않는다.
// 기본값이 든 ${이름:-값}, 소문자 이름, 이름이 아닌 식(${a.b}, $(명령))은 진짜 값을 담을 수 있어 받지 않는다.
const ENV_WORD = "(?:TOKENS?|PASSWORD|PASSWD|PASSPHRASE|PASS|PWD|PW|SECRETS?|KEY|PAT|CREDENTIALS?|CREDS|VAR|VALUE)";
const ENV_NAME = `(?=(?:[A-Z0-9]{1,16}_){0,5}${ENV_WORD}(?![A-Z0-9]))[A-Z]{1,16}(?:_(?:[A-Z]{1,16}|[0-9]{1,2})){0,5}(?![A-Za-z0-9_])`;
const HINT_WORDS = "your|my|the|new|real|actual|bot|api|app|access|auth|client|admin|user|db|database|secret|token|password|passwd|passphrase|pass|key|value|credentials?|placeholder|here|redacted|hidden|masked";
const KOREAN_HINT_WORDS = "여기에|여기|실제|진짜|새|내|본인|발급받은|발급한|값|토큰|비밀번호|암호|비밀|시크릿|키|입력|봇|관리자";
const hintOf = (words: string) => `<(?:${words})(?:[ _-](?:${words})){0,3}>`;
const PLACEHOLDER = `(?:\\$${ENV_NAME}|\\$\\{${ENV_NAME}\\}|${hintOf(HINT_WORDS)}|${hintOf(HINT_WORDS.toUpperCase())}|${hintOf(KOREAN_HINT_WORDS)}|\\*{3,64}|\\.{3,6}|…{1,2})`;
// 닫는 따옴표 뒤에 글자가 붙으면 셸은 한 값으로 잇는다("$TOKEN"hunter2). 조사는 글에 섞인 코드(`token=$TOKEN`을)에서 온다.
const AFTER_QUOTE = "(?:(?:을|를|은|는|이|가|의|에|로|으로|와|과|도|만|나|이나|란|이란|처럼|같은|라고|이라고|에서|부터|까지)(?=[\\s,]|$)|(?=[\\s,;)}\\]`]|$))";
const PLACEHOLDER_IN_QUOTES = new RegExp(`${PLACEHOLDER}(?=(?<quote>\\\\?["'])${AFTER_QUOTE})`, "y");
const PLACEHOLDER_QUOTED = new RegExp(`(?:(?<own>["'\`])${PLACEHOLDER}\\k<own>|${PLACEHOLDER}\`)${AFTER_QUOTE}`, "y");
const PLACEHOLDER_BARE = new RegExp(`${PLACEHOLDER}[,;)}\\]]{0,4}(?=\\s|$)`, "y");
const LINE_BREAKS = /[ \t]*(?:\r?\n[ \t]*)+/y;
const LINE_START = /[ \t]*(?:- +)*/y;

const matchAt = (pattern: RegExp, text: string, at: number): RegExpExecArray | null => {
  pattern.lastIndex = at;
  return pattern.exec(text);
};

// YAML은 이름보다 깊게 들여 쓴 다음 줄을 같은 값으로 잇는다.
function continuesBelow(text: string, nameAt: number, valueEnd: number): boolean {
  const breaks = matchAt(LINE_BREAKS, text, valueEnd)?.[0];
  if (breaks === undefined || valueEnd + breaks.length === text.length) return false;
  const lineAt = nameAt === 0 ? 0 : text.lastIndexOf("\n", nameAt - 1) + 1;
  return breaks.length - breaks.lastIndexOf("\n") - 1 > (matchAt(LINE_START, text, lineAt)?.[0].length ?? 0);
}

// 가릴 값(valueAt부터) 전체가 자리표시 하나인가. 규칙이 잡은 값은 }나 공백에서 끊기므로 글에서 다시 읽고, 읽은 자리가 값을 다 덮을 때만 참이다.
function isPlaceholder(text: string, nameAt: number, valueAt: number, value: string, quote: string | undefined): boolean {
  const { length } = value.trimEnd();
  if (quote !== undefined) {
    const inside = matchAt(PLACEHOLDER_IN_QUOTES, text, valueAt);
    return inside !== null && inside.groups?.quote === quote && inside[0].length === length;
  }
  const quoted = matchAt(PLACEHOLDER_QUOTED, text, valueAt);
  if (quoted !== null) return quoted[0].length >= length;
  const bare = matchAt(PLACEHOLDER_BARE, text, valueAt);
  return bare !== null && bare[0].length >= length && !continuesBelow(text, nameAt, valueAt + bare[0].length);
}

// 이 저장소의 공개 검사는 파일에 적힌 Tailscale 주소를 모두 막는다. 규칙의 상수도 조각으로 두고 실행 때 잇는다.
const ULA_PREFIX = ["fd7a", "115c", "a1e0"].join(":");
const SHARED_ADDRESSES: ReadonlySet<string> = new Set([`${["100", "64", "0", "0"].join(".")}/10`, Array(4).fill("100").join(".")]);

const PLACE_RULES: readonly Rule[] = [
  // git@은 SSH 주소의 고정 계정이고, 끝이 .service 등이면 systemd 유닛(getty@tty1.service)이다.
  {
    kind: "email",
    pattern: /(?<![A-Za-z0-9._%+-])(?!git@)[A-Za-z0-9._%+-]{1,128}@(?:[A-Za-z0-9-]{1,63}\.){1,8}[A-Za-z]{2,24}(?![A-Za-z0-9])/g,
    accept: (match) => !/@[A-Za-z0-9-]+\.(?:service|socket|timer|mount|slice|scope|target)$/.test(match),
  },
  // 뒤에 라벨이 이어지면(.ts.network, .ts.net.example) 다른 도메인이다.
  { kind: "tailnet_host", pattern: /(?<![a-z0-9.-])(?:[a-z0-9-]{1,63}\.){1,8}ts\.net(?![a-z0-9-]|\.[a-z0-9])/gi },
  {
    kind: "tailscale_ip",
    pattern: /(?<![0-9.])100([.-])(?:6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\1[0-9]{1,3}\1[0-9]{1,3}(?:\/[0-9]{1,2})?(?![0-9]|\.[0-9])/g,
    // 대역 표기와 모든 tailnet이 함께 쓰는 DNS 주소는 장비 주소가 아니다.
    accept: (match) => !SHARED_ADDRESSES.has(match),
  },
  { kind: "tailscale_ip", pattern: new RegExp(`${ULA_PREFIX}:[0-9a-f:]{0,40}[0-9a-f][0-9a-f:]{0,40}`, "gi"), accept: (match) => match.toLowerCase() !== `${ULA_PREFIX}::53` },
];

// 대소문자와 숫자가 섞인 긴 토막은 꼴을 몰라도 무작위 값으로 본다. 쿠버네티스의 이름, UID, digest, 커밋은 소문자라 걸리지 않는다.
const OPAQUE_RULE: Rule = {
  kind: "opaque",
  pattern: /(?<![A-Za-z0-9+\/_-])[A-Za-z0-9+\/_-]{24,}={0,2}/g,
  // 경로처럼 짧은 낱말을 /로 이은 글과, 시각 표기의 T 하나만 대문자인 백업 이름은 뺀다.
  accept: (match) => match.split("/").some((part) => part.length >= 20 && /[a-z]/.test(part) && /(?:[A-Z][^A-Z]*){3}/.test(part) && /[0-9]/.test(part)),
};

const SHAPE_RULES: readonly (Rule | ScanRule)[] = [...CREDENTIAL_RULES, ...PLACE_RULES];
const DIRECT_RULES: readonly (Rule | ScanRule)[] = [...CREDENTIAL_RULES, ...ASSIGNMENT_RULES, ...PLACE_RULES, OPAQUE_RULE];
// 끝을 모르는 값을 남은 줄이나 칸까지 가리는 규칙은 이미 가린 자리를 넓히므로 맨 뒤다. 그 앞의 것은 YAML 목록의 "- 이름: 값"이다: 사람이 쓴 글에서는 흔한 글머리("- token: 만료됨")라 중계의 칸에서만 본다.
const FIELD_RULES: readonly (Rule | ScanRule)[] = [
  ...DIRECT_RULES,
  { kind: "assignment", pattern: new RegExp(`(?<before>^[ \\t]{0,64}(?:- {1,8}){1,8}[A-Za-z0-9_.-]{0,64}?${SENSITIVE_NAME}:[ \\t]{1,8})${NOT_MASKED}[^\\s"']{1,4096}(?=[ \\t]{0,8}$)`, "gim") },
  { kind: "assignment", scan: openEnds },
];

// 글의 자리와 그 자리에 낼 글(mark). cut은 다른 검사가 준 자리, invisible은 가린 것이 아니라 보이지 않는 글자를 뺀 자리(mark는 빈 글이나 빈칸), 나머지는 이 검사의 종류다.
export interface Span {
  readonly start: number;
  readonly end: number;
  readonly kind: FindingKind | "cut" | "invisible";
  readonly mark: string;
}

// 바탕 글과 그 글에서 가릴 자리들. 규칙은 지금까지의 자리를 표시로 바꾼 글(text)을 보고, 찾은 자리는 바탕 글의 자리로 옮겨 담는다.
class Draft {
  readonly #base: string;
  #spans: readonly Span[] = [];
  // 자리마다 text에서 표시가 시작하는 곳.
  #at: readonly number[] = [];
  text: string;

  constructor(base: string) {
    this.#base = base;
    this.text = base;
  }

  // found는 text의 자리이고 앞에서부터 겹치지 않는다. 표시에 걸친 자리는 그 표시가 가린 자리 전체로 넓힌다.
  add(found: readonly Span[]): void {
    if (found.length === 0) return;
    const spans: Span[] = [];
    let next = 0;
    // text에서 표시 뒤의 글자와 바탕 글의 자리 차이.
    let shift = 0;
    const endOf = (index: number) => this.#at[index]! + this.#spans[index]!.mark.length;
    const pass = () => {
      shift = this.#spans[next]!.end - endOf(next);
      next += 1;
    };
    for (const { start, end, kind, mark } of found) {
      while (next < this.#spans.length && endOf(next) <= start) {
        spans.push(this.#spans[next]!);
        pass();
      }
      const inside = next < this.#spans.length && this.#at[next]! <= start;
      const from = inside ? this.#spans[next]!.start : start + shift;
      let to = end + shift;
      while (next < this.#spans.length && this.#at[next]! < end) {
        to = Math.max(endOf(next), end) - endOf(next) + this.#spans[next]!.end;
        pass();
      }
      spans.push({ start: from, end: to, kind, mark });
    }
    this.#set([...spans, ...this.#spans.slice(next)]);
  }

  // 바탕 글의 자리로 받은 것을 합친다. 겹치거나 맞닿은 자리는 하나로 잇고, 표시는 가장 앞에서 시작한 것(같으면 cut)의 것이다.
  merge(cuts: readonly Range[], mark: string): void {
    if (cuts.length === 0) return;
    const all = [...cuts.map(([start, end]): Span => ({ start, end, kind: "cut", mark })), ...this.#spans].sort((a, b) => a.start - b.start || Number(b.kind === "cut") - Number(a.kind === "cut") || b.end - a.end);
    const spans: Span[] = [];
    let last: Span | undefined;
    let hasCut = false;
    for (const span of all) {
      if (last !== undefined && (span.start < last.end || (span.start === last.end && (hasCut || span.kind === "cut")))) {
        last = { ...last, end: Math.max(last.end, span.end) };
        spans[spans.length - 1] = last;
        hasCut ||= span.kind === "cut";
        continue;
      }
      last = span;
      hasCut = span.kind === "cut";
      spans.push(span);
    }
    this.#set(spans);
  }

  get spans(): readonly Span[] {
    return this.#spans;
  }

  count(kind: Span["kind"]): number {
    return this.#spans.reduce((sum, span) => sum + Number(span.kind === kind), 0);
  }

  #set(spans: readonly Span[]): void {
    const at: number[] = [];
    let out = "";
    let from = 0;
    for (const { start, end, mark } of spans) {
      out += this.#base.slice(from, start);
      at.push(out.length);
      out += mark;
      from = end;
    }
    this.#spans = spans;
    this.#at = at;
    this.text = out + this.#base.slice(from);
  }
}

function* valuesOf(rule: Rule | ScanRule, text: string): Generator<HeaderValue> {
  if ("scan" in rule) return yield* rule.scan(text);
  for (const match of text.matchAll(rule.pattern)) {
    if (rule.accept !== undefined && !rule.accept(match[0])) continue;
    const { before = "", quote } = (match.groups ?? {}) as { before?: string; quote?: string };
    yield { nameAt: match.index, start: match.index + before.length, end: match.index + match[0].length, quote };
  }
}

// 푼 글(base64, %40)은 토막 전체를 가리거나 남긴다. 거기서 자리표시를 봐주면 옆의 글까지 드러나므로 "mask"로 부른다.
// 가린 값마다 onValue를 부른다. 이미 표시뿐인 값은 가릴 것이 없어 세지 않는다.
function applyRules(draft: Draft, rules: readonly (Rule | ScanRule)[], counts: Map<FindingKind, number>, placeholders: "keep" | "mask", onValue?: (value: string) => void): void {
  for (const rule of rules) {
    const { text } = draft;
    const { kind } = rule;
    const found: Span[] = [];
    for (const { nameAt, start, end, quote } of valuesOf(rule, text)) {
      const value = text.slice(start, end);
      if (placeholders === "keep" && kind === "assignment" && isPlaceholder(text, nameAt, start, value, quote)) continue;
      if (isMark(value)) continue;
      counts.set(kind, (counts.get(kind) ?? 0) + 1);
      onValue?.(value);
      found.push({ start, end, kind, mark: maskOf(kind) });
    }
    draft.add(found);
  }
}

const hits = (text: string, rules: readonly (Rule | ScanRule)[], placeholders: "keep" | "mask"): boolean => {
  const counts = new Map<FindingKind, number>();
  applyRules(new Draft(text), rules, counts, placeholders);
  return counts.size > 0;
};

const PRINTABLE = /^[\t\n\r\x20-\x7e\u00a0-\uffff]*$/;

function decodeBase64(token: string): string | null {
  try {
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(token, "base64"));
    return PRINTABLE.test(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

// 한 겹만 푼다. 푼 글에 비밀이 있으면 감싼 토막 전체를 가린다(푼 글의 자리를 원문의 자리로 옮길 수 없다).
function maskEncoded(draft: Draft, counts: Map<FindingKind, number>): void {
  const mask = (pattern: RegExp, decode: (token: string) => string | null): void => {
    const found: Span[] = [];
    for (const { 0: token, index } of draft.text.matchAll(pattern)) {
      const decoded = decode(token);
      if (decoded === null || !hits(decoded, DIRECT_RULES, "mask")) continue;
      counts.set("encoded", (counts.get("encoded") ?? 0) + 1);
      found.push({ start: index, end: index + token.length, kind: "encoded", mark: maskOf("encoded") });
    }
    draft.add(found);
  };
  mask(/(?<![A-Za-z0-9+\/_-])[A-Za-z0-9+\/_-]{16,}={0,2}/g, decodeBase64);
  if (!/%[0-9a-f]{2}/i.test(draft.text)) return;
  mask(/[^\s"'<>]+/g, (token) => (/%[0-9a-f]{2}/i.test(token) ? token.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))) : null));
}

// 색을 입히는 ANSI 이스케이프. JSON이나 %q로 옮겨 적힌 로그에는 ESC가 글자(\u001b, \x1b, \033, \e)로 남는다.
// 규격의 중간 글자는 단말이 실제로 쓰는 셋(커서 모양, 초기화, 모드 물음)만 받는다. 모두 받으면 "ESC[ password"나 "ESC[--token"에서 비밀의 머리글자까지 먹고, 따옴표를 넘으면 JSON의 칸 경계가 사라진다.
// 끝 글자에서 괄호를 뺀다: "ESC[{Password:값}"의 괄호가 사라지면 묶음의 규칙이 듣지 않는다. 대소문자를 가린다: 문자 집합 선택은 대문자와 숫자로만 끝나, 소문자까지 받으면 "ESC(password"의 p를 먹는다.
const ANSI = /(?:(?:\x1b|(?<!\\)\\+(?:u001[bB]|x1[bB]|033|[eE]))(?:\[[0-?]*(?: q|[!$]p|[@-Za-z~])|[()][0-9A-Z])|\x9b[0-?]*(?: q|[!$]p|[@-Za-z~]))+/g;
// 앞에 글자가 붙으면 규칙이 놓치는 비밀의 머리. 앞 경계(\b, lookbehind)가 있는 규칙의 첫 낱말이다.
const SECRET_HEAD = `(?:${PREFIXED}|(?:bearer|basic|(?:redis|valkey|keydb)-cli|(?:mysql|mariadb)(?:dump|admin)?|sshpass|${VALKEY_AUTH})(?![A-Za-z0-9_])|100[.-][0-9]{2,3}[.-])`;
// 색이 바뀌는 자리는 비밀의 가운데일 수도, 앞뒤 낱말과의 경계일 수도 있다. 앞뒤의 글자를 보는 규칙이 있어, 경계인데 붙이면(foo + AKIA…) 비밀을 놓친다.
const STARTS_SECRET = new RegExp(`(?:pass|${SECRET_HEAD})`, "iy");
// 끝 글자로 읽힌 글자부터가 비밀의 머리이면 끝 글자가 빠진 깨진 이스케이프다("ESC[password"). 그 글자는 뒤 낱말의 것으로 남긴다.
const BROKEN_BEFORE = new RegExp(`(?:${SENSITIVE_NAME}|${LOGIN_NAME}|${SECRET_HEAD}|(?:set-|proxy-)?(?:cookie|authorization)|discord|hooks\\.slack|hc-ping|${ULA_PREFIX})`, "iy");
const ENDS_SECRET = /(?:(?:AKIA|ASIA)[A-Z0-9]{16}|[0-9]{8,10}:[A-Za-z0-9_-]{35}|\.ts\.net)$/;

const startsAt = (pattern: RegExp, text: string, at: number): boolean => {
  pattern.lastIndex = at;
  return pattern.test(text);
};

// whole의 at에 있는 이스케이프에서 뺄 끝 자리와, 뺀 자리에 넣을 글.
function ansiCut(match: string, at: number, whole: string): { readonly end: number; readonly gap: string } {
  const before = whole.slice(Math.max(0, at - 64), at);
  const next = at + match.length;
  const end = startsAt(BROKEN_BEFORE, whole, next - 1) ? next - 1 : next;
  const divided = /[A-Za-z0-9_]$/.test(before) && /[A-Za-z0-9_]/.test(whole[end] ?? "") && (ENDS_SECRET.test(before) || startsAt(STARTS_SECRET, whole, end));
  return { end, gap: divided ? " " : "" };
}

// Cf에는 이형 선택자(U+FE0F)와 한글 채움(U+3164) 따위가 없다.
const INVISIBLE = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
// 보이지 않는 글자를 끼워 꼴을 깨뜨린 글도 같은 글로 본다.
// 칸 이름이나 값을 다른 규칙으로 보는 쪽도 이것을 먼저 거쳐야 같은 글을 본다.
// 가린 글에서는 빠지고 clean인 글에는 남으므로, 검사한 글끼리 견주려면 양쪽에서 빼야 한다.
export const withoutInvisible = (text: string): string =>
  text.replace(INVISIBLE, "").replace(ANSI, (match, at: number, whole: string) => {
    const { end, gap } = ansiCut(match, at, whole);
    return gap + whole.slice(end, at + match.length);
  });

// withoutInvisible(input)의 자리로 찾은 것을 input의 자리로 옮긴다. 빼는 규칙은 withoutInvisible과 같은 것이어야 자리가 맞는다.
function onInput(input: string, found: readonly Span[]): readonly Span[] {
  const draft = new Draft(input);
  draft.add([...input.matchAll(INVISIBLE)].map(({ 0: { length }, index }) => ({ start: index, end: index + length, kind: "invisible", mark: "" })));
  const { text } = draft;
  draft.add([...text.matchAll(ANSI)].map(({ 0: match, index }) => {
    const { end, gap } = ansiCut(match, index, text);
    return { start: index, end, kind: "invisible", mark: gap };
  }));
  draft.add(found);
  return draft.spans;
}

// 이어 붙인 글에서는 흔한 낱말도 붙으므로, 머리글자가 분명한 자격만 본다.
const SPLIT = /(?:gh[pousr]_[A-Za-z0-9]{30}|github_pat_[A-Za-z0-9_]{30}|sk-ant-[A-Za-z0-9_-]{20}|xox[abeoprs]-[0-9]{8}|tskey-[a-z]{3,10}-[A-Za-z0-9]{8}|-----BEGIN[A-Z0-9]{0,40}PRIVATEKEY)/;

// 규칙이 값의 끝으로 본 자리가 다음 검사에서는 끝이 아닐 수 있다("secret=[masked:assignment]" 바로 뒤에 다른 이름이 붙은 글). 표시에 붙은 글은 가리지 않고 막을 까닭이 없어 표시와 함께 마저 가린다.
// 표시가 없는 새 값이 나오면 앞의 검사가 무언가 놓친 것이라 null이다. 가릴 때마다 표시 밖의 글자가 줄어 되풀이는 끝나지만, 바깥에서 온 글이 시간을 끌지 못하게 횟수를 정한다.
const SETTLE_PASSES = 4;
function settle(draft: Draft, rules: readonly (Rule | ScanRule)[]): boolean {
  for (let pass = 0; pass < SETTLE_PASSES; pass += 1) {
    const counts = new Map<FindingKind, number>();
    let fresh = false;
    applyRules(draft, rules, counts, "keep", (value) => {
      fresh ||= !hasMark(value);
    });
    if (fresh) return false;
    if (counts.size === 0) return true;
  }
  return false;
}

interface Outside {
  readonly ranges: (text: string) => readonly Range[];
  readonly mark: string;
}

function scan(input: string, rules: readonly (Rule | ScanRule)[], outside?: Outside): { readonly result: ScanResult; readonly cuts: number; readonly spans: readonly Span[] } {
  const text = withoutInvisible(input);
  const draft = new Draft(text);
  const counts = new Map<FindingKind, number>();
  applyRules(draft, rules, counts, "keep");
  maskEncoded(draft, counts);
  const split = SPLIT.test(draft.text.replace(/["'`+,\s\\]+/g, ""));
  const before = outside === undefined ? null : new Map([...counts.keys()].map((kind) => [kind, draft.count(kind)] as const));
  if (outside !== undefined) draft.merge(outside.ranges(text), outside.mark);
  // 다른 검사의 자리에 든 것은 그쪽에서 센다.
  const findings = [...counts].map(([kind, count]) => ({ kind, count: count - (before === null ? 0 : before.get(kind)! - draft.count(kind)) })).filter(({ count }) => count > 0);
  const cuts = draft.count("cut");
  if (split) return { result: { verdict: "blocked", reason: "split_credential", findings }, cuts, spans: [] };
  if (draft.text === text) return { result: { verdict: "clean", text: input }, cuts, spans: [] };
  if (!settle(draft, rules)) return { result: { verdict: "blocked", reason: "residual", findings }, cuts, spans: [] };
  return { result: { verdict: "masked", text: draft.text, findings }, cuts, spans: draft.spans };
}

export const scanText = (input: string): ScanResult => scan(input, DIRECT_RULES).result;

// scanText에 바뀐 자리를 더한 것. spans는 input의 자리이고 앞에서부터 겹치지 않는다: input에서 그 자리를 mark로 바꾸면 result.text다. masked가 아니면 비어 있다.
export function scanSpans(input: string): { readonly result: ScanResult; readonly spans: readonly Span[] } {
  const { result, spans } = scan(input, DIRECT_RULES);
  return { result, spans: spans.length === 0 ? [] : onInput(input, spans) };
}

// 관측 중계의 칸 하나. scanText와 두 가지가 다르다.
// - outside가 같은 글에서 찾은 자리를 함께 가린다. cuts는 그 표시로 나간 자리의 수다.
// - 값이 어디서 끝나는지 분명하지 않으면 남은 줄이나 칸까지 가린다(open-end.ts). 다음 줄까지 지우는 규칙이라 사람에게 가는 답과 칸을 이어서 견주는 결과 검사(result-release.ts)에는 쓰지 않는다.
export function scanField(input: string, outside?: Outside): { readonly result: ScanResult; readonly cuts: number } {
  const { result, cuts } = scan(input, FIELD_RULES, outside);
  return { result, cuts };
}

// 이름과 값이 이웃한 원소로 오는 규칙.
const NEIGHBOR_RULES: readonly (Rule | ScanRule)[] = [...listedRules(SENSITIVE_NAME), ...listedRules(LOGIN_NAME), ...HEADER_SCANS.map((scan) => ({ kind: "assignment", scan }) as const)];

// 배열에서 앞 원소가 이름을 말해 주는 값(["--token", 값], ["X-Api-Key", 값])의 번호. 원소를 하나씩 가리는 쪽은 가리기 전에 이것을 물어야 한다: 원소만 보면 값의 이름을 모르고, 이름이 먼저 가려지면 이은 글에서도 모른다.
export function namedByNeighbor(items: readonly unknown[]): ReadonlySet<number> {
  const named = new Set<number>();
  if (items.filter((item) => typeof item === "string").length < 2) return named;
  const starts: number[] = [];
  let text = "";
  for (const item of items) {
    starts.push(text.length);
    text += `${typeof item === "string" ? JSON.stringify(withoutInvisible(item)) : null},`;
  }
  for (const rule of NEIGHBOR_RULES) {
    // 한 규칙이 찾은 자리는 앞에서부터 오므로 번호는 늘기만 한다.
    let index = 0;
    for (const { nameAt, start, end, quote } of valuesOf(rule, text)) {
      while (index + 1 < starts.length && starts[index + 1]! <= start) index += 1;
      const value = text.slice(start, end);
      if (nameAt < starts[index]! && !isMark(value) && !isPlaceholder(text, nameAt, start, value, quote)) named.add(index);
    }
  }
  return named;
}

// 이미 칸마다 가린 JSON 글 전체를 한 번 더 볼 때 쓴다. 이름 붙은 값 규칙은 뺀다: JSON에서는 "secretKey":"DB_PASSWORD"처럼 참조 이름이 값의 자리에 온다.
export function residue(json: string): readonly FindingKind[] {
  const counts = new Map<FindingKind, number>();
  // 줄바꿈 이스케이프의 글자가 뒤 낱말에 붙으면 "\ngit@host"가 이메일로 보인다.
  applyRules(new Draft(withoutInvisible(json).replace(/\\[\\nrt]/g, " ")), SHAPE_RULES, counts, "mask");
  return [...counts.keys()];
}
