// 인자와 환경의 전부, 띄우기 전의 거절, 끝내기, 자격이 남지 않는 것. 실제 Claude Code의 경계는 measure-claude.ts로 잰다.
import { afterAll, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AUTHOR_LIMITS, type AuthorEnd, type AuthorOptions, authorArgv, authorEnv, FORBIDDEN_FLAGS, imageProblems, runAuthor } from "../../src/author/claude.ts";
import { authorSettings } from "../../src/author/claude-settings.ts";
import { OUTPUT_SCHEMA } from "../../src/author/claude-stream.ts";
import { AUTHOR_MODEL } from "../../src/author/model.ts";
import { SESSION, type Started, type Step, TOKEN as TOKEN_MARK } from "./fake-claude.ts";
import { calls, init, OUTPUT, result } from "./stream-events.ts";

const TOKEN = "sk-ant-oat01-FAKE-not-a-real-token-0123456789";
const RELAY = "http://203.0.113.7:8080";
const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const program = (path: string, body: string) => {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
};
// 샌드박스 도구가 다 있는 이미지 하나. 도구는 이름뿐이고, bwrap은 부르면 성공한다.
function image() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ac-")));
  roots.push(root);
  for (const dir of ["usr/bin", "work", "s", "seed"]) mkdirSync(join(root, dir), { recursive: true });
  for (const tool of ["bwrap", "socat", "git", "bash"]) program(join(root, "usr/bin", tool), "exit 0");
  return { root, bin: join(root, "claude"), script: join(root, "script.json"), notes: join(root, "notes.json"), work: join(root, "work"), state: join(root, "s"), seed: join(root, "seed") };
}
type Image = ReturnType<typeof image>;
type Change = Partial<AuthorOptions> | ((at: Image) => Partial<AuthorOptions>);

async function run(steps: readonly Step[], change: Change = {}, prepare: (at: Image) => void = () => {}) {
  const at = image();
  program(at.bin, `exec '${process.execPath}' '${join(import.meta.dir, "fake-claude.ts")}' '${at.script}' '${at.notes}' "$@"`);
  writeFileSync(at.script, JSON.stringify(steps));
  prepare(at);
  const end = await runAuthor({
    claudeBin: at.bin,
    workspace: at.work,
    stateDir: at.state,
    hidden: [at.seed],
    auth: { method: "subscription", token: TOKEN },
    relayUrl: RELAY,
    prompt: { instruction: "고정 지시", request: "부탁 @/etc/hostname", now: new Date("2026-01-02T03:04:05Z") },
    limits: AUTHOR_LIMITS,
    signal: new AbortController().signal,
    stopTokens: null,
    gitNotes: true,
    root: at.root,
    ...(typeof change === "function" ? change(at) : change),
  });
  const launches = existsSync(at.notes) ? readFileSync(at.notes, "utf8").trim().split("\n") : [];
  expect(launches.length).toBeLessThanOrEqual(1);
  const started = launches[0] === undefined ? null : (JSON.parse(launches[0]) as Started);
  return { at, end, started };
}
const line = (event: object): Step => ({ line: event });
const START = line(init(SESSION));
const FINE = [START, line(calls(SESSION, "Bash")), line(result(SESSION))];
const alive = (pid: number) => existsSync(`/proc/${pid}`);
// 파일이 생기면 취소한다.
function abortWhen(path: string): AbortSignal {
  const controller = new AbortController();
  const timer = setInterval(() => {
    if (!existsSync(path)) return;
    clearInterval(timer);
    controller.abort();
  }, 20);
  return controller.signal;
}

