// 관측 중계의 길, 매개변수, 실패 코드를 아는 단 한 자리. 중계(src/observation/)의 꼴이 바뀌면 여기만 고친다.
// 매개변수의 꼴과 상한은 중계가 지킨다. 여기서는 모르는 이름을 거절하고, 모델에게 꼴을 알리고, 답을 읽는다.
import { briefNotice, briefOf, type BriefPath, isBriefPath, RANKS, type Row, type Total } from "./list-brief.ts";
import { isLogApp, LOG_APPS, LOG_SOURCES, type LogApp } from "./log-phrases.ts";
import type { Family, QueryRecord } from "./shared.ts";

export const SERVER_NAME = "observation";

type Args = Readonly<Record<string, string>>;

interface Param {
  readonly description: string;
  readonly required?: true;
}

interface Route {
  readonly family: Family;
  readonly description: string;
  // 고정 경로. 없으면 경로를 인자 path로 받는다(Kubernetes).
  readonly path?: string;
  readonly params: Readonly<Record<string, Param>>;
}

// 중계가 읽어 주는 리소스(src/observation/resources.ts)의 사본. 중계의 코드는 토큰을 쥐고 듣는 프로세스의 것이라 이 이미지에 싣지 않는다.
// 둘이 갈라지면 test/diagnosis/relay-routes.test.ts가 실패한다.
export const KUBE_PATHS = {
  namespaced: [
    "/api/v1/pods",
    "/api/v1/services",
    "/api/v1/events",
    "/api/v1/persistentvolumeclaims",
    "/apis/apps/v1/deployments",
    "/apis/apps/v1/replicasets",
    "/apis/apps/v1/statefulsets",
    "/apis/apps/v1/daemonsets",
    "/apis/batch/v1/jobs",
    "/apis/batch/v1/cronjobs",
    "/apis/networking.k8s.io/v1/ingresses",
    "/apis/events.k8s.io/v1/events",
    "/apis/postgresql.cnpg.io/v1/clusters",
    "/apis/postgresql.cnpg.io/v1/databases",
    "/apis/postgresql.cnpg.io/v1/backups",
    "/apis/postgresql.cnpg.io/v1/scheduledbackups",
    "/apis/external-secrets.io/v1/externalsecrets",
    "/apis/argoproj.io/v1alpha1/applications",
    "/apis/cert-manager.io/v1/certificates",
    "/apis/cert-manager.io/v1/certificaterequests",
    "/apis/cert-manager.io/v1/issuers",
    "/apis/acme.cert-manager.io/v1/orders",
    "/apis/acme.cert-manager.io/v1/challenges",
  ],
  cluster: ["/api/v1/nodes", "/api/v1/namespaces", "/api/v1/persistentvolumes", "/apis/cert-manager.io/v1/clusterissuers"],
} as const;

// 기록의 자리(target)가 가리키는 Kubernetes 자료. 읽어 주는 리소스의 경로가 아니면 null이다.
// 네임스페이스나 객체의 이름이 events일 수 있어 이름이 아니라 자리로 가른다.
export function kubeSourceOf(target: string): { readonly kind: "event" | "object_state"; readonly path: string } | null {
  const path = target.split(" ")[0]!;
  const parts = path.split("/").slice(1);
  const api = parts.splice(0, parts[0] === "apis" ? 3 : 2);
  const resource = parts[0] === "namespaces" && parts.length > 2 ? parts[2]! : parts[0];
  const known: readonly string[] = [...KUBE_PATHS.namespaced, ...KUBE_PATHS.cluster];
  if (!known.includes(`/${api.join("/")}/${resource}`)) return null;
  return { kind: resource === "events" ? "event" : "object_state", path };
}

const WINDOW = {
  start: { description: "시작 시각. 2026-01-02T03:04:05Z 꼴. 최근 48시간 안. 지난 창을 볼 때는 end와 함께 준다. 한도를 조금 넘긴 창은 한도로 당겨 조회하고, 실제로 본 창은 답의 window에 있다" },
  end: { description: "끝 시각. 같은 꼴. 비우면 지금" },
} as const;

const ONE_LINE = "질의는 한 줄로 쓴다. 줄바꿈, 탭, 따옴표 속의 \\n은 거절된다.";

// VictoriaLogs는 _time이 남는 질의에만 새 줄부터 차례를 매기고 자른다.
const NEWEST = "_time을 고르지 않으면 상한에 걸린 답이 새 줄부터라는 보장이 없다";

// 중계가 저장소의 메모리를 지키려고 두는 상한(src/observation/의 request.ts, signals-request.ts, metricsql.ts)의 사본. 둘이 갈라지면 test/diagnosis/relay-routes.test.ts가 실패한다.
export const QUERY_MAX_BYTES = 8 * 1_024;
export const METRICS_QUERY_MAX_BYTES = 2 * 1_024;
export const LOG_PIPES_MAX = 8;
export const REPEAT_SIZE_MAX = 1_000;
export const COUNT_VALUES_MAX = 1;
const REPEATS = `정규식의 되풀이 {n}은 n을 모두 더해 ${REPEAT_SIZE_MAX}까지다. (...){n}은 그 앞의 글자 수(앞의 되풀이는 펼친 크기)를 n에 곱해 세고, 찾는 글 속의 {수}도 센다`;
const COUNT_VALUES = `count_values는 질의 하나에 ${COUNT_VALUES_MAX}번까지다`;

// 중계가 받는 질의의 꼴. 거절은 query_unproven 하나로만 오므로, 알리지 않으면 모델이 같은 꼴로 조회 횟수를 쓴다.
const LOGSQL =
  `${ONE_LINE} LogsQL 파이프는 fields, sort, limit, head, offset, first, last, top, uniq, filter, stats, field_names, field_values, sample만 된다. 값을 바꾸는 파이프, options(...), # 주석, 이름 없는 | count()(| stats count()로 쓴다)는 거절된다. 파이프는 하위 질의의 것까지 ${LOG_PIPES_MAX}개까지, 질의는 ${QUERY_MAX_BYTES}바이트까지다. ${REPEATS}.`;
