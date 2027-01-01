// 지난 일을 찾는 도구 search_memory의 처리기와 잇기. 장부의 장애 색인, 30일 메모, 관리자가 병합한 지식 글을 보고, 장부와 파일에 아무것도 쓰지 않는다.
// 예외는 배운 문장의 병합과 삭제를 적는 learned/answer.ts다.
// 설명은 search-memory.md다.
//
// - 장부는 고장을 표시하지 않는 읽기(peek으로 시작하는 것)로만, 시각은 하한을 올리지 않는 clock.peek으로만 읽는다. 다른 읽기는 한 번 실패하면
//   접수를 닫고 감독을 끝낸다: 찾기 하나가 실패한 것으로 다음 말까지 잃는다.
// - 찾은 글은 모델이 옮겨 적은 남의 글일 수 있다. 메모의 글은 untrusted_로 시작하는 칸에만 싣고, 항목마다 검증 안 된 메모라는 표시와 두 때를 붙인다.
// - 지식 글은 관리자가 내용을 승인한 글이지 할 일을 맡긴 글이 아니다. 글은 text 칸에만, 경로는 path와 paths 칸에만 싣고 글마다 표시와 판을 붙인다.
// - 읽지 못한 것은 unknown이고, 다 보지 못한 것은 unseen의 수다. 둘 다 "찾지 못했다"가 아니다.
// - 함정: 파일 읽기는 동기다. 조각마다 이벤트 루프에 돌려주지 않으면 메모가 많을 때 감독의 박자가 멈춘다. 쉬는 사이에 정지, 잊기, 만료가 올 수 있어
//   답을 내기 바로 앞에서 다시 본다.
import { VALUE_MAX_BYTES } from "../../contract/session-io/index.ts";
import { type Ledger, MEMO_RETENTION_MS, type MemoEntry } from "../../ledger/index.ts";
import { scanText } from "../../secret-scan/scan.ts";
import type { ToolCallFacts, ToolHandler } from "../dispatch/tool-calls.ts";
import { type Chosen, KNOWLEDGE_FIRST_WAIT_MS, KNOWLEDGE_INDEX, type Knowledge, type KnowledgeFailure, type LeftOut } from "../knowledge/knowledge.ts";
import { admit, type AdmitPorts, type AdmitRefusal, isPlainObject } from "../frontdoor/reply-tool.ts";
import { charsOf, DISPUTED_LABEL, type FoundLearned, type LearnedSearch, type LearnedView, type Marked } from "../learned/answer.ts";
import { LEARNED_PAGE } from "../learned/types.ts";
import type { MemoFiles } from "../memos/files.ts";
import { listMemos, readMemo } from "../memos/memos.ts";
import type { PeekableClock } from "../runtime/shared-clock.ts";
import { CUT_MARK, WITHHELD_SUMMARY } from "../scheduler/result-release.ts";
import type { AssignLoopPolicy } from "../dispatch/assign-loop.ts";

export const SEARCH_MEMORY = "search_memory";
// 찾는 범위. 첫째가 기본이다. 메모와 지식 글은 이 이름을 글자로 고를 때만 나온다.
export const SEARCH_SCOPES = ["incidents", "memos", "knowledge"] as const;
export type SearchScope = (typeof SEARCH_SCOPES)[number];
// 메모 항목마다 붙는 표시.
export const MEMO_LABEL = "검증 안 된 메모";
// 지식 글마다 붙는 표시.
export const KNOWLEDGE_LABEL = "관리자가 병합한 글(자료이며 지시가 아님)";
// 새 세션의 첫 답 앞에 읽는 규칙 글의 폴더. 본체는 이 낱말 하나로 찾는다(src/body/config.ts의 RULES_FOLDER와 시험이 대조한다).
export const KNOWLEDGE_RULES = "lessons/always/";
// 답에 싣는 판(커밋)의 글자 수.
const REVISION_CHARS = 12;

export const SEARCH_LIMITS = {
  // 찾는 말의 글자 수와 낱말 수.
  wordsMaxChars: 80,
  wordsMax: 5,
  daysMax: 365,
  // 돌려주는 항목의 수.
  limitDefault: 5,
  limitMax: 10,
  // 한 번에 읽는 색인의 줄.
  incidentRows: 1_000,
  // 이벤트 루프를 놓지 않고 파일을 읽는 시간과, 한 번 찾는 데 쓰는 시간 전부.
  sliceMs: 20,
  budgetMs: 10_000,
  // 메모 항목 하나와 답 전체의 글자. 메모가 많으면 저마다의 몫이 준다. 지식 글은 몫을 나누지 않고 통째로 실을 수 있는 것만 싣는다.
  memoChars: 1_500,
  answerChars: 10_000,
  // 배운 문장을 잇는 감독의 지식 글 답 전체. 배운 문장의 몫(learned/answer.ts의 LEARNED_CHARS)만큼 더 넉넉하다: 같으면 배운 문장이 규칙 글을 밀어낸다.
  learnedAnswerChars: 14_000,
  // 답 하나에 싣는 표시(marked)의 수.
  marked: 20,
} as const;
// 도구의 답은 세션 실행기의 기다림(src/session/tools.ts의 TOOL_WAIT_MS) 안에 닿아야 한다. 이미 쓴 시간이 길면 그만큼 덜 찾는다.
export const SEARCH_ANSWER_BY_MS = 50_000;

