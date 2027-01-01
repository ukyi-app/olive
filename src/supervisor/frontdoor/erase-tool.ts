// 오케스트레이터 도구 ask_forget(관리자가 직접 쓴 말을 지울지 묻는 확인 버튼을 현관에 부탁한다)을 받는 감독 쪽 처리기. 잇는 곳은 runtime/erase-tool-wiring.ts다.
//
// 모델이 보내는 인자는 없다. 현관에 싣는 것은 지워 달라고 한 입력의 ID와 고정 값뿐이고 지울 말은 현관이 고른다: 지울 말을 가리키는 칸을 더하면 모델이 대상을 정하게 된다.
// 낸 부탁을 다시 내거나 이어 묻지 않는다. 함정: unknown이어도 확인 글이 이미 나갔을 수 있다.
import { ERASE_CONFIRM_DIGEST } from "../../contract/v2/index.ts";
import type { Ledger } from "../../ledger/index.ts";
import { ASK_FORGET_TOOL } from "../../session/tool-wire.ts";
import { createFrontDoorOutputs, type OutputDeps, type OutputLedger, type OutputOutcome } from "./outputs.ts";
import { conditions, PUBLICATION_HOLD_MS } from "./publication-tool.ts";
import { type AdmitPorts, type AdmitRefusal, admit, isPlainObject } from "./reply-tool.ts";

export const ASK_FORGET = ASK_FORGET_TOOL.name;

export type AskForgetRefusal = AdmitRefusal | "unknown_field" | "input_closed" | "front_door_refused";
export type AskForgetAnswer =
  // 현관이 확인 글을 보내기로 적었다. 글이 떴거나 관리자가 눌렀다는 뜻이 아니다.
  | { readonly outcome: "ok"; readonly tool: typeof ASK_FORGET }
  // field는 모델이 보낸 칸의 이름이다.
  | { readonly outcome: "refused"; readonly tool: typeof ASK_FORGET; readonly reason: AskForgetRefusal; readonly field: string | null }
  | { readonly outcome: "unknown"; readonly tool: typeof ASK_FORGET };

export interface EraseToolPorts extends AdmitPorts {
  readonly outputs: OutputDeps & { readonly ledger: OutputLedger & Pick<Ledger, "frontDoorInputSource" | "peekForgottenBesideStrict"> };
  // 두 칸의 뜻은 publication-tool.ts의 PublicationToolPorts에 있다.
  readonly replyWaitMs: number;
  readonly monoNow: () => number;
}

export interface EraseTool {
  // 던지지 않는다. waitedMs의 뜻은 dispatch/tool-calls.ts의 ToolHandler에 있다.
  call(handle: unknown, args: unknown, waitedMs?: number): Promise<AskForgetAnswer>;
}

const UNKNOWN: AskForgetAnswer = { outcome: "unknown", tool: ASK_FORGET };
export const refuse = (reason: AskForgetRefusal, field: string | null = null): AskForgetAnswer => ({ outcome: "refused", tool: ASK_FORGET, reason, field });

function toAnswer(outcome: OutputOutcome): AskForgetAnswer {
  if (outcome.kind === "not_sent" && outcome.reason === "input_closed") return refuse("input_closed");
  if (outcome.kind !== "answered" || outcome.status.state !== "confirmed") return UNKNOWN;
  const { result } = outcome.status;
  if (!isPlainObject(result)) return UNKNOWN;
  if (result.outcome === "shown") return { outcome: "ok", tool: ASK_FORGET };
  return result.outcome === "refused" ? refuse("front_door_refused") : UNKNOWN;
}

export function createEraseTool(ports: EraseToolPorts): EraseTool {
  const outputs = createFrontDoorOutputs(ports.outputs);

  return {
    async call(handle, args, waitedMs = 0) {
      try {
        const from = ports.monoNow();
        const admitted = admit(ports, handle);
        if ("refused" in admitted) return admitted.refused.outcome === "refused" ? refuse(admitted.refused.reason) : UNKNOWN;
        if (!isPlainObject(args)) return refuse("unknown_field");
        const [extra] = Object.keys(args);
        if (extra !== undefined) return refuse("unknown_field", extra);

        const { inputJobId, callId } = admitted.ctx;
        // 거짓이면 현관의 답 하나를 끝까지 기다릴 수 없다. 시각을 읽지 못해 수가 아니어도 거짓이다.
        const room = () => PUBLICATION_HOLD_MS - waitedMs - (ports.monoNow() - from) - ports.replyWaitMs >= 0;
        const options = conditions(ports.outputs.ledger, inputJobId, room);
        // 닫힌 입력이면 장부에 적기 전에 끝낸다.
        const { state } = options.open();
        if (state !== "open") return state === "closed" ? refuse("input_closed") : UNKNOWN;
        // 호출의 ID가 곧 작업의 ID다: 같은 호출이 다시 와도 부탁은 하나다.
        const attempt = outputs.prepare({ action: "approval_card_request", fields: { input_job_id: inputJobId, candidate_digest: ERASE_CONFIRM_DIGEST } }, callId);
        return "kind" in attempt ? UNKNOWN : toAnswer(await outputs.resend(attempt, options));
      } catch {
        return UNKNOWN;
      }
    },
  };
}
