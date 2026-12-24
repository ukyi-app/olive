// 저장한 질문을 실행기까지 보낸다. 시작을 장부에 적기 전에 질문을 읽어 쥐고, 그 시작의 접수 영수증이 온 연결로 쥔 사본을 값 틀 하나로 보낸다.
// 차례와 근거는 brief-send.md에 있다.
//
// 지키는 것:
// 1. 읽지 못한 질문으로는 시작을 적지 않는다. 읽기는 startRun과 같은 동기 흐름에 있고, 보내는 것은 그때 읽은 사본이다.
// 2. 다시 읽어도 같은 실패면 대기 실행을 그 자리에서 닫는다. 나중에 읽힐 수 있는 실패는 처음 본 때부터 retryMs까지만 다시 읽고 그 뒤에 닫는다.
// 3. 보내기는 한 실행에 한 번이다. 넘긴 바이트가 0이라고 서버가 답한 때만 사본을 남겨 다음 접수 영수증에 다시 보낸다.
// 4. 질문 바이트를 글로 풀지 않고, 결과·관측·예외에 싣지 않는다. 쓴 사본과 틀은 0으로 채운다.
import { assignedRequestRef, type Ledger } from "../../ledger/index.ts";
import { encodeValueFrame } from "../../transport/framing.ts";
import type { BriefReadAnswer, BriefReadInput } from "../scheduler/result-store.ts";
import { acceptedStart, checkTarget, type CredentialSendGate, type CredentialSendServer, writeAnswer } from "./credential-send.ts";
import type { Clock } from "./ports.ts";
import type { ForwardInput, ReceiptOutcome } from "./receipts.ts";
import { callAfterGate } from "./send-gate.ts";

export type BriefFailure = Exclude<BriefReadAnswer["status"], "ok">;
// 나중에 읽힐 수 있는 실패인가. 읽기의 답에 갈래가 늘면 타입 검사가 여기서 멈춘다.
const RETRYABLE: Record<BriefFailure, boolean> = { absent: false, corrupt: false, invalid: false, expired: false, unknown: true };

export const BRIEF_RETRY_MS = 60_000;

// 저장한 질문의 참조 꼴(result-store.ts의 briefPlace가 내는 것). 다른 참조의 부탁은 질문이 없는 일이고 지금 그대로 시작한다.
const BRIEF_REF = /^results\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const isBriefRef = (ref: string): boolean => BRIEF_REF.test(ref);

export interface BriefDeskPorts {
  readonly server: CredentialSendServer;
  readonly ledger: Pick<Ledger, "getRun" | "readToolRequest" | "recordStopInstruction">;
  readonly gate: CredentialSendGate;
  readonly clock: Clock;
  // 저장한 질문의 읽기(runtime/tools-adapter.ts의 briefReader). 보관소만 읽는 readBrief를 주면 잊거나 취소한 입력의 질문이 나간다.
  readonly read: (query: BriefReadInput) => BriefReadAnswer;
  readonly retryMs?: number;
  // 기록용. 이름·연결 번호·실행 ID만 싣는다. 던져도 무시한다.
  readonly observe?: (note: BriefNote) => void;
}

export type BriefNote =
  | { readonly kind: "unread"; readonly runId: string; readonly reason: BriefFailure }
  | { readonly kind: "closed" | "close_failed"; readonly runId: string; readonly reason: BriefFailure }
  // 질문이 있는 실행의 접수 영수증인데 쥔 사본이 없다(시작을 적은 뒤 감독이 다시 떴다). 실행기는 기다림의 상한에서 실패로 끝낸다.
  | { readonly kind: "not_held"; readonly connection: number; readonly runId: string }
  | { readonly kind: "written" | "write_unknown"; readonly connection: number; readonly runId: string }
  | { readonly kind: "not_written"; readonly connection: number; readonly runId: string; readonly reason: string };

export interface BriefPrepareInput {
  readonly runId: string;
  // 닫을 때 장부에 넘길 요청 ID.
  readonly requestId: string;
  readonly stopGeneration: number;
  readonly now: number;
  readonly beatValid: () => boolean;
}

export type BriefPrepared =
  // 저장한 질문이 없는 실행이거나 대기 실행이 아니다(시작할 수 있는지는 startRun이 가른다).
  | { readonly kind: "none" }
  | { readonly kind: "ready" }
  // 이번 박자에는 시작하지 않는다. 다음 박자가 다시 읽는다.
  | { readonly kind: "unread" }
  // closed가 거짓이면 장부가 닫기를 적지 못했다. 다음 박자가 처음부터 다시 한다.
  | { readonly kind: "unusable"; readonly reason: BriefFailure; readonly closed: boolean }
  | { readonly kind: "beat_closed" };

export interface BriefDesk {
  // startRun 바로 앞에서, 사이에 await 없이 부른다. ready일 때만 사본을 쥔다.
  prepare(input: BriefPrepareInput): BriefPrepared;
  // 장부가 받은 접수 영수증마다 자격 값 보내기보다 먼저 부른다: 실행기는 질문을 받은 뒤에 자격 값을 쓴다. 던지지 않는다.
  onReceipt(forward: ForwardInput["forward"], outcome: ReceiptOutcome): void;
}

interface Copy {
  readonly digest: string;
  // 보낸 뒤에는 null이다.
  bytes: Uint8Array | null;
}

type Asked = { readonly kind: "none" } | { readonly kind: "brief"; readonly ref: string; readonly owner: string; readonly digest: string; readonly queued: boolean } | { readonly kind: "failed"; readonly reason: BriefFailure; readonly queued: boolean };