// 줄 수를 세는 질의의 꼴(src/observation/log-words.ts). 파이프는 저장소가 건수에 쓰지 않으므로 두 모드 모두 붙이지 않게 한다.
const COUNTING =
  `${ONE_LINE} {namespace="web"} (error or "connection refused") !debug처럼 온전한 낱말과 따옴표 구절을 and, or, !, 괄호로 잇는다. 대소문자를 가린다. 파이프는 붙이지 않는다. 로그의 글을 넘기지 않는 클러스터에서는 글을 접두사(err*), 정규식(~), =, 함수로 찾을 수 없고 구절은 글자나 숫자로 시작하고 끝나야 한다. 이름 칸(namespace, pod, container, stream)에는 pod:web-*와 pod:~"web-[01]"도 된다. 질의는 ${QUERY_MAX_BYTES}바이트까지다. ${REPEATS}.`;
const METRICSQL =
  `${ONE_LINE} @, WITH, 음수 offset, [5i], 함수 밖의 m[5m], label_* 함수는 거절된다. {} 속의 or는 m{a="x"} or m{b="y"}나 =~"x|y"로 쓴다. 모으는 함수는 sum(... or ...) by (pod)처럼 or의 바깥에 한 번만 쓰고, 지표 이름이 다르면 {__name__=~"m|n"}으로 쓴다(아니면 값이 소리 없이 빠진다). increase_prometheus는 increase로 쓴다(창 앞에 표본이 없으면 첫 값까지 센다). label_replace 대신 max by (client) (a)와 max by (pod_ip) (b)처럼 원래 label로 나눠 묻는다. 따옴표로 쓴 이름은 영문자, 숫자, _ : . / -만 되고, sum, on 같은 함수나 연산자의 말은 지표 이름으로 쓰지 않는다. ${COUNT_VALUES}. [..]와 offset을 더한 만큼도 최근 48시간 안이어야 한다. 질의는 ${METRICS_QUERY_MAX_BYTES}바이트까지다. ${REPEATS}.`;

export const ROUTES = {
  kube_get: {
    family: "kube",
    description:
      "Kubernetes 객체를 읽는다. path는 API 경로 그대로다. 이름을 붙이면 하나, 붙이지 않으면 목록이다. " +
      `네임스페이스 안의 것(/namespaces/<이름>/을 끼우거나, 빼고 전체): ${KUBE_PATHS.namespaced.join(", ")}. 클러스터의 것: ${KUBE_PATHS.cluster.join(", ")}. ` +
      "Secret, ConfigMap, 파드 로그 경로는 읽을 수 없다. 환경 변수 값과 명령은 가려져 있다. [withheld]인 칸은 글이 있지만 보여 주지 않은 것이다. 목록은 크므로 pick으로 볼 칸만 고른다. 네임스페이스도 pick도 없는 파드, 배포류, Argo CD 앱, 이벤트 목록은 요약(brief)만 온다.",
    params: {
      path: { description: "예: /api/v1/namespaces/web/pods", required: true },
      labelSelector: { description: "목록에서만" },
      fieldSelector: { description: "목록에서만. 예: involvedObject.name=web-0" },
      limit: { description: "목록의 쪽 크기. 1~100" },
      continue: { description: "앞 답의 continue 값. limit과 path만 함께 준다" },
      pick: { description: "항목마다 남길 칸을 쉼표로 잇는다. 배열은 안의 모든 항목에서 고른다. 예: metadata.name,status.phase,status.containerStatuses.restartCount" },
    },
  },
  logs_query: {
    family: "logs",
    description: `LogsQL로 로그 줄을 읽는다. 창은 최대 1시간, 최대 100줄이다. 창을 비우면 최근 20분이다. 파드의 로그는 여기서 본다. 칸을 모두 받으면 답이 크므로 {namespace="web"} | fields _time, _msg 꼴로 묻는다. ${NEWEST}. log_text_withheld가 오면 고장이 아니라 로그의 글을 넘기지 않는 클러스터다: 다시 묻지 말고 logs_hits로 센다. ${LOGSQL}`,
    path: "/logs/query",
    params: { query: { description: "LogsQL", required: true }, ...WINDOW, limit: { description: "줄 수. 1~100" } },
  },
  logs_hits: {
    family: "logs",
    description: `LogsQL에 맞는 로그 줄의 수를 시간 칸마다 센다. 창은 최대 1시간이다. 언제부터 늘었는지 볼 때 쓴다. 0건은 그 조건에 맞는 줄이 없다는 뜻일 뿐이다. ${COUNTING}`,
    path: "/logs/hits",
    params: { query: { description: "LogsQL", required: true }, ...WINDOW, step: { description: "칸의 너비. 60s~1h. 90s, 5m, 1h 꼴" } },
  },
  metrics_query: {
    family: "metrics",
    description: `MetricsQL을 한 시각에서 계산한다. 최대 100시계열이다. ${METRICSQL}`,
    path: "/metrics/query",
    params: { query: { description: "MetricsQL", required: true }, time: { description: "시각. 2026-01-02T03:04:05Z 꼴. 비우면 지금" } },
  },
  metrics_query_range: {
    family: "metrics",
    description: `MetricsQL의 추세를 읽는다. 최대 20시계열, 창은 최대 48시간이다. 창을 비우면 최근 1시간이고, 6시간을 넘으면 step이 300s 이상이어야 한다. ${METRICSQL}`,
    path: "/metrics/query_range",
    params: { query: { description: "MetricsQL", required: true }, ...WINDOW, step: { description: "간격. 60s~30m. 90s, 5m 꼴" } },
  },
} as const satisfies Readonly<Record<string, Route>>;

export type RouteName = keyof typeof ROUTES;
export const ROUTE_NAMES = Object.keys(ROUTES) as RouteName[];
export const familyOf = (name: RouteName): Family => ROUTES[name].family;
// Claude Code가 MCP 도구에 붙이는 이름.
export const modelToolName = (name: string): string => `mcp__${SERVER_NAME}__${name}`;

