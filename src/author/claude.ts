// 작업 폴더 하나에서 Claude Code를 한 번 돌리고 끝을 닫힌 값으로 돌려준다. 작성 역할에서 Claude Code를 띄우는 단 한 자리다.
// 인자와 환경은 여기서 고정 값으로만 만든다. 맡긴 글은 표준 입력으로만, 자격은 환경 이름 하나로만 준다. 기록을 남기지 않는다.
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { CLAUDE_PATH, CREDENTIAL_ENV } from "../body/config.ts";
import { questionInput } from "../diagnosis/claude.ts";
import { relayUrlFrom } from "../diagnosis/settings.ts";
import { authorSettings, LOOSE_DIRS, rulePathOk, writeRule } from "./claude-settings.ts";
import { AuthorStream, OUTPUT_SCHEMA, type StreamEnd, TOOLS } from "./claude-stream.ts";

// 권한, 샌드박스, 줄의 꼴을 이 판에서 쟀다. 바꾸면 다시 잰다(claude.md).
export const CLAUDE_VERSION = "2.1.358";
export const AUTHOR_MODEL = "claude-opus-5-5";

export interface AuthorLimits {
  // 띄운 때부터 끝내라고 할 때까지.
  readonly totalMs: number;
  // SIGTERM 뒤 SIGKILL까지.
  readonly graceMs: number;
  readonly lineBytes: number;
  // 표준 출력 전체.
  readonly outputBytes: number;
}

export const AUTHOR_LIMITS: AuthorLimits = { totalMs: 30 * 60_000, graceMs: 3_000, lineBytes: 1024 * 1024, outputBytes: 16 * 1024 * 1024 };

export interface AuthorOptions {
  readonly claudeBin: string;
  // 원본을 푼 폴더. 모델이 쓸 수 있는 곳은 여기뿐이다.
  readonly workspace: string;
  // 이 실행만 쓰는 빈 폴더. home, config, tmp를 만든다. 지우는 것은 부르는 쪽의 일이다.
  readonly stateDir: string;
  // 그 밖에 모델에게 숨길 경로(원본의 사본, 다른 실행의 폴더).
  readonly hidden: readonly string[];
  // method는 설정에서 온 글 그대로다. 구독이 아니면 띄우지 않는다.
  readonly auth: { readonly method: string; readonly token: string };
  // 모델 중계. http://<IP>:<포트>. 모델로 가는 길은 이것 하나다. 자격은 중계가 바꿔 넣으므로 token은 가짜다.
  readonly relayUrl: string;
  // instruction은 코드가 정한 글이고 request는 맡긴 글이다.
  readonly prompt: { readonly instruction: string; readonly request: string; readonly now: Date };
  readonly limits: AuthorLimits;
  // 서면 모델을 끝낸다.
  readonly signal: AbortSignal;
  // 이미지의 뿌리. 샌드박스 도구와 관리 설정을 여기서 찾고, 폴더의 자리도 여기서부터 본다. 시험만 다른 값을 준다.
  readonly root?: string;
}

export type NotStarted =
  | "auth_not_subscription"
  | "credential_unusable"
  | "relay_invalid"
  | "path_invalid"
  // 샌드박스 도구가 없거나 관리 설정이 있다. 어느 것인지는 imageProblems가 말한다.
  | "image_unfit"
  // bwrap은 있지만 샌드박스를 세우지 못한다(커널, seccomp, /proc 가림).
  | "sandbox_unusable"
  | "state_dir_failed"
  | "credential_exposed"
  | "cancelled"
  | "launch_failed";

export type AuthorEnd =
  // 프로그램이 뜨지 않았다. 작업 폴더는 그대로다.
  | { readonly kind: "not_started"; readonly reason: NotStarted }
  | StreamEnd
  | { readonly kind: "timed_out" }
  | { readonly kind: "cancelled" };

// 넘기지 않는 플래그. 세션을 잇거나, 도구와 권한과 설정의 출처를 넓히거나, 다른 모델이나 자격으로 넘어간다.
export const FORBIDDEN_FLAGS: ReadonlySet<string> = new Set([
  "--resume", "-r", "--continue", "-c", "--fork-session", "--from-pr", "--teleport",
  "--dangerously-skip-permissions", "--allow-dangerously-skip-permissions", "--add-dir",
  "--plugin-dir", "--plugin-url", "--agents", "--agent", "--system-prompt", "--append-system-prompt",
  "--bare", "--fallback-model", "--betas", "--file",
  "--debug", "-d", "--debug-file", "--bg", "--background", "--remote-control", "--chrome", "--ide", "--worktree", "-w", "--cloud",
]);

