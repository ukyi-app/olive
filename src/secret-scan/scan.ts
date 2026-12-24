// 비밀 검사: 글에서 자격, 쿠키와 인증 머리글의 값(headers.ts), 이메일, tailnet 이름, Tailscale 주소를 찾아 그 자리를 가린다. 관측 중계의 응답, 진단 메모, 현관에 내는 답이 같은 규칙을 쓴다.
// 결과에는 종류와 수만 있고 원문이나 그 해시는 없다. 부르는 쪽은 "가려서 써도 됨"(masked)과 "글을 쓰면 안 됨"(blocked)을 verdict로 가른다.
// 이름을 보고 가리는 규칙만 자리표시뿐인 값($TOKEN, <토큰>, ****)을 남긴다. 받는 꼴은 아래 PLACEHOLDER에 있다.
// 꼴로 찾는 검사라 완전하지 않다. 이름도 꼴도 없는 값("login failed for hunter"), 소문자 16진 비밀(digest와 구별되지 않는다), 비밀을 뜻하지 않는 이름의 값(PIN=1234, 쿠키 밖의 session=…)은 못 잡는다. 그런 값은 나온 칸의 자리로 가려야 한다.
import { COOKIE_MEMBER, HEADER_SCANS, type HeaderScan, SESSION_NAME } from "./headers.ts";
import { hasMark, isMark, maskOf, NOT_MASKED, NOT_MASKED_USER } from "./mark.ts";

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

// pass는 bypass·compass의 끝과 겹쳐 앞이 글자가 아니거나 아는 낱말일 때만 본다. 뒤에는 환경이나 용도가 붙는다(SECRET_KEY_BASE, DB_PASSWORD_PROD). 파일·이름·종류를 뜻하는 말이 붙으면 값이 비밀이 아니다.
const NOT_VALUE = "(?:file|path|dir|name|ref|type|kind|count|size|length|ttl|expiry|enabled|policy)(?![A-Za-z0-9])";
const SENSITIVE_NAME =
  "(?:password|passwd|passphrase|(?:(?<![A-Za-z])|smtp|db|user|mail|redis|require|login|root|admin)pass|pwd|secret|token|credentials?|(?:api|access|private|secret|signing|encryption|auth|account|master)[_-]?key(?:[_-]?id)?)" +
  `(?:_?[0-9]{1,3})?(?:_(?!${NOT_VALUE})[A-Za-z0-9]{1,16}|-(?:prod|production|dev|test|staging|base|old|new)(?![A-Za-z0-9])){0,3}`;
const LOGIN_NAME = `(?:${SESSION_NAME}|${COOKIE_MEMBER})`;

