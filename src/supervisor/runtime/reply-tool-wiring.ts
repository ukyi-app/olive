// request_reply 처리기 후보(frontdoor/reply-tool.ts)를 세션 실행기의 도구 호출(dispatch/tool-calls.ts)에 잇는다. 세션 문맥 포트를 장부로
// 채우고, 처리기가 낸 결과가 끝나지 않았으면 다시 내기 루프(follow)를 뒤에서 돌린다. 설명은 boot.md "세션 실행기의 도구 호출"이다.
//
// 세션 문맥 포트:
// - context: 그 호출을 받은 도구 호출 모듈이 만든 문맥(ToolCallFacts)만 받는다. 세션·세대는 그 모듈이 장부의 지금 세션에서 채운 값이다.
// - liveSession: 도구 처리기와 같은 옮김(tools-adapter.ts의 liveSessionPort).
// - processingInput: 장부의 처리 위치(세션 입력 보내기가 inserted 영수증에서 올린 값)의 입력. 처리 위치가 0이면 없음이다.
// 함정: 처리 위치는 세션 줄들의 최댓값이라 세션이 바뀐 뒤 새 세션이 아직 입력을 받지 않았으면 앞 세션이 마지막에 받은 입력을 낸다
// (장부에 세션마다의 처리 위치 읽기가 없다). 실행기가 싣는 input_job_id와 같아야 하므로 새 세션의 실행기가 그 입력을 싣지 않는 한 통과하지 않는다.
import type { Ledger } from "../../ledger/index.ts";
import type { ToolCallFacts, ToolHandler } from "../dispatch/tool-calls.ts";
import type { ReplyDeps } from "../frontdoor/reply-candidates.ts";
import { type Answer, createRequestReply, REQUEST_REPLY, type ReplySessionPort, type ReplyStop, type ReplyToolPorts, type ReplyToolResult } from "../frontdoor/reply-tool.ts";
import { liveSessionPort } from "./tools-adapter.ts";

export type ReplyWiringLedger = Pick<Ledger, "liveSession" | "queueView" | "listInputs" | "readStop">;

export interface ReplyWiringDeps {
  readonly ledger: ReplyWiringLedger;
  // 답 글 내부 연산의 의존. ledger는 위와 같은 열기, gate는 조립의 접수 문이다(boot.md 정한 것 12).
  readonly replies: ReplyDeps;
  // 답 글의 비밀 검사. 진단 도구를 함께 잇는 조립만 넘긴다(reply-tool.ts의 screen).
  readonly screen?: ReplyToolPorts["screen"];
  // 다시 내기 루프의 쉼: round번째 걸음 앞에서 everyMs × min(2^(round−1), maxBeats)를 쉰다.
  readonly pace: { readonly everyMs: number; readonly maxBeats: number; readonly setTimer: (ms: number, fire: () => void) => () => void };
  // 기록. 갈래 이름만 싣는다. 던져도 무시한다.
  readonly observe?: (note: ReplyFollowNote) => void;
}

export type ReplyFollowNote = { readonly kind: "follow_end"; readonly end: string; readonly reason: string | null } | { readonly kind: "follow_skipped"; readonly reason: "stopping" | "already_following" };

export interface ReplyWiring {
  // tool-calls.ts의 처리기 표에 그대로 넣는 표(도구 이름 request_reply → 처리기).
  readonly handlers: Readonly<Record<typeof REQUEST_REPLY, ToolHandler>>;
  // 새 루프를 열지 않고, 쉬는 루프를 깨워 끝내고, 도는 걸음이 끝나기를 기다린다.
  stop(): Promise<void>;
}

const known = <T>(value: T): Answer<T> => ({ known: true, value });
const UNKNOWN = { known: false } as const;