export function authorArgv(plan: { readonly workspace: string; readonly sessionId: string; readonly settings: string }): string[] {
  const argv = [
    "-p",
    "--model", AUTHOR_MODEL,
    "--output-format", "stream-json",
    "--verbose",
    "--json-schema", JSON.stringify(OUTPUT_SCHEMA),
    "--session-id", plan.sessionId,
    "--no-session-persistence",
    "--tools", TOOLS.join(","),
    // 묻지 않고 허락할 목록. 이 밖의 부름은 물어야 하는데 물을 사람이 없어 거절된다. 함정: 경로 없는 Edit나 Write를 더하면 어디에나 쓴다.
    "--allowedTools", "Bash", "Read", writeRule(plan.workspace),
    "--permission-mode", "default",
    "--setting-sources", "user",
    "--safe-mode",
    "--strict-mcp-config",
    "--mcp-config", '{"mcpServers":{}}',
    "--disable-slash-commands",
    // 없으면 훅이 돌아도 흐름에 나오지 않아 멈추지 못한다.
    "--include-hook-events",
    "--settings", plan.settings,
  ];
  if (argv.some((arg) => FORBIDDEN_FLAGS.has(arg))) throw new Error("flag_forbidden");
  return argv;
}

export function authorEnv(plan: { readonly home: string; readonly config: string; readonly tmp: string; readonly token: string; readonly relayUrl: string }): Record<string, string> {
  return {
    HOME: plan.home,
    PATH: CLAUDE_PATH,
    LANG: "C.UTF-8",
    TMPDIR: plan.tmp,
    CLAUDE_CONFIG_DIR: plan.config,
    [CREDENTIAL_ENV]: plan.token,
    ANTHROPIC_BASE_URL: plan.relayUrl,
    // 도구가 띄우는 프로세스의 환경에서 자격을 지우고, 따로 가둔 PID 공간에서 돌린다. bwrap이 없으면 Claude Code가 뜨지 않는다.
    CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1",
    // 맡긴 글의 @경로를 파일 내용으로 바꾸지 않게 한다. 첫 겹은 questionInput이다.
    CLAUDE_CODE_DISABLE_ATTACHMENTS: "1",
    // 떼어 놓은 명령이 끝나면 Claude Code가 차례를 한 번 더 열어 init과 result가 둘씩 나오고, 그 흐름은 통째로 버려진다.
    CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
    // 모델이 거절하면 다른 모델로 넘어가 다시 묻는 기능을 끈다.
    CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK: "1",
    ENABLE_CLAUDEAI_MCP_SERVERS: "false",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: "1",
    DISABLE_ERROR_REPORTING: "1",
    DISABLE_FEEDBACK_COMMAND: "1",
    DISABLE_TELEMETRY: "1",
    DISABLE_UPDATES: "1",
  };
}

// 이미지에 있으면 안 되는 것과 있어야 하는 것. 관리 설정은 --safe-mode 아래에서도 읽혀, 그 안의 훅이 샌드박스 밖에서 돈다.
export function imageProblems(root = "/"): string[] {
  const has = (path: string) => existsSync(join(root, path));
  // 함정: bash가 없으면(sh만 있으면) Bash 도구가 모두 실패하는데, 실행은 정상으로 끝난 것처럼 보인다.
  const missing = ["bwrap", "socat", "git", "bash"].filter((name) => !has(`usr/bin/${name}`)).map((name) => `${name}_missing`);
  return has("etc/claude-code") ? ["managed_settings_present", ...missing] : missing;
}

// Claude Code가 명령마다 세우는 것과 같은 꼴의 샌드박스에서 true를 한 번 돌린다.
// 함정: Claude Code는 이 꼴이 막혀도 뜨고, init에 sandbox_enabled를 참으로 적고, 명령이 모두 실패한 채 정상으로 끝난다. failIfUnavailable은 도구가 있는지만 본다.
const PROBE_ARGV = [
  "--die-with-parent", "--unshare-net", "--ro-bind", "/", "/", "--dev", "/dev", "--unshare-pid", "--unshare-user", "--cap-drop", "ALL",
  "--proc", "/proc", "--disable-userns", "--tmpfs", "/proc/1", "--remount-ro", "/proc/1", "--", "/usr/bin/true",
] as const;
const PROBE_MS = 10_000;

