// 인자와 환경의 전부, 띄우기 전의 거절, 끝내기. 실제 Claude Code의 경계는 test/reader/measure-claude.ts로 잰다.
import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLAUDE_VERSION as AUTHOR_VERSION } from "../../src/author/claude.ts";
import { LIMITS } from "../../src/diagnosis/limits.ts";
import { CLAUDE_VERSION, readerArgv, type ReaderOptions, runReader } from "../../src/claude/ask.ts";
import { READER_LIMITS } from "../../src/reader/limits.ts";
import { SYSTEM_PROMPT } from "../../src/reader/prompt.ts";
import { SESSION, type Started, type Step } from "../author/fake-claude.ts";
import { answered, apiError, init } from "./lines.ts";

const TOKEN = "sk-ant-oat01-FAKE-not-a-real-token-0123456789";
const RELAY = "http://203.0.113.7:8080";
const root = realpathSync(mkdtempSync(join(tmpdir(), "rc-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let made = 0;

async function run(steps: readonly Step[], change: Partial<ReaderOptions> | ((home: string) => Partial<ReaderOptions>) = {}) {
  const home = join(root, String(made++));
  mkdirSync(home);
  const [bin, script, notes] = ["claude", "script.json", "notes.json"].map((name) => join(home, name)) as [string, string, string];
  writeFileSync(bin, `#!/bin/sh\nexec '${process.execPath}' '${join(import.meta.dir, "../author/fake-claude.ts")}' '${script}' '${notes}' "$@"\n`);
  chmodSync(bin, 0o755);
  writeFileSync(script, JSON.stringify(steps));
  const end = await runReader({
    claudeBin: bin, stateDir: join(home, "state"), auth: { method: "subscription", token: TOKEN }, relayUrl: RELAY, material: "자료",
    limits: { ...READER_LIMITS, graceMs: 300 }, signal: new AbortController().signal, ...(typeof change === "function" ? change(home) : change),
  });
  const launches = existsSync(notes) ? readFileSync(notes, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Started) : [];
  // 한 번만 묻는다.
  expect(launches.length).toBeLessThanOrEqual(1);
  return { home, end, started: launches[0] ?? null };
}
const lines = (events: readonly object[]): Step[] => events.map((line) => ({ line }));
const FINE = lines(answered(SESSION, "답"));
const START = lines([init(SESSION)]);
const stopped = (reason: string) => ({ kind: "stopped", reason, resetsAt: null }) as never;
const alive = (pid: number) => existsSync(`/proc/${pid}`);

test("인자의 전부: 도구, MCP, 스킬, 플러그인, 프로젝트 설정이 꺼진 새 세션에서 한 번 묻는다", () => {
  const plugins = ["agents-md", "privacy", "plugin-authoring", "flag-gate", "flag", "verbs"].map((name) => [`cc-plugin-${name}@builtin`, false]);
  const argv = readerArgv("S");
  const settings = argv[argv.indexOf("--settings") + 1]!;
  expect(JSON.parse(settings)).toEqual({ enabledPlugins: Object.fromEntries(plugins) });
  expect(argv).toEqual([
    "-p", "--model", "claude-sonnet-5-6", "--effort", "medium", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--session-id", "S", "--no-session-persistence",
    "--max-turns", "1", "--tools", "", "--permission-mode", "dontAsk", "--setting-sources", "", "--safe-mode", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
    "--disable-slash-commands", "--include-hook-events", "--settings", settings, "--system-prompt", SYSTEM_PROMPT,
  ]);
});

test("띄우기: 자료는 표준 입력으로만, 자격은 환경 이름 하나로만 가고, 부모의 환경은 넘어가지 않는다", async () => {
  const { home, end, started } = await run(FINE);
  expect(end).toEqual({ kind: "answered", text: "답" });
  const { argv, env, stdin, cwd } = started!;
  const state = join(home, "state");
  expect(argv).toEqual(readerArgv(argv[argv.indexOf("--session-id") + 1]!));
  expect([stdin, cwd]).toEqual(["자료", join(state, "work")]);
  // 셸이 스스로 더하는 이름은 뺀다.
  const { PWD, OLDPWD, SHLVL, _, ...given } = env;
  expect(given).toEqual({
    HOME: join(state, "home"), PATH: "/usr/local/bin:/usr/bin:/bin", LANG: "C.UTF-8", TMPDIR: join(state, "tmp"), CLAUDE_CONFIG_DIR: join(state, "config"),
    CLAUDE_CODE_OAUTH_TOKEN: TOKEN, ANTHROPIC_BASE_URL: RELAY, CLAUDE_CODE_MAX_OUTPUT_TOKENS: "12000", CLAUDE_CODE_MAX_RETRIES: "2",
    CLAUDE_CODE_DISABLE_ATTACHMENTS: "1", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", ENABLE_CLAUDEAI_MCP_SERVERS: "false", ENABLE_TOOL_SEARCH: "false",
    CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK: "1", CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: "1", DISABLE_COMPACT: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: "1", DISABLE_ERROR_REPORTING: "1", DISABLE_FEEDBACK_COMMAND: "1", DISABLE_TELEMETRY: "1", DISABLE_UPDATES: "1",
  });
});

test("상한은 진단의 값이고, 판은 작성 역할이 잰 판과 같다", () => {
  expect(READER_LIMITS).toMatchObject({ totalMs: LIMITS.totalMs, graceMs: LIMITS.graceMs, tokens: LIMITS.tokens, outputTokens: LIMITS.outputTokens });
  expect(CLAUDE_VERSION).toBe(AUTHOR_VERSION);
});

test.each<[string, Partial<ReaderOptions> | ((home: string) => Partial<ReaderOptions>)]>([
  ["auth_not_subscription", { auth: { method: "api_key", token: TOKEN } }],
  ["auth_not_subscription", { auth: { method: "subscription", token: "sk-ant-api03-FAKE-0123456789" } }],
  ["credential_unusable", { auth: { method: "subscription", token: "short" } }],
  ["credential_unusable", { auth: { method: "subscription", token: `${TOKEN}\n` } }],
  ["relay_invalid", { relayUrl: "https://api.anthropic.com" }],
  ["credential_exposed", { material: `글 ${TOKEN}` }],
  // 어림이 입력의 몫(188,000)을 하나 넘는다.
  ["material_too_large", { material: "a".repeat(376_001) }],
  ["cancelled", { signal: AbortSignal.abort() }],
  ["state_dir_failed", (home) => ({ stateDir: home })],
  ["launch_failed", { claudeBin: "/absent/claude" }],
])("띄우기 전에 거절한다: %s", async (reason, change) => {
  const { end, started } = await run(FINE, change);
  expect(end).toEqual(stopped(reason));
  expect(started).toBeNull();
});

test("끝내기: 시간이 다 되면 SIGTERM을, 듣지 않으면 SIGKILL을 보낸다", async () => {
  const limits = { ...READER_LIMITS, totalMs: 1_000, graceMs: 300 };
  for (const hang of ["polite", "stubborn"] as const) {
    const { end, started } = await run([...START, { hang }], { limits });
    expect([hang, end, alive(started!.pid)]).toEqual([hang, stopped("timed_out"), false]);
  }
});

test("끝내기: 도구가 켜진 첫 줄에서 프로세스를 끝내고, 뒤의 정상 답도 받지 않는다", async () => {
  const [, ...rest] = FINE;
  const { end, started } = await run([...lines([init(SESSION, { tools: ["Bash"] })]), ...rest, { hang: "polite" }]);
  expect([end, alive(started!.pid)]).toEqual([stopped("mismatch_tools"), false]);
});

test("끝내기: 취소하면 끝내고 cancelled다", async () => {
  const controller = new AbortController();
  const { end } = await run([...START, { hang: "polite" }], (home) => {
    const timer = setInterval(() => {
      if (!existsSync(join(home, "notes.json"))) return;
      clearInterval(timer);
      controller.abort();
    }, 20);
    return { signal: controller.signal };
  });
  expect(end).toEqual(stopped("cancelled"));
});

test("출력: 줄 하나나 전체가 상한을 넘으면 끝낸다", async () => {
  const flood: Step[] = [...START, { flood: 5_000 }, { hang: "polite" }];
  expect((await run(flood, { limits: { ...READER_LIMITS, lineBytes: 4_000 } })).end).toEqual(stopped("stream_limit"));
  expect((await run(flood, { limits: { ...READER_LIMITS, streamBytes: 4_000 } })).end).toEqual(stopped("stream_limit"));
});

test("출력: 줄의 상한은 글자가 아니라 바이트로 세고, 여러 조각으로 온 줄도 이어서 센다", async () => {
  // 한 글자가 3바이트다. 파이프가 한 번에 나르는 양보다 훨씬 길어 여러 조각으로 온다.
  const text = "가".repeat(340_000);
  expect((await run(lines(answered(SESSION, text)))).end).toEqual({ kind: "answered", text });
  expect((await run(lines(answered(SESSION, "가".repeat(350_000))))).end).toEqual(stopped("stream_limit"));
});

test("출력: 표준 출력을 쥔 자식이 남으면 기다리지 않고, 끝을 보지 못한 답을 받지 않는다", async () => {
  const began = performance.now();
  expect((await run([...FINE, { orphanMs: 8_000 }])).end).toEqual(stopped("invalid_stream"));
  // 이미 읽은 줄이 말한 실패는 그 이름으로 남는다.
  expect((await run([...START, ...lines(apiError(SESSION, "rate_limit", 429)), { orphanMs: 8_000 }, { exit: 1 }])).end).toEqual(stopped("rate_limit"));
  expect(performance.now() - began).toBeLessThan(6_000);
});
