// 모델의 실패를 그 실행의 계정 상태로 장부에 적는다. 신호는 둘이다: 확정된 결과에 실린 까닭과, 본체의 턴이 실패한 까닭.
// 무엇이 상태가 되는지는 judge.ts와 choose.ts의 blockAfter만 정하고, 여기는 신호를 그 판정에 넘기고 때를 정한다. 설명은 account-judge.md다.
//
// 적는 것은 곁다리다. 신호를 받는 두 함수는 메모리의 줄에 넣기만 하고 장부와 파일은 tick만 만진다. tick은 한 번에 신호 하나만 보고 던지지 않는다.
// 장부는 고장을 표시하지 않는 읽기와 쓰기로만 만진다. 실패는 기록 한 줄이고 다시 하지 않는다.
import { failureOf } from "../../diagnosis/failure.ts";
import type { STOP_FAILURE_ERRORS } from "../../contract/v1/index.ts";
import type { AccountRunPeek, Ledger } from "../../ledger/index.ts";
import { AUTH_METHODS, ROLE_POLICIES } from "../roles/policy.ts";
import type { PeekableClock } from "../runtime/shared-clock.ts";
import { releaseResult } from "../scheduler/result-release.ts";
import { readStored, type ReadGate, type ResultBackend } from "../scheduler/result-store.ts";
import { blockAfter, type Seat } from "./choose.ts";
import { judgeFailure, type Verdict } from "./judge.ts";

// 적기를 기다리는 신호의 상한. 장부 시계를 읽지 못하는 동안 줄이 자라지 않게 한다. 넘으면 새 신호를 버린다.
export const WAITING_MAX = 64;
// 기억하는 호출의 수. 넘으면 오래된 것부터 잊는다.
export const CALLS_MAX = 256;
// 끝나지 않은 도구 호출 때문에 신호 하나를 미루는 상한. 호출이 이어지거나 처리기가 끝나지 않아도 적히게 한다.
export const HOLD_MAX_MS = 5 * 60_000;

export interface FailedTurn {
  readonly runId: string;
  // 같은 호출이 다시 오면 같은 실패다.
  readonly callId: string;
  readonly error: (typeof STOP_FAILURE_ERRORS)[number];
  readonly receivedAt: number;
}

export type AccountRecordNote = {
  readonly runId: string;
  readonly source: "result" | "turn";
  // no_state: 계정 탓이 아니거나 모르는 까닭이라 상태를 바꾸지 않았다. dropped: 줄이 차서 버렸다. failed: 적지 못했다. 나머지는 장부의 답이다.
  readonly outcome: "no_state" | "dropped" | "failed" | "recorded" | "recorded_clock_doubt" | "settled" | "kept_locked";
  // 판정의 까닭 이름. 판정하지 못했으면 null이다.
  readonly cause: Verdict["cause"] | null;
  readonly reason: string | null;
};

export interface AccountRecordPorts {
  readonly ledger: Pick<Ledger, "peekAccountRun" | "recordAccountFailure">;
  readonly backend: ResultBackend;
  // 하한을 올리지 않는 읽기만 쓴다: 곁다리가 다음 박자의 시계 판정을 바꾸지 않게.
  readonly clock: Pick<PeekableClock, "peek">;
  // 지금 끝나지 않은 도구 호출이 있는가. 적기는 동기라 그동안 적으면 호출의 시한이 지나 사람이 답을 받지 못할 수 있다.
  readonly callsOpen: (now: number) => boolean;
  readonly log: (event: "account_record", fields: AccountRecordNote) => void;
}

export interface AccountRecorder {
  // 결과가 확정된 실행. 역할과 성공 여부는 가리지 않고 받는다.
  resultSettled(runId: string): void;
  turnFailed(turn: FailedTurn): void;
  // 기다리는 신호 하나를 적는다. 끝나지 않은 도구 호출이 있으면 HOLD_MAX_MS까지 미룬다. 박자와 답 처리 뒤에만 부른다.
  tick(): void;
}

// 자격이 account인 역할만 자기 계정으로 모델을 부른다. 나머지는 중계의 계정이 막힌 것이라 그 실행의 계정에 적으면 엉뚱한 계정이 막힌다.
const ownsAccount = (seat: string): seat is Seat => Object.hasOwn(ROLE_POLICIES, seat) && ROLE_POLICIES[seat as keyof typeof ROLE_POLICIES].credential === "account";

// 결과에서 까닭 이름만 꺼내고 글은 아무에게도 주지 않으므로 원문을 더 쓸 수 없게 된 결과도 읽는다.
const ALWAYS_READABLE: ReadGate = { readable: () => ({ known: true, value: true }) };