async function sandboxWorks(signal: AbortSignal, root = "/"): Promise<boolean> {
  try {
    // 이미 취소됐으면 Bun.spawn은 띄우지 않고 던진다.
    const probe = Bun.spawn([join(root, "usr/bin/bwrap"), ...PROBE_ARGV], { env: { PATH: CLAUDE_PATH }, stdin: "ignore", stdout: "ignore", stderr: "ignore", signal, timeout: PROBE_MS, killSignal: "SIGKILL" });
    return (await probe.exited) === 0;
  } catch {
    return false;
  }
}

// 환경 값으로 그대로 쓸 수 있고, 출력에서 되찾을 만큼 긴 글.
const TOKEN = /^[\x21-\x7e]{16,}$/;
const ECHO_CHARS = 16;

// 자격의 조각(16자)이 글에 있는가. 줄바꿈이나 빈칸을 끼워 넣은 것도 잡는다.
function echoes(texts: readonly string[], token: string): boolean {
  const text = texts.join("").replace(/\s+/g, "");
  for (let at = 0; at + ECHO_CHARS <= token.length; at += 1) if (text.includes(token.slice(at, at + ECHO_CHARS))) return true;
  return false;
}

const realPath = (path: string): boolean => {
  try {
    return realpathSync(path) === path;
  } catch {
    return false;
  }
};
// 샌드박스는 TMPDIR 아래에 중계 소켓을 만든다. 이보다 길면 유닉스 소켓 경로의 한도를 넘어 Bash가 모두 실패하는데, 실행은 정상으로 끝난 것처럼 보인다.
const TMPDIR_MAX_BYTES = 74;

const inside = (path: string, folder: string): boolean => path === folder || path.startsWith(`${folder}/`);

// 규칙의 경로와 실제 경로가 어긋나면 규칙이 듣지 않는다. 그래서 심링크를 지나거나 없는 경로도 받지 않는다. 숨길 경로가 작업 폴더와 겹치면 모델이 일하지 못한다.
function pathsOk({ claudeBin, workspace, stateDir, hidden, root = "/" }: AuthorOptions): boolean {
  const loose = [workspace, stateDir].some((path) => LOOSE_DIRS.some((dir) => inside(path, join(root, dir))));
  const apart = [stateDir, ...hidden].every((path) => rulePathOk(path) && !inside(path, workspace) && !inside(workspace, path));
  const short = Buffer.byteLength(join(stateDir, "tmp")) <= TMPDIR_MAX_BYTES;
  return isAbsolute(claudeBin) && rulePathOk(workspace) && apart && !loose && short && [workspace, stateDir, ...hidden].every(realPath);
}

const notStarted = (reason: NotStarted): AuthorEnd => ({ kind: "not_started", reason });

