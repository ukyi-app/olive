// request_reply 처리기 후보(frontdoor/reply-tool.ts)를 세션 실행기의 도구 호출(dispatch/tool-calls.ts)에 잇는다. 세션 문맥 포트를 장부로
// 채우고, 처리기가 낸 결과가 끝나지 않았으면 다시 내기 루프(follow)를 뒤에서 돌린다. 설명은 boot.md "세션 실행기의 도구 호출"이다.
//
// 세션 문맥 포트(session-ports.ts의 sessionPort):
// - context: 그 호출을 받은 도구 호출 모듈이 만든 문맥(ToolCallFacts)만 받는다. 세션·세대는 그 모듈이 장부의 지금 세션에서 채운 값이다.
// - liveSession: 도구 처리기와 같은 옮김(tools-adapter.ts의 liveSessionPort).
// - processingInput: 장부의 처리 위치(세션 입력 보내기가 inserted 영수증에서 올린 값)의 입력. 처리 위치가 0이면 없음이다.
// 함정: 처리 위치는 세션 줄들의 최댓값이라 세션이 바뀐 뒤 새 세션이 아직 입력을 받지 않았으면 앞 세션이 마지막에 받은 입력을 낸다
// (장부에 세션마다의 처리 위치 읽기가 없다). 실행기가 싣는 input_job_id와 같아야 하므로 새 세션의 실행기가 그 입력을 싣지 않는 한 통과하지 않는다.
//
// 실패한 턴의 까닭: 답 글의 인자에 까닭 이름 한 칸(TURN_FAILURE_FIELD)이 함께 오면 여기서 그 칸을 떼고 나머지만 처리기에 넘긴다. 그 칸이 어떤
// 값이어도 글의 판단은 칸이 없을 때와 같고, 글이 거절돼도 까닭은 넘긴다.
// 함정: 이 칸을 막지 않는 본체의 모델과 장악된 본체는 까닭을 지어낼 수 있다.
//
// 모델이 쓴 글: 본체와 세션 실행기의 고정 글은 모두 까닭 칸을 실으므로(src/session/turn-report.ts의 noticeArgs) 칸이 없는 글은 모델이 썼다. 그 글을
// 장부에 등록해 현관에 물은 뒤에만 onModelReply로 넘긴다: 등록까지 갔으면 지금 세션이 지금 처리 중인 입력에 낸, 꼴이 맞는 글이다. 거절된 호출은 넘기지 않는다.
// 함정: 고정 글에 칸을 싣지 않는 앞 본체의 안내는 모델이 쓴 글로 넘어간다.
import { STOP_FAILURE_ERRORS } from "../../contract/v1/index.ts";
import type { ToolCallFacts, ToolHandler } from "../dispatch/tool-calls.ts";
import type { ReplyDeps } from "../frontdoor/reply-candidates.ts";
import { createRequestReply, REQUEST_REPLY, type ReplyToolPorts, type ReplyToolResult } from "../frontdoor/reply-tool.ts";
import { type SessionPortLedger, sessionPort, stopPort } from "./session-ports.ts";

// 까닭 칸의 이름. src/session/turn-report.ts의 같은 이름과 갈라지면 연결기가 모델의 칸을 막지 못하고, 연결기가 까닭을 실은 글은 unknown_field로 거절된다.
export const TURN_FAILURE_FIELD = "turn_failure";
export interface TurnFailure {
  readonly runId: string;
  readonly error: (typeof STOP_FAILURE_ERRORS)[number];
  readonly callId: string;
  readonly receivedAt: number;
}

export interface ReplyWiringDeps {
  readonly ledger: SessionPortLedger;
  // 답 글 내부 연산의 의존. ledger는 위와 같은 열기, gate는 조립의 접수 문이다(boot.md 정한 것 12).
  readonly replies: ReplyDeps;
  // 답 글의 비밀 검사. 진단 도구를 함께 잇는 조립만 넘긴다(reply-tool.ts의 screen).
  readonly screen?: ReplyToolPorts["screen"];
  // 시작 알림을 목적 start로 내는가(reply-tool.ts의 starts).
  readonly starts?: ReplyToolPorts["starts"];
  // 다시 내기 루프의 쉼: round번째 걸음 앞에서 everyMs × min(2^(round−1), maxBeats)를 쉰다.
  readonly pace: { readonly everyMs: number; readonly maxBeats: number; readonly setTimer: (ms: number, fire: () => void) => () => void };
  // 기록. 갈래 이름만 싣는다. 던져도 무시한다.
  readonly observe?: (note: ReplyFollowNote) => void;
  // 실패한 턴의 까닭. 그 글의 답이 정해진 뒤에 부르고, 던져도 무시한다. 함정: 다시 내기 루프는 아직 돌고 있을 수 있다.
  readonly onTurnFailure?: (failure: TurnFailure) => void;
  // 모델이 쓴 답 글 하나. 던져도 무시한다. 등록하지 못해 다시 내기 루프가 뒤에 등록한 글은 넘기지 않는다.
  readonly onModelReply?: (reply: ModelReply) => void;
}

export interface ModelReply {
  readonly runId: string;
  readonly inputJobId: string;
}

