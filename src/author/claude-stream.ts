// Claude Code의 stream-json을 읽어 작성 실행의 끝을 닫힌 값으로 판정한다. 첫 줄(init)이 정한 것과 다르면 곧바로 멈출 까닭을 낸다.
// 구조화된 칸만 본다. 오류의 글, 모델의 글, 도구의 입력과 출력은 읽지 않는다: 자격이나 남이 쓴 글이 섞일 수 있고, 글의 "401"은 근거가 아니다.
// 줄의 꼴은 잰 판(claude.ts의 CLAUDE_VERSION)에 묶인다. 판을 올리면 다시 잰다(claude.md).
import { latestResetSeconds } from "../claude/limit-reset.ts";
import { type RoleUsage, sumCounts } from "../claude/role-usage.ts";
import { failedByApi, isCompleted, sameModel } from "../claude/stream-lines.ts";
import { creditsOn } from "../claude/usage-credits.ts";
import { visible } from "./result.ts";

export const TOOLS = ["Bash", "Read", "Edit", "Write"] as const;
// --json-schema가 더하는 출력 도구. 작업 도구가 아니다.
export const OUTPUT_TOOL = "StructuredOutput";
// Claude Code가 API 오류를 알리려고 지어내는 assistant 줄의 모델 이름.
export const SYNTHETIC_MODEL = "<synthetic>";

// 정한 것과 어긋난 자리.
export type Mismatch =
  | "tools"
  | "permission_mode"
  | "sandbox"
  | "mcp"
  | "skills"
  | "plugins"
  | "model"
  | "credential_source"
  | "version"
  | "session"
  | "hooks"
  // 정한 도구 밖의 부름.
  | "tool_use"
  // Claude Code가 스스로 다른 모델로 넘어갔다.
  | "model_switched";

export type Failure =
  // 줄이 JSON 객체가 아니거나, init이나 result가 둘이거나, 모델의 줄이나 result가 init보다 먼저 왔거나, result 뒤에 턴이 이어졌거나, 출력의 끝을 보지 못했다.
  | "invalid_stream"
  // init 없이 끝났다. 샌드박스를 세우지 못한 끝도 이것이다.
  | "no_init"
  | "no_result"
  // request_forbidden이 붙은 403도 이것이다.
  | "api_error"
  | "execution_error"
  | "exit_nonzero"
  // 출력이 정한 꼴이 아니거나, 마지막 응답이 모델이 스스로 끝낸 것이 아니다(출력 상한 등).
  | "invalid_output"
  | "output_limit"
  // 계정의 추가 과금이 켜져 있다.
  | "usage_credits"
  // 흐름에서 센 입력이 정해 둔 상한을 넘었다.
  | "token_limit"
  // 상한이 있는데 응답의 입력을 셀 수 없다. 세지 못한 채 두면 상한이 듣지 않는다.
  | "usage_unknown"
  // 모델의 출력에 자격이 들어 있다.
  | "credential_in_output";

export interface Note {
  readonly text: string;
  // 모델이 쓴 글 그대로다. 저장소의 경로인지는 쓰는 쪽이 검사한다. 모르면 빈 글이다.
  readonly path: string;
  // 1부터 센 줄. 모르면 0.
  readonly line: number;
}

export interface AuthorOutput {
  readonly status: "completed" | "needs_input" | "cannot_complete";
  readonly summary: string;
  readonly question: string;
  readonly options: readonly string[];
  readonly checks: readonly Note[];
  readonly risks: readonly Note[];
}

export type StreamEnd =
  // 모델이 출력까지 내고 스스로 끝냈다. 일을 해냈는지는 output.status가 말한다.
  | { readonly kind: "finished"; readonly output: AuthorOutput }
  // billing은 사람이 결제를 풀어야 한다. resetsAt은 거절된 창이 모두 풀리는 시각(unix 초)이고 모르면 null이다.
  | { readonly kind: "limited"; readonly cause: "rate_limit" | "billing"; readonly resetsAt: number | null }
  | { readonly kind: "login_failed" }
  | { readonly kind: "refused" }
  | { readonly kind: "mismatch"; readonly what: Mismatch }
  | { readonly kind: "failed"; readonly reason: Failure };

const NOTE_LIMITS = { items: 10, textChars: 300 } as const;
const OPTION_LIMITS = { min: 2, max: 4, chars: 100 } as const;
const TEXT_LIMITS = { summaryChars: 1_500, questionChars: 500 } as const;

