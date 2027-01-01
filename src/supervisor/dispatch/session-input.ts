// 세션 입력 보내기: 지금 세션(장부의 liveSession)이 running이면 장부의 대기 입력 가운데 가장 앞의 한 건을 세션 입출력 판의
// session_input(서명 메타)과 값 틀(0x02, 원문)로 그 세션 실행기의 인정된 연결에 보내고, receipt_input을 받아 장부의 처리 위치에 반영한다.
// 설명 문서는 session-input.md다.
//
// 지키는 것:
// 1. 세션 대상이 없으면(정책 null) 어떤 포트도 읽지 않는다.
// 2. 보낼지는 장부에서 다시 계산한다: 지금 세션의 실행이 running이고, 처리 위치 뒤의 첫 대기 입력이 현관 원문 근거를 가질 때만 보낸다.
//    메모리에 두는 것은 영수증을 반영하지 않은 전달(input_id → 입력·세션·순번), 실행마다 답을 기다리는 전달 하나, 다시 보내지 않는 거절을 받은
//    입력, busy를 받은 입력의 쉼 하나뿐이라, 감독이 다시 떠도 장부만으로 같은 입력을 고른다.
// 3. 원문은 값 틀로만 간다. 봉투·결과·기록·예외 메시지에 원문이 없고, 쓰지 않은 원문과 넘긴 값 틀은 0으로 채운다.
// 4. 원문을 읽는 await 뒤에 바뀌었을 수 있는 것(정지 세대, 접수, 지금 세션, 실행 상태, 그 세션의 말의 잊음, 연결)은 쓰기 직전(lastCheck)에 다시 본다.
// 5. 장부에 쓰는 것은 inserted 영수증의 setProcessedSeq 하나다. 처리 위치는 뒤로 가지 않으므로 같은 영수증을 다시 받아도 같다.
import { CONTRACT as V1_CONTRACT, type Envelope as V1Envelope, limits, parsePrincipal, type RejectReason, type VerifyContext } from "../../contract/v1/index.ts";
import {
  type Action as SessionAction,
  CONTRACT as SESSION_CONTRACT,
  type Envelope as SessionEnvelope,
  type InputRefusal,
  type SealInput as SessionSealInput,
  VALUE_MAX_BYTES,
  valueDigestOf,
  type Verified as SessionVerified,
  verifySessionEnvelope,
} from "../../contract/session-io/index.ts";
import type { Ledger, Restorer } from "../../ledger/index.ts";
import { encodeFrame, encodeValueFrame } from "../../transport/framing.ts";
import type { ConnectionServer } from "../transport/server.ts";
import { ackDraft, newUuid, sealDraft } from "./envelopes.ts";
import type { Clock, Random, Signer } from "./ports.ts";
import { sessionForgotten } from "./session-source.ts";

export type SessionInputLedger = Pick<Ledger, "liveSession" | "getRun" | "queueView" | "frontDoorInputSource" | "sessionSource" | "setProcessedSeq">;

// 세션 입출력 판의 봉하기. 구현은 sealSessionEnvelope(input, 감독 개인 키) 그대로다(v1 Signer와 같은 키).
export interface SessionSigner {
  seal<A extends SessionAction>(input: SessionSealInput<A>): SessionEnvelope;
}

export interface SessionInputPorts {
  readonly ledger: SessionInputLedger;
  readonly gate: Pick<Restorer, "stopGeneration" | "intakeOpen">;
  // 입력 원문 요청기(frontdoor/sources.ts의 createSourceReader가 만드는 것). 장부의 원문 digest로 대조한 바이트만 complete로 준다.
  // 그 모듈을 import하지 않는다: 요청기를 import하고 만드는 곳은 조립(runtime/boot.ts) 한 자리이고 정적 시험(test/supervisor/frontdoor/sources.test.ts)이 지킨다.
  readonly source: SessionInputSource;
  readonly signer: SessionSigner;
  // ack(v1 동작)를 봉하는 v1 서명 포트.
  readonly ackSigner: Signer;
  readonly wire: Pick<ConnectionServer, "recognized" | "writeFrame">;
  readonly clock: Clock;
  readonly random: Random;
  // 기록. 이름·ID·연결 번호만 싣는다. 던져도 무시한다.
  readonly observe?: (note: SessionInputNote) => void;
  // 말 하나의 두 틀을 연결에 넘긴 바로 뒤에 부른다. 실행기가 넣었다는 뜻이 아니고, 같은 말을 다시 보내면 다시 부른다. 기다리지 않고 던져도 무시한다.
  readonly handed?: (word: HandedWord) => void;
  // 잊은 말에서 배운 문장을 받아 간 세션인가. 세션 박자와 같은 것이다(session-source.ts). 배우기를 끈 감독에는 없다.
  readonly served?: (runId: string) => boolean;
}

