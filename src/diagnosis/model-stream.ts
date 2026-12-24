// Claude Code의 stream-json 출력을 읽어 토큰을 세고, 모델에게 광고된 도구를 확인하고, 메모의 글을 모은다.
// 근거는 code.claude.com/docs의 agent-sdk/cost-tracking과 agent-sdk/streaming-output이다.
// - 입력(캐시 쓰기와 읽기 포함)은 응답이 시작될 때 message_start에 온다. 그 응답이 부른 도구가 돌기 전이다.
// - 함정: assistant 메시지의 output_tokens는 자리만 채운 값이다. 진짜 출력은 응답 끝의 message_delta에 온다. 그래서 --include-partial-messages가
//   있어야 하고, 응답이 흐르는 동안의 출력은 받은 글의 크기로 어림했다가 message_delta에서 실제 값으로 바꾼다.
import type { Limits, Stop } from "./limits.ts";
import { MODEL_TOOLS } from "./relay-routes.ts";

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const count = (value: unknown): number | null => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null);
// 한글 한 글자가 세 바이트이고 토큰 하나를 넘기도 한다.
const outputOfBytes = (bytes: number): number => Math.ceil(bytes / 3);

export class ModelStream {
  // 시작한 응답의 수.
  message = 0;
  readonly calls: string[] = [];
  context = 0;
  // 조회를 더 하지 않고 메모로 넘어갈 까닭.
  close: Stop | null = null;
  // 모델을 곧바로 끝낼 까닭.
  halt: Stop | null = null;
  // Claude Code가 결과를 내고 끝났다.
  finished = false;

  private input = 0;
  private settledOutput = 0;
  private flowingBytes = 0;
  private largestOutput = 0;
  // 응답이 끝까지 온 글. 마지막 도구 부름 뒤의 것만 메모다: 그 앞의 글은 조사 도중의 혼잣말이다.
  private text = "";
  private textEnded = true;
  private toolsChecked = false;
  private readonly seen = new Set<unknown>();

  constructor(private readonly limits: Pick<Limits, "tokens" | "outputTokens" | "memoOutputTokens">) {}

  get output(): number {
    return this.settledOutput + outputOfBytes(this.flowingBytes);
  }

  get used(): number {
    return this.input + this.output;
  }

  // 메모로 쓸 글. 쓰다 끊긴 마지막 줄은 뜻이 뒤집힐 수 있어 버린다.
  get memo(): string {
    return this.textEnded ? this.text : this.text.slice(0, this.text.lastIndexOf("\n") + 1);
  }

  push(event: unknown): void {
    if (!isRecord(event)) return;
    if (event.type === "system" && event.subtype === "init") this.checkTools(event.tools);
    else if (event.type === "stream_event" && isRecord(event.event)) this.pushStream(event.event);
    else if (event.type === "assistant" && isRecord(event.message)) this.checkSeen(event.message);
    else if (event.type === "result") this.finished = true;
  }

  private stop(reason: Stop): void {
    this.halt ??= reason;
  }

  private checkTools(tools: unknown): void {
    this.toolsChecked = true;
    const names: readonly unknown[] = Array.isArray(tools) ? tools : [];
    if (names.some((name) => !MODEL_TOOLS.includes(name as string))) this.stop("tools_unexpected");
    else if (MODEL_TOOLS.some((name) => !names.includes(name))) this.stop("tools_missing");
  }

  // 흐름에서 시작을 보지 못한 응답은 토큰을 세지 못했다. Claude Code가 지어낸 오류 글은 모델의 응답이 아니다.
  private checkSeen(message: Json): void {
    if (message.model !== "<synthetic>" && !this.seen.has(message.id)) this.stop("usage_unknown");
  }

  private pushStream(event: Json): void {
    switch (event.type) {
      case "message_start": {
        if (!this.toolsChecked) this.stop("tools_unexpected");
        const message = isRecord(event.message) ? event.message : {};
        const usage = isRecord(message.usage) ? message.usage : {};
        const parts = [count(usage.input_tokens), count(usage.cache_creation_input_tokens ?? 0), count(usage.cache_read_input_tokens ?? 0)];
        if (parts.some((part) => part === null)) return this.stop("usage_unknown");
        this.seen.add(message.id);
        this.message += 1;
        this.context = parts.reduce<number>((sum, part) => sum + part!, 0);
        this.input += this.context;
        // 앞 응답이 message_delta 없이 끊겼으면 어림한 값을 그대로 확정한다.
        this.settledOutput = this.output;
        this.flowingBytes = 0;
        this.textEnded = true;
        break;
      }
      case "content_block_start": {
        const block = isRecord(event.content_block) ? event.content_block : {};
        if (block.type === "tool_use") {
          this.text = "";
          if (typeof block.id === "string") this.calls.push(block.id);
        } else if (block.type === "text") {
          this.textEnded = false;
        }
        break;
      }
      case "content_block_delta": {
        const delta = isRecord(event.delta) ? event.delta : {};
        for (const piece of [delta.text, delta.partial_json, delta.thinking]) if (typeof piece === "string") this.flowingBytes += Buffer.byteLength(piece);
        if (delta.type === "text_delta" && typeof delta.text === "string") this.text += delta.text;
        break;
      }
      case "message_delta": {
        const output = count(isRecord(event.usage) ? event.usage.output_tokens : undefined);
        if (output === null) return this.stop("usage_unknown");
        this.settledOutput += output;
        this.largestOutput = Math.max(this.largestOutput, output);
        this.flowingBytes = 0;
        break;
      }
      case "message_stop":
        this.textEnded = true;
        break;
    }
    if (this.used >= this.limits.tokens) this.stop("tokens");
    else if (this.output >= this.limits.outputTokens) this.stop("output");
    // 모델은 다음 부름이 거절돼야 닫힌 것을 안다. 그 헛부름 하나의 출력까지 남긴다.
    if (this.output + this.largestOutput + this.limits.memoOutputTokens >= this.limits.outputTokens) this.close ??= "output";
  }
}
