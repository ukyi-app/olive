// 메모를 계약 v1의 결과로 만든다. 모델의 글에서 이름표 줄을 읽고, 모델이 쓰든 안 쓰든 드러나야 하는 것(본 곳, 못 본 것, 멈춘 까닭, 한계)은
// 연결기의 조회 기록에서 코드가 적는다. 모델의 글이 없어도 결과가 나온다.
import { canonicalJson, limits as contract, type Result } from "../contract/v1/index.ts";
import { echoesCredential } from "../claude/credential-echo.ts";
import { isKoreanProse } from "../secret-scan/headers.ts";
import { MARK, withoutMarks } from "../secret-scan/mark.ts";
import { residue, scanSpans, scanText, type Span, withoutInvisible } from "../secret-scan/scan.ts";
import type { Verdict } from "../supervisor/accounts/judge.ts";
import { CAUSE_LABELS, excludedFrom, isNone, isUnbacked } from "./causes.ts";
import { FAILURE_LABEL, failureItem } from "./failure.ts";
import type { GradeClaim } from "./grade.ts";
import type { Limits, Stop } from "./limits.ts";
import { finishedOf, LOG_TEXT_WITHHELD, meaningOf } from "./relay-routes.ts";
import type { Family, QueryRecord } from "./shared.ts";

export const MEMO_LABELS = { summary: "요약", observed: "관찰", guess: "추정", unseen: "못 본 것", next: "다음" } as const;
type Section = keyof typeof MEMO_LABELS;
export type Memo = Record<Section, string[]>;
const STOPPED = "멈춘 까닭";

export const WITHHELD = "비밀로 보이는 글이 있어 내지 않음";
const LIMITATION = "저장소 선언과는 대조하지 않았다.";
const NO_FREE_TEXT = "로그와 메시지의 글은 보지 않았다.";
const SOME_FREE_TEXT = "일부 조회에서는 로그와 메시지의 글을 볼 수 없었다.";

// 글의 조각과 그것을 쓴 쪽. queries는 모델이 쓴 조회문, mark는 가린 자리의 표시, code는 코드가 넣은 나머지(이름표, 구분 글자, 괄호, 자른 표시)다.
// 자격 검사는 코드가 넣은 글을 빼고 이어 본다. 완성된 글에서는 상한에 걸려 중간에서 잘린 것을 알아볼 수 없으므로, 만들 때 표시하고 자르거나 가릴 때도 나른다.
interface Piece {
  readonly from: "model" | "queries" | "mark" | "code";
  readonly text: string;
}
// lineOf만 만든다. 빈 조각이 없고 이웃한 조각은 쓴 쪽이 서로 다르다. 같은 쪽의 글이 둘로 나뉘어 있으면 그 사이에 걸친 표시를 조각마다 찾는 쪽이 놓친다.
declare const settled: unique symbol;
type Line = readonly Piece[] & { readonly [settled]: true };
const piece = (from: Piece["from"], text: string): Piece => ({ from, text });
const code = (text: string) => piece("code", text);
function lineOf(pieces: readonly Piece[]): Line {
  const out: Piece[] = [];
  for (const { from, text } of pieces) {
    if (text === "") continue;
    const last = out.at(-1);
    if (last?.from === from) out[out.length - 1] = piece(from, last.text + text);
    else out.push(piece(from, text));
  }
  return out as unknown as Line;
}
const codeLine = (text: string) => lineOf([code(text)]);
const plain = (pieces: readonly Piece[]) => pieces.map(({ text }) => text).join("");
const join = (lines: readonly Line[], separator: Piece): Line => lineOf(lines.flatMap((line, at) => (at === 0 ? line : [separator, ...line])));
const unique = (lines: readonly Line[]): Line[] => [...new Map(lines.map((line) => [plain(line), line])).values()];
function slice(line: Line, start: number, end = Infinity): Line {
  let at = 0;
  return lineOf(
    line.map(({ from, text }) => {
      const kept = text.slice(Math.max(0, start - at), Math.max(0, end - at));
      at += text.length;
      return piece(from, kept);
    }),
  );
}

const FAMILY: Readonly<Record<Family, string>> = { kube: "Kubernetes 상태", logs: "로그", metrics: "지표" };
const FAMILIES = Object.keys(FAMILY) as Family[];

// s: 점이 줄 구분자(U+2028)에서 멈추면 그 글자가 든 줄의 이름표를 놓친다.
const LINE = new RegExp(`^(${Object.values(MEMO_LABELS).join("|")})\\s*[::]\\s*(.*)$`, "s");
const sectionOf = (label: string) => (Object.keys(MEMO_LABELS) as Section[]).find((key) => MEMO_LABELS[key] === label)!;

