// 작업자 도구 넷(scheduler/tools.ts의 처리기)을 세션 실행기의 도구 호출(dispatch/tool-calls.ts)에 잇는다. 문맥을 장부로 채우고, worker_result는
// 결과가 나올 때까지 답을 쥔다. 조립은 진단 설정과 활성 진단 실행기가 함께 있을 때만 이 조각을 만든다. 설명은 worker-tool-wiring.md다.
//
// 문맥:
// - 소유자(requestId)는 실행기가 실은 처리 중 입력이고, 장부의 처리 위치의 입력과 같을 때만 받는다(request_reply와 같은 규칙).
// - 세션과 세대는 도구 호출 모듈이 장부의 지금 세션에서 채운 값이다. 처리기가 부를 때마다 지금 세션과 다시 대조한다.
// 답을 쥐는 동안에도 처리기를 처음부터 다시 부른다. 정지, 세션 교체, 입력의 취소와 만료, 결과 없이 끝난 실행이 따로 알림 없이 다음 읽기에서
// 기다림을 끝낸다. 한 번의 호출은 동기라 배정 박자와 겹치지 않는다(같은 이벤트 루프).
import type { Role } from "../../contract/v1/index.ts";
import type { Ledger } from "../../ledger/index.ts";
import { candidateName, mismatchedWorkers } from "../dispatch/assign-loop.ts";
import type { ToolCallFacts, ToolHandler } from "../dispatch/tool-calls.ts";
import { type AssignmentContext, eligibleConnections } from "../roles/assign.ts";
import { type AttachedWorkers, handleToolCall, TOOL_NAMES, type ToolAnswer, type ToolName, type ToolPorts } from "../scheduler/tools.ts";
import type { Candidate } from "../transport/connections.ts";
import { processingInputPort, stopPort } from "./session-ports.ts";

// worker_result가 답을 쥐는 상한. 세션 실행기가 도구의 답을 기다리는 TOOL_WAIT_MS(src/session/tools.ts)보다 짧아야 모델이 timeout 대신
// result_not_ready를 본다. 남는 시간은 두 방향의 전달과 답을 싣는 시간이다. worker-tool-wiring.test.ts가 관계를 지킨다. 본체가 관리자에게 말하는
// 가장 긴 시간도 이 값에서 나온다(src/body/config.ts의 RESULT_HOLD_SECONDS).
export const RESULT_HOLD_MS = 50_000;
// 쥐는 동안 장부를 다시 읽는 간격.
export const RESULT_POLL_MS = 1_000;

// 붙어 있는 연결 가운데 그 역할의 부탁을 배정받을 작업자가 있는가. assignment는 배정 박자가 쓰는 그 값이어야 한다: 고르기(dispatch/pick.ts)와 같은
// 자격 판정으로 세어, 여기서 맞다고 답한 부탁이 배정에서 no_executor로 남지 않게 한다.
export function attachedWorkersOf(connections: readonly Candidate[], role: Role, assignment: AssignmentContext): AttachedWorkers {
  const workers = connections.filter((candidate) => candidate.principal.kind === "worker_executor" && candidate.principal.role === role);
  if (workers.length === 0) return "none_attached";
  if (eligibleConnections({ role }, workers, assignment).length > 0) return "matched";
  const differ = mismatchedWorkers(workers, assignment.expected.policy_revision);
  const allDiffer = workers.map(candidateName).every((name) => name === null || differ.has(name));
  return allDiffer ? "policy_mismatch" : "profile_mismatch";
}