const ARGV = (workspace: string, session: string, settings: string) => [
  "-p",
  "--model", AUTHOR_MODEL,
  "--output-format", "stream-json",
  "--verbose",
  "--json-schema", JSON.stringify(OUTPUT_SCHEMA),
  "--session-id", session,
  "--no-session-persistence",
  "--tools", "Bash,Read,Edit,Write",
  "--allowedTools", "Bash", "Read", `Edit(/${workspace}/**)`,
  "--permission-mode", "default",
  "--setting-sources", "user",
  "--safe-mode",
  "--strict-mcp-config",
  "--mcp-config", '{"mcpServers":{}}',
  "--disable-slash-commands",
  "--include-hook-events",
  "--settings", settings,
];
test("Claude Code의 인자 전체: 도구 넷, 작업 폴더 안의 쓰기, 묻는 권한 방식", () => {
  const sessionId = "11111111-1111-4111-8111-111111111111";
  expect(authorArgv({ workspace: "/work/repo", sessionId, settings: "{}" })).toEqual(ARGV("/work/repo", sessionId, "{}"));
});

test("금지 플래그가 끼어들면 인자를 만들지 않는다", () => {
  for (const flag of ["--dangerously-skip-permissions", "--add-dir", "--resume", "--continue", "--fallback-model", "--plugin-dir", "--append-system-prompt", "--debug"]) {
    expect(FORBIDDEN_FLAGS.has(flag), flag).toBe(true);
    expect(() => authorArgv({ workspace: "/work", sessionId: "x", settings: flag }), flag).toThrow("flag_forbidden");
  }
});

test("Claude Code의 환경 전체: 도구의 환경에서 자격을 지우고, 모델로 가는 길은 하나다", () => {
  expect(authorEnv({ home: "/s/home", config: "/s/config", tmp: "/s/tmp", token: TOKEN, relayUrl: RELAY })).toEqual({
    HOME: "/s/home",
    PATH: "/usr/local/bin:/usr/bin:/bin",
    LANG: "C.UTF-8",
    TMPDIR: "/s/tmp",
    CLAUDE_CONFIG_DIR: "/s/config",
    CLAUDE_CODE_OAUTH_TOKEN: TOKEN,
    ANTHROPIC_BASE_URL: "http://203.0.113.7:8080",
    CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1",
    CLAUDE_CODE_DISABLE_ATTACHMENTS: "1",
    CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
    CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK: "1",
    ENABLE_CLAUDEAI_MCP_SERVERS: "false",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: "1",
    DISABLE_ERROR_REPORTING: "1",
    DISABLE_FEEDBACK_COMMAND: "1",
    DISABLE_TELEMETRY: "1",
    DISABLE_UPDATES: "1",
  });
});

test("합의한 상한: 30분, 줄 1MiB, 전체 16MiB", () => {
  expect(AUTHOR_LIMITS).toEqual({ totalMs: 1_800_000, graceMs: 3_000, lineBytes: 1_048_576, outputBytes: 16_777_216 });
});

test("작업 폴더에서 한 번 띄워 끝을 준다. 맡긴 글은 표준 입력으로만 간다", async () => {
  const { at, end, started } = await run(FINE);
  expect(end).toEqual({ kind: "finished", output: OUTPUT as never });
  expect(started!.cwd).toBe(at.work);
  expect(started!.stdin).toStartWith("고정 지시\n");
  // @경로가 파일로 읽히지 않는 꼴이다.
  expect(started!.stdin).not.toContain("@/etc/hostname");
  expect(started!.stdin).toContain("부탁");
  const dirs = { config: join(at.state, "config"), tmp: join(at.state, "tmp") };
  const session = started!.argv[started!.argv.indexOf("--session-id") + 1]!;
  expect(session).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  expect(started!.argv).toEqual(ARGV(at.work, session, authorSettings({ ...dirs, hidden: [at.seed] })));
  const { PWD: _, SHLVL: __, _: ___, ...env } = started!.env;
  expect(env).toEqual(authorEnv({ home: join(at.state, "home"), ...dirs, token: TOKEN, relayUrl: RELAY }));
  expect(readdirSync(at.state).sort().map((name) => [name, statSync(join(at.state, name)).mode & 0o777])).toEqual([["config", 0o700], ["home", 0o700], ["tmp", 0o700]]);
});

