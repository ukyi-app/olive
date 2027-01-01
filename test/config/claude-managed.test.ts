import { expect, test } from "bun:test";
import { TURN_END, TURN_START } from "../../src/body/mcp.ts";
import { HOOK_EVENTS } from "../../src/contract/v1/index.ts";
import { ASK_FORGET } from "../../src/supervisor/frontdoor/erase-tool.ts";
import { REQUEST_PUBLICATION } from "../../src/supervisor/frontdoor/publication-tool.ts";
import { REQUEST_REPLY } from "../../src/supervisor/frontdoor/reply-tool.ts";
import { LEARN } from "../../src/supervisor/learned/learn-tool.ts";
import { SEARCH_MEMORY } from "../../src/supervisor/memory/search-memory.ts";
import { TOOL_NAMES } from "../../src/supervisor/scheduler/tools.ts";
import { list, readText } from "../files.ts";

// 본체의 Claude Code 관리 설정(config/claude/, 이미지의 /etc/claude-code). 기대값의 근거는 homelab 설계 문서다:
// P = docs/plans/2026-11-13-olive/. 키 여덟은 supervisor.md §5.1, 허용·거부·MCP 하나는 §5.2, 서버 이름은 §4,
// 관리 훅은 spec.md D-254, 유휴 호출 끄기는 spec.md B-09, auto memory 끄기는 spec.md §9.2(O18), 자체 업데이터 끄기는 D-48.
// 근거 없는 키나 오타 키가 끼어들지 못하게 키 집합을 통째로 고정한다.

const settings = JSON.parse(await readText("config/claude/managed-settings.json")) as Record<string, unknown>;
const mcp = JSON.parse(await readText("config/claude/managed-mcp.json")) as Record<string, unknown>;

const SERVER = "olive";

function keys(value: unknown): string[] {
  expect(typeof value === "object" && value !== null && !Array.isArray(value)).toBe(true);
  return Object.keys(value as object).sort();
}

test("관리 설정: config/claude/에는 이미지가 /etc/claude-code에 두는 두 파일만 있다", async () => {
  expect(await list("config/claude/*")).toEqual(["config/claude/managed-mcp.json", "config/claude/managed-settings.json"]);
});

test("managed-settings: 맨 위 키는 설계가 정한 열한 개뿐이다", () => {
  expect(keys(settings)).toEqual(
    [
      "allowManagedPermissionRulesOnly",
      "allowManagedHooksOnly",
      "permissions",
      "allowedMcpServers",
      "env",
      "hooks",
      "autoMemoryEnabled",
      "promptSuggestionEnabled",
      "awaySummaryEnabled",
      "idleCompaction",
      "autoContinueAtUsageLimit",
    ].sort(),
  );
});

test("managed-settings: 관리 규칙·훅만 쓰고, 유휴 호출·자동 이어가기·auto memory를 끈다", () => {
  expect(settings.allowManagedPermissionRulesOnly).toBe(true);
  expect(settings.allowManagedHooksOnly).toBe(true);
  expect(settings.autoMemoryEnabled).toBe(false);
  expect(settings.promptSuggestionEnabled).toBe(false);
  expect(settings.awaySummaryEnabled).toBe(false);
  expect(settings.idleCompaction).toBe(false);
  expect(settings.autoContinueAtUsageLimit).toBe(false);
});

// 훅의 서버는 managed-mcp의 서버, 도구 이름은 연결기의 상수여야 한다. 갈라지면 훅은 막지 않는 오류로 끝나 답 없는 턴이 조용히 지나간다.
test("managed-settings: 훅은 턴의 시작과 끝을 olive 연결기의 숨은 도구로만 알린다", () => {
  const hook = (tool: string, input: Record<string, string>) => [{ hooks: [{ type: "mcp_tool", server: SERVER, tool, input: { prompt_id: "${prompt_id}", ...input }, timeout: 10 }] }];
  expect(keys(settings.hooks)).toEqual([...HOOK_EVENTS].sort());
  expect(settings.hooks).toEqual({
    UserPromptSubmit: hook(TURN_START, {}),
    Stop: hook(TURN_END, { event: "Stop", stop_hook_active: "${stop_hook_active}" }),
    StopFailure: hook(TURN_END, { event: "StopFailure", error: "${error}" }),
  });
  const { allow } = settings.permissions as { allow: string[] };
  for (const tool of [TURN_START, TURN_END]) expect(allow).not.toContain(`mcp__${SERVER}__${tool}`);
});