export interface WorkerWiringDeps {
  readonly ledger: Pick<Ledger, "queueView" | "listInputs" | "readStop">;
  readonly ports: ToolPorts;
  // 장부 시계. 입력의 만료를 이 시각으로 본다.
  readonly now: () => number;
  // 쥐는 시간을 재는 단조 시계.
  readonly monoNow: () => number;
  readonly setTimer: (ms: number, fire: () => void) => () => void;
  // 작업자 프로그램이 스스로 멈추는 상한. start_worker의 ok 답에 usualMinutes(분)로 실어, 본체가 얼마나 걸리는지 말할 수 있게 한다.
  // 배정과 시작을 기다리는 시간은 들지 않으므로 가장 긴 시간이 아니다. 그것은 다시 묻는 횟수를 정하는 본체 지시(src/body/config.ts)가 말한다.
  readonly programLimitMs: number;
}

// 처리기의 답에 더해, 처리 중인 입력의 호출이 아니라는 거절. request_reply의 같은 이름과 같은 뜻이다.
export type WorkerToolAnswer =
  | ToolAnswer
  | (Extract<ToolAnswer, { readonly outcome: "ok"; readonly tool: "start_worker" }> & { readonly usualMinutes: number })
  | { readonly outcome: "refused"; readonly tool: ToolName; readonly reason: "not_own_input"; readonly field: null };

export interface WorkerWiring {
  // tool-calls.ts의 처리기 표에 섞어 넣는 표.
  readonly handlers: Readonly<Record<ToolName, ToolHandler>>;
  // 쥐고 있는 답을 모두 그때의 답으로 바로 끝내고, 더 쥐지 않는다. 끝 차례는 도는 처리기를 기다리므로 그 앞에서 불러야 한다.
  stop(): void;
}

export function createWorkerWiring(deps: WorkerWiringDeps): WorkerWiring {
  const processing = processingInputPort(deps.ledger);
  const stopState = stopPort(deps.ledger);
  const waking = new Set<() => void>();
  let stopping = false;

  function once(tool: ToolName, facts: ToolCallFacts, args: unknown): WorkerToolAnswer {
    try {
      const input = processing();
      if (!input.known) return { outcome: "unknown", tool };
      const owner = facts.inputJobId;
      if (owner === null || input.value !== owner) return { outcome: "refused", tool, reason: "not_own_input", field: null };
      const answer = handleToolCall(tool, args, { session: facts.session, requestId: owner, callId: facts.callId, now: deps.now(), stop: stopState() }, deps.ports);
      return answer.outcome === "ok" && answer.tool === "start_worker" ? { ...answer, usualMinutes: Math.ceil(deps.programLimitMs / 60_000) } : answer;
    } catch {
      return { outcome: "unknown", tool };
    }
  }

  // 다음 읽기까지 쉰다. 거짓이면 더 쥐지 않는다(끝 차례, 타이머를 걸지 못함).
  function pause(ms: number): Promise<boolean> {
    const { promise, resolve } = Promise.withResolvers<boolean>();
    let cancel = () => {};
    const wake = () => {
      cancel();
      resolve(false);
    };
    waking.add(wake);
    try {
      cancel = deps.setTimer(ms, () => resolve(true));
    } catch {
      resolve(false);
    }
    return promise.finally(() => waking.delete(wake));
  }

  const held: ToolHandler = async (facts, args, waitedMs) => {
    const from = deps.monoNow();
    const limit = RESULT_HOLD_MS - waitedMs;
    for (;;) {
      const answer = once("worker_result", facts, args);
      if (stopping || answer.outcome !== "refused" || answer.reason !== "result_not_ready") return answer;
      const left = limit - (deps.monoNow() - from);
      // 시각을 읽지 못해 수가 아니면 쥐지 않는다.
      if (!(left > 0) || !(await pause(Math.min(RESULT_POLL_MS, left)))) return answer;
    }
  };

  const handlers = Object.fromEntries(TOOL_NAMES.map((tool): [ToolName, ToolHandler] => [tool, tool === "worker_result" ? held : async (facts, args) => once(tool, facts, args)])) as Record<ToolName, ToolHandler>;
  return {
    handlers: Object.freeze(handlers),
    stop() {
      stopping = true;
      for (const wake of [...waking]) wake();
    },
  };
}