const BULLET = /^\s*(?:[-*•]|\d+[.)])\s+/;
// 모델이 붙이곤 하는 목록 표시, 제목 표시, 굵은 글씨를 벗긴다.
const bare = (raw: string) => raw.replace(/^[\s#>]*(?:(?:[-*•]|\d+[.)])\s+)?/, "").replaceAll("**", "").trim();

// 이름표 줄이 하나도 없으면 null. 이름표 없는 줄은 앞 항목에 잇는다. 첫 이름표 앞의 글은 버리지 않고 요약 앞에 둔다.
// clean은 앞줄에 설명 줄을 잇기 전에 앞줄을 가린다. 쿠키의 값은 줄 끝까지라, 이은 뒤에만 가리면 다음 줄의 결론까지 지워진다. 설명이 아닌 줄은 값의 뒷부분일 수 있어(password="앞⏎뒤") 가리지 않고 잇는다.
export function parseMemo(text: string, clean: (line: string) => string = (line) => line): Memo | null {
  const memo: Memo = { summary: [], observed: [], guess: [], unseen: [], next: [] };
  const lead: string[] = [];
  let section: Section | null = null;
  // 마지막 항목에서 아직 가리지 않은 뒷부분의 자리. 줄마다 항목 전체를 다시 가리면 긴 항목에서 제곱으로 느려진다.
  let open = 0;
  for (const raw of text.split("\n")) {
    const bullet = BULLET.test(raw);
    const line = bare(raw);
    if (line === "") continue;
    const labelled = LINE.exec(line);
    if (labelled !== null) {
      section = sectionOf(labelled[1]!);
      open = 0;
      if (labelled[2] !== "") memo[section].push(labelled[2]!);
    } else if (section === null) lead.push(line);
    else if (bullet || memo[section].length === 0) {
      open = 0;
      memo[section].push(line);
    } else {
      let before = memo[section].pop()!;
      if (isKoreanProse(line) && !/["'`]/.test(line)) {
        before = before.slice(0, open) + clean(before.slice(open));
        open = before.length + 1;
      }
      memo[section].push(`${before} ${line}`);
    }
  }
  if (section === null) return null;
  memo.summary.unshift(...lead);
  return memo;
}

export interface MemoInput {
  readonly text: string;
  readonly queries: readonly QueryRecord[];
  // 모델이 도구로 넘긴 원인. 메모의 글과 섞지 않는다.
  readonly causes?: GradeClaim | null;
  // 조회를 닫거나 모델을 끝낸 까닭.
  readonly stop: Stop | null;
  // 모델이 스스로 글을 마쳤다.
  readonly complete: boolean;
  // 모델은 스스로 끝났는데 그 출력의 끝을 보지 못했거나 읽지 못한 줄이 있다. complete는 거짓이다.
  readonly unread?: boolean;
  // 응답이 끊겨 이어지지 않은 줄을 글에서 뺐다.
  readonly dropped?: boolean;
  // 부탁한 모델이 쓴 것인지 확인하지 못했다.
  readonly otherModel?: boolean;
  // 모델이 끝난 모습의 판정. 실패면 감독이 읽을 항목 하나를 더한다.
  readonly failure?: Verdict | null;
  // 어떤 글에도 조각으로라도 나오면 안 되는 값.
  readonly forbidden: readonly string[];
  readonly limits: Limits;
}

const STOP_TEXT: Readonly<Record<Stop, (limits: Limits) => string>> = {
  time: ({ totalMs }) => `시간 상한(${Math.round(totalMs / 60_000)}분)이 가까워 조회를 멈췄다.`,
  tokens: ({ tokens }) => `토큰 상한(${tokens})이 가까워 조회를 멈췄다.`,
  output: ({ outputTokens }) => `출력 토큰 상한(${outputTokens})이 가까워 조회를 멈췄다.`,
  queries: ({ queries }) => `조회 횟수 상한(${queries}번)에 닿아 멈췄다.`,
  bytes: () => "받을 수 있는 자료의 상한에 닿아 조회를 멈췄다.",
  usage_unknown: () => "토큰 사용량을 셀 수 없어 멈췄다.",
  tools_unexpected: () => "모델에게 조회 도구 밖의 도구가 열려 있어 시작하지 않고 멈췄다.",
  tools_missing: () => "조회 도구를 모델에게 잇지 못해 멈췄다.",
  model_refused: () => "모델의 자격이 거절됐다.",
  model_limited: () => "모델의 사용량 한도에 걸렸다.",
  model_throttled: () => "모델 요청이 제한됐다. 사용량 한도인지는 확인하지 못했다.",
  model_unavailable: () => "모델이 답하지 않았다.",
  usage_credits: () => "계정의 추가 과금이 켜져 있어 모델의 답을 사용하지 않는다. 계정 설정에서 추가 과금을 끈 뒤 다시 부탁한다.",
};
// 메모가 없는 까닭을 이미 말한다.
const MODEL_DOWN: ReadonlySet<Stop | null> = new Set(["model_refused", "model_limited", "model_throttled", "model_unavailable", "usage_credits"]);

const RELAY_DOWN = new Set(["unreachable", "no_answer", "answer_unreadable", "relay_not_ready"]);
const tally = (values: readonly string[]) => {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1]).map(([value, count]) => `${value} ${count}번`).join(", ");
};
// 없다는 답도 본 것이다.
const seen = ({ outcome }: QueryRecord) => outcome === "ok" || outcome === "partial" || outcome === "absent";

// 조회 기록에서 사람이 알아야 할 못 본 것. 모델이 적었는지와 상관없이 늘 적는다: 빠지면 보지 못한 것이 "문제없음"으로 읽힌다.
// named가 거짓이면 조회문을 싣지 않고 수만 적는다.
export const unseenFrom = (queries: readonly QueryRecord[], named = true): string[] => [...failedFrom(queries), ...cutFrom(queries, named).map(plain)];

function failedFrom(queries: readonly QueryRecord[]): string[] {
  const out: string[] = [];
  for (const family of FAMILIES) {
    const asked = queries.filter((query) => query.family === family && query.outcome !== "refused");
    const failed = asked.filter(({ outcome }) => outcome === "failed");
    if (failed.length === 0) continue;
    const why = tally(failed.map(({ code }) => meaningOf(code ?? "")));
    out.push(
      asked.some(seen)
        ? `${FAMILY[family]} 조회 ${asked.length}번 가운데 ${failed.length}번은 보지 못했다(${why}).`
        : `${FAMILY[family]}: 하나도 보지 못했다. 조회 ${failed.length}번이 모두 실패했다(${why}).`,
    );
  }
  return out;
}

function cutFrom(queries: readonly QueryRecord[], named: boolean): Line[] {
  const finished = finishedOf(queries);
  const cut = queries.filter((query) => query.outcome === "partial" && !finished.has(query));
  if (cut.length === 0) return [];
  const head = `조회 ${cut.length}번은 답의 일부만 봤다`;
  const targets = cut.map(({ target, newest }) => lineOf([piece("queries", target), code(newest ? " (새 줄부터 본 것)" : "")]));
  return [named ? lineOf([code(`${head}: `), ...join(unique(targets), code("; "))]) : codeLine(`${head}.`)];
}

function placesFrom(queries: readonly QueryRecord[]): Line[] {
  const places = queries.filter(seen).map(({ family, target, window, outcome, empty, cursor }) => {
    const range = window === null ? "" : window.start === window.end ? ` (${window.start})` : ` (${window.start}~${window.end})`;
    // 이어 읽은 쪽이 빈 것은 앞쪽에서 다 봤다는 뜻이다.
    const none = outcome === "absent" ? " (대상 없음)" : empty && cursor === null ? " (0건)" : "";
    return lineOf([code(`${FAMILY[family]} `), piece("queries", target), code(range + none)]);
  });
  return unique(places);
}

// 조회문을 뺀 본 곳.
function placeCounts(queries: readonly QueryRecord[]): string[] {
  const counts = FAMILIES.map((family) => [FAMILY[family], queries.filter((query) => query.family === family && seen(query)).length] as const).filter(([, count]) => count > 0);
  return counts.length === 0 ? [] : [`${counts.map(([name, count]) => `${name} ${count}번`).join(", ")}(조회문은 ${WITHHELD})`];
}

// 중계의 모드는 진단 도중에 바뀔 수 있어 조회마다 본다. 글까지 보여 준 답이 하나도 없으면 글을 보지 않은 것이다: 거절과 "대상 없음"만 받으면 모드를 알 수 없는데, 어느 쪽이든 같다.
function textLimit(queries: readonly QueryRecord[]): string | null {
  const limited = ({ withheld, code }: QueryRecord) => withheld === true || code === LOG_TEXT_WITHHELD;
  if (!queries.some((query) => (query.outcome === "ok" || query.outcome === "partial") && !limited(query))) return NO_FREE_TEXT;
  return queries.some(limited) ? SOME_FREE_TEXT : null;
}

function limitation(queries: readonly QueryRecord[]): string {
  const unasked = FAMILIES.filter((family) => !queries.some((query) => query.family === family && query.outcome !== "refused")).map((family) => FAMILY[family]);
  const unread = textLimit(queries);
  const known = unread === null ? LIMITATION : `${LIMITATION} ${unread}`;
  return unasked.length === 0 ? known : `${known} ${unasked.join(", ")}: 조회하지 않았다.`;
}

function ending({ stop, complete, unread, dropped, otherModel, limits }: MemoInput, written: boolean): string[] {
  const out = stop === null ? [] : [STOP_TEXT[stop](limits)];
  if (complete && dropped) out.push("응답의 상한에서 끊겨 이어지지 않은 줄을 뺐다.");
  const end = unread ? "모델의 출력을 끝까지 읽지 못했다." : written ? "모델이 메모를 끝내지 못하고 멈췄다." : "모델이 메모를 쓰지 못하고 끝났다.";
  if (!complete && (written || !MODEL_DOWN.has(stop))) out.push(written ? `${end} 뒷부분이 빠졌을 수 있다.` : end);
  if (otherModel && written) out.push("메모를 정해 둔 모델이 썼는지 확인하지 못했다.");
  return out;
}

// 계약이 거절하는 글자(제어 문자, 줄 구분자, 방향 제어, 짝 없는 서로게이트)를 빼고 한 줄로 만든다. 조각의 경계에 걸친 빈칸도 이은 글에서처럼 하나로 본다.
function flatten(line: Line): Line {
  let blank = false;
  const pieces = line.map(({ from, text }) => {
    const spaced = text.toWellFormed().replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, " ");
    const rest = blank && spaced.startsWith(" ") ? spaced.slice(1) : spaced;
    if (spaced !== "") blank = spaced.endsWith(" ");
    return piece(from, rest.replace(/[\p{Cf}\ufffd]/gu, ""));
  });
  const out = lineOf(pieces);
  const text = plain(out);
  return slice(out, text.length - text.trimStart().length, text.trimEnd().length);
}
export const oneLine = (text: string) => plain(flatten(codeLine(text)));
const CUT = "…(줄임)";
// 전체 크기에 맞추느라 항목 하나를 줄이는 가장 낮은 상한.
const SHORTEST_ITEM = 160;
// 계약은 글자를 코드 포인트로 센다.
const clip = (line: Line, max: number): Line => {
  const chars = [...plain(line)];
  return chars.length <= max ? line : lineOf([...slice(line, 0, chars.slice(0, max - CUT.length).join("").length), code(CUT)]);
};

