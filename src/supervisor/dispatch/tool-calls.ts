// 세션 실행기의 도구 호출 받기와 답하기: 세션 입출력 판의 tool_call(서명 메타)과 같은 연결의 값 틀(0x02, 모델 인자의 JSON 바이트)을 짝짓고,
// 도구 이름의 처리기에 넘긴 뒤 그 답을 tool_result(서명 메타)와 값 틀(모델에게 줄 결과의 JSON 바이트)로 같은 연결에 돌려준다.
// 설명 문서는 tool-calls.md다.
//
// 지키는 것:
// 1. 처리기에 넘기는 것은 검증을 지난 메타와 그 메타에 대조한 값뿐이다. 세션·세대는 모델 인자가 아니라 장부의 지금 세션(liveSession)이
//    그 호출의 run_id일 때 그 세션에서 채운다. 아니면 처리기를 부르지 않고 session_retired다.
// 2. 답은 그 호출이 온 연결에만 쓴다(session-io.md "도구 호출은 연결을 넘지 않는다"). 그 주체가 지금 다른 연결로 인정되면 싣지 않는다.
// 3. 원문(인자·결과)은 값 틀로만 오간다. 봉투·기록·예외에 원문이 없고, 받은 값과 넘긴 값 틀은 쓰거나 버린 뒤 0으로 채운다.
// 4. 계약에 거절 답의 꼴이 없어 거절도 결과 JSON의 한 꼴이다: { outcome: "refused", tool, reason, field } 또는 { outcome: "unknown", tool }.
//    처리기의 답과 같은 꼴이다(frontdoor/reply-tool.ts의 ReplyToolAnswer).
import {
  type Action as SessionAction,
  checkValue,
  type Envelope as SessionEnvelope,
  type SealInput as SessionSealInput,
  type ToolCall,
  VALUE_MAX_BYTES,
  valueDigestOf,
  type ValueMeta,
  valueMetaOf,
  type Verified as SessionVerified,
} from "../../contract/session-io/index.ts";
import type { Ledger } from "../../ledger/index.ts";
import { type DecodedValue, encodeFrame, encodeValueFrame } from "../../transport/framing.ts";
import type { ConnectionServer } from "../transport/server.ts";
// SEND_MARGIN_MS: 봉할 때·쓸 때 봉투 시한에 남아 있어야 하는 시간.
import { newUuid, SEND_MARGIN_MS } from "./envelopes.ts";
import type { Clock, Random } from "./ports.ts";

// 세션 입출력 판의 봉하기. 구현은 sealSessionEnvelope(input, 감독 개인 키) 그대로다(v1 서명과 같은 키).
export interface ToolResultSigner {
  seal<A extends SessionAction>(input: SessionSealInput<A>): SessionEnvelope;
}

// 처리기가 받는 호출의 문맥. 모델 인자에서 오지 않는다: run_id·call_id·input_job_id는 검증한 메타, 세션·세대는 장부의 지금 세션이다.
export interface ToolCallFacts {
  readonly runId: string;
  readonly session: { readonly id: string; readonly generation: number };
  // 실행기가 지금 처리 중이라고 실은 입력(넣은 session_input의 input_job_id). 없으면 null.
  readonly inputJobId: string | null;
  readonly callId: string;
  // 메타를 받은 때(감독 시계). 그때 시계를 읽지 못했으면 실행기가 봉투에 적은 때다.
  readonly receivedAt: number;
}

// 처리기. 모델에게 줄 결과(JSON으로 옮길 수 있는 값)를 낸다. 던지면 unknown으로 답한다.
// waitedMs는 메타를 받은 때부터 이 호출이 이미 쓴 시간이다(값 틀과 영수증을 기다린 시간). 답을 쥐고 기다리는 처리기는 실행기가 도구의 답을 기다리는 상한에서 이만큼을 뺀다.
// connected는 그 호출이 온 연결이 지금도 인정되는가다. 끊기면 실행기는 그 호출을 이미 실패로 답했으므로, 기다린 뒤에 장부를 바꾸는 처리기는
// 바꾸기 직전에 부른다.
export type ToolHandler = (facts: ToolCallFacts, args: unknown, waitedMs: number, connected: () => boolean) => Promise<unknown>;