export interface HandedWord {
  readonly session: { readonly id: string; readonly generation: number };
  readonly inputJobId: string;
}

// 원문 요청기의 답(frontdoor/sources.ts의 SourceRead와 같은 꼴). complete만 원문이고 bytes는 받은 쪽이 쓰고 0으로 채운다.
export type SessionInputSourceRead =
  | { readonly kind: "complete"; readonly bytes: Uint8Array }
  | { readonly kind: "unavailable" }
  | { readonly kind: "no_source" }
  | { readonly kind: "unknown" }
  | { readonly kind: "rejected" };

export interface SessionInputSource {
  read(inputJobId: string): Promise<SessionInputSourceRead>;
}

// 배포가 넣는 값. 세션 박자의 정책(session-loop.ts의 SessionLoopPolicy)에서 실행기 이름만 쓴다. 세션 대상이 없으면 null이다.
export interface SessionInputPolicy {
  readonly executorId: string;
}

// 현관 입력의 원문 근거를 묻는 보낸 쪽 이름(장부의 FRONTDOOR_PARTIES).
const FRONT_DOOR = "front-door";

// 보낸 전달의 답(receipt_input)을 기다리는 시간(보낸 때부터). 실행기는 메타 봉투의 시한(MESSAGE_TTL_MS) 안에 값 틀이 오지 않으면
// value_missing으로 답하므로, 그 시한에 전달과 시계 차이를 더한 뒤에도 답이 없으면 전달이 닿지 않은 것으로 보고 새 전달을 보낸다.
export const INPUT_RECEIPT_WAIT_MS = limits.MESSAGE_TTL_MS + limits.DELIVERY_MAX_MS + limits.CLOCK_SKEW_MS;

// 봉할 때·쓸 때 봉투 시한에 남아 있어야 하는 시간(envelopes.ts의 SEND_MARGIN_MS와 같은 값).
const SEND_MARGIN_MS = limits.DELIVERY_MAX_MS + limits.CLOCK_SKEW_MS;

// 그 입력이 본체에 없다는 답이 되는 거절. 실행기는 이미 넣은 입력인지 먼저 보고, 넣은 것이면 inserted로 답한다. 나머지 거절(값이 없거나 어긋남, 철회)은
// 그것을 보기 전에도 나와 그 전달 하나만 넣지 않았다는 뜻이다.
const NOT_IN_SESSION: ReadonlySet<InputRefusal> = new Set(["busy", "expired", "stopping"]);

// 같은 입력을 새 전달로 다시 보내는 거절과 다시 보내지 않는 거절(session-io.md의 receipt_input 표).
const RESEND: ReadonlySet<InputRefusal> = new Set(["busy", "value_missing", "value_mismatch"]);

// busy를 받은 입력을 다시 보내기까지의 쉼. 앞 전달을 보낸 때부터 재고, 거절마다 두 배로 늘려 상한에서 멈춘다. 쉼이 끝난 다음 tick이 보낸다.
// 상한이 짧은 이유: 세션이 턴을 끝냈다고 감독에 알리는 신호가 없어, 상한이 곧 턴이 끝난 뒤 기다리던 입력이 더 기다리는 시간이다.
export const BUSY_REST_FIRST_MS = 500;
export const BUSY_REST_MAX_MS = 4_500;