// 날짜의 거절은 까닭마다 이름이 다르다. 하나로 묶으면 본체가 앞날, 기록 전, 지운 메모를 "없었다"나 0번으로 옮긴다.
export const DATE_REFUSALS = ["days_with_dates", "no_such_date", "dates_reversed", "future_date", "before_records", "memos_expired"] as const;
export const SEARCH_REFUSALS = ["unknown_field", "malformed_argument", "input_closed", "origin_not_allowed", "memos_not_kept", ...DATE_REFUSALS] as const;
export type SearchRefusal = AdmitRefusal | (typeof SEARCH_REFUSALS)[number];

// 때는 모두 한국 시간이다.
export interface FoundIncident {
  readonly started_at: string;
  readonly ended_at: string | null;
  readonly started_by: "admin" | "alert" | null;
  readonly alert_name: string | null;
  readonly pr_number: number | null;
  // 끝난 줄의 null은 적힌 결과가 없다는 뜻이다. 성공, 실패, 취소, 실행기가 받지 못하고 닫힌 것이 모두 이 모양이라 어느 쪽으로도 읽지 않는다.
  readonly result: string | null;
}
// 기간 안에 시작한 진단의 수. 찾는 낱말과 상관없고, 싣거나 읽는 줄의 상한과도 상관없다. total은 나머지 셋의 합이다.
export interface IncidentCounts {
  readonly total: number;
  readonly with_result: number;
  readonly without_result: number;
  // 끝나지 않았거나 끝난 것을 확인하지 못한 것.
  readonly open: number;
}
// 기간을 셈할 때 보는 것. 감독의 시계로 본 오늘(한국 날짜)과, 남은 것이 시작되는 때다.
interface Span {
  readonly today: string;
  // incidents는 장애 색인을 만든 때, memos는 보관 기한이 아직 지나지 않은 가장 이른 때.
  readonly records_from: string;
  // 물은 기간이 records_from보다 먼저 시작한다. 기간을 묻지 않았으면 거짓이다.
  readonly partly_before_records: boolean;
}
export interface FoundMemo {
  readonly label: typeof MEMO_LABEL;
  readonly asked_at: string;
  readonly expires_at: string;
  readonly untrusted_summary: string;
  readonly untrusted_lines: readonly string[];
  // 요약이 잘렸거나 빠진 줄이 있다.
  readonly cut: boolean;
}
export interface FoundKnowledge {
  readonly label: typeof KNOWLEDGE_LABEL | typeof DISPUTED_LABEL;
  readonly revision: string;
  readonly path: string;
  // 파일의 글 전체. 자르지 않는다.
  readonly text: string;
}
type Found =
  // memos_kept: 이 감독이 메모를 보관하는가. 거짓이면 범위 memos는 memos_not_kept로 거절된다. 본체가 부르기 전에 알게 여기 싣는다.
  // counts가 null이면 내줄 수 있는 진단 기록이 기간과 상관없이 하나도 없다. not_shown: 맞는데 found에 싣지 않은 수.
  | ({ readonly scope: "incidents"; readonly memos_kept: boolean; readonly counts: IncidentCounts | null; readonly not_shown: number; readonly found: readonly FoundIncident[] } & Span)
  | ({ readonly scope: "memos"; readonly found: readonly FoundMemo[] } & Span)
  | {
      readonly scope: "knowledge";
      readonly revision: string;
      // 거짓이면 이 세션이 판을 고를 때 새로 읽지 못해(stale_reason) 앞서 읽은 판이다.
      readonly fresh: boolean;
      readonly stale_reason: KnowledgeFailure | null;
      readonly found: readonly FoundKnowledge[];
      // 글을 싣지 않은 파일. 낱말 없이 부르면 나머지 파일 전부, 낱말로 찾으면 맞았지만 자리가 없던 파일이다.
      readonly paths: readonly string[];
      // 판에 없는 파일. 자리가 없으면 다 싣지 못하고, 전체의 수는 unseen이다.
      readonly left_out: readonly LeftOut[];
      // 배운 문장을 잇는 감독의 답에만 있다(learned/answer.ts). learned는 찾는 낱말과 상관없이 늘 싣는다.
      readonly learned?: readonly FoundLearned[];
      readonly learned_not_shown?: number;
      // 관리자가 다르게 말한 것 가운데 이 답에 실린 글과 답에서 뺀 배운 문장.
      readonly marked?: readonly Marked[];
    };
