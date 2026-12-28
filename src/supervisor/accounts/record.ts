// 모델의 실패를 그 실행의 계정 상태로 장부에 적고, 모델이 다시 답하면 시각이 있는 상태를 지운다. 신호는 넷이다: 확정된 결과, 본체의 턴이 실패한
// 까닭, 본체의 모델이 부른 도구, 본체의 모델이 쓴 답 글. 무엇이 상태가 되는지는 judge.ts와 choose.ts의 blockAfter만 정하고, 여기는 신호를 그 판정에 넘기고 때를 정한다.
// 설명은 account-judge.md다.
//
// 적는 것은 곁다리다. 신호를 받는 함수는 메모리만 만지고 장부와 파일은 tick만 만진다. tick은 한 번에 신호 하나만 보고 던지지 않는다.
// 장부는 고장을 표시하지 않는 읽기와 쓰기로만 만진다. 적지 못한 것은 기록 한 줄이고 다시 하지 않는다. 배정이 적힌 상태로 계정을 고르는
// 감독(switching)만 잠깐의 까닭으로 적지 못한 실패를 처음 시도에서 안 것과 함께 쥐고 다시 적는다: 버리면 막힌 계정이 다음 배정에 다시 나온다.
import { failureOf } from "../../diagnosis/failure.ts";
import type { Result, STOP_FAILURE_ERRORS } from "../../contract/v1/index.ts";
import { finishedByModel } from "../../diagnosis/memo.ts";
import type { AccountFailureOutcome, AccountFirstTry, AccountRunPeek, AccountSuccessOutcome, AccountView, Ledger } from "../../ledger/index.ts";
import { opens } from "../../session/turn-report.ts";
import type { ToolCallFacts, ToolHandler } from "../dispatch/tool-calls.ts";
import { AUTH_METHODS, ROLE_POLICIES } from "../roles/policy.ts";
import type { ModelReply } from "../runtime/reply-tool-wiring.ts";
import type { PeekableClock } from "../runtime/shared-clock.ts";
import { releaseResult } from "../scheduler/result-release.ts";
import { readStored, type ReadGate, type ResultBackend } from "../scheduler/result-store.ts";
import { blockAfter, type Seat } from "./choose.ts";
import { judgeFailure, type Verdict } from "./judge.ts";

// 적기를 기다리는 신호의 상한. 장부 시계를 읽지 못하는 동안 줄이 자라지 않게 한다. 넘으면 새 신호를 버리되, 실패일 수 있는 신호는 성공 하나를 밀어낸다.
export const WAITING_MAX = 64;
// 확정을 기다리는 결과의 판정을 기억하는 수. 넘으면 성공부터 잊는다. 잊은 것은 적을 때 결과 파일에서 읽는다.
export const HELD_MAX = 64;
// 기억하는 호출의 수. 넘으면 오래된 것부터 잊는다.
export const CALLS_MAX = 256;
// 끝나지 않은 도구 호출 때문에 신호 하나를 미루는 상한. 호출이 이어지거나 처리기가 끝나지 않아도 적히게 한다.
export const HOLD_MAX_MS = 5 * 60_000;
// 결과 파일을 읽지 못한 실패를 쥐는 상한. 보관소는 잠깐의 오류와 영영 읽지 못할 파일을 가르지 않으므로, 끝을 두지 않으면 배정이 멈춘다.
export const UNREAD_MAX_MS = 5 * 60_000;
// 자기 실패를 적은 본체 세션을 끝내기 전에 낼 글을 기다리는 상한. 답 글의 다시 내기에는 횟수 상한이 없고, 그 턴의 끝 보고까지 잃으면 세션 실행기도 스스로
// 새로 열지 않아, 끝을 두지 않으면 막힌 세션이 하루 교체까지 자리를 쥔다. 다시 내기의 가장 긴 쉼(BACKOFF_MAX_BEATS 박자)을 여러 번 담는 길이다.
// 대가: 이때까지 보관하지 못한 글은 나가지 못할 수 있다.
export const REPLIES_DUE_MAX_MS = 10 * 60_000;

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
  // no_state: 계정 탓이 아니거나 모르는 까닭이라 상태를 바꾸지 않았다. dropped: 줄이 차서 버렸다. failed: 적지 못했고 다시 하지 않는다.
  // retrying: 적지 못해 다시 적는다. 신호마다 처음 한 번만 남긴다. 나머지는 장부의 답이다.
  readonly outcome: "no_state" | "dropped" | "failed" | "retrying" | AccountFailureOutcome | AccountSuccessOutcome;
  // 판정의 까닭 이름. 성공이거나 판정하지 못했으면 null이다.
  readonly cause: Verdict["cause"] | null;
  readonly reason: string | null;
};