export async function runAuthor(options: AuthorOptions): Promise<AuthorEnd> {
  const { auth, relayUrl, stateDir, workspace, limits, signal } = options;
  // sk-ant-api는 API 키의 머리다. 구독이라고 적고 키를 넣은 설정도 거절한다.
  if (auth.method !== "subscription" || auth.token.startsWith("sk-ant-api")) return notStarted("auth_not_subscription");
  if (!TOKEN.test(auth.token)) return notStarted("credential_unusable");
  if (relayUrlFrom(relayUrl) === null) return notStarted("relay_invalid");
  if (!pathsOk(options)) return notStarted("path_invalid");
  if (imageProblems(options.root).length > 0) return notStarted("image_unfit");
  const works = await sandboxWorks(signal, options.root);
  // 여기서 띄우기까지 await를 두지 않는다. 두면 그 사이의 취소가 Claude Code를 띄운다.
  if (signal.aborted) return notStarted("cancelled");
  if (!works) return notStarted("sandbox_unusable");

  const [home, config, tmp] = [join(stateDir, "home"), join(stateDir, "config"), join(stateDir, "tmp")];
  try {
    // 이미 있으면 실패한다: 앞 실행의 설정이나 자격을 물려받지 않는다.
    for (const path of [home, config, tmp]) mkdirSync(path, { mode: 0o700 });
  } catch {
    return notStarted("state_dir_failed");
  }
  const sessionId = crypto.randomUUID();
  const argv = authorArgv({ workspace, sessionId, settings: authorSettings({ config, tmp, hidden: options.hidden }) });
  const env = authorEnv({ home, config, tmp, token: auth.token, relayUrl });
  const input = `${options.prompt.instruction}\n${questionInput(options.prompt.request, options.prompt.now)}`;
  const others = Object.entries(env).flatMap(([name, value]) => (name === CREDENTIAL_ENV ? [] : [value]));
  if ([options.claudeBin, ...argv, ...others, input].some((text) => text.includes(auth.token))) return notStarted("credential_exposed");

  let child: Bun.Subprocess<Uint8Array, "pipe", "ignore">;
  try {
    child = Bun.spawn([options.claudeBin, ...argv], { cwd: workspace, env, stdin: new TextEncoder().encode(input), stdout: "pipe", stderr: "ignore" });
  } catch {
    return notStarted("launch_failed");
  }

  // 끝낸 까닭은 먼저 선 것 하나다.
  let cause: AuthorEnd | null = null;
  let killer: ReturnType<typeof setTimeout> | undefined;
  const alive = () => child.exitCode === null && child.signalCode === null;
  const stop = (end: AuthorEnd) => {
    cause ??= end;
    if (killer !== undefined || !alive()) return;
    child.kill("SIGTERM");
    killer = setTimeout(() => {
      if (alive()) child.kill("SIGKILL");
    }, limits.graceMs);
  };
  const deadline = setTimeout(() => stop({ kind: "timed_out" }), limits.totalMs);
  const abort = () => stop({ kind: "cancelled" });
  signal.addEventListener("abort", abort, { once: true });

  const stream = new AuthorStream({ model: AUTHOR_MODEL, version: CLAUDE_VERSION, sessionId });
  const reader = child.stdout.getReader();
  const read = readLines(reader, limits, (line) => {
    // 멈추기로 한 뒤의 줄은 판정을 바꾸지 않는다.
    if (cause !== null) return;
    stream.push(line);
    if (stream.halt !== null) stop(stream.halt);
  }).then((output) => {
    if (output === "over") stop({ kind: "failed", reason: "output_limit" });
    return output;
  });

  // 직접 띄운 자식의 끝만 확인한다. 후손은 남을 수 있다(claude.md).
  const code = await child.exited;
  clearTimeout(deadline);
  clearTimeout(killer);
  signal.removeEventListener("abort", abort);
  // 남은 후손이 표준 출력을 쥐고 있으면 끝이 오지 않는다. 이미 나온 줄을 읽을 만큼만 기다린다.
  const output = await Promise.race([read, Bun.sleep(500)]);
  void reader.cancel().catch(() => {});

  if (cause !== null) return cause;
  const end = stream.finish(code === 0);
  if (end.kind !== "finished") return end;
  const { summary, question, options: choices, checks, risks } = end.output;
  const written = [summary, question, ...choices, ...[...checks, ...risks].flatMap(({ text, path }) => [text, path])];
  // 끝을 보지 못했어도 자격이 보인 것은 그 이름으로 알린다.
  if (echoes(written, auth.token)) return { kind: "failed", reason: "credential_in_output" };
  // 끝까지 읽지 못했으면 뒤에 훅이나 도구의 흔적이 더 있었는지 모르므로 출력을 받지 않는다.
  return output === "ended" ? end : { kind: "failed", reason: "invalid_stream" };
}

// ended: 출력의 끝까지 읽었다. over: 줄 하나나 전체가 상한을 넘었다. broken: 읽다가 실패했다. 줄이 끝나기 전에도 센다: 줄바꿈 없는 출력이 메모리를 채우지 못한다.
async function readLines(reader: ReadableStreamDefaultReader<Uint8Array>, limits: AuthorLimits, onLine: (line: string) => void): Promise<"ended" | "over" | "broken"> {
  let total = 0;
  let parts: Uint8Array[] = [];
  let pending = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > limits.outputBytes) return "over";
      let from = 0;
      for (let at = value.indexOf(10); at >= 0; at = value.indexOf(10, from)) {
        if (pending + at - from > limits.lineBytes) return "over";
        parts.push(value.subarray(from, at));
        onLine(Buffer.concat(parts).toString("utf8"));
        parts = [];
        pending = 0;
        from = at + 1;
      }
      pending += value.length - from;
      if (pending > limits.lineBytes) return "over";
      parts.push(value.slice(from));
    }
  } catch {
    return "broken";
  }
  if (pending > 0) onLine(Buffer.concat(parts).toString("utf8"));
  return "ended";
}
