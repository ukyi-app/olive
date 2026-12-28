// 바꿀 파일의 경로 규칙: 받지 않는 이름, 보호 경로, 한 트리에 함께 둘 수 없는 이름.
// 저장소는 대소문자를 가리지 않는 파일 시스템(macOS, 윈도우)으로도 받으므로, 거기서 다른 파일이 되는 이름을 막는다.
import common from "./protected-paths.json";

export const PATH_MAX_BYTES = 512;
// 리눅스의 파일 시스템이 만들 수 있는 이름 하나의 길이(NAME_MAX).
const NAME_MAX_BYTES = 255;

export type PathProblem =
  // 상대 경로가 아니거나, 빈 칸·`.`·`..`·역빗금·제어 글자가 있거나, 전체나 이름 하나가 너무 길다.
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
// 윈도우는 첫 점 앞의 끝 빈칸을 떼고 장치로 연다("NUL .txt"). conin$·conout$는 콘솔의 버퍼다.
const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9]|lpt[0-9]) *(?:\.|$)/;
// 윈도우의 짧은 이름. CLAUDE~1은 .claude를, AGENTS~1.MD는 AGENTS.md를 가리킬 수 있다.
const WINDOWS_SHORT_NAME = /^[^.]{0,6}~[0-9]+(?:\.[^.]{0,3})?$/;

// 같은 파일로 열릴 수 있는 두 이름은 같은 글이 된다. 앞의 두 걸음은 봇의 접기 그대로라, 봇이 같다고 보는 두 이름은 여기서도 늘 같다.
// 대문자를 한 번 더 거치는 까닭: 소문자만으로는 ß와 SS, 낱말 끝의 ς와 σ가 갈린다.
export const foldPath = (path: string): string => path.normalize("NFKC").toLowerCase().toUpperCase().toLowerCase().normalize("NFKC");

const hasDots = (names: readonly string[]) => names.some((name) => name === "." || name === "..");

export function pathProblem(path: string): PathProblem | null {
  const names = path.split("/");
  if (!path.isWellFormed() || Buffer.byteLength(path) > PATH_MAX_BYTES || /[\\\p{Cc}]/u.test(path) || names.includes("") || hasDots(names) || names.some((name) => Buffer.byteLength(name) > NAME_MAX_BYTES)) return "path_invalid";
  const compatible = path.normalize("NFKC");
  const compatibleNames = compatible.split("/");
  if (path !== path.normalize("NFC") || UNSEEN.test(path) || compatible.includes("\\") || compatibleNames.length !== names.length || hasDots(compatibleNames)) return "path_noncanonical";
  const folded = foldPath(path).split("/");
  if (folded.some((name) => GIT_FOLDER.test(name))) return "path_git_alias";
  if (WINDOWS_CHARACTER.test(path) || folded.some((name) => /[. ]$/.test(name) || WINDOWS_DEVICE.test(name) || WINDOWS_SHORT_NAME.test(name))) return "path_windows";
  return null;
}

// 어느 저장소든, 어느 깊이든 막는 이름. homelab-bot의 src/change-policy.ts와 같은 목록이고 test/author/fixtures/bot-verdicts.json이 두 판정을 대조한다.
const PROTECTED_FOLDERS = new Set(common.folders);
const PROTECTED_FILES = new Set(common.files);
const CARD_FILES = new Set(common.card_files);
const PROTECTED_FILE_PATTERNS = common.file_patterns.map((pattern) => new RegExp(pattern));

// 봇이 이름을 접는 법(homelab-bot의 src/change-policy.ts). foldPath보다 덜 접는다.
const botFold = (path: string): string => path.normalize("NFKC").toLowerCase();

// extra는 대상 저장소에만 더하는 파일이나 폴더다(예: "tools/ci"). 폴더면 그 아래 전부를 막는다.
// 하나라도 읽을 수 없는 꼴(glob, 끝의 /)이면 null이다. 조용히 무시하면 막으려던 경로가 열린다.
// cardPaths면 봇이 확인 카드로 물을 것(card_files와 extra)은 막지 않는다. 늘 막는 이름에도 걸리면 막는다.
// 함정: 봇이 보호 경로로 알아보지 못하는 이름을 내보내면 카드 없이 PR이 된다. 그래서 봇의 접기로도 걸리는 이름만 내보낸다.
export function protectedPaths(extra: readonly string[], cardPaths = false): ((path: string) => boolean) | null {
  if (extra.some((rule) => pathProblem(rule) !== null || /[[\]{}!]/.test(rule))) return null;
  const rules = extra.map(foldPath);
  const asksCard = (folded: string) => CARD_FILES.has(folded.split("/").at(-1)!) || rules.some((rule) => folded === rule || folded.startsWith(`${rule}/`));
  return (path) => {
    const folded = foldPath(path);
    const names = folded.split("/");
    const file = names.at(-1)!;
    return (
      names.some((name) => PROTECTED_FOLDERS.has(name)) ||
      PROTECTED_FILES.has(file) ||
      PROTECTED_FILE_PATTERNS.some((pattern) => pattern.test(file)) ||
      (asksCard(folded) && !(cardPaths && asksCard(botFold(path))))
    );
  };
}

// file_directory_conflict: 한 이름이 파일이면서 폴더다. path_collision: 글자는 다른데 같은 파일이나 폴더로 열린다.
export type PlaceProblem = "file_directory_conflict" | "path_collision";

interface Place {
  readonly id: number;
  // 접으면서 생긴 폴더는 진짜 폴더가 아니라 견줄 철자가 없다(null).
  name: string | null;
  readonly isFile: boolean;
  clash: PlaceProblem | null;
}

// 한 트리의 파일 경로 전부를 받아, 그 가운데 하나가 다른 것과 부딪히는지 답하는 함수를 돌려준다.
export function placeProblems(paths: Iterable<string>): (path: string) => PlaceProblem | null {
  // 열쇠는 `윗자리의 id/접은 이름`이다. 앞 경로 전체를 열쇠로 쓰면 깊은 경로에서 열쇠의 길이가 제곱으로 는다.
  const places = new Map<string, Place>();
  for (const path of paths) {
    const names = path.split("/");
    const folded = foldPath(path).split("/");
    // 바뀌지 않은 파일은 pathProblem을 지나지 않아, 접으면 구분자가 생기는 이름(a／b)이 올 수 있다.
    let spelled: (string | null)[] = names;
    if (names.length !== folded.length) {
      spelled = names.flatMap((name) => (foldPath(name).includes("/") ? foldPath(name).split("/").map(() => null) : [name]));
      // a／q/b와 a/q/b는 끝 칸의 철자가 같아도 다른 파일이다.
      spelled[folded.length - 1] = path;
    }
    let parent = 0;
    for (const [depth, key] of folded.entries()) {
      const isFile = depth === folded.length - 1;
      const place = places.get(`${parent}/${key}`) ?? { id: places.size + 1, name: null, isFile, clash: null };
      const name = spelled[depth]!;
      place.name ??= name;
      if (name !== null && place.name !== name) place.clash = "path_collision";
      else if (place.isFile !== isFile) place.clash ??= "file_directory_conflict";
      places.set(`${parent}/${key}`, place);
      parent = place.id;
    }
  }
  return (path) => {
    let parent = 0;
    for (const key of foldPath(path).split("/")) {
      const place = places.get(`${parent}/${key}`);
      if (place === undefined || place.clash !== null) return place?.clash ?? null;
      parent = place.id;
    }
    return null;
  };
}