export interface ToolCallPorts {
  readonly ledger: Pick<Ledger, "liveSession">;
  // 답 봉투의 정지 세대. 모르면(null) 답을 싣지 않는다.
  readonly gate: { stopGeneration(): number | null };
  readonly signer: ToolResultSigner;
  readonly wire: Pick<ConnectionServer, "recognized" | "writeFrame">;
  readonly clock: Clock;
  readonly random: Random;
  // 도구 이름 → 처리기. 여기에 없는 이름은 unknown_tool이다.
  readonly handlers: Readonly<Record<string, ToolHandler>>;
  // 그 실행에 보낸 그 입력의 영수증을 아직 받지 못했으면 영수증이 올 때(넣음·거절 모두) done을 한 번 부르고, 그만 기다리는 함수를 낸다.
  // 영수증을 기다리는 전달이 없으면 null이다.
  readonly watchReceipt: (runId: string, inputJobId: string, done: () => void) => (() => void) | null;
  readonly setTimer: (ms: number, fire: () => void) => () => void;
  // 기록. 이름·ID·연결 번호만 싣는다. 던져도 무시한다.
  readonly observe?: (note: ToolCallNote) => void;
}

// 이 모듈이 처리기 없이 내는 거절. 처리기의 거절 이름(reply-tool.ts의 REPLY_TOOL_REFUSALS)과 겹치는 것은 같은 뜻이다.
export const TOOL_CALL_REFUSALS = [
  // 이 감독에 그 이름의 처리기가 없다.
  "unknown_tool",
  // 그 호출의 실행이 지금 호출권을 가진 세션의 실행이 아니다(끝난 실행, 바뀐 세션).
  "session_retired",
  // 메타는 받았지만 그 봉투의 시한 안에 같은 연결로 값 틀이 오지 않았다.
  "value_missing",
  // 값 틀이 메타와 맞지 않았다(checkValue의 바이트 수·digest).
  "value_mismatch",
  // 값이 UTF-8 JSON이 아니다.
  "malformed_argument",
  // 그 연결에 값을 기다리는 호출이 상한(PENDING_CALLS_MAX)만큼 있다.
  "too_many_calls",
] as const;
export type ToolCallRefusal = (typeof TOOL_CALL_REFUSALS)[number];

// 연결 하나에서 값을 기다리는 호출의 상한. 메타는 서명·nonce를 지났지만 값이 오지 않는 호출이 메모리를 쌓지 않게 한다. 모델의 도구 호출은
// 한 번에 하나씩 오므로(본체가 답을 기다린다) 넘는 일은 실행기 결함이다.
export const PENDING_CALLS_MAX = 8;

// 넣은 입력의 영수증이 도구 호출보다 늦게 올 때 기다리는 상한. 세션 실행기는 넣기를 INSERT_WAIT_MS(src/session/input.ts) 안에 끝내고
// 영수증을 내므로 그보다 짧으면 답이 늦은 넣기의 답 글을 잃는다. 현관 답 기다림을 더해도 세션 실행기가 도구의 답을 기다리는
// TOOL_WAIT_MS(src/session/tools.ts)보다 짧아야 모델이 실제 결과를 본다. tool-calls.test.ts가 두 관계를 지킨다.
export const RECEIPT_WAIT_MS = 30_000;