export type ReplyFollowNote = { readonly kind: "follow_end"; readonly end: string; readonly reason: string | null } | { readonly kind: "follow_skipped"; readonly reason: "stopping" | "already_following" };

export interface ReplyWiring {
  // tool-calls.ts의 처리기 표에 그대로 넣는 표(도구 이름 request_reply → 처리기).
  readonly handlers: Readonly<Record<typeof REQUEST_REPLY, ToolHandler>>;
  // 그 실행의 답 글 가운데 처음 걸음부터 다시 내야 하는 것이 있는가. 그 걸음은 같은 세션이 살아 있는지를 다시 보므로, 그동안 세션을 끝내면 글이 나가지 않는다.
  // 처음 걸음이 도는 동안에도 참이다. 한 번 등록한 글은 그 뒤에 읽기를 실패해도 세션을 보지 않아 세지 않는다.
  unregistered(runId: string): boolean;
  // 새 루프를 열지 않고, 쉬는 루프를 깨워 끝내고, 도는 걸음이 끝나기를 기다린다.
  stop(): Promise<void>;
}

// 까닭 칸을 뗀 인자와 그 이름. 칸이 없으면 failure는 null이고, 목록에 없는 값과 글자가 아닌 값은 unknown이다.
function splitFailure(args: unknown): { readonly args: unknown; readonly failure: TurnFailure["error"] | null } {
  if (typeof args !== "object" || args === null || !Object.hasOwn(args, TURN_FAILURE_FIELD)) return { args, failure: null };
  const { [TURN_FAILURE_FIELD]: name, ...rest } = args as Record<string, unknown>;
  return { args: rest, failure: STOP_FAILURE_ERRORS.find((known) => known === name) ?? "unknown" };
}

// 장부에 등록해 현관에 물은 글인가. 현관이 답하지 못했어도 모델이 쓴 것은 같다.
const issuedReply = ({ outcome, answer }: ReplyToolResult): boolean => (outcome?.kind === "answered" || outcome?.kind === "unanswered") && answer.outcome !== "refused";

export function createReplyWiring(deps: ReplyWiringDeps): ReplyWiring {
  const issued = new WeakSet<object>();
  const tool = createRequestReply({ session: sessionPort(deps.ledger, issued), stop: stopPort(deps.ledger), replies: deps.replies, ...(deps.screen === undefined ? {} : { screen: deps.screen }), ...(deps.starts === undefined ? {} : { starts: deps.starts }) });
  const running = new Set<Promise<void>>();
  // 루프가 도는 호출 ID와 그 실행. 같은 호출 ID의 다시 부름은 같은 작업을 묻는 루프를 하나 더 열지 않는다. fresh는 쉴 때마다 루프가 알려 준 값이다.
  const following = new Map<string, { readonly runId: string; fresh: boolean }>();
  const waking = new Set<() => void>();
  let stopping = false;

  const note = (value: ReplyFollowNote): void => {
    try {
      deps.observe?.(value);
    } catch {
      // 기록 실패는 일에 영향을 주지 않는다.
    }
  };

  const pause = (round: number): Promise<boolean> => {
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

  function follow({ callId, runId }: ToolCallFacts, result: ReplyToolResult): void {
    if (result.outcome === null) return;
    if (stopping) return note({ kind: "follow_skipped", reason: "stopping" });
    if (following.has(callId)) return note({ kind: "follow_skipped", reason: "already_following" });
    const entry = { runId, fresh: true };
    following.set(callId, entry);
    const run = tool
      .follow(result, {
        pause: (_step, round, fresh) => {
          entry.fresh = fresh;
          return pause(round);
        },
      })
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

  const reply = async (facts: ToolCallFacts, args: unknown, byModel: boolean): Promise<ReplyToolResult["answer"]> => {
    const { runId, inputJobId } = facts;
    // 실행기가 처리 중인 입력 없이 부른 답 글은 어느 입력의 답도 아니다(세션 계약의 input_job_id null).
    if (inputJobId === null) return { outcome: "refused", tool: REQUEST_REPLY, reason: "not_own_input", field: null };
    issued.add(facts);
    const result = await tool.call(facts, args);
    follow(facts, result);
    if (byModel && issuedReply(result)) {
      try {
        deps.onModelReply?.({ runId, inputJobId });
      } catch {
        // 받는 쪽의 실패는 글의 답을 바꾸지 않는다.
      }
    }
    return result.answer;
  };

  const handler: ToolHandler = async (facts, given) => {
    const { args, failure } = splitFailure(given);
    try {
      return await reply(facts, args, failure === null);
    } finally {
      if (failure !== null) {
        try {
          deps.onTurnFailure?.({ runId: facts.runId, error: failure, callId: facts.callId, receivedAt: facts.receivedAt });
        } catch {
          // 까닭을 받는 쪽의 실패는 글의 답을 바꾸지 않는다.
        }
      }
    }
  };

  async function stop(): Promise<void> {
    stopping = true;
    for (const wake of [...waking]) wake();
    while (running.size > 0) await Promise.allSettled([...running]);
  }

  const unregistered = (runId: string): boolean => [...following.values()].some((entry) => entry.runId === runId && entry.fresh);

  return { handlers: Object.freeze({ [REQUEST_REPLY]: handler }), unregistered, stop };
}
