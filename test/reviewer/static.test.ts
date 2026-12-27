// 리뷰 역할 코드(src/reviewer/)의 정적 확인: 프로세스는 실행 틀(src/claude/ask.ts)만 띄운다. 이 폴더에는 띄우기, 신호, 환경 읽기, 기록, 네트워크가 없다.
import { expect, test } from "bun:test";
import { list, readText } from "../files.ts";

const RULES: readonly (readonly [string, RegExp])[] = [
  ["띄우기", /\bBun\.(spawn|spawnSync|\$)|\bchild_process\b|\bworker_threads\b|from\s*["']bun["']/],
  ["신호", /\bkill\s*\(/],
  ["환경과 프로세스", /\bprocess\s*\.|\bBun\.env\b|import\.meta\.env/],
  ["기록", /\bconsole\s*\./],
  ["네트워크", /\bfetch\(/],
];
const codeOf = (source: string) => source.split("\n").filter((line) => !line.trimStart().startsWith("//")).join("\n");
const found = (source: string) => RULES.filter(([, pattern]) => pattern.test(codeOf(source))).map(([name]) => name);

test("정적: src/reviewer/에는 프로세스를 띄우거나, 신호를 보내거나, 환경을 읽거나, 기록하거나, 네트워크를 부르는 코드가 없다", async () => {
  const files = await list("src/reviewer/**/*.ts");
  expect(files).toEqual(expect.arrayContaining(["src/reviewer/claude.ts", "src/reviewer/run.ts", "src/reviewer/pull-run.ts"]));
  for (const file of files) expect([file, found(await readText(file))]).toEqual([file, []]);
});

test("정적: 위 확인은 일부러 넣은 글을 잡는다", () => {
  for (const [sample, rule] of [
    ['import { execFile } from "node:child_process";', "띄우기"],
    ['import { Worker } from "node:worker_threads";', "띄우기"],
    ["Bun.spawn(argv);", "띄우기"],
    ["Bun.spawnSync(argv);", "띄우기"],
    ["await Bun.$`true`;", "띄우기"],
    ['import { $ } from "bun";', "띄우기"],
    ["child.kill();", "신호"],
    ["const home = process.env.HOME;", "환경과 프로세스"],
    ["Bun.env.HOME;", "환경과 프로세스"],
    ["import.meta.env.HOME;", "환경과 프로세스"],
    ["console.error(line);", "기록"],
    ["await fetch(url);", "네트워크"],
  ] as const) {
    expect([sample, found(sample)]).toEqual([sample, [rule]]);
  }
  expect(found("// process.env와 Bun.spawn을 쓰지 않는다\nconst a = 1;")).toEqual([]);
});
