// 본체의 글을 견주는 도구(compare-face.ts)를 폴더로 본다. 앞 판은 지금 소스를 다시 내보내며 한 곳만 바꾼 작은 가짜 판이다:
// 얕은 복제와 이미지의 시험 단계에는 옛 커밋도 git도 없다. 커밋을 푸는 부분은 손으로 돌려 본다.
import { expect, test } from "bun:test";
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { scratch } from "../executor/support.ts";
import { readText, root } from "../files.ts";
import { bypassed, changedLines, compare, DIFFERENT, ENTRIES, SAME, UNCOMPARED, type Version } from "./compare-face.ts";

const NOW: Version = { name: "now", dir: root };

// 지금 판을 그대로 내보내고 config와 mcp에 적은 줄만 덮는다(이름을 적은 export가 export *를 이긴다). 도구가 거치지 않는 파일은 그대로 옮긴다.
function fake(changes: { readonly config?: string; readonly mcp?: string }): Version {
  const dir = scratch("compare-face-");
  mkdirSync(join(dir, "src/body"), { recursive: true });
  for (const file of bypassed(root)) cpSync(join(root, file), join(dir, file));
  for (const name of ["config", "mcp"] as const) {
    const real = JSON.stringify(join(root, `src/body/${name}.ts`));
    writeFileSync(join(dir, `src/body/${name}.ts`), `import * as real from ${real};\nexport * from ${real};\n${changes[name] ?? ""}\n`);
  }
  return { name: "fake", dir };
}

async function run(before: Version, after: Version, ...words: string[]) {
  const lines: string[] = [];
  const code = await compare(before, after, words, (line) => lines.push(line));
  return { code, lines, changed: lines.filter((line) => /^[-+] /.test(line)) };
}

test("본체 견주기: 같은 판이면 인자가 있든 없든 0이고 바뀐 줄이 없다", async () => {
  for (const words of [[], ["search-memory", "reply-start"]]) {
    const { code, changed } = await run(fake({}), NOW, ...words);
    expect([words, code, changed]).toEqual([words, SAME, []]);
  }
});

test("본체 견주기: 지시, 도구의 칸, 나머지 argv 가운데 하나만 달라도 3이고 바뀐 줄을 자르지 않고 낸다", async () => {
  const long = "가".repeat(5000);
  const instruction = fake({ config: `export const claudeArgvFor = (on) => real.claudeArgvFor(on).map((arg, at, all) => (all[at - 1] === "--append-system-prompt" ? arg + "\\n${long}" : arg));` });
  expect(await run(instruction, NOW)).toMatchObject({ code: DIFFERENT, changed: [`- ${long}`] });
  expect(await run(NOW, instruction)).toMatchObject({ code: DIFFERENT, changed: [`+ ${long}`] });

  const argv = fake({ config: 'export const claudeArgvFor = (on) => [...real.claudeArgvFor(on), "--more"];' });
  expect(await run(argv, NOW)).toMatchObject({ code: DIFFERENT, changed: ['- "--more"'] });

  // 찾기 도구가 아닌 도구의 칸 하나.
  const tools = fake({
    mcp: `export const createMcpServer = (deps) => real.createMcpServer({ ...deps, write: (line) => {
      const message = JSON.parse(line);
      message.result.tools.find(({ name }) => name === "cancel_worker").inputSchema.properties["a.b"] = { type: "string" };
      deps.write(JSON.stringify(message));
    } });`,
  });
  expect(await run(tools, NOW)).toMatchObject({ code: DIFFERENT, changed: ['- cancel_worker.inputSchema.properties."a.b".type = "string"'] });
});

test("본체 견주기: 글이 같아도 거치지 않는 진입점 코드가 다르면 3이고 그 파일과 줄을 낸다", async () => {
  const line = "      ...(switches.memory ? { knowledge: true } : {}),";
  const entry = fake({});
  const text = await readText("src/main/body-mcp.ts");
  writeFileSync(join(entry.dir, "src/main/body-mcp.ts"), text.replace("    ...switches,\n", (found) => `${found}${line}\n`));
  const { code, lines, changed } = await run(NOW, entry, "search-memory", "reply-start");
  expect([code, changed]).toEqual([DIFFERENT, [`+ ${line}`]]);
  expect(lines.filter((said) => said.startsWith("## src/")).join()).toStartWith("## src/main/body-mcp.ts: 다름");

  // 한쪽에만 있는 파일.
  const without = fake({});
  rmSync(join(without.dir, "src/body/sweep.ts"));
  const sweep = (await readText("src/body/sweep.ts")).split("\n");
  expect(await run(without, NOW)).toMatchObject({ code: DIFFERENT, changed: sweep.map((each) => `+ ${each}`) });
});

test("본체 견주기: 거치지 않는 파일은 이미지가 짓는 진입점에서 찾고, 인자를 넘기는 파일이 모두 든다", async () => {
  const built = (await readText("images/body/Containerfile")).match(/src\/main\/\S+\.ts/g);
  expect(built?.toSorted()).toEqual(ENTRIES.toSorted());
  expect(bypassed(root)).toEqual(expect.arrayContaining([...ENTRIES, "src/body/init.ts", "src/body/program.ts"]));
});

test("본체 견주기: 임시 폴더를 만들지 못해도 2다", () => {
  const env = { ...process.env, TMPDIR: join(scratch("compare-face-"), "none") };
  const { exitCode } = Bun.spawnSync([process.execPath, join(root, "test/body/compare-face.ts"), "HEAD", "HEAD"], { cwd: root, env, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  expect(exitCode).toBe(UNCOMPARED);
});

test("본체 견주기: 한 판이라도 인자를 받지 않으면 그 판과 낱말을 대고 2로 멈춘다", async () => {
  // 이 인자를 모르는 앞 판. 해석기는 모르는 낱말 자리에 다른 칸의 이름을 댈 수 있다.
  const old = fake({ config: 'export const bodySettingsFromArgv = (argv) => (argv.includes("memos") ? { ok: false, problem: "reading" } : real.bodySettingsFromArgv(argv));' });
  const { code, lines, changed } = await run(old, NOW, "search-memory", "memos", "reply-start");
  expect([code, changed]).toEqual([UNCOMPARED, []]);
  expect(lines[0]).toBe('앞 판 fake: 이 인자를 받지 않는다. "memos"에서 거절했다(해석기가 댄 이름: reading)');
  expect(await run(old, NOW, "search-memory")).toMatchObject({ code: SAME });

  const both = await run(NOW, NOW, "no-such-word");
  expect([both.code, both.lines.filter((line) => line.includes('"no-such-word"')).length]).toEqual([UNCOMPARED, 2]);
});

test("본체 견주기: 불러오지 못한 판과 도구 목록을 내지 않는 판은 2다", async () => {
  expect(await run({ name: "empty", dir: scratch("compare-face-") }, NOW)).toMatchObject({ code: UNCOMPARED, changed: [] });
  const silent = fake({ mcp: "export const createMcpServer = (deps) => ({ handle: async () => deps.write(JSON.stringify({ result: { tools: [] } })) });" });
  expect(await run(silent, NOW)).toMatchObject({ code: UNCOMPARED, changed: [] });
});

test("본체 견주기: 차례만 바뀌거나 되풀이된 수만 다른 줄도 바뀐 줄이다", () => {
  expect(changedLines(["a", "b"], ["b", "a"])).toHaveLength(2);
  expect(changedLines(["a", "a"], ["a"])).toEqual(["- a"]);
  expect(changedLines(["a", "b", "c"], ["a", "x", "c"])).toEqual(["- b", "+ x"]);
});
