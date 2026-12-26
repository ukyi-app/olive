// codex exec --json이 내는 줄을 읽어 답 하나나 닫힌 이름의 끝을 정한다. 원문(오류의 글, 도구 이름)은 밖으로 내지 않는다.
import { RESULT_MAX_BYTES } from "./instructions.ts";

export type RunFailure =
  // 줄이 JSON이 아니거나, 모르는 이벤트이거나, 차례가 어긋났다.
  | "invalid_stream"
  // 도구를 부르려 했다. 돌지 않았어도 결과를 버린다.
  | "tool_attempted"
  // 서버가 다른 모델로 바꿔 답했다.
  | "model_rerouted"
  | "no_answer"
  | "answer_too_long"
  | "answer_incomplete"
  | "credential_in_answer"
  | "context_exceeded"
  | "access_denied"
  | "overloaded"
  | "server_error"
  | "disconnected"
  // 턴이 실패했는데 까닭의 글이 아는 것이 아니다.
  | "turn_failed"
  | "exit_nonzero"
  | "output_limit"
  // 실행 폴더를 지우지 못했다. 자격이 디스크에 남았을 수 있다.
  | "cleanup_failed";

export type LimitCause = "usage_limit" | "rate_limit" | "not_in_plan";

export type StreamEnd =
  | { readonly kind: "finished"; readonly answer: Uint8Array }
  // 구독의 한도다. 다시 불러도 풀리지 않는다.
  | { readonly kind: "limited"; readonly cause: LimitCause }
  | { readonly kind: "login_failed" }
  | { readonly kind: "failed"; readonly reason: RunFailure };

const failed = (reason: RunFailure): StreamEnd => ({ kind: "failed", reason });
const limited = (cause: LimitCause): StreamEnd => ({ kind: "limited", cause });

// 이벤트에는 오류의 코드가 없고 글만 있다. 이 판의 글을 머리부터 맞춘다. 판을 바꾸면 다시 잰다.
const CAUSES: readonly (readonly [RegExp, StreamEnd])[] = [
  [/^You’ve hit your usage limit|^Your workspace is out of credits\.|^You hit your spend cap |^Quota exceeded\.|^You've reached your spend limit\.|^Your API (?:key|project|organization) has reached its spend limit\./, limited("usage_limit")],
  [/^rate limit exceeded: |^exceeded retry limit, last status: 429 /, limited("rate_limit")],
  [/^To use Codex with your ChatGPT plan, upgrade /, limited("not_in_plan")],
  [/^unexpected status 401 /, { kind: "login_failed" }],
  [/^unexpected status 403 /, failed("access_denied")],
  [/^Selected model is at capacity\.|^Policy-restricted capacity is unavailable\./, failed("overloaded")],
  [/^We’re currently experiencing high demand|^(?:unexpected status|exceeded retry limit, last status:) 5\d\d /, failed("server_error")],
  [/^stream disconnected before completion: |^Connection failed: |^request timed out/, failed("disconnected")],
  [/^Incomplete response returned, /, failed("answer_incomplete")],
  [/^Codex ran out of room in the model's context window\./, failed("context_exceeded")],
];
export const causeOf = (message: string): StreamEnd => CAUSES.find(([pattern]) => pattern.test(message))?.[1] ?? failed("turn_failed");

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const textOf = (value: unknown): string => (isRecord(value) && typeof value.message === "string" ? value.message : "");

type Phase = "before" | "opened" | "turn" | "completed";

export class ReviewStream {
  // 서면 더 읽을 것 없이 프로그램을 끝낸다.
  halt: StreamEnd | null = null;
  #phase: Phase = "before";
  #answer: string | null = null;
  #error: StreamEnd | null = null;

  push(line: string): void {
    if (this.halt !== null) return;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      this.halt = failed("invalid_stream");
      return;
    }
    this.halt = isRecord(event) ? this.#read(event) : failed("invalid_stream");
  }

  #read(event: Record<string, unknown>): StreamEnd | null {
    switch (event.type) {
      case "thread.started":
        return this.#step("before", "opened");
      case "turn.started":
        return this.#step("opened", "turn");
      case "turn.completed":
        return this.#step("turn", "completed");
      case "turn.failed": {
        // 앞서 온 error가 같은 글을 이미 냈다. 없었으면 여기서 읽는다. 한도는 앞의 오류보다 앞선다: 한도인 줄 모르면 다시 부른다.
        const cause = causeOf(textOf(event.error));
        return cause.kind === "limited" ? cause : (this.#error ?? cause);
      }
      case "error": {
        const cause = causeOf(textOf(event));
        if (cause.kind === "limited") return cause;
        // 다시 시도하지 않게 했으므로 오류 뒤에 온 답은 받지 않는다.
        this.#error ??= cause;
        return null;
      }
      case "item.started":
      case "item.updated":
      case "item.completed":
        return isRecord(event.item) ? this.#item(event.item, event.type === "item.completed") : failed("invalid_stream");
      default:
        return failed("invalid_stream");
    }
  }

  #step(from: Phase, to: Phase): StreamEnd | null {
    if (this.#phase !== from) return failed("invalid_stream");
    this.#phase = to;
    return null;
  }

  #item(item: Record<string, unknown>, completed: boolean): StreamEnd | null {
    switch (item.type) {
      case "agent_message":
        if (this.#phase !== "turn" || typeof item.text !== "string") return failed("invalid_stream");
        // 도중의 말과, 뒤에 말이나 도구가 더 올 수 있는 부분 답이다.
        if (item.phase === "commentary" || item.phase === "partial_answer") return null;
        if (item.phase !== undefined && item.phase !== "final_answer") return failed("invalid_stream");
        if (completed) this.#answer = item.text;
        return null;
      case "reasoning":
        return this.#phase === "turn" ? null : failed("invalid_stream");
      case "error":
        // 설정의 경고는 턴이 열리기 전에도 온다.
        if (item.severity === "warning") return this.#phase === "completed" ? failed("invalid_stream") : null;
        return failed(textOf(item).startsWith("model rerouted: ") ? "model_rerouted" : "invalid_stream");
      default:
        // 도구의 종류는 판마다 는다. 아는 이름을 세지 않고 나머지를 모두 도구로 본다.
        return failed(typeof item.type === "string" ? "tool_attempted" : "invalid_stream");
    }
  }

  // 지금까지 읽은 줄과 종료 코드로 이미 정해진 실패. 뒤에 무엇이 더 와도 답이 되지 않는다.
  failure(exitedCleanly: boolean): StreamEnd | null {
    return this.halt ?? this.#error ?? (exitedCleanly ? null : failed("exit_nonzero"));
  }

  // 출력의 끝까지 읽은 뒤에만 부른다.
  finish(exitedCleanly: boolean): StreamEnd {
    const end = this.failure(exitedCleanly);
    if (end !== null) return end;
    if (this.#phase !== "completed") return failed("invalid_stream");
    if (this.#answer === null || this.#answer.trim() === "") return failed("no_answer");
    const answer = new TextEncoder().encode(this.#answer);
    return answer.length > RESULT_MAX_BYTES ? failed("answer_too_long") : { kind: "finished", answer };
  }
}
