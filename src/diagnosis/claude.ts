// Claude Code를 띄우는 단 한 자리. 실행 파일의 경로 밖의 인자와 환경은 여기서 고정 값으로만 만든다. 질문은 인자와 환경에 싣지 않고 stdin으로만 준다.
import { CLAUDE_PATH, CREDENTIAL_ENV, PROXY_ENV } from "../body/config.ts";
import { creditsOn } from "../claude/usage-credits.ts";
import { koreanMinute } from "./korean-time.ts";
import { type Limits, MODEL } from "./limits.ts";
import { SYSTEM_PROMPT } from "./prompt.ts";
import { MODEL_TOOLS, SERVER_NAME } from "./relay-routes.ts";

export interface ClaudePlan {
  readonly claudeBin: string;
  readonly connectorBin: string;
  // 프로그램과 연결기가 주고받는 폴더.
  readonly runDir: string;
  readonly relayUrl: string;
  readonly home: string;
  readonly work: string;
  readonly token: string;
  readonly proxy: string | null;
  readonly limits: Pick<Limits, "responseOutputTokens">;
}

export function claudeArgv(plan: Pick<ClaudePlan, "connectorBin" | "runDir" | "relayUrl">): string[] {
  const servers = { mcpServers: { [SERVER_NAME]: { type: "stdio", command: plan.connectorBin, args: [plan.runDir, plan.relayUrl], env: {} } } };
  return [
    "-p",
    "--model", MODEL.name,
    "--effort", MODEL.effort,
    "--output-format", "stream-json",
    "--verbose",
    // 진행 중의 토큰은 이 흐름에만 온다(model-stream.ts).
    "--include-partial-messages",
    // 내장 도구를 모두 끈다. --allowedTools만으로는 끄지 못한다: 그것은 묻지 않고 허락할 목록이다.
    "--tools", "",
    "--strict-mcp-config",
    "--mcp-config", JSON.stringify(servers),
    "--allowedTools", MODEL_TOOLS.join(","),
    "--permission-mode", "dontAsk",
    "--setting-sources", "",
    "--disable-slash-commands",
    "--no-session-persistence",
    "--system-prompt", SYSTEM_PROMPT,
  ];
}

export function claudeEnv(plan: Pick<ClaudePlan, "home" | "token" | "proxy" | "limits">): Record<string, string> {
  return {
    HOME: plan.home,
    PATH: CLAUDE_PATH,
    [CREDENTIAL_ENV]: plan.token,
    ...(plan.proxy === null ? {} : { [PROXY_ENV]: plan.proxy }),
    DISABLE_AUTOUPDATER: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(plan.limits.responseOutputTokens),
    // 질문의 @경로를 파일 내용으로 바꾸지 않게 한다. 바뀌면 질문 글이 자격이 든 /proc/self/environ을 모델에게 읽힌다. 첫 겹은 아래의 wrapped다.
    CLAUDE_CODE_DISABLE_ATTACHMENTS: "1",
    // 켜져 있으면 조회 도구 대신 도구를 찾는 도구가 모델에게 간다.
    ENABLE_TOOL_SEARCH: "false",
    // 아래 셋은 흐름에 나오지 않는 모델 요청을 만들거나 부름을 두 번 돌릴 수 있다.
    DISABLE_COMPACT: "1",
    CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: "1",
    CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: "0",
    // 기본 상한(25,000토큰)에 가까운 도구 답은 Claude Code가 따로 요청해 토큰을 센다. 답의 크기는 연결기가 이미 묶는다.
    MAX_MCP_OUTPUT_TOKENS: "100000",
    // 연결기는 Claude Code의 환경을 물려받지 않는다. 자격이 들어 있다.
    CLAUDE_CODE_MCP_ALLOWLIST_ENV: "1",
    CLAUDE_CODE_MCP_STARTUP_WAIT_MS: "30000",
  };
}