type Judged = { readonly seat: Seat; readonly verdict: Verdict; readonly failedAt: number };
// nothing: 적을 실패가 없는 실행이다. 기록도 남기지 않는다.
type Reading = Judged | "nothing" | { readonly unread: string };

export function createAccountRecorder(ports: AccountRecordPorts): AccountRecorder {
  const waiting = new Map<string, { readonly runId: string; readonly turn: FailedTurn | null; heldFrom: number | null }>();
  const calls = new Set<string>();

  const note = (fields: AccountRecordNote): void => {
    try {
      ports.log("account_record", fields);
    } catch {
      // 기록 실패는 적기를 바꾸지 않는다.
    }
  };

  function push(key: string, runId: string, turn: FailedTurn | null): void {
    if (waiting.has(key)) return;
    if (waiting.size >= WAITING_MAX) return note({ runId, source: turn === null ? "result" : "turn", outcome: "dropped", cause: null, reason: "too_many" });
    waiting.set(key, { runId, turn, heldFrom: null });
  }

  function judgeTurn(run: AccountRunPeek, turn: FailedTurn): Reading {
    if (run.seat !== "orchestrator") return { unread: "not_session" };
    const method = AUTH_METHODS.find((known) => known === run.method);
    if (method === undefined) return { unread: "unknown_method" };
    return { seat: "orchestrator", verdict: judgeFailure(method, { tool: "interactive", event: "StopFailure", error: turn.error }), failedAt: turn.receivedAt };
  }

  function judgeResult({ seat, inputRequestId, result }: AccountRunPeek): Reading {
    if (!ownsAccount(seat)) return "nothing";
    if (result === null || inputRequestId === null) return { unread: "no_result" };
    const stored = readStored({ backend: ports.backend, gate: ALWAYS_READABLE }, { ref: result.storedRef, owner: inputRequestId, digest: result.resultDigest });
    if (stored.status !== "ok") return { unread: `result_${stored.status}` };
    const released = releaseResult(stored.bytes);
    if (released.status !== "ok") return { unread: `result_${released.status}` };
    const verdict = failureOf(released.result);
    return verdict === null ? "nothing" : { seat, verdict, failedAt: result.storedAt };
  }

  function record(runId: string, turn: FailedTurn | null, now: number): void {
    const source = turn === null ? "result" : "turn";
    let cause: Verdict["cause"] | null = null;
    const failed = (reason: string) => note({ runId, source, outcome: "failed", cause, reason });
    try {
      const run = ports.ledger.peekAccountRun(runId);
      if (!run.known) return failed("ledger_unread");
      if (run.value === null) return failed("unknown_run");
      const read = turn === null ? judgeResult(run.value) : judgeTurn(run.value, turn);
      if (read === "nothing") return;
      if ("unread" in read) return failed(read.unread);
      cause = read.verdict.cause;
      // 받은 때를 감독의 시계로 읽지 못한 호출은 보낸 쪽의 시각을 싣는다. 장부는 앞날의 실패를 받지 않는다.
      const failedAt = Math.min(read.failedAt, now);
      // 지급 예정은 구독의 상태에 쓰이지 않는다. API 키의 보류는 예정을 모르면 하루 뒤에 다시 본다.
      const block = blockAfter(read.verdict, read.seat, failedAt, null);
      if (block === null) return note({ runId, source, outcome: "no_state", cause, reason: null });
      const answer = ports.ledger.recordAccountFailure({ runId, cause, block, failedAt, now });
      if (!answer.ok) return failed(answer.reason);
      note({ runId, source, outcome: answer.outcome, cause, reason: null });
    } catch {
      failed("threw");
    }
  }

  return {
    resultSettled: (runId) => push(`result/${runId}`, runId, null),
    turnFailed(turn) {
      const key = `turn/${turn.runId}/${turn.callId}`;
      if (calls.has(key)) return;
      calls.add(key);
      if (calls.size > CALLS_MAX) for (const oldest of calls) {
        calls.delete(oldest);
        break;
      }
      push(key, turn.runId, turn);
    },
    tick() {
      const [next] = waiting;
      if (next === undefined) return;
      const now = ports.clock.peek();
      // 시계를 읽지 못하면 신호를 쥐고 다음에 다시 본다.
      if (now.state !== "ok") return;
      const [key, { runId, turn, heldFrom }] = next;
      if (ports.callsOpen(now.at) && (heldFrom === null || now.at - heldFrom < HOLD_MAX_MS)) {
        // 뒤에 선 신호도 지금부터 센다. 차례가 온 뒤부터 세면 상한이 줄의 길이만큼 늘어난다.
        for (const signal of waiting.values()) signal.heldFrom ??= now.at;
        return;
      }
      waiting.delete(key);
      record(runId, turn, now.at);
    },
  };
}