// spans(plain(line)의 자리)를 표시로 바꾼다. 표시가 여러 조각에 걸치면 시작한 조각의 자리에 한 번 넣는다.
function masked(line: Line, spans: readonly Span[]): Line {
  const out: Piece[] = [];
  let next = 0;
  let at = 0;
  for (const { from, text } of line) {
    const end = at + text.length;
    let kept = at;
    for (let span = spans[next]; span !== undefined && span.start < end; span = spans[next]) {
      if (span.start >= at) out.push(piece(from, text.slice(kept - at, span.start - at)), piece(span.kind === "invisible" ? from : "mark", span.mark));
      kept = Math.min(span.end, end);
      if (span.end > end) break;
      next += 1;
    }
    out.push(piece(from, text.slice(kept - at)));
    at = end;
  }
  return lineOf(out);
}
// 앞서 가린 글을 다시 읽으면 표시도 모델의 글로 들어온다. 모델이 흉내 낸 표시와는 갈리지 않아 둘 다 표시로 본다.
const WRITTEN_MARK = new RegExp(`(${MARK}|${WITHHELD})`);
const withMarks = (line: Line): Line => lineOf(line.flatMap(({ from, text }) => text.split(WRITTEN_MARK).map((part, at) => piece(at % 2 === 1 ? "mark" : from, part))));

