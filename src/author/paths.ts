// 바꿀 파일의 경로 규칙: 받지 않는 이름, 보호 경로, 한 트리에 함께 둘 수 없는 이름.
// 저장소는 대소문자를 가리지 않는 파일 시스템(macOS, 윈도우)으로도 받으므로, 거기서 다른 파일이 되는 이름을 막는다.

export const PATH_MAX_BYTES = 512;

export type PathProblem =
  // 상대 경로가 아니거나, 빈 칸·`.`·`..`·역빗금·제어 글자가 있거나, 너무 길다.
  | "path_invalid"
  // 눈에 안 보이는 글자나 NFC가 아닌 글자, 정규화하면 구분자가 되는 글자가 있다.
  | "path_noncanonical"
  // `.git`이거나 파일 시스템이 `.git`으로 여는 이름이다.
  | "path_git_alias"
  // 윈도우가 만들지 못하거나 다른 파일로 여는 이름이다.
  | "path_windows";

// 배정되지 않은 글자(\p{Cn})도 막는다. 읽는 쪽의 유니코드 판이 다르면 정규화가 달라진다.
const UNSEEN = /[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;
const GIT_FOLDER = /^(?:\.git[. ]*(?::.*)?|git~[0-9]+)$/;
const WINDOWS_CHARACTER = /[<>:"|?*]/;
const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/;
// 윈도우의 짧은 이름. CLAUDE~1은 .claude를, AGENTS~1.MD는 AGENTS.md를 가리킬 수 있다.
const WINDOWS_SHORT_NAME = /^[^.]{0,6}~[0-9]+(?:\.[^.]{0,3})?$/;

// 같은 파일로 열릴 수 있는 두 이름은 같은 글이 된다. 대문자를 먼저 거치는 까닭: 소문자만으로는 ß와 SS, 낱말 끝의 ς와 σ가 갈린다.
export const foldPath = (path: string): string => path.normalize("NFKC").toUpperCase().toLowerCase().normalize("NFKC");

const hasDots = (names: readonly string[]) => names.some((name) => name === "." || name === "..");

export function pathProblem(path: string): PathProblem | null {
  const names = path.split("/");
  if (!path.isWellFormed() || Buffer.byteLength(path) > PATH_MAX_BYTES || /[\\\p{Cc}]/u.test(path) || names.includes("") || hasDots(names)) return "path_invalid";
  const compatible = path.normalize("NFKC");
  const compatibleNames = compatible.split("/");
  if (path !== path.normalize("NFC") || UNSEEN.test(path) || compatible.includes("\\") || compatibleNames.length !== names.length || hasDots(compatibleNames)) return "path_noncanonical";
  const folded = foldPath(path).split("/");
  if (folded.some((name) => GIT_FOLDER.test(name))) return "path_git_alias";
  if (WINDOWS_CHARACTER.test(path) || folded.some((name) => /[. ]$/.test(name) || WINDOWS_DEVICE.test(name) || WINDOWS_SHORT_NAME.test(name))) return "path_windows";
  return null;
}

// 어느 저장소든, 어느 깊이든 막는 이름. homelab-bot의 src/change-policy.ts와 같은 목록이고 test/author/fixtures/bot-verdicts.json이 두 판정을 대조한다.
const PROTECTED_FOLDERS = new Set([".github", ".ssh", ".aws", ".gnupg", ".kube", ".docker", ".claude", ".codex"]);
const PROTECTED_FILES = new Set([
  "agents.md", "claude.md", "codeowners", ".gitmodules", ".gitattributes", ".lfsconfig", ".pre-commit-config.yaml",
  ".npmrc", ".pypirc", ".netrc", ".git-credentials", ".dockercfg", "credentials", "credentials.json", "auth.json", "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519", "kubeconfig",
]);
const PROTECTED_FILE_PATTERNS = [/^\.gitleaks/, /^\.env(\.|$)/, /\.(pem|key|p12|pfx|jks|keystore)$/, /^service-account.*\.json$/, /^secrets?\.ya?ml$/];

// extra는 대상 저장소에만 더하는 파일이나 폴더다(예: "tools/ci"). 폴더면 그 아래 전부를 막는다.
// 하나라도 읽을 수 없는 꼴(glob, 끝의 /)이면 null이다. 조용히 무시하면 막으려던 경로가 열린다.
export function protectedPaths(extra: readonly string[]): ((path: string) => boolean) | null {
  if (extra.some((rule) => pathProblem(rule) !== null || /[[\]{}!]/.test(rule))) return null;
  const rules = extra.map(foldPath);
  return (path) => {
    const folded = foldPath(path);
    const names = folded.split("/");
    const file = names.at(-1)!;
    return (
      names.some((name) => PROTECTED_FOLDERS.has(name)) ||
      PROTECTED_FILES.has(file) ||
      PROTECTED_FILE_PATTERNS.some((pattern) => pattern.test(file)) ||
      rules.some((rule) => folded === rule || folded.startsWith(`${rule}/`))
    );
  };
}

// file_directory_conflict: 한 이름이 파일이면서 폴더다. path_collision: 글자는 다른데 같은 파일이나 폴더로 열린다.
export type PlaceProblem = "file_directory_conflict" | "path_collision";

// 한 트리의 파일 경로 전부를 받아, 그 가운데 하나가 다른 것과 부딪히는지 답하는 함수를 돌려준다.
export function placeProblems(paths: Iterable<string>): (path: string) => PlaceProblem | null {
  const first = new Map<string, { readonly name: string; readonly isFile: boolean }>();
  const clashes = new Map<string, PlaceProblem>();
  const keys = new Map<string, string>();
  const keyOf = (name: string): string => {
    const key = keys.get(name) ?? foldPath(name);
    keys.set(name, key);
    return key;
  };
  for (const path of paths) {
    for (const name of prefixes(path)) {
      const isFile = name === path;
      const before = first.get(keyOf(name));
      if (before === undefined) first.set(keyOf(name), { name, isFile });
      else if (before.name !== name) clashes.set(keyOf(name), "path_collision");
      else if (before.isFile !== isFile) clashes.set(keyOf(name), "file_directory_conflict");
    }
  }
  return (path) => {
    for (const name of prefixes(path)) {
      const clash = clashes.get(keyOf(name));
      if (clash !== undefined) return clash;
    }
    return null;
  };
}

function prefixes(path: string): string[] {
  const names = path.split("/");
  return names.map((_, depth) => names.slice(0, depth + 1).join("/"));
}