export function createBriefDesk(ports: BriefDeskPorts): BriefDesk {
  const retryMs = ports.retryMs ?? BRIEF_RETRY_MS;
  const copies = new Map<string, Copy>();
  // 읽기가 처음 실패한 시각.
  const failing = new Map<string, number>();

  const note = (value: BriefNote) => {
    try {
      ports.observe?.(value);
    } catch {
      // 기록이 실패해도 시작과 보내기는 그대로다.
    }
  };

  const drop = (runId: string) => {
    copies.get(runId)?.bytes?.fill(0);
    copies.delete(runId);
  };

  // 이 실행의 저장한 질문을 가리키는 값. 장부를 읽지 못하면 나중에 읽힐 수 있는 실패다.
  const locate = (runId: string): Asked => {
    try {
      const read = ports.ledger.getRun(runId);
      if (read.known !== true) return { kind: "failed", reason: "unknown", queued: false };
      const run = read.value;
      if (run === null || run.kind !== "worker" || run.dedupeKey === null || run.inputRequestId === null) return { kind: "none" };
      const owner = run.inputRequestId;
      const ref = assignedRequestRef(run.dedupeKey);
      if (ref === null) return { kind: "none" };
      const request = ports.ledger.readToolRequest({ owner, ref });
      const queued = run.state === "queued";
      if (request.known !== true) return { kind: "failed", reason: "unknown", queued };
      if (request.value === null) return { kind: "failed", reason: "absent", queued };
      if (!isBriefRef(request.value.sourceRef)) return { kind: "none" };
      // 지문은 시작 지시에 서명되는 실행 줄의 것이다.
      return { kind: "brief", ref: request.value.sourceRef, owner, digest: run.inputDigest ?? "", queued };
    } catch {
      return { kind: "failed", reason: "unknown", queued: false };
    }
  };

  // 끝난 실행의 사본과 실패 시각을 버린다. 실행이 끝났다는 알림은 여기로 오지 않는다.
  const tidy = () => {
    for (const runId of new Set([...copies.keys(), ...failing.keys()])) {
      let state: string | null;
      try {
        const read = ports.ledger.getRun(runId);
        if (read.known !== true) continue;
        state = read.value?.state ?? null;
      } catch {
        continue;
      }
      if (state !== "queued") failing.delete(runId);
      if (state !== "queued" && state !== "preparing") drop(runId);
    }
  };

  return {
    prepare({ runId, requestId, stopGeneration, now, beatValid }) {
      tidy();
      const asked = locate(runId);
      if (asked.kind === "none" || (asked.kind === "brief" && !asked.queued)) return { kind: "none" };
      // 앞 박자에 쥔 사본은 이번 읽기가 실패하면 쓰지 않는다.
      drop(runId);
      let reason: BriefFailure;
      if (asked.kind === "failed") reason = asked.reason;
      else {
        const read = ports.read({ ref: asked.ref, owner: asked.owner, digest: asked.digest, now });
        if (read.status === "ok") {
          failing.delete(runId);
          copies.set(runId, { digest: read.digest, bytes: read.bytes });
          return { kind: "ready" };
        }
        reason = read.status;
      }
      if (RETRYABLE[reason]) {
        const first = failing.get(runId) ?? now;
        failing.set(runId, first);
        if (now - first < retryMs) {
          note({ kind: "unread", runId, reason });
          return { kind: "unread" };
        }
      }
      // 대기 실행으로 읽히지 않았으면 닫지 않는다: 다른 상태의 실행에 취소를 적으면 그 실행기로 갈 취소 지시가 생긴다.
      if (!asked.queued) {
        note({ kind: "unread", runId, reason });
        return { kind: "unread" };
      }
      // 대기 실행의 취소는 지시를 내지 않고 그 자리에서 not_started로 닫고 자리를 놓는다. 장부에는 이 까닭을 적을 칸이 없어 결과와 기록에만 싣는다.
      const stopInput = { runId, requestId, action: "task_cancel" as const, stopGeneration, now };
      const call = callAfterGate(() => { const ledger = ports.ledger; return { receiver: ledger, fn: ledger.recordStopInstruction, args: [stopInput] }; }, beatValid);
      if (call.kind === "closed") return { kind: "beat_closed" };
      const closed = call.kind !== "threw" && (call.value as { ok?: unknown } | null)?.ok === true;
      if (closed) failing.delete(runId);
      note({ kind: closed ? "closed" : "close_failed", runId, reason });
      return { kind: "unusable", reason, closed };
    },

    onReceipt(forward, outcome) {
      const target = acceptedStart(forward, outcome);
      if (typeof target === "string" || target.kind !== "worker") return;
      tidy();
      const { connection, executorId, runId } = target;
      const copy = copies.get(runId);
      if (copy === undefined) {
        if (locate(runId).kind === "brief") note({ kind: "not_held", connection, runId });
        return;
      }
      if (copy.bytes === null) return;
      const encoded = encodeValueFrame(runId, copy.digest, copy.bytes);
      if (!encoded.ok) return note({ kind: "not_written", connection, runId, reason: encoded.reason });
      const frame = encoded.frame;
      const spent = () => {
        copy.bytes?.fill(0);
        copy.bytes = null;
      };
      let result: unknown;
      try {
        result = ports.server.writeFrame(connection, executorId, frame, {
          lastCheck: () => {
            const checked = checkTarget(ports, target, null);
            return "block" in checked ? checked.block : null;
          },
          settled: () => void frame.fill(0),
        });
      } catch {
        result = null;
      }
      const answer = writeAnswer(result);
      if (answer?.kind === "not_written") {
        frame.fill(0);
        return note({ kind: "not_written", connection, runId, reason: answer.refusal ?? answer.reason });
      }
      spent();
      if (answer === null) frame.fill(0);
      note({ kind: answer?.kind === "written" ? "written" : "write_unknown", connection, runId });
    },
  };
}
