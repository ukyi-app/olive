// 칸에서 가린 값이 메시지에 되풀이되는 자리를 찾는다. 두 겹이고 둘 다 자리([처음, 끝))만 돌려준다. 자르는 곳은 redact.ts다.
// 하나는 같은 객체에서 가린 값을 글에서 찾고(knownValues), 하나는 이벤트처럼 원래 칸이 없는 객체에서 알려진 앞말 뒤를 자른다(echoRanges).
// 두 겹은 같은 원문을 따로 본다. 하나가 먼저 글을 바꾸면 다른 하나가 찾을 앞말이나 값이 깨진다.
import { withoutInvisible } from "../secret-scan/scan.ts";

export type Range = readonly [start: number, end: number];

type Cut = (text: string, from: number, head: string) => Range;

// Go %q로 감싼 글의 닫는 따옴표. level은 여는 따옴표 앞의 역슬래시 수다: 메시지가 다른 메시지에 %q로 다시 담기면 1, 3으로 는다. 없으면 글의 끝이다.
function closingQuote(text: string, from: number, level: number): number {
  for (let at = text.indexOf('"', from); at >= 0; at = text.indexOf('"', at + 1)) {
    let slashes = 0;
    while (at - slashes > from && text[at - slashes - 1] === "\\") slashes += 1;
    if (slashes < level) return at - slashes;
    if (slashes % (2 * (level + 1)) === level) return at - level;
  }
  return text.length;
}