test("managed-settings: env는 자체 업데이터 끄기 하나다(D-48)", () => {
  expect(settings.env).toEqual({ DISABLE_AUTOUPDATER: "1" });
});

test("managed-settings: permissions는 허용·거부·묻지 않고 거절·bypass 막기·auto mode 막기 다섯이다", () => {
  const permissions = settings.permissions as Record<string, unknown>;
  expect(keys(permissions)).toEqual(["allow", "deny", "denyInsteadOfPrompting", "disableAutoMode", "disableBypassPermissionsMode"]);
  expect(permissions.denyInsteadOfPrompting).toBe(true);
  // 값은 불리언이 아니라 문자열 "disable"이다(supervisor.md §5.1).
  expect(permissions.disableBypassPermissionsMode).toBe("disable");
  // auto mode는 턴 뒤에 선택 화면을 띄울 수 있고, 그때도 hc 상태는 done이라 다음 입력의 글과 Enter가 그 화면의 선택이 된다.
  expect(permissions.disableAutoMode).toBe("disable");
});

// 허용 목록은 감독에 처리기가 있는 도구 이름에서 만든다. 도구를 더하거나 빼면 이 시험이 관리 설정을 함께 고치게 한다.
test("managed-settings: 허용은 감독이 처리하는 olive MCP 도구의 정확한 이름뿐이다", () => {
  const allow = (settings.permissions as { allow: unknown }).allow;
  expect(Array.isArray(allow)).toBe(true);
  const expected = [REQUEST_REPLY, REQUEST_PUBLICATION, SEARCH_MEMORY, LEARN, ASK_FORGET, ...TOOL_NAMES].map((tool) => `mcp__${SERVER}__${tool}`).sort();
  expect([...(allow as string[])].sort()).toEqual(expected);
  expect(new Set(allow as string[]).size).toBe((allow as string[]).length);
});

test("managed-settings: 거부는 내장 실행·파일·웹·하위 에이전트 도구를 담고, olive 도구와 겹치지 않는다", () => {
  const { allow, deny } = settings.permissions as { allow: string[]; deny: unknown };
  expect(Array.isArray(deny)).toBe(true);
  const denied = deny as string[];
  expect(new Set(denied).size).toBe(denied.length);
  const required = {
    실행: ["Bash", "PowerShell", "Monitor"],
    파일: ["Read", "Glob", "Grep", "Edit", "Write", "MultiEdit", "NotebookEdit"],
    웹: ["WebFetch", "WebSearch"],
    하위_에이전트: ["Agent", "Task"],
  };
  for (const [kind, tools] of Object.entries(required)) {
    for (const tool of tools) expect(denied, `${kind}: ${tool}`).toContain(tool);
  }
  for (const entry of denied) {
    expect(typeof entry).toBe("string");
    expect(entry.startsWith("mcp__")).toBe(false);
    expect(allow).not.toContain(entry);
  }
});

test("managed-mcp: 서버는 olive 하나이고, 고정 절대 경로의 stdio 실행 파일을 인자·환경 없이 띄운다", () => {
  expect(keys(mcp)).toEqual(["mcpServers"]);
  const servers = mcp.mcpServers as Record<string, unknown>;
  expect(keys(servers)).toEqual([SERVER]);
  const server = servers[SERVER] as Record<string, unknown>;
  expect(keys(server)).toEqual(["command", "type"]);
  expect(server.type).toBe("stdio");
  // 본체가 쓸 수 있는 /b 아래나 PATH 검색이 아니라 이미지의 읽기 전용 자리다.
  expect(server.command).toMatch(/^\/opt\/[a-z0-9/-]+$/);
});

test("managed-settings: allowedMcpServers는 managed-mcp의 서버 이름 하나와 같다", () => {
  expect(settings.allowedMcpServers).toEqual(Object.keys(mcp.mcpServers as object).map((serverName) => ({ serverName })));
});
