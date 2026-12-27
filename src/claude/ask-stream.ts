// Claude Code의 stream-json을 읽어 도구 없는 실행의 끝을 닫힌 값으로 판정한다. 첫 줄(init)에 도구가 하나라도 있으면 곧바로 멈출 까닭을 낸다.
// 구조화된 칸과 마지막 답만 본다. 오류의 글은 읽지 않는다. 줄의 꼴은 잰 판(version.ts의 CLAUDE_VERSION)에 묶인다.
import { classifyError, REFUSAL_ERRORS, SYNTHETIC_MODEL } from "../author/claude-stream.ts";
import { creditsOn } from "./usage-credits.ts";

export type Mismatch = "tools" | "mcp" | "skills" | "plugins" | "hooks" | "permission_mode" | "model" | "credential_source" | "version" | "session";

export type Failure =
  | `mismatch_${Mismatch}`
  // 모델이 도구를 부르려 했다. 부를 도구는 없지만, 그런 답의 나머지는 믿을 까닭이 없다.
  | "tool_use"
  // Claude Code가 스스로 다시 물었다.
  | "asked_again"
  | "refused"
  // 정책 거절. 모델 중계가 허용하지 않은 모델도 이 꼴이다.
  | "request_forbidden"
  | "login_failed"
  | "rate_limit"
  | "billing"
  // 계정의 추가 과금이 켜져 있다.
  | "usage_credits"
  | "input_tokens"
  | "output_tokens"
  // 입력이나 출력의 수가 흐름에 없어 상한을 지켰는지 모른다.
  | "usage_unknown"
  // 응답이 끝까지 오지 않았거나 모르는 까닭으로 끝났다.
  | "unfinished"
  | "invalid_stream"
  | "no_init"
  | "no_result"
  | "api_error"
  | "execution_error"
  | "exit_nonzero";

export type StreamEnd =
  | { readonly kind: "answered"; readonly text: string }
  // resetsAt은 한도가 풀리는 시각(unix 초)이고 모르면 null이다.
  | { readonly kind: "stopped"; readonly reason: Failure; readonly resetsAt: number | null };

export interface Expected {
  readonly model: string;
  readonly version: string;
  readonly sessionId: string;
  // 입력(캐시 쓰기와 읽기 포함)의 상한.
  readonly inputTokens: number;
  readonly outputTokens: number;
}

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const record = (value: unknown): Json => (isRecord(value) ? value : {});
const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isStated = (value: unknown): boolean => value !== undefined && value !== null;
const isEmptyList = (value: unknown): boolean => Array.isArray(value) && value.length === 0;
// server_tool_use, mcp_tool_use처럼 tool_use로 끝나는 것은 모두 도구 부름이다.
const isCall = (block: unknown): boolean => String(record(block).type).endsWith("tool_use");

// result가 API의 실패를 적는 칸. 정상으로 끝난 실행에는 없거나 null이다.
const API_FAILURE = ["api_error_status", "api_error", "api_error_code"] as const;

const FINISHED: ReadonlySet<unknown> = new Set(["end_turn", "stop_sequence"]);
const UNFINISHED: ReadonlyMap<unknown, Failure> = new Map([
  ["tool_use", "tool_use"],
  ["refusal", "refused"],
  ["max_tokens", "output_tokens"],
]);

export class AskStream {
  // 모델을 곧바로 끝낼 까닭. 서면 뒤의 줄을 읽지 않는다.
  halt: Failure | null = null;

  private started = false;
  // 응답 하나가 시작됐다.
  private asked = false;
  // 그 응답이 출력의 상한 안에서 끝났다.
  private finished = false;
  private result: Json | null = null;
  // 마지막 assistant 줄의 오류. result에 없는 칸을 여기서 채운다.
  private error: Json = {};
  private resetsAt: number | null = null;

  constructor(private readonly expected: Expected) {}