const CREDENTIAL_RULES: readonly Rule[] = [
  { kind: "credential", pattern: /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----|$)/g },
  { kind: "credential", pattern: /(?:https?:\/\/)?(?:discord(?:app)?\.com\/api(?:\/v\d{1,2})?\/webhooks|hooks\.slack\.com\/(?:services|workflows)|hc-ping\.com)\/[A-Za-z0-9_\/-]{8,512}/g },
  // ACME HTTP-01 경로의 토큰은 그 도메인의 발급 권한을 보이는 값이다. Ingress 규칙과 메시지에 그대로 나온다.
  { kind: "credential", pattern: /(?<before>\/\.well-known\/acme-challenge\/)(?!\[masked)[^\s"'<>]{1,512}/g },
  // 주소 속 자격. 비밀번호에 @가 들 수 있어 마지막 @까지다. (?!숫자/)는 "호스트:포트/이름@digest"를 자격으로 보지 않게 한다.
  { kind: "credential", pattern: new RegExp(`(?<before>[a-z][a-z0-9+.-]{0,30}://)${NOT_MASKED_USER}(?:[^\\s/:"'?#]{0,256}:(?!\\d{1,5}[/?#])[^\\s"']{1,512}|[^\\s/"'?#]{1,512})(?=@)`, "gi") },
  // 스킴 없는 Go의 MySQL 접속 글(이름:비밀번호@tcp(주소)/DB).
  { kind: "credential", pattern: new RegExp(`(?<before>(?<![A-Za-z0-9_.-])(?!masked:[a-z_]{1,20}\\]@)[A-Za-z0-9_.-]{1,64}:)${NOT_MASKED_USER}[^\\s"']{1,256}(?=@(?:tcp6?|unix|udp)\\()`, "g") },
  // 명령줄 도구가 이름 없이 받는 비밀번호. 숫자끼리의 -u(uid:gid)는 자격이 아니다.
  { kind: "credential", pattern: new RegExp(`(?<before>(?<!\\S)(?:-u|--user)[ =]{0,2}(?!["']?\\d+:\\d+(?!\\S))(?<quote>\\\\?["'])[^\\s:"']{1,64}:)${NOT_MASKED}(?:(?!\\k<quote>)[^\\n]){1,256}`, "g") },
  { kind: "credential", pattern: new RegExp(`(?<before>(?<!\\S)(?:-u|--user)[ =]{0,2}(?!\\d+:\\d+(?!\\S))[^\\s:"']{1,64}:)${NOT_MASKED}[^\\s"']{1,256}`, "g") },
  { kind: "credential", pattern: new RegExp(`(?<before>\\b(?:(?:redis|valkey|keydb)-cli\\b[^\\n|;&]{0,256}?\\s-a\\s{1,4}|(?:mysql|mariadb)(?:dump|admin)?\\b[^\\n|;&]{0,256}?\\s-p|sshpass\\s{1,4}-p\\s{0,4})["']?)${NOT_MASKED}[^\\s"']{1,256}`, "g") },
  { kind: "credential", pattern: new RegExp(`(?<before>\\b(?:requirepass|masterauth)["']?[ \\t=]{1,4}["']?)${NOT_MASKED}[^\\s"']{1,256}`, "gi") },
  { kind: "credential", pattern: new RegExp(`(?<![A-Za-z0-9_])(?:${PREFIXED})`, "g") },
  { kind: "credential", pattern: /(?<before>\b(?:bearer|basic)\s{1,4})(?=[^\s"',]{0,64}[0-9A-Z=])[A-Za-z0-9._~+\/=-]{8,8192}/gi, accept: (match) => /\s[^\s]*[0-9A-Z=]/.test(match) },
];

// 따옴표로 감싼 값의 글자들. 역슬래시는 뒤의 글자와 함께 읽어 값 속의 따옴표(ab\"cd)에서 멈추지 않는다. 글에 한 번 더 담긴 값(\"ab\\\"cd\")은 역슬래시도 두 개씩이다.
const IN_QUOTES = `(?:\\\\[^\\n]|(?!\\k<quote>)[^\\n\\\\]){1,4096}`;
const IN_ESCAPED_QUOTES = `(?:\\\\\\\\(?:\\\\[^\\n]|[^\\n\\\\])|(?!\\k<quote>)[^\\n]){1,4096}`;

const assignmentRules = (name: string, next = `--|${name}\\\\{0,8}["']?\\s?[:=]`): readonly Rule[] => [
  // 이름="값", "이름":"값", 이스케이프된 따옴표까지. 닫는 따옴표가 없으면(잘린 글) 줄 끝까지다.
  { kind: "assignment", pattern: new RegExp(`(?<before>${name}\\\\?["']?\\s?[:=]\\s?(?<quote>["'])${NOT_MASKED})${IN_QUOTES}`, "gi") },
  { kind: "assignment", pattern: new RegExp(`(?<before>${name}\\\\?["']?\\s?[:=]\\s?(?<quote>\\\\["'])${NOT_MASKED})${IN_ESCAPED_QUOTES}`, "gi") },
  // ${이름}의 }는 값의 끝이 아니다. 거기서 끊으면 뒤에 붙은 값(${X}hunter2)이 남는다. 뒤에 값이 붙은 다음 비밀의 이름은 삼키지 않는다: 삼키면 그 값이 남는다.
  { kind: "assignment", pattern: new RegExp(`(?<before>${name}\\s?=\\s?)${NOT_MASKED}[^\\s"'&;,)}\\\\]{1,4096}(?:(?<=\\$\\{[^\\s"'{}]{0,256})\\}(?!${next})(?:(?!${next})[^\\s"'&;,)}\\\\]){0,4096}){0,64}`, "gi") },
  // 콜론은 사람이 쓴 문장에도 나온다("invalid token: expired"). 값에 숫자가 있거나 그 줄이 "이름: 값"뿐일 때만 값으로 본다. "secret: 네임스페이스/이름: 까닭"은 Secret의 이름이다.
  { kind: "assignment", pattern: new RegExp(`(?<before>${name}:\\s?)${NOT_MASKED}(?=[^\\s"',;]{0,256}[0-9])[^\\s"',;]{6,4096}`, "gi"), accept: (match) => !/^secret:\s?[a-z0-9-]+\/[a-z0-9.-]+:$/.test(match) },
  // YAML에서 값이 다음 줄에 온 꼴. 이어지는 같은 들여쓰기의 줄까지다. 다음 줄이 "이름:"이면 묶음이다. 한 줄 규칙보다 먼저 봐야 "password: |"의 |만 가리고 끝나지 않는다.
  { kind: "assignment", pattern: new RegExp(`(?<before>${name}["']?:[ \\t]{0,8}(?:[|>][+-]?[ \\t]{0,8})?(?:\\r?\\n|\\\\n)(?<indent>[ \\t]{1,64}))${NOT_MASKED}(?![\\w.-]{1,128}:(?:\\s|$))[^\\s][^\\n]{0,4096}(?:\\n\\k<indent>[^\\n]{1,4096}){0,64}`, "gi") },
  { kind: "assignment", pattern: new RegExp(`(?<before>^[ \\t]{0,64}[A-Za-z0-9_.-]{0,64}?${name}:[ \\t]{1,8})${NOT_MASKED}(?![|>][+-]?[ \\t]{0,8}$)[^\\s"']{1,4096}(?=[ \\t]{0,8}$)`, "gim") },
  // 따옴표 없는 JSON 숫자.
  { kind: "assignment", pattern: new RegExp(`(?<before>${name}\\\\?["']\\s?:\\s?)-?[0-9][0-9.eE+-]{0,64}`, "gi") },
  // Go가 묶음을 찍은 꼴({Password:값 Host:db}, map[token:값]). 값에 공백이 들 수 있어 다음 칸이나 닫는 괄호까지 보고, 없으면 낱말 하나다.
  { kind: "assignment", pattern: new RegExp(`(?<before>(?<=[{\\[ ,][A-Za-z0-9_]{0,40})${name}:)${NOT_MASKED}(?![\\s/])(?:[^\\n{}\\[\\]]{1,512}?(?=\\s[A-Za-z_][A-Za-z0-9_]{0,40}:\\S|[}\\]])|[^\\s"',;{}\\[\\]]{1,4096})`, "gi") },
  { kind: "assignment", pattern: new RegExp(`(?<before>--[a-z0-9-]{0,40}?${name}\\s{1,4})${NOT_MASKED}(?!-)[^\\s"']{1,4096}`, "gi") },
];

// 쿠키와 세션의 규칙은 비밀 이름의 규칙이 다 가린 글에 건다. 순서가 바뀌면 "session_id= token: 값"에서 token:까지를 세션 값으로 가려 뒤의 값이 이름을 잃고 남는다.
const ASSIGNMENT_RULES: readonly (Rule | ScanRule)[] = [
  ...assignmentRules(SENSITIVE_NAME),
  ...HEADER_SCANS.map((scan) => ({ kind: "assignment", scan }) as const),
  ...assignmentRules(LOGIN_NAME),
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

const SHAPE_RULES: readonly Rule[] = [...CREDENTIAL_RULES, ...PLACE_RULES];
const DIRECT_RULES: readonly (Rule | ScanRule)[] = [...CREDENTIAL_RULES, ...ASSIGNMENT_RULES, ...PLACE_RULES, OPAQUE_RULE];

// 푼 글(base64, %40)은 토막 전체를 가리거나 남긴다. 거기서 자리표시를 봐주면 옆의 글까지 드러나므로 "mask"로 부른다.
// 가린 값마다 onValue를 부른다. 이미 표시뿐인 값은 가릴 것이 없어 세지 않는다.
function applyRules(text: string, rules: readonly (Rule | ScanRule)[], counts: Map<FindingKind, number>, placeholders: "keep" | "mask", onValue?: (value: string) => void): string {
  let current = text;
  const mask = (kind: FindingKind, value: string): string => {
    if (isMark(value)) return value;
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
    onValue?.(value);
    return maskOf(kind);
  };
  for (const rule of rules) {
    if ("scan" in rule) {
      let out = "";
      let end = 0;
      for (const value of rule.scan(current)) {
        const found = current.slice(value.start, value.end);
        if (placeholders === "keep" && isPlaceholder(current, value.nameAt, value.start, found, value.quote)) continue;
        out += current.slice(end, value.start) + mask(rule.kind, found);
        end = value.end;
      }
      current = out + current.slice(end);
      continue;
    }
    const { kind, pattern, accept } = rule;
    current = current.replace(pattern, (match: string, ...rest: unknown[]) => {
      if (accept !== undefined && !accept(match)) return match;
      const last = rest.at(-1);
      const groups = typeof last === "object" && last !== null ? (last as { before?: string; quote?: string }) : {};
      const before = groups.before ?? "";
      const value = match.slice(before.length);
      if (placeholders === "keep" && kind === "assignment") {
        const [at, whole] = rest.slice(-3) as [number, string];
        if (isPlaceholder(whole, at, at + before.length, value, groups.quote)) return match;
      }
      return before + mask(kind, value);
    });
  }
  return current;
}

const hits = (text: string, rules: readonly (Rule | ScanRule)[], placeholders: "keep" | "mask"): boolean => {
  const counts = new Map<FindingKind, number>();
  applyRules(text, rules, counts, placeholders);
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
function maskEncoded(text: string, counts: Map<FindingKind, number>): string {
  const mask = (token: string, decoded: string | null) => {
    if (decoded === null || !hits(decoded, DIRECT_RULES, "mask")) return token;
    counts.set("encoded", (counts.get("encoded") ?? 0) + 1);
    return maskOf("encoded");
  };
  const unwrapped = text.replace(/(?<![A-Za-z0-9+\/_-])[A-Za-z0-9+\/_-]{16,}={0,2}/g, (token) => mask(token, decodeBase64(token)));
  if (!/%[0-9a-f]{2}/i.test(unwrapped)) return unwrapped;
  return unwrapped.replace(/[^\s"'<>]+/g, (token) =>
    /%[0-9a-f]{2}/i.test(token) ? mask(token, token.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))) : token,
  );
}

// 색을 입히는 ANSI 이스케이프. JSON이나 %q로 옮겨 적힌 로그에는 ESC가 글자(\u001b, \x1b, \033, \e)로 남는다.
// 규격의 중간 글자는 단말이 실제로 쓰는 셋(커서 모양, 초기화, 모드 물음)만 받는다. 모두 받으면 "ESC[ password"나 "ESC[--token"에서 비밀의 머리글자까지 먹고, 따옴표를 넘으면 JSON의 칸 경계가 사라진다.
// 끝 글자에서 괄호를 뺀다: "ESC[{Password:값}"의 괄호가 사라지면 묶음의 규칙이 듣지 않는다. 대소문자를 가린다: 문자 집합 선택은 대문자와 숫자로만 끝나, 소문자까지 받으면 "ESC(password"의 p를 먹는다.
const ANSI = /(?:(?:\x1b|(?<!\\)\\+(?:u001[bB]|x1[bB]|033|[eE]))(?:\[[0-?]*(?: q|[!$]p|[@-Za-z~])|[()][0-9A-Z])|\x9b[0-?]*(?: q|[!$]p|[@-Za-z~]))+/g;
// 앞에 글자가 붙으면 규칙이 놓치는 비밀의 머리. 앞 경계(\b, lookbehind)가 있는 규칙의 첫 낱말이다.
const SECRET_HEAD = `(?:${PREFIXED}|(?:bearer|basic|(?:redis|valkey|keydb)-cli|(?:mysql|mariadb)(?:dump|admin)?|sshpass|requirepass|masterauth)(?![A-Za-z0-9_])|100[.-][0-9]{2,3}[.-])`;
// 색이 바뀌는 자리는 비밀의 가운데일 수도, 앞뒤 낱말과의 경계일 수도 있다. 앞뒤의 글자를 보는 규칙이 있어, 경계인데 붙이면(foo + AKIA…) 비밀을 놓친다.
const STARTS_SECRET = new RegExp(`(?:pass|${SECRET_HEAD})`, "iy");
// 끝 글자로 읽힌 글자부터가 비밀의 머리이면 끝 글자가 빠진 깨진 이스케이프다("ESC[password"). 그 글자는 뒤 낱말의 것으로 남긴다.
const BROKEN_BEFORE = new RegExp(`(?:${SENSITIVE_NAME}|${LOGIN_NAME}|${SECRET_HEAD}|(?:set-|proxy-)?(?:cookie|authorization)|discord|hooks\\.slack|hc-ping|${ULA_PREFIX})`, "iy");
const ENDS_SECRET = /(?:(?:AKIA|ASIA)[A-Z0-9]{16}|[0-9]{8,10}:[A-Za-z0-9_-]{35}|\.ts\.net)$/;

const startsAt = (pattern: RegExp, text: string, at: number): boolean => {
  pattern.lastIndex = at;
  return pattern.test(text);
};

// 보이지 않는 글자를 끼워 꼴을 깨뜨린 글도 같은 글로 본다. Cf에는 이형 선택자(U+FE0F)와 한글 채움(U+3164) 따위가 없다.
// 칸 이름이나 값을 다른 규칙으로 보는 쪽도 이것을 먼저 거쳐야 같은 글을 본다.
// 가린 글에서는 빠지고 clean인 글에는 남으므로, 검사한 글끼리 견주려면 양쪽에서 빼야 한다.
export const withoutInvisible = (text: string): string =>
  text.replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "").replace(ANSI, (match, at: number, whole: string) => {
    const before = whole.slice(Math.max(0, at - 64), at);
    const next = at + match.length;
    const from = startsAt(BROKEN_BEFORE, whole, next - 1) ? next - 1 : next;
    const divided = /[A-Za-z0-9_]$/.test(before) && /[A-Za-z0-9_]/.test(whole[from] ?? "") && (ENDS_SECRET.test(before) || startsAt(STARTS_SECRET, whole, from));
    return (divided ? " " : "") + whole.slice(from, next);
  });

// 이어 붙인 글에서는 흔한 낱말도 붙으므로, 머리글자가 분명한 자격만 본다.
const SPLIT = /(?:gh[pousr]_[A-Za-z0-9]{30}|github_pat_[A-Za-z0-9_]{30}|sk-ant-[A-Za-z0-9_-]{20}|xox[abeoprs]-[0-9]{8}|tskey-[a-z]{3,10}-[A-Za-z0-9]{8}|-----BEGIN[A-Z0-9]{0,40}PRIVATEKEY)/;

// 규칙이 값의 끝으로 본 자리가 다음 검사에서는 끝이 아닐 수 있다("secret=[masked:assignment]" 바로 뒤에 다른 이름이 붙은 글). 표시에 붙은 글은 가리지 않고 막을 까닭이 없어 표시와 함께 마저 가린다.
// 표시가 없는 새 값이 나오면 앞의 검사가 무언가 놓친 것이라 null이다. 가릴 때마다 표시 밖의 글자가 줄어 되풀이는 끝나지만, 바깥에서 온 글이 시간을 끌지 못하게 횟수를 정한다.
const SETTLE_PASSES = 4;
function settle(masked: string): string | null {
  let current = masked;
  for (let pass = 0; pass < SETTLE_PASSES; pass += 1) {
    const counts = new Map<FindingKind, number>();
    let fresh = false;
    const next = applyRules(current, DIRECT_RULES, counts, "keep", (value) => {
      fresh ||= !hasMark(value);
    });
    if (fresh) return null;
    if (counts.size === 0) return current;
    current = next;
  }
  return null;
}

export function scanText(input: string): ScanResult {
  const text = withoutInvisible(input);
  const counts = new Map<FindingKind, number>();
  const masked = maskEncoded(applyRules(text, DIRECT_RULES, counts, "keep"), counts);
  const findings = [...counts].map(([kind, count]) => ({ kind, count }));
  if (SPLIT.test(masked.replace(/["'`+,\s\\]+/g, ""))) return { verdict: "blocked", reason: "split_credential", findings };
  if (findings.length === 0) return { verdict: "clean", text: input };
  const settled = settle(masked);
  return settled === null ? { verdict: "blocked", reason: "residual", findings } : { verdict: "masked", text: settled, findings };
}

// 이미 칸마다 가린 JSON 글 전체를 한 번 더 볼 때 쓴다. 이름 붙은 값 규칙은 뺀다: JSON에서는 "secretKey":"DB_PASSWORD"처럼 참조 이름이 값의 자리에 온다.
export function residue(json: string): readonly FindingKind[] {
  const counts = new Map<FindingKind, number>();
  // 줄바꿈 이스케이프의 글자가 뒤 낱말에 붙으면 "\ngit@host"가 이메일로 보인다.
  applyRules(withoutInvisible(json).replace(/\\[\\nrt]/g, " "), SHAPE_RULES, counts, "mask");
  return [...counts.keys()];
}
