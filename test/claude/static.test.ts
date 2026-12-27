// 도구 없는 Claude 실행 틀(src/claude/)의 정적 확인: 프로세스는 ask.ts 한 자리에서만 띄우고, 신호는 띄운 핸들로만 보내고, 환경을 읽거나 기록을 남기거나 네트워크에 닿지 않는다.
import { expect, test } from "bun:test";
import { list, readText } from "../files.ts";

const codeOf = (source: string) => source.split("\n").filter((line) => !line.trimStart().startsWith("//")).join("\n");
const REACH = /\bnode:[\w/]+|\bfrom "bun"|\bBun\.[\w$]+|\bprocess\b|\bimport\.meta\b|\bconsole\b|\bfetch\(|\bkill\(/g;

test("정적: src/claude/에서 바깥에 닿는 코드는 ask.ts뿐이고, 닿는 것은 새 폴더와 띄우기 하나와 그 자식에게 보내는 신호 둘이다", async () => {
  const files = await list("src/claude/**/*.ts");
  expect(files).toContain("src/claude/ask.ts");
  for (const file of files) {
    const found = [...codeOf(await readText(file)).matchAll(REACH)].map(([match]) => match).sort();
    expect([file, found]).toEqual([file, file === "src/claude/ask.ts" ? ["Bun.Subprocess", "Bun.sleep", "Bun.spawn", "kill(", "kill(", "node:fs", "node:path"] : []]);
  }
  const code = codeOf(await readText("src/claude/ask.ts"));
  expect([...code.matchAll(/([\w.]+)\.kill\(/g)].map((match) => match[1])).toEqual(["child", "child"]);
  expect(code).toContain('import { mkdirSync } from "node:fs";');
});