// 정한 오류 구절을 세는 도구. 중계의 길 하나가 아니라 logs_hits의 길을 구절마다 부른다. 구절과 뜻은 답에만 싣는다: 설명은 응답마다 다시 읽힌다.
export const PHRASE_TOOL = "log_phrases";
const PHRASE_ARGS = {
  app: { type: "string", enum: LOG_APPS, description: "셀 앱" },
  start: { type: "string", description: "시작 시각(UTC). logs_hits와 같은 꼴과 한도" },
  end: { type: "string", description: "끝 시각. 비우면 지금" },
} as const;

const ROUTE_TOOLS = ROUTE_NAMES.map((name) => {
  const route: Route = ROUTES[name];
  return {
    name,
    description: route.description,
    inputSchema: {
      type: "object",
      properties: Object.fromEntries(Object.entries(route.params).map(([key, { description }]) => [key, { type: "string", description }])),
      required: Object.entries(route.params).filter(([, param]) => param.required).map(([key]) => key),
      additionalProperties: false,
    },
  };
});

export const TOOLS = [
  ...ROUTE_TOOLS,
  {
    name: PHRASE_TOOL,
    description: `까닭을 가르는 정한 오류 구절이 앱의 로그에 몇 줄 있었는지 한 번에 센다. 로그의 글을 넘기지 않는 클러스터에서도 된다. ${LOG_APPS.map((app) => `${app}: ${LOG_SOURCES[app].about}`).join(". ")}. 구절과 뜻은 답에 있다. 창은 최대 1시간이고 비우면 최근 1시간이다. 조회를 많아야 구절 수에 하나를 더한 만큼 쓴다.`,
    inputSchema: { type: "object", properties: PHRASE_ARGS, required: ["app"], additionalProperties: false },
  },
];
export const MODEL_TOOLS: readonly string[] = TOOLS.map(({ name }) => modelToolName(name));

export interface RelayQuery {
  readonly family: Family;
  // 메모와 기록에 남길 자리.
  readonly target: string;
  // 중계로 보내는 요청 줄 대상.
  readonly url: string;
  readonly window: { readonly start: string; readonly end: string } | null;
  readonly cursor: string | null;
  // 모델이 준 매개변수 가운데 중계에 보내는 것. path와 pick은 뺀다.
  readonly params: Args;
  readonly pick: readonly string[] | null;
  // 칸을 고르지 않은 클러스터 전체 목록이면 그 경로. 중계에 요약이 읽는 칸만 달라고 하고(url의 view), 답을 요약으로 줄인다(list-brief.ts).
  readonly brief: BriefPath | null;
}

const PICK = /^[A-Za-z0-9_\/-]{1,80}(?:\.[A-Za-z0-9_\/-]{1,80}){0,9}$/;

