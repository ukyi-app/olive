// 로그·지표 길 넷의 요청을 읽는다. 통과한 요청은 아는 이름의 값으로만 남고, upstream으로 가는 경로와 질의는 그 값과 고정 값으로 새로 만든다.
// tenant(AccountID), extra_filters, nocache처럼 읽는 범위나 자료를 바꾸는 이름은 받지 않으므로 upstream의 기본값과 아래의 고정 값이 늘 선다.
import { countQuery } from "./log-words.ts";
import { countPipes, isBoundedLogsQl, STRING as LOGSQL_STRING } from "./logsql.ts";
import { LONG_STEP_SECONDS, LONG_WINDOW_SECONDS, metricsReach, MIN_STEP_SECONDS, STRING as METRICSQL_STRING } from "./metricsql.ts";
import { repeatSize } from "./regex-size.ts";
import { envelopeRefusal, NOWHERE, type Place, QUERY_MAX_BYTES, type RawRequest, readQuery, type Refusal } from "./request.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const RECENT_MS = 48 * HOUR;
// 부르는 쪽이 "48시간 전"과 "지금"을 셈한 시각은 요청이 닿은 시각과 다르다. 이만큼까지 한도를 넘긴 시각은 거절하지 않고 한도로 당긴다. 한도 자체는 넓어지지 않는다.
const SLACK_MS = 5 * MINUTE;
const LOG_LINES = 100;
const LOG_USUAL_MS = 20 * MINUTE;
const LOG_LONGEST_MS = HOUR;
const RANGE_USUAL_MS = HOUR;
// VictoriaMetrics의 기본 간격과 같다. 값이 드물게 들어오는 지표도 5분 안의 마지막 값을 찾는다.
const INSTANT_STEP_SECONDS = 300;
const MAX_HITS_STEP_SECONDS = 3_600;
const MAX_RANGE_STEP_SECONDS = 1_800;
// 중계가 연결을 끊는 것과 별개로 upstream도 스스로 멈추게 한다.
const UPSTREAM_TIMEOUT = "5s";

export interface Limits {
  readonly items: number;
  readonly bytes: number;
  readonly points: number;
}

export interface Window {
  readonly start: string;
  readonly end: string;
  readonly stepSeconds: number | null;
}

export type SignalSource = { readonly kind: "logs"; readonly view: "query" | "hits" } | { readonly kind: "metrics"; readonly view: "query" | "query_range" };

export interface SignalRequest {
  readonly source: SignalSource;
  readonly upstreamPath: string;
  readonly window: Window;
  readonly limits: Limits;
}

export type ParsedSignal = { readonly ok: true; readonly request: SignalRequest } | { readonly ok: false; readonly reason: Refusal; readonly place: Place };

type Values = Readonly<Record<string, string>>;
interface Plan {
  readonly params: Values;
  readonly window: Window;
  readonly limits: Limits;
}
interface Route {
  readonly source: SignalSource;
  readonly upstream: string;
  readonly params: ReadonlySet<string>;
  readonly plan: (query: string, values: Values, now: number, freeText: boolean) => Plan | Refusal;
}

const TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/;
const STEP = /^[1-9]\d{0,5}[smh]?$/;
const PATTERNS: Readonly<Record<string, RegExp>> = { query: /^[^]+$/, start: TIME, end: TIME, time: TIME, step: STEP, limit: /^[1-9]\d{0,2}$/ };
// 두 저장소가 글을 푸는 Go의 strconv에서 LF가 되는 이스케이프. 역따옴표 속은 풀지 않는다. 앞에 역슬래시가 짝수 개 있으면 그것끼리 풀린다.
const ESCAPED_LF = /(?<!\\)(?:\\\\)*\\(?:n|012|x0[aA]|u000[aA]|U0000000[aA])/;
// MetricsQL은 이름(지표, label, by·on의 목록)을 따로 푼다(metricsql v0.87.6 lexer.go의 decodeEscapeSequence). 역따옴표 속도 풀고, x와 u의 대소문자를 가리지 않으며, U도 네 자리다.
const NAME_LF = /(?<!\\)(?:\\\\)*\\(?:[xX]0[aA]|[uU]000[aA])/;
// 푼 질의가 8KiB여도 한글은 인코딩하면 세 배다. 나머지는 다른 이름들의 몫이다.
const ENCODED_MAX_BYTES = 3 * QUERY_MAX_BYTES + 1024;

