// Claude Code의 stream-json 출력을 읽어 토큰을 세고, 모델에게 광고된 도구를 확인하고, 메모의 글을 모은다.
// 근거는 code.claude.com/docs의 agent-sdk/cost-tracking과 agent-sdk/streaming-output이다.
// - 입력(캐시 쓰기와 읽기 포함)은 응답이 시작될 때 message_start에 온다. 그 응답이 부른 도구가 돌기 전이다.
// - 함정: assistant 메시지의 output_tokens는 자리만 채운 값이다. 진짜 출력은 응답 끝의 message_delta에 온다. 그래서 --include-partial-messages가
//   있어야 하고, 응답이 흐르는 동안의 출력은 받은 글의 크기로 어림했다가 message_delta에서 실제 값으로 바꾼다.
import { isCompleted, sameModel } from "../claude/stream-lines.ts";
import { creditsOn } from "../claude/usage-credits.ts";
import { withoutInvisible } from "../secret-scan/scan.ts";
import { type Exit, judgeFailure, type Verdict } from "../supervisor/accounts/judge.ts";
import { type Limits, MODEL, type Stop } from "./limits.ts";
import { parseMemo } from "./memo.ts";
import { CAUSES_TOOL_NAME, MODEL_TOOLS, modelToolName } from "./relay-routes.ts";

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const count = (value: unknown): number | null => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null);
// 한글 한 글자가 세 바이트이고 토큰 하나를 넘기도 한다.
const outputOfBytes = (bytes: number): number => Math.ceil(bytes / 3);

// 모델이 스스로 끝낸 응답. 상한이나 거절로 끝난 응답의 글은 쓰다 만 것이다.
const FINISHED: ReadonlySet<unknown> = new Set(["end_turn", "stop_sequence", "tool_use"]);
// 그 가운데 턴까지 끝낸 것. 도구를 부른 응답 뒤에는 다음 응답이 있어야 한다.
const TURN_FINISHED: ReadonlySet<unknown> = new Set(["end_turn", "stop_sequence"]);

// 턴이 이어지고 있다는 줄. result 뒤에 오면 앞의 result는 그 턴의 끝이 아니다. 상태, 알림, 한도의 경고는 result 뒤에 와도 끝을 되돌리지 않는다.
// 성공한 result 뒤의 message_stop도 그렇다: 응답의 시작 없이 온 것은 이미 끝난 응답의 끝이다.
const TURN_LINES: ReadonlySet<unknown> = new Set(["assistant", "user", "stream_event", "result"]);

type Piece = { text: string; finished: boolean };

// 이름표 뒤에 내용이 하나라도 있는가. 첫 이름표 앞의 글은 parseMemo가 요약에 넣으므로 떼고 본다.
const filled = (text: string): boolean => {
  const lines = text.split("\n");
  const from = lines.findIndex((line) => parseMemo(line) !== null);
  return from !== -1 && Object.values(parseMemo(lines.slice(from).join("\n"))!).some((items) => items.length > 0);
};

export class ModelStream {
  // 시작한 응답의 수.
  message = 0;
  readonly calls: string[] = [];
  context = 0;
  // 조회를 더 하지 않고 메모로 넘어갈 까닭.
  close: Stop | null = null;
  // 모델을 곧바로 끝낼 까닭.
  halt: Stop | null = null;
  // API가 거절한 상태 코드의 갈래. 메모에 적을 문장은 reason이 고르고, 계정의 상태를 정하는 근거는 verdict다.
  failure: Stop | null = null;
  // 부탁한 모델이 쓴 것인지 확인하지 못한 응답이 있다. 조회의 기록과 메모는 그대로 쓸 수 있어 멈추지 않고 메모에 알린다.
  otherModel = false;

  private input = 0;
  private settledOutput = 0;
  private flowingBytes = 0;
  private largestOutput = 0;
  // 응답마다의 글. 마지막 조회 뒤의 것만 메모다: 그 앞의 글은 조사 도중의 혼잣말이다. 원인을 넘기는 도구를 부를 때마다 묶음을 나눈다: 메모를 그 앞에 쓰기도 한다.
  private parts: Piece[][] = [[]];
  private piece: Piece | null = null;
  private toolsChecked = false;
  // 판정에 넘길 줄. 오류의 글이 들어 있으므로 판정의 이름과 시각만 밖으로 낸다. last는 result가 아니라 턴의 마지막 줄이다.
  private last: Json | null = null;
  private failedAssistant: Json | null = null;
  private rejectedLimit: Json | null = null;
  private readonly seen = new Set<unknown>();