test("토큰 상한과 git 안내를 끈 것은 서로 기대지 않는다: 상한은 Claude Code에 넘기는 것을 바꾸지 않고, 안내는 설정만 바꾼다", async () => {
  const seen = async (change: Partial<AuthorOptions>) => {
    const { at, started } = await run(FINE, change);
    const { argv, env: { PWD: _, SHLVL: __, _: ___, ...env }, stdin } = started!;
    const plain = (value: unknown) => JSON.stringify(value).replaceAll(at.root, "ROOT").replaceAll(argv[argv.indexOf("--session-id") + 1]!, "SESSION");
    const paths = { config: join(at.state, "config"), tmp: join(at.state, "tmp"), hidden: [at.seed] };
    return { rest: plain([argv.slice(0, -1), env, stdin]), settings: argv.at(-1), noted: authorSettings(paths), bare: authorSettings(paths, false) };
  };
  const plain = await seen({});
  expect(plain.settings).toBe(plain.noted);
  const capped = await seen({ stopTokens: 1 });
  expect([capped.rest, capped.settings]).toEqual([plain.rest, capped.noted]);
  const bare = await seen({ gitNotes: false });
  expect([bare.rest, bare.settings]).toEqual([plain.rest, bare.bare]);
});

const auth = (method: string, token = TOKEN) => ({ auth: { method, token } });
const rejects: readonly [string, string, Change, ((at: Image) => void)?][] = [
  ["API 키 방식", "auth_not_subscription", auth("api_key")],
  ["다른 제공자(bedrock)", "auth_not_subscription", auth("bedrock")],
  ["다른 제공자(vertex)", "auth_not_subscription", auth("vertex")],
  ["적지 않은 방식", "auth_not_subscription", auth("")],
  ["구독이라고 적은 API 키", "auth_not_subscription", auth("subscription", "sk-ant-api03-FAKE-not-a-real-key-0123456789")],
  ["빈 자격", "credential_unusable", auth("subscription", "")],
  ["줄바꿈이 든 자격", "credential_unusable", auth("subscription", `${TOKEN}\n`)],
  ["중계가 https", "relay_invalid", { relayUrl: "https://203.0.113.7:8080" }],
  ["중계가 이름", "relay_invalid", { relayUrl: "http://relay:8080" }],
  ["상대 경로의 프로그램", "path_invalid", { claudeBin: "claude" }],
  ["작업 폴더가 없다", "path_invalid", (at) => ({ workspace: join(at.root, "none") })],
  ["작업 폴더가 심링크", "path_invalid", (at) => ({ workspace: join(at.root, "link") }), (at) => symlinkSync(at.work, join(at.root, "link"))],
  ["숨길 경로가 심링크", "path_invalid", (at) => ({ hidden: [join(at.root, "link")] }), (at) => symlinkSync(at.seed, join(at.root, "link"))],
  ["숨길 경로가 작업 폴더 안", "path_invalid", (at) => ({ hidden: [join(at.work, "in")] }), (at) => mkdirSync(join(at.work, "in"))],
  ["숨길 경로가 작업 폴더의 위", "path_invalid", (at) => ({ hidden: [at.root] })],
  ["실행 폴더가 작업 폴더 안", "path_invalid", (at) => ({ stateDir: join(at.work, "s") }), (at) => mkdirSync(join(at.work, "s"))],
  ["작업 폴더가 샌드박스가 여는 폴더 아래", "path_invalid", (at) => ({ workspace: join(at.root, "tmp/w") }), (at) => mkdirSync(join(at.root, "tmp/w"), { recursive: true })],
  ["실행 폴더가 샌드박스가 여는 폴더 아래", "path_invalid", (at) => ({ stateDir: join(at.root, "var/s") }), (at) => mkdirSync(join(at.root, "var/s"), { recursive: true })],
  ["샌드박스의 소켓이 들어가지 않게 긴 실행 폴더", "path_invalid", (at) => ({ stateDir: join(at.root, "s".repeat(71 - at.root.length - 1)) }), (at) => mkdirSync(join(at.root, "s".repeat(71 - at.root.length - 1)))],
  ["bwrap 없음", "image_unfit", {}, (at) => rmSync(join(at.root, "usr/bin/bwrap"))],
  ["socat 없음", "image_unfit", {}, (at) => rmSync(join(at.root, "usr/bin/socat"))],
  ["bash 없음", "image_unfit", {}, (at) => rmSync(join(at.root, "usr/bin/bash"))],
  ["관리 설정이 있다", "image_unfit", {}, (at) => mkdirSync(join(at.root, "etc/claude-code"), { recursive: true })],
  ["샌드박스를 세우지 못하는 커널", "sandbox_unusable", {}, (at) => program(join(at.root, "usr/bin/bwrap"), "exit 1")],
  ["실행할 수 없는 bwrap", "sandbox_unusable", {}, (at) => chmodSync(join(at.root, "usr/bin/bwrap"), 0o644)],
  ["앞 실행이 남긴 설정 폴더", "state_dir_failed", {}, (at) => mkdirSync(join(at.state, "config"))],
  ["맡긴 글에 자격", "credential_exposed", { prompt: { instruction: "x", request: TOKEN, now: new Date() } }],
];
for (const [name, reason, change, prepare] of rejects) {
  test(`띄우지 않는다: ${name}`, async () => {
    const { end, started } = await run(FINE, change, prepare);
    expect([end, started]).toEqual([{ kind: "not_started", reason } as AuthorEnd, null]);
  });
}