// 결과가 되기 전의 메모.
interface Item {
  readonly kind: Result["items"][number]["kind"];
  readonly line: Line;
}
interface Draft {
  readonly summary: Line;
  readonly items: readonly Item[];
}
const resultOf = ({ summary, items }: Draft): Result => ({
  role: "diagnosis",
  // 상한에 닿은 메모도 쓸 수 있는 결과다. 실패로 내면 사람에게 본 것이 전해지지 않는다.
  outcome: "completed",
  summary: plain(summary),
  items: items.map(({ kind, line }) => ({ kind, text: plain(line) })),
  refs: [],
});

// 모델이 스스로 끝까지 쓴 메모인가. outcome은 모델이 답하지 못해도 completed라 근거가 되지 않는다. 모델의 글이 실린 이름표가 있고, 멈춘 까닭과 실패 항목이
// 없을 때만 참이다. 못 본 것은 코드도 적으므로 세지 않는다. 확인하지 못하는 메모(이름표 없는 글, 가린 메모)는 거짓이다.
export function finishedByModel({ role, items }: Pick<Result, "role" | "items">): boolean {
  const has = (label: string) => items.some(({ text }) => text.startsWith(`${label}: `));
  return role === "diagnosis" && !has(STOPPED) && !has(FAILURE_LABEL) && [MEMO_LABELS.observed, MEMO_LABELS.guess, MEMO_LABELS.next].some(has);
}