// 저장소가 메모리 한도를 넘겨 끝나지 않게 질의의 양을 막는다. 조회 도구가 모델에게 알리는 값은 src/diagnosis/relay-routes.ts의 사본이다.
// 같은 식을 이은 지표 질의(m^m^…, (m,m,…))는 이은 수만큼 메모리를 더 쓴다.
export const METRICS_QUERY_MAX_BYTES = 2 * 1024;
// 정렬 파이프 하나가 VictoriaLogs의 -memory.allowedBytes의 20%까지 들고, 늘어놓으면 그만큼씩 더해진다.
export const LOG_PIPES_MAX = 8;
// Go의 정규식이 한 번에 받는 가장 큰 되풀이와 같다. VictoriaMetrics는 펼친 정규식을 질의가 끝난 뒤에도 메모리에 둔다.
export const REPEAT_SIZE_MAX = 1_000;

const isRefusal = <T extends object>(value: T | Refusal): value is Refusal => typeof value === "string";
const iso = (ms: number) => new Date(ms).toISOString();

function readTime(value: string): number | Refusal {
  const ms = Date.parse(value);
  // Date.parse는 2월 30일을 3월로 넘긴다. upstream은 물은 창과 다른 창을 보거나 거절한다.
  return Number.isNaN(ms) || iso(ms).slice(0, 19) !== value.slice(0, 19) ? "query_value" : ms;
}

// null이면 당길 수 있는 만큼보다 더 벗어났다.
const pullIn = (time: number, earliest: number, latest: number): number | null => (time < earliest - SLACK_MS || time > latest + SLACK_MS ? null : Math.min(Math.max(time, earliest), latest));

function readWindow(values: Values, now: number, usual: number, longest = Infinity): { readonly start: number; readonly end: number } | Refusal {
  const askedEnd = values.end === undefined ? now : readTime(values.end);
  if (typeof askedEnd === "string") return askedEnd;
  const askedStart = values.start === undefined ? askedEnd - usual : readTime(values.start);
  if (typeof askedStart === "string") return askedStart;
  if (askedStart >= askedEnd) return "query_value";
  const end = pullIn(askedEnd, -Infinity, now);
  if (end === null) return "range_exceeded";
  const start = pullIn(askedStart, Math.max(now - RECENT_MS, end - longest), end);
  return start === null || start >= end ? "range_exceeded" : { start, end };
}

function readStep(value: string | undefined, longest: number): number | Refusal {
  if (value === undefined) return MIN_STEP_SECONDS;
  const seconds = Number.parseInt(value) * (value.endsWith("h") ? 3_600 : value.endsWith("m") ? 60 : 1);
  if (seconds > longest) return "query_value";
  return seconds < MIN_STEP_SECONDS ? "step_too_small" : seconds;
}

function planLogs(query: string, values: Values, now: number): Plan | Refusal {
  const window = readWindow(values, now, LOG_USUAL_MS, LOG_LONGEST_MS);
  if (isRefusal(window)) return window;
  const lines = values.limit === undefined ? LOG_LINES : Number(values.limit);
  if (lines > LOG_LINES) return "query_value";
  if (!isBoundedLogsQl(query)) return "query_unproven";
  const [start, end] = [iso(window.start), iso(window.end)];
  return {
    // 하나 더 물어야 상한에서 잘렸는지 꼭 그만큼이었는지 안다.
    params: { query, start, end, limit: String(lines + 1), allow_partial_response: "0" },
    window: { start, end, stepSeconds: null },
    limits: { items: lines, bytes: 64 * 1024, points: Infinity },
  };
}