const NOTES_SCHEMA = (description: string) => ({
  type: "array",
  description: `${description} ${NOTE_LIMITS.items}개 이하.`,
  items: {
    type: "object",
    additionalProperties: false,
    required: ["text", "path", "line"],
    properties: {
      text: { type: "string", description: `${NOTE_LIMITS.textChars}자 이하` },
      path: { type: "string", description: "저장소 안 상대 경로. 모르면 빈 문자열." },
      line: { type: "integer", description: "1부터 센 줄. 모르면 0." },
    },
  },
});

export const OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["status", "summary", "question", "options", "checks", "risks"],
  properties: {
    status: { type: "string", enum: ["completed", "needs_input", "cannot_complete"] },
    summary: { type: "string", description: `${TEXT_LIMITS.summaryChars}자 이하` },
    question: { type: "string", description: `needs_input일 때만 채운다(${TEXT_LIMITS.questionChars}자 이하). 그 밖에는 빈 문자열.` },
    options: {
      type: "array",
      items: { type: "string" },
      description: `needs_input일 때만 서로 다른 선택지 ${OPTION_LIMITS.min}~${OPTION_LIMITS.max}개(각 ${OPTION_LIMITS.chars}자 이하). 그 밖에는 빈 목록.`,
    },
    checks: NOTES_SCHEMA("확인할 것: 묻지 않고 가정한 내용."),
    risks: NOTES_SCHEMA("남은 위험."),
  },
} as const;

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const record = (value: unknown): Json => (isRecord(value) ? value : {});
const isEmptyList = (value: unknown): boolean => Array.isArray(value) && value.length === 0;
const hasExactly = (value: Json, keys: readonly string[]): boolean => Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
// 코드 포인트로 자른다. UTF-16으로 자르면 글자가 반쪽이 된다.
const clip = (text: string, max: number): string => {
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join("")}…`;
};

function parseNotes(value: unknown): Note[] | null {
  if (!Array.isArray(value)) return null;
  const notes: Note[] = [];
  for (const item of value as unknown[]) {
    if (!isRecord(item) || !hasExactly(item, ["text", "path", "line"])) return null;
    const { text, path, line } = item;
    if (typeof text !== "string" || typeof path !== "string" || typeof line !== "number") return null;
    if (text.trim() === "") continue;
    notes.push({ text: clip(text, NOTE_LIMITS.textChars), path, line: Number.isSafeInteger(line) && line > 0 ? line : 0 });
  }
  return notes.slice(0, NOTE_LIMITS.items);
}

// 고를 수 없는 질문은 사람이 답하지 못한다. 결과에 적히는 모습으로 견준다. 선택지는 자르지 않고 받지 않는다: 잘리면 서로 다른 둘이 같은 글이 될 수 있다.
function optionsOk(options: readonly string[]): boolean {
  const { min, max, chars } = OPTION_LIMITS;
  const shown = options.map(visible);
  const fits = options.every((option, at) => shown[at] !== "" && [...option].length <= chars);
  return fits && options.length >= min && options.length <= max && new Set(shown).size === options.length;
}

// 칸이 빠지거나 더 있거나 꼴이 다르면 null. 요약과 메모는 길이와 개수만 넘치면 자른다: 요약이 길다고 한 일을 버리지 않는다.
export function parseOutput(value: unknown): AuthorOutput | null {
  if (!isRecord(value) || !hasExactly(value, OUTPUT_SCHEMA.required)) return null;
  const { status, summary, question, options } = value;
  if (status !== "completed" && status !== "needs_input" && status !== "cannot_complete") return null;
  if (typeof summary !== "string" || typeof question !== "string") return null;
  if (!Array.isArray(options) || !options.every((option) => typeof option === "string")) return null;
  const asks = status === "needs_input";
  if (asks !== (visible(question) !== "")) return null;
  if (asks && !optionsOk(options)) return null;
  const checks = parseNotes(value.checks);
  const risks = parseNotes(value.risks);
  if (checks === null || risks === null) return null;
  return {
    status,
    summary: clip(summary, TEXT_LIMITS.summaryChars),
    // 원문 그대로 넘긴다: 여기서 자르면 보이지 않는 글자가 길이를 채워 질문이 사라지고, 비밀 검사는 잘린 비밀을 알아보지 못한다. 결과가 보이는 글로 자른다.
    question,
    options: asks ? options : [],
    checks,
    risks,
  };
}

const LOGIN_KINDS: ReadonlySet<unknown> = new Set(["authentication_failed", "oauth_org_not_allowed", "account_on_hold", "verification_required"]);
const LIMIT_KINDS: ReadonlyMap<unknown, "rate_limit" | "billing"> = new Map([
  ["rate_limit", "rate_limit"],
  ["billing_error", "billing"],
]);
// 결제 쪽 식별자. 낱말 경계로만 맞춘다: credential은 credit이 아니다.
const BILLING_CODE = /(?:^|_)(?:billing|credit|spend)(?:_|$)/;
export const REFUSAL_ERRORS: ReadonlySet<unknown> = new Set(["dlp_request_denied", "safety_monitor_blocked"]);
const SWITCHES: ReadonlySet<unknown> = new Set(["model_refusal_fallback", "model_fallback"]);
// 모델이 스스로 끝낸 턴의 stop_reason. 출력 도구로 끝난 턴은 tool_use, 그 뒤에 말을 더한 턴은 나머지 둘이다.
const FINISHED: ReadonlySet<unknown> = new Set(["tool_use", "end_turn", "stop_sequence"]);

// 오류의 종류(assistant 줄의 error)가 먼저이고, 종류를 모를 때만 HTTP 상태를 본다.
export function classifyError(kind: unknown, status: unknown, codes: readonly unknown[]): "login_failed" | "rate_limit" | "billing" | null {
  // 함정: Claude Code는 이 403에도 authentication_failed를 붙인다. 모델 중계가 정책으로 거절한 것(허용하지 않은 모델 등)도 같은 꼴이라 자격이 틀렸다는 근거가 못 된다.
  if (status === 403 && codes.includes("request_forbidden")) return null;
  if (LOGIN_KINDS.has(kind)) return "login_failed";
  if (codes.some((code) => typeof code === "string" && BILLING_CODE.test(code))) return "billing";
  const named = LIMIT_KINDS.get(kind);
  if (named !== undefined) return named;
  if (typeof kind === "string" && kind !== "unknown") return null;
  if (status === 401 || status === 403) return "login_failed";
  return status === 429 ? "rate_limit" : status === 402 ? "billing" : null;
}

export interface Expected {
  readonly model: string;
  readonly version: string;
  readonly sessionId: string;
}

export class AuthorStream {
  // 모델을 곧바로 끝낼 까닭. 서면 뒤의 줄을 읽지 않는다.
  halt: StreamEnd | null = null;

  private started = false;
  // 부탁한 모델이 쓴 줄을 하나는 봤다. init과 result의 모델은 부탁한 이름이라 누가 답했는지의 근거가 못 된다.
  private answered = false;
  // 한 응답의 도구 부름마다 같은 ID로 assistant 줄이 온다. ID가 빠지면 응답 수만 모른다.
  private responseIds: Set<string> | null = new Set();
  // 응답마다 한 번 더한 입력, 캐시 쓰기, 캐시 읽기. 하나라도 세지 못하면 null이다.
  // 출력은 세지 못한다: 이 줄의 output_tokens는 응답이 시작될 때 자리만 채운 값이다. 도우미 모델과 대화 압축의 요청은 줄이 오지 않는다.
  private counted: number | null = 0;
  // 출력 도구를 부른 응답들과, 그 부름의 ID.
  private readonly finishing = new Set<string | null>();
  private readonly outputCalls = new Set<unknown>();
  private result: Json | null = null;
  // 마지막 assistant 줄의 오류와 끝난 까닭. result에 없는 칸을 여기서 채운다.
  private error: Json = {};
  private detail: Json = {};
  private stopReason: unknown = null;
  private refusal = false;
  private resetsAt: number | null = null;

  // stopTokens가 null이면 어떤 줄이 와도 토큰 때문에 멈추지 않는다.
  constructor(private readonly expected: Expected, private readonly stopTokens: number | null = null) {}

  push(line: string): void {
    if (this.halt !== null || line.trim() === "") return;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      return this.fail("invalid_stream");
    }
    if (!isRecord(event)) return this.fail("invalid_stream");
    const { type } = event;
    if (type === "system") return this.pushSystem(event);
    // 샌드박스를 세우지 못하면 init 없이 result 한 줄로 끝난다. 끝날 때까지 두고 finish가 no_init으로 닫는다.
    if (!this.started && type === "assistant") return this.fail("invalid_stream");
    if (this.started && !this.sameSession(event, type === "assistant" || type === "result")) return this.stop("session");
    // result는 턴의 마지막 줄이다. 뒤에 턴이 이어지면 앞의 result는 끝이 아니고, 그 줄의 모델은 앞의 출력을 쓴 모델이 아니다.
    if (this.result !== null && (type === "assistant" || type === "user")) return this.fail("invalid_stream");
    if (type === "assistant") this.pushAssistant(event);
    else if (type === "user") this.pushUser(event);
    else if (type === "result") {
      if (this.result !== null) return this.fail("invalid_stream");
      this.result = event;
    } else if (type === "rate_limit_event") {
      if (creditsOn(event)) return this.fail("usage_credits");
      // 마지막 거절의 것만 남긴다. 앞의 거절은 다른 한도의 것일 수 있다.
      // 뒤에 온 허용 줄로 지우지 않는다: 다른 창의 허용일 수 있고, 거절된 창이 다시 허용된 줄의 꼴은 잰 적이 없다.
      if (record(event.rate_limit_info).status === "rejected") this.resetsAt = latestResetSeconds(event);
    }
  }

  // usage는 주 모델의 턴만 센다. 새 세션 하나로 끝나는 작성은 modelUsage에 도우미 모델까지 누적된다.
  // 상한이 있으면 흐름에서 센 입력을 함께 준다. 결과의 입력(used에서 output을 뺀 값)과 다르면 세는 법이 어긋난 것이다.
  usage(): RoleUsage | null {
    if (this.halt?.kind === "failed" && this.halt.reason === "invalid_stream") return null;
    const responses = this.responseIds?.size || null;
    const counted = this.stopTokens === null ? {} : { counted: this.counted };
    if (this.result === null || this.result.session_id !== this.expected.sessionId) {
      // 우리가 끝내면 마지막 결과가 오지 않는다. 흐름에서 센 입력만 알고 출력은 모른다.
      return this.stopTokens === null || responses === null ? null : { used: this.counted, responses, output: null, ...counted };
    }
    const models = Object.values(record(this.result.modelUsage));
    if (models.length === 0) return { used: null, responses, output: null, ...counted };
    let used: number | null = 0;
    let output: number | null = 0;
    for (const model of models) {
      const row = record(model);
      used = sumCounts(used, row.inputTokens, row.cacheCreationInputTokens, row.cacheReadInputTokens, row.outputTokens);
      output = sumCounts(output, row.outputTokens);
    }
    return { used, responses, output, ...counted };
  }

  // 출력이 모두 오고 프로세스가 끝난 뒤에 부른다. ok는 0으로 끝났다는 뜻이다.
  finish(ok: boolean): StreamEnd {
    if (this.halt !== null) return this.halt;
    if (!this.started) return { kind: "failed", reason: "no_init" };
    const { result } = this;
    if (result === null || !isCompleted(result)) {
      if (this.refused()) return { kind: "refused" };
      const pick = (key: string) => result?.[key] ?? this.detail[key];
      const cause = classifyError(this.error.error, pick("api_error_status"), [pick("api_error"), pick("api_error_code")]);
      if (cause === "login_failed") return { kind: "login_failed" };
      if (cause !== null) return { kind: "limited", cause, resetsAt: this.resetsAt };
      return { kind: "failed", reason: result === null ? "no_result" : failedByApi(result) ? "api_error" : "execution_error" };
    }
    if (!ok) return { kind: "failed", reason: "exit_nonzero" };
    // 거절된 턴도 성공으로 끝날 수 있다. 결과가 거절이라고 적었으면 그 앞에 낸 출력이 남아 있어도 거절이다.
    const empty = result.structured_output === undefined || result.structured_output === null;
    if (result.stop_reason === "refusal" || (empty && this.refused())) return { kind: "refused" };
    const output = FINISHED.has(result.stop_reason) ? parseOutput(result.structured_output) : null;
    if (output === null) return { kind: "failed", reason: "invalid_output" };
    return this.answered ? { kind: "finished", output } : { kind: "mismatch", what: "model" };
  }

  private fail(reason: Failure): void {
    this.halt ??= { kind: "failed", reason };
  }

  private stop(what: Mismatch): void {
    this.halt ??= { kind: "mismatch", what };
  }

  // 이벤트의 종류는 판이 늘릴 수 있어, 꼭 있어야 하는 줄 밖에서는 세션이 적혀 있을 때만 견준다.
  private sameSession(event: Json, required: boolean): boolean {
    return event.session_id === undefined ? !required : event.session_id === this.expected.sessionId;
  }

  private refused(): boolean {
    return this.refusal || (this.result?.stop_reason ?? this.stopReason) === "refusal" || REFUSAL_ERRORS.has(this.result?.api_error ?? this.detail.api_error);
  }

  private pushSystem(event: Json): void {
    const { subtype } = event;
    // init 앞에 와도 훅이 돈 것이다.
    if (typeof subtype === "string" && subtype.startsWith("hook_")) return this.stop("hooks");
    if (subtype === "init") {
      // 결과가 먼저 왔으면 이 실행의 것인지 확인하지 못한 채 받아 둔 것이다.
      if (this.started || this.result !== null) return this.fail("invalid_stream");
      this.started = true;
      const what = this.initMismatch(event);
      if (what !== null) this.stop(what);
      return;
    }
    if (SWITCHES.has(subtype)) return this.stop("model_switched");
    if (this.started && !this.sameSession(event, false)) return this.stop("session");
    if (subtype === "model_refusal_no_fallback") this.refusal = true;
  }

  private initMismatch(init: Json): Mismatch | null {
    const allowed: readonly string[] = [...TOOLS, OUTPUT_TOOL];
    const tools: readonly unknown[] = Array.isArray(init.tools) ? init.tools : [];
    if (tools.length !== allowed.length || !allowed.every((name) => tools.includes(name))) return "tools";
    // 묻지 않고 허락하는 방식이면 --allowedTools의 쓰기 규칙이 뜻을 잃는다.
    if (init.permissionMode !== "default") return "permission_mode";
    if (init.sandbox_enabled !== true) return "sandbox";
    if (!isEmptyList(init.mcp_servers)) return "mcp";
    if (!isEmptyList(init.skills)) return "skills";
    if (!isEmptyList(init.plugins)) return "plugins";
    if (init.model !== this.expected.model) return "model";
    // 구독 자격이면 none이다. API 키를 쓰면 그 키의 출처가 온다.
    if (init.apiKeySource !== "none") return "credential_source";
    if (init.claude_code_version !== this.expected.version) return "version";
    return init.session_id === this.expected.sessionId ? null : "session";
  }

  private pushAssistant(event: Json): void {
    const message = record(event.message);
    const content: readonly unknown[] = Array.isArray(message.content) ? message.content : [];
    let works = false;
    let outputs = false;
    for (const block of content) {
      // server_tool_use, mcp_tool_use처럼 tool_use로 끝나는 것은 모두 도구 부름이다.
      if (!isRecord(block) || typeof block.type !== "string" || !block.type.endsWith("tool_use")) continue;
      if (block.name !== OUTPUT_TOOL && !(TOOLS as readonly unknown[]).includes(block.name)) return this.stop("tool_use");
      if (block.name === OUTPUT_TOOL) {
        outputs = true;
        this.outputCalls.add(block.id);
      } else works = true;
    }
    const id = typeof message.id === "string" && message.id !== "" ? message.id : null;
    // 지어낸 오류 줄은 까닭을 읽으려고 지나 보내되 모델의 답으로 치지 않는다.
    if (sameModel(message.model, this.expected.model)) {
      this.answered = true;
      if (id === null) this.counted = this.responseIds = null;
      else if (this.responseIds !== null && !this.responseIds.has(id)) {
        this.responseIds.add(id);
        const { input_tokens, cache_creation_input_tokens, cache_read_input_tokens } = record(message.usage);
        this.counted = sumCounts(this.counted, input_tokens, cache_creation_input_tokens, cache_read_input_tokens);
      }
    } else if (message.model !== SYNTHETIC_MODEL) return this.stop("model");
    if (event.error !== undefined) this.error = event;
    if (["api_error", "api_error_status", "api_error_code"].some((key) => event[key] !== undefined && event[key] !== null)) this.detail = event;
    if (message.stop_reason !== undefined && message.stop_reason !== null) this.stopReason = message.stop_reason;
    if (outputs) this.finishing.add(id);
    // 함정: 도구의 결과를 기다렸다 멈추면 늦다. Claude Code는 응답이 다 오기 전에도 도구를 돌리고, 마지막 결과를 적자마자 다음 요청을 보낸다.
    // 그래서 작업 도구를 먼저 부르고 출력 도구를 나중에 부르는 응답은 출력을 보기 전에 멈춘다. 이 흐름에는 응답이 끝났다는 줄이 없다.
    if (works && !(outputs || (id !== null && this.finishing.has(id)))) this.checkLimit();
  }

  // 출력 도구가 거절되면 Claude Code가 응답을 새로 연다. 끝낸 일이 아니므로 넘었으면 여기서 멈춘다.
  private pushUser(event: Json): void {
    const { content } = record(event.message);
    if (!Array.isArray(content)) return;
    if (content.some((block) => isRecord(block) && block.type === "tool_result" && block.is_error === true && this.outputCalls.has(block.tool_use_id))) this.checkLimit();
  }

  private checkLimit(): void {
    if (this.stopTokens === null) return;
    if (this.counted === null) this.fail("usage_unknown");
    else if (this.counted > this.stopTokens) this.fail("token_limit");
  }
}