export interface AccountRecordPorts {
  readonly ledger: Pick<Ledger, "peekAccountRun" | "peekAccounts" | "peekInputReceivedAt" | "accountReleases" | "recordAccountFailure" | "recordAccountSuccess">;
  readonly backend: ResultBackend;
  // 하한을 올리지 않는 읽기만 쓴다: 곁다리가 다음 박자의 시계 판정을 바꾸지 않게.
  readonly clock: Pick<PeekableClock, "peek">;
  // 프로세스 단조 시각. 끝내기를 기다린 시간만 잰다: 벽시계로 재면 앞으로 튄 만큼 일찍 끝내 낼 수 있던 글을 버린다.
  readonly monoNow: () => number;
  // 지금 끝나지 않은 도구 호출이 있는가. 적기는 동기라 그동안 적으면 호출의 시한이 지나 사람이 답을 받지 못할 수 있다.
  readonly callsOpen: (now: number) => boolean;
  // 그 본체 실행에 아직 글을 낼 일이 남았는가: 끝나지 않은 도구 호출이나, 그 세션이 살아 있어야 다시 낼 수 있는 답 글. 참인 동안 세션을 끝내면 그 글이 거절된다.
  // 영영 참일 수 있다(REPLIES_DUE_MAX_MS).
  readonly repliesDue: (runId: string, now: number) => boolean;
  // 배정이 적힌 상태로 계정을 고르는 감독인가. 거짓이면 실패를 다시 적지 않고 수동 선택도 만지지 않는다.
  readonly switching: boolean;
  readonly log: (event: "account_record", fields: AccountRecordNote) => void;
  // 낼 글이 남았는데 상한이 지나 끝내도 된다고 처음 답한 실행. 정지의 까닭 이름은 글을 다 낸 때와 같아 이 줄로만 가른다.
  readonly onOverdue: (note: { readonly runId: string; readonly waitedMs: number }) => void;
}

export interface AccountRecorder {
  // 보관한 결과. 판정만 쥐고 글은 쥐지 않는다: 적기를 미루는 사이에 원문 잊기가 결과 파일을 지울 수 있다.
  readonly resultStored: (runId: string, digest: string, result: Result) => void;
  // 결과가 확정된 실행. 역할과 성공 여부는 가리지 않고 받는다.
  resultSettled(runId: string): void;
  turnFailed(turn: FailedTurn): void;
  // 본체의 모델이 그 말의 턴에서 쓴 답 글.
  modelReplied(reply: ModelReply): void;
  // 모델만 부르는 도구의 처리기를 싸서, 불릴 때마다 본체의 모델이 답한 것으로 받는다. 함정: request_reply는 넘기지 않는다. 모델이 답하지 못한 턴의
  // 안내 글도 그 도구로 온다. 둘을 가른 뒤의 글만 modelReplied로 받는다(runtime/reply-tool-wiring.ts의 onModelReply).
  watchModel(handlers: Readonly<Record<string, ToolHandler>>): Readonly<Record<string, ToolHandler>>;
  // 자기 실패로 계정이 막힌 본체 세션을 지금 끝내도 되는가. 장부를 읽지 않는다: 그 뒤 계정이 풀렸어도 그 세션은 더 답하지 않는다. 글을 낼 일이 남았으면
  // REPLIES_DUE_MAX_MS까지 거짓이다(repliesDue). 고정 계정으로 도는 감독에는 없다: 끝내면 막힌 계정으로 곧바로 다시 연다.
  // 함정: 도는 세션의 실행만 묻는다. 묻는 실행이 아닌 기억은 끝난 실행의 것으로 보고 지운다.
  readonly sessionBlocked?: (runId: string, now: number) => boolean;
  // 받았지만 아직 적지 않은 실패가 있는가. 배정이 계정을 고르기 전에 묻는다(select.ts). 참이면 그 배정이 기다리므로 다음 tick은 실패를 미루지 않는다: 미루면
  // 본체가 그 배정의 결과를 기다리는 호출 때문에 HOLD_MAX_MS까지 서로 기다린다.
  awaitFailures(): boolean;
  // 기다리는 신호 하나를 적는다. 끝나지 않은 도구 호출이 있으면 HOLD_MAX_MS까지 미룬다. 박자와 답 처리 뒤에만 부른다.
  tick(): void;
}

