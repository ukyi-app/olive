// 리뷰 실행 하나의 Codex 설정, 고정 모델 목록, 인자, 환경, 자격 파일을 고정 값으로만 만든다. 읽거나 띄우지 않는다.
import { join } from "node:path";

// 설정 이름, 이벤트의 꼴, 오류의 글을 이 판에서 쟀다. 바꾸면 다시 잰다(codex.md).
export const CODEX_VERSION = "0.180.0";
export const REVIEW_MODEL = "gpt-6.3-astra";
export const REVIEW_EFFORT = "high";

// 끄는 기능. --strict-config라서 판을 올려 이름이 사라지면 Codex가 뜨지 않는다.
export const OFF_FEATURES = [
  "shell_tool", "unified_exec_tty", "shell_snapshot", "code_mode_host", "sleep_tool", "view_image", "image_generation",
  "standalone_web_search", "browser_use", "browser_use_external", "browser_use_full_cdp_access", "in_app_browser", "computer_use",
  "apps", "plugins", "remote_plugin", "plugin_sharing", "tool_suggest", "skill_mcp_dependency_install", "auth_elicitation", "tool_call_mcp_elicitation",
  "hooks", "goals", "memories", "external_agent_memory_import", "multi_agent_v2", "guardian_approval", "workspace_dependencies", "model_catalog_lookup", "network_proxy",
  "daemon_auto_start", "daemon_updates", "statsig_gates",
  // 켜 두면 재시도 0을 넘어 끊긴 연결을 끝없이 다시 잇는다.
  "unbounded_connection_retries",
] as const;

// 함정: apply_patch, 코드 모드, 하위 에이전트, 비동기 질문 도구는 기능 이름이 아니라 모델 목록의 칸이 켠다.
// 목록을 주지 않으면 실행 파일에 든 목록이나 서버가 준 목록이 그 칸을 정한다.
export const MODEL_CATALOG = {
  models: [
    {
      slug: REVIEW_MODEL,
      display_name: REVIEW_MODEL,
      description: null,
      base_instructions: "You review the material in the user message. You have no tools. Reply with the requested result only.",
      default_reasoning_level: REVIEW_EFFORT,
      supported_reasoning_levels: [{ effort: REVIEW_EFFORT, description: REVIEW_EFFORT }],
      default_reasoning_summary: "none",
      shell_type: "disabled",
      apply_patch_tool_type: null,
      tool_mode: "direct",
      multi_agent_version: "disabled",
      experimental_supported_tools: [] as string[],
      supports_search_tool: false,
      input_modalities: ["text"],
      include_skills_usage_instructions: false,
      include_plugin_usage_instructions: false,
      include_apps_usage_instructions: false,
      // 아래는 이 판에 든 목록의 값이다. 요청의 꼴을 정한다.
      use_responses_lite: true,
      support_verbosity: true,
      default_verbosity: "low",
      truncation_policy: { mode: "tokens", limit: 10_000 },
      context_window: 272_000,
      max_context_window: 272_000,
      visibility: "list",
      supported_in_api: true,
      priority: 1,
    },
  ],
};

export interface CodexDirs {
  readonly home: string;
  readonly codex: string;
  readonly tmp: string;
  // Codex의 작업 폴더. 빈 채로 둔다.
  readonly work: string;
}

export const codexDirs = (stateDir: string): CodexDirs => ({ home: join(stateDir, "home"), codex: join(stateDir, "codex"), tmp: join(stateDir, "tmp"), work: join(stateDir, "work") });
export const catalogPath = (dirs: CodexDirs): string => join(dirs.codex, "catalog.json");
export const configPath = (dirs: CodexDirs): string => join(dirs.codex, "config.toml");
export const authPath = (dirs: CodexDirs): string => join(dirs.codex, "auth.json");

// 오래 생각하는 동안 흐름이 조용할 수 있다. 전체 시간의 상한은 부르는 쪽이 따로 둔다.
const STREAM_IDLE_MS = 300_000;

export function codexConfig(dirs: CodexDirs, relayUrl: string): string {
  const text = (value: string) => JSON.stringify(value);
  return `model = ${text(REVIEW_MODEL)}
model_reasoning_effort = ${text(REVIEW_EFFORT)}
model_provider = "review"
model_catalog_json = ${text(catalogPath(dirs))}
chatgpt_base_url = ${text(`${relayUrl}/backend-api`)}
forced_login_method = "chatgpt"
cli_auth_credentials_store = "file"
approval_policy = "never"
sandbox_mode = "read-only"
web_search = "disabled"
allow_login_shell = false
project_doc_max_bytes = 0
project_root_markers = []
check_for_update_on_startup = false
include_permissions_instructions = false
include_apps_instructions = false
include_collaboration_mode_instructions = false
include_environment_context = false

# 이름을 "OpenAI"로 두면 base_url을 따르지 않고 계정 확인의 답이 정한 주소로 자료를 보낸다.
[model_providers.review]
name = "review"
base_url = ${text(`${relayUrl}/backend-api/codex`)}
wire_api = "responses"
requires_openai_auth = true
supports_websockets = false
request_max_retries = 0
stream_max_retries = 0
stream_idle_timeout_ms = ${STREAM_IDLE_MS}

[history]
persistence = "none"
[analytics]
enabled = false
[feedback]
enabled = false
[otel]
exporter = "none"
trace_exporter = "none"
metrics_exporter = "none"
log_user_prompt = false
[shell_environment_policy]
inherit = "none"
[agents]
enabled = false
[tools.update_plan]
enabled = false
[tools.experimental_request_user_input]
enabled = false
[skills]
include_instructions = false
[skills.bundled]
enabled = false

[features]
${OFF_FEATURES.map((name) => `${name} = false`).join("\n")}
`;
}