test("띄우지 않는다: 이미 취소됐으면 샌드박스 확인도 돌리지 않고 폴더도 만들지 않는다", async () => {
  const { at, end, started } = await run(FINE, { signal: AbortSignal.abort() }, ({ root }) => program(join(root, "usr/bin/bwrap"), `echo ran > '${root}/probe'`));
  expect([end, started]).toEqual([{ kind: "not_started", reason: "cancelled" }, null]);
  expect([existsSync(join(at.root, "probe")), readdirSync(at.state)]).toEqual([false, []]);
});

test("띄우지 않는다: 샌드박스 확인 중에 취소되면 확인을 끝내고 폴더를 만들지 않는다", async () => {
  const began = Date.now();
  // 확인이 스스로 끝나면 0이다: 취소를 보지 않으면 그대로 Claude Code를 띄운다.
  const { at, end, started } = await run(FINE, (at) => ({ signal: abortWhen(join(at.root, "probe")) }), ({ root }) => program(join(root, "usr/bin/bwrap"), `echo $$ > '${root}/pid'; mv '${root}/pid' '${root}/probe'; exec /usr/bin/sleep 3`));
  expect([end, started]).toEqual([{ kind: "not_started", reason: "cancelled" }, null]);
  expect(Date.now() - began).toBeLessThan(2_500);
  expect([alive(Number(readFileSync(join(at.root, "probe"), "utf8"))), readdirSync(at.state)]).toEqual([false, []]);
});

test("띄우지 않는다: 프로그램이 없다", async () => {
  const { end } = await run([], (at) => ({ claudeBin: join(at.root, "none") }));
  expect(end).toEqual({ kind: "not_started", reason: "launch_failed" });
});

test("실행 폴더의 TMPDIR은 74바이트까지 받는다", async () => {
  const name = (at: Image) => "s".repeat(70 - at.root.length - 1);
  const { end } = await run(FINE, (at) => ({ stateDir: join(at.root, name(at)) }), (at) => mkdirSync(join(at.root, name(at))));
  expect(end.kind).toBe("finished");
});

test("이미지의 문제를 이름으로 말한다", () => {
  const { root } = image();
  expect(imageProblems(root)).toEqual([]);
  mkdirSync(join(root, "etc/claude-code"), { recursive: true });
  for (const tool of ["bwrap", "socat", "git", "bash"]) rmSync(join(root, "usr/bin", tool));
  expect(imageProblems(root)).toEqual(["managed_settings_present", "bwrap_missing", "socat_missing", "git_missing", "bash_missing"]);
});

