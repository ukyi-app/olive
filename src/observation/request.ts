// 중계로 온 요청 줄을 읽는다. 통과한 요청은 아는 칸(리소스, 네임스페이스, 이름, 질의)으로만 남고, API 서버로 가는 경로는 그 칸으로 새로 만든다(upstreamPath).
// 받은 글자를 그대로 넘기지 않으므로, 두 쪽이 경로를 다르게 푸는 틈(이중 인코딩, 점 경로, 인코딩된 슬래시)이 생기지 않는다.
import { type BriefPath, isBriefPath } from "../diagnosis/list-brief.ts";
import { apiVersionOf, RESOURCES, type Resource } from "./resources.ts";

export const PAGE_ITEMS = 100;
export const QUERY_MAX_BYTES = 8 * 1024;

export type Refusal =
  | "method_not_allowed"
  | "host_not_allowed"
  | "accept_not_allowed"
  | "upgrade_not_allowed"
  | "body_not_allowed"
  | "target_form"
  | "path_not_allowed"
  | "resource_not_allowed"
  | "name_invalid"
  | "query_not_allowed"
  | "query_duplicate"
  | "query_value"
  | "query_too_long"
  // 저장소의 메모리를 지키는 상한(signals-request.ts). 어느 것을 줄일지가 달라 이름을 나눈다.
  | "query_too_many_pipes"
  | "query_repeat_too_large"
  | "query_too_many_count_values"
  // 로그·지표 길의 것(signals-request.ts). not_configured: 중계에 upstream 주소가 없어 그 자료를 볼 수 없다. query_unproven: 48시간과 창 안에서만 읽는지, 지표의 식이 저장소를 끝내지 않는지 입증하지 못했다.
  // query_control_char: 질의에 제어 글자나 줄바꿈으로 풀리는 이스케이프가 있다. 고칠 곳이 다른 값이 아니라 질의의 꼴이라 query_value와 나눈다.
  // log_text_withheld: 줄인 모드라 로그 원문을 주지 않는다. 질의를 고쳐도 열리지 않고, 줄 수는 /logs/hits로 셀 수 있다.
  | "not_configured"
  | "log_text_withheld"
  // 줄인 모드에서 줄 수를 세는 질의의 꼴(log-words.ts). 고칠 곳이 달라 이름을 나눈다.
  | "log_text_filter"
  | "log_count_pipe"
  | "log_count_form"
  | "query_control_char"
  | "query_unproven"
  | "range_exceeded"
  | "step_too_small";

export interface Target {
  readonly resource: Resource;
  readonly namespace: string | null;
  // null이면 목록이다.
  readonly name: string | null;
}

export interface Query {
  readonly labelSelector?: string;
  readonly fieldSelector?: string;
  readonly resourceVersion?: string;
  readonly resourceVersionMatch?: string;
  readonly timeoutSeconds?: string;
}

export interface ReadRequest {
  readonly target: Target;
  readonly query: Query;
  readonly limit: number;
  // 중계가 낸 커서. API 서버의 continue 값이 아니다.
  readonly cursor: string | null;
  // 진단의 요약이 읽는 칸만 달라고 한 전체 목록이면 그 경로.
  readonly brief: BriefPath | null;
}

// 기록에 남길 자리. 거절한 요청에서도 꼴이 맞는 것까지만 채운다.
export interface Place {
  readonly resource: string | null;
  readonly namespace: string | null;
}

export type Parsed = { readonly ok: true; readonly request: ReadRequest } | { readonly ok: false; readonly reason: Refusal; readonly place: Place };

export interface RawRequest {
  readonly method: string;
  // 받은 그대로의 요청 줄 대상.
  readonly target: string;
  // 이름과 값이 번갈아 나오는 받은 그대로의 머리. 겹친 머리를 합치기 전이다.
  readonly rawHeaders: readonly string[];
}

export const NOWHERE: Place = { resource: null, namespace: null };
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const SUBDOMAIN = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;
const CURSOR = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

