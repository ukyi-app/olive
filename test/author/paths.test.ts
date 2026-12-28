// 경로 규칙: 봇의 판정과의 대조, 봇보다 좁힌 이름, 저장소마다 더하는 보호 경로, 한 트리에 함께 둘 수 없는 이름.
import { expect, test } from "bun:test";
import { pathProblem, placeProblems, protectedPaths } from "../../src/author/paths.ts";
import common from "../../src/author/protected-paths.json";
import { REPOSITORY_PROTECTED } from "../../src/supervisor/frontdoor/publication-judge.ts";
import { TARGET_NAMES, TARGETS } from "../../src/author/request.ts";
import { readText } from "../files.ts";

// bot 저장소의 코드를 돌려 얻은 판정이다. 손으로 고치지 않는다(만드는 법은 src/author/bundle.md).
const BOT = JSON.parse(await readText("test/author/fixtures/bot-verdicts.json")) as { paths: { path: string; problem: string | null; protected: boolean }[]; same: { rule: string; path: string }[] };

test("봇이 받는 경로는 받고 봇이 막는 경로는 막는다. 보호 경로의 판정은 같다", () => {
  const isProtected = protectedPaths([])!;
  for (const { path, problem, protected: isBotProtected } of BOT.paths) {
    expect([path, pathProblem(path) !== null]).toEqual([path, problem !== null]);
    expect([path, isProtected(path)]).toEqual([path, isBotProtected]);
  }
});

test("봇이 같다고 보는 두 이름은 보호 규칙에서도 한 트리의 자리에서도 같다", () => {
  expect(BOT.same.length).toBeGreaterThan(0);
  for (const { rule, path } of BOT.same) expect([rule, path, protectedPaths([rule])!(`${path}/a`), placeProblems([rule, path])(path)]).toEqual([rule, path, true, "path_collision"]);
});

test("확인 카드로 물을 것은 모두 봇이 보호 경로로 알아보는 이름이고, 봇이 승인해도 열지 않는 .github가 아니다", async () => {
  // 봇이 알아보지 못하는 이름을 내보내면 카드 없이 PR이 된다. 목록에 더했는데 봇의 판정이 표본에 없으면 여기서 실패한다.
  const seen = (rows: readonly { path: string; protected: boolean }[], fits: (path: string) => boolean) => rows.filter(({ path }) => fits(path)).map(({ protected: isBotProtected }) => isBotProtected);
  expect(common.card_files.length).toBeGreaterThan(0);
  for (const name of common.card_files) {
    const verdicts = seen(BOT.paths, (path) => path.toLowerCase().split("/").at(-1) === name);
    expect([name, verdicts.length > 0, new Set(verdicts)]).toEqual([name, true, new Set([true])]);
  }
  const byRepository = JSON.parse(await readText("test/supervisor/frontdoor/fixtures/bot-protected.json")) as Record<string, { path: string; protected: boolean }[]>;
  for (const target of TARGET_NAMES) for (const rule of REPOSITORY_PROTECTED[target]) {
    const verdicts = seen(byRepository[TARGETS[target].repository]!, (path) => path === rule || path.startsWith(`${rule}/`));
    expect([target, rule, verdicts.length > 0, new Set(verdicts), rule.toLowerCase().split("/").includes(".github")]).toEqual([target, rule, true, new Set([true]), false]);
  }
});

test("카드를 켠 판정은 봇의 판정과 견줘, 카드 파일은 열고 나머지 보호 경로는 막는다", () => {
  const isRefused = protectedPaths([], true)!;
  const opened = BOT.paths.filter(({ path, protected: isBotProtected }) => isBotProtected && !isRefused(path)).map(({ path }) => path);
  expect(opened.length).toBeGreaterThan(0);
  for (const path of opened) expect([path, common.card_files.includes(path.toLowerCase().split("/").at(-1)!)]).toEqual([path, true]);
  expect(isRefused(".claude/CLAUDE.md")).toBe(true);
});

test("저장소에 더한 보호 경로도 카드로 묻는다. 늘 막는 이름이거나 봇의 접기로는 다른 이름이면 켜도 막는다", () => {
  const [off, on] = [protectedPaths(["infra", "tools/ci"])!, protectedPaths(["infra", "tools/ci"], true)!];
  for (const path of ["infra/main.tf", "INFRA/a", "tools/ci/x", "infra/AGENTS.md"]) expect([path, off(path), on(path)]).toEqual([path, true, false]);
  // 봇은 점 없는 ı를 i와 다른 글자로 봐 카드를 띄우지 않는다.
  for (const path of ["infra/.env", "infra/.github/x", "\u0131nfra/x"]) expect([path, off(path), on(path)]).toEqual([path, true, true]);
  expect(protectedPaths(["infra/"], true)).toBeNull();
});