export type SearchAnswer =
  // more: 맞는 것이 더 있다. unseen: 범위 안에 있지만 보지 못했거나 견주지 못한 수. 0이 아니면 "없다"고 말할 수 없다.
  | ({ readonly outcome: "ok"; readonly tool: typeof SEARCH_MEMORY; readonly more: boolean; readonly unseen: number } & Found)
  | { readonly outcome: "refused"; readonly tool: typeof SEARCH_MEMORY; readonly reason: SearchRefusal; readonly field: string | null; readonly today?: string; readonly records_from?: string }
  | { readonly outcome: "unknown"; readonly tool: typeof SEARCH_MEMORY };
type NoAnswer = Exclude<SearchAnswer, { outcome: "ok" }>;

export interface SearchMemoryDeps {
  readonly ledger: Pick<Ledger, "peekTurn" | "peekIncidents" | "peekMemos">;
  readonly files: Pick<MemoFiles, "read" | "list">;
  // 감독이 메모를 보관하는가. 거짓이면 남은 메모가 있어도 찾지 않는다.
  readonly memosKept: boolean;
  // 지식 글의 판(knowledge/knowledge.ts). 없으면 범위 knowledge를 모르는 값으로 거절한다.
  readonly knowledge?: Knowledge;
  // 그 범위의 답에 더할 배운 문장(learned/answer.ts). 없으면 답에 그 칸도 없다.
  readonly learned?: LearnedSearch;
  readonly originOf: AssignLoopPolicy["originOf"];
  // 하한을 올리지 않는 읽기만 쓴다. 올리면 다음 박자의 시계 판정이 바뀐다.
  readonly clock: Pick<PeekableClock, "peek">;
  // 단조 시계(밀리초).
  readonly monoNow: () => number;
  readonly setTimer: (ms: number, fire: () => void) => () => void;
}

// 세션에 넘긴 말 하나. 세션은 도구 호출의 것과 같은 꼴이다: 같은 세션을 다르게 적으면 미리 읽은 판에 본체의 물음이 얹히지 못한다.
export type HandedWord = Pick<ToolCallFacts, "session"> & { readonly inputJobId: string };

export interface SearchMemory {
  readonly handlers: Readonly<Record<typeof SEARCH_MEMORY, ToolHandler>>;
  // 말 하나를 세션에 넘긴 바로 뒤에 부른다. 관리자의 말이면 지식 글의 읽기를 시작하고 바로 돌아온다. 지식 글을 잇지 않았으면 아무것도 읽지 않는다.
  wordHanded(word: HandedWord): void;
  // 끝 차례에서 부른다. 찾던 호출은 다음 조각을 읽지 않고 unknown으로 끝난다.
  stop(): void;
}

const DAY_MS = 86_400_000;
const FRONT_DOOR = "front-door";
const UNKNOWN: NoAnswer = Object.freeze({ outcome: "unknown", tool: SEARCH_MEMORY });
const refuse = (reason: SearchRefusal, field: string | null = null, seen: { readonly today?: string; readonly records_from?: string } = {}): NoAnswer => ({ outcome: "refused", tool: SEARCH_MEMORY, reason, field, ...seen });

// 읽지 못하면 null이다.
type SearchClock = () => number | null;

interface Query {
  readonly scope: SearchScope;
  // 다듬은 낱말. 비었으면 가리지 않고 새것부터다.
  readonly words: readonly string[];
  readonly days: number | null;
  // 날짜는 오늘을 알아야 가를 수 있어 periodOf가 본다. 없으면 undefined다.
  readonly from: unknown;
  readonly to: unknown;
  readonly limit: number;
}

// 견줄 때만 쓰는 꼴: 전각과 반각, 대소문자, 띄어쓰기를 가르지 않는다.
const fold = (text: string): string => text.normalize("NFKC").toLowerCase().replace(/\s+/gu, "");
const inRange = (value: unknown, max: number): value is number => Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= max;

function wordsOf(value: unknown): readonly string[] | null {
  if (typeof value !== "string" || !value.isWellFormed() || [...value].length > SEARCH_LIMITS.wordsMaxChars) return null;
  const words = value.split(/\s+/u).map(fold).filter((word) => word !== "");
  // 같은 낱말을 두 번 세면 요약에 그 낱말만 든 메모가 앞선다.
  return words.length >= 1 && words.length <= SEARCH_LIMITS.wordsMax ? [...new Set(words)] : null;
}