// 셀렉터에 쓰이는 글자만 받는다. %가 없어 두 번 인코딩한 값은 한 번 푼 뒤 여기서 떨어진다.
const SELECTOR = /^[A-Za-z0-9 ._\/,=!()-]{1,1024}$/;
const VALUES: Readonly<Record<string, RegExp>> = {
  labelSelector: SELECTOR,
  fieldSelector: SELECTOR,
  resourceVersion: /^[0-9]{1,20}$/,
  resourceVersionMatch: /^(?:Exact|NotOlderThan)$/,
  // 중계가 API 서버를 기다리는 상한(5초)보다 길게 줄 까닭이 없다.
  timeoutSeconds: /^[1-5]$/,
  limit: /^[1-9][0-9]{0,2}$/,
  continue: CURSOR,
  view: /^brief$/,
};

function headerValues(rawHeaders: readonly string[], name: string): string[] {
  const values: string[] = [];
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) if (rawHeaders[i]!.toLowerCase() === name) values.push(rawHeaders[i + 1]!);
  return values;
}

// Table이나 protobuf로 달라는 요청은 조용히 JSON으로 답하지 않고 거절한다. API 서버에는 이 머리를 넘기지 않는다(upstream.ts).
function acceptsJson(values: readonly string[]): boolean {
  return values
    .flatMap((value) => value.split(","))
    .every((entry) => /^\s*(?:application\/json|application\/\*|\*\/\*)\s*(?:;\s*(?:q=[01](?:\.[0-9]{1,3})?|charset=utf-8)\s*)*$/i.test(entry));
}

export function envelopeRefusal(raw: RawRequest, authority: string): Refusal | null {
  if (raw.method !== "GET") return "method_not_allowed";
  const hosts = headerValues(raw.rawHeaders, "host");
  if (hosts.length !== 1 || hosts[0] !== authority) return "host_not_allowed";
  if (headerValues(raw.rawHeaders, "upgrade").length > 0) return "upgrade_not_allowed";
  if (headerValues(raw.rawHeaders, "transfer-encoding").length > 0 || headerValues(raw.rawHeaders, "content-length").some((value) => value !== "0")) return "body_not_allowed";
  if (!acceptsJson(headerValues(raw.rawHeaders, "accept"))) return "accept_not_allowed";
  return null;
}

// 기록에 남길 리소스 이름. 부른 쪽이 적은 글을 그대로 옮기지 않도록 아는 이름만 받는다. 둘은 거절한 것을 기록에서 알아봐야 하는 리소스다.
const AUDITED: ReadonlySet<string> = new Set([...RESOURCES.map(({ resource }) => resource), "secrets", "configmaps"]);

type Located = { readonly ok: true; readonly target: Target } | { readonly ok: false; readonly reason: Refusal; readonly place: Place };

function locate(path: string): Located {
  const refuse = (reason: Refusal, place: Place = NOWHERE): Located => ({ ok: false, reason, place });
  // 절대 URL, //로 시작하는 경로, 인코딩, 역슬래시, 조각(#)이 모두 여기서 떨어진다. 허용한 이름에는 이 밖의 글자가 없다.
  if (!/^\/[A-Za-z0-9._/-]*$/.test(path)) return refuse("target_form");
  const segments = path.slice(1).split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return refuse("target_form");
  let group: string;
  let version: string;
  let rest: string[];
  if (segments[0] === "api") [group, version, rest] = ["", segments[1] ?? "", segments.slice(2)];
  else if (segments[0] === "apis") [group, version, rest] = [segments[1] ?? "", segments[2] ?? "", segments.slice(3)];
  else return refuse("path_not_allowed");
  if (rest.length === 0) return refuse("path_not_allowed");

  // /namespaces/<이름>은 네임스페이스 하나 읽기이고, 뒤에 칸이 더 있으면 그 안의 리소스다.
  const inside = rest[0] === "namespaces" && rest.length > 2;
  const namespace = inside ? rest[1]! : null;
  const [resourceName, name = null, ...extra] = inside ? rest.slice(2) : rest;
  const place: Place = {
    resource: AUDITED.has(resourceName!) ? resourceName! : null,
    namespace: namespace !== null && LABEL.test(namespace) ? namespace : null,
  };
  const resource = RESOURCES.find((known) => known.group === group && known.version === version && known.resource === resourceName);
  if (resource === undefined) return refuse("resource_not_allowed", place);
  // 이름 뒤의 칸은 모두 하위 리소스(log, exec, status 등)다.
  if (extra.length > 0) return refuse("resource_not_allowed", place);
  if (inside !== resource.namespaced && (inside || name !== null)) return refuse("path_not_allowed", place);
  if (namespace !== null && !LABEL.test(namespace)) return refuse("name_invalid", place);
  if (name !== null && !SUBDOMAIN.test(name)) return refuse("name_invalid", place);
  return { ok: true, target: { resource, namespace, name } };
}