  constructor(private readonly limits: Pick<Limits, "tokens" | "outputTokens" | "memoOutputTokens">) {}

  get output(): number {
    return this.settledOutput + outputOfBytes(this.flowingBytes);
  }

  get used(): number {
    return this.input + this.output;
  }

  // 메모로 쓸 글. 묶음이 여럿이면 이름표 뒤에 내용이 하나라도 있는 것 가운데 끝까지 온 마지막 것이고, 끝까지 온 것이 없으면 그 마지막 것이다.
  // 이름표에 내용이 있는 묶음이 없으면 글이 있는 마지막 것이다.
  // dropped: 쓰다 끊긴 줄을 뺐다. ended: 마지막 응답의 글이 끝까지 왔다.
  get written(): { readonly text: string; readonly dropped: boolean; readonly ended: boolean } {
    const all = this.parts.map((pieces) => this.joined(pieces));
    const labelled = all.filter(({ text }) => filled(withoutInvisible(text)));
    return labelled.findLast(({ ended }) => ended) ?? labelled.at(-1) ?? all.findLast(({ text }) => text.trim() !== "") ?? all.at(-1)!;
  }

  // 턴의 마지막 줄이 끝까지 갔다는 result다. 흐름의 응답이 정상으로 끝났다고 했어도 이 줄의 말이 다르면 완료가 아니다.
  // verdict로 보지 않는다: 그 판정은 계정의 상태를 정하는 것이라 빠진 칸을 정상으로 채워 읽는다.
  get settled(): boolean {
    const { last } = this;
    return last?.type === "result" && isCompleted(last) && TURN_FINISHED.has(last.stop_reason);
  }

  // 끊긴 줄은 뜻이 뒤집힐 수 있어, 다음 응답이 그 자리부터 이어 쓴 것만 남긴다. 응답 상한에서 끊기면 Claude Code가 이어 쓰라고 시키지만
  // 모델이 이름표나 빈 줄로 새로 시작하기도 한다. 그대로 이으면 조각에 다른 줄이 붙는다.
  private joined(pieces: readonly Piece[]): ModelStream["written"] {
    let text = "";
    let dropped = false;
    const dropCut = () => {
      const at = text.lastIndexOf("\n") + 1;
      dropped ||= text.slice(at).trim() !== "";
      text = text.slice(0, at);
    };
    pieces.forEach((piece, at) => {
      const first = piece.text.split("\n", 1)[0]!;
      if (pieces[at - 1]?.finished === false && (first.trim() === "" || parseMemo(first) !== null)) dropCut();
      text += piece.text;
    });
    const ended = pieces.at(-1)?.finished ?? true;
    if (!ended) dropCut();
    return { text, dropped, ended };
  }

  // 끝난 모습의 판정. 이 역할의 자격은 구독 토큰(CREDENTIAL_ENV)뿐이다.
  verdict(exit: Exit): Verdict {
    return judgeFailure("subscription", { tool: "headless", exit, last: this.last, assistant: this.failedAssistant, rateLimit: this.rejectedLimit });
  }

  // API가 거절해 모델이 답하지 못했을 때 메모에 적을 문장. 429에는 잠깐의 제한도 들어, 한도라고 적는 것은 판정이 한도로 가렸을 때뿐이다.
  reason(exit: Exit): Stop | null {
    if (this.verdict(exit).cause === "usage_limit_reached") return "model_limited";
    return this.failure === "model_limited" ? "model_throttled" : this.failure;
  }

