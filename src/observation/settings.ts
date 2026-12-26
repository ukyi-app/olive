// 중계의 환경 값. 이름과 꼴의 원천이고, 환경을 실제로 읽는 곳은 진입점(src/main/observation-relay.ts)이다.
import type { RelaySettings } from "./relay.ts";

export const RELAY_EXIT = {
  ok: 0,
  // 환경이 없거나 꼴이 틀렸다. 듣기 전이다.
  settings: 120,
  // 포트를 열지 못했다.
  listen: 121,
} as const;

export const RELAY_ENV = [
  "OLIVE_OBSERVATION_PORT",
  "OLIVE_OBSERVATION_AUTHORITY",
  "OLIVE_OBSERVATION_API_URL",
  "OLIVE_OBSERVATION_TOKEN_FILE",
  "OLIVE_OBSERVATION_CA_FILE",
] as const;

// 로그와 지표를 읽는 vmauth의 http origin. 없으면 그 길만 닫히고 Kubernetes 조회는 그대로 뜬다.
export const LOGS_METRICS_ENV = "OLIVE_OBSERVATION_LOGS_METRICS_URL";

// 앱과 사람이 쓴 글(로그 원문, 메시지)까지 낼지. "on" 한 낱말만 켬이다. 없거나 다른 값이면 거절하지 않고 줄인 모드(facts.ts)로 뜬다: 잘못 적은 값이 글을 여는 길이 되지 않는다.
export const FREE_TEXT_ENV = "OLIVE_OBSERVATION_FREE_TEXT";

// fetch는 이 환경이 있으면 요청을 그 프록시로 보낸다. 토큰이 든 요청의 상대는 API 서버 하나여야 한다.
const PROXY_ENV = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"];
// Bun은 이 환경이 있으면 fetch의 머리를 토큰째 출력에 찍는다.
const VERBOSE_ENV = "BUN_CONFIG_VERBOSE_FETCH";

export type RelayEnv = { readonly ok: true; readonly settings: RelaySettings } | { readonly ok: false; readonly name: string; readonly problem: "missing" | "invalid" };

function isOrigin(value: string, protocol: "https:" | "http:"): boolean {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === protocol && url.origin === value;
}

export function relaySettingsFromEnv(env: Readonly<Record<string, string | undefined>>): RelayEnv {
  for (const name of RELAY_ENV) if ((env[name] ?? "") === "") return { ok: false, name, problem: "missing" };
  const invalid = (name: string): RelayEnv => ({ ok: false, name, problem: "invalid" });
  const [port, authority, apiUrl, tokenFile, caFile] = RELAY_ENV.map((name) => env[name]!) as [string, string, string, string, string];
  if (!/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65_535) return invalid("OLIVE_OBSERVATION_PORT");
  if (!/^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?(?::[1-9][0-9]{0,4})?$/.test(authority)) return invalid("OLIVE_OBSERVATION_AUTHORITY");
  if (!isOrigin(apiUrl, "https:")) return invalid("OLIVE_OBSERVATION_API_URL");
  if (!tokenFile.startsWith("/")) return invalid("OLIVE_OBSERVATION_TOKEN_FILE");
  if (!caFile.startsWith("/")) return invalid("OLIVE_OBSERVATION_CA_FILE");
  const logsMetricsUrl = env[LOGS_METRICS_ENV] ?? "";
  if (logsMetricsUrl !== "" && !isOrigin(logsMetricsUrl, "http:")) return invalid(LOGS_METRICS_ENV);
  for (const name of [...PROXY_ENV, VERBOSE_ENV]) if ((env[name] ?? "") !== "") return invalid(name);
  return { ok: true, settings: { port: Number(port), authority, apiUrl, tokenFile, caFile, ...(logsMetricsUrl === "" ? {} : { logsMetricsUrl }), ...(env[FREE_TEXT_ENV] === "on" ? { freeText: true } : {}) } };
}
