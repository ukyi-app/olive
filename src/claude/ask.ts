// 도구가 없는 Claude Code에 글 하나를 한 번 보이고 끝을 닫힌 값으로 돌려준다. 도구 없는 역할들이 프로세스를 띄우는 단 한 자리다. 부르는 규칙은 ask.md에 있다.
// 역할이 고르는 것은 모델, 지시, 상한뿐이다. 도구나 설정이나 환경을 넘겨받는 칸을 더하지 않는다. 남의 글은 표준 입력으로만, 자격은 환경 이름 하나로만 준다. 기록을 남기지 않는다.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { BUILTIN_PLUGINS } from "../author/claude-settings.ts";
import { CLAUDE_PATH, CREDENTIAL_ENV } from "../body/config.ts";
import { tokensOfBytes } from "../diagnosis/limits.ts";
import { relayUrlFrom } from "../diagnosis/settings.ts";
import { AskStream, type Failure, type StreamEnd } from "./ask-stream.ts";
import type { OnUsage } from "./role-usage.ts";
import { CLAUDE_VERSION } from "./version.ts";

export interface AskLimits {
  // 띄운 때부터 끝내라고 할 때까지.
  readonly totalMs: number;
  // SIGTERM 뒤 SIGKILL까지.
  readonly graceMs: number;
  // 모델 한 번의 입력과 출력의 합.
  readonly tokens: number;
  // 그 가운데 출력의 몫. 보이지 않는 생각도 든다.
  readonly outputTokens: number;
  readonly lineBytes: number;
  // 표준 출력 전체. 답의 조각마다 한 줄이 오므로 답보다 훨씬 크다.
  readonly streamBytes: number;
}

export interface AskOptions {
  readonly claudeBin: string;
  // 이 실행이 새로 만들 폴더. 여기서 지우지 않는다: 부르는 쪽이나 대리의 일이다.
  readonly stateDir: string;
  // method는 설정에서 온 글 그대로다. 구독이 아니면 띄우지 않는다.
  readonly auth: { readonly method: string; readonly token: string };
  // 모델 중계. http://<IP>:<포트>. 모델로 가는 길은 이것 하나다. 자격은 중계가 바꿔 넣으므로 token은 가짜다.
  readonly relayUrl: string;
  // 별칭(sonnet 따위)은 받지 않는다: 첫 줄과 답에 적힌 이름을 이 글자와 견준다.
  readonly model: { readonly name: `claude-${string}`; readonly effort: "low" | "medium" | "high" };
  // 시스템 지시. 인자로 가서 같은 기계의 프로세스 목록에 보인다. 코드가 정한 글만 준다.
  readonly system: string;
  // 표준 입력으로 가는 글. 남의 글은 여기에만 싣는다.
  readonly material: string;
  readonly limits: AskLimits;
  // 서면 모델을 끝낸다.
  readonly signal: AbortSignal;
  readonly onUsage?: OnUsage;
}

export type AuthProblem = "auth_not_subscription" | "credential_unusable";
// 띄우기 전의 거절. 모델에 아무것도 보내지 않았다.
export type NotStarted = AuthProblem | "credential_exposed" | "relay_invalid" | "material_too_large" | "state_dir_failed" | "launch_failed";
export type StopReason = Failure | NotStarted | "stream_limit" | "timed_out" | "cancelled";
export type AskEnd = Extract<StreamEnd, { kind: "answered" }> | { readonly kind: "stopped"; readonly reason: StopReason; readonly resetsAt: number | null };