// 부름을 중계의 요청으로 바꾼다. 받아들일 수 없으면 모델에게 보일 까닭을 돌려준다.
export function buildQuery(name: RouteName, input: unknown): { readonly ok: true; readonly query: RelayQuery } | { readonly ok: false; readonly problem: string } {
  const route: Route = ROUTES[name];
  if (typeof input !== "object" || input === null || Array.isArray(input)) return { ok: false, problem: "인자가 객체가 아니다" };
  const args: Record<string, string> = {};
  for (const [key, value] of Object.entries(input)) {
    if (!Object.hasOwn(route.params, key)) return { ok: false, problem: "모르는 인자가 있다" };
    if (typeof value !== "string" && !(typeof value === "number" && Number.isFinite(value))) return { ok: false, problem: `${key}는 글이어야 한다` };
    if (value !== "") args[key] = String(value);
  }
  for (const [key, param] of Object.entries(route.params)) if (param.required && args[key] === undefined) return { ok: false, problem: `${key}가 없다` };
  const { path: asked, pick: picked, ...params } = args as Args;
  const path = route.path ?? asked!;
  // 질의(?)를 경로에 끼우면 중계의 이름 대조를 지나는 자리와 기록이 갈린다. 경로만 받는다.
  if (!/^\/[A-Za-z0-9._\/-]*$/.test(path) || (route.path === undefined && !/^\/apis?\//.test(path))) return { ok: false, problem: "path는 /api/나 /apis/로 시작하는 경로여야 하고 질의(?)를 붙이지 않는다" };
  const pick = picked === undefined ? null : picked.split(",").map((part) => part.trim());
  if (pick !== null && (pick.length > 20 || !pick.every((part) => PICK.test(part)))) return { ok: false, problem: "pick은 칸의 자리를 점으로 이은 것이고 20개까지다" };
  // 셀렉터만 붙인 것도 전체 목록이다: type!=Normal처럼 거의 모두를 고르는 조건이 있어 작다는 보장이 없다.
  const brief = pick === null && isBriefPath(path) ? path : null;
  const text = new URLSearchParams({ ...params, ...(brief === null ? {} : { view: "brief" }) }).toString();
  const { query, start, end, time, labelSelector, fieldSelector } = params;
  const selectors = [labelSelector, fieldSelector].filter((part) => part !== undefined).join(" ");
  return {
    ok: true,
    query: {
      family: route.family,
      target: query ?? (selectors === "" ? path : `${path} [${selectors}]`),
      url: text === "" ? path : `${path}?${text}`,
      window: start !== undefined && end !== undefined ? { start, end } : time !== undefined ? { start: time, end: time } : null,
      cursor: params.continue ?? null,
      params,
      pick,
      brief,
    },
  };
}

export interface PhraseArgs {
  readonly app: LogApp;
  readonly window: { readonly start?: string; readonly end?: string };
}

// 앱의 이름은 표의 것과 글자까지 같을 때만 받는다. 모델이 준 값은 까닭에도 싣지 않는다.
export function readPhraseArgs(input: unknown): { readonly ok: true; readonly args: PhraseArgs } | { readonly ok: false; readonly problem: string } {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return { ok: false, problem: "인자가 객체가 아니다" };
  const { app, start, end, ...rest } = input as Record<string, unknown>;
  if (Object.keys(rest).length > 0) return { ok: false, problem: "모르는 인자가 있다" };
  if (!isLogApp(app)) return { ok: false, problem: `app은 ${LOG_APPS.join(", ")} 가운데 하나다` };
  if ([start, end].some((time) => time !== undefined && typeof time !== "string")) return { ok: false, problem: "start와 end는 글이어야 한다" };
  return { ok: true, args: { app, window: { ...(start ? { start: start as string } : {}), ...(end ? { end: end as string } : {}) } } };
}

// 칸은 가장 좁은 1분이다: 처음과 마지막 때를 재시작의 때와 견줄 수 있다.
export const countUrl = (query: string, window: PhraseArgs["window"]): string => `${ROUTES.logs_hits.path}?${new URLSearchParams({ query, ...window, step: `${MIN_STEP_SECONDS}s` })}`;

// 이 프로그램이 붙이는 실패 이름. 중계가 답을 주지 않았거나 답을 읽지 못한 경우다. 뒤의 넷은 정한 구절을 세지 못한 까닭이다.
export type LocalFailure = "unreachable" | "no_answer" | "answer_unreadable" | "answer_too_large" | "counts_disagree" | "bad_arguments" | "count_partial" | "no_lines" | "window_moved" | "not_asked";
export interface Failure {
  readonly code: string;
  readonly reason: string | null;
}

// 줄인 모드의 중계가 로그 원문을 거절하는 이름. 메모가 이 이름으로도 모드를 안다(memo.ts).
export const LOG_TEXT_WITHHELD = "log_text_withheld";

// 실패의 뜻. 모델이 고쳐 물을지 정하고, 메모가 사람에게 까닭을 보인다. 여기 없는 코드는 이름 그대로 나간다.
const MEANING: Readonly<Record<string, string>> = {
  unreachable: "관측 중계에 닿지 못함",
  no_answer: "관측 중계가 제때 답하지 않음",
  answer_unreadable: "관측 중계의 답을 읽지 못함",
  answer_too_large: "답이 커서 보지 못함",
  counts_disagree: "건수의 합계와 구간의 수가 어긋나 세지 못함",
  bad_arguments: "조회를 잘못 부름",
  count_partial: "답이 잘려 일부만 셈",
  no_lines: "그 창에 그 앱의 로그 줄이 하나도 없음",
  window_moved: "센 창이 첫 조회의 창과 어긋남",
  not_asked: "시간이나 조회의 상한에 닿아 묻지 않음",
  forbidden: "중계가 허용하지 않는 조회",
  resource_not_allowed: "중계가 읽어 주지 않는 리소스",
  target_form: "경로의 꼴이 틀린 조회",
  path_not_allowed: "경로가 틀린 조회",
  name_invalid: "이름의 꼴이 틀린 조회",
  query_value: "값의 꼴이나 범위가 틀린 조회",
  query_control_char: "줄바꿈이나 제어 글자가 든 질의",
  query_not_allowed: "그 조회가 받지 않는 인자가 든 조회",
  query_too_long: "너무 긴 질의",
  query_too_many_pipes: "파이프가 너무 많은 질의",
  query_repeat_too_large: "정규식의 되풀이가 너무 큰 질의",
  query_too_many_count_values: "count_values가 너무 많은 질의",
  not_configured: "중계에 로그와 지표의 주소가 없음",
  [LOG_TEXT_WITHHELD]: "이 클러스터의 진단에는 로그의 글을 넘기지 않음",
  log_text_filter: "로그의 글을 낱말의 일부나 정규식으로 찾는 질의",
  log_count_pipe: "줄 수를 세는 질의에 붙인 파이프",
  log_count_form: "줄 수를 셀 때 받지 않는 꼴의 질의",
  query_unproven: "받지 않는 파이프나 함수나 이름이거나 시간 범위를 확인할 수 없음",
  range_exceeded: "허용한 시간 범위를 넘은 질의",
  step_too_small: "간격이 너무 좁은 질의",
  not_found: "그 이름의 대상이 없음",
  cursor_expired: "이어 읽을 값이 만료됨",
  too_large: "답이 상한을 넘음",
  upstream_rejected: "질의가 틀림",
  blocked: "가림을 확인하지 못해 중계가 막음",
  upstream_failed: "뒤쪽 서버의 오류",
  network: "뒤쪽 서버에 닿지 못했거나 답이 끊김",
  partial: "뒤쪽 서버가 일부만 답함",
  upstream_forbidden: "중계에 읽을 권한이 없음",
  busy: "중계가 바쁨",
  relay_not_ready: "중계가 준비되지 않음",
  upstream_timeout: "뒤쪽 서버가 제때 답하지 않음",
};
// reason의 뜻이 따로 있으면 그것을 앞세운다.
export const failureKey = ({ code, reason }: Failure): string => (reason !== null && Object.hasOwn(MEANING, reason) ? reason : code);
export const meaningOf = (key: string): string => (Object.hasOwn(MEANING, key) ? MEANING[key]! : key);

const NARROW: Readonly<Record<Family, string>> = {
  kube: "limit을 줄이거나 pick으로 칸을 고르거나 이름으로 하나만 물어라",
  logs: `limit을 줄이거나, 창을 줄이거나, | fields _time, _msg로 칸을 골라라. ${NEWEST}`,
  metrics: "step을 늘리거나, 창을 줄이거나, 묶어서 시계열을 줄여라",
};

// 중계의 한도(src/observation/의 signals-request.ts와 metricsql.ts)의 사본. 둘이 갈라지면 test/diagnosis/relay-routes.test.ts가 실패한다.
const RECENT_MS = 48 * 3_600_000;
const LOG_WINDOW_MS = 3_600_000;
export const MIN_STEP_SECONDS = 60;
export const LONG_STEP_SECONDS = 300;
export const LONG_WINDOW_SECONDS = 6 * 3_600;
const seconds = (ms: number): string => `${new Date(ms).toISOString().slice(0, 19)}Z`;

// 중계의 거절에는 시각이 없어 여기서 셈한다. 두 쪽의 시계가 조금 달라도 중계가 5분까지는 당겨 받는다.
function rangeAdvice(name: RouteName, params: Args, now: number): string {
  const oldest = Math.ceil((now - RECENT_MS) / 1_000) * 1_000;
  const all = `지금 받는 시각은 ${seconds(oldest)}부터 ${seconds(now)}까지다`;
  if (familyOf(name) === "metrics") return `${all}. 질의의 [..]와 offset을 더한 만큼은 그보다 늦게 시작해야 한다`;
  const asked = Date.parse(params.end ?? "");
  const end = Math.min(Number.isNaN(asked) ? now : asked, now);
  if (end <= oldest) return all;
  const earliest = Math.max(oldest, end - LOG_WINDOW_MS);
  const widened = name === "logs_hits" ? ". 창은 step의 배수로 늘려 세고, 늘린 창도 1시간 안이어야 한다" : "";
  return `${all}. 로그의 창은 1시간까지라 끝이 ${seconds(end)}이면 시작은 ${seconds(earliest)}부터다${widened}`;
}

// 하위 질의의 간격은 로그에 없고, metrics_query에는 step이 없다. 그 길에서 고칠 수 있는 것만 말한다.
function stepAdvice(name: RouteName): string {
  const least = `${MIN_STEP_SECONDS}s 이상`;
  if (familyOf(name) === "logs") return `step은 ${least}이어야 한다`;
  const long = `${LONG_WINDOW_SECONDS / 3_600}시간을 넘으면 ${LONG_STEP_SECONDS}s 이상`;
  const nested = `하위 질의 [창:간격]의 간격은 ${least}, 그 창이 ${long}이어야 한다`;
  return name === "metrics_query" ? nested : `step은 ${least}, 조회하는 창이 ${long}이어야 한다. ${nested}. 간격을 비운 하위 질의는 step을 쓴다`;
}

const formAdvice = (name: RouteName): string => `받는 꼴은 ${Object.entries(ROUTES[name].params).map(([param, { description }]) => `${param}: ${description}`).join(" / ")}`;

// 중계의 TIME과 readTime(src/observation/signals-request.ts)이 받는 시각. 꼴이 틀리면 null, 꼴은 맞지만 달력에 없으면 NaN이다.
function utc(value: string): number | null {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(value)) return null;
  const ms = Date.parse(value);
  // Date.parse는 2월 30일을 3월로 넘긴다.
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 19) === value.slice(0, 19) ? ms : Number.NaN;
}