// 맡긴 글은 표준 입력으로만 간다(끝의 -).
export const CODEX_ARGV = ["exec", "--json", "--ephemeral", "--skip-git-repo-check", "--ignore-rules", "--strict-config", "--color", "never", "-"] as const;

export function codexEnv(dirs: CodexDirs): Record<string, string> {
  return {
    HOME: dirs.home,
    CODEX_HOME: dirs.codex,
    TMPDIR: dirs.tmp,
    LANG: "C.UTF-8",
    // Codex는 뜰 때 PATH에서 운영체제 정보를 읽는 프로그램을 찾아 띄운다. 이름을 비우면 기본 경로에서 찾으므로 없는 폴더를 준다.
    PATH: "/nonexistent",
    // 명령과 파일 도구가 돌 자리를 없앤다. 도구 이름을 끄는 것과 다른 겹이다.
    CODEX_EXEC_SERVER_URL: "none",
  };
}

export interface Credential {
  readonly accessToken: string;
  readonly accountId: string;
}

// 개인 구독. 이 요금제의 자격으로만 쟀다.
const PLANS: readonly unknown[] = ["plus", "pro"];
// 이 판의 Codex가 아는 나머지 이름(codex-rs/protocol/src/auth.rs의 from_raw_value). 까닭에 실어도 되는 낱말은 이것뿐이다.
const OTHER_PLANS = [
  "free", "go", "prolite", "promax", "team", "self_serve_business_prolite", "self_serve_business_usage_based", "business", "ent26", "hc_consumption", "law", "finserv",
  "enterprise_cbp_automation", "enterprise_cbp_usage_based", "enterprise", "hc", "education", "edu", "edu_plus", "edu_pro", "sci", "sci_plus",
] as const;
export type PlanProblem = `plan_unsupported:${(typeof OTHER_PLANS)[number] | "unknown" | "missing"}`;
export type CredentialProblem = "auth_not_subscription" | "credential_unusable" | "credential_expired" | PlanProblem;

const JWT = /^[\w-]+\.([\w-]+)\.[\w-]{16,}$/;
const ACCOUNT_CLAIM = "https://api.openai.com/auth";
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

// 구독 로그인의 access token만 받는다. usableUntil까지 살아 있지 않으면 받지 않는다: 도는 도중에 끝나면 리뷰를 통째로 버린다.
export function credentialFrom(auth: { readonly method: string; readonly token: string }, usableUntil: number): Credential | CredentialProblem {
  // sk-는 API 키의 머리다. 구독이라고 적고 키를 넣은 설정도 거절한다.
  if (auth.method !== "subscription" || auth.token.startsWith("sk-")) return "auth_not_subscription";
  const payload = JWT.exec(auth.token)?.[1];
  if (payload === undefined) return "credential_unusable";
  let claims: unknown;
  try {
    claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return "credential_unusable";
  }
  const account = isRecord(claims) ? claims[ACCOUNT_CLAIM] : undefined;
  const accountId = isRecord(account) ? account.chatgpt_account_id : undefined;
  if (!isRecord(claims) || typeof claims.exp !== "number" || typeof accountId !== "string" || accountId === "") return "credential_unusable";
  // 조직이 관리하는 요금제면 Codex가 중계에서 관리 설정을 받아 이 실행의 설정과 섞는다. 끈 것이 꺼져 있다고 말할 수 없다.
  const plan = isRecord(account) ? account.chatgpt_plan_type : undefined;
  if (!PLANS.includes(plan)) return `plan_unsupported:${plan === undefined ? "missing" : (OTHER_PLANS.find((name) => name === plan) ?? "unknown")}`;
  return claims.exp * 1000 > usableUntil ? { accessToken: auth.token, accountId } : "credential_expired";
}

// 갱신 토큰을 넣지 않는다. 갱신 토큰은 쓸 때마다 바뀌어서, 버려지는 폴더에서 갱신하면 원래 로그인이 죽는다.
// auth_mode도 바깥이 토큰을 대는 방식으로 적는다: 401을 받아도 갱신 서버로 가지 않는다.
export function authFile({ accessToken, accountId }: Credential, now: Date): string {
  return JSON.stringify({
    auth_mode: "chatgptAuthTokens",
    OPENAI_API_KEY: null,
    tokens: { id_token: accessToken, access_token: accessToken, refresh_token: "", account_id: accountId },
    last_refresh: now.toISOString(),
  });
}