// JSON 글로 싼다. @를 남기면 Claude Code가 그 뒤의 경로를 파일로 읽고, 글이 /로 시작하면 자기 명령으로 읽는다.
const wrapped = (value: object): string => JSON.stringify(value).replace(/[@<>\u2028\u2029]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
// 작성 역할도 쓴다(src/author/claude.ts).
export const questionInput = (question: string, now: Date): string => wrapped({ now: now.toISOString(), question });
// now_kst는 모델이 메모의 시각을 옮길 때 견줄 값이다. 조회에 그대로 넣지 않게 now와 꼴을 다르게 둔다.
export const diagnosisInput = (question: string, now: Date): string => wrapped({ now: now.toISOString(), now_kst: koreanMinute(now.getTime()), question });

export interface Model {
  // 프로세스가 끝났다. ok는 0으로 끝났다는 뜻이고, whole은 표준 출력을 끝까지 읽었고 빈 줄이 아닌 모든 줄이 온전한 사건이었다는 뜻이다.
  readonly ended: Promise<{ readonly ok: boolean; readonly whole: boolean }>;
  // SIGTERM, 유예, SIGKILL. 여러 번 불러도 한 번이다.
  stop(): void;
}

// 띄우지 못하면 null. onLine은 그 줄이 온전한 사건이었는지 답한다.
export function startModel(plan: ClaudePlan, input: string, options: { readonly graceMs: number; readonly onLine: (line: string) => boolean }): Model | null {
  let child: Bun.Subprocess<Uint8Array, "pipe", "ignore">;
  try {
    child = Bun.spawn([plan.claudeBin, ...claudeArgv(plan)], { cwd: plan.work, env: claudeEnv(plan), stdin: new TextEncoder().encode(input), stdout: "pipe", stderr: "ignore" });
  } catch {
    return null;
  }
  const alive = () => child.exitCode === null && child.signalCode === null;
  let killer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    if (killer !== undefined || !alive()) return;
    child.kill("SIGTERM");
    killer = setTimeout(() => {
      if (alive()) child.kill("SIGKILL");
    }, options.graceMs);
  };
  const reader = child.stdout.getReader();
  let abandoned = false;
  const decoder = new TextDecoder();
  let buffer = "";
  let intact = true;
  // 줄 하나가 깨졌어도 뒤의 줄은 읽는다.
  const take = (line: string) => {
    if (line.trim() !== "" && !options.onLine(line)) intact = false;
  };
  const read = (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        // 아래에서 cancel한 읽기도 done으로 온다. 출력의 끝이 아니므로 남은 글이 온전한 줄인지 알 수 없다.
        if (abandoned) return false;
        // 글자가 중간에 끊겼으면 여기서 대체 문자가 나와 온전한 사건이 되지 못한다.
        buffer += decoder.decode();
        take(buffer);
        return intact;
      }
      buffer += decoder.decode(value, { stream: true });
      for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
        take(buffer.slice(0, at));
        buffer = buffer.slice(at + 1);
      }
    }
  })().catch(() => false);
  const ended = (async () => {
    const code = await child.exited;
    clearTimeout(killer);
    // 남은 후손이 표준 출력을 쥐고 있으면 끝이 오지 않는다. 이미 나온 줄을 읽을 만큼만 기다린다.
    const whole = await Promise.race([read, Bun.sleep(500).then(() => false)]);
    abandoned = true;
    void reader.cancel().catch(() => {});
    if (!whole) {
      try {
        // 끝을 보지 못한 글은 사건으로 읽지 않는다. 추가 과금의 표시만 예외다: 놓치면 싣지 말아야 할 답이 나간다.
        const rest = buffer + decoder.decode();
        if (creditsOn(JSON.parse(rest))) options.onLine(rest);
      } catch {
        // 온전한 JSON이 아니면 표시가 있었는지 알 수 없다. 상태를 쓰지 못한 것이면 표시는 이미 남았다.
      }
    }
    return { ok: code === 0, whole };
  })();
  return { ended, stop };
}
