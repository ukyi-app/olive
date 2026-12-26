import { expect, test } from "bun:test";
import { authFile, CODEX_VERSION, codexConfig, codexDirs, credentialFrom, MODEL_CATALOG, OFF_FEATURES, REVIEW_MODEL } from "../../src/reviewer/codex-config.ts";
import { fakeToken } from "./codex-support.ts";

const RELAY = "http://127.0.0.1:8080";
const config = Bun.TOML.parse(codexConfig(codexDirs('/tmp/a "b"'), RELAY)) as any;
const now = Date.UTC(2026, 0, 1);
const seconds = (ms: number) => Math.floor(ms / 1000);

// 끈 것이 꺼졌는지, 오류의 글이 무엇인지 실제 실행 파일로 잰 판이다. codex-measure.ts로 다시 잰 뒤에만 고친다.
test("reviewer Codex 설정: 쓰는 판이 실제로 잰 판이다", () => {
  expect(CODEX_VERSION).toBe("0.180.0");
});

test("reviewer Codex 설정: 모델로 가는 길은 중계 하나이고 다시 시도하지 않는다", () => {
  expect(config.model_provider).toBe("review");
  expect(Object.keys(config.model_providers)).toEqual(["review"]);
  const provider = config.model_providers.review;
  expect(provider).toMatchObject({ base_url: `${RELAY}/backend-api/codex`, requires_openai_auth: true, supports_websockets: false, request_max_retries: 0, stream_max_retries: 0 });
  // 이 이름이면 계정 확인의 답이 모델 요청의 목적지를 바꾼다.
  expect(provider.name.toLowerCase()).not.toBe("openai");
  expect(config.chatgpt_base_url).toBe(`${RELAY}/backend-api`);
  expect(config.features.unbounded_connection_retries).toBe(false);
});

test("reviewer Codex 설정: 도구, 지시 파일, 기록, 원격 측정, 갱신 확인을 끈다", () => {
  expect(Object.keys(config.features).sort()).toEqual([...OFF_FEATURES].sort());
  expect(Object.values(config.features).every((value) => value === false)).toBe(true);
  for (const name of ["shell_tool", "view_image", "apps", "plugins", "hooks", "memories", "multi_agent_v2", "image_generation"]) expect(OFF_FEATURES).toContain(name as never);
  expect(config).toMatchObject({
    approval_policy: "never", sandbox_mode: "read-only", web_search: "disabled", project_doc_max_bytes: 0, project_root_markers: [], check_for_update_on_startup: false,
    history: { persistence: "none" }, analytics: { enabled: false }, feedback: { enabled: false }, otel: { exporter: "none", trace_exporter: "none", metrics_exporter: "none" },
    agents: { enabled: false }, tools: { update_plan: { enabled: false }, experimental_request_user_input: { enabled: false } }, skills: { include_instructions: false, bundled: { enabled: false } },
  });
  expect(config.mcp_servers).toBeUndefined();
  expect(config.notify).toBeUndefined();
});

test("reviewer Codex 설정: 모델 목록은 하나이고 도구를 켜는 칸이 모두 꺼져 있다", () => {
  expect(config.model).toBe(REVIEW_MODEL);
  expect(config.model_catalog_json).toBe('/tmp/a "b"/codex/catalog.json');
  expect(MODEL_CATALOG.models.map(({ slug }) => slug)).toEqual([REVIEW_MODEL]);
  expect(MODEL_CATALOG.models[0]).toMatchObject({ shell_type: "disabled", apply_patch_tool_type: null, tool_mode: "direct", multi_agent_version: "disabled", experimental_supported_tools: [], supports_search_tool: false });
});

test("reviewer Codex 자격: 구독의 access token만 받고, 까닭을 가른다", () => {
  const token = fakeToken({ exp: seconds(now) + 60 });
  expect(credentialFrom({ method: "subscription", token }, now)).toEqual({ accessToken: token, accountId: "acct" });
  for (const [auth, reason] of [
    [{ method: "api_key", token }, "auth_not_subscription"],
    [{ method: "", token }, "auth_not_subscription"],
    [{ method: "subscription", token: "sk-proj-not-a-real-key-0123456789" }, "auth_not_subscription"],
    [{ method: "subscription", token: "" }, "credential_unusable"],
    [{ method: "subscription", token: "at-not-a-real-token-0123456789" }, "credential_unusable"],
    [{ method: "subscription", token: `${token}\n` }, "credential_unusable"],
    [{ method: "subscription", token: "a.b.cccccccccccccccccccc" }, "credential_unusable"],
    [{ method: "subscription", token: fakeToken({ exp: "내일" }) }, "credential_unusable"],
    [{ method: "subscription", token: fakeToken({ "https://api.openai.com/auth": {} }) }, "credential_unusable"],
    [{ method: "subscription", token: fakeToken({ exp: seconds(now) }) }, "credential_expired"],
  ] as const) expect([auth, credentialFrom(auth, now)]).toEqual([auth, reason]);
});

// 조직이 관리하는 요금제면 Codex가 중계에서 관리 설정을 받아 이 실행의 설정과 섞는다.
test("reviewer Codex 자격: 확인한 개인 요금제만 받고, 나머지는 요금제의 낱말만 실은 까닭으로 거절한다", () => {
  const withPlan = (plan: object) => credentialFrom({ method: "subscription", token: fakeToken({ exp: seconds(now) + 60, "https://api.openai.com/auth": { chatgpt_account_id: "acct", ...plan } }) }, now);
  for (const plan of ["plus", "pro"]) expect([plan, withPlan({ chatgpt_plan_type: plan })]).toMatchObject([plan, { accountId: "acct" }]);
  for (const plan of [
    "free", "go", "prolite", "promax", "team", "self_serve_business_prolite", "self_serve_business_usage_based", "business", "ent26", "hc_consumption", "law", "finserv",
    "enterprise_cbp_automation", "enterprise_cbp_usage_based", "enterprise", "hc", "education", "edu", "edu_plus", "edu_pro", "sci", "sci_plus",
  ]) expect(withPlan({ chatgpt_plan_type: plan }) as string).toBe(`plan_unsupported:${plan}`);
  // 아는 이름이 아니면 토큰에 든 글을 옮기지 않는다.
  for (const plan of ["새 요금제", "Plus", "plus ", "", 1, null]) expect([plan, withPlan({ chatgpt_plan_type: plan })]).toEqual([plan, "plan_unsupported:unknown"]);
  expect(withPlan({})).toBe("plan_unsupported:missing");
});

test("reviewer Codex 자격: 자격 파일에 갱신 토큰이 없고, 갱신 서버로 가지 않는 방식으로 적는다", () => {
  const accessToken = fakeToken();
  expect(JSON.parse(authFile({ accessToken, accountId: "acct" }, new Date(now)))).toEqual({
    auth_mode: "chatgptAuthTokens",
    OPENAI_API_KEY: null,
    tokens: { id_token: accessToken, access_token: accessToken, refresh_token: "", account_id: "acct" },
    last_refresh: "2026-01-01T00:00:00.000Z",
  });
});