type QueryResult = { readonly ok: true; readonly values: Readonly<Record<string, string>> } | { readonly ok: false; readonly reason: Refusal };

export function readQuery(text: string | null, allowed: ReadonlySet<string>, patterns = VALUES, maxBytes = QUERY_MAX_BYTES): QueryResult {
  if (text === null) return { ok: true, values: {} };
  if (Buffer.byteLength(text) > maxBytes) return { ok: false, reason: "query_too_long" };
  const values: Record<string, string> = {};
  for (const pair of text.split("&")) {
    const at = pair.indexOf("=");
    const key = at < 0 ? pair : pair.slice(0, at);
    if (!allowed.has(key)) return { ok: false, reason: "query_not_allowed" };
    if (Object.hasOwn(values, key)) return { ok: false, reason: "query_duplicate" };
    let value: string;
    try {
      value = decodeURIComponent(pair.slice(at + 1).replaceAll("+", " "));
    } catch {
      return { ok: false, reason: "query_value" };
    }
    if (at < 0 || !patterns[key]!.test(value)) return { ok: false, reason: "query_value" };
    values[key] = value;
  }
  return { ok: true, values };
}

const LIST_QUERY = new Set(["labelSelector", "fieldSelector", "resourceVersion", "resourceVersionMatch", "timeoutSeconds", "limit", "continue", "view"]);
// 커서가 앞 조회의 조건을 기억하므로 함께 줄 수 있는 것은 쪽 크기와 답의 꼴(view)뿐이다. 조건을 다시 받으면 앞쪽과 다른 조회가 섞인다. 앞쪽과 다른 꼴은 커서의 열쇠가 막는다(relay.ts).
const NEXT_PAGE_QUERY = new Set(["limit", "continue", "view"]);
const GET_QUERY = new Set(["resourceVersion"]);

export function parseRequest(raw: RawRequest, authority: string): Parsed {
  const at = raw.target.indexOf("?");
  const path = at < 0 ? raw.target : raw.target.slice(0, at);
  const located = locate(path);
  const place: Place = located.ok ? { resource: located.target.resource.resource, namespace: located.target.namespace } : located.place;
  const refuse = (reason: Refusal): Parsed => ({ ok: false, reason, place });
  const outer = envelopeRefusal(raw, authority);
  if (outer !== null) return refuse(outer);
  if (!located.ok) return refuse(located.reason);
  const query = readQuery(at < 0 ? null : raw.target.slice(at + 1), located.target.name === null ? LIST_QUERY : GET_QUERY);
  if (!query.ok) return refuse(query.reason);
  const { limit, continue: cursor, view, ...conditions } = query.values;
  const brief = view !== undefined && isBriefPath(path) ? path : null;
  if (view !== undefined && brief === null) return refuse("query_not_allowed");
  if (cursor !== undefined && Object.keys(query.values).some((key) => !NEXT_PAGE_QUERY.has(key))) return refuse("query_not_allowed");
  const items = limit === undefined ? PAGE_ITEMS : Number(limit);
  if (items > PAGE_ITEMS) return refuse("query_value");
  return { ok: true, request: { target: located.target, query: conditions, limit: items, cursor: cursor ?? null, brief } };
}

export function upstreamPath({ resource, namespace, name }: Target, query: Query, page: { readonly limit: number; readonly continueToken: string | null }): string {
  const root = resource.group === "" ? "/api" : "/apis";
  const scope = namespace === null ? "" : `/namespaces/${namespace}`;
  const path = `${root}/${apiVersionOf(resource)}${scope}/${resource.resource}${name === null ? "" : `/${name}`}`;
  const params = new URLSearchParams(Object.entries(query));
  if (name === null) {
    params.set("limit", String(page.limit));
    if (page.continueToken !== null) params.set("continue", page.continueToken);
  }
  const text = params.toString();
  return text === "" ? path : `${path}?${text}`;
}