  // 사건의 꼴이 아니면 false.
  push(event: unknown): boolean {
    if (!isRecord(event)) return false;
    // 먼저 선 까닭도 덮는다. 상한으로 멈춘 끝은 그때까지의 글을 메모로 싣는데, 이 글은 실으면 안 된다.
    if (creditsOn(event)) this.halt = "usage_credits";
    const rejected = event.type === "rate_limit_event" && isRecord(event.rate_limit_info) && event.rate_limit_info.status === "rejected";
    if (rejected) this.rejectedLimit = event;
    else if (event.type === "assistant" && typeof event.error === "string") this.failedAssistant = event;
    const lateStop = event.type === "stream_event" && isRecord(event.event) && event.event.type === "message_stop" && this.verdict("ok").cause === "completed";
    if (rejected || (TURN_LINES.has(event.type) && !lateStop) || (event.type === "system" && event.subtype === "api_retry")) this.last = event;
    if (event.type === "system" && event.subtype === "init") this.checkTools(event.tools);
    else if (event.type === "stream_event" && isRecord(event.event)) this.pushStream(event.event);
    else if (event.type === "assistant" && isRecord(event.message)) this.checkSeen(event.message);
    else if (event.type === "result") this.checkFailure(event.api_error_status);
    return true;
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

  // 코드가 없으면 API의 거절이 아니다.
  private checkFailure(status: unknown): void {
    if (typeof status !== "number") return;
    this.failure = status === 401 || status === 403 ? "model_refused" : status === 429 ? "model_limited" : "model_unavailable";
  }

  // 흐름에서 시작을 보지 못한 응답은 토큰을 세지 못했다. Claude Code가 지어낸 오류 글은 모델의 응답이 아니다.
  private checkSeen(message: Json): void {
    if (message.model === "<synthetic>") return;
    if (!sameModel(message.model, MODEL.name)) this.otherModel = true;
    if (!this.seen.has(message.id)) this.stop("usage_unknown");
  }

  private pushStream(event: Json): void {
    switch (event.type) {
      case "message_start": {
        if (!this.toolsChecked) this.stop("tools_unexpected");
        const message = isRecord(event.message) ? event.message : {};
        const usage = isRecord(message.usage) ? message.usage : {};
        const parts = [count(usage.input_tokens), count(usage.cache_creation_input_tokens ?? 0), count(usage.cache_read_input_tokens ?? 0)];
        if (parts.some((part) => part === null)) return this.stop("usage_unknown");
        if (!sameModel(message.model, MODEL.name)) this.otherModel = true;
        this.seen.add(message.id);
        this.message += 1;
        this.context = parts.reduce<number>((sum, part) => sum + part!, 0);
        this.input += this.context;
        // 앞 응답이 message_delta 없이 끊겼으면 어림한 값을 그대로 확정한다.
        this.settledOutput = this.output;
        this.flowingBytes = 0;
        this.piece = null;
        break;
      }
      case "content_block_start": {
        const block = isRecord(event.content_block) ? event.content_block : {};
        if (block.type === "tool_use") {
          // 도구를 부르기 시작했으면 그 앞의 글은 끝까지 온 것이다.
          if (this.piece !== null) this.piece.finished = true;
          this.parts = block.name === modelToolName(CAUSES_TOOL_NAME) ? [...this.parts, []] : [[]];
          this.piece = null;
          if (typeof block.id === "string") this.calls.push(block.id);
        }
        break;
      }
      case "content_block_delta": {
        const delta = isRecord(event.delta) ? event.delta : {};
        for (const piece of [delta.text, delta.partial_json, delta.thinking]) if (typeof piece === "string") this.flowingBytes += Buffer.byteLength(piece);
        if (delta.type === "text_delta" && typeof delta.text === "string") {
          if (this.piece === null) this.parts.at(-1)!.push((this.piece = { text: "", finished: false }));
          this.piece.text += delta.text;
        }
        break;
      }
      case "message_delta": {
        const output = count(isRecord(event.usage) ? event.usage.output_tokens : undefined);
        if (output === null) return this.stop("usage_unknown");
        this.settledOutput += output;
        this.largestOutput = Math.max(this.largestOutput, output);
        this.flowingBytes = 0;
        if (this.piece !== null) this.piece.finished = FINISHED.has(isRecord(event.delta) ? event.delta.stop_reason : undefined);
        break;
      }
    }
    if (this.used >= this.limits.tokens) this.stop("tokens");
    else if (this.output >= this.limits.outputTokens) this.stop("output");
    // 모델은 다음 부름이 거절돼야 닫힌 것을 안다. 그 헛부름 하나의 출력까지 남긴다.
    if (this.output + this.largestOutput + this.limits.memoOutputTokens >= this.limits.outputTokens) this.close ??= "output";
  }
}