function askArgv(model: AskOptions["model"], system: string, sessionId: string): string[] {
  return [
    "-p",
    "--model", model.name,
    "--effort", model.effort,
    "--output-format", "stream-json",
    "--verbose",
    // 응답이 끝난 까닭은 이 흐름에만 온다(ask-stream.ts).
    "--include-partial-messages",
    "--session-id", sessionId,
    "--no-session-persistence",
    // 도구를 부르거나 거절당해도 Claude Code가 다음 요청을 보내지 못하게 한다.
    "--max-turns", "1",
    // 내장 도구를 모두 끈다.
    "--tools", "",
    "--permission-mode", "dontAsk",
    "--setting-sources", "",
    "--safe-mode",
    "--strict-mcp-config",
    "--mcp-config", '{"mcpServers":{}}',
    "--disable-slash-commands",
    // 없으면 훅이 돌아도 흐름에 나오지 않아 멈추지 못한다.
    "--include-hook-events",
    // --safe-mode도 Claude Code에 든 플러그인은 끄지 않는다.
    "--settings", JSON.stringify({ enabledPlugins: Object.fromEntries(BUILTIN_PLUGINS.map((name) => [name, false])) }),
    "--system-prompt", system,
  ];
}

function askEnv(plan: { readonly home: string; readonly config: string; readonly tmp: string; readonly token: string; readonly relayUrl: string; readonly outputTokens: number }): Record<string, string> {
  return {
    HOME: plan.home,
    PATH: CLAUDE_PATH,
    LANG: "C.UTF-8",
    TMPDIR: plan.tmp,
    CLAUDE_CONFIG_DIR: plan.config,
    [CREDENTIAL_ENV]: plan.token,
    ANTHROPIC_BASE_URL: plan.relayUrl,
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(plan.outputTokens),
    // 기본 횟수면 막힌 API에 다시 붙다가 시간 상한에 걸려, 까닭이 timed_out으로 바뀐다. 답이 온 뒤에 다시 묻는 것은 이것과 상관없이 멈춘다.
    CLAUDE_CODE_MAX_RETRIES: "2",
    // 자료의 @경로를 파일 내용으로 바꾸지 않게 한다. 자료를 이스케이프하지 않는 역할에는 막는 것이 이것뿐이다.
    CLAUDE_CODE_DISABLE_ATTACHMENTS: "1",
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
    ENABLE_CLAUDEAI_MCP_SERVERS: "false",
    ENABLE_TOOL_SEARCH: "false",
    // 아래 셋은 물음 하나를 모델 요청 여럿으로 만들 수 있다.
    CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK: "1",
    CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: "1",
    DISABLE_COMPACT: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: "1",
    DISABLE_ERROR_REPORTING: "1",
    DISABLE_FEEDBACK_COMMAND: "1",
    DISABLE_TELEMETRY: "1",
    DISABLE_UPDATES: "1",
  };
}

// 환경 값으로 그대로 쓸 수 있는 글.
const TOKEN = /^[\x21-\x7e]{16,}$/;

const stopped = (reason: StopReason): AskEnd => ({ kind: "stopped", reason, resetsAt: null });

// 자격만 보고 아는 거절. askClaude도 띄우기 전에 부르고, 남의 글을 받기 전에 거절하려는 역할은 먼저 부른다.
export function authProblem({ method, token }: AskOptions["auth"]): AuthProblem | null {
  // sk-ant-api는 API 키의 머리다. 구독이라고 적고 키를 넣은 설정도 거절한다.
  if (method !== "subscription" || token.startsWith("sk-ant-api")) return "auth_not_subscription";
  return TOKEN.test(token) ? null : "credential_unusable";
}