const withoutLabel = (text: string) => text.slice(text.indexOf(": ") + 2);

const sizeOf = (value: unknown) => Buffer.byteLength(canonicalJson(value));
// 직렬화한 크기를 over바이트 이상 줄인다. SHORTEST_ITEM보다 짧아져야 하면 null.
function shorten(line: Line, over: number): Line | null {
  const text = plain(line);
  const chars = [...(text.endsWith(CUT) ? text.slice(0, -CUT.length) : text)];
  while (chars.length + CUT.length > SHORTEST_ITEM) {
    chars.pop();
    const kept = chars.join("");
    if (sizeOf(kept + CUT) <= sizeOf(text) - over) return lineOf([...slice(line, 0, kept.length), code(CUT)]);
  }
  return null;
}

// 자리가 모자라면 남는 줄을 마지막 줄에 잇는다. 말없이 빼지 않는다.
const fold = (lines: readonly Line[], max: number): Line[] => (lines.length <= max ? [...lines] : [...lines.slice(0, max - 1), join(lines.slice(max - 1), code(" / "))]);
// 긴 목록을 항목 상한에 맞춰 max개로 나누고, 넘치면 몇 곳을 뺐는지 적는다. joinable이 거짓인 줄은 잇지 않는다.
function pack(places: readonly Line[], max: number, size: number, joinable: (line: Line) => boolean): Line[] {
  const out: Line[] = [];
  let used = 0;
  for (const place of places) {
    const short = clip(place, 160);
    const last = out.at(-1);
    const joined = last === undefined ? short : join([last, short], code("; "));
    if (last !== undefined && [...plain(joined)].length <= size && joinable(joined)) out[out.length - 1] = joined;
    else if (out.length < max) out.push(short);
    else break;
    used += 1;
  }
  if (used < places.length) out[out.length - 1] = lineOf([...out.at(-1)!, code(` 외 ${places.length - used}곳`)]);
  return out;
}

