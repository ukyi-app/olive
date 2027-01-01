// Claude에 주는 PATH와 자격 환경 이름. 다른 인증 변수(API 키 등)는 OAuth보다 앞설 수 있어 넣지 않는다.
export const CLAUDE_PATH = "/usr/local/bin:/usr/bin:/bin";
export const CREDENTIAL_ENV = "CLAUDE_CODE_OAUTH_TOKEN";

// 세션 ns의 바깥 길인 출구 프록시(CONNECT). 이름은 차트가 본체 컨테이너에 주는 그대로다(homelab session-deployment.yaml의 body env).
// Claude Code는 https_proxy, HTTPS_PROXY, http_proxy, HTTP_PROXY 차례로 처음 있는 값을 쓴다(code.claude.com/docs/en/network-config).
// Claude의 환경은 새로 만들어 다른 꼴이 섞이지 않으므로 이 이름 하나로 된다. NO_PROXY는 넘기지 않는다: 본체 쪽 연결은 경로 유닉스
// 소켓(자격·중계·도구)과 MCP 연결기의 stdio뿐이고, Claude Code는 루프백 WebSocket을 프록시로 보내지 않는다(같은 문서).
export const PROXY_ENV = "HTTPS_PROXY";

// 출구 프록시 값을 읽은 결과. absent는 이름이 없음(Claude에 넘기지 않는다), refused는 꼴이 틀림(본체 init이 81로 끝난다).
// 값은 로그에 남기지 않는다: 틀린 값에는 자격이 들어 있을 수 있다.
export type BodyProxy =
  | { readonly kind: "absent" }
  | { readonly kind: "set"; readonly url: string }
  | { readonly kind: "refused"; readonly problem: "unparsable" | "scheme" | "credentials" | "path" };

// 받는 꼴: http://<호스트>:<포트> 하나(차트의 olive.sessionEgress.proxyURL). 자격(user:pass@)·경로·질의·조각이 있으면 거절한다.
// Claude에는 검사한 그 값을 URL 파서로 다시 맞춘 꼴(http://<호스트>[:<포트>])로 넘긴다.
export function bodyProxyFromEnv(env: Readonly<Record<string, string | undefined>>): BodyProxy {
  const raw = env[PROXY_ENV];
  if (raw === undefined) return { kind: "absent" };
  // 함정: URL 파서는 앞뒤 공백·탭·줄바꿈을 지우고 읽는다. 공백·제어 문자가 든 값은 파싱 전에 거절한다.
  if (!/^[\x21-\x7e]+$/.test(raw) || !URL.canParse(raw)) return { kind: "refused", problem: "unparsable" };
  const url = new URL(raw);
  if (url.protocol !== "http:" || url.hostname === "") return { kind: "refused", problem: "scheme" };
  if (url.username !== "" || url.password !== "" || raw.includes("@")) return { kind: "refused", problem: "credentials" };
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "" || raw.includes("?") || raw.includes("#")) return { kind: "refused", problem: "path" };
  return { kind: "set", url: `${url.protocol}//${url.host}` };
}