export async function askClaude(options: AskOptions): Promise<AskEnd> {
  const { auth, relayUrl, stateDir, model, system, material, limits, signal } = options;
  const problem = authProblem(auth);
  if (problem !== null) return stopped(problem);
  if (relayUrlFrom(relayUrl) === null) return stopped("relay_invalid");
  if ([system, material].some((text) => text.includes(auth.token))) return stopped("credential_exposed");
  const inputTokens = limits.tokens - limits.outputTokens;
  const input = new TextEncoder().encode(material);
  // 어림이다. 실제 수는 응답이 시작될 때 흐름에서 다시 본다.
  if (tokensOfBytes(input.length) > inputTokens) return stopped("material_too_large");
  if (signal.aborted) return stopped("cancelled");

  const [home, config, tmp, work] = ["home", "config", "tmp", "work"].map((name) => join(stateDir, name)) as [string, string, string, string];
  try {
    // 이미 있으면 실패한다: 앞 실행의 설정이나 자격을 물려받지 않는다.
    for (const path of [stateDir, home, config, tmp, work]) mkdirSync(path, { mode: 0o700 });
  } catch {
    return stopped("state_dir_failed");
  }
  const sessionId = crypto.randomUUID();
  let child: Bun.Subprocess<Uint8Array, "pipe", "ignore">;
  try {
    child = Bun.spawn([options.claudeBin, ...askArgv(model, system, sessionId)], {
      cwd: work,
      env: askEnv({ home, config, tmp, token: auth.token, relayUrl, outputTokens: limits.outputTokens }),
      stdin: input,
      stdout: "pipe",
      stderr: "ignore",
    });
  } catch {
    return stopped("launch_failed");
  }

  // 끝낸 까닭은 먼저 선 것 하나다.
  let cause: StopReason | null = null;
  let killer: ReturnType<typeof setTimeout> | undefined;
  const alive = () => child.exitCode === null && child.signalCode === null;
  const stop = (reason: StopReason) => {
    cause ??= reason;
    if (killer !== undefined || !alive()) return;
    child.kill("SIGTERM");
    killer = setTimeout(() => {
      if (alive()) child.kill("SIGKILL");
    }, limits.graceMs);
  };
  const deadline = setTimeout(() => stop("timed_out"), limits.totalMs);
  const abort = () => stop("cancelled");
  signal.addEventListener("abort", abort, { once: true });

  const stream = new AskStream({ model: model.name, version: CLAUDE_VERSION, sessionId, inputTokens, outputTokens: limits.outputTokens });
  const reader = child.stdout.getReader();
  const read = readLines(reader, limits, (line) => {
    // 멈추기로 한 뒤의 줄은 판정을 바꾸지 않는다.
    if (cause !== null) return;
    stream.push(line);
    if (stream.halt !== null) stop(stream.halt);
  }).then((output) => {
    if (output === "over") stop("stream_limit");
    return output;
  });

  const code = await child.exited;
  clearTimeout(deadline);
  clearTimeout(killer);
  signal.removeEventListener("abort", abort);
  // 남은 후손이 표준 출력을 쥐고 있으면 끝이 오지 않는다. 이미 나온 줄을 읽을 만큼만 기다린다.
  const output = await Promise.race([read, Bun.sleep(500)]);
  void reader.cancel().catch(() => {});
  options.onUsage?.(stream.usage());
  if (cause !== null) return stopped(cause);
  const end = stream.finish(code === 0);
  // 끝까지 읽지 못했으면 뒤에 훅이나 도구의 흔적이 더 있었는지 모르므로 답을 받지 않는다.
  return end.kind === "answered" && output !== "ended" ? stopped("invalid_stream") : end;
}

// ended: 출력의 끝까지 읽었다. over: 줄 하나나 전체가 상한을 넘었다. broken: 읽다가 실패했다. 줄이 끝나기 전에도 센다: 줄바꿈 없는 출력이 메모리를 채우지 못한다.
async function readLines(reader: ReadableStreamDefaultReader<Uint8Array>, { lineBytes, streamBytes }: AskLimits, onLine: (line: string) => void): Promise<"ended" | "over" | "broken"> {
  let total = 0;
  let parts: Uint8Array[] = [];
  let pending = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > streamBytes) return "over";
      let from = 0;
      for (let at = value.indexOf(10); at >= 0; at = value.indexOf(10, from)) {
        if (pending + at - from > lineBytes) return "over";
        parts.push(value.subarray(from, at));
        onLine(Buffer.concat(parts).toString("utf8"));
        parts = [];
        pending = 0;
        from = at + 1;
      }
      pending += value.length - from;
      if (pending > lineBytes) return "over";
      parts.push(value.slice(from));
    }
  } catch {
    return "broken";
  }
  if (pending > 0) onLine(Buffer.concat(parts).toString("utf8"));
  return "ended";
}