// 자격이 account인 역할만 자기 계정으로 모델을 부른다. 나머지는 중계의 계정이 막힌 것이라 그 실행의 계정에 적으면 엉뚱한 계정이 막힌다.
const ownsAccount = (seat: string): seat is Seat => Object.hasOwn(ROLE_POLICIES, seat) && ROLE_POLICIES[seat as keyof typeof ROLE_POLICIES].credential === "account";

// 결과에서 까닭 이름만 꺼내고 글은 아무에게도 주지 않으므로 원문을 더 쓸 수 없게 된 결과도 읽는다.
const ALWAYS_READABLE: ReadGate = { readable: () => ({ known: true, value: true }) };

// 결과 하나의 판정. answered: 모델이 끝까지 답했다. nothing: 실패도 성공도 아니다.
type Evidence = Verdict | "answered" | "nothing";
const evidenceOf = (result: Result): Evidence => failureOf(result) ?? (finishedByModel(result) ? "answered" : "nothing");
interface Held {
  readonly digest: string;
  readonly evidence: Evidence;
}

type Judged = { readonly seat: Seat; readonly verdict: Verdict; readonly failedAt: number };
// answered: 실패가 아니라 성공이다. nothing: 적을 것이 없는 실행이다. 기록도 남기지 않는다.
// passing: 파일을 잠깐 읽지 못한 것일 수 있다.
type Reading = Judged | "answered" | "nothing" | { readonly unread: string; readonly passing?: true };

type Signal =
  // held가 null이면 적을 때 결과 파일에서 읽는다.
  | { readonly kind: "result"; readonly runId: string; readonly held: Held | null }
  | { readonly kind: "failed"; readonly runId: string; readonly turn: FailedTurn }
  | { readonly kind: "answered"; readonly runId: string; readonly inputJobId: string };
// 다시 적는 신호는 앞의 시도에서 안 것을 쥔다. 바뀐 시계와 파일로 처음부터 다시 판단하면 그사이 지난 옛 해제나 지워진 파일이 실패를 버리게 한다.
interface Waiting {
  // 결과 파일에서 읽은 판정은 held로 옮겨 둔다.
  signal: Signal;
  heldFrom: number | null;
  // 적다가 실패한 신호를 처음 적으려 한 때와 그때까지의 해제. 실패의 때는 이보다 늦게 적지 않는다: 시도마다 새로 잡으면 그사이 관리자가 푼 잠금이
  // 다시 걸린다. 그 뒤의 해제인지는 장부가 가른다(recordAccountFailure의 firstTry).
  firstTry?: AccountFirstTry;
  // 결과 파일을 처음 읽지 못한 때. 장부가 막혀 있던 시간은 파일을 기다린 시간이 아니다.
  unreadFrom?: number;
}
const isSuccess = (signal: Signal): boolean => signal.kind === "answered" || (signal.kind === "result" && signal.held?.evidence === "answered");

type StateRow = AccountView["states"][number];
// 성공이 지울 수 있는 줄. 잠금은 관리자만 풀고 역할의 대기는 이 표에 없다.
const isTimed = ({ block }: StateRow): boolean => block !== null && "recheckAt" in block;

