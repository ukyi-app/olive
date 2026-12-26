// 작성 역할 코드(src/author/)의 정적 확인: 프로세스는 SPAWNERS의 자리에서만 띄우고, 신호는 띄운 핸들로만 보내고, 환경을 읽거나 기록을 남기지 않는다.
import { expect, test } from "bun:test";
import { list, readText } from "../files.ts";

// 띄우는 파일마다 띄우는 부름과 신호를 받는 핸들을 나온 차례로 모두 적는다.
const SPAWNERS: Readonly<Record<string, { spawns: string[]; kills: string[] }>> = {
  // 샌드박스 확인, Claude Code.
  "src/author/claude.ts": { spawns: ["Bun.spawn", "Bun.spawn"], kills: ["child", "child"] },
  "src/author/sandbox.ts": { spawns: ["spawn"], kills: ["child"] },
};
const RULES: readonly (readonly [string, RegExp])[] = [
  ["띄우기", /\bBun\.(spawn|spawnSync|\$)|\bchild_process\b|\bworker_threads\b|import\s*\{[^}]*(\$|\bspawn(Sync)?\b)[^}]*\}\s*from\s*["']bun["']/],
  ["번호로 신호", /\bprocess\s*\.\s*kill\b|\bkill\(\s*-/],
  ["환경 읽기", /\bprocess\s*\.\s*env\b|\bBun\.env\b|import\.meta\.env/],
  ["기록", /\bconsole\s*\./],
];
const codeOf = (source: string) => source.split("\n").filter((line) => !line.trimStart().startsWith("//")).join("\n");
const found = (source: string) => RULES.filter(([, pattern]) => pattern.test(codeOf(source))).map(([name]) => name);

test("정적: src/author/에서 프로세스를 띄우는 파일은 sandbox.ts와 claude.ts 둘이고, 번호로 신호를 보내거나 환경을 읽거나 기록하는 코드가 없다", async () => {
  const files = await list("src/author/**/*.ts");
  expect(files).toEqual(expect.arrayContaining(Object.keys(SPAWNERS)));
  for (const file of files) expect([file, found(await readText(file))]).toEqual([file, file in SPAWNERS ? ["띄우기"] : []]);
  for (const [file, expected] of Object.entries(SPAWNERS)) {
    const code = codeOf(await readText(file));
    const all = (pattern: RegExp) => [...code.matchAll(pattern)].map((match) => match[1]!);
    expect([file, { spawns: all(/(?<![\w.])((?:Bun\.)?spawn(?:Sync)?)\(/g), kills: all(/([\w.]+)\.kill\(/g) }]).toEqual([file, expected]);
  }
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
    ["console.error(line);", "기록"],
  ] as const) {
    expect([sample, found(sample)]).toEqual([sample, [rule]]);
  }
  expect(found("// process.env와 Bun.spawn을 쓰지 않는다\nconst a = 1;")).toEqual([]);
});