test("받지 않는 이름마다 까닭이 있다", () => {
  const cases: Record<string, readonly string[]> = {
    path_invalid: ["", "/a", "a/", "a//b", ".", "a/../b", "a\\b", "a\tb", "a\x7fb", "a\ud800", "x".repeat(256), "가".repeat(86), `${"x/".repeat(256)}y`],
    path_noncanonical: ["cafe\u0301", "a\u200bb", "a\ufeff", "a\u202eb", "a\u2028b", "a\u2029b", "a\u115fb", "a\u034fb", "a\ue000b", "a\u0378b", "a\uff0fb", "a\uff3cb", "\uff0e\uff0e/a", "a/\u2024"],
    path_git_alias: [".git", "a/.GIT/config", ".git./x", ".git ", ".git::$INDEX_ALLOCATION/x", ".git:x", "git~1/config", "GIT~2", "\uff0egit/config"],
    path_windows: ["a:b", "a?", "a*", "a|b", 'a"b', "<a>", "a.", "a /b", "a\u00a0", "NUL", "PRN", "src/aux.ts", "NUL .txt", "Lpt1 .txt", "CONIN$", "conout$.log", "com1.txt", "COM\u00b9", "CLAUDE~1/x", "AGENTS~1.MD", "GITMOD~1"],
  };
  for (const [reason, paths] of Object.entries(cases)) for (const path of paths) expect([path, pathProblem(path)]).toEqual([path, reason as never]);
  for (const path of [".gitignore", ".github", "git", "a.git", "console.ts", "con a.ts", "conin", "com.ts", "a~b", "notes.txt~", "backup~12345678.sql.gz", "가".repeat(85), `${"x/".repeat(255)}yy`, "문서/첫 글.md", "[id]/page.tsx", "-x"]) expect([path, pathProblem(path)]).toEqual([path, null]);
});

test("대상 저장소에 더한 보호 경로는 그 파일과 그 폴더 아래 전부를 대소문자와 상관없이 막는다", () => {
  const isProtected = protectedPaths(["tools/ci", "platform/olive", "renovate.json"])!;
  for (const path of ["tools/ci", "tools/ci/policy.ts", "TOOLS/CI/a/b", "platform/olive/values.yaml", "renovate.json", ".github/x"]) expect([path, isProtected(path)]).toEqual([path, true]);
  for (const path of ["tools/ci2/x", "tools/x", "a/tools/ci/x", "platform/other", "docs/renovate.json"]) expect([path, isProtected(path)]).toEqual([path, false]);
});

test("읽을 수 없는 보호 규칙은 무시하지 않고 목록 전체를 거절한다", () => {
  for (const rule of ["", "infra/", "/infra", "infra/**", "infra/*.tf", "{a,b}", "[ab]", "!infra", "infra/../x"]) expect([rule, protectedPaths(["tools/ci", rule])]).toEqual([rule, null]);
});

test("한 트리에 함께 둘 수 없는 이름", () => {
  const problem = (path: string, ...others: string[]) => [placeProblems([path, ...others])(path), placeProblems([...others, path])(path)];
  expect(problem("a", "a/b")).toEqual(["file_directory_conflict", "file_directory_conflict"]);
  expect(problem("a/b", "a")).toEqual(["file_directory_conflict", "file_directory_conflict"]);
  for (const [path, other] of [["src/A.ts", "src/a.ts"], ["src/A.ts/x", "src/a.ts"], ["src/LIB", "src/lib/x"], ["Docs/a", "docs/b"], ["stra\u00dfe", "STRASSE"], ["\uff41", "a"], ["\u03bf\u03c2", "\u03bf\u03c3"], ["\u0390", "\u03aa\u0301"]] as const) {
    expect([path, ...problem(path, other)]).toEqual([path, "path_collision", "path_collision"]);
  }
  expect(problem("a/b", "a/c", "ab", "a.b", "b/a")).toEqual([null, null]);
  // 깊은 경로 하나의 비용은 길이를 따라 는다. 앞 경로를 칸마다 새로 만들면 제곱으로 는다.
  const deep = `${"a/".repeat(10_000)}z`;
  const started = performance.now();
  expect(problem(deep)).toEqual([null, null]);
  expect(performance.now() - started).toBeLessThan(500);
  // 다른 자리의 충돌은 이 경로의 것이 아니다.
  expect(problem("src/x", "docs/A", "docs/a")).toEqual([null, null]);
});

test("접으면 구분자가 생기는 이름은 그 칸의 철자만 보지 않고, 봇이 충돌로 보는 짝은 놓치지 않는다", () => {
  const problem = (path: string, ...others: string[]) => [placeProblems([path, ...others])(path), placeProblems([...others, path])(path)];
  for (const [path, other] of [["Docs/c", "Docs/a\uff0fb"], ["A/c", "a\uff0fb"], ["A/c", "A\uff0fb/d"]] as const) expect([path, other, ...problem(path, other)]).toEqual([path, other, null, null]);
  for (const [path, other] of [["a/b", "a\uff0fb"], ["a/q/b", "a\uff0fq/b"], ["docs/c", "Docs/a\uff0fb"], ["a\uff0fq/docs/x", "a\uff0fq/Docs/y"]] as const) {
    expect([path, other, ...problem(path, other)]).toEqual([path, other, "path_collision", "path_collision"]);
  }
  expect(problem("A", "a\uff0fb/c")).toEqual(["file_directory_conflict", "file_directory_conflict"]);
  // 철자를 보지 않는 칸이 먼저 와도 뒤에 온 진짜 두 폴더는 서로 견준다.
  expect(placeProblems(["a\uff0fb", "A/c", "a/d"])("a/d")).toBe("path_collision");
});
