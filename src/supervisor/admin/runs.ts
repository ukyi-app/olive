// 관리 통로의 실행 목록(runs): 도는 실행, 대기 실행, 최근에 끝난 실행과 그 까닭. 읽기 하나뿐이고 장부에 쓰지 않는다. 장부 읽기는 실패해도
// 장부를 고장으로 표시하지 않는 peekRuns 한 번이고, 한 동기 구간이라 감독의 박자가 이 답을 기다리는 자리가 없다. 답의 칸과 까닭의 뜻은
// README "감독 관리 통로"의 "실행 목록"이다.
// 함정: 배정 전 부탁은 실행 줄이 아니라 여기 나오지 않는다. 그 수는 status의 queued에만 든다.
import type { Ledger, RunPeek } from "../../ledger/index.ts";
import { failedOutcome } from "../dispatch/life-loop.ts";
import { ADMIN_LIMITS, type AdminArgs, type AdminReply, encodeReply, ENDED_STATES, RUN_ROLES, type RunEndReason, type RunLine, type RunRole, type Runs } from "./protocol.ts";
import type { AdminSources } from "./status.ts";

export interface RunsPorts {
  readonly ledger: Pick<Ledger, "peekRuns">;
}

export const RUNS_LIMITS = {
  // 끝나지 않은 실행을 장부에서 읽는 줄 수의 상한. 답 한 줄(4,096바이트)에 들어가는 수보다 넉넉하다.
  open: 64,
  // 싣는 끝난 실행의 수.
  ended: 10,
} as const;

const among = <T extends string>(value: unknown, list: readonly T[]): value is T => (list as readonly unknown[]).includes(value);

// 끝난 까닭. 끝나지 않은 줄은 null이다. 결과 없이 확정된 작업자의 판정은 수명 박자가 확정에 쓰는 식(failedOutcome)이고, 그 "실패"에서 종료
// 영수증이 기한이라고 적은 것만 deadline으로 가른다.
export function reasonOf(run: Pick<RunPeek, "kind" | "state" | "hasResult" | "closedByOperator" | "cancelledInQueue" | "outcomeFacts">): RunEndReason | null {
  if (!among(run.state, ENDED_STATES)) return null;
  // 세션에는 결과도 확정도 없다. 교체로 끝난 것과 깨져서 끝난 것을 이 다섯 이름으로 가르지 못한다.
  if (run.kind !== "worker") return "unknown";
  if (run.state === "not_started") return run.closedByOperator ? "failed" : run.cancelledInQueue ? "cancelled" : "unknown";
  if (run.hasResult) return "completed";
  const outcome = run.outcomeFacts === null ? null : failedOutcome(run.outcomeFacts);
  if (outcome === "failed" && run.outcomeFacts?.exit === "deadline") return "deadline";
  return outcome ?? "unknown";
}

const BYTES = new TextEncoder();

// 답 한 줄이 상한 안에 들도록 뒤의 줄부터 뺀다. 줄의 차례가 자리를 쥔 것, 대기, 끝난 것이고 각각 새 것부터라, 끝난 것 가운데 오래된 것이
// 먼저 빠지고 도는 것이 끝까지 남는다. more는 장부 읽기가 상한에서 멈췄다는 뜻이다.
export function fitRuns(lines: readonly RunLine[], more: boolean): Runs {
  let runs: Runs = { runs: lines, truncated: more };
  for (let n = lines.length - 1; n >= 0 && BYTES.encode(encodeReply({ kind: "runs", runs })).length > ADMIN_LIMITS.replyMaxBytes; n -= 1) runs = { runs: lines.slice(0, n), truncated: true };
  return runs;
}

// 칸이 없는 요청이다. 복원 5단계 전에는 장부를 읽지 않고 모름이다(status·holds와 같은 이름).
export function runsHandler(sources: AdminSources, ports: RunsPorts): (args: AdminArgs) => AdminReply {
  return (args) => {
    if (Object.keys(args).length !== 0) return { kind: "refused", reason: "malformed" };
    try {
      if (sources.progress().restored !== true) return { kind: "unknown", reason: "restore_not_done" };
      const read = ports.ledger.peekRuns(RUNS_LIMITS);
      if (read.known !== true) return { kind: "unknown", reason: "ledger_unreadable" };
      const lines: RunLine[] = [];
      for (const run of [...read.value.open, ...read.value.ended]) {
        const role: RunRole | string | null = run.kind === "session" ? "session" : run.role;
        // 정한 이름 밖의 역할은 글일 수 있어 싣지 않는다.
        if (!among(role, RUN_ROLES)) return { kind: "unknown", reason: "out_of_range" };
        lines.push({ runId: run.runId, role, executorId: run.executorId, state: run.state, changedAt: run.changedAt, reason: reasonOf(run) });
      }
      return { kind: "runs", runs: fitRuns(lines, read.value.more) };
    } catch {
      return { kind: "unknown", reason: "read_threw" };
    }
  };
}