function planHits(asked: string, values: Values, now: number, freeText: boolean): Plan | Refusal {
  const window = readWindow(values, now, LOG_LONGEST_MS, LOG_LONGEST_MS);
  if (isRefusal(window)) return window;
  const step = readStep(values.step, MAX_HITS_STEP_SECONDS);
  if (typeof step === "string") return step;
  const stepMs = step * 1_000;
  // VictoriaLogs는 창을 간격의 배수로 앞뒤로 넓힌다. 그러면 1시간 간격의 창이 2시간이 되므로, 창을 미리 간격의 배수로 만들고 offset으로 묶음의 자리를 창에 맞춘다.
  const length = Math.ceil((window.end - window.start) / stepMs) * stepMs;
  // 48시간의 끝에서는 앞으로 늘릴 수 없다. 시작만 당기면 간격의 배수가 깨지므로 창을 통째로 뒤로 옮긴다.
  const start = pullIn(window.end - length, now - RECENT_MS, now);
  if (length > LOG_LONGEST_MS || start === null) return "range_exceeded";
  const end = start + length;
  const counted = freeText ? null : countQuery(asked);
  if (counted?.ok === false) return counted.reason;
  const query = counted?.query ?? asked;
  if (!isBoundedLogsQl(query)) return "query_unproven";
  const offset = (stepMs - (start % stepMs)) % stepMs;
  return {
    params: { query, start: iso(start), end: iso(end), step: `${step}s`, offset: `${offset}ms`, allow_partial_response: "0" },
    window: { start: iso(start), end: iso(end), stepSeconds: step },
    limits: { items: 61, bytes: 16 * 1024, points: 61 },
  };
}

// 창의 시작에서 질의가 되돌아보는 만큼을 뺀 시각이 최근 48시간 안이어야 한다.
function reachRefusal(query: string, start: number, stepSeconds: number, now: number): Refusal | null {
  const reach = metricsReach(query, stepSeconds);
  if (!reach.ok) return reach.reason;
  return start - reach.seconds * 1_000 < now - RECENT_MS ? "range_exceeded" : null;
}

// nocache가 없으면 VictoriaMetrics가 캐시에 맞춰 시각을 옮긴다(AdjustStartEnd, latencyOffset). 검사한 시각 그대로 셈하게 한다.
function planInstant(query: string, values: Values, now: number): Plan | Refusal {
  const asked = values.time === undefined ? now : readTime(values.time);
  if (typeof asked === "string") return asked;
  const time = pullIn(asked, now - RECENT_MS, now);
  if (time === null) return "range_exceeded";
  const refusal = reachRefusal(query, time, INSTANT_STEP_SECONDS, now);
  if (refusal !== null) return refusal;
  return {
    params: { query, time: iso(time), step: `${INSTANT_STEP_SECONDS}s`, nocache: "1" },
    window: { start: iso(time), end: iso(time), stepSeconds: null },
    limits: { items: 100, bytes: 64 * 1024, points: Infinity },
  };
}

function planRange(query: string, values: Values, now: number): Plan | Refusal {
  const window = readWindow(values, now, RANGE_USUAL_MS);
  if (isRefusal(window)) return window;
  const step = readStep(values.step, MAX_RANGE_STEP_SECONDS);
  if (typeof step === "string") return step;
  if (window.end - window.start > LONG_WINDOW_SECONDS * 1_000 && step < LONG_STEP_SECONDS) return "step_too_small";
  const refusal = reachRefusal(query, window.start, step, now);
  if (refusal !== null) return refusal;
  const [start, end] = [iso(window.start), iso(window.end)];
  return {
    params: { query, start, end, step: `${step}s`, nocache: "1" },
    window: { start, end, stepSeconds: step },
    limits: { items: 20, bytes: 256 * 1024, points: 10_000 },
  };
}

const ROUTES: Readonly<Record<string, Route>> = {
  "/logs/query": { source: { kind: "logs", view: "query" }, upstream: "/select/logsql/query", params: new Set(["query", "start", "end", "limit"]), plan: planLogs },
  "/logs/hits": { source: { kind: "logs", view: "hits" }, upstream: "/select/logsql/hits", params: new Set(["query", "start", "end", "step"]), plan: planHits },
  "/metrics/query": { source: { kind: "metrics", view: "query" }, upstream: "/api/v1/query", params: new Set(["query", "time"]), plan: planInstant },
  "/metrics/query_range": { source: { kind: "metrics", view: "query_range" }, upstream: "/api/v1/query_range", params: new Set(["query", "start", "end", "step"]), plan: planRange },
};