export function createAccountRecorder(ports: AccountRecordPorts): AccountRecorder {
  const waiting = new Map<string, Waiting>();
  const stored = new Map<string, Held>();
  const calls = new Set<string>();
  // 자기 실패를 장부에 적었고 더 답하지 않는 본체 실행. 메모리로 충분하다: 감독이 다시 뜨면 도는 세션은 모두 새로 열린다.
  // 고정 계정으로 도는 감독에는 없다. since는 처음 적은 단조 시각이다: 같은 실행의 뒤 실패가 상한을 늘리지 않게 한다.
  const blockedSessions = ports.switching ? new Map<string, { readonly since: number; noted: boolean }>() : null;
  let awaited = false;

  const note = (fields: AccountRecordNote): void => {
    try {
      ports.log("account_record", fields);
    } catch {
      // 기록 실패는 적기를 바꾸지 않는다.
    }
  };
  const sourceOf = (signal: Signal) => (signal.kind === "result" ? "result" : "turn");
  const drop = (signal: Signal): void => note({ runId: signal.runId, source: sourceOf(signal), outcome: "dropped", cause: null, reason: "too_many" });

  function push(key: string, signal: Signal): void {
    const before = waiting.get(key);
    if (before !== undefined) {
      // 파일을 읽지 못해 다시 보는 사이에 같은 보고가 또 와서 판정을 알게 됐다.
      const learned = before.firstTry !== undefined && before.signal.kind === "result" && before.signal.held === null && signal.kind === "result" && signal.held !== null && !isSuccess(signal);
      // 같은 세션의 뒤 말이 앞 말보다 늦은 성공이다. 자리와 미룬 때는 그대로 둔다.
      if (signal.kind === "answered" || learned) waiting.set(key, { ...before, signal });
      return;
    }
    if (waiting.size >= WAITING_MAX) {
      const spare = isSuccess(signal) ? undefined : [...waiting].find(([, entry]) => isSuccess(entry.signal));
      if (spare === undefined) return drop(signal);
      waiting.delete(spare[0]);
      drop(spare[1].signal);
    }
    waiting.set(key, { signal, heldFrom: null });
  }

  const answered = ({ runId, inputJobId }: ModelReply): void => push(`answered/${runId}`, { kind: "answered", runId, inputJobId });

  function settle(runId: string): void {
    const held = stored.get(runId) ?? null;
    stored.delete(runId);
    if (held?.evidence !== "nothing") push(`result/${runId}`, { kind: "result", runId, held });
  }

  function judgeTurn(run: AccountRunPeek, turn: FailedTurn): Reading {
    if (run.seat !== "orchestrator") return { unread: "not_session" };
    const method = AUTH_METHODS.find((known) => known === run.method);
    if (method === undefined) return { unread: "unknown_method" };
    return { seat: "orchestrator", verdict: judgeFailure(method, { tool: "interactive", event: "StopFailure", error: turn.error }), failedAt: turn.receivedAt };
  }

  function judgeResult({ seat, inputRequestId, result }: AccountRunPeek, entry: Waiting, signal: Extract<Signal, { kind: "result" }>): Reading {
    const { held } = signal;
    if (!ownsAccount(seat)) return "nothing";
    if (result === null || inputRequestId === null) return { unread: "no_result" };
    let evidence: Evidence;
    if (held?.digest === result.resultDigest) evidence = held.evidence;
    else {
      const read = readStored({ backend: ports.backend, gate: ALWAYS_READABLE }, { ref: result.storedRef, owner: inputRequestId, digest: result.resultDigest });
      if (read.status !== "ok") return { unread: `result_${read.status}`, ...(read.status === "unknown" ? { passing: true } : {}) };
      const released = releaseResult(read.bytes);
      if (released.status !== "ok") return { unread: `result_${released.status}` };
      evidence = evidenceOf(released.result);
      entry.signal = { ...signal, held: { digest: result.resultDigest, evidence } };
    }
    return typeof evidence === "string" ? evidence : { seat, verdict: evidence, failedAt: result.storedAt };
  }

  // 참이면 적지 못했지만 다시 적을 실패다.
  function record(entry: Waiting, now: number): boolean {
    const { signal } = entry;
    const { runId } = signal;
    const source = sourceOf(signal);
    let cause: Verdict["cause"] | null = null;
    const failed = (reason: string): false => (note({ runId, source, outcome: "failed", cause, reason }), false);
    // 잠깐의 까닭으로 적지 못했다.
    const again = (reason: string): boolean => {
      if (!ports.switching || isSuccess(signal)) return failed(reason);
      if (entry.firstTry === undefined) note({ runId, source, outcome: "retrying", cause, reason });
      entry.firstTry ??= { at: now, releases: ports.ledger.accountReleases() };
      return true;
    };
    try {
      // 성공은 대부분의 턴에서 온다. 지울 줄이 하나도 없으면 읽기 한 번으로 끝낸다.
      let timed: readonly StateRow[] | null = null;
      if (isSuccess(signal)) {
        timed = readTimed();
        if (timed === null) return failed("ledger_unread");
        if (timed.length === 0) return false;
      }
      const run = ports.ledger.peekAccountRun(runId);
      if (!run.known) return run.reason === "corrupt" ? failed("ledger_unread") : again("ledger_unread");
      if (run.value === null) return failed("unknown_run");
      const read = signal.kind === "answered" ? "answered" : signal.kind === "failed" ? judgeTurn(run.value, signal.turn) : judgeResult(run.value, entry, signal);
      if (read === "nothing") return false;
      if (read === "answered") {
        timed ??= readTimed();
        if (timed === null) return failed("ledger_unread");
        clear(signal, run.value, timed, now, failed);
        return false;
      }
      if ("unread" in read) {
        entry.unreadFrom ??= now;
        return read.passing === true && now - entry.unreadFrom < UNREAD_MAX_MS ? again(read.unread) : failed(read.unread);
      }
      cause = read.verdict.cause;
      // 받은 때를 감독의 시계로 읽지 못한 호출은 보낸 쪽의 시각을 싣는다. 장부는 앞날의 실패를 받지 않는다.
      const failedAt = Math.min(read.failedAt, entry.firstTry?.at ?? now, now);
      // 지급 예정은 구독의 상태에 쓰이지 않는다. API 키의 보류는 예정을 모르면 하루 뒤에 다시 본다.
      const block = blockAfter(read.verdict, read.seat, failedAt, null);
      if (block === null) {
        note({ runId, source, outcome: "no_state", cause, reason: null });
        return false;
      }
      const failure = { runId, cause, block, failedAt, now };
      const answer = ports.switching ? ports.ledger.recordAccountFailure(failure, { settlePick: true, onePerRun: signal.kind === "result", firstTry: entry.firstTry }) : ports.ledger.recordAccountFailure(failure);
      // 나머지 거절은 값이 그 실행이나 장부의 규칙과 맞지 않는 것이라 다시 해도 같다.
      if (!answer.ok) return answer.reason === "ledger_unwritable" ? again(answer.reason) : failed(answer.reason);
      // 답의 이름은 가리지 않는다: 이미 풀린 실패(settled)여도 세션은 닫혀 있다. 같은 세션이 다음 말을 받는 까닭이면 도는 대화라 끝내지 않는다.
      if (signal.kind === "failed" && !opens(signal.turn.error) && blockedSessions?.has(runId) === false) blockedSessions.set(runId, { since: ports.monoNow(), noted: false });
      note({ runId, source, outcome: answer.outcome, cause, reason: null });
      return false;
    } catch {
      return failed("threw");
    }
  }

  function readTimed(): readonly StateRow[] | null {
    const accounts = ports.ledger.peekAccounts();
    return accounts.known ? accounts.value.states.filter(isTimed) : null;
  }

  // 성공의 때는 모델이 답했을 수 있는 가장 이른 때다: 작업자는 시작을 지시한 때, 본체는 그 말을 받은 때. 결과나 호출을 받은 때로 잡으면 막히기 전에 나온
  // 답이 늦게 닿아 새 한도를 지운다.
  function clear(signal: Signal, run: AccountRunPeek, timed: readonly StateRow[], now: number, failed: (reason: string) => void): void {
    let from = run.startedAt;
    if (signal.kind === "answered") {
      const received = ports.ledger.peekInputReceivedAt(signal.inputJobId);
      if (!received.known) return failed("ledger_unread");
      from = received.value;
    }
    // 지금보다 뒤의 때는 시계가 물러난 것이다. 지금으로 낮추면 그사이 새로 걸린 한도보다 늦은 성공으로 보여 그 한도를 지운다.
    if (from === null || from > now) return;
    const succeededAt = from;
    if (!timed.some((row) => row.account === run.account && row.method === run.method && row.failedAt !== null && row.failedAt < succeededAt)) return;
    const answer = ports.ledger.recordAccountSuccess({ runId: signal.runId, succeededAt, now });
    if (!answer.ok) return failed(answer.reason);
    note({ runId: signal.runId, source: sourceOf(signal), outcome: answer.outcome, cause: null, reason: null });
  }

  return {
    resultStored(runId, digest, result) {
      try {
        if (!ownsAccount(result.role)) return;
        const held: Held = { digest, evidence: evidenceOf(result) };
        const failure = typeof held.evidence !== "string";
        if (!stored.has(runId) && stored.size >= HELD_MAX) {
          const spare = [...stored].find(([, { evidence }]) => typeof evidence === "string");
          if (spare === undefined && !failure) return;
          stored.delete(spare?.[0] ?? stored.keys().next().value!);
        }
        stored.set(runId, held);
      } catch {
        // 쥐지 못한 판정은 적을 때 결과 파일에서 읽는다. 여기서 던지면 결과 보고의 받음 확인이 나가지 않는다.
      }
    },
    resultSettled: settle,
    turnFailed(turn) {
      const key = `turn/${turn.runId}/${turn.callId}`;
      if (calls.has(key)) return;
      calls.add(key);
      if (calls.size > CALLS_MAX) for (const oldest of calls) {
        calls.delete(oldest);
        break;
      }
      push(key, { kind: "failed", runId: turn.runId, turn });
    },
    modelReplied: answered,
    watchModel: (handlers) =>
      Object.fromEntries(
        Object.entries(handlers).map(([tool, handler]): [string, ToolHandler] => [
          tool,
          (facts: ToolCallFacts, ...rest) => {
            const { runId, inputJobId } = facts;
            if (inputJobId !== null) answered({ runId, inputJobId });
            return handler(facts, ...rest);
          },
        ]),
      ),
    ...(blockedSessions === null
      ? {}
      : {
          sessionBlocked: (runId: string, now: number) => {
            for (const known of blockedSessions.keys()) if (known !== runId) blockedSessions.delete(known);
            const blocked = blockedSessions.get(runId);
            if (blocked === undefined) return false;
            if (!ports.repliesDue(runId, now)) return true;
            const waitedMs = Math.floor(ports.monoNow() - blocked.since);
            if (!(waitedMs >= REPLIES_DUE_MAX_MS)) return false;
            if (!blocked.noted) {
              blocked.noted = true;
              try {
                ports.onOverdue({ runId, waitedMs });
              } catch {
                // 기록 실패는 끝낼지를 바꾸지 않는다.
              }
            }
            return true;
          },
        }),
    awaitFailures() {
      let unread = false;
      // 결과 검사가 확정한 뒤 던지면 그 결과는 resultSettled로 오지 않는다. 확정되지 않은 결과는 기다리지 않는다: 끝내 확정되지 않을 수 있다.
      for (const [runId, { evidence }] of [...stored]) {
        if (typeof evidence === "string") continue;
        const run = ports.ledger.peekAccountRun(runId);
        // 깨진 줄은 다시 읽어도 같다. 줄로 옮겨 버리게 한다.
        if (run.known ? run.value !== null && run.value.result !== null : run.reason === "corrupt") settle(runId);
        else if (!run.known) unread = true;
      }
      if (unread || [...waiting.values()].some(({ signal }) => !isSuccess(signal))) awaited = true;
      return awaited;
    },
    tick() {
      const hurried = awaited;
      awaited = false;
      // 실패일 수 있는 신호가 먼저다. 성공을 먼저 보면 지울 줄이 아직 없어 지나가고, 뒤에 적힌 그 앞의 한도가 남는다.
      const next = [...waiting].find(([, { signal }]) => !isSuccess(signal)) ?? [...waiting][0];
      if (next === undefined) return;
      const now = ports.clock.peek();
      // 시계를 읽지 못하면 신호를 쥐고 다음에 다시 본다.
      if (now.state !== "ok") return;
      const [key, entry] = next;
      const { signal, heldFrom } = entry;
      if (!(hurried && !isSuccess(signal)) && ports.callsOpen(now.at) && (heldFrom === null || now.at - heldFrom < HOLD_MAX_MS)) {
        // 뒤에 선 신호도 지금부터 센다. 차례가 온 뒤부터 세면 상한이 줄의 길이만큼 늘어난다.
        for (const entry of waiting.values()) entry.heldFrom ??= now.at;
        return;
      }
      waiting.delete(key);
      // 줄의 끝으로 보낸다: 읽지 못하는 하나가 다른 실패의 적기를 막지 않게.
      if (record(entry, now.at)) waiting.set(key, entry);
    },
  };
}