// query_value 가운데 값의 꼴을 다시 알려도 고칠 수 없는 까닭(src/observation/signals-request.ts의 queryRefusal과 readWindow).
// 모델이 준 값은 싣지 않는다.
function valueProblems({ query = "", start, end, time }: Args, now: number, name?: RouteName): readonly string[] {
  const missing = Object.entries({ start, end, time }).flatMap(([param, value]) => (value !== undefined && Number.isNaN(utc(value)) ? [param] : []));
  const from = start === undefined ? null : utc(start);
  const to = end === undefined ? now : utc(end);
  return [
    ...(/%[0-9a-f]{2}/i.test(query) ? ["질의는 인코딩하지 말고 글자 그대로 쓴다. 찾는 글에 %XX가 있으면 " + (name === "logs_hits" ? "그 앞과 뒤의 낱말을 따로 찾아라" : "그 %는 정규식의 .으로 찾아라")] : []),
    ...(missing.length > 0 ? [`달력에 없는 날짜나 시각이다: ${missing.join(", ")}. 있는 날짜와 시각으로 고쳐라`] : []),
    ...(from !== null && to !== null && from >= to ? ["start는 end보다 앞이어야 한다. end를 비우면 지금이다"] : []),
  ];
}

// 개수만 줄이면 줄인 모드의 줄 수 세기에서 다시 거절된다.
const COUNT_WITHOUT_PIPES = "파이프는 줄 수에 쓰이지 않는다. 파이프를 모두 빼고, | filter의 조건은 (a or b) and (c)처럼 양쪽을 괄호로 묶어 and로 이어 다시 물어라";

// 고쳐 물을 수 있는 실패에 붙일 방법. 없으면 빈 글이다. 중계나 상류가 준 글은 싣지 않는다: 로그 속 비밀이 섞일 수 있다.
export function adviceFor(name: RouteName, params: Args, key: string, now: number): string {
  switch (key) {
    case "query_value": {
      const problems = valueProblems(params, now, name);
      return problems.length > 0 ? problems.join(". ") : formAdvice(name);
    }
    case "query_control_char":
      return "질의를 줄바꿈과 탭 없이 한 줄로 고쳐 다시 물어라. 따옴표 속의 \\n처럼 줄바꿈으로 풀리는 이스케이프도 쓰지 않는다. 찾는 글 속의 줄바꿈은 " + (name === "logs_hits" ? "그 앞과 뒤의 낱말을 따로 찾아라" : "정규식의 .으로 찾아라");
    case LOG_TEXT_WITHHELD:
      return "고장이 아니라 그렇게 정해 둔 것이라 질의를 고쳐 다시 불러도 같다. 로그가 없다는 뜻이 아니다. 건수는 볼 수 있다: logs_hits로 조건에 맞는 줄의 수를 세라";
    case "log_text_filter":
      return `로그의 글은 온전한 낱말(error)이나 글자, 숫자로 시작하고 끝나는 따옴표 구절("connection refused")로만 셀 수 있다. *, ~, =, <, >와 함수를 빼고, 꼴이 여럿이면 (error or errors or ERROR)처럼 이어 다시 물어라. 낱말 뒤의 괄호가 조건이면 error and (timeout or panic)처럼 and로 잇는다. 봇과 감독의 정한 오류는 ${PHRASE_TOOL}로 센다`;
    case "log_count_pipe":
      return COUNT_WITHOUT_PIPES;
    case "log_count_form":
      return '{namespace="web"} (error or "connection refused") !debug 꼴로 다시 물어라. {}에는 namespace, pod, container, stream만 쓴다. 낱말과 괄호 사이에는 and를 쓰고, 글자나 숫자가 아닌 것으로 시작하는 말과 이름 칸의 in(...)에 든 값은 따옴표로 쓴다. and, or, not으로 이름을 찾을 때는 pod:"not"*처럼 따옴표로 쓴다. 시각은 start와 end로 정한다';
    case "cursor_expired":
      return familyOf(name) === "kube" ? "continue는 몇 분만 쓸 수 있고, pick을 준 부름과 주지 않은 부름 사이에 옮겨 쓸 수 없다. continue를 빼고 첫 쪽부터 다시 물어라" : "";
    case "query_too_long":
      return `질의는 UTF-8로 ${familyOf(name) === "metrics" ? METRICS_QUERY_MAX_BYTES : QUERY_MAX_BYTES}바이트까지다. 조건을 줄이거나 여러 번에 나눠 다시 물어라`;
    case "query_too_many_pipes":
      return name === "logs_hits" ? COUNT_WITHOUT_PIPES : `파이프는 하위 질의의 것까지 ${LOG_PIPES_MAX}개까지다. 파이프를 줄여 다시 물어라`;
    case "query_repeat_too_large":
      return `${REPEATS}. n을 줄이거나 .*로 바꿔 다시 물어라`;
    case "query_too_many_count_values":
      return `${COUNT_VALUES}. 나눠서 다시 물어라`;
    case "query_not_allowed":
      return formAdvice(name);
    case "step_too_small":
      return stepAdvice(name);
    case "range_exceeded":
      return rangeAdvice(name, params, now);
    case "too_large":
      // pick은 중계의 답을 받은 뒤에 고르므로 중계의 상한에는 듣지 않는다.
      return familyOf(name) === "kube" ? "limit을 줄이거나 이름으로 하나만 물어라" : NARROW[familyOf(name)];
    case "answer_too_large":
      return NARROW[familyOf(name)];
    default:
      return "";
  }
}