  push(line: string): void {
    if (this.halt !== null || line.trim() === "") return;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      return this.stop("invalid_stream");
    }
    if (!isRecord(event)) return this.stop("invalid_stream");
    const { type } = event;
    if (type === "system") return this.pushSystem(event);
    const answers = type === "assistant" || type === "result";
    if (!this.started && (answers || type === "stream_event")) return this.stop("no_init");
    // 이벤트의 종류는 판이 늘릴 수 있어, 꼭 있어야 하는 줄 밖에서는 세션이 적혀 있을 때만 견준다.
    if (event.session_id === undefined ? answers : event.session_id !== this.expected.sessionId) return this.stop("mismatch_session");
    if (type === "stream_event") this.pushStream(record(event.event));
    else if (type === "assistant") this.pushAssistant(event);
    else if (type === "result") {
      if (this.result !== null) return this.stop("invalid_stream");
      this.result = event;
    } else if (type === "rate_limit_event") {
      if (creditsOn(event)) return this.stop("usage_credits");
      const { status, resetsAt } = record(event.rate_limit_info);
      if (status === "rejected") this.resetsAt = Number.isSafeInteger(resetsAt) && (resetsAt as number) > 0 ? (resetsAt as number) : null;
    }
  }

  // 출력이 모두 오고 프로세스가 끝난 뒤에 부른다. ok는 0으로 끝났다는 뜻이다.
  finish(ok: boolean): StreamEnd {
    const reason = this.halt ?? this.failure(ok);
    if (reason !== null) return { kind: "stopped", reason, resetsAt: reason === "rate_limit" || reason === "billing" ? this.resetsAt : null };
    return { kind: "answered", text: this.result!.result as string };
  }

  private failure(ok: boolean): Failure | null {
    const { result } = this;
    if (!this.started) return "no_init";
    // 성공이라고 적힌 결과도 같은 줄에 실패를 적었으면 답이 아니다. 답이 오기 전의 재시도는 이 칸들에 남지 않는다.
    if (result === null || result.is_error !== false || result.subtype !== "success" || API_FAILURE.some((key) => isStated(result[key]))) {
      const pick = (key: string) => result?.[key] ?? this.error[key];
      const [status, codes] = [pick("api_error_status"), [pick("api_error"), pick("api_error_code")]];
      if (result?.stop_reason === "refusal" || codes.some((code) => REFUSAL_ERRORS.has(code))) return "refused";
      if (status === 403 && codes.includes("request_forbidden")) return "request_forbidden";
      return classifyError(this.error.error, status, codes) ?? (result === null ? "no_result" : result.subtype === "success" ? "api_error" : "execution_error");
    }
    // 흐름의 message_delta가 정상으로 끝났다고 했어도 마지막 결과의 말이 다르면 믿지 않는다.
    if (isStated(result.stop_reason) && !FINISHED.has(result.stop_reason)) return UNFINISHED.get(result.stop_reason) ?? "unfinished";
    if (!ok) return "exit_nonzero";
    if (!this.asked) return "usage_unknown";
    return this.finished && typeof result.result === "string" ? null : "unfinished";
  }

  private stop(reason: Failure): void {
    this.halt ??= reason;
  }

  private pushSystem(event: Json): void {
    const { subtype } = event;
    // init 앞에 와도 훅이 돈 것이다.
    if (typeof subtype === "string" && subtype.startsWith("hook_")) return this.stop("mismatch_hooks");
    if (subtype === "model_fallback" || subtype === "model_refusal_fallback") return this.stop("mismatch_model");
    if (subtype !== "init") return;
    if (this.started) return this.stop("invalid_stream");
    this.started = true;
    const what = this.initMismatch(event);
    if (what !== null) this.stop(`mismatch_${what}`);
  }

  private initMismatch(init: Json): Mismatch | null {
    if (!isEmptyList(init.tools)) return "tools";
    if (!isEmptyList(init.mcp_servers)) return "mcp";
    if (!isEmptyList(init.skills)) return "skills";
    if (!isEmptyList(init.plugins)) return "plugins";
    if (init.permissionMode !== "dontAsk") return "permission_mode";
    if (init.model !== this.expected.model) return "model";
    // 구독 자격이면 none이다. API 키를 쓰면 그 키의 출처가 온다.
    if (init.apiKeySource !== "none") return "credential_source";
    if (init.claude_code_version !== this.expected.version) return "version";
    return init.session_id === this.expected.sessionId ? null : "session";
  }

  // 함정: 답이 토큰 상한에서 끊기거나 모델이 거절하면 Claude Code가 그 뜻의 말을 지어 다시 묻는다. 끝난 까닭이 온 자리에서 멈춘다.
  private pushStream(event: Json): void {
    if (event.type === "message_start") {
      // 앞 응답이 끊긴 것이어도 멈춘다: 응답마다 입력을 따로 견주면 둘의 합이 상한을 넘을 수 있다.
      if (this.asked) return this.stop("asked_again");
      this.asked = true;
      const message = record(event.message);
      // assistant 줄 없이 끝나는 흐름에서는 누가 답했는지가 여기에만 있다. init과 result의 모델은 부탁한 이름이라 근거가 못 된다.
      if (!this.sameModel(message.model)) return this.stop("mismatch_model");
      const usage = record(message.usage);
      const parts = [usage.input_tokens, usage.cache_creation_input_tokens ?? 0, usage.cache_read_input_tokens ?? 0];
      if (!parts.every(isCount)) return this.stop("usage_unknown");
      if (parts.reduce((sum, part) => sum + part, 0) > this.expected.inputTokens) this.stop("input_tokens");
    } else if (event.type === "content_block_start") {
      if (isCall(event.content_block)) this.stop("tool_use");
    } else if (event.type === "message_delta") {
      const reason = record(event.delta).stop_reason;
      if (!FINISHED.has(reason)) return this.stop(UNFINISHED.get(reason) ?? "unfinished");
      const output = record(event.usage).output_tokens;
      if (!this.asked || !isCount(output)) return this.stop("usage_unknown");
      if (output > this.expected.outputTokens) return this.stop("output_tokens");
      this.finished = true;
    }
  }

  private pushAssistant(event: Json): void {
    const message = record(event.message);
    if (list(message.content).some(isCall)) return this.stop("tool_use");
    // 지어낸 오류 줄은 까닭을 읽으려고 지나 보낸다. 모델을 확인한 근거는 message_start다.
    if (message.model !== SYNTHETIC_MODEL && !this.sameModel(message.model)) return this.stop("mismatch_model");
    if (event.error !== undefined) this.error = event;
  }

  // API는 별칭 없는 이름에 날짜를 붙여 답하기도 한다.
  private sameModel(model: unknown): boolean {
    const { model: expected } = this.expected;
    if (model === expected) return true;
    return typeof model === "string" && model.startsWith(`${expected}-`) && /^\d{8}$/.test(model.slice(expected.length + 1));
  }
}