// 문맥 표지: 도구 호출 모듈이 넘긴 문맥 객체만 문맥으로 읽는다(다른 값은 모름).
function sessionPort(ledger: ReplyWiringLedger, issued: WeakSet<object>): ReplySessionPort {
  const live = liveSessionPort(ledger);
  return {
    context(call) {
      if (typeof call !== "object" || call === null || !issued.has(call)) return UNKNOWN;
      const facts = call as ToolCallFacts;
      if (facts.inputJobId === null) return UNKNOWN;
      return known({ session: { id: facts.session.id, generation: facts.session.generation }, inputJobId: facts.inputJobId, callId: facts.callId });
    },
    liveSession: live,
    processingInput() {
      const view = ledger.queueView();
      if (!view.known) return UNKNOWN;
      const seq = view.value.inputs.processedSeq;
      if (seq === 0) return known(null);
      const inputs = ledger.listInputs();
      if (!inputs.known) return UNKNOWN;
      const entry = inputs.value.find((input) => input.seq === seq);
      // 처리 위치의 입력이 장부에 없으면 장부가 어긋났다. 없음이 아니라 모름이다.
      return entry === undefined ? UNKNOWN : known(entry.requestId);
    },
  };
}

function stopPort(ledger: ReplyWiringLedger): () => ReplyStop {
  return () => {
    const read = ledger.readStop();
    // 정지 기록이 없으면 정지 여부를 모른다. 없음을 "정지 아님"으로 바꾸지 않는다.
    if (!read.known || read.value === null) return { known: false };
    return { known: true, stopped: read.value.stopped };
  };
}

export function createReplyWiring(deps: ReplyWiringDeps): ReplyWiring {
  const issued = new WeakSet<object>();
  const tool = createRequestReply({ session: sessionPort(deps.ledger, issued), stop: stopPort(deps.ledger), replies: deps.replies, ...(deps.screen === undefined ? {} : { screen: deps.screen }) });
  const running = new Set<Promise<void>>();
  // 루프가 도는 호출 ID. 같은 호출 ID의 다시 부름은 같은 작업을 묻는 루프를 하나 더 열지 않는다.
  const following = new Set<string>();
  const waking = new Set<() => void>();
  let stopping = false;

  const note = (value: ReplyFollowNote): void => {
    try {
      deps.observe?.(value);
    } catch {
      // 기록 실패는 일에 영향을 주지 않는다.
    }
  };

  const pause = (_step: string, round: number): Promise<boolean> => {
    if (stopping) return Promise.resolve(false);
    const beats = Math.min(2 ** Math.max(0, round - 1), deps.pace.maxBeats);
    return new Promise<boolean>((resolve) => {
      let cancel: (() => void) | null = null;
      const wake = () => {
        waking.delete(wake);
        cancel?.();
        resolve(false);
      };
      waking.add(wake);
      try {
        cancel = deps.pace.setTimer(deps.pace.everyMs * beats, () => {
          waking.delete(wake);
          resolve(!stopping);
        });
      } catch {
        // 타이머를 걸지 못하면 루프를 끝낸다(쉼 없이 되풀이하지 않게).
        waking.delete(wake);
        resolve(false);
      }
    });
  };

  function follow(callId: string, result: ReplyToolResult): void {
    if (result.outcome === null) return;
    if (stopping) return note({ kind: "follow_skipped", reason: "stopping" });
    if (following.has(callId)) return note({ kind: "follow_skipped", reason: "already_following" });
    following.add(callId);
    const run = tool
      .follow(result, { pause })
      .then(
        (end) => {
          if (end !== null) note({ kind: "follow_end", end: end.kind, reason: end.kind === "halted" ? end.reason : null });
        },
        () => note({ kind: "follow_end", end: "threw", reason: null }),
      )
      .finally(() => {
        following.delete(callId);
        running.delete(run);
      });
    running.add(run);
  }

  const handler: ToolHandler = async (facts, args) => {
    // 실행기가 처리 중인 입력 없이 부른 답 글은 어느 입력의 답도 아니다(세션 계약의 input_job_id null).
    if (facts.inputJobId === null) return { outcome: "refused", tool: REQUEST_REPLY, reason: "not_own_input", field: null };
    issued.add(facts);
    const result = await tool.call(facts, args);
    follow(facts.callId, result);
    return result.answer;
  };

  async function stop(): Promise<void> {
    stopping = true;
    for (const wake of [...waking]) wake();
    while (running.size > 0) await Promise.allSettled([...running]);
  }

  return { handlers: Object.freeze({ [REQUEST_REPLY]: handler }), stop };
}