export type ToolCallNote =
  | { readonly kind: "call"; readonly outcome: "pending" | "duplicate" | "too_many" | "ignored"; readonly connection: number; readonly tool: string | null }
  | { readonly kind: "value"; readonly outcome: "unmatched" | "matched" | "missing" | "mismatch"; readonly connection: number }
  | { readonly kind: "receipt_wait"; readonly outcome: "received" | "lapsed" | "stopped"; readonly connection: number; readonly tool: string }
  | { readonly kind: "answer"; readonly outcome: "written" | "not_sent"; readonly reason: string | null; readonly connection: number; readonly tool: string; readonly answer: string };

interface Pending {
  readonly connection: number;
  readonly sender: string;
  readonly header: SessionVerified["header"];
  readonly body: ToolCall;
  readonly meta: ValueMeta;
  readonly receivedAt: number;
}

export interface ToolCalls {
  // 본체가 그 답을 받았다는 근거가 없는 start_worker의 부탁(ref). 메모리에만 있다.
  unheard(): readonly string[];
  // 서버가 전달한 session_io 가운데 tool_call. 값 틀을 기다린다.
  onCall(connection: number, verified: SessionVerified): void;
  // 서버가 받은 차례대로 넘긴 값 틀. 넘겨받은 값은 이 함수가 0으로 채운다.
  onValue(connection: number, value: DecodedValue): void;
  // now에 시한이 남은 메타가 값을 기다리거나 처리 중인 호출이 있는가. 이벤트 루프를 막는 곁일은 그동안 시작하지 않는다: 막힌 사이에 메타의 시한이
  // 지나면 제때 온 값도 value_missing이 된다. 값이 끝내 오지 않은 메타는 시한부터 세지 않는다.
  unfinished(now: number): boolean;
  // 새 호출을 받지 않고, 영수증을 기다리는 호출은 처리기를 부르지 않은 채 끝내고, 처리 중인 호출(처리기와 답 싣기)이 끝나기를 기다린다.
  stop(): Promise<void>;
}

const wipe = (...buffers: (Uint8Array | null)[]): void => {
  for (const buffer of buffers) {
    try {
      buffer?.fill(0);
    } catch {
      // 떼어진 버퍼는 채울 수 없다.
    }
  }
};