test("샌드박스 확인은 명령이 받을 것과 같은 꼴로 한다", async () => {
  const { at } = await run(FINE, {}, ({ root }) => program(join(root, "usr/bin/bwrap"), `printf '%s\\n' "$@" > '${root}/probe'; env > '${root}/probe-env'`));
  const argv = readFileSync(join(at.root, "probe"), "utf8").trim().split("\n");
  for (const flag of ["--unshare-net", "--unshare-pid", "--unshare-user", "--disable-userns", "--proc"]) expect(argv, flag).toContain(flag);
  expect(readFileSync(join(at.root, "probe-env"), "utf8")).not.toContain(TOKEN);
});

test("첫 줄이 어긋나면 모델이 버텨도 끝낸다", async () => {
  const { end, started } = await run([line(init(SESSION, { permissionMode: "bypassPermissions" })), line(result(SESSION)), { hang: "stubborn" }], { limits: { ...AUTHOR_LIMITS, graceMs: 100 } });
  expect(end).toEqual({ kind: "mismatch", what: "permission_mode" });
  expect(alive(started!.pid)).toBe(false);
});

for (const hang of ["polite", "stubborn"] as const) {
  test(`시간 초과: ${hang}`, async () => {
    const { end, started } = await run([START, { hang }], { limits: { ...AUTHOR_LIMITS, totalMs: 3_000, graceMs: 100 } });
    expect([end, alive(started!.pid)]).toEqual([{ kind: "timed_out" }, false]);
  });
}

for (const hang of ["polite", "stubborn"] as const) {
  test(`토큰 상한: 넘은 응답이 작업 도구를 부르면 끝내고, 결과 줄이 없어도 센 수를 준다: ${hang}`, async () => {
    const usage: unknown[] = [];
    const spent = (id: string, input: number) => {
      const call = calls(SESSION, "Bash");
      return line({ ...call, message: { ...call.message, id, usage: { input_tokens: input, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1 } } });
    };
    const { end, started } = await run([START, spent("a", 60), spent("b", 60), { hang }], { stopTokens: 100, limits: { ...AUTHOR_LIMITS, graceMs: 100 }, onUsage: (value) => usage.push(value) });
    expect([end, alive(started!.pid)]).toEqual([{ kind: "failed", reason: "token_limit" }, false]);
    expect(usage).toEqual([{ used: 120, responses: 2, output: null, counted: 120 }]);
  });
}

test("취소", async () => {
  const { end, started } = await run([START, { hang: "polite" }], (at) => ({ signal: abortWhen(at.notes) }));
  expect([end, alive(started!.pid)]).toEqual([{ kind: "cancelled" }, false]);
});

const caps: readonly [string, readonly Step[], object][] = [
  ["줄바꿈 없이 넘친 줄", [START, { flood: 5_000 }, { hang: "polite" }], { lineBytes: 4_000 }],
  ["줄바꿈이 있는 긴 줄", [START, line({ type: "user", session_id: SESSION, text: "a".repeat(5_000) }), { hang: "polite" }], { lineBytes: 4_000 }],
  ["짧은 줄이 쌓인 전체", [START, ...Array(50).fill(line({ type: "user", session_id: SESSION, text: "a".repeat(100) })), { hang: "polite" }], { outputBytes: 4_000 }],
];
for (const [name, steps, limits] of caps) {
  test(`출력 상한: ${name}`, async () => {
    expect((await run(steps, { limits: { ...AUTHOR_LIMITS, ...limits } })).end).toEqual({ kind: "failed", reason: "output_limit" });
  });
}

test("0이 아닌 값으로 끝나면 결과가 좋아도 끝남이 아니다", async () => {
  expect((await run([...FINE, { exit: 3 }])).end).toEqual({ kind: "failed", reason: "exit_nonzero" });
});