// upstream은 틀린 질의를 자기 로그에 적는다. 거기 줄바꿈이 있으면 로그 수집기가 줄을 쪼개, 질의의 뒷부분이 upstream이 쓴 줄처럼 남고 다음 조회에 나온다.
function queryRefusal(query: string, source: SignalSource["kind"]): Refusal | null {
  if (Buffer.byteLength(query) > (source === "metrics" ? METRICS_QUERY_MAX_BYTES : QUERY_MAX_BYTES)) return "query_too_long";
  // 줄바꿈이 아닌 제어 글자는 두 쪽의 토큰 규칙이 갈리는 자리다.
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(query)) return "query_control_char";
  // 틀린 정규식의 오류 글에는 이스케이프를 푼 값과 이름이 그대로 들어간다. MetricsQL의 글이 값인지 이름인지는 자리로 갈리므로, 가르지 않고 둘의 규칙을 다 본다. 따옴표 밖의 역슬래시는 metricsReach가 받지 않는다.
  const strings = Array.from(query.matchAll(new RegExp(source === "logs" ? LOGSQL_STRING : METRICSQL_STRING, "g")), ([text]) => text);
  if (strings.some((text) => (!text.startsWith("`") && ESCAPED_LF.test(text)) || (source === "metrics" && NAME_LF.test(text)))) return "query_control_char";
  // 한 번 푼 뒤에도 %XX가 남으면 두 번 인코딩한 것이다.
  if (/%[0-9a-f]{2}/i.test(query)) return "query_value";
  if (source === "logs" && countPipes(query) > LOG_PIPES_MAX) return "query_too_many_pipes";
  // 정규식인지 찾는 글인지 가르지 않는다. 찾는 글에 {200}처럼 되풀이로 읽히는 것이 있으면 넘치게 센다.
  return strings.reduce((sum, text) => sum + repeatSize(text), 0) > REPEAT_SIZE_MAX ? "query_repeat_too_large" : null;
}

// 길 넷이 아니면 null이고, 그 요청은 Kubernetes 조회의 규칙(request.ts)이 받는다. 경로는 글자 그대로 견준다: 인코딩하거나 점을 넣은 경로는 여기 걸리지 않고 거기서 거절된다.
export function parseSignalRequest(raw: RawRequest, authority: string, configured: boolean, freeText: boolean, now: number): ParsedSignal | null {
  const at = raw.target.indexOf("?");
  const path = at < 0 ? raw.target : raw.target.slice(0, at);
  if (!Object.hasOwn(ROUTES, path)) return null;
  const route = ROUTES[path]!;
  const place: Place = { ...NOWHERE, resource: path.slice(1) };
  const refuse = (reason: Refusal): ParsedSignal => ({ ok: false, reason, place });
  const outer = envelopeRefusal(raw, authority);
  if (outer !== null) return refuse(outer);
  if (!configured) return refuse("not_configured");
  // 질의를 읽기 전에 거절한다. 질의가 틀렸다고 먼저 답하면 부르는 쪽이 고쳐서 다시 묻는다.
  if (!freeText && route.source.kind === "logs" && route.source.view === "query") return refuse("log_text_withheld");
  const read = readQuery(at < 0 ? null : raw.target.slice(at + 1), route.params, PATTERNS, ENCODED_MAX_BYTES);
  if (!read.ok) return refuse(read.reason);
  const { query, ...values } = read.values;
  if (query === undefined) return refuse("query_value");
  const wrong = queryRefusal(query, route.source.kind);
  if (wrong !== null) return refuse(wrong);
  const plan = route.plan(query, values, now, freeText);
  if (isRefusal(plan)) return refuse(plan);
  const params = new URLSearchParams({ ...plan.params, timeout: UPSTREAM_TIMEOUT });
  return { ok: true, request: { source: route.source, upstreamPath: `${route.upstream}?${params}`, window: plan.window, limits: plan.limits } };
}