export type SkipReason =
  | "no_session_target"
  | "tick_running"
  | "stop_generation_unknown"
  | "intake_closed"
  | "ledger_unavailable"
  | "no_live_session"
  | "run_not_running"
  | "other_executor"
  | "not_linked"
  | "awaiting_receipt"
  | "no_pending_input"
  | "refused_hold"
  | "session_busy"
  | "no_source"
  | "source_unavailable"
  | "source_unknown"
  | "source_rejected"
  | "value_mismatch"
  | "input_expired"
  | "random_unavailable"
  | "seal_refused"
  | "frame_failed";

// tick의 결과. sent는 메타·값 두 틀을 연결에 넘겼다는 뜻일 뿐 실행기가 넣었다는 뜻이 아니다(영수증으로만 안다).
// not_sent는 메타 틀을 넘기지 못했다(넘긴 바이트 0). value_not_sent는 메타는 넘겼고 값 틀을 넘기지 못했다(실행기가 value_missing으로 답한다).
export type SessionInputTick =
  | { readonly kind: "skipped"; readonly reason: SkipReason }
  | { readonly kind: "sent"; readonly inputId: string; readonly inputJobId: string; readonly runId: string }
  | { readonly kind: "not_sent"; readonly inputJobId: string; readonly reason: string }
  | { readonly kind: "value_not_sent"; readonly inputId: string; readonly inputJobId: string; readonly reason: string };

export type AckOutcome = "written" | "not_written" | "unavailable";

export type SessionReceiptResult =
  | { readonly kind: "ignored"; readonly reason: "not_receipt_input" | "unknown_input" | "run_mismatch" }
  | { readonly kind: "applied"; readonly inputJobId: string; readonly processedSeq: number; readonly ack: AckOutcome }
  | { readonly kind: "ledger_refused"; readonly reason: string }
  | { readonly kind: "refused"; readonly refusal: InputRefusal; readonly resend: boolean; readonly ack: AckOutcome };

export type SessionInputNote =
  | { readonly kind: "tick"; readonly outcome: SessionInputTick["kind"]; readonly reason: string | null; readonly inputJobId: string | null }
  | { readonly kind: "receipt"; readonly outcome: SessionReceiptResult["kind"]; readonly reason: string | null; readonly inputId: string };

interface Delivery {
  readonly inputId: string;
  readonly inputJobId: string;
  readonly seq: number;
  readonly sessionId: string;
  readonly runId: string;
  readonly executorId: string;
  readonly connection: number;
  readonly sentAt: number;
}

interface Base {
  readonly stopGeneration: number;
  readonly sessionId: string;
  readonly runId: string;
}

export interface SessionInputSender {
  tick(policy: SessionInputPolicy | null): Promise<SessionInputTick>;
  onReceipt(connection: number, verified: SessionVerified): SessionReceiptResult;
  // 그 실행에 보낸 그 입력의 전달 가운데 영수증을 반영하지 않은 것이 있으면, 영수증을 반영한 때(inserted·refused 모두) done을 한 번 부른다.
  // 답은 그만 기다리는 함수다. 그런 전달이 없으면 null이다.
  watchReceipt(runId: string, inputJobId: string, done: () => void): (() => void) | null;
  // 그 실행에 보냈고 now까지 INPUT_RECEIPT_WAIT_MS를 기다려도 답을 모르는 입력의 순번. 세션 박자가 그 가운데 잊은 말이 있는지 본다(session-source.ts).
  // 다시 보낸 전달의 답을 아직 기다리는 입력은 들지 않는다: 답이 오면 바꾸지 않아도 될 수 있다.
  unsettled(runId: string, now: number): readonly number[];
}