const levelOf = (head: string): number => /\\*(?=")/.exec(head)?.[0].length ?? 0;
const inQuotes: Cut = (text, from, head) => [from, closingQuote(text, from, levelOf(head))];

const upTo = (mark: RegExp): Cut => {
  const pattern = new RegExp(mark.source, "g");
  return (text, from) => {
    pattern.lastIndex = from;
    return [from, pattern.exec(text)?.index ?? text.length];
  };
};

// 값 안에 닫는 표시와 같은 글자가 들 수 있는 자리는 마지막 것까지 가린다.
const upToLast = (mark: string): Cut => (text, from) => {
  const at = text.lastIndexOf(mark);
  return [from, at < from ? text.length : at];
};

const toTextEnd: Cut = (text, from) => [from, text.length];

const toLineEnd: Cut = (text, from) => {
  const at = text.indexOf("\n", from);
  const end = at < 0 ? text.length : at;
  return [from, end > from && text[end - 1] === "}" ? end - 1 : end];
};

// 검증 오류의 거절한 값. 글자 값은 %q이고, 묶음은 따옴표 밖의 ": 까닭" 앞까지다. 세 자리까지의 수(포트 이름, 복제 수 등)는 까닭을 읽는 데 쓴다.
const rejectedValue: Cut = (text, from) => {
  const small = /-?\d{1,3}(?=: |, |$)/y;
  small.lastIndex = from;
  if (small.test(text)) return [from, from];
  const mark = /(?<!\\)\\*"|: [a-z]/g;
  mark.lastIndex = from;
  for (let found = mark.exec(text); found !== null; found = mark.exec(text)) {
    if (!found[0].endsWith('"')) return [from, found.index];
    const level = found[0].length - 1;
    const end = Math.min(text.length, closingQuote(text, mark.lastIndex, level) + level + 1);
    if (found.index === from) return [from, end];
    mark.lastIndex = end;
  }
  return [from, text.length];
};

// 주소는 남기고 질의만 가린다. 따옴표로 감싼 주소의 질의에는 공백이 들 수 있어 닫는 따옴표까지다.
const urlQuery: Cut = (text, from, head) => {
  const stop = /[\s"'<>?]/g;
  stop.lastIndex = from;
  const at = stop.exec(text)?.index ?? text.length;
  if (text[at] !== "?") return [at, at];
  return head.includes('"') ? inQuotes(text, at + 1, head) : upTo(/[\s"'<>]/)(text, at + 1, head);
};

// 앞말과, 그 뒤에서 가릴 자리. 닫는 표시를 못 찾으면 끝까지 가린다: 이벤트 메시지는 1KiB에서 잘린다.
const ECHOES: readonly (readonly [RegExp, Cut])[] = [
  [/(?:Invalid|Unsupported|Duplicate) value: /g, rejectedValue],
  // kubelet의 훅 실패와 exec 프로브. 시간 초과는 CRI 클라이언트가 명령을 %q로 싣고, 종료 코드는 따옴표를 이스케이프하지 않은 '…'로 싣는다.
  [/(?:Exec|HTTP) lifecycle hook \(/g, upToLast(') for Container "')],
  [/\bcommand '/g, upToLast("' exited with ")],
  [/\bcommand(?: timed out:)? \\*"/g, inQuotes],
  // 컨테이너 시작 실패. 같은 경로를 따옴표 없이 한 번 더 적는다.
  [/\bexec: \\*"/g, inQuotes],
  [/": l?stat |\bfork\/exec /g, upTo(/: (?:no such file|permission denied|not a directory|is a directory|exec format error|file name too long|operation not permitted|argument list too long|too many levels)/)],
  [/\bhttps?:\/\//gi, urlQuery],
  [/(?<!\\)\\*"https?:\/\//gi, urlQuery],
  // Argo는 실패한 helm 명령을 따옴표 없이 잇는다. 값에 " --글"이 들 수 있어 Argo가 붙이는 플래그에서만 멈춘다.
  [/--set(?:-string|-json|-literal|-file)?[ =]/g, upTo(/ --(?:set(?:-string|-json|-literal|-file)?|values|api-versions|kube-version|namespace|name-template|version|include-crds|skip-crds|skip-tests|skip-schema-validation)(?=[ =`]|$)|` failed /)],
  // 서버 쪽 적용과 병합 오류. 값은 Go의 %v·%#v 꼴이다.
  [/valueUnstructured\{/g, toLineEnd],
  // 형이 다른 값 전체를 %v로 실은 꼴이라 값의 줄바꿈이 그대로 나온다. 값이 어디서 끝나는지 글로는 알 수 없다.
  [/\bexpected [a-z() ]{1,40}, got (?=&\{)/g, toTextEnd],
  [/\bexpected [a-z() ]{1,40}, got /g, toLineEnd],
  [/The order in patch list:\s?/g, upToLast("doesn't match $setElementOrder list")],
  [/\bmap: (?=map\[|\{)/g, upToLast("does not contain declared merge key")],
  [/\bpatch:\n/g, upToLast("\nto:\nResource:")],
  // kubectl은 패치를 만들지 못하면 옛것, 새것, 지금 것 객체 셋을 통째로 싣는다.
  [/\bcreating patch with:\n/g, upToLast("\nfor: ")],
  [/\berror found in #\d+ byte of /g, toTextEnd],
  [/\bcannot unmarshal !![a-z]+ `/g, upTo(/` into /)],
  // 값 없이 "number into …"로만 적는 꼴도 있다.
  [/\bcannot unmarshal number (?!into )/g, upTo(/ into /)],
  // kustomize는 인라인 패치와 literal을 통째로 싣는다.
  [/\bwith config: `/g, upToLast("\n`: ")],
  [/\[patch: \\*"/g, inQuotes],
  [/\bliteral sources \[/g, upToLast("]: ")],
  [/\bliteral source /g, upToLast(", expected key=value")],
];

export function echoRanges(text: string): Range[] {
  const ranges: Range[] = [];
  for (const [head, cut] of ECHOES) {
    head.lastIndex = 0;
    for (let found = head.exec(text); found !== null; found = head.exec(text)) {
      const [start, end] = cut(text, head.lastIndex, found[0]);
      if (end > start) ranges.push([start, end]);
      // 가린 자리 안은 다시 보지 않는다. 되돌아가면 앞말이 되풀이되는 글에서 제곱으로 느려진다.
      head.lastIndex = Math.max(head.lastIndex, end);
    }
  }
  return ranges;
}

export function cutRanges(text: string, ranges: readonly Range[], mask: string): { readonly text: string; readonly count: number } {
  let out = "";
  let at = 0;
  let count = 0;
  for (const [start, end] of [...ranges].sort((a, b) => a[0] - b[0] || b[1] - a[1])) {
    if (end <= at) continue;
    // 앞 자리와 겹치면 이미 낸 표시가 이 자리까지 덮는다.
    if (start >= at && !(start === at && count > 0)) {
      out += text.slice(at, start) + mask;
      count += 1;
    }
    at = end;
  }
  return { text: out + text.slice(at), count };
}

// 메시지는 값을 %q, %#v, JSON으로 옮겨 적으며 역슬래시를 겹으로 붙이고 줄을 바꾼다. 양쪽에서 공백·따옴표·이스케이프를 빼고 견주면 몇 겹이든 같은 글이 된다.
interface Squashed {
  readonly text: string;
  // 남은 글자마다 원문의 처음과 끝. 이스케이프 하나는 원문 여러 글자를 차지한다.
  readonly at: Uint32Array;
  readonly to: Uint32Array;
}

const CODE_ESCAPE = /x[0-9a-f]{2}|u[0-9a-f]{4}/iy;
// 기본 평면 밖의 글자는 JSON에서 이스케이프 둘(서로게이트 짝)로 적힌다. 그 뒤쪽이다.
const LOW_ESCAPE = /\\+u(d[c-f][0-9a-f]{2})/iy;
const LETTER_ESCAPES: Readonly<Record<string, number>> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13 };
const DROPPED = new Set([...' \t\r\n\v\f"\'`<>&'].map((char) => char.charCodeAt(0)));

// 역슬래시 뒤의 글자가 이스케이프인지 값의 첫 글자인지(CORP\bob) 글로는 가를 수 없다. narrow는 줄바꿈과 빼는 글자의 이스케이프만 푼다.
function squash(text: string, narrow = false): Squashed {
  const kept = new Uint16Array(text.length);
  const at = new Uint32Array(text.length);
  const to = new Uint32Array(text.length);
  let size = 0;
  for (let i = 0; i < text.length; i += 1) {
    const start = i;
    let code = text.charCodeAt(i);
    if (code === 92) {
      while (text.charCodeAt(i + 1) === 92) i += 1;
      CODE_ESCAPE.lastIndex = i + 1;
      const letter = LETTER_ESCAPES[text[i + 1] ?? ""];
      const escape = letter === undefined ? CODE_ESCAPE.exec(text)?.[0] : text[i + 1];
      if (escape === undefined) continue;
      code = letter ?? Number.parseInt(escape.slice(1), 16);
      if (narrow && (letter === undefined ? !DROPPED.has(code) : !"nrt".includes(escape))) continue;
      i += escape.length;
      // 보이지 않는 글자는 redact.ts가 값에서 미리 뺀다. 이스케이프된 것도 빼야 같은 글이 된다.
      LOW_ESCAPE.lastIndex = i + 1;
      const low = code >= 0xd800 && code <= 0xdbff ? LOW_ESCAPE.exec(text) : null;
      if (withoutInvisible(String.fromCharCode(code, ...(low === null ? [] : [Number.parseInt(low[1]!, 16)]))) === "") {
        if (low !== null) i = LOW_ESCAPE.lastIndex - 1;
        continue;
      }
    }
    if (DROPPED.has(code)) continue;
    kept[size] = code;
    at[size] = start;
    to[size] = i + 1;
    size += 1;
  }
  return { text: Buffer.from(kept.buffer, 0, size * 2).toString("utf16le"), at: at.subarray(0, size), to: to.subarray(0, size) };
}

// 네 글자보다 짧은 값과 메시지의 고정 글에 쓰이는 낱말은 찾지 않는다. "true"나 "start"를 지우면 까닭을 읽을 수 없고, 그 낱말이 값이었다는 것은 글에서 드러나지 않는다.
const MIN_LENGTH = 4;
const COMMON_WORDS = new Set(
  ("true false null none default error errors failed failure fail warning info debug trace level container containers image pull command args exec probe liveness readiness startup " +
    "start started starting restart running stop stopped exit exited code status state message reason ready waiting timeout timed read write open close connect connection refused reset " +
    "http https grpc host port path file directory found invalid value values expected must with from into after before server client serve service services node pods deployment application " +
    "cluster database backup secret secrets configmap volume mount namespace resource kubernetes kubelet certificate order challenge sync synced apply template helm kustomize chart " +
    "production staging development test latest enabled disabled always never json yaml text").split(" "),
);
// 이보다 짧은 값은 낱말의 경계에서만 찾는다. 짧은 글자는 다른 낱말 속에 우연히 들어 있다.
const ANYWHERE_LENGTH = 8;
// 앞머리가 같은 값이 이보다 많으면 하나씩 견주지 않고 앞머리만 보고 그 낱말을 가린다. 견주는 비용이 값의 수만큼 늘지 않게 한다.
const MAX_SAME_HEAD = 64;
const LONGEST_HEAD = 64;
const isWordCode = (code: number) => (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);

// 값 하나에서 메시지에 따로 나올 수 있는 조각: 줄, "이름: 값"·"이름=값"의 값, 플래그 뒤의 값, 인증 방식 뒤의 값, 주소 속 비밀번호.
function* piecesOf(value: string): Generator<string> {
  yield value;
  if (value.includes("\n")) yield* value.split("\n");
  const valued = /(?<![\w.-])(?:-{1,2}[A-Za-z][\w-]{0,64}[ =]|[\w.-]{1,64}["']?(?:\s?=\s?|:\s))(?:"([^"\n]+)"|'([^'\n]+)'|([^\s"',;}&]+))/g;
  for (const [, double, single, bare] of value.matchAll(valued)) {
    const piece = double ?? single ?? bare!;
    // 다섯 자리까지의 수는 포트와 크기다. 메시지에서 지우면 어디에 붙지 못했는지 알 수 없다.
    if (!/^(?:\d{1,5}$|\/\/|-)/.test(piece)) yield piece;
  }
  const scheme = /^(?:bearer|basic|token|api-?key|negotiate)\s+(\S+)$/i.exec(value);
  if (scheme !== null) yield scheme[1]!;
  for (const [, password] of value.matchAll(/:\/\/[^\s\/:@]{0,256}:([^\s"']{1,512})@/g)) yield password!;
}

export function knownValues(hidden: ReadonlySet<string>, shown: ReadonlySet<string>): (text: string) => Range[] {
  const heads = new Set<string>();
  // 앞머리(4, 8, 16, 32, 64자 가운데 값에 들어가는 가장 긴 것)에서 그 머리를 가진 값들로.
  const byHead = new Map<string, string[]>();
  const spaced = new Set<string>();
  const sizes = new Set<number>();
  for (const value of hidden) {
    for (const piece of piecesOf(value)) {
      const trimmed = piece.trim();
      if (trimmed.length < MIN_LENGTH || shown.has(trimmed) || COMMON_WORDS.has(trimmed.toLowerCase())) continue;
      const { text } = squash(trimmed);
      if (text.length < MIN_LENGTH) continue;
      if (/\s/.test(trimmed)) spaced.add(text);
      let size = MIN_LENGTH;
      while (size < LONGEST_HEAD && size * 2 <= text.length) size *= 2;
      const head = text.slice(0, size);
      const same = byHead.get(head);
      if (same === undefined) byHead.set(head, [text]);
      else if (same.length <= MAX_SAME_HEAD && !same.includes(text)) same.push(text);
      heads.add(text.slice(0, MIN_LENGTH));
      sizes.add(size);
    }
  }
  if (heads.size === 0) return () => [];

  const find = (source: string, narrow: boolean): Range[] => {
    const { text, at, to } = squash(source, narrow);
    const ranges: Range[] = [];
    // 원문에서 바로 붙은 글자나 숫자가 있으면 낱말의 가운데다.
    const glued = (index: number) => index > 0 && index < text.length && to[index - 1] === at[index] && isWordCode(text.charCodeAt(index - 1)) && isWordCode(text.charCodeAt(index));
    const fits = (value: string, from: number): boolean => {
      if (!text.startsWith(value, from)) return false;
      const end = from + value.length;
      if (value.length < ANYWHERE_LENGTH && (glued(from) || glued(end))) return false;
      return value.length >= 2 * ANYWHERE_LENGTH || spaced.has(value) || !/\s/.test(source.slice(at[from], to[end - 1]));
    };
    const lengthAt = (from: number): number => {
      let longest = 0;
      for (const size of sizes) {
        const same = byHead.get(text.slice(from, from + size));
        if (same === undefined) continue;
        if (same.length > MAX_SAME_HEAD) {
          let end = from + size;
          while (end < text.length && at[end] === to[end - 1]) end += 1;
          longest = Math.max(longest, end - from);
        } else if (size < LONGEST_HEAD) {
          for (const value of same) if (value.length > longest && fits(value, from)) longest = value.length;
        } else {
          // 긴 값은 앞머리만 맞아도 그 값이다. 메시지가 잘렸을 수 있으므로 같은 데까지 가린다.
          for (const value of same) {
            let length = size;
            while (length < value.length && from + length < text.length && value.charCodeAt(length) === text.charCodeAt(from + length)) length += 1;
            longest = Math.max(longest, length);
          }
        }
      }
      return longest;
    };
    for (let i = 0; i + MIN_LENGTH <= text.length; ) {
      const length = heads.has(text.slice(i, i + MIN_LENGTH)) ? lengthAt(i) : 0;
      if (length > 0) ranges.push([at[i]!, to[i + length - 1]!]);
      i += Math.max(1, length);
    }
    return ranges;
  };
  return (source) => (/\\[abfvxu]/i.test(source) ? [...find(source, false), ...find(source, true)] : find(source, false));
}