// 48시간 하한은 계속 앞으로 간다. 부름 하나가 구절을 다 세고 모델이 다시 부르는 동안에도 닿지 않을 만큼 띄운다.
const MOVED_MARGIN_MS = 5 * 60_000;

// 정한 구절을 세는 도구에는 질의와 step을 받는 칸이 없으므로 창을 고치는 법만 알린다. window_moved에는 첫 조회의 창을 받는다.
export function phraseAdvice(params: PhraseArgs["window"], key: string, now: number): string {
  if (key === "window_moved") {
    const from = Math.ceil((now - RECENT_MS + MOVED_MARGIN_MS) / 1_000) * 1_000;
    if (Date.parse(params.start ?? "") >= from) return "같은 창으로 다시 물어라";
    const apart = Date.parse(params.end ?? "") <= from ? ". 이 창과는 겹치지 않으니 이 창은 세지 못했다고 적어라" : ". 새 창보다 앞의 줄은 그 수에 들지 않는다";
    return `창이 물을 수 있는 48시간의 맨 앞에 닿아 물을 때마다 움직였다. start가 ${seconds(from)} 이후가 되게 창을 옮겨 다시 물어라${apart}`;
  }
  if (key === "range_exceeded") return adviceFor("logs_hits", params, key, now);
  if (key !== "query_value") return "";
  const problems = valueProblems(params, now);
  return problems.length > 0 ? problems.join(". ") : "start와 end는 2026-01-02T03:04:05Z 꼴이다";
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const NAME = /^[a-z_]{1,40}$/;

export type RelayAnswer = { readonly ok: true; readonly body: Json; readonly text: string } | { readonly ok: false; readonly failure: Failure };

export function readAnswer(status: number, text: string): RelayAnswer {
  const unreadable: RelayAnswer = { ok: false, failure: { code: "answer_unreadable" satisfies LocalFailure, reason: null } };
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return unreadable;
  }
  if (!isObject(body)) return unreadable;
  if (status === 200 && body.ok === true) return { ok: true, body, text };
  const error = body.error;
  if (body.ok !== false || !isObject(error) || typeof error.code !== "string" || !NAME.test(error.code)) return unreadable;
  return { ok: false, failure: { code: error.code, reason: typeof error.reason === "string" && NAME.test(error.reason) ? error.reason : null } };
}

// 끝까지 본 조회: 온전한 답이거나, 커서로 이어 읽은 것이 온전한 답으로 끝난 쪽이다. 이어 읽다가 실패하거나 "대상 없음"을 받으면 나머지는 오지 않은 것이다.
// 커서는 앞 조회의 답에서만 나오므로 뒤에서부터 본다.
export function finishedOf(queries: readonly QueryRecord[]): ReadonlySet<QueryRecord> {
  const finished = new Set<QueryRecord>();
  const cursors = new Set<string>();
  for (const query of [...queries].reverse()) {
    const { outcome, next, cursor } = query;
    if (outcome !== "ok" && !(outcome === "partial" && next !== null && cursors.has(next))) continue;
    finished.add(query);
    if (cursor !== null) cursors.add(cursor);
  }
  return finished;
}

// 줄인 모드의 중계가 숨긴 글이나 묶음의 자리에 두는 표시(src/observation/facts.ts)의 사본. 둘이 갈라지면 test/diagnosis/relay-routes.test.ts가 실패한다.
export const WITHHELD_MARK = "[withheld]";

// 줄인 답에서는 숨긴 묶음의 안쪽을 골라도 표시를 돌려준다. 없는 칸과 같은 null이 되면 "숨겼다"가 "없다"로 읽힌다.
const pickFrom = (value: unknown, path: readonly string[], withheld: boolean): unknown => {
  if (Array.isArray(value)) return value.map((item) => pickFrom(item, path, withheld));
  if (path.length === 0 || (withheld && value === WITHHELD_MARK)) return value;
  return isObject(value) ? pickFrom(value[path[0]!], path.slice(1), withheld) : undefined;
};

export interface Material {
  // 모델에게 넘길 JSON 한 줄. 꺾쇠와 줄바꿈이 없어 자료가 자료 표시를 흉내 내지 못한다.
  readonly text: string;
  readonly partial: boolean;
  readonly next: string | null;
  readonly window: RelayQuery["window"];
  // 온전한 답인데 0건이다.
  readonly empty?: true;
  // 잘린 로그 답이 새 줄부터 온 것이다. 어느 쪽인지 모르면 비운다.
  readonly newest?: true;
  // 줄인 모드의 답이다: 앱과 사람이 쓴 글을 빼고 왔다. 뺀 것이 하나도 없어도 붙는다.
  readonly withheld?: true;
}

