// Claude Code에 주는 인자와 환경의 전부, 그리고 합의한 상한. 하나를 빼거나 더하면 여기서 실패한다.
// 값마다의 까닭은 src/diagnosis/claude.ts와 limits.ts에 있다.
import { expect, test } from "bun:test";
import { claudeArgv, claudeEnv, diagnosisInput, questionInput } from "../../src/diagnosis/claude.ts";
import { LIMITS } from "../../src/diagnosis/limits.ts";
import { SYSTEM_PROMPT } from "../../src/diagnosis/prompt.ts";

test("합의한 상한: 5분, 토큰 200,000, 출력 12,000, 조회 60번", () => {
  expect(LIMITS).toMatchObject({ totalMs: 300_000, tokens: 200_000, outputTokens: 12_000, queries: 60 });
});

test("Claude Code의 인자 전체: 모델과 effort를 고정하고 조회 도구 말고는 닫는다", () => {
  expect(claudeArgv({ connectorBin: "/opt/connector", runDir: "/work/run", relayUrl: "http://203.0.113.7:8080" })).toEqual([
    "-p",
    "--model", "claude-sonnet-5-6",
    "--effort", "medium",
    "--output-format", "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--tools", "",
    "--strict-mcp-config",
    "--mcp-config", '{"mcpServers":{"observation":{"type":"stdio","command":"/opt/connector","args":["/work/run","http://203.0.113.7:8080"],"env":{}}}}',
    "--allowedTools", "mcp__observation__kube_get,mcp__observation__logs_query,mcp__observation__logs_hits,mcp__observation__metrics_query,mcp__observation__metrics_query_range",
    "--permission-mode", "dontAsk",
    "--setting-sources", "",
    "--disable-slash-commands",
    "--no-session-persistence",
    "--system-prompt", SYSTEM_PROMPT,
  ]);
});

test("Claude Code의 환경 전체: 프록시는 있을 때만 더한다", () => {
  const plan = { home: "/work/home", token: "fake-token", proxy: null, limits: LIMITS };
  const env = {
    HOME: "/work/home",
    PATH: "/usr/local/bin:/usr/bin:/bin",
    CLAUDE_CODE_OAUTH_TOKEN: "fake-token",
    DISABLE_AUTOUPDATER: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: "4000",
    CLAUDE_CODE_DISABLE_ATTACHMENTS: "1",
    ENABLE_TOOL_SEARCH: "false",
    DISABLE_COMPACT: "1",
    CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: "1",
    CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: "0",
    MAX_MCP_OUTPUT_TOKENS: "100000",
    CLAUDE_CODE_MCP_ALLOWLIST_ENV: "1",
    CLAUDE_CODE_MCP_STARTUP_WAIT_MS: "30000",
  };
  expect(claudeEnv(plan)).toEqual(env);
  expect(claudeEnv({ ...plan, proxy: "http://203.0.113.9:3128" })).toEqual({ ...env, HTTPS_PROXY: "http://203.0.113.9:3128" });
});

test("질문의 입력: 지금을 UTC와 한국 시간으로 함께 준다. 한국에서 먼저 바뀐 날과 해도 옮긴다", () => {
  const now = new Date("2026-12-31T15:05:59.999Z");
  expect(diagnosisInput("@a 왜 죽나?", now)).toBe('{"now":"2026-12-31T15:05:59.999Z","now_kst":"2027-01-01 00:05","question":"\\u0040a 왜 죽나?"}');
  // 작성 역할의 입력에는 더하지 않는다.
  expect(questionInput("@a 고쳐라", now)).toBe('{"now":"2026-12-31T15:05:59.999Z","question":"\\u0040a 고쳐라"}');
});

test("시스템 지시: 메모의 시각은 한국 시간으로만, 조회의 시각은 UTC로 적게 한다", () => {
  expect(SYSTEM_PROMPT).toContain("시각은 한국 시간(UTC+9)으로만");
  expect(SYSTEM_PROMPT).toContain("UTC를 함께 적지 않는다");
  expect(SYSTEM_PROMPT).toContain("조회의 start, end, time도 도구가 받는 꼴 그대로 UTC로 준다");
});

test("시스템 지시: 로그의 글을 넘기지 않는 클러스터를 첫 답으로 가려 헛부르지 않게 하고, 그것을 실패로 적지 않게 한다", () => {
  const line = (start: string) => SYSTEM_PROMPT.split("\n").find((one) => one.startsWith(`- ${start}`)) ?? "";
  for (const part of ["kube_get의 답을 하나 본 뒤에", "kube_get이 실패했으면 그냥 부른다", "가장 최근에 성공한 kube_get의 답 맨 바깥에 withheld가 있으면", "객체 안에 든 같은 이름은 그 표시가 아니다", "logs_hits로 줄 수를 센다", "log_text_withheld도 같은 뜻이고 고장이나 실패가 아니다", "로그의 글은 보지 않게 되어 있다"]) expect(line("logs_query는"), part).toContain(part);
  // 진짜 실패의 규칙은 그대로다.
  expect(SYSTEM_PROMPT).toContain("조회가 실패하면 그 자리는 보지 못한 것이다");
});

test("시스템 지시: 중계가 내용을 비운 줄은 보지 못한 것으로 읽게 한다", () => {
  expect(SYSTEM_PROMPT).toContain("blocked가 true인 줄은 비밀로 보이는 글이 있어 내용을 비운 줄이다. 줄이 있었다는 것만 알고 내용은 보지 못한 것이다.");
});
