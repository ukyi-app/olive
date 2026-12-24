// 봇의 공개 검사(homelab-bot의 src/change-publication.ts scanPublicText)가 막을 꼴을 답 글에서 먼저 가린다. 봇은 하나라도 걸리면 답 전체를 버리므로,
// 가리지 않으면 관리자는 아무 답도 받지 못한다. 답을 보관하기 전에 늘 지난다(reply-tool.ts).
//
// 가리는 것은 이메일이나 사설 IP처럼 비밀이 아닌 것뿐이다. 토큰, 개인 키, refresh_token 칸이 있는 글은 가리지 않고 null을 돌려준다: 봇의 꼴은 비밀의
// 머리나 이름만 짚어, 그 자리만 가리면 값의 나머지나 함께 적힌 다른 비밀이 나간다.
//
// publicRisk가 봇 판정의 사본이고, 두 저장소가 표본 하나(contracts/fixtures/public-check/samples.json)로 각자의 판정을 대조한다. 규칙을 고칠 때는
// 표본을 함께 고친다. 봇의 판정은 완전한 비밀 검사가 아니다. 비밀 검사는 src/secret-scan/scan.ts이고 여기서 부르지 않는다.
//
// 사본이 모르는 것(걸리면 봇이 제 안내 글을 낸다):
// - 봇 정책의 내부 표식(internalMarkers)과, 표식에만 쓰는 base64·hex·퍼센트 풀기.
// - 봇이 1,800자로 나눈 쪽마다 다시 보는 검사. 긴 숫자나 낱말이 쪽의 끝(또는 쪽의 256번째 글자)에서 잘리면 글 전체에 없던 꼴이 생긴다.
import { maskOf, withoutMarks } from "../../secret-scan/mark.ts";

export type PublicRisk = "secret_detected" | "metadata_sensitive";