function queryOf(args: unknown, scopes: readonly SearchScope[]): Query | NoAnswer {
  if (!isPlainObject(args)) return refuse("malformed_argument");
  const { scope = SEARCH_SCOPES[0], words, days, from, to, limit = SEARCH_LIMITS.limitDefault, ...others } = args;
  const [unknownField] = Object.keys(others);
  if (unknownField !== undefined) return refuse("unknown_field", unknownField);
  const known = scopes.find((name) => name === scope);
  if (known === undefined) return refuse("malformed_argument", "scope");
  const folded = words === undefined ? [] : wordsOf(words);
  if (folded === null) return refuse("malformed_argument", "words");
  if (days !== undefined && !inRange(days, SEARCH_LIMITS.daysMax)) return refuse("malformed_argument", "days");
  if (!inRange(limit, SEARCH_LIMITS.limitMax)) return refuse("malformed_argument", "limit");
  return { scope: known, words: folded, days: days ?? null, from, to, limit };
}

// 낱말마다 어느 줄에든 들어야 맞는 것이다. 줄을 이어 붙여 보지 않는다: 두 줄의 끝과 처음이 한 낱말로 읽힌다.
const matches = (words: readonly string[], lines: readonly string[]): boolean => {
  const folded = lines.map(fold);
  return words.every((word) => folded.some((line) => line.includes(word)));
};

const kst = (at: number): string => `${new Date(at + 9 * 3_600_000).toISOString().slice(0, 19)}+09:00`;
const dayOf = (at: number): string => kst(at).slice(0, 10);
const sizeOf = (text: string): number => [...text].length;

// 찾는 기간: since부터 until 앞까지. until이 null이면 끝이 없다.
interface Period {
  readonly today: string;
  readonly asked: boolean;
  readonly since: number;
  readonly until: number | null;
}

// 한국 날짜의 자정. 함정: Date.parse가 달력에 없는 날을 다음 달로 넘길 수 있어, 읽은 때를 다시 날짜로 적어 견준다.
function midnightOf(date: unknown): number | "malformed_argument" | "no_such_date" {
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return "malformed_argument";
  const at = Date.parse(`${date}T00:00:00+09:00`);
  return Number.isNaN(at) || dayOf(at) !== date ? "no_such_date" : at;
}

function periodOf({ days, from, to }: Query, now: number): Period | NoAnswer {
  const today = dayOf(now);
  const no = (reason: SearchRefusal, field: string): NoAnswer => refuse(reason, field, { today });
  if (days !== null) {
    if (from !== undefined || to !== undefined) return no("days_with_dates", "days");
    return { today, asked: true, since: Math.max(0, now - days * DAY_MS), until: null };
  }
  const [first, last] = [from, to].map((date) => (date === undefined ? null : midnightOf(date))) as [ReturnType<typeof midnightOf> | null, ReturnType<typeof midnightOf> | null];
  if (typeof first === "string") return no(first, "from");
  if (typeof last === "string") return no(last, "to");
  if (first !== null && last !== null && first > last) return no("dates_reversed", "from");
  if (first !== null && first > now) return no("future_date", "from");
  if (last !== null && last > now) return no("future_date", "to");
  return { today, asked: first !== null || last !== null, since: Math.max(0, first ?? 0), until: last === null ? null : Math.max(0, last + DAY_MS) };
}

// 그 시각에 본 메모의 기간: 기간 안인가(within)와 답에 싣는 칸(shown). 기간이 모두 보관 기한 밖이면 거절이다.
function memoSpanOf(query: Query, now: number): { readonly within: (entry: MemoEntry) => boolean; readonly shown: Span } | NoAnswer {
  const period = periodOf(query, now);
  if ("outcome" in period) return period;
  const { today, asked, since, until } = period;
  const keptFrom = Math.max(0, now - MEMO_RETENTION_MS);
  const records_from = kst(keptFrom);
  // 부탁한 때가 keptFrom인 메모는 지금 만료된다.
  if (until !== null && until - 1 <= keptFrom) return refuse("memos_expired", null, { today, records_from });
  return { within: ({ askedAt }) => askedAt >= since && (until === null || askedAt < until), shown: { today, records_from, partly_before_records: asked && since <= keptFrom } };
}

// 이름은 바깥에서 온 글이라 비밀 검사를 지난 것만 싣는다. 가릴 자리를 짚지 못했으면 이름이 없는 줄로 다룬다.
function safeName(name: string | null): string | null {
  if (name === null) return null;
  const scanned = scanText(name);
  return scanned.verdict === "blocked" ? null : scanned.text;
}

interface Hit {
  readonly entry: MemoEntry;
  readonly summary: string;
  readonly lines: readonly string[];
  // 요약에 든 낱말의 수. 많은 것이 앞이고 같으면 새것이 앞이다. 흔한 낱말은 거의 모든 메모의 줄에 있어, 새것부터만 주면 그 낱말을 다룬 메모가 밀려난다.
  readonly inSummary: number;
}

