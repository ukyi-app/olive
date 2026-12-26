// 모델의 도구 호출 한 건을 감독에 보내고 답을 돌려준다(설계 2.5, 계약 src/contract/session-io.md).
//   도구 소켓(tool-socket.ts)의 요청 → 이름·인자·실행 확인 → tool_call(서명 메타) + 같은 연결의 값 틀(인자) → tool_result 메타 + 값 틀 → 대조 → 답
//
// - 모델 인자는 값 틀로만 나간다. 메타에는 call_id·run_id·처리 중 입력·도구 이름·digest·길이만 있다. 인자·결과는 메모리에만 있고
//   저장소·로그·outbox에 두지 않는다(로그에는 call_id·도구 이름·결과 이름만).
// - 실행 ID는 이 세대에 시작된(첫 idle을 본) 실행이고, 처리 중 입력은 그 실행에 마지막으로 넣었거나 넣지 않고
//   글로 답하기로 적은 입력이다(store.latestInput). 모델 인자에서 오지 않는다.
// - 도구 호출은 연결을 넘지 않는다: 보낸 연결이 끊기면 supervisor_unavailable로 답하고 같은 call_id를 다시 보내지 않는다. 답은 같은
//   연결의 tool_result만 받는다. 감독이 답하지 않으면 TOOL_WAIT_MS 뒤 timeout이다.
// - 실패마다 다른 이름(tool-wire.ts의 TOOL_ERRORS)으로 돌려준다. 실행기가 멈추는 중이면 받지 않는다(stopping).
import { randomUUID } from "node:crypto";
import { checkValue, type ToolCall, type ToolResult, VALUE_MAX_BYTES, valueDigestOf, type ValueMeta, valueMetaOf } from "../contract/session-io/index.ts";
import type { DecodedValue } from "../transport/framing.ts";
import type { SessionStore } from "./store.ts";
import { quietLog } from "./quiet-log.ts";
import { TOOL_NAMES, type ToolError, type ToolReply } from "./tool-wire.ts";

// 감독의 답을 기다리는 상한. 감독이 답하지 않는 호출(메타 시한 안에 값 틀이 오지 않음 등)은 이 한도가 모델이 기다리는 시간의 끝이다.
// 답 도구는 현관에 답 글을 맡기고 받았다는 답까지 기다리므로 원문 요청 예산(30초)보다 넉넉히 잡은 값이다.
export const TOOL_WAIT_MS = 60_000;
// 답을 기다리는 호출의 상한. 넘는 호출은 busy다.
export const TOOL_CALLS_MAX = 8;

export interface SessionToolsOptions {
  readonly store: SessionStore;
  // 지금 세대 표식의 digest.
  readonly markerDigest: string;
  readonly setTimer: (ms: number, fire: () => void) => () => void;
  // 판정 근거를 남기는 한 줄. 인자·결과는 넘기지 않는다.
  readonly log: (line: string) => void;
  // 지금 맞춘 연결의 번호(없으면 null).
  readonly epoch: () => number | null;
  // tool_call 메타를 봉하고 같은 연결에 메타와 값 틀을 차례로 싣는다. 그 연결이 지금 연결이 아니면 싣지 않고 false다.
  readonly transmit: (epoch: number, body: ToolCall, runGeneration: number, value: Uint8Array) => boolean;
}

interface Pending {
  readonly runId: string;
  readonly epoch: number;
  // 검증을 지난 tool_result 메타. 값 틀이 이것과 맞아야 한다.
  meta: ValueMeta | null;
  settle(reply: ToolReply): void;
}

const fail = (code: ToolError): ToolReply => ({ kind: "error", code });

// UTF-8 JSON이면 그 값, 아니면 undefined.
function json(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return undefined;
  }
}
const isObject = (value: unknown) => typeof value === "object" && value !== null && !Array.isArray(value);

export class SessionTools {
  private readonly pending = new Map<string, Pending>();
  private stopped = false;
  // 던져도 호출의 끝(대기 항목 지우기와 답)을 막지 않는다.
  private readonly log: (line: string) => void;

  constructor(private readonly options: SessionToolsOptions) {
    this.log = quietLog(options.log);
  }

  // 실행기가 멈춘다: 기다리는 호출은 stopping으로 끝내고 새 호출을 받지 않는다.
  stop(): void {
    this.stopped = true;
    for (const pending of [...this.pending.values()]) pending.settle(fail("stopping"));
  }

  // 감독의 답을 기다리는 호출이 있는가. 그동안 연결이 끊기면 그 호출은 supervisor_unavailable로 끝난다(disconnected).
  busy(): boolean {
    return this.pending.size > 0;
  }

  // 감독 연결이 바뀌었다(소켓의 closed). 다른 연결로 보낸 호출은 그 답을 받을 수 없다.
  disconnected(): void {
    const epoch = this.options.epoch();
    for (const pending of [...this.pending.values()]) if (pending.epoch !== epoch) pending.settle(fail("supervisor_unavailable"));
  }

