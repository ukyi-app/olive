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
import type { AskedPullOptions, AskedPullRead } from "../frontdoor/pull-request.ts";
import type { RepositoryBaseOptions, RepositoryBaseRead } from "../frontdoor/repository-base.ts";
import { type AssignmentContext, eligibleConnections } from "../roles/assign.ts";
import { type AttachedWorkers, AUTHOR_ROLE, handleToolCall, READER_ROLE, REVIEW_ROLE, TOOL_NAMES, type ToolAnswer, type ToolAuthorPort, type ToolName, type ToolPorts, type ToolPullPort } from "../scheduler/tools.ts";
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

// 저장소의 지금 기준을 현관에 묻는다. waitMs 안에 끝나고, signal이 멈추면 바로 끝난다.
export type ReadBase = (repository: string, options?: RepositoryBaseOptions) => Promise<RepositoryBaseRead>;

// 그 입력에서 관리자가 말한 PR과 인자를 견주고, 같으면 고정 커밋을 현관에 묻는다. 끝나는 때는 위와 같다.
export type ReadPull = (inputJobId: string, repository: string, number: number, options: AskedPullOptions) => Promise<AskedPullRead>;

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
  // 있을 때만 작성 부탁을 받는다.
  readonly author?: { readonly port: Omit<ToolAuthorPort, "base">; readonly readBase: ReadBase };
  // 있을 때만 공개 PR 리뷰의 부탁을 받는다.
  readonly pull?: { readonly port: Omit<ToolPullPort, "pin">; readonly readPull: ReadPull };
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
  const { author, pull } = deps;

  // 호출 하나가 현관에 물을 것과 그 답. 처리기는 동기라 스스로 묻지 못한다: 답이 없으면 물을 것만 적고 모름으로 끝난다.
  interface Lookup {
    ask: ((options: AskedPullOptions) => Promise<void>) | null;
    base: RepositoryBaseRead | null;
    pull: AskedPullRead | null;
  }
  const newLookup = (): Lookup => ({ ask: null, base: null, pull: null });
  const portsFor = (lookup: Lookup, owner: string): ToolPorts => ({
    ...deps.ports,
    ...(author === undefined
      ? {}
      : {
          author: {
            ...author.port,
            base(repository) {
              const { base } = lookup;
              if (base === null) lookup.ask = async (options) => void (lookup.base = await author.readBase(repository, options));
              if (base === null || base.kind === "unknown") return { known: false };
              return { known: true, value: base.kind === "pinned" ? base : null };
            },
          } satisfies ToolAuthorPort,
        }),
    ...(pull === undefined
      ? {}
      : {
          pull: {
            ...pull.port,
            pin(repository, number) {
              const { pull: read } = lookup;
              if (read === null) lookup.ask = async (options) => void (lookup.pull = await pull.readPull(owner, repository, number, options));
              if (read === null || read.kind === "unknown") return { known: false };
              if (read.kind === "not_named") return { known: true, value: "pull_not_named" };
              return { known: true, value: read.kind === "pinned" ? read.request : read.reason };
            },
          } satisfies ToolPullPort,
        }),
  });

  function once(tool: ToolName, facts: ToolCallFacts, args: unknown, lookup: Lookup = newLookup()): WorkerToolAnswer {
    try {
      const input = processing();
      if (!input.known) return { outcome: "unknown", tool };
      const owner = facts.inputJobId;
      if (owner === null || input.value !== owner) return { outcome: "refused", tool, reason: "not_own_input", field: null };
      const answer = handleToolCall(tool, args, { session: facts.session, requestId: owner, callId: facts.callId, now: deps.now(), stop: stopState() }, portsFor(lookup, owner));
      // 작성, 두 리뷰, 격리 읽기에는 보통 걸리는 시간을 재 둔 값이 없다.
      const role = (args as { role?: unknown } | null)?.role;
      return answer.outcome === "ok" && answer.tool === "start_worker" && role !== AUTHOR_ROLE && role !== REVIEW_ROLE && role !== READER_ROLE ? { ...answer, usualMinutes: Math.ceil(deps.programLimitMs / 60_000) } : answer;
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

  // 새 작성 부탁과 새 PR 리뷰의 부탁은 현관의 답을 읽은 뒤 처리기를 처음부터 다시 부른다. 묻는 동안 정지, 세션 교체, 처리 중인 입력이 바뀌었거나
  // 닫혔으면 거기서 거절된다. 기다리는 것은 이 호출 하나다: 다른 접수, 박자, 정지는 그대로 돈다.
  const start: ToolHandler = async (facts, args, waitedMs, connected) => {
    // 물을 일이 없는 감독은 시계를 읽지 않는다.
    if (author === undefined && pull === undefined) return once("start_worker", facts, args);
    const from = deps.monoNow();
    const lookup = newLookup();
    const answer = once("start_worker", facts, args, lookup);
    if (lookup.ask === null || stopping) return answer;
    // 단조 시계의 차는 소수인데 현관 링크는 정수 ms의 기다림만 받는다.
    const waitMs = Math.floor(RESULT_HOLD_MS - waitedMs - (deps.monoNow() - from));
    if (!(waitMs > 0)) return answer;
    const abort = new AbortController();
    const stopped = Promise.withResolvers<false>();
    const wake = () => {
      abort.abort();
      stopped.resolve(false);
    };
    waking.add(wake);
    let answered: boolean;
    try {
      answered = await Promise.race([lookup.ask({ signal: abort.signal, waitMs }).then(() => true), stopped.promise]);
    } catch {
      return answer;
    } finally {
      waking.delete(wake);
    }
    // 끝 차례는 현관의 답과 같은 때에 올 수 있어 멈춤도 여기서 다시 본다: 먼저 온 답이 기다림을 이긴다. 연결이 끊겼으면 모델은 이 부탁이 실패한
    // 것으로 알고 있다.
    if (!answered || stopping || !connected()) return answer;
    return once("start_worker", facts, args, lookup);
  };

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

  const handlers = Object.fromEntries(TOOL_NAMES.map((tool): [ToolName, ToolHandler] => [tool, tool === "worker_result" ? held : tool === "start_worker" ? start : async (facts, args) => once(tool, facts, args)])) as Record<ToolName, ToolHandler>;
  return {
    handlers: Object.freeze(handlers),
    stop() {
      stopping = true;
      for (const wake of [...waking]) wake();
    },
  };
}
