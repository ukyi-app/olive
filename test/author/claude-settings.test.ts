import { expect, test } from "bun:test";
import { authorSettings, writeRule } from "../../src/author/claude-settings.ts";

test("설정 전체: 샌드박스를 강제하고, 숨길 경로를 셸과 파일 도구 양쪽에서 막는다", () => {
  const hidden = ["/state/config", "/state/tmp/cc-socks", "/seed"];
  expect(JSON.parse(authorSettings({ config: "/state/config", tmp: "/state/tmp", hidden: ["/seed"] }))).toEqual({
    enabledPlugins: {
      "cc-plugin-agents-md@builtin": false,
      "cc-plugin-plugin-authoring@builtin": false,
      "cc-plugin-privacy@builtin": false,
      "cc-plugin-flag-gate@builtin": false,
      "cc-plugin-flag@builtin": false,
      "cc-plugin-verbs@builtin": false,
    },
    sandbox: {
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      enableWeakerNestedSandbox: false,
      excludedCommands: [],
      network: { allowAllUnixSockets: true },
      filesystem: { denyRead: hidden, denyWrite: [...hidden, "/home", "/root", "/tmp", "/var", "/opt", "/run", "/mnt"] },
    },
    permissions: {
      blockReadsOutsideWorkingDirectories: true,
      deny: [
        "Read(//state/config/**)", "Edit(//state/config/**)",
        "Read(//state/tmp/cc-socks/**)", "Edit(//state/tmp/cc-socks/**)",
        "Read(//seed/**)", "Edit(//seed/**)",
      ],
    },
  });
});

test("설정의 바이트: 안내를 끄지 않으면 이 글 그대로이고, 끄면 끝에 두 칸만 더해진다", () => {
  const paths = { config: "/s/config", tmp: "/s/tmp", hidden: ["/seed"] };
  const plain =
    '{"enabledPlugins":{"cc-plugin-agents-md@builtin":false,"cc-plugin-plugin-authoring@builtin":false,"cc-plugin-privacy@builtin":false,"cc-plugin-flag-gate@builtin":false,"cc-plugin-flag@builtin":false,"cc-plugin-verbs@builtin":false},' +
    '"sandbox":{"enabled":true,"failIfUnavailable":true,"allowUnsandboxedCommands":false,"enableWeakerNestedSandbox":false,"excludedCommands":[],"network":{"allowAllUnixSockets":true},' +
    '"filesystem":{"denyRead":["/s/config","/s/tmp/cc-socks","/seed"],"denyWrite":["/s/config","/s/tmp/cc-socks","/seed","/home","/root","/tmp","/var","/opt","/run","/mnt"]}},' +
    '"permissions":{"blockReadsOutsideWorkingDirectories":true,"deny":["Read(//s/config/**)","Edit(//s/config/**)","Read(//s/tmp/cc-socks/**)","Edit(//s/tmp/cc-socks/**)","Read(//seed/**)","Edit(//seed/**)"]}}';
  expect([authorSettings(paths), authorSettings(paths, true)]).toEqual([plain, plain]);
  expect(authorSettings(paths, false)).toBe(`${plain.slice(0, -1)},"includeGitInstructions":false,"attribution":{"commit":"","pr":""}}`);
});

test("쓰기 허용은 작업 폴더 아래 하나다", () => {
  expect(writeRule("/work/repo")).toBe("Edit(//work/repo/**)");
});

// 규칙은 glob이라 글자 하나가 규칙을 넓히거나 닫는다.
test("규칙의 뜻을 바꿀 수 있는 경로는 규칙으로 만들지 않는다", () => {
  for (const path of ["", "/", "work", "/work/", "//work", "/work/*", "/work/a)", "/work/a b", "/work/../etc", "/work/./a", "/work/{a,b}", "/work/a\n", "/작업"]) {
    expect(() => writeRule(path), path).toThrow("path_invalid");
    expect(() => authorSettings({ config: path, tmp: "/state/tmp", hidden: [] }), path).toThrow("path_invalid");
    expect(() => authorSettings({ config: "/state/config", tmp: path, hidden: [] }), path).toThrow("path_invalid");
    expect(() => authorSettings({ config: "/state/config", tmp: "/state/tmp", hidden: [path] }), path).toThrow("path_invalid");
  }
});
