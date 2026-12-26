// 작성 역할 코드(src/author/)의 정적 확인: 프로세스를 띄우는 곳은 sandbox.ts 하나이고, 번호로 신호를 보내지 않고 환경을 읽지 않는다.
import { expect, test } from "bun:test";
import { list, readText } from "../files.ts";

const SPAWNER = "src/author/sandbox.ts";
const RULES: readonly (readonly [string, RegExp])[] = [
  ["띄우기", /\bBun\.(spawn|spawnSync|\$)|\bchild_process\b|\bworker_threads\b|import\s*\{[^}]*(\$|\bspawn(Sync)?\b)[^}]*\}\s*from\s*["']bun["']/],
  ["번호로 신호", /\bprocess\s*\.\s*kill\b|\bkill\(\s*-/],
  ["환경 읽기", /\bprocess\s*\.\s*env\b|\bBun\.env\b|import\.meta\.env/],
];
const found = (source: string) => {
  const code = source.split("\n").filter((line) => !line.trimStart().startsWith("//")).join("\n");
  return RULES.filter(([, pattern]) => pattern.test(code)).map(([name]) => name);
};

test("정적: src/author/에서 프로세스를 띄우는 파일은 sandbox.ts 하나이고, 번호로 신호를 보내거나 환경을 읽는 코드가 없다", async () => {
  const files = await list("src/author/**/*.ts");
  expect(files).toContain(SPAWNER);
  for (const file of files) expect([file, found(await readText(file))]).toEqual([file, file === SPAWNER ? ["띄우기"] : []]);
  // 신호는 띄운 자식의 핸들로만 보낸다.
  expect([...(await readText(SPAWNER)).matchAll(/([\w.]+)\.kill\(/g)].map((match) => match[1])).toEqual(["child"]);
});

test("정적: 위 확인은 일부러 넣은 글을 잡는다", () => {
  for (const [sample, rule] of [
    ['import { execFile } from "node:child_process";', "띄우기"],
    ["Bun.spawn(argv);", "띄우기"],
    ["Bun.spawnSync(argv);", "띄우기"],
    ["await Bun.$`true`;", "띄우기"],
    ['import { $ } from "bun";', "띄우기"],
    ["process.kill(pid);", "번호로 신호"],
    ["kill(-pid);", "번호로 신호"],
    ["const home = process.env.HOME;", "환경 읽기"],
    ["Bun.env.HOME;", "환경 읽기"],
    ["import.meta.env.HOME;", "환경 읽기"],
  ] as const) {
    expect([sample, found(sample)]).toEqual([sample, [rule]]);
  }
  expect(found("// process.env와 Bun.spawn을 쓰지 않는다\nconst a = 1;")).toEqual([]);
});