// 봇의 SECRET_PATTERNS(아래 둘)와 METADATA_PATTERNS다. tailnet 이름과 이메일은 봇의 꼴이 긴 낱말 하나에서 길이의 제곱만큼 느려, 판정이 같은 다른 꼴로
// 적는다(봇: /\b[a-z0-9-]+\.ts\.net\b/i, /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z0-9.-]+/).
const CREDENTIAL_PATTERNS = [
  /\b(?:ghp|gho|ghs|ghu|ghr|github_pat)_[A-Za-z0-9_]{20,}/,
  /\bsk-[A-Za-z0-9_-]{20,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\brefresh_token\\?["']\s*:/,
];
const TAILNET_PATTERNS = [
  /\.ts\.net\b(?<=\b[a-z0-9-]+\.ts\.net)/i,
  /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/,
];
const METADATA_PATTERNS = [
  /(?<![0-9a-f])\d{17,20}(?![0-9a-f])/,
  /[A-Za-z0-9._%+-]@[A-Za-z0-9-]+\.[A-Za-z0-9.-]/,
  /(?:^|[^A-Za-z0-9_])\/(?:home|Users|root)\//,
  /\b10\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/,
  /\b192\.168\.\d{1,3}\.\d{1,3}\b/,
  /\b172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}\b/,
];
// 봇은 글의 앞부분을 제목으로 따로 본다. 여기서 잘린 긴 숫자(21자리 이상)나 주소는 본문에서는 걸리지 않아도 제목에서 걸린다.
const TITLE_CHARS = 256;
const INVISIBLE = /\p{Cf}/gu;
const JOINTS = /["'`+,\s\\]+/g;

const hasSecret = (patterns: readonly RegExp[]) => (text: string): boolean => {
  const visible = text.replace(INVISIBLE, "");
  const joined = visible.replace(JOINTS, "");
  return patterns.some((pattern) => pattern.test(visible) || pattern.test(joined));
};
const hasMetadata = (text: string): boolean => {
  const visible = text.replace(INVISIBLE, "");
  return METADATA_PATTERNS.some((pattern) => pattern.test(visible));
};

const partsOf = (text: string): readonly string[] => [text.slice(0, TITLE_CHARS), text];
const hasCredential = (text: string): boolean => partsOf(text).some(hasSecret(CREDENTIAL_PATTERNS));
// 봇은 공백까지 지우고 이어 보므로 앞에 영문 낱말이 있으면(key ghp_… + …) 쪼갠 토큰의 시작을 놓친다.
const SPLIT_TOKEN = /\b(?:(?:ghp|gho|ghs|ghu|ghr|github_pat)_(?:["'`+,\s\\]*[A-Za-z0-9_]){20}|sk-(?:["'`+,\s\\]*[A-Za-z0-9_-]){20})/;

export function publicRisk(text: string): PublicRisk | null {
  if (hasCredential(text) || partsOf(text).some(hasSecret(TAILNET_PATTERNS))) return "secret_detected";
  return partsOf(text).some(hasMetadata) ? "metadata_sensitive" : null;
}

// 보이지 않는 글자를 뺀 글과, 그 글의 자리마다 바탕 글의 자리.
interface View {
  readonly text: string;
  readonly at: readonly number[];
}

function visibleOf(text: string): View {
  const at: number[] = [];
  let kept = "";
  let from = 0;
  const keep = (to: number) => {
    kept += text.slice(from, to);
    for (let index = from; index < to; index += 1) at.push(index);
  };
  for (const match of text.matchAll(INVISIBLE)) {
    keep(match.index);
    from = match.index + match[0].length;
  }
  keep(text.length);
  return { text: kept, at };
}

interface Span {
  readonly start: number;
  readonly end: number;
  readonly kind: string;
}

const onto = (view: View, span: Span): Span => ({ ...span, start: view.at[span.start]!, end: view.at[span.end - 1]! + 1 });

const HOST_CHAR = /[A-Za-z0-9._-]/;
const LOCAL_CHAR = /[A-Za-z0-9._%+-]/;
// floor는 앞의 값이 이미 차지한 끝이다. 값마다 처음까지 되돌아가면 긴 글에서 느려진다.
const runStart = (text: string, at: number, char: RegExp, floor = 0): number => {
  let start = at;
  while (start > floor && char.test(text[start - 1]!)) start -= 1;
  return start;
};
const runEnd = (text: string, at: number, char: RegExp): number => {
  let end = at;
  while (end < text.length && char.test(text[end]!)) end += 1;
  return end;
};

const TAILNET_END = /\.ts\.net\b/gi;
const TAILNET_LABEL = /[a-z0-9-]/i;
// 봇의 꼴은 마지막 라벨뿐이라, 앞에 이어진 장비 이름까지 넓힌다.
function tailnetHosts(text: string): Span[] {
  let floor = 0;
  return [...text.matchAll(TAILNET_END)].flatMap((match) => {
    const labelEnd = match.index;
    if (!/\b[a-z0-9-]+$/i.test(text.slice(Math.max(0, runStart(text, labelEnd, TAILNET_LABEL) - 1), labelEnd))) return [];
    const start = runStart(text, labelEnd, HOST_CHAR, floor);
    floor = labelEnd + match[0].length;
    return [{ start, end: floor, kind: "tailnet_host" }];
  });
}

const TAILSCALE_IP = /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/g;
const PRIVATE_IP = /\b(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b/g;
// Discord의 멘션(<@…>, <#…>)은 꺾쇠까지 한 덩어리다.
const LONG_NUMBER = /<(?:@[!&]?|#)\d{17,20}>|(?<![0-9a-f])\d{17,20}(?![0-9a-f])/g;
const HOME = /(?<![A-Za-z0-9_])\/(?:(?:home|Users)(?=\/)(?:\/[^\s/"'`<>]+(?=\/)|\/[A-Za-z0-9._@%+~$-]+)?|root(?=\/))/g;
const EMAIL_DOMAIN = /@([A-Za-z0-9-]+\.[A-Za-z0-9.-]+)/g;
const UNIT = /^[A-Za-z0-9-]+(?=\.(?:service|socket|timer|mount|slice|scope|target)$)/;
const VERSION = /^v?\d+\.\d+(?:\.\d+)?(?:-[A-Za-z0-9.-]+)?$/;

const WORD = /\S+/g;
// 이미지 digest 앞의 @는 접속 주소가 아니다(앱:태그@sha256:…).
const DIGEST_AT = /@(?=sha(?:256|512):)/g;
const OPENING = /^["'`(<*]*/;
// 사용자:비밀번호가 @ 전에 공백에서 끊긴 주소. 호스트:포트는 뺀다.
const BROKEN_LOGIN = /:\/\/[^\s/@:]*:(?!\d{1,5}(?!\w))[^\s/@]*\s+(?:[^\s@]+\s+){0,2}[^\s@]*@/;

// 접속 정보(사용자:비밀번호@주소)의 @ 앞. 봇의 꼴은 @ 뒤의 주소나 @ 바로 앞의 몇 글자만 짚어, 그 자리만 가리면 비밀번호가 나간다.
// @ 앞에 이어진 낱말에 콜론이 있으면 접속 정보로 본다. 비밀번호에 /나 @가 들었을 수 있으면 어디까지인지 알 수 없어 null이다.
function logins(text: string): Span[] | null {
  if (BROKEN_LOGIN.test(text)) return null;
  const spans: Span[] = [];
  for (const { 0: found, index } of text.matchAll(WORD)) {
    const word = found.replace(DIGEST_AT, " ");
    const before = word.slice(0, Math.max(0, word.lastIndexOf("@")));
    const scheme = before.indexOf("://");
    const login = scheme < 0 ? before : before.slice(scheme + 3);
    if (!before.includes(":") || withoutMarks(login) === "") continue;
    if (before.includes("@") || login.includes("/")) return null;
    // 스킴 앞에도 콜론이 있으면 거기서부터 접속 정보일 수 있어 낱말의 처음부터 가린다.
    const start = scheme >= 0 && before.indexOf(":") === scheme ? scheme + 3 : OPENING.exec(before)![0].length;
    spans.push({ start: index + start, end: index + before.length, kind: "credential" });
  }
  return spans;
}

// 이메일이 아닌데 봇의 이메일 꼴에 걸리는 글은 무엇을 말하는지 알 수 있게 걸리는 부분만 가린다.
// settled는 다른 가림이 봇의 이메일 꼴을 이미 끊는 @의 자리다: 접속 정보의 끝과, 주소의 바로 앞(root@10.…).
function emails(text: string, settled: ReadonlySet<number>): Span[] {
  return [...text.matchAll(EMAIL_DOMAIN)].flatMap((match): Span[] => {
    const at = match.index;
    const start = runStart(text, at, LOCAL_CHAR);
    if (start === at || settled.has(at)) return [];
    const domain = match[1]!.replace(/[.-]+$/, "");
    const end = at + 1 + domain.length;
    if (text.slice(start, at) === "git") return [{ start, end: at + 1, kind: "ssh_user" }];
    const unit = UNIT.exec(domain);
    if (unit !== null) return [{ start: at + 1, end: at + 1 + unit[0].length, kind: "unit_instance" }];
    return [VERSION.test(domain) ? { start: at + 1, end, kind: "version" } : { start, end, kind: "email" }];
  });
}

const all = (text: string, pattern: RegExp, kind: string): Span[] => [...text.matchAll(pattern)].map((match) => ({ start: match.index, end: match.index + match[0].length, kind }));

// 가릴 자리. 접속 정보가 어디까지인지 알 수 없으면 null이다.
function sensitiveSpans(text: string): Span[] | null {
  const found = logins(text);
  if (found === null) return null;
  const addresses = [...all(text, TAILSCALE_IP, "tailscale_ip"), ...all(text, PRIVATE_IP, "private_ip")];
  const settled = new Set([...found.map((span) => span.end), ...addresses.map((span) => span.start - 1)]);
  return [...found, ...tailnetHosts(text), ...addresses, ...all(text, LONG_NUMBER, "long_number"), ...emails(text, settled), ...all(text, HOME, "home_path")];
}

function mask(text: string, spans: readonly Span[]): string {
  let out = "";
  let end = 0;
  for (const span of [...spans].sort((a, b) => a.start - b.start || b.end - a.end)) {
    // 겹치면 앞의 표시 하나로 잇는다.
    if (span.start >= end) out += text.slice(end, span.start) + maskOf(span.kind);
    end = Math.max(end, span.end);
  }
  return out + text.slice(end);
}

// 가릴 자리를 짚지 못하면 null이다. 조각으로 쪼갠 tailnet 이름과 주소가 그렇다: 어느 조각까지가 이름인지 알 수 없다.
function maskOnce(text: string): string | null {
  const visible = visibleOf(text);
  const spans = sensitiveSpans(visible.text);
  if (spans === null) return null;
  if (spans.length > 0) return mask(text, spans.map((span) => onto(visible, span)));
  const title = visibleOf(text.slice(0, TITLE_CHARS));
  // 제목의 끝에서 잘려 걸린 것은 원래 더 긴 값이라 그 값의 끝까지 가린다.
  const cut = (sensitiveSpans(title.text) ?? []).map((span) => {
    const at = onto(title, span);
    return { ...at, end: runEnd(text, at.end, HOST_CHAR) };
  });
  return cut.length > 0 ? mask(text, cut) : null;
}

// 표시를 넣으면 글자 자리가 밀려 제목의 끝에 다른 값이 올 수 있어 되풀이한다. 보통 한두 번이면 끝난다.
const PASSES = 8;

// 봇이 통과시킬 글. 걸리지 않는 글은 글자 그대로이고, 비밀 꼴이 있거나 가려도 걸리면 null이다.
export function maskForPublic(text: string): string | null {
  if (publicRisk(text) === null) return text;
  if (hasCredential(text) || SPLIT_TOKEN.test(text.replace(INVISIBLE, ""))) return null;
  let current: string | null = text;
  for (let pass = 0; pass < PASSES && current !== null; pass += 1) {
    if (publicRisk(current) === null) return current;
    current = maskOnce(current);
  }
  return current !== null && publicRisk(current) === null ? current : null;
}