// "이름: 값"뿐인 줄. 앞줄에 이으면 비밀 검사가 값으로 보지 않으므로 잇기 전에 그 줄만 가린다. 따옴표, =, ;가 든 값은 다음 줄로 이어질 수 있어 두고, 남으면 exposes가 잡는다.
const ALONE = /^[\w.-]+:\s+[^\s"'`=;]+$/;
// 끝 줄도 본문 줄도 따라오지 않는 개인 키의 머리 줄. 비밀 검사는 끝 줄이 없으면 글 끝까지 키로 보므로, 머리 줄을 말하기만 한 메모가 통째로 사라진다. 글자뿐인 줄(CrashLoopBackOff)은 본문으로 치지 않는다.
const LONE_KEY_HEAD = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----(?![\s\S]*(?:-----END |^[ \t]*(?=[A-Za-z]*[0-9+\/=])[A-Za-z0-9+\/=]{8,}[ \t]*$))/gm;

// 줄을 합치기 전의 글. 줄의 경계와 들여쓰기로만 드러나는 비밀이 있어 둘은 남기고, 그 사이에 끼는 표시와 이름표는 벗긴다.
const linesOf = (text: string): string =>
  text
    .split("\n")
    .map((raw) => {
      const line = bare(raw);
      return /^(?:\s*[#>]+ ?)*(\s*)/.exec(raw)![1]! + (LINE.exec(line)?.[2] ?? line);
    })
    .join("\n")
    .replace(LONE_KEY_HEAD, "");

const countOf = (text: string, word: string) => text.split(word).length - 1;
// 줄을 합치기 전의 글(source)에서 가려지는 낱말이 메모에 실을 글(shown)에 남았는가. 가릴 자리를 짚지 못하는 글도 남은 것으로 본다.
// 가린 글과 나온 수를 견준다: 다른 자리에 드러나 있는 같은 낱말(postgres)은 남은 것이 아니다. 한글 설명은 값이 아니다.
function exposes(source: string, shown: string): boolean {
  const scanned = scanText(source);
  if (scanned.verdict !== "masked") return scanned.verdict === "blocked";
  const [kept, out] = [scanned.text, shown].map(withoutMarks) as [string, string];
  const words = new Set(source.split("\n").filter((line) => !isKoreanProse(line.trim())).flatMap((line) => line.split(/[\s\p{Cc}]+/u)));
  return [...words].some((word) => word !== "" && countOf(out, word) > countOf(kept, word));
}

export function buildResult(input: MemoInput): Result {
  const { queries } = input;
  const visible = withoutInvisible(input.text);
  // 자격 전체이거나 그 조각이 든 글.
  const carries = (texts: readonly string[]) => input.forbidden.some((value) => value !== "" && (texts.join("").includes(value) || echoesCredential(texts, value)));
  const withheld = lineOf([piece("mark", WITHHELD)]);
  const clean = (raw: Line): Line => {
    const line = flatten(raw);
    const text = plain(line);
    if (text === "") return line;
    if (carries([text])) return withheld;
    const { result, spans } = scanSpans(text);
    return result.verdict === "blocked" ? withheld : withMarks(masked(line, spans));
  };
  const cleanModel = (text: string) => clean(lineOf([piece("model", text)]));
  const cleanText = (text: string) => plain(cleanModel(text));
  const text = visible
    .split("\n")
    .map((raw) => (ALONE.test(bare(raw)) ? (BULLET.exec(raw)?.[0] ?? "") + cleanText(bare(raw)) : raw))
    .join("\n");
  const memo = parseMemo(text, cleanText);
  const loose = memo === null ? cleanModel(text) : lineOf([]);
  const written = memo !== null || plain(loose) !== "";
  const reasons = ending(input, written);
  const asked = queries.filter(({ outcome }) => outcome !== "refused").length;

  const cleaned = memo === null ? null : (Object.fromEntries(Object.entries(memo).map(([section, lines]) => [section, lines.map(cleanModel).filter((line) => plain(line) !== "")])) as Record<Section, Line[]>);

  const source = linesOf(visible);
  // 모델의 글을 실리는 차례대로.
  const summary = clean(join(cleaned?.summary ?? [], piece("model", " ")));
  const shown = (cleaned === null ? [loose] : [summary, ...cleaned.observed, ...cleaned.guess, ...cleaned.unseen, ...cleaned.next]).map(plain);
  const exposed = exposes(source, shown.join("\n"));
  // 실패하거나 거절된 조회의 조회문은 메모에 싣지 않는다.
  const targets = queries.filter(seen).map(({ target }) => target);
  const failed = input.failure == null ? null : failureItem(input.failure);

  // use: 모델의 글을 싣는다. named: 조회문을 싣는다. 둘 다 거짓이면 코드가 정한 글과 수만 남는다.
  const compose = ({ use, named }: { readonly use: boolean; readonly named: boolean }, itemMax: number, summaryMax: number): Draft => {
    const model = (section: Section) => (use && cleaned !== null ? cleaned[section] : []);
    const undecided = `조회 ${asked}번까지 하고 결론을 내지 못했다.`;
    const body: Line = !use
      ? codeLine(`${WITHHELD}. ${undecided}`)
      : plain(summary) !== ""
        ? summary
        : memo !== null
          ? codeLine("모델이 요약을 쓰지 않았다. 아래 항목이 메모의 전부다.")
          : plain(loose) !== ""
            ? lineOf([code("모델의 글(사실과 추정을 나누지 않음): "), ...loose])
            : codeLine([undecided, ...reasons].join(" "));
    const blind = queries.some(seen) ? "" : queries.some(({ code }) => code !== null && RELAY_DOWN.has(code)) ? "관측 중계가 답하지 않아 관측 자료를 하나도 보지 못했다. " : "관측 자료를 하나도 보지 못했다. ";
    // 하나씩 깨끗한 글도 이으면 비밀의 꼴이 된다(token="로 끝나는 조회문과 따옴표가 든 다음 조회문). 그런 조회문은 잇지 않는다: 이어서 가리면 다음 조회문까지 지워진다.
    // 다른 줄도 이은 뒤에 다시 검사한다.
    const places = named ? pack(placesFrom(queries).map(clean), 2, itemMax - 20, (line) => plain(clean(line)) === plain(line)) : placeCounts(queries).map(codeLine);
    const labelled = (kind: Item["kind"], label: string, lines: readonly Line[], max: number): Item[] =>
      fold(lines, max).map((line) => ({ kind, line: clip(lineOf([code(`${label}: `), ...clean(line)]), itemMax) }));
    const itemsWith = (nextMax: number): Item[] => [
      ...labelled("finding", MEMO_LABELS.observed, model("observed"), 5),
      ...labelled("question", MEMO_LABELS.guess, model("guess"), 3),
      ...labelled("risk", MEMO_LABELS.unseen, model("unseen"), 2),
      ...labelled("risk", MEMO_LABELS.unseen, failedFrom(queries).map(codeLine), FAMILIES.length),
      ...labelled("risk", MEMO_LABELS.unseen, cutFrom(queries, named), 1),
      ...labelled("risk", STOPPED, reasons.length === 0 ? [] : [codeLine(reasons.join(" "))], 1),
      ...(failed === null ? [] : [{ kind: failed.kind, line: codeLine(failed.text) }]),
      ...labelled("next_step", MEMO_LABELS.next, model("next"), nextMax),
      ...labelled("finding", "본 곳", places.length === 0 ? [codeLine("없음")] : places, 2),
      ...labelled("risk", "한계", [codeLine(limitation(queries))], 1),
    ];
    // 모든 자리가 찬 메모에 실패 항목이 더해지면 하나가 넘친다. 끝의 한계가 잘리지 않게 다음 할 일 둘을 한 줄로 잇는다.
    const full = itemsWith(2);
    return { summary: clip(lineOf([code(blind), ...body]), summaryMax), items: (full.length > contract.RESULT_MAX_ITEMS ? itemsWith(1) : full).slice(0, contract.RESULT_MAX_ITEMS) };
  };

  // 실패 항목이 든 메모가 전체 크기를 넘으면 모델이 쓴 가장 긴 줄 하나에서 넘친 만큼만 던다. 항목 상한을 낮추면 40바이트가 넘쳐도 긴 줄이 모두 잘린다.
  // 그 한 줄로 모자라면 그대로 돌려주고, 부르는 쪽이 상한을 낮춘다.
  const trimmed = (draft: Draft): Draft => {
    const over = sizeOf(resultOf(draft)) - contract.RESULT_MAX_BYTES;
    if (failed === null || over <= 0) return draft;
    // 길이가 같으면 다음 할 일, 추정, 관찰의 차례다. 못 본 것에는 코드가 적은 줄이 섞여 있어 덜지 않는다.
    const own = [MEMO_LABELS.next, MEMO_LABELS.guess, MEMO_LABELS.observed].flatMap((label) => draft.items.filter(({ line }) => plain(line).startsWith(`${label}: `)));
    const longest = own.sort((a, b) => sizeOf(plain(b.line)) - sizeOf(plain(a.line)))[0];
    const line = longest === undefined ? null : shorten(longest.line, over);
    return line === null ? draft : { ...draft, items: draft.items.map((item) => (item === longest ? { ...item, line } : item)) };
  };

  // 줄마다 깨끗해도 항목을 넘어 이어 붙이면 비밀의 꼴이 될 수 있다. 그러면 조회문이나 모델의 글을 뺀다. 이름표가 조각 사이에 끼면 꼴이 숨으므로 떼고 잇는다.
  // 자격은 모델의 글과 조회문만 이어 본다. 따로도 본다: 둘은 메모에서 번갈아 실려 한쪽의 조각 사이에 다른 쪽의 글이 낄 수 있다.
  const leaks = (draft: Draft) => {
    const text = JSON.stringify(resultOf(draft));
    const lines = [draft.summary, ...draft.items.map(({ line }) => line)];
    const joined = lines.map((line, at) => (at === 0 ? plain(line) : withoutLabel(plain(line)))).join("\n");
    if (residue(text).length > 0 || scanText(joined).verdict !== "clean" || carries([text]) || carries([joined])) return true;
    const by = (...sources: Piece["from"][]) => lines.map((line) => plain(line.filter(({ from }) => sources.includes(from)))).filter((line) => line !== "");
    // 표시를 떼면 가린 값의 이름(password=)이 뒤의 글을 값으로 삼으므로, 꼴로 찾는 검사에는 표시를 남긴다.
    return carries(by("model")) || carries(by("queries")) || carries(by("model", "queries")) || scanText(by("model", "queries", "mark").join("\n")).verdict === "blocked";
  };
  // 모델이 도구로 넘긴 원인. 글을 뺀 답만 받은 실행에서만 싣는다: 모델이 로그나 메시지의 글을 원인에 옮겨 적었는지는 가릴 수 없다.
  const causes = input.causes ?? null;
  const quotable = causes !== null && queries.every(({ outcome, withheld }) => (outcome !== "ok" && outcome !== "partial") || withheld === true);
  const excluded = quotable ? excludedFrom(causes, queries) : [];
  const left = quotable ? causes.alternatives.filter((cause) => !isNone(cause)) : [];
  const named = [...excluded.map(({ cause }) => cause), ...left];
  const guesses = (cleaned?.guess ?? []).filter((line) => !isNone(plain(line))).length;
  const seenIn = (families: readonly Family[]) => FAMILIES.filter((family) => families.includes(family)).map((family) => FAMILY[family]).join(", ");
  const item = (kind: Item["kind"], label: string, line: Line): Item => ({ kind, line: lineOf([code(`${label}: `), ...line]) });
  const added: readonly Item[] = [
    ...(causes !== null && guesses > 0 && isUnbacked(causes, queries) ? [item("risk", MEMO_LABELS.unseen, codeLine(`${guesses > 1 ? "첫 " : ""}추정을 뒷받침하는 조회를 확인하지 못했다.`))] : []),
    ...excluded.map(({ cause, families }) => item("finding", CAUSE_LABELS.excluded, lineOf([piece("model", cause), code(` (${seenIn(families)}로 확인)`)]))),
    ...left.map((cause) => item("question", CAUSE_LABELS.left, lineOf([piece("model", cause)]))),
  ];
  // 걸리면 가리지 않고 새 줄을 모두 뺀다. 들여 써야 드러나는 값(password: | 다음 줄)이 있어 두 가지로 잇고, 메모와 어느 쪽을 먼저 썼는지 몰라 앞과 뒤에 모두 붙여 본다.
  const unsafe =
    named.length > 0 &&
    (named.some((text) => scanText(text).verdict !== "clean") ||
      ["\n", "\n  "].some((gap) => {
        const own = named.join(gap);
        return scanText(own).verdict !== "clean" || [source + gap + own, own + gap + source].some((text) => exposes(text, [...shown, ...named].join("\n")));
      }) ||
      carries([...shown, ...named]) ||
      carries([...named, ...shown]));
  // 다 지은 메모의 끝에 남는 자리만큼만 붙인다. 다른 줄은 바꾸지 않는다.
  const withCauses = (draft: Draft): Draft => {
    if (unsafe) return draft;
    const full = added.reduce((out, one) => {
      const next = { ...out, items: [...out.items, one] };
      return next.items.length > contract.RESULT_MAX_ITEMS || sizeOf(resultOf(next)) > contract.RESULT_MAX_BYTES ? out : next;
    }, draft);
    return leaks(full) ? draft : full;
  };
  for (const parts of [{ use: true, named: true }, { use: true, named: false }, { use: false, named: true }]) {
    if (parts.use && exposed) continue;
    // 이은 자리의 구분 글자(" / ", "; ")가 끼면 쪼갠 토큰이 숨으므로 잇기 전의 줄로도 본다.
    if (scanText([...(parts.use ? [source] : []), ...(parts.named ? targets : [])].join("\n")).verdict === "blocked") continue;
    if (carries([...(parts.use ? shown : []), ...(parts.named ? targets : [])])) continue;
    if (leaks(compose(parts, contract.RESULT_ITEM_MAX_CHARS, contract.RESULT_SUMMARY_MAX_CHARS))) continue;
    // 계약의 전체 크기는 바이트로 재므로 한글이 많으면 글자 상한 안에서도 넘는다.
    for (const [itemMax, summaryMax] of [[contract.RESULT_ITEM_MAX_CHARS, 1_200], [350, 900], [240, 700], [SHORTEST_ITEM, 500]] as const) {
      const draft = trimmed(compose(parts, itemMax, summaryMax));
      const result = resultOf(draft);
      if (sizeOf(result) <= contract.RESULT_MAX_BYTES && !leaks(draft)) return parts.use ? resultOf(withCauses(draft)) : result;
    }
  }
  return resultOf(compose({ use: false, named: false }, contract.RESULT_ITEM_MAX_CHARS, contract.RESULT_SUMMARY_MAX_CHARS));
}
