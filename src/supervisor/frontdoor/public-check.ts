// 봇의 공개 검사(homelab-bot의 src/change-publication.ts scanPublicText)가 막을 꼴을 답 글에서 먼저 가린다. 봇은 하나라도 걸리면 답 전체를 버리므로,
// 가리지 않으면 관리자는 아무 답도 받지 못한다. 답을 보관하기 전에 늘 지난다(reply-tool.ts).
//
// publicRisk가 봇 판정의 사본이고, 두 저장소가 표본 하나(contracts/fixtures/public-check/samples.json)로 각자의 판정을 대조한다. 규칙을 고칠 때는
// 표본을 함께 고친다. 봇의 판정은 완전한 비밀 검사가 아니다. 비밀 검사는 src/secret-scan/scan.ts이고 여기서 부르지 않는다.
//
// 사본이 모르는 것(걸리면 봇이 제 안내 글을 낸다):
// - 봇 정책의 내부 표식(internalMarkers)과, 표식에만 쓰는 base64·hex·퍼센트 풀기.
// - 봇이 1,800자로 나눈 쪽마다 다시 보는 검사. 긴 숫자나 낱말이 쪽의 끝(또는 쪽의 256번째 글자)에서 잘리면 글 전체에 없던 꼴이 생긴다.
import { maskOf } from "../../secret-scan/mark.ts";

export type PublicRisk = "secret_detected" | "metadata_sensitive";

