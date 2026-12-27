// 읽기가 Claude Code를 띄울 때 넘기는 것의 전부를 고정값과 견준다. 띄우는 코드(src/claude/ask.ts)는 다른 역할과 함께 쓰므로, 그쪽의 변경이 읽기를 바꾸면 여기서 실패한다.
// 고정값(fixtures/claude-launch.json)은 실행마다 다른 세션, 폴더, 자격만 표시로 바꾼 글자 그대로다. 일부러 바꿀 때는 실제 바이너리로 먼저 다시 재고(measure-claude.ts) 고정값을 손으로 고친다.
import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LIMITS } from "../../src/diagnosis/limits.ts";
import { runReader } from "../../src/reader/claude.ts";
import { READER_LIMITS } from "../../src/reader/limits.ts";
import { materialOf } from "../../src/reader/prompt.ts";
import { SESSION, type Started, TOKEN as TOKEN_MARK } from "../author/fake-claude.ts";
import { answered } from "../claude/lines.ts";
import launch from "./fixtures/claude-launch.json";
import { batch } from "./role-support.ts";

const TOKEN = "sk-ant-oat01-FAKE-not-a-real-token-0123456789";
const home = realpathSync(mkdtempSync(join(tmpdir(), "rl-")));
afterAll(() => rmSync(home, { recursive: true, force: true }));

test("읽기의 인자, 환경, 표준 입력, 작업 폴더는 고정값과 바이트까지 같다", async () => {
  const [bin, script, notes, stateDir] = ["claude", "script.json", "notes.json", "state"].map((name) => join(home, name)) as [string, string, string, string];
  writeFileSync(bin, `#!/bin/sh\nexec '${process.execPath}' '${join(import.meta.dir, "../author/fake-claude.ts")}' '${script}' '${notes}' "$@"\n`);
  chmodSync(bin, 0o755);
  writeFileSync(script, JSON.stringify(answered(SESSION, "답").map((line) => ({ line }))));
  const end = await runReader({
    claudeBin: bin, stateDir, auth: { method: "subscription", token: TOKEN }, relayUrl: "http://203.0.113.7:8080", material: materialOf("summary", batch), limits: READER_LIMITS, signal: new AbortController().signal,
  });
  expect(end).toEqual({ kind: "answered", text: "답" });
  const { argv, env, stdin, cwd } = JSON.parse(readFileSync(notes, "utf8")) as Started;
  // 셸이 스스로 더하는 이름은 뺀다.
  const { PWD, OLDPWD, SHLVL, _, ...given } = env;
  const session = argv[argv.indexOf("--session-id") + 1]!;
  expect(session).toMatch(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  const marked = JSON.stringify({ argv, env: given, stdin, cwd }).replaceAll(session, SESSION).replaceAll(stateDir, "{STATE}").replaceAll(TOKEN, TOKEN_MARK);
  expect(JSON.parse(marked)).toEqual(launch);
});

test("읽기의 상한은 진단의 값이다", () => {
  expect(READER_LIMITS).toMatchObject({ totalMs: LIMITS.totalMs, graceMs: LIMITS.graceMs, tokens: LIMITS.tokens, outputTokens: LIMITS.outputTokens });
});
