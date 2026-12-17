import { expect, test } from "bun:test";
import { REQUEST_REPLY } from "../../src/supervisor/frontdoor/reply-tool.ts";
import { TOOL_NAMES } from "../../src/supervisor/scheduler/tools.ts";
import { list, readText } from "../files.ts";

// 본체의 Claude Code 관리 설정(config/claude/, 이미지의 /etc/claude-code). 기대값의 근거는 homelab 설계 문서다:
// P = docs/plans/2026-11-13-olive/. 키 여덟은 supervisor.md §5.1, 허용·거부·MCP 하나는 §5.2, 서버 이름은 §4,
// 유휴 호출 끄기는 spec.md B-09, auto memory 끄기는 spec.md §9.2(O18), 자체 업데이터 끄기는 D-48.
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

test("managed-settings: 맨 위 키는 설계가 정한 열 개뿐이다", () => {
  expect(keys(settings)).toEqual(
    [
      "allowManagedPermissionRulesOnly",
      "allowManagedHooksOnly",
      "permissions",
      "allowedMcpServers",
      "env",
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

test("managed-settings: env는 자체 업데이터 끄기 하나다(D-48)", () => {
  expect(settings.env).toEqual({ DISABLE_AUTOUPDATER: "1" });
});

test("managed-settings: permissions는 허용·거부·묻지 않고 거절·bypass 막기 넷이다", () => {
  const permissions = settings.permissions as Record<string, unknown>;
  expect(keys(permissions)).toEqual(["allow", "deny", "denyInsteadOfPrompting", "disableBypassPermissionsMode"]);
  expect(permissions.denyInsteadOfPrompting).toBe(true);
  // 값은 불리언이 아니라 문자열 "disable"이다(supervisor.md §5.1).
  expect(permissions.disableBypassPermissionsMode).toBe("disable");
});

// 허용 목록은 감독에 처리기가 있는 도구 이름에서 만든다. 도구를 더하거나 빼면 이 시험이 관리 설정을 함께 고치게 한다.
test("managed-settings: 허용은 감독이 처리하는 olive MCP 도구의 정확한 이름뿐이다", () => {
  const allow = (settings.permissions as { allow: unknown }).allow;
  expect(Array.isArray(allow)).toBe(true);
  const expected = [REQUEST_REPLY, ...TOOL_NAMES].map((tool) => `mcp__${SERVER}__${tool}`).sort();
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