  // onSent: 호출을 연결에 실었거나 실었는지 모른다. 부르지 않고 끝났으면 감독은 이 호출을 받지 못한 것이 확실하다.
  async call(name: string, args: Uint8Array, signal: AbortSignal, onSent: () => void = () => {}): Promise<ToolReply> {
    try {
      return await this.forward(name, args, signal, onSent);
    } finally {
      args.fill(0);
    }
  }

  private forward(name: string, args: Uint8Array, signal: AbortSignal, onSent: () => void): Promise<ToolReply> | ToolReply {
    const { store, markerDigest } = this.options;
    if (this.stopped) return fail("stopping");
    if (!TOOL_NAMES.includes(name)) return fail("unknown_tool");
    if (args.length > VALUE_MAX_BYTES) return fail("too_large");
    if (args.length === 0 || !isObject(json(args))) return fail("bad_arguments");
    const runs = store.runs();
    const run = runs.find((r) => r.start?.marker_digest === markerDigest);
    if (run?.stops.length || runs.some((r) => r.stops.some((stop) => stop.marker_digest === markerDigest))) return fail("stopping");
    if (run?.start == null || run.start.started_receipt_id === null || run.start.broken_report_id !== null) return fail("not_running");
    const epoch = this.options.epoch();
    if (epoch === null) return fail("supervisor_unavailable");
    if (this.pending.size >= TOOL_CALLS_MAX) return fail("busy");
    const callId = randomUUID();
    const body: ToolCall = {
      call_id: callId,
      run_id: run.run_id,
      input_job_id: store.latestInput(run.run_id),
      tool: name,
      value_digest: valueDigestOf(args),
      value_length: args.length,
    };
    return new Promise<ToolReply>((resolve) => {
      let cancel: () => void = () => {};
      const onAbort = () => pending.settle(fail("control_unavailable"));
      const pending: Pending = {
        runId: run.run_id,
        epoch,
        meta: null,
        settle: (reply) => {
          if (this.pending.get(callId) !== pending) return;
          this.pending.delete(callId);
          signal.removeEventListener("abort", onAbort);
          try {
            cancel();
          } catch {
            this.log(`도구 호출 ${callId}(${name}): 기다림 상한을 풀지 못했다`);
          }
          this.log(`도구 호출 ${callId}(${name}): ${reply.kind === "result" ? "답을 받았다" : reply.code}`);
          resolve(reply);
        },
      };
      this.pending.set(callId, pending);
      // 함정: 항목이 남으면 busy가 거짓으로 돌아오지 않아 미리 다시 붙기를 막고 TOOL_CALLS_MAX의 자리를 차지한다. 상한을 걸지 못했거나
      // 싣다가 던진 호출도 같은 정리로 끝낸다(상한 없이 기다리지 않는다).
      try {
        cancel = this.options.setTimer(TOOL_WAIT_MS, () => pending.settle(fail("timeout")));
        if (signal.aborted) return onAbort();
        signal.addEventListener("abort", onAbort, { once: true });
        if (this.options.transmit(epoch, body, run.run_generation, args)) onSent();
        else pending.settle(fail("supervisor_unavailable"));
      } catch {
        onSent();
        this.log(`도구 호출 ${callId}(${name}): 상한을 걸거나 싣다가 던졌다`);
        pending.settle(fail("supervisor_unavailable"));
      }
    });
  }

  // 검증을 지난 tool_result 메타. 기다리는 호출이 아니거나, 그 호출을 보낸 연결·실행이 아니면 버린다.
  result(body: ToolResult, epoch: number): void {
    const pending = this.pending.get(body.call_id);
    if (pending === undefined || pending.epoch !== epoch || pending.runId !== body.run_id || pending.meta !== null) {
      this.log(`기다리지 않는 tool_result를 버린다(${body.call_id})`);
      return;
    }
    pending.meta = valueMetaOf("tool_result", body);
  }

  // 이 값 틀의 식별자가 메타를 받은 호출의 것이다(소켓의 값 틀을 입력과 나눈다).
  expects(id: string): boolean {
    return this.pending.get(id)?.meta != null;
  }

  // 소켓이 넘긴 값 틀. 받은 뒤 값의 소유는 여기에 있다. 대조를 지난 값은 답으로 넘기고(도구 소켓이 쓴 뒤 0으로 채운다), 나머지는 0으로 채운다.
  offer(epoch: number, value: DecodedValue): void {
    const pending = this.pending.get(value.id);
    if (pending === undefined || pending.meta === null || pending.epoch !== epoch) {
      value.value.fill(0);
      return;
    }
    if (!checkValue(pending.meta, value).ok || json(value.value) === undefined) {
      value.value.fill(0);
      return pending.settle(fail("bad_result"));
    }
    pending.settle({ kind: "result", value: value.value });
  }
}