const readNow = (clock: Clock): number | null => {
  try {
    const value = clock.now();
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
};

const refused = (tool: string, reason: ToolCallRefusal) => ({ outcome: "refused", tool, reason, field: null }) as const;
const unknown = (tool: string) => ({ outcome: "unknown", tool }) as const;

// 기록에 남기는 답의 갈래. 결과 JSON의 outcome·reason이 닫힌 이름일 때만 그 이름이고, 아니면 "other"다(원문이 기록에 가지 않게).
function answerLabel(answer: unknown): string {
  if (typeof answer !== "object" || answer === null) return "other";
  const { outcome, reason } = answer as { outcome?: unknown; reason?: unknown };
  const name = /^[a-z_]{1,40}$/;
  if (typeof outcome !== "string" || !name.test(outcome)) return "other";
  return typeof reason === "string" && name.test(reason) ? `${outcome}:${reason}` : outcome;
}

export function createToolCalls(ports: ToolCallPorts): ToolCalls {
  const pending = new Map<string, Pending>();
  // 처리 중인 호출의 열쇠(연결/호출 ID). 같은 열쇠의 메타가 다시 오면 받지 않는다.
  const busy = new Set<string>();
  const inflight = new Set<Promise<void>>();
  // 영수증을 기다리는 호출을 깨우는 함수. 끝 차례가 상한까지 기다리지 않게 한다.
  const waits = new Set<() => void>();
  // 부탁의 ref → 그 ref를 실은 start_worker의 답을 쓴 연결. 쓰지 못했으면 null이다.
  // 함정: 썼다는 것은 받았다는 뜻이 아니다. 상대가 이미 놓은 연결에도 쓰기는 성공한다. 그래서 같은 연결의 다음 호출이나 그 ref를 든 호출이 올 때 뺀다.
  const unheard = new Map<string, number | null>();
  let stopping = false;
  const keyOf = (connection: number, callId: string) => `${connection}/${callId}`;

  const note = (value: ToolCallNote): void => {
    try {
      ports.observe?.(value);
    } catch {
      // 기록 실패는 판단을 바꾸지 않는다.
    }
  };

  // 시한이 지난 메타를 거둔다(값이 오지 않은 호출). 답하지 않는다: 실행기는 같은 시한으로 value_missing을 스스로 안다.
  const prune = (now: number): void => {
    for (const [key, entry] of pending) if (entry.header.expires_at <= now) pending.delete(key);
  };

  function onCall(connection: number, verified: SessionVerified): void {
    if (stopping || verified.action !== "tool_call") return note({ kind: "call", outcome: "ignored", connection, tool: null });
    const body = verified.body;
    const key = keyOf(connection, body.call_id);
    if (pending.has(key) || busy.has(key)) return note({ kind: "call", outcome: "duplicate", connection, tool: body.tool });
    const now = readNow(ports.clock);
    if (now !== null) prune(now);
    let open = 0;
    for (const entry of pending.values()) if (entry.connection === connection) open += 1;
    const entry: Pending = { connection, sender: verified.header.sender, header: verified.header, body, meta: valueMetaOf("tool_call", body), receivedAt: now ?? verified.header.issued_at };
    if (open >= PENDING_CALLS_MAX) {
      note({ kind: "call", outcome: "too_many", connection, tool: body.tool });
      return track(entry, async () => refused(body.tool, "too_many_calls"));
    }
    pending.set(key, entry);
    note({ kind: "call", outcome: "pending", connection, tool: body.tool });
  }

  function onValue(connection: number, value: DecodedValue): void {
    const bytes = value.value;
    const key = keyOf(connection, value.id);
    const entry = pending.get(key);
    if (stopping || entry === undefined) {
      wipe(bytes);
      return note({ kind: "value", outcome: "unmatched", connection });
    }
    pending.delete(key);
    const tool = entry.body.tool;
    const now = readNow(ports.clock);
    if (now === null || entry.header.expires_at <= now) {
      wipe(bytes);
      note({ kind: "value", outcome: "missing", connection });
      return track(entry, async () => refused(tool, "value_missing"));
    }
    if (!checkValue(entry.meta, value).ok) {
      wipe(bytes);
      note({ kind: "value", outcome: "mismatch", connection });
      return track(entry, async () => refused(tool, "value_mismatch"));
    }
    note({ kind: "value", outcome: "matched", connection });
    let args: unknown;
    try {
      args = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch {
      return track(entry, async () => refused(tool, "malformed_argument"));
    } finally {
      wipe(bytes);
    }
    hear(connection, args);
    track(entry, () => handle(entry, args, now));
  }

  function hear(connection: number, args: unknown): void {
    const asked = (args as { ref?: unknown } | null)?.ref;
    for (const [ref, wrote] of unheard) if (wrote === connection || ref === asked) unheard.delete(ref);
  }

  // 장부의 지금 세션이 그 호출의 실행이면 그 세션, 아니면 처리기를 부르지 않고 낼 답.
  function sessionOf(entry: Pending): { readonly session: ToolCallFacts["session"] } | { readonly answer: unknown } {
    const tool = entry.body.tool;
    let live: ReturnType<ToolCallPorts["ledger"]["liveSession"]>;
    try {
      live = ports.ledger.liveSession();
    } catch {
      return { answer: unknown(tool) };
    }
    if (!live.known) return { answer: unknown(tool) };
    if (live.value === null || live.value.runId !== entry.body.run_id) return { answer: refused(tool, "session_retired") };
    return { session: { id: live.value.sessionId, generation: live.value.generation } };
  }

  function stillConnected(entry: Pending): boolean {
    try {
      return ports.wire.recognized(entry.sender) === entry.connection;
    } catch {
      return false;
    }
  }

  // 세션 실행기는 입력을 본체에 넣은 뒤에 영수증을 내므로 모델의 호출이 영수증보다 먼저 올 수 있다. 그 입력의 영수증이 오거나 상한이 지나면 풀린다.
  // 어느 쪽으로 풀렸는지는 답에 쓰지 않는다: 처리기가 장부의 처리 위치로 스스로 판단하므로 넣지 않은 입력의 답은 여기를 지나도 거절된다.
  function receiptOf(entry: Pending): Promise<void> | null {
    if (entry.body.input_job_id === null) return null;
    const { promise, resolve } = Promise.withResolvers<"received" | "lapsed" | "stopped">();
    const unwatch = ports.watchReceipt(entry.body.run_id, entry.body.input_job_id, () => resolve("received"));
    if (unwatch === null) return null;
    const wake = () => resolve("stopped");
    waits.add(wake);
    let cancel = () => {};
    try {
      cancel = ports.setTimer(RECEIPT_WAIT_MS, () => resolve("lapsed"));
    } catch {
      // 상한을 걸지 못하면 기다리지 않는다.
      resolve("lapsed");
    }
    return promise.then((outcome) => {
      waits.delete(wake);
      unwatch();
      cancel();
      note({ kind: "receipt_wait", outcome, connection: entry.connection, tool: entry.body.tool });
    });
  }

  async function handle(entry: Pending, args: unknown, matchedAt: number): Promise<unknown> {
    const tool = entry.body.tool;
    const handler = Object.hasOwn(ports.handlers, tool) ? ports.handlers[tool] : undefined;
    if (handler === undefined) return refused(tool, "unknown_tool");
    let live = sessionOf(entry);
    if ("answer" in live) return live.answer;
    const from = readNow(ports.clock);
    let waitedMs = Math.max(0, (from ?? matchedAt) - entry.receivedAt);
    const receipt = receiptOf(entry);
    if (receipt !== null) {
      await receipt;
      const at = readNow(ports.clock);
      // 시각을 읽지 못하면 가장 오래 기다린 것으로 본다.
      waitedMs += from === null || at === null ? RECEIPT_WAIT_MS : Math.max(0, at - from);
      // 연결이 바뀌었으면 세션 실행기는 이 호출을 이미 실패로 답했다. 처리기를 부르면 모델이 모르는 답 글이 나간다.
      if (stopping || !stillConnected(entry)) return unknown(tool);
      live = sessionOf(entry);
      if ("answer" in live) return live.answer;
    }
    const facts: ToolCallFacts = {
      runId: entry.body.run_id,
      session: live.session,
      inputJobId: entry.body.input_job_id,
      callId: entry.body.call_id,
      receivedAt: entry.receivedAt,
    };
    try {
      return await handler(facts, args, waitedMs, () => stillConnected(entry));
    } catch {
      return unknown(tool);
    }
  }

  // 답 하나를 만들어 싣는 일을 기다림 목록에 올린다. 같은 열쇠는 끝날 때까지 다시 받지 않는다.
  function track(entry: Pending, answer: () => Promise<unknown>): void {
    const key = keyOf(entry.connection, entry.body.call_id);
    busy.add(key);
    const work = (async () => {
      let result: unknown;
      try {
        result = await answer();
      } catch {
        result = unknown(entry.body.tool);
      }
      respond(entry, result);
    })().finally(() => {
      busy.delete(key);
      inflight.delete(work);
    });
    inflight.add(work);
  }

  function respond(entry: Pending, answer: unknown): void {
    const tool = entry.body.tool;
    const label = answerLabel(answer);
    const { ref } = (answer ?? {}) as { ref?: unknown };
    const done = (outcome: "written" | "not_sent", reason: string | null) => {
      if (tool === "start_worker" && typeof ref === "string") unheard.set(ref, outcome === "written" ? entry.connection : null);
      note({ kind: "answer", outcome, reason, connection: entry.connection, tool, answer: label });
    };
    let bytes: Uint8Array;
    try {
      bytes = new TextEncoder().encode(JSON.stringify(answer));
    } catch {
      bytes = new TextEncoder().encode(JSON.stringify(unknown(tool)));
    }
    let valueFrame: Uint8Array | null = null;
    let handed = false;
    try {
      if (bytes.length === 0 || bytes.length > VALUE_MAX_BYTES) return done("not_sent", "value_too_large");
      const stopGeneration = ports.gate.stopGeneration();
      if (stopGeneration === null) return done("not_sent", "stop_generation_unknown");
      const issuedAt = readNow(ports.clock);
      if (issuedAt === null) return done("not_sent", "clock_unavailable");
      const requestId = newUuid(ports.random);
      const nonceBytes = ports.random.bytes(16);
      if (requestId === null || !(nonceBytes instanceof Uint8Array) || nonceBytes.length !== 16) return done("not_sent", "random_unavailable");
      const nonce = Array.from(nonceBytes, (b) => b.toString(16).padStart(2, "0")).join("");
      const digest = valueDigestOf(bytes);
      let envelope: SessionEnvelope;
      try {
        envelope = ports.signer.seal({
          sender: "supervisor",
          recipient: entry.sender,
          action: "tool_result",
          request_id: requestId,
          stop_generation: stopGeneration,
          run_generation: entry.header.run_generation,
          issued_at: issuedAt,
          nonce,
          body: { call_id: entry.body.call_id, run_id: entry.body.run_id, value_digest: digest, value_length: bytes.length },
        });
      } catch {
        return done("not_sent", "seal_refused");
      }
      const meta = encodeFrame(new TextEncoder().encode(JSON.stringify(envelope)));
      const value = encodeValueFrame(entry.body.call_id, digest, bytes);
      if (!meta.ok || !value.ok) return done("not_sent", "frame_failed");
      valueFrame = value.frame;
      const envelopeEnd = envelope.header.expires_at;
      const lastCheck = (): string | null => {
        try {
          if (ports.gate.stopGeneration() !== stopGeneration) return "stop_generation_changed";
          return ports.wire.recognized(entry.sender) === entry.connection ? null : "connection_changed";
        } catch {
          return "check_threw";
        }
      };
      const finalCheck = (): string | null => {
        const at = readNow(ports.clock);
        if (at === null) return "clock_unavailable";
        return envelopeEnd - at < SEND_MARGIN_MS ? "too_late" : null;
      };
      const wrote = ports.wire.writeFrame(entry.connection, entry.sender, meta.frame, { lastCheck, finalCheck, settled: () => {} });
      if (wrote.kind !== "written") return done("not_sent", wrote.kind === "not_written" ? (wrote.reason === "refused" ? wrote.refusal : wrote.reason) : "unknown");
      const frame = valueFrame;
      const sentBytes = bytes;
      const result = ports.wire.writeFrame(entry.connection, entry.sender, frame, { lastCheck, finalCheck, settled: () => wipe(sentBytes, frame) });
      // 서버는 unknown이면 돌아오기 전에 settled를 불렀다(server.ts의 WriteFrameResult).
      if (result.kind === "written" || result.kind === "unknown") handed = true;
      if (result.kind !== "written") return done("not_sent", result.kind === "not_written" ? (result.reason === "refused" ? result.refusal : result.reason) : "unknown");
      return done("written", null);
    } finally {
      if (!handed) wipe(bytes, valueFrame);
    }
  }

  const unfinished = (now: number): boolean => inflight.size > 0 || [...pending.values()].some((entry) => entry.header.expires_at > now);

  async function stop(): Promise<void> {
    stopping = true;
    pending.clear();
    for (const wake of [...waits]) wake();
    while (inflight.size > 0) await Promise.allSettled([...inflight]);
  }

  return { unheard: () => [...unheard.keys()], onCall, onValue, unfinished, stop };
}
