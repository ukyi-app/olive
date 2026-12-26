// 경로 규칙: 봇의 판정과의 대조, 봇보다 좁힌 이름, 저장소마다 더하는 보호 경로, 한 트리에 함께 둘 수 없는 이름.
import { expect, test } from "bun:test";
import { pathProblem, placeProblems, protectedPaths } from "../../src/author/paths.ts";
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