const wipe = (...buffers: (Uint8Array | null)[]): void => {
  for (const buffer of buffers) {
    try {
      buffer?.fill(0);
    } catch {
      // 떼어진 버퍼는 채울 수 없다. 다른 버퍼는 계속 채운다.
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

export function createSessionInput(ports: SessionInputPorts): SessionInputSender {
  // 보냈고 영수증을 반영하지 않은 전달. inflight와 달리 기다림 한도가 지나거나 연결이 바뀌어도 남는다: 늦게 온 영수증도 그 전달의 세션·순번으로
  // 반영한다. 반영하면 지운다.
  const sent = new Map<string, Delivery>();
  // sent에 남은 전달 가운데 본체에 없는 것이 드러난 것.
  const absent = new WeakSet<Delivery>();
  // 실행마다 답을 기다리는 전달 하나.
  const inflight = new Map<string, Delivery>();
  // 다시 보내지 않는 거절을 받은 (실행, 입력). 이 프로세스에서만 기억한다: 다시 뜬 감독은 장부(취소·만료)가 거를 때까지 한 번 더 보낼 수 있다.
  const finals = new Set<string>();
  // 마지막으로 busy를 받은 전달과 그 뒤의 쉼. 실행·입력·연결이 모두 같을 때만 쉰다: 다른 입력이나 새 연결의 첫 전달은 미루지 않는다.
  let rest: { readonly delivery: Delivery; readonly ms: number } | null = null;
  const watchers = new Set<{ readonly runId: string; readonly inputJobId: string; readonly done: () => void }>();
  let running = false;

  const sameInput = (a: { runId: string; inputJobId: string }, b: { runId: string; inputJobId: string }) => a.runId === b.runId && a.inputJobId === b.inputJobId;
  const waitingAt = (delivery: Delivery, now: number): boolean => now - delivery.sentAt < INPUT_RECEIPT_WAIT_MS;
  // 그 실행에 보냈고 답을 모르는 전달. 뒤에 보낸 전달의 답으로 본체에 없는 것이 드러난 것은 뺀다.
  const outstanding = (runId: string): Delivery[] => [...sent.values()].filter((delivery) => delivery.runId === runId && !absent.has(delivery));
  const seqsOf = (deliveries: readonly Delivery[]): readonly number[] => [...new Set(deliveries.map((delivery) => delivery.seq))];
  const unsettled = (runId: string, now: number): readonly number[] => {
    const deliveries = outstanding(runId);
    const awaited = new Set(seqsOf(deliveries.filter((delivery) => waitingAt(delivery, now))));
    return seqsOf(deliveries).filter((seq) => !awaited.has(seq));
  };
  // 그 세션에 더 넣지 않는가. 박자와 달리 답을 기다리는 중인 말도 센다: 잊은 말이 들어간 것으로 드러나면 그 세션은 끝나고, 그사이 넣은 뒷말의 턴이 끊긴다.
  const endingSession = (runId: string): boolean => sessionForgotten(ports.ledger, runId, seqsOf(outstanding(runId)), ports.served);
  // 영수증 하나를 반영했다. 넣음은 같은 입력의 다른 전달도 끝낸다(실행기는 같은 입력을 한 번만 넣는다). 거절도 기다림을 끝낸다: 그 영수증 전의
  // 호출은 넣지 않은 입력을 가리켰으므로, 다시 보낸 전달이 들어간 뒤 그 입력의 답으로 나가면 안 된다.
  const settleReceipt = (delivery: Delivery, inserted: boolean): void => {
    sent.delete(delivery.inputId);
    if (inserted) for (const other of [...sent.values()]) if (sameInput(other, delivery)) sent.delete(other.inputId);
    for (const watcher of [...watchers]) {
      if (!sameInput(watcher, delivery)) continue;
      watchers.delete(watcher);
      watcher.done();
    }
  };

  const note = (value: SessionInputNote): void => {
    try {
      ports.observe?.(value);
    } catch {
      // 기록 실패는 판단을 바꾸지 않는다.
    }
  };

  // 원문을 읽은 뒤와 쓰기 직전에 같은 함수로 다시 본다.
  const recheck = (base: Base, connection: number, executorId: string): string | null => {
    try {
      const generation = ports.gate.stopGeneration();
      if (generation === null) return "stop_generation_unknown";
      if (generation !== base.stopGeneration) return "stop_generation_changed";
      if (ports.gate.intakeOpen() !== true) return "intake_closed";
      const live = ports.ledger.liveSession();
      if (!live.known) return "ledger_unavailable";
      if (live.value === null || live.value.runId !== base.runId || live.value.sessionId !== base.sessionId) return "session_changed";
      const run = ports.ledger.getRun(base.runId);
      if (!run.known) return "ledger_unavailable";
      if (run.value === null || run.value.state !== "running" || run.value.executorId !== executorId) return "run_not_running";
      if (endingSession(base.runId)) return "input_forgotten";
      if (ports.wire.recognized(executorId) !== connection) return "connection_changed";
      return null;
    } catch {
      return "check_threw";
    }
  };

  const finish = (result: SessionInputTick): SessionInputTick => {
    const reason = result.kind === "sent" ? null : result.reason;
    note({ kind: "tick", outcome: result.kind, reason, inputJobId: result.kind === "skipped" ? null : result.inputJobId });
    return result;
  };
  const skip = (reason: SkipReason): SessionInputTick => finish({ kind: "skipped", reason });

  async function tick(policy: SessionInputPolicy | null): Promise<SessionInputTick> {
    if (policy === null) return { kind: "skipped", reason: "no_session_target" };
    if (running) return skip("tick_running");
    running = true;
    try {
      return await tickOnce(policy.executorId);
    } finally {
      running = false;
    }
  }

  async function tickOnce(executorId: string): Promise<SessionInputTick> {
    const stopGeneration = ports.gate.stopGeneration();
    if (stopGeneration === null) return skip("stop_generation_unknown");
    if (ports.gate.intakeOpen() !== true) return skip("intake_closed");
    const live = ports.ledger.liveSession();
    if (!live.known) return skip("ledger_unavailable");
    if (live.value === null) return skip("no_live_session");
    const { sessionId, runId, generation } = live.value;
    const run = ports.ledger.getRun(runId);
    if (!run.known) return skip("ledger_unavailable");
    if (run.value === null || run.value.state !== "running") return skip("run_not_running");
    if (run.value.executorId !== executorId) return skip("other_executor");
    const runGeneration = run.value.runGeneration;
    const connection = ports.wire.recognized(executorId);
    if (connection === null) return skip("not_linked");
    const now = readNow(ports.clock);
    if (now === null) return skip("ledger_unavailable");

    // 답을 기다리는 전달이 같은 연결에서 아직 기다릴 시간 안이면 새 입력을 보내지 않는다(한 번에 한 건).
    const waiting = inflight.get(runId);
    if (waiting !== undefined) {
      if (waiting.connection === connection && waitingAt(waiting, now)) return skip("awaiting_receipt");
      inflight.delete(runId);
    }

    const view = ports.ledger.queueView();
    if (!view.known) return skip("ledger_unavailable");
    const head = view.value.inputs.pending[0];
    if (head === undefined) return skip("no_pending_input");
    const inputJobId = head.requestId;
    // 앞 입력을 건너뛰고 뒤 입력을 넣으면 처리 위치가 앞 입력을 지나간다(setProcessedSeq는 최댓값). 그래서 맨 앞에서 멈춘다.
    if (finals.has(`${runId}/${inputJobId}`)) return skip("refused_hold");
    if (rest !== null && sameInput(rest.delivery, { runId, inputJobId }) && rest.delivery.connection === connection && now - rest.delivery.sentAt < rest.ms) return skip("session_busy");
    const evidence = ports.ledger.frontDoorInputSource({ sender: FRONT_DOOR, inputJobId });
    if (!evidence.known) return skip("ledger_unavailable");
    if (evidence.value === null) return skip("no_source");
    // 끝낼 세션이면 이 말은 대기열에 두고 다음 세션에 넣는다. 잊은 말의 답을 기다리는 동안 박자마다 원문을 묻지 않게 읽기 전에도 본다.
    if (endingSession(runId)) return finish({ kind: "not_sent", inputJobId, reason: "input_forgotten" });

    const read = await ports.source.read(inputJobId);
    if (read.kind !== "complete") return skip(read.kind === "unavailable" ? "source_unavailable" : read.kind === "rejected" ? "source_rejected" : read.kind === "unknown" ? "source_unknown" : "no_source");
    const bytes = read.bytes;
    let valueFrame: Uint8Array | null = null;
    let handedValue = false;
    try {
      // 요청기가 대조한 digest를 다시 잰다: 메타의 value_digest는 장부의 원문 digest와 같은 값이어야 한다(session-io.md).
      const digest = evidence.value.digest;
      if (bytes.length === 0 || bytes.length > VALUE_MAX_BYTES || valueDigestOf(bytes) !== digest) return skip("value_mismatch");
      const base: Base = { stopGeneration, sessionId, runId };
      const after = recheck(base, connection, executorId);
      if (after !== null) return finish({ kind: "not_sent", inputJobId, reason: after });
      const issuedAt = readNow(ports.clock);
      if (issuedAt === null) return skip("ledger_unavailable");
      const expiresAt = evidence.value.expiresAt;
      if (expiresAt - issuedAt < SEND_MARGIN_MS) return skip("input_expired");
      const inputId = newUuid(ports.random);
      const requestId = newUuid(ports.random);
      const nonceBytes = ports.random.bytes(16);
      if (inputId === null || requestId === null || !(nonceBytes instanceof Uint8Array) || nonceBytes.length !== 16) return skip("random_unavailable");
      const nonce = Array.from(nonceBytes, (b) => b.toString(16).padStart(2, "0")).join("");
      let envelope: SessionEnvelope;
      try {
        envelope = ports.signer.seal({
          sender: "supervisor",
          recipient: executorId,
          action: "session_input",
          request_id: requestId,
          stop_generation: stopGeneration,
          run_generation: runGeneration,
          issued_at: issuedAt,
          nonce,
          body: { run_id: runId, input_id: inputId, input_job_id: inputJobId, value_digest: digest, value_length: bytes.length, expires_at: expiresAt },
        });
      } catch {
        return skip("seal_refused");
      }
      const meta = encodeFrame(new TextEncoder().encode(JSON.stringify(envelope)));
      const value = encodeValueFrame(inputId, digest, bytes);
      if (!meta.ok || !value.ok) return skip("frame_failed");
      valueFrame = value.frame;
      const envelopeEnd = envelope.header.expires_at;
      const lastCheck = () => recheck(base, connection, executorId);
      const finalCheck = () => {
        const at = readNow(ports.clock);
        if (at === null) return "clock_unavailable";
        if (envelopeEnd - at < SEND_MARGIN_MS) return "too_late";
        return expiresAt - at < SEND_MARGIN_MS ? "input_expired" : null;
      };
      const wrote = ports.wire.writeFrame(connection, executorId, meta.frame, { lastCheck, finalCheck, settled: () => {} });
      if (wrote.kind !== "written") return finish({ kind: "not_sent", inputJobId, reason: wrote.kind === "not_written" ? (wrote.reason === "refused" ? wrote.refusal : wrote.reason) : "unknown" });
      // 메타를 넘긴 순간부터 실행기가 답할 수 있는 전달이다. 값 틀을 넘기지 못해도 실행기는 value_missing으로 답한다.
      const delivery: Delivery = { inputId, inputJobId, seq: head.seq, sessionId, runId, executorId, connection, sentAt: issuedAt };
      sent.set(inputId, delivery);
      inflight.set(runId, delivery);
      const frame = valueFrame;
      const handed = ports.wire.writeFrame(connection, executorId, frame, { lastCheck, finalCheck, settled: () => wipe(bytes, frame) });
      if (handed.kind === "unknown") {
        // 서버는 돌아오기 전에 settled를 불렀다(server.ts의 WriteFrameResult).
        handedValue = true;
        return finish({ kind: "value_not_sent", inputId, inputJobId, reason: "unknown" });
      }
      if (handed.kind !== "written") return finish({ kind: "value_not_sent", inputId, inputJobId, reason: handed.reason === "refused" ? handed.refusal : handed.reason });
      handedValue = true;
      try {
        ports.handed?.({ session: { id: sessionId, generation }, inputJobId });
      } catch {
        // 이미 넘긴 말이다. 뒤따르는 일의 실패로 보내지 못한 것이 되면 안 된다.
      }
      return finish({ kind: "sent", inputId, inputJobId, runId });
    } finally {
      // 넘긴 값 틀은 settled가 채운다. 그 밖의 모든 길에서는 여기서 채운다.
      if (!handedValue) wipe(bytes, valueFrame);
    }
  }

  function ack(connection: number, executorId: string, receiptId: string): AckOutcome {
    try {
      const generation = ports.gate.stopGeneration();
      const now = readNow(ports.clock);
      if (generation === null || now === null) return "unavailable";
      const draft = ackDraft({ recipient: executorId, stopGeneration: generation, ids: [receiptId] }, ports.random);
      if (!draft.ok) return "unavailable";
      const sealed = sealDraft(draft.draft, now, { random: ports.random, signer: ports.ackSigner });
      if (!sealed.ok) return "unavailable";
      const envelope: V1Envelope = sealed.envelope;
      const frame = encodeFrame(new TextEncoder().encode(JSON.stringify(envelope)));
      if (!frame.ok) return "unavailable";
      const lastCheck = () => (ports.gate.stopGeneration() === generation ? null : "stop_generation_changed");
      return ports.wire.writeFrame(connection, executorId, frame.frame, { lastCheck, settled: () => {} }).kind === "written" ? "written" : "not_written";
    } catch {
      return "unavailable";
    }
  }

  function onReceipt(connection: number, verified: SessionVerified): SessionReceiptResult {
    const done = (result: SessionReceiptResult, inputId: string): SessionReceiptResult => {
      const reason = result.kind === "ignored" || result.kind === "ledger_refused" ? result.reason : result.kind === "refused" ? result.refusal : null;
      note({ kind: "receipt", outcome: result.kind, reason, inputId });
      return result;
    };
    if (verified.action !== "receipt_input") return { kind: "ignored", reason: "not_receipt_input" };
    const body = verified.body;
    const sender = verified.header.sender;
    const delivery = sent.get(body.input_id);
    // 모르는 전달(다시 뜨기 전에 보냈거나 이미 반영한 것)의 영수증은 반영하지 않고 ack만 한다. 반영하지 않은 입력은 다음 tick이 장부에서 다시 골라 새 전달로 보낸다.
    if (delivery === undefined) {
      ack(connection, sender, body.receipt_id);
      return done({ kind: "ignored", reason: "unknown_input" }, body.input_id);
    }
    // 다른 실행을 가리키는 영수증은 넣음일 때만 본다: 그 말을 앞 세션이 이미 넣었다는 답이다. 정말 앞 세션의 실행인지는 장부가 본다.
    const firstRunId = delivery.runId === body.run_id ? null : body.run_id;
    if (delivery.executorId !== sender || (firstRunId !== null && body.outcome !== "inserted")) return done({ kind: "ignored", reason: "run_mismatch" }, body.input_id);
    if (body.outcome === "inserted") {
      let written: Awaited<ReturnType<SessionInputLedger["setProcessedSeq"]>>;
      try {
        // 이 세션에 보냈고 답을 모르는 말은 들어갔을 수 있다. 그 밖에 이번에 지나가는 말은 이 세션에 없다.
        const source = firstRunId === null ? { unsettled: seqsOf(outstanding(delivery.runId)) } : { firstRunId };
        written = ports.ledger.setProcessedSeq({ sessionId: delivery.sessionId, processedSeq: delivery.seq, ...source });
      } catch {
        return done({ kind: "ledger_refused", reason: "ledger_threw" }, body.input_id);
      }
      if (!written.ok && firstRunId !== null && (written.reason === "reference_mismatch" || written.reason === "unknown_run")) return done({ kind: "ignored", reason: "run_mismatch" }, body.input_id);
      // 적지 못하면 ack하지 않는다: 실행기가 같은 영수증을 다시 보내고 그때 다시 적는다.
      if (!written.ok) return done({ kind: "ledger_refused", reason: written.reason }, body.input_id);
      // 같은 입력을 다시 보낸 전달도 함께 끝났다. 그 답을 기다리면 다음 입력이 늦어진다.
      const waiting = inflight.get(delivery.runId);
      if (waiting !== undefined && sameInput(waiting, delivery)) inflight.delete(delivery.runId);
      settleReceipt(delivery, true);
      return done({ kind: "applied", inputJobId: delivery.inputJobId, processedSeq: delivery.seq, ack: ack(connection, sender, body.receipt_id) }, body.input_id);
    }
    const refusal = body.refusal as InputRefusal;
    const resend = RESEND.has(refusal);
    if (inflight.get(delivery.runId)?.inputId === delivery.inputId) inflight.delete(delivery.runId);
    // 실행기는 전달을 온 차례로 하나씩 처리하고 Map은 보낸 차례를 지킨다: 먼저 보낸 전달도 본체에 없다. 그 전달을 지우지는 않는다: 늦게 온 그 답도 기다림과
    // 쉼을 바꾸므로 그대로 받는다.
    if (NOT_IN_SESSION.has(refusal)) {
      for (const earlier of sent.values()) {
        if (earlier === delivery) break;
        if (sameInput(earlier, delivery)) absent.add(earlier);
      }
    }
    settleReceipt(delivery, false);
    if (refusal === "busy") {
      const longer = rest !== null && sameInput(rest.delivery, delivery) && rest.delivery.connection === delivery.connection ? rest.ms * 2 : BUSY_REST_FIRST_MS;
      rest = { delivery, ms: Math.min(longer, BUSY_REST_MAX_MS) };
    }
    if (!resend) finals.add(`${delivery.runId}/${delivery.inputJobId}`);
    return done({ kind: "refused", refusal, resend, ack: ack(connection, sender, body.receipt_id) }, body.input_id);
  }

  function watchReceipt(runId: string, inputJobId: string, done: () => void): (() => void) | null {
    const watcher = { runId, inputJobId, done };
    if (![...sent.values()].some((delivery) => sameInput(delivery, watcher))) return null;
    watchers.add(watcher);
    return () => void watchers.delete(watcher);
  }

  return { tick, onReceipt, watchReceipt, unsettled };
}

// 받는 쪽의 판 고르기. 봉투 머리의 contract로 검증기를 고른다(session-io.md). 세션 입출력 판은 세션 실행기 연결에서만 검증한다:
// 다른 연결이면 서명·nonce에 닿지 않고 거절한다. v1 봉투는 이 함수가 검증하지 않고 기존 v1 경로(connections.ts의 check)로 넘긴다.
export type SessionIoCheck =
  | { readonly kind: "v1" }
  | { readonly kind: "refused"; readonly reason: "unknown_contract" | "not_session_executor" | "principal_mismatch" }
  | { readonly kind: "rejected"; readonly reason: RejectReason }
  // 장부가 모르는 실행을 가리킨 넣음 영수증. 연결의 주체가 서명했고 정지 세대도 맞다. 받는 쪽은 이 봉투만 버린다.
  | { readonly kind: "unknown_run_receipt"; readonly header: SessionVerified["header"] }
  | { readonly kind: "verified"; readonly verified: SessionVerified };

export async function checkSessionIo(raw: unknown, connectionPrincipal: string, ctx: VerifyContext): Promise<SessionIoCheck> {
  const contract = (raw as { header?: { contract?: unknown } } | null)?.header?.contract;
  if (contract === V1_CONTRACT) return { kind: "v1" };
  if (contract !== SESSION_CONTRACT) return { kind: "refused", reason: "unknown_contract" };
  if (parsePrincipal(connectionPrincipal)?.kind !== "session_executor") return { kind: "refused", reason: "not_session_executor" };
  const result = await verifySessionEnvelope(raw, ctx);
  if (!result.ok) {
    // unknown_run은 서명, 받는 쪽, 시한, 본문의 꼴과 digest, 정지 세대를 모두 지난 봉투에만 나온다(verifySessionEnvelope의 차례). 그래서 아래 칸을 믿고 읽는다.
    const { header, body } = raw as { header: SessionVerified["header"]; body: { outcome?: unknown } };
    // 앞 실행이 이미 넣은 말이라는 답이다. 옛 사본으로 복구한 장부는 그 실행을 모른다. 연결을 닫으면 뒤이은 이번 실행의 영수증이 닿지 않아 뒷말이 기다리다
    // 만료된다.
    if (result.reason === "unknown_run" && header.sender === connectionPrincipal && header.action === "receipt_input" && body.outcome === "inserted") return { kind: "unknown_run_receipt", header };
    return { kind: "rejected", reason: result.reason };
  }
  if (result.header.sender !== connectionPrincipal) return { kind: "refused", reason: "principal_mismatch" };
  return { kind: "verified", verified: result };
}