// 봇의 SECRET_PATTERNS와 METADATA_PATTERNS다. tailnet 이름과 이메일은 봇의 꼴이 긴 낱말 하나에서 길이의 제곱만큼 느려, 판정이 같은 다른 꼴로 적는다
// (봇: /\b[a-z0-9-]+\.ts\.net\b/i, /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z0-9.-]+/).
const SECRET_PATTERNS = [
  /\b(?:ghp|gho|ghs|ghu|ghr|github_pat)_[A-Za-z0-9_]{20,}/,
  /\bsk-[A-Za-z0-9_-]{20,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\.ts\.net\b(?<=\b[a-z0-9-]+\.ts\.net)/i,
  /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/,
  /\brefresh_token\\?["']\s*:/,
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

const hasSecret = (text: string): boolean => {
  const visible = text.replace(INVISIBLE, "");
  const joined = visible.replace(JOINTS, "");
  return SECRET_PATTERNS.some((pattern) => pattern.test(visible) || pattern.test(joined));
};
const hasMetadata = (text: string): boolean => {
  const visible = text.replace(INVISIBLE, "");
  return METADATA_PATTERNS.some((pattern) => pattern.test(visible));
};

export function publicRisk(text: string): PublicRisk | null {
  const parts = [text.slice(0, TITLE_CHARS), text];
  if (parts.some(hasSecret)) return "secret_detected";
  return parts.some(hasMetadata) ? "metadata_sensitive" : null;
}

// 글자를 뺀 글과, 그 글의 자리마다 바탕 글의 자리.
interface View {
  readonly text: string;
  readonly at: readonly number[];
}

function without(text: string, dropped: RegExp): View {
  const at: number[] = [];
  let kept = "";
  let from = 0;
  const keep = (to: number) => {
    kept += text.slice(from, to);
    for (let index = from; index < to; index += 1) at.push(index);
  };
  for (const match of text.matchAll(dropped)) {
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
const matchAt = (pattern: RegExp, text: string, at: number): RegExpExecArray | null => {
  pattern.lastIndex = at;
  return pattern.exec(text);
};

const TOKEN = /\b(?:(?:ghp|gho|ghs|ghu|ghr|github_pat)_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,})/g;
const NEXT_PIECE = /(["'`+,\s\\]+)([A-Za-z0-9_-]+)/y;
const looksRandom = (piece: string): boolean => /[a-z]/.test(piece) && /.[A-Z]/.test(piece) && (piece.length >= 8 || (piece.length >= 6 && /[0-9]/.test(piece)));
// 줄바꿈이나 따옴표로 쪼갠 토큰의 나머지. 앞 조각만으로 봇의 꼴이 깨지므로, 여기서 마저 가리지 않으면 뒤 조각이 나간다.
// 따옴표로 이은 조각("…" + "…")은 모양을 보지 않는다. 쉼표가 있으면 JSON의 다음 칸일 수 있어 무작위 글자로 보일 때만 잇는다.
function tokenEnd(text: string, at: number): number {
  let end = at;
  for (;;) {
    const next = matchAt(NEXT_PIECE, text, end);
    if (next === null) return end;
    const [, joint, piece] = next as unknown as [string, string, string];
    if (!looksRandom(piece) && !/^\\*["'][^,]*["']$/.test(joint)) return end;
    end = NEXT_PIECE.lastIndex;
  }
}

const KEY_HEAD = /-----BEGIN [A-Z ]*PRIVATE KEY-----/g;
const KEY_TAIL = /-----END [A-Z ]*PRIVATE KEY-----/g;
const KEY_BODY = /[A-Za-z0-9+/=\s\\"'`,:.|>-]*/y;
// 봇의 꼴은 머리줄뿐이다. 머리줄만 가리면 키의 본문이 나간다. 끝줄이 없으면 키일 수 있는 글자가 끝나는 데까지 가린다.
function keys(text: string): Span[] {
  const spans: Span[] = [];
  let closed = true;
  KEY_HEAD.lastIndex = 0;
  for (let head = KEY_HEAD.exec(text); head !== null; head = KEY_HEAD.exec(text)) {
    const bodyAt = KEY_HEAD.lastIndex;
    const tail: RegExpExecArray | null = closed ? matchAt(KEY_TAIL, text, bodyAt) : null;
    closed = tail !== null;
    const end = tail === null ? bodyAt + matchAt(KEY_BODY, text, bodyAt)![0].trimEnd().length : tail.index + tail[0].length;
    spans.push({ start: head.index, end, kind: "credential" });
    KEY_HEAD.lastIndex = end;
  }
  return spans;
}

const REFRESH_NAME = /\brefresh_token\\?["']\s*:/g;
const REFRESH_VALUE = new RegExp(
  "\\s*(?:" +
    [
      "\\[masked:[a-z_]+\\]",
      "(?<plain>[\"'`])(?:\\\\[^\\n]|(?!\\k<plain>)[^\\\\\\n])*\\k<plain>?",
      "(?<escaped>\\\\+[\"'])(?:(?!\\k<escaped>)[^\\n])*(?:\\k<escaped>)?",
      // 다음 줄에 값을 적는 YAML과, 한 줄로 적은 묶음.
      "[|>][+-]?[ \\t]*\\n[^\\n]*",
      "[{[][^\\n]*",
      "[^\\s,}\\])\\u0080-\\uffff]+",
    ].join("|") +
    ")",
  "y",
);
// 봇의 꼴은 이름뿐이다. 이름만 가리면 값이 나간다.
function refreshTokens(text: string): Span[] {
  return [...text.matchAll(REFRESH_NAME)].map((name) => {
    const nameEnd = name.index + name[0].length;
    const opened = /\\*["']$/.exec(text.slice(Math.max(0, name.index - 8), name.index));
    const value = matchAt(REFRESH_VALUE, text, nameEnd);
    return { start: name.index - (opened?.[0].length ?? 0), end: value === null ? nameEnd : nameEnd + value[0].length, kind: "refresh_token" };
  });
}

const TAILNET_END = /\.ts\.net\b/gi;
const TAILNET_LABEL = /[a-z0-9-]/i;
// 봇의 꼴은 마지막 라벨뿐이라, 앞에 이어진 장비 이름까지 넓힌다.
function tailnetHosts(text: string): (Span & { readonly labelEnd: number })[] {
  let floor = 0;
  return [...text.matchAll(TAILNET_END)].flatMap((match) => {
    const labelEnd = match.index;
    if (!/\b[a-z0-9-]+$/i.test(text.slice(Math.max(0, runStart(text, labelEnd, TAILNET_LABEL) - 1), labelEnd))) return [];
    const start = runStart(text, labelEnd, HOST_CHAR, floor);
    floor = labelEnd + match[0].length;
    return [{ start, end: floor, labelEnd, kind: "tailnet_host" }];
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

// 이메일이 아닌데 봇의 이메일 꼴에 걸리는 글은 무엇을 말하는지 알 수 있게 걸리는 부분만 가린다.
function emails(text: string, addresses: readonly Span[]): Span[] {
  const starts = new Set(addresses.map((span) => span.start));
  return [...text.matchAll(EMAIL_DOMAIN)].flatMap((match): Span[] => {
    const at = match.index;
    const start = runStart(text, at, LOCAL_CHAR);
    // 접속 주소(root@10.…)는 주소를 가리는 것으로 풀린다.
    if (start === at || starts.has(at + 1)) return [];
    const domain = match[1]!.replace(/[.-]+$/, "");
    const end = at + 1 + domain.length;
    if (text.slice(start, at) === "git") return [{ start, end: at + 1, kind: "ssh_user" }];
    const unit = UNIT.exec(domain);
    if (unit !== null) return [{ start: at + 1, end: at + 1 + unit[0].length, kind: "unit_instance" }];
    return [VERSION.test(domain) ? { start: at + 1, end, kind: "version" } : { start, end, kind: "email" }];
  });
}

const all = (text: string, pattern: RegExp, kind: string): Span[] => [...text.matchAll(pattern)].map((match) => ({ start: match.index, end: match.index + match[0].length, kind }));

function directSpans(text: string): Span[] {
  const addresses = [...all(text, TAILSCALE_IP, "tailscale_ip"), ...all(text, PRIVATE_IP, "private_ip")];
  return [
    ...keys(text),
    ...refreshTokens(text),
    ...all(text, TOKEN, "credential").map((span) => ({ ...span, end: tokenEnd(text, span.end) })),
    ...tailnetHosts(text),
    ...addresses,
    ...all(text, LONG_NUMBER, "long_number"),
    ...emails(text, addresses),
    ...all(text, HOME, "home_path"),
  ];
}

// 이은 글의 꼴은 조각 사이의 공백까지 지우므로 끝을 넉넉히 잡으면 뒤의 글을 다 먹는다. 봇의 꼴이 서는 데 필요한 만큼만 잡고 낱말의 끝까지 넓힌다.
const JOINED_TOKEN = /\b(?:(?:ghp|gho|ghs|ghu|ghr|github_pat)_[A-Za-z0-9_]{20}|sk-[A-Za-z0-9_-]{20})/g;

// 따옴표, 더하기, 쉼표, 공백, 줄바꿈으로 쪼갠 비밀. 봇은 메타데이터 꼴은 이어서 보지 않는다.
function joinedSpans(text: string): Span[] {
  const joined = without(text, JOINTS);
  return [
    ...all(joined.text, JOINED_TOKEN, "credential").map((span) => {
      const { start, end, kind } = onto(joined, span);
      return { start, end: tokenEnd(text, runEnd(text, end, /[A-Za-z0-9_-]/)), kind };
    }),
    // 이은 글의 시작은 앞 낱말까지 붙은 자리라, 바탕 글에서 라벨이 든 낱말의 처음을 다시 찾는다.
    ...tailnetHosts(joined.text).map(({ labelEnd, end, kind }) => ({ start: runStart(text, joined.at[labelEnd - 1]!, HOST_CHAR), end: joined.at[end - 1]! + 1, kind })),
    ...all(joined.text, TAILSCALE_IP, "tailscale_ip").map((span) => onto(joined, span)),
  ];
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

// 이어 본 글은 바로 보이는 꼴이 하나도 없을 때만 본다. 바로 보이는 값을 가리면 그 표시가 이음도 끊는다.
function maskOnce(text: string): string {
  for (const find of [directSpans, joinedSpans]) {
    const visible = without(text, INVISIBLE);
    const spans = find(visible.text).map((span) => onto(visible, span));
    if (spans.length > 0) return mask(text, spans);
    const title = without(text.slice(0, TITLE_CHARS), INVISIBLE);
    // 제목의 끝에서 잘려 걸린 것은 원래 더 긴 값이라 그 값의 끝까지 가린다.
    const cut = find(title.text).map((span) => {
      const at = onto(title, span);
      return { ...at, end: runEnd(text, at.end, HOST_CHAR) };
    });
    if (cut.length > 0) return mask(text, cut);
  }
  return text;
}

// 표시를 넣으면 글자 자리가 밀려 제목의 끝에 다른 값이 올 수 있어 되풀이한다. 보통 한두 번이면 끝난다.
const PASSES = 8;

// 봇이 통과시킬 글. 걸리지 않는 글은 글자 그대로이고, 가려도 걸리면 null이다.
export function maskForPublic(text: string): string | null {
  let current = text;
  for (let pass = 0; pass < PASSES; pass += 1) {
    if (publicRisk(current) === null) return current;
    current = maskOnce(current);
  }
  return publicRisk(current) === null ? current : null;
}