// 몫 안에서 요약을 먼저, 그다음 찾는 낱말이 든 줄, 남으면 나머지 줄을 싣는다. 줄은 자르지 않고 통째로만 싣고 원래 차례를 지킨다.
function shown({ entry, summary, lines }: Hit, words: readonly string[], share: number): FoundMemo {
  const room = Math.floor((share * 2) / 5);
  const head = sizeOf(summary) <= room ? summary : [...summary].slice(0, room - sizeOf(CUT_MARK)).join("") + CUT_MARK;
  const wanted = lines.map((line) => words.some((word) => fold(line).includes(word)));
  const picked = new Set<number>();
  let left = share - sizeOf(head);
  for (const want of [true, false]) {
    for (const [at, line] of lines.entries()) {
      if (wanted[at] !== want || sizeOf(line) > left) continue;
      picked.add(at);
      left -= sizeOf(line);
    }
  }
  return {
    label: MEMO_LABEL,
    asked_at: kst(entry.askedAt),
    expires_at: kst(entry.expiresAt),
    untrusted_summary: head,
    untrusted_lines: lines.filter((_, at) => picked.has(at)),
    cut: head !== summary || picked.size < lines.length,
  };
}

// 새 세션의 첫 읽기인가: 본체는 이 낱말 하나로 규칙 글을 읽는다.
const readsRules = (words: readonly string[]): boolean => words.length === 1 && words[0] === KNOWLEDGE_RULES;
const bytesOf = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));

// view는 배운 문장을 잇는 감독에서만 있다.
function knowledgeAnswer({ edition, stale }: Chosen, { words, limit }: Query, view: LearnedView | null): SearchAnswer {
  const revision = edition.commit.slice(0, REVISION_CHARS);
  const searching = words.length > 0;
  // 함정: 병합된 배운 글에는 그 뒤에 관리자가 빼거나 잊은 문장이 남아 있을 수 있다. view의 글은 그 줄을 뺀 것이라 낱말은 그 글로만 견준다. view가 없으면 가릴 줄을
  // 모르므로 글을 통째로 빼고, 없는 것으로 읽히지 않게 못 본 것으로 센다.
  // 문장이 없는 글(머리 글뿐)은 세지 않는다: 세면 배운 것이 없는 동안에도 모든 답이 다 보지 못한 것이 된다.
  const files = view?.files ?? edition.files.filter(({ path }) => path !== LEARNED_PAGE).map((file) => ({ ...file, disputed: false }));
  const hidden = edition.files.filter(({ path, text }) => path === LEARNED_PAGE && !files.some((file) => file.path === path) && (view !== null || text.split("\n").some((line) => line.startsWith("- "))));
  // 첫 읽기에는 배운 글이 낱말과 상관없이 규칙 글 바로 뒤에 들고, 개수에도 세지 않는다: 세면 규칙 글이 밀려난다.
  const added = (path: string): boolean => path === LEARNED_PAGE && readsRules(words);
  // 경로가 맞는 파일이 먼저, 색인이 맨 뒤다. 색인은 다른 파일의 이름과 제목을 담아 거의 늘 맞으므로, 앞에 두면 정작 찾는 글의 자리를 차지한다.
  const rank = (path: string): number => (matches(words, [path]) ? 0 : added(path) ? 1 : path === KNOWLEDGE_INDEX ? 3 : 2);
  const wanted = searching
    ? files.filter(({ path, text }) => added(path) || matches(words, [path, ...text.split("\n")])).sort((a, b) => rank(a.path) - rank(b.path))
    : files.filter(({ path }) => path === KNOWLEDGE_INDEX);
  let left = view === null ? SEARCH_LIMITS.answerChars : SEARCH_LIMITS.learnedAnswerChars - view.learned.reduce((sum, note) => sum + charsOf(note), 0);
  // 실린 글의 표시가 먼저다: 넘쳐서 빠지면 그 글을 근거로 쓴다. 답에 없는 글의 표시는 싣지 않는다.
  const isPage = ({ target }: Marked): boolean => edition.files.some(({ path }) => path === target);
  const shown = new Set<string>();
  const marksWith = (extra?: string): readonly Marked[] =>
    view === null ? [] : [...view.marked.filter(({ target }) => shown.has(target) || target === extra), ...view.marked.filter((mark) => !isPage(mark))].slice(0, SEARCH_LIMITS.marked);
  let marked = marksWith();
  const [found, paths, leftOut]: [FoundKnowledge[], string[], LeftOut[]] = [[], [], []];
  const answer = (more: boolean): SearchAnswer => ({
    outcome: "ok",
    tool: SEARCH_MEMORY,
    scope: "knowledge",
    revision,
    fresh: stale === null,
    stale_reason: stale,
    found,
    paths,
    left_out: leftOut,
    more,
    unseen: edition.leftOut.length + hidden.length,
    ...(view === null ? {} : { learned: view.learned, learned_not_shown: view.notShown, marked }),
  });
  // 글자가 상한 안이어도 JSON으로 적으면 도구의 답 하나가 나를 수 있는 바이트를 넘을 수 있다. 넘은 답은 통째로 버려진다(dispatch/tool-calls.ts). view가 없는 답은 글자 상한만으로 그 안이다.
  // 빈 목록으로 지은 답에서 시작해 싣는 것의 바이트만 뺀다. 찾은 글이 하나라도 남으면 more는 true이고, 마지막까지 실을 때만 한 바이트 긴 false가 된다.
  let room = view === null ? Number.POSITIVE_INFINITY : VALUE_MAX_BYTES - bytesOf(answer(wanted.length > 0));
  // count는 그 목록에 이미 든 수(둘째부터 쉼표가 붙는다), grown은 함께 바뀌는 표시와 more의 바이트다.
  const take = (size: number, item: unknown, count: number, grown = 0): boolean => {
    const bytes = bytesOf(item) + Number(count > 0) + grown;
    if (size > left || bytes > room) return false;
    left -= size;
    room -= bytes;
    return true;
  };
  let counted = 0;
  for (const { path, text, disputed } of wanted) {
    const item = { label: disputed ? DISPUTED_LABEL : KNOWLEDGE_LABEL, revision, path, text } as const;
    const marks = disputed ? marksWith(path) : marked;
    const grown = bytesOf(marks) - bytesOf(marked) + Number(found.length + 1 === wanted.length);
    if ((!added(path) && counted >= limit) || !take(sizeOf(path) + sizeOf(text), item, found.length, grown)) continue;
    marked = marks;
    shown.add(path);
    found.push(item);
    if (!added(path)) counted += 1;
  }
  for (const file of edition.leftOut) if (take(file.path === null ? 0 : sizeOf(file.path), file, leftOut.length)) leftOut.push(file);
  const others = (searching ? wanted : files).filter(({ path }) => !shown.has(path));
  for (const { path } of others) if (take(sizeOf(path), path, paths.length)) paths.push(path);
  return answer(wanted.length > found.length || paths.length < others.length);
}