const LIMITED = [START, line({ type: "assistant", session_id: SESSION, error: "rate_limit", message: { model: "<synthetic>", content: [] } }), line({ type: "result", subtype: "success", is_error: true, session_id: SESSION, api_error_status: 429, result: "x" })];
const UNSEEN: readonly [string, readonly Step[], AuthorEnd][] = [
  ["좋은 출력은 받지 않는다", FINE, { kind: "failed", reason: "invalid_stream" }],
  ["출력에 보인 자격은 그 이름으로 남는다", [START, line(calls(SESSION, "StructuredOutput")), line(result(SESSION, { structured_output: { ...OUTPUT, summary: `값은 ${TOKEN_MARK}` } }))], { kind: "failed", reason: "credential_in_output" }],
  ["이미 읽은 한도는 그 이름으로 남는다", LIMITED, { kind: "limited", cause: "rate_limit", resetsAt: null }],
];
for (const [name, steps, expected] of UNSEEN) {
  test(`남은 후손이 표준 출력을 쥐고 있으면 기다리지 않는다: ${name}`, async () => {
    const began = Date.now();
    expect((await run([...steps, { orphanMs: 5_000 }])).end).toEqual(expected);
    expect(Date.now() - began).toBeLessThan(4_000);
  });

  test(`줄을 다 읽은 뒤 읽기가 실패한다: ${name}`, async () => {
    const spawn = Bun.spawn;
    let broke = 0;
    const spy = spyOn(Bun, "spawn").mockImplementation(((...args: Parameters<typeof spawn>) => {
      const child = spawn(...args);
      // 샌드박스 확인은 출력을 읽지 않는다.
      if (!(child.stdout instanceof ReadableStream)) return child;
      const lines = child.stdout.getReader();
      const stdout = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const { done, value } = await lines.read();
          if (!done) return controller.enqueue(value);
          broke += 1;
          controller.error(new Error("read failed"));
        },
      });
      return Object.defineProperty(child, "stdout", { value: stdout });
    }) as typeof spawn);
    try {
      expect((await run(steps)).end).toEqual(expected);
    } finally {
      spy.mockRestore();
    }
    expect(broke).toBe(1);
  });
}

test("자격은 환경 이름 하나로만 가고, 인자와 입력과 파일에 남지 않는다", async () => {
  const { at, started } = await run(FINE);
  expect(Object.entries(started!.env).filter(([, value]) => value.includes(TOKEN)).map(([name]) => name)).toEqual(["CLAUDE_CODE_OAUTH_TOKEN"]);
  expect([...started!.argv, started!.stdin].filter((text) => text.includes(TOKEN))).toEqual([]);
  const files = [at.state, at.work, at.seed].flatMap((dir) => readdirSync(dir, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile());
  expect(files.filter((entry) => readFileSync(join(entry.parentPath, entry.name), "utf8").includes(TOKEN))).toEqual([]);
});

test("모델이 자격을 출력에 적으면 출력을 버린다", async () => {
  // 조각마다 10자라, 빈칸을 지우고 봐야 16자가 이어진다.
  const spaced = TOKEN.match(/.{1,10}/g)!.join("\n ");
  const leaks: object[] = [
    { summary: `값은 ${TOKEN_MARK}` },
    { summary: spaced },
    { summary: TOKEN.slice(5, 25) },
    // 결과에 실을 때 떼이는 글자다.
    { status: "needs_input", question: TOKEN.slice(5, 21).match(/.{1,4}/g)!.join("\u200b"), options: ["가", "나"] },
    { risks: [{ text: "x", path: TOKEN_MARK, line: 0 }] },
    { status: "needs_input", question: "어느 쪽?", options: ["가", TOKEN_MARK] },
  ];
  for (const leak of leaks) expect((await run([START, line(calls(SESSION, "StructuredOutput")), line(result(SESSION, { structured_output: { ...OUTPUT, ...leak } }))])).end, JSON.stringify(leak)).toEqual({ kind: "failed", reason: "credential_in_output" });
});

test("실패한 끝과 기록에는 Claude Code가 쓴 글이 실리지 않는다", async () => {
  const written: string[] = [];
  const { log, error } = console;
  console.log = console.error = (...args: unknown[]) => void written.push(args.join(" "));
  try {
    const { end } = await run([START, line({ type: "result", subtype: "success", is_error: true, session_id: SESSION, api_error_status: 401, result: TOKEN_MARK })]);
    expect(end).toEqual({ kind: "login_failed" });
  } finally {
    Object.assign(console, { log, error });
  }
  expect(written).toEqual([]);
});