// JSON에서 이 글자들은 문자열 안에만 온다. 글자째 이스케이프해도 뜻이 같다.
const escaped = (json: string): string => json.replace(/[<>\u2028\u2029]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
const line = (value: unknown): string => escaped(JSON.stringify(value));
const instant = (value: unknown): value is string => typeof value === "string" && /^[0-9TZ:.+-]{10,40}$/.test(value);

const fieldsOf = (row: unknown): Json => (isObject(row) && isObject(row.fields) ? row.fields : {});

// | stats count()는 맞는 줄이 없어도 값이 0인 한 줄로 온다. 다른 함수와 if가 붙은 count()는 맞는 줄이 있어도 0이고, by가 있으면 묶음의 값이 0일 수 있다.
// 따옴표 속의 | stats count()는 여기 걸리지 않는다: 닫는 따옴표가 뒤에 남는데, 끝까지 받는 글은 이름 하나뿐이다.
const ENDS_IN_COUNT = /\|\s*stats\s+count\(\s*\)\s*(?:(?:as\s+)?(?:[^\s"'`|(),]+|"[^"\\]*"))?\s*$/;
function countsNothing(query: string, rows: readonly unknown[]): boolean {
  const values = Object.values(fieldsOf(rows[0]));
  return ENDS_IN_COUNT.test(query) && rows.length === 1 && values.length > 0 && values.every((value) => value === "0");
}

// 건수의 항목은 합계(total)와 구간마다의 수(values)를 함께 준다. 둘이 어긋나면 어느 쪽이 맞는지 알 수 없다.
const disagrees = (row: unknown): boolean =>
  isObject(row) && row.total !== undefined && !(Array.isArray(row.values) && row.values.every((count) => Number.isSafeInteger(count) && count >= 0) && row.values.reduce((sum: number, count: number) => sum + count, 0) === row.total);

export type LineCount =
  | { readonly ok: true; readonly lines: number; readonly first: string | null; readonly last: string | null; readonly window: { readonly start: string; readonly end: string }; readonly withheld: boolean }
  | { readonly ok: false; readonly key: string };

// 건수의 답에서 줄 수만 읽는다. 건수의 답이 아니거나 끝까지 센 답이 아니면 수를 주지 않는다: 다른 길의 빈 답이나 일부만 센 0은 0건이 아니다.
export function readCount(status: number, text: string): LineCount {
  const read = readAnswer(status, text);
  if (!read.ok) return { ok: false, key: failureKey(read.failure) };
  const { source, untrusted, window, complete, truncated, withheld } = read.body;
  const no = (key: LocalFailure): LineCount => ({ ok: false, key });
  if (!isObject(source) || source.kind !== "logs" || source.view !== "hits") return no("answer_unreadable");
  if (complete !== true || (truncated ?? null) !== null) return no("count_partial");
  const items: readonly unknown[] | null = isObject(untrusted) && Array.isArray(untrusted.items) ? untrusted.items : null;
  if (items === null || !isObject(window) || !instant(window.start) || !instant(window.end)) return no("answer_unreadable");
  let lines = 0;
  const times: string[] = [];
  for (const item of items) {
    if (!isObject(item) || !Number.isSafeInteger(item.total) || (item.total as number) < 0) return no("answer_unreadable");
    if (disagrees(item)) return no("counts_disagree");
    lines += item.total as number;
    const { timestamps } = item;
    if (Array.isArray(timestamps)) times.push(...timestamps.filter((time, at) => instant(time) && (item.values as number[])[at]! > 0));
  }
  times.sort();
  return { ok: true, lines, first: times[0] ?? null, last: times.at(-1) ?? null, window: { start: window.start, end: window.end }, withheld: isObject(withheld) };
}

// VictoriaLogs v1.53.0은 파이프가 없거나 fields가 _time을 남기면 시각의 내림차순으로 자른다(app/vlselect/logsql/logsql.go의 CanReturnLastNResults).
// 다른 파이프가 있으면 줄을 고른 차례를 알 수 없다. 따옴표 속의 |도 파이프로 보아 모르는 쪽으로 둔다.
function isNewestFirst(query: string, reason: unknown, rows: readonly unknown[]): boolean {
  if ((reason !== "rows" && reason !== "bytes") || !/^[^|]+(?:\|\s*(?:fields|keep)\s[^|]*)?$/.test(query)) return false;
  const times = rows.map((row) => Date.parse(String(fieldsOf(row)._time)));
  return times.length > 0 && times.every((time, at) => !Number.isNaN(time) && (at === 0 || time <= times[at - 1]!));
}

// 목록 전체의 항목 수. 이어 읽는 쪽이면 그 쪽부터의 수다.
// 중계는 자기가 자른 쪽의 커서를 버리므로 커서가 없어도 끝이 아닐 수 있다. 온전하다고 한 답의 수만 정확하다.
// API 서버가 적는 남은 수는 어림이고, 셀렉터가 있으면 적지 않는다. 그때는 받은 수가 아랫값이다.
function totalOf(body: Json, items: readonly unknown[]): Total {
  if (body.complete === true) return { count: items.length, known: "exactly" };
  const count = (value: unknown): number | null => (Number.isSafeInteger(value) ? (value as number) : null);
  const received = (isObject(body.truncated) ? count(body.truncated.received) : null) ?? items.length;
  const remaining = isObject(body.object) && isObject(body.object.metadata) ? count(body.object.metadata.remainingItemCount) : null;
  return remaining === null ? { count: received, known: "at_least" } : { count: received + remaining, known: "about" };
}

// 중계의 답을 maxBytes 안에 담는다. 담지 못하면 answer_too_large다.
// - 로그와 지표: 받은 글을 한 글자도 바꾸지 않는다. 중계가 남의 글의 꺾쇠를 이스케이프해 보내므로, 풀어서 다시 적으면 그 보장이 사라진다.
//   보장이 깨진 답은 넘기지 않는다. 크면 줄이지 않고 좁혀 묻게 한다.
// - Kubernetes: 중계가 꺾쇠를 그대로 보내므로 여기서 이스케이프한다. 목록은 여러 쪽이 합쳐져 와서 크다. pick이 있거나 넘칠 때만 풀어서
//   고른 칸과 들어가는 만큼의 앞부분을 다시 적는다. 요약할 목록(brief)은 늘 다시 적고, 넘치면 지금 이상해 보이는 항목을 맨 앞에 둔다(RANKS).
export function toMaterial({ body, text }: { readonly body: Json; readonly text: string }, { pick, params, brief }: Pick<RelayQuery, "pick" | "params" | "brief">, maxBytes: number): { readonly ok: true; readonly material: Material } | { readonly ok: false; readonly code: LocalFailure } {
  const holder = isObject(body.untrusted) ? body.untrusted : isObject(body.object) ? body.object : {};
  const rows: readonly unknown[] | null = Array.isArray(holder.items) ? holder.items : null;
  // 로그 줄 수를 세는 답은 맞는 줄이 없어도 total이 0인 항목으로 올 수 있다.
  const empty = rows !== null && (rows.every((row) => isObject(row) && row.total === 0) || countsNothing(params.query ?? "", rows));
  const newest = rows !== null && isObject(body.truncated) && isNewestFirst(params.query ?? "", body.truncated.reason, rows);
  const withheld = isObject(body.withheld);
  const made = (json: string, partial: boolean, next: string | null): ReturnType<typeof toMaterial> => ({ ok: true, material: { text: json, partial, next, window, ...(empty && !partial ? { empty } : {}), ...(newest ? { newest } : {}), ...(withheld ? { withheld } : {}) } });
  const tooLarge = { ok: false, code: "answer_too_large" } as const;
  const window = isObject(body.window) && instant(body.window.start) && instant(body.window.end) ? { start: body.window.start, end: body.window.end } : null;
  const partial = body.complete !== true;
  if (isObject(body.untrusted)) {
    if (/[<>\r\n]/.test(text)) return { ok: false, code: "answer_unreadable" };
    if (rows !== null && rows.some(disagrees)) return { ok: false, code: "counts_disagree" };
    // 중계는 비밀 꼴이 남은 줄의 내용을 비우고 blocked를 붙이지만 complete는 참으로 둔다.
    const blanked = rows !== null && rows.some((row) => isObject(row) && row.blocked === true);
    return Buffer.byteLength(text) > maxBytes ? tooLarge : made(text, partial || blanked, null);
  }
  const next = typeof body.continue === "string" ? body.continue : null;
  const whole = escaped(text);
  // 0건에는 뺀 칸이 없다.
  const briefed = rows === null || rows.length === 0 ? null : brief;
  if (pick === null && briefed === null && !/[\r\n]/.test(whole) && Buffer.byteLength(whole) <= maxBytes) return made(whole, partial, next);

  const held = isObject(body.object) ? body.object : null;
  const chosen = (item: unknown): unknown => (pick === null ? item : Object.fromEntries(pick.map((path) => [path, pickFrom(item, path.split("."), withheld)])));
  if (held === null || !Array.isArray(held.items)) {
    const json = line({ ...body, object: chosen(held) });
    return Buffer.byteLength(json) > maxBytes ? tooLarge : made(json, partial, next);
  }
  let received: readonly Row[] = held.items.map((item) => (briefed === null ? { item: chosen(item), rank: "fine" } : briefOf(briefed, (at) => pickFrom(item, at.split("."), withheld))));
  const cutOf = (some: readonly Row[], rank: Row["rank"]) => ({ shown: some.filter((row) => row.rank === rank).length, all: received.filter((row) => row.rank === rank).length });
  const noticeOf = (some: readonly Row[], trimmed: boolean) =>
    briefed === null ? {} : { brief: briefNotice({ total: totalOf(body, held.items as readonly unknown[]), continued: params.continue !== undefined, shown: some.length, ...(trimmed ? { cut: { bad: cutOf(some, "bad"), past: cutOf(some, "past") } } : {}) }) };
  const rest = (items: readonly unknown[], trimmed: boolean, notice: object) => ({
    ...notice,
    ...body,
    // 자른 뒤의 커서를 쓰면 잘라 낸 항목을 건너뛴다.
    ...(trimmed ? { complete: false, continue: null, trimmed: { reason: "answer_bytes", shown: items.length, received: received.length } } : {}),
    object: { ...held, items },
  });
  // 아래의 셈은 자를 때의 안내 자리를 미리 뺀다. 다 들어가는 요약에서 그 자리 때문에 항목을 잃지 않게 먼저 본다.
  if (briefed !== null) {
    const all = line(rest(received.map(({ item }) => item), false, noticeOf(received, false)));
    if (Buffer.byteLength(all) <= maxBytes) return made(all, partial, next);
  }
  const empties = Buffer.byteLength(line(rest([], true, noticeOf(received, true))));
  let size = empties;
  let shown = 0;
  const fill = () => {
    size = empties;
    shown = 0;
    while (shown < received.length) {
      size += Buffer.byteLength(line(received[shown]!.item ?? null)) + 1;
      if (size > maxBytes) break;
      shown += 1;
    }
  };
  fill();
  // 차례는 자를 때만 바꾼다. 자른 답에는 커서를 주지 않으므로 바꾼 차례가 다음 쪽을 어긋나게 하지 않는다.
  if (briefed !== null && shown < received.length) {
    received = RANKS.flatMap((rank) => received.filter((row) => row.rank === rank));
    fill();
  }
  // 빈 목록으로 내면 "없다"로 읽힌다.
  if (shown === 0 && (received.length > 0 || size > maxBytes)) return tooLarge;
  const trimmed = shown < received.length;
  const kept = received.slice(0, shown);
  return made(line(rest(kept.map(({ item }) => item), trimmed, noticeOf(kept, trimmed))), partial || trimmed, trimmed ? null : next);
}