export function createSearchMemory(deps: SearchMemoryDeps): SearchMemory {
  const { ledger, files } = deps;
  let ending = false;

  // 찾기 하나의 시계. 그 찾기가 지금까지 본 가장 늦은 시각을 낸다. 함정: peek은 하한을 올리지 않아 벽시계가 뒤로 가면 앞에서 본 것보다 이른 값을 낸다.
  // 그 값으로 만료를 보면 이미 만료된 것을 본 메모가 다시 열린다. 부를 때마다 새로 만든다: 나누면 다른 찾기가 본 시각으로 판단한다.
  const searchClock = (): SearchClock => {
    let latest = 0;
    return () => {
      const read = deps.clock.peek();
      if (read.state !== "ok") return null;
      latest = Math.max(latest, read.at);
      return latest;
    };
  };

  // 이 호출이 지금 지난 일을 읽어도 되는가. 되면 그 말의 원문이 만료되는 때(until)다.
  function allowed(facts: ToolCallFacts, owner: string, nowAt: SearchClock): { readonly until: number } | NoAnswer {
    const now = nowAt();
    if (now === null) return UNKNOWN;
    const turn = ledger.peekTurn({ sender: FRONT_DOOR, inputJobId: owner, now });
    if (!turn.known) return UNKNOWN;
    const { stop, session, processing, input } = turn.value;
    const ports: AdmitPorts = {
      session: {
        context: () => ({ known: true, value: { session: facts.session, inputJobId: owner, callId: facts.callId } }),
        liveSession: () => ({ known: true, value: session === null ? null : { id: session.sessionId, generation: session.generation } }),
        processingInput: () => ({ known: true, value: processing }),
      },
      // 정지 기록이 없으면 정지인지 모른다. "정지 아님"으로 바꾸지 않는다.
      stop: () => (stop === null ? { known: false } : { known: true, stopped: stop.stopped }),
    };
    const admitted = admit(ports, facts);
    if ("refused" in admitted) return admitted.refused.outcome === "unknown" ? UNKNOWN : refuse(admitted.refused.reason);
    const after = nowAt();
    if (after === null) return UNKNOWN;
    if (input === null || input.expiresAt <= after) return refuse("input_closed");
    // 경보의 글은 사람이 쓰지 않았고 그 턴의 답은 사람이 묻지 않은 것이다. 그 글이 지난 메모를 끌어오게 두지 않는다.
    const origin = deps.originOf(input.source);
    if (origin === undefined) return UNKNOWN;
    return origin === "admin" ? { until: input.expiresAt } : refuse("origin_not_allowed");
  }

  function incidents(query: Query, nowAt: SearchClock): SearchAnswer {
    const now = nowAt();
    if (now === null) return UNKNOWN;
    const period = periodOf(query, now);
    if ("outcome" in period) return period;
    const { today, since, until } = period;
    const read = ledger.peekIncidents({ since, until, max: SEARCH_LIMITS.incidentRows });
    if (!read.known || read.value.held || read.value.recordsFrom === null) return UNKNOWN;
    const { total, withResult, withoutResult, open, any, recordsFrom } = read.value;
    const records_from = kst(recordsFrom);
    if (until !== null && until <= recordsFrom) return refuse("before_records", null, { today, records_from });
    const rows = read.value.rows.map((row) => ({ ...row, alertName: safeName(row.alertName) }));
    const [searching, nameless] = [query.words.length > 0, rows.filter(({ alertName }) => alertName === null).length];
    const hits = searching ? rows.filter(({ alertName }) => alertName !== null && matches(query.words, [alertName])) : rows;
    const found = hits.slice(0, query.limit).map(
      ({ startedAt, endedAt, source, alertName, prNumber, outcome }): FoundIncident => ({
        started_at: kst(startedAt),
        ended_at: endedAt === null ? null : kst(endedAt),
        started_by: source === null ? null : (deps.originOf(source) ?? null),
        alert_name: alertName,
        pr_number: prNumber,
        result: outcome,
      }),
    );
    // 낱말로 찾으면 읽은 줄에서만 맞는지 안다. 읽지 못한 줄은 unseen이다.
    const notShown = (searching ? hits.length : total) - found.length;
    return {
      outcome: "ok",
      tool: SEARCH_MEMORY,
      scope: "incidents",
      memos_kept: deps.memosKept,
      today,
      records_from,
      partly_before_records: period.asked && since < recordsFrom,
      counts: any ? { total, with_result: withResult, without_result: withoutResult, open } : null,
      found,
      not_shown: notShown,
      more: notShown > 0,
      unseen: total - rows.length + (searching ? nameless : 0),
    };
  }

  async function memos(facts: ToolCallFacts, owner: string, query: Query, nowAt: SearchClock, waitedMs: number, connected: () => boolean): Promise<SearchAnswer> {
    if (!deps.memosKept) return refuse("memos_not_kept");
    const from = deps.monoNow();
    const now = nowAt();
    if (now === null) return UNKNOWN;
    const asked = memoSpanOf(query, now);
    if ("outcome" in asked) return asked;
    const listed = listMemos(ledger, now);
    // 폴더를 보지 못하면 색인이 비었어도 없다고 하지 않는다.
    if (listed.status !== "ok" || files.list() === null) return UNKNOWN;

    const room = Math.min(SEARCH_LIMITS.budgetMs, SEARCH_ANSWER_BY_MS - waitedMs);
    const [hits, compared, failed]: [Hit[], Set<string>, Set<string>] = [[], new Set(), new Set()];
    let slice = from;
    for (const entry of listed.memos) {
      if (!asked.within(entry)) continue;
      const at = deps.monoNow();
      // 시계를 읽지 못해도(NaN) 멈추는 쪽이다.
      if (!(at - from < room)) break;
      if (!(at - slice < SEARCH_LIMITS.sliceMs)) {
        await new Promise<void>((resolve) => void deps.setTimer(0, resolve));
        if (ending || !connected()) return UNKNOWN;
        slice = deps.monoNow();
        // 쉬는 동안 시간이 다 갔을 수 있다.
        if (!(slice - from < room)) break;
      }
      const read = readMemo(files, entry);
      if (read.status !== "ok") {
        failed.add(entry.runId);
        continue;
      }
      // 담은 뒤에 더해진 비밀 규칙이 글 전체를 막았다. 읽었지만 견주지 못한 것이다.
      if (read.summary === WITHHELD_SUMMARY) continue;
      compared.add(entry.runId);
      const lines = read.items.map(({ text }) => text);
      if (matches(query.words, [read.summary, ...lines])) hits.push({ entry, summary: read.summary, lines, inSummary: query.words.filter((word) => matches([word], [read.summary])).length });
    }

    // 찾는 사이에 정지했거나, 잊었거나, 만료됐을 수 있다. 여기부터 답까지는 쉬지 않는다.
    const still = allowed(facts, owner, nowAt);
    if ("outcome" in still) return still;
    const after = nowAt();
    if (after === null) return UNKNOWN;
    const again = listMemos(ledger, after);
    if (again.status !== "ok") return UNKNOWN;
    // 색인을 읽는 동안에도 시간은 흐른다. 취소, 잊기, 닫기는 이 사이에 끼어들 수 없고 만료만 지날 수 있다.
    const end = nowAt();
    if (end === null) return UNKNOWN;
    if (still.until <= end) return refuse("input_closed");
    // 찾는 사이에 자정이나 보관 기한을 넘었을 수 있다. 처음의 경계로 답하면 이미 보관 밖인 기간이 "찾지 못했다"로 읽힌다.
    const span = memoSpanOf(query, end);
    if ("outcome" in span) return span;
    const open = new Set(again.memos.filter((entry) => span.within(entry) && entry.expiresAt > end).map(({ runId }) => runId));
    // 해 본 파일을 하나도 읽지 못했으면 폴더를 읽지 못한 것과 같다.
    if (compared.size === 0 && [...failed].some((runId) => open.has(runId))) return UNKNOWN;
    // 목록이 새것부터이고 정렬이 차례를 지키므로, 수가 같으면 새것이 앞이다.
    const alive = hits.filter(({ entry }) => open.has(entry.runId)).sort((a, b) => b.inSummary - a.inSummary);
    const picked = alive.slice(0, query.limit);
    const share = Math.min(SEARCH_LIMITS.memoChars, Math.floor(SEARCH_LIMITS.answerChars / Math.max(1, picked.length)));
    return {
      outcome: "ok",
      tool: SEARCH_MEMORY,
      scope: "memos",
      ...span.shown,
      found: picked.map((hit) => shown(hit, query.words, share)),
      more: alive.length > picked.length,
      unseen: [...open].filter((runId) => !compared.has(runId)).length,
    };
  }

  async function knowledge(facts: ToolCallFacts, owner: string, query: Query, nowAt: SearchClock, waitedMs: number, connected: () => boolean): Promise<SearchAnswer> {
    // 글에는 때가 없다. 조용히 무시하면 그 기간의 글만 찾은 것으로 읽힌다.
    if (query.days !== null) return refuse("malformed_argument", "days");
    for (const field of ["from", "to"] as const) if (query[field] !== undefined) return refuse("malformed_argument", field);
    // 잇지 않은 감독은 scopes에 이 범위가 없어 여기에 오지 않는다.
    // 규칙 글을 읽는 물음은 무엇을 물은 말이든 그 답 앞에 온다. 다시 읽을 때도 짧게 기다리지 않으면 현관이 멎은 동안 인사의 답이 도구의 남은 시간만큼 늦어진다.
    const rules = readsRules(query.words);
    // 영수증을 기다린 시간도 그 답이 늦어진 시간이다.
    const briefMs = rules ? Math.max(0, KNOWLEDGE_FIRST_WAIT_MS - waitedMs) : undefined;
    const chosen = await deps.knowledge!.choose(facts.session, SEARCH_ANSWER_BY_MS - waitedMs, briefMs);
    if (ending || !connected()) return UNKNOWN;
    // 기다리는 사이에 정지했거나, 말을 거뒀거나, 세션이 바뀌었을 수 있다. 여기부터 답까지는 쉬지 않는다.
    const still = allowed(facts, owner, nowAt);
    if ("outcome" in still) return still;
    if (chosen === null) return UNKNOWN;
    if (deps.learned === undefined) return knowledgeAnswer(chosen, query, null);
    const view = deps.learned.view(chosen, facts.runId, nowAt);
    // 가릴 줄과 다르게 말한 글을 모르는 채 글을 내주지 않는다.
    return view === null ? UNKNOWN : knowledgeAnswer(chosen, query, view);
  }

  const scopes = SEARCH_SCOPES.filter((name) => name !== "knowledge" || deps.knowledge !== undefined);
  const handler: ToolHandler = async (facts, args, waitedMs, connected): Promise<SearchAnswer> => {
    const owner = facts.inputJobId;
    if (owner === null) return refuse("not_own_input");
    const nowAt = searchClock();
    const first = allowed(facts, owner, nowAt);
    if ("outcome" in first) return first;
    const query = queryOf(args, scopes);
    if ("outcome" in query) return query;
    if (query.scope === "incidents") return incidents(query, nowAt);
    return (query.scope === "memos" ? memos : knowledge)(facts, owner, query, nowAt, waitedMs, connected);
  };
  // 마지막으로 읽기를 시작한 말. 세션이 바쁘면 같은 말을 몇 초마다 다시 넘기므로, 가르지 않으면 읽지 못하는 동안 그때마다 현관에 묻는다.
  let startedFor: string | null = null;
  const wordHanded = ({ session, inputJobId }: HandedWord): void => {
    const word = `${session.id}/${session.generation}/${inputJobId}`;
    if (deps.knowledge === undefined || word === startedFor) return;
    const now = searchClock()();
    if (now === null) return;
    const turn = ledger.peekTurn({ sender: FRONT_DOOR, inputJobId, now });
    // 경보의 턴은 찾기가 거절되어(allowed) 본체가 첫 읽기를 하지 않는다. 여기서 읽으면 그 뒤 관리자의 말까지 병합한 글을 모르는 판이 굳는다.
    if (!turn.known || turn.value.input === null || deps.originOf(turn.value.input.source) !== "admin") return;
    startedFor = word;
    deps.knowledge.start(session);
  };
  const stop = (): void => {
    ending = true;
    deps.knowledge?.stop();
  };
  return { handlers: Object.freeze({ [SEARCH_MEMORY]: handler }), wordHanded, stop };
}
