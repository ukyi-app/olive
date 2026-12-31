// 작성 실행의 샌드박스 설정과 권한 규칙. --settings에 글로 넘긴다. 규칙마다의 까닭과 실측은 claude.md에 있다.
// 함정: 파일 도구(Read, Edit, Write)는 OS 샌드박스 밖에서 돈다. 그래서 숨길 경로를 sandbox.filesystem과 permissions.deny 두 곳에 적는다.
import { join } from "node:path";

export interface SettingsPaths {
  // Claude Code의 CLAUDE_CONFIG_DIR.
  readonly config: string;
  // 이 실행의 TMPDIR.
  readonly tmp: string;
  // 그 밖에 모델의 셸과 파일 도구가 읽거나 고치면 안 되는 경로.
  readonly hidden: readonly string[];
}

// 권한 규칙은 glob이라 경로의 글자가 규칙의 뜻을 바꿀 수 있다. 규칙에 쓰는 경로는 모두 이 검사를 지난다.
export const rulePathOk = (path: string): boolean => /^(?:\/[A-Za-z0-9._-]+)+$/.test(path) && !path.split("/").some((part) => part === "." || part === "..");

function assertRulePaths(paths: readonly string[]): void {
  if (!paths.every(rulePathOk)) throw new Error("path_invalid");
}

// 쓰기의 유일한 허용. Edit 규칙이 Write에도 걸린다. 도구 이름만 허용하면 deny에 없는 모든 경로가 쓰기 대상이 된다.
export function writeRule(workspace: string): string {
  assertRulePaths([workspace]);
  return `Edit(/${workspace}/**)`;
}

// Claude Code가 세션 사이의 말을 받는 소켓의 폴더. allowAllUnixSockets 아래에서는 보이는 소켓에 샌드박스 명령이 붙을 수 있다.
// 이름의 pid는 띄운 뒤에 정해지므로 폴더째 숨긴다. 자리는 TMPDIR로 정해진다: 그보다 앞서는 XDG_RUNTIME_DIR와 CLAUDE_CODE_TMPDIR는 넘기지 않는다.
export const messagingSocketDir = (tmp: string): string => join(tmp, "cc-socks");

// --safe-mode도 Claude Code에 든 플러그인은 끄지 않는다. 판이 올라 다른 이름이 생기면 init의 plugins 검사가 멈춘다.
export const BUILTIN_PLUGINS = [
  "cc-plugin-agents-md@builtin",
  "cc-plugin-plugin-authoring@builtin",
  "cc-plugin-privacy@builtin",
  "cc-plugin-flag-gate@builtin",
  "cc-plugin-flag@builtin",
  "cc-plugin-verbs@builtin",
] as const;

// Claude Code가 샌드박스 명령에게 쓰기 가능으로 붙이는 폴더. 적지 않으면 명령이 작업 폴더 밖인 여기에 쓰고, 쓴 것이 실행 뒤에도 남는다.
// 함정: 막은 폴더 아래의 허용은 듣지 않는다. 작업 폴더와 TMPDIR은 이 폴더들 밖에 둔다.
export const LOOSE_DIRS = ["/home", "/root", "/tmp", "/var", "/opt", "/run", "/mnt"] as const;

// gitNotes가 거짓이면 Claude Code가 저절로 붙이는 git 안내와 커밋 표시 안내를 뺀다. 작업 폴더는 git 저장소가 아니고 커밋은 이 실행의 일이 아니다.
export function authorSettings(paths: SettingsPaths, gitNotes = true): string {
  // join이 '..'을 접으므로 받은 그대로도 본다.
  assertRulePaths([paths.tmp]);
  const hidden = [paths.config, messagingSocketDir(paths.tmp), ...paths.hidden];
  assertRulePaths(hidden);
  return JSON.stringify({
    enabledPlugins: Object.fromEntries(BUILTIN_PLUGINS.map((name) => [name, false])),
    sandbox: {
      enabled: true,
      // 샌드박스를 세우지 못하면 모델에 닿기 전에 끝난다.
      failIfUnavailable: true,
      // 모델이 도구 인자로 샌드박스 밖 실행을 고르지 못한다.
      allowUnsandboxedCommands: false,
      enableWeakerNestedSandbox: false,
      excludedCommands: [],
      // 끄면 유닉스 소켓을 막는 필터를 거는 단계가 Ubuntu의 unpriv_bwrap 제한과 부딪힌다. 대신 숨길 소켓을 filesystem에 적는다.
      network: { allowAllUnixSockets: true },
      filesystem: { denyRead: hidden, denyWrite: [...hidden, ...LOOSE_DIRS] },
    },
    permissions: {
      // 숨길 경로에 적지 않은 작업 폴더 밖의 Read를 이 설정만 막는다.
      blockReadsOutsideWorkingDirectories: true,
      deny: hidden.flatMap((path) => [`Read(/${path}/**)`, `Edit(/${path}/**)`]),
    },
    ...(gitNotes ? {} : { includeGitInstructions: false, attribution: { commit: "", pr: "" } }),
  });
}
