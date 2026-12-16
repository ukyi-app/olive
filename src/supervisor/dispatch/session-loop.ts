// 세션 박자: 세션 실행기 하나에 세션 실행을 접수하고, 장부가 받은 증거(규칙 확인, 교체면 인수)로 startSession을 부른 뒤
// 그 성공 답으로만 session_start를 내보낸다. 닿지 않은 세션 시작과 모른다고 옮긴 세션 실행에는 session_stop을 적고 한 번 내보낸다.
// 상태를 갖지 않는다: 장부·접수·연결 후보·자격 참조·난수·서명·내보내기는 포트로, 정책과 지금 시각은 인자로 받는다.
// 감독이 다시 떠도 장부만 다시 읽어 이어 간다(대기 세션 실행을 다시 쓰고, 적힌 시작·정지를 새로 만들지 않는다).
//
// 지키는 것:
// 1. 세션 대상이 없으면(정책 null) 어떤 포트도 읽지 않는다. 지금 배포에는 세션 대상이 없다(session-loop.md "켜지는 조건").
// 2. 닫혔거나 모르면 쓰지 않는다. 접수·정지 세대·실행 목록·연결 후보·증거를 쓰기 전에 읽고, 쓰기마다 바로 앞에서 박자 유효 문을 본다(send-gate.ts의 공유 차례).
// 3. 시작 봉투는 startSession의 성공 답(run·issuedAt)과 넘긴 세션 근거로만 만든다. 표식은 쓰지 않는다: 표식이 받치는 D-90 자동 닫기는
//    작업자 실행만 닫는다(send-gate.md "세션 시작"). 내보내지 못하면 장부에 적힌 그대로 두고 재전송 박자(resend.ts)가 다시 낸다.
// 4. 대기 세션 실행은 실행기마다 하나만 둔다. 둘이면 장부가 어느 쪽의 근거인지 정하지 못해(session_candidate_ambiguous) 영영 보류된다.
// 5. 세션 실행의 출구는 다음 세대의 인수뿐이고, 장부는 session_stop이 적힌 앞 실행만 인수로 끝낸다(session_stop_missing).
//    그래서 닿지 않은 시작과 unknown_running에는 이 박자가 session_stop을 적는다. 정지를 적은 박자는 시작하지 않는다(다음 박자가 본다).
import { ACTION_SPECS, type Envelope, executorName, limits, parsePrincipal } from "../../contract/v1/index.ts";
import { type CredentialRef, type Ledger, REFUSALS as LEDGER_REFUSALS, type Refusal as LedgerRefusal, type Restorer, type Run, type SessionEvidence } from "../../ledger/index.ts";
import type { AccountRef } from "../accounts/fixed.ts";
import type { CandidateSource } from "./assign-loop.ts";
import { newUuid, sealDraft, sessionStartDraft, stopDraft } from "./envelopes.ts";
import type { CredentialPort, InstructionSink, Random, Signer } from "./ports.ts";
import { callAfterGate, holdBeatValid, sendInstruction } from "./send-gate.ts";

export type SessionLoopLedger = Pick<Ledger, "listRuns" | "instructionTimes" | "unansweredInstructions" | "sessionEvidence" | "admitRun" | "startSession" | "recordStopInstruction">;

export interface SessionLoopPorts {
  readonly ledger: SessionLoopLedger;
  readonly intake: Pick<Restorer, "intakeOpen" | "stopGeneration">;
  // 배정 박자와 같은 연결 후보(세대를 모르면 known: false). 세션 실행기의 인사가 여기서 보여야 "붙어 있다"로 친다.
  readonly connections: CandidateSource;
  readonly credentials: CredentialPort;
  readonly random: Random;
  readonly signer: Signer;
  readonly sink: InstructionSink;
  // 박자 유효 문. 빠지면 늘 유효다(이 부품 단독의 쓰임). 조립은 반드시 넘긴다.
  readonly beatValid?: () => boolean;
}

// 배포가 넣는 값. 코드에 기본값이 없다. 세션 대상이 없으면 조립이 이 값 대신 null을 넘긴다.
export interface SessionLoopPolicy {
  // 적용한 등록표의 활성 세션 실행기 하나의 주체 이름(executor/session/<인스턴스>/<저장소>).
  readonly executorId: string;
  // 세션 실행이 쓸 고정 계정(감독 계정과 같은 것, D-126).
  readonly account: AccountRef;
  // 실행기 인사에서 기대하는 정책 revision. 인사의 값이 다르면 접수하지 않는다.
  readonly policyRevision: string;
  // 접수할 때 실행 줄에 적는 기한(접수 시각부터, ms). 장부의 시작 불가 판정(deadline_passed)에만 쓰인다.
  readonly deadlineMs: number;
}

// 세션 시작이 닿지 않았다고 볼 때까지의 시간(발행 시각부터). 봉투 수명과 시계 차이를 넘기면 어느 실행기도 그 봉투를 받을 수 없다.
// 접수 영수증이 이미 있으면 닿은 것이라 이 시간으로 정지하지 않는다.
export const SESSION_START_UNREACHED_MS = (ACTION_SPECS.session_start.lifetimeMs ?? limits.MESSAGE_TTL_MS) + limits.CLOCK_SKEW_MS;

// 이 박자가 적는 정지의 사유. 시작이 닿지 않았거나 실행기 쪽 세션을 모르는 것은 세션이 깨진 것과 같은 전체 재시작으로 푼다(D-52).
export const SESSION_STOP_REASON = "session_broken";

export const SESSION_READS = ["runs", "instruction_times", "unanswered", "candidates", "evidence"] as const;
export type SessionRead = (typeof SESSION_READS)[number];

// 시작하지 않고 기다리는 이유. 장부에 아무것도 쓰지 않았다.
export type HeldReason =
  // 다른 실행기의 세션 실행이 세션 자리를 쥐었다, 또는 자리를 쥔 세션 실행이 둘 이상이다(스키마상 없는 상태).
  | "slot_other_executor"
  | "slot_ambiguous"
  | "executor_not_linked"
  | "policy_mismatch"
  | "takeover_missing"
  // 가장 늦은 시각의 인수·규칙 확인이 둘 이상이거나 시각이 읽히지 않아 어느 쪽이 늦은지 모른다. 더 늦은 증거를 기다린다.
  | "takeover_order_unknown"
  | "rule_check_missing"
  | "rule_check_order_unknown"
  | "rule_check_unproven"
  | "queued_ambiguous"
  | "credential_unknown";

export type NotSentReason = "beat_closed" | "draft_refused" | "seal_refused" | "seal_threw" | "sink_unavailable" | "no_connection" | "too_late_to_send" | "send_threw" | "send_answer_malformed";

// 장부 거절마다 다음 동작. close_queued: 그 대기 실행을 닫았다(다음 박자가 새로 접수한다). wait_evidence: 새 규칙 확인·인수를 기다린다.
// wait_stop: 앞 실행의 정지·인수를 기다린다. retry: 다음 박자에 새 ID로 다시 한다. hold: 접수·정지·장부 상태가 풀리기를 기다린다.
export type NextStep = "close_queued" | "wait_evidence" | "wait_stop" | "retry" | "hold";

const NEXT: Partial<Record<LedgerRefusal, NextStep>> = {
  run_generation_stale: "close_queued",
  deadline_passed: "close_queued",
  rule_check_unproven: "wait_evidence",
  marker_mismatch: "wait_evidence",
  permit_used: "wait_evidence",
  takeover_unknown: "wait_evidence",
  takeover_used: "wait_evidence",
  takeover_other_executor: "wait_evidence",
  takeover_not_latest: "wait_evidence",
  takeover_required: "wait_stop",
  previous_session_live: "wait_stop",
  session_stop_missing: "wait_stop",
  slot_busy: "wait_stop",
  session_candidate_ambiguous: "hold",
  session_id_used: "retry",
};
export const nextStepOf = (reason: LedgerRefusal): NextStep => NEXT[reason] ?? "hold";

export type StopOutcome =
  | { readonly runId: string; readonly outcome: "stop_sent"; readonly requestId: string }
  // 대기 실행이라 지시 없이 not_started로 닫았다(장부 #recordStop). 내보낼 것이 없다.
  | { readonly runId: string; readonly outcome: "queued_closed" }
  // 장부에 session_stop을 적었고 내보내지 못했다. 이 박자는 다시 내지 않고 재전송 박자가 같은 요청으로 낸다(resend.md "세션 정지").
  | { readonly runId: string; readonly outcome: "stop_recorded_not_sent"; readonly requestId: string; readonly reason: NotSentReason }
  | { readonly runId: string; readonly outcome: "stop_refused"; readonly reason: LedgerRefusal }
  | { readonly runId: string; readonly outcome: "stop_failed"; readonly failure: "random_unavailable" | "threw" | "malformed_answer" };

export type StartOutcome =
  | { readonly kind: "sent"; readonly runId: string; readonly requestId: string; readonly sessionId: string; readonly generation: number }
  | { readonly kind: "recorded_not_sent"; readonly runId: string; readonly requestId: string; readonly sessionId: string; readonly reason: NotSentReason }
  | { readonly kind: "start_refused"; readonly runId: string; readonly reason: LedgerRefusal; readonly next: NextStep; readonly closed: boolean }
  | { readonly kind: "admit_refused"; readonly reason: LedgerRefusal }
  // 장부를 부르지 않았거나(random_unavailable) 던졌거나 답의 꼴이 틀렸다. 적혔는지 모르므로 봉투를 만들지 않는다.
  | { readonly kind: "failed"; readonly step: "admit" | "start"; readonly failure: "random_unavailable" | "threw" | "malformed_answer" };

export type SessionTickResult =
  | { readonly kind: "not_run"; readonly reason: "no_session_target" | "malformed_now" | "intake_closed" | "stop_generation_unknown" | "beat_closed" }
  | { readonly kind: "not_run"; readonly reason: "read_unknown"; readonly read: SessionRead }
  // 정지를 하나라도 시도한 박자. 시작은 다음 박자가 본다.
  | { readonly kind: "stopped"; readonly stops: readonly StopOutcome[] }
  | { readonly kind: "idle"; readonly reason: "session_live"; readonly runId: string }
  | { readonly kind: "held"; readonly reason: HeldReason }
  | { readonly kind: "started"; readonly start: StartOutcome };

const OPEN_STATES: readonly string[] = ["preparing", "running", "stopping", "unknown_running"];
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;
const isTime = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const isRefusal = (value: unknown): value is LedgerRefusal => (LEDGER_REFUSALS as readonly unknown[]).includes(value);

function read<T>(fn: () => unknown): T | null {
  try {
    const answer = fn();
    return isObject(answer) && answer.known === true ? (answer.value as T) : null;
  } catch {
    return null;
  }
}

function uuid(random: Random): string | null {
  try {
    return newUuid(random);
  } catch {
    return null;
  }
}

function beatValid(ports: SessionLoopPorts): boolean {
  return holdBeatValid(ports)();
}

// 장부 답의 꼴: 성공(ok true), 장부 이름의 거절, 그 밖(모름).
type Called = { readonly kind: "closed" } | { readonly kind: "threw" } | { readonly kind: "called"; readonly value: unknown };

function answerOf(call: Called): { ok: true; value: Record<string, unknown> } | { ok: false; reason: LedgerRefusal } | "closed" | "threw" | "malformed" {
  if (call.kind === "closed") return "closed";
  if (call.kind === "threw") return "threw";
  const answer: unknown = call.value;
  if (!isObject(answer)) return "malformed";
  if (answer.ok === true) return { ok: true, value: answer };
  if (answer.ok === false && isRefusal(answer.reason)) return { ok: false, reason: answer.reason };
  return "malformed";
}

// 봉한 봉투를 내보낸다. 시작이 아닌 봉투와 세션 시작은 표식 없이 공유 함수 하나로만 싣는다.
async function deliver(ports: SessionLoopPorts, envelope: Envelope): Promise<NotSentReason | null> {
  const gate = await sendInstruction(ports, envelope, null);
  if (gate.kind === "beat_closed") return "beat_closed";
  if (gate.kind === "sink_unavailable") return "sink_unavailable";
  if (gate.kind !== "answered") return "send_threw";
  if (gate.answer === "sent") return null;
  if (gate.answer === "no_connection" || gate.answer === "too_late_to_send") return gate.answer;
  return "send_answer_malformed";
}

function seal(ports: SessionLoopPorts, drafted: ReturnType<typeof stopDraft> | ReturnType<typeof sessionStartDraft>, at: number): Envelope | NotSentReason {
  if (!drafted.ok) return "draft_refused";
  try {
    const sealed = sealDraft(drafted.draft, at, { random: ports.random, signer: ports.signer });
    return sealed.ok ? sealed.envelope : "seal_refused";
  } catch {
    return "seal_threw";
  }
}

// 정지가 필요한 우리 세션 실행. 둘 다 읽지 못하면 모름이다(정지하지도 시작하지도 않는다).
// - preparing: 그 session_start가 아직 답(접수 영수증)을 받지 못했고 발행 + SESSION_START_UNREACHED_MS가 지났다. 답을 받은 지시는
//   미응답 목록에서 빠지므로 목록에 없으면 닿은 시작이다.
// - unknown_running: 그 실행에 종료 지시가 적힌 적이 없다(instructionTimes의 lastStopAt). 정지 뒤 다시 끊긴 실행에 두 번째 정지를 적지 않는다.
function needsStop(ports: SessionLoopPorts, run: Run, now: number, unanswered: () => readonly { runId: string; action: string; issuedAt: number }[] | null): boolean | "instruction_times" | "unanswered" {
  if (run.state === "unknown_running") {
    const times = read<{ lastStopAt: number | null } | null>(() => ports.ledger.instructionTimes(run.runId));
    if (!isObject(times) || (times.lastStopAt !== null && !isTime(times.lastStopAt))) return "instruction_times";
    return times.lastStopAt === null;
  }
  if (run.state !== "preparing" || run.acceptedReceiptId !== null) return false;
  const items = unanswered();
  if (items === null) return "unanswered";
  const start = items.find((item) => item.runId === run.runId && item.action === "session_start");
  if (start === undefined) return false;
  if (!isTime(start.issuedAt)) return "unanswered";
  return now - start.issuedAt >= SESSION_START_UNREACHED_MS;
}

async function stopOne(ports: SessionLoopPorts, run: Run, stopGeneration: number, now: number): Promise<StopOutcome | "beat_closed"> {
  const runId = run.runId;
  const requestId = uuid(ports.random);
  if (requestId === null) return { runId, outcome: "stop_failed", failure: "random_unavailable" };
  const stopInput = { runId, requestId, action: "session_stop" as const, stopGeneration, now, reason: SESSION_STOP_REASON };
  const call = callAfterGate(() => { const ledger = ports.ledger; return { receiver: ledger, fn: ledger.recordStopInstruction, args: [stopInput] }; }, () => beatValid(ports));
  const answer = answerOf(call);
  if (answer === "closed") return "beat_closed";
  if (answer === "threw" || answer === "malformed") return { runId, outcome: "stop_failed", failure: answer === "threw" ? "threw" : "malformed_answer" };
  if (!answer.ok) return { runId, outcome: "stop_refused", reason: answer.reason };
  const after = answer.value.run;
  if (!isObject(after) || after.runId !== runId) return { runId, outcome: "stop_failed", failure: "malformed_answer" };
  if (after.state === "not_started") return { runId, outcome: "queued_closed" };
  const sealed = seal(ports, stopDraft({ action: "session_stop", run, requestId, stopGeneration, reason: SESSION_STOP_REASON }), now);
  if (typeof sealed === "string") return { runId, outcome: "stop_recorded_not_sent", requestId, reason: sealed };
  const notSent = await deliver(ports, sealed);
  return notSent === null ? { runId, outcome: "stop_sent", requestId } : { runId, outcome: "stop_recorded_not_sent", requestId, reason: notSent };
}

type Chosen = { marker: string; ruleCheckId: string; takeoverReceiptId: string | null };

// 가장 늦은 하나를 그 줄의 시각으로 고른다. 없으면 null, 가장 늦은 시각을 둘 이상이 나누거나 시각이 읽히지 않으면 "order_unknown"이다.
// 읽기가 준 줄 순서는 쓰지 않는다: 시각이 같은 줄 사이의 차례는 무작위 ID라, 그것으로 고르면 늦은 rule_missing이 앞의 rule_present에
// 가려질 수 있다(D-51). 순서를 모르면 시작하지 않는다.
function latest<T>(items: readonly T[], at: (item: T) => unknown): T | null | "order_unknown" {
  let best: T | null = null;
  let bestAt = 0;
  let tied = false;
  for (const item of items) {
    const t = at(item);
    if (!isTime(t)) return "order_unknown";
    if (best === null || t > bestAt) {
      best = item;
      bestAt = t;
      tied = false;
    } else if (t === bestAt) {
      tied = true;
    }
  }
  return tied ? "order_unknown" : best;
}

// 쓸 증거를 고른다. 첫 세션은 그 실행기의 가장 늦은 규칙 확인이 rule_present이고 재시작 표식·허가를 실었을 때만 쓴다(늦은 확인이
// rule_missing이면 앞의 rule_present로 되돌아가지 않는다, D-51). 교체는 앞 실행의 가장 늦은 인수와, 그 인수의 새 표식을 실은 가장 늦은
// 규칙 확인을 쓴다: 장부는 교체 때 규칙 확인의 표식을 대조하지 않으므로 옛 세대의 확인을 넘기지 않게 여기서 맞춘다.
function choose(evidence: SessionEvidence, executorId: string, previousRunId: string | null): Chosen | HeldReason {
  const checks = evidence.ruleChecks.filter((c) => c.sender === executorId);
  if (previousRunId === null) {
    const last = latest(checks, (c) => c.checkedAt);
    if (last === null) return "rule_check_missing";
    if (last === "order_unknown") return "rule_check_order_unknown";
    if (last.outcome !== "rule_present" || last.restartedMarkerDigest === null || last.startPermitId === null) return "rule_check_unproven";
    return { marker: last.restartedMarkerDigest, ruleCheckId: last.reportId, takeoverReceiptId: null };
  }
  const takeover = latest(evidence.takeovers.filter((t) => t.sender === executorId && t.previousRunId === previousRunId), (t) => t.takenOverAt);
  if (takeover === null) return "takeover_missing";
  if (takeover === "order_unknown") return "takeover_order_unknown";
  const check = latest(checks.filter((c) => c.restartedMarkerDigest === takeover.newGenerationMarkerDigest), (c) => c.checkedAt);
  if (check === null) return "rule_check_missing";
  if (check === "order_unknown") return "rule_check_order_unknown";
  if (check.outcome !== "rule_present") return "rule_check_unproven";
  return { marker: takeover.newGenerationMarkerDigest, ruleCheckId: check.reportId, takeoverReceiptId: takeover.receiptId };
}

function linkedHello(ports: SessionLoopPorts, executorId: string): { profile_revision: string; policy_revision: string } | null | "unknown" {
  let answer: unknown;
  try {
    answer = ports.connections.candidates();
  } catch {
    return "unknown";
  }
  if (!isObject(answer) || answer.known !== true || !Array.isArray(answer.value)) return "unknown";
  for (const candidate of answer.value as unknown[]) {
    try {
      const { principal, hello } = candidate as { principal: unknown; hello: unknown };
      if (!isObject(principal) || principal.kind !== "session_executor" || !isObject(hello)) continue;
      if (executorName("session", principal.instance as string, principal.storage as string) !== executorId) continue;
      if (typeof hello.profile_revision === "string" && typeof hello.policy_revision === "string") return { profile_revision: hello.profile_revision, policy_revision: hello.policy_revision };
    } catch {
      continue;
    }
  }
  return null;
}

async function credentialOf(ports: SessionLoopPorts, account: AccountRef): Promise<CredentialRef | null> {
  try {
    const answer: unknown = await ports.credentials.reference({ account: account.account, method: account.method });
    return isObject(answer) && answer.known === true && isObject(answer.credential) ? (answer.credential as unknown as CredentialRef) : null;
  } catch {
    return null;
  }
}

export async function sessionTick(ports: SessionLoopPorts, policy: SessionLoopPolicy | null, now: number): Promise<SessionTickResult> {
  if (policy === null) return { kind: "not_run", reason: "no_session_target" };
  if (!isTime(now)) return { kind: "not_run", reason: "malformed_now" };
  let open = false;
  try {
    open = ports.intake.intakeOpen() === true;
  } catch {
    open = false;
  }
  if (!open) return { kind: "not_run", reason: "intake_closed" };
  let stopGeneration: unknown;
  try {
    stopGeneration = ports.intake.stopGeneration();
  } catch {
    stopGeneration = null;
  }
  if (!Number.isSafeInteger(stopGeneration) || (stopGeneration as number) < 0) return { kind: "not_run", reason: "stop_generation_unknown" };
  const generation = stopGeneration as number;
  const { executorId } = policy;
  if (parsePrincipal(executorId)?.kind !== "session_executor") return { kind: "held", reason: "executor_not_linked" };

  const all = read<Run[]>(() => ports.ledger.listRuns());
  if (all === null || !Array.isArray(all) || !all.every(isObject)) return { kind: "not_run", reason: "read_unknown", read: "runs" };
  const sessions = all.filter((r) => r.kind === "session");

  // 1. 정지. 판단을 모두 읽은 뒤에 쓴다(하나라도 모르면 이 박자는 쓰지 않는다).
  // 미응답 지시는 처음 필요할 때 한 번만 읽는다.
  let items: readonly { runId: string; action: string; issuedAt: number }[] | null | undefined;
  const unanswered = () => {
    if (items === undefined) {
      const value = read<{ instructions?: unknown }>(() => ports.ledger.unansweredInstructions());
      items = isObject(value) && Array.isArray(value.instructions) && value.instructions.every(isObject) ? (value.instructions as { runId: string; action: string; issuedAt: number }[]) : null;
    }
    return items;
  };
  const toStop: Run[] = [];
  for (const run of sessions) {
    if (run.executorId !== executorId) continue;
    const need = needsStop(ports, run, now, unanswered);
    if (typeof need === "string") return { kind: "not_run", reason: "read_unknown", read: need };
    if (need) toStop.push(run);
  }
  if (toStop.length > 0) {
    const stops: StopOutcome[] = [];
    for (const run of toStop) {
      const outcome = await stopOne(ports, run, generation, now);
      if (outcome === "beat_closed") return stops.length === 0 ? { kind: "not_run", reason: "beat_closed" } : { kind: "stopped", stops };
      stops.push(outcome);
    }
    return { kind: "stopped", stops };
  }

  // 2. 자리. 세션 자리를 쥔 실행은 많아야 하나다(runs_one_per_slot).
  const holding = sessions.filter((r) => OPEN_STATES.includes(r.state));
  if (holding.length > 1) return { kind: "held", reason: "slot_ambiguous" };
  const holder = holding[0];
  if (holder !== undefined && holder.executorId !== executorId) return { kind: "held", reason: "slot_other_executor" };
  if (holder !== undefined && (holder.state === "preparing" || holder.state === "running")) return { kind: "idle", reason: "session_live", runId: holder.runId };
  const previousRunId = holder?.runId ?? null;

  // 3. 실행기 연결과 증거.
  const hello = linkedHello(ports, executorId);
  if (hello === "unknown") return { kind: "not_run", reason: "read_unknown", read: "candidates" };
  if (hello === null) return { kind: "held", reason: "executor_not_linked" };
  if (hello.policy_revision !== policy.policyRevision) return { kind: "held", reason: "policy_mismatch" };
  const evidence = read<SessionEvidence>(() => ports.ledger.sessionEvidence({ executorId, previousRunId }));
  if (evidence === null || !Array.isArray(evidence.takeovers) || !Array.isArray(evidence.ruleChecks)) return { kind: "not_run", reason: "read_unknown", read: "evidence" };
  const chosen = choose(evidence, executorId, previousRunId);
  if (typeof chosen === "string") return { kind: "held", reason: chosen };

  // 4. 대기 세션 실행: 있으면 그 하나를 쓰고, 없으면 접수한다.
  const queued = sessions.filter((r) => r.executorId === executorId && r.state === "queued");
  if (queued.length > 1) return { kind: "held", reason: "queued_ambiguous" };
  let run = queued[0];
  if (run === undefined) {
    const credential = await credentialOf(ports, policy.account);
    if (credential === null) return { kind: "held", reason: "credential_unknown" };
    const runId = uuid(ports.random);
    if (runId === null) return { kind: "started", start: { kind: "failed", step: "admit", failure: "random_unavailable" } };
    const admitInput = {
      kind: "session" as const,
      runId,
      dedupeKey: null,
      inputRequestId: null,
      role: null,
      snapshotDigest: null,
      inputDigest: null,
      profileRevision: hello.profile_revision,
      policyRevision: policy.policyRevision,
      executorId,
      credential,
      deadlineAt: now + policy.deadlineMs,
      budgetLeft: 0,
      now,
    };
    const admitted = answerOf(callAfterGate(() => { const ledger = ports.ledger; return { receiver: ledger, fn: ledger.admitRun, args: [admitInput] }; }, () => beatValid(ports)));
    if (admitted === "closed") return { kind: "not_run", reason: "beat_closed" };
    if (admitted === "threw" || admitted === "malformed") return { kind: "started", start: { kind: "failed", step: "admit", failure: admitted === "threw" ? "threw" : "malformed_answer" } };
    if (!admitted.ok) return { kind: "started", start: { kind: "admit_refused", reason: admitted.reason } };
    const made = admitted.value.run;
    if (!isObject(made) || made.runId !== runId) return { kind: "started", start: { kind: "failed", step: "admit", failure: "malformed_answer" } };
    run = made as unknown as Run;
  }
  return { kind: "started", start: await startOne(ports, run, chosen, generation, now) };
}

async function startOne(ports: SessionLoopPorts, run: Run, chosen: Chosen, stopGeneration: number, now: number): Promise<StartOutcome> {
  const runId = run.runId;
  const requestId = uuid(ports.random);
  const sessionId = uuid(ports.random);
  if (requestId === null || sessionId === null) return { kind: "failed", step: "start", failure: "random_unavailable" };
  const startInput = { runId, requestId, stopGeneration, now, sessionId, generationMarkerDigest: chosen.marker, takeoverReceiptId: chosen.takeoverReceiptId, ruleCheckId: chosen.ruleCheckId, handoffRef: null, handoffDigest: null };
  const call = callAfterGate(() => { const ledger = ports.ledger; return { receiver: ledger, fn: ledger.startSession, args: [startInput] }; }, () => beatValid(ports));
  const answer = answerOf(call);
  if (answer === "closed") return { kind: "recorded_not_sent", runId, requestId, sessionId, reason: "beat_closed" };
  if (answer === "threw" || answer === "malformed") return { kind: "failed", step: "start", failure: answer === "threw" ? "threw" : "malformed_answer" };
  if (!answer.ok) {
    const next = nextStepOf(answer.reason);
    // 시작할 수 없게 된 대기 실행은 닫는다(queued → not_started, 지시 없음). 닫지 못하면 다음 박자가 같은 거절로 다시 닫는다.
    const closing = next === "close_queued" ? await stopOne(ports, run, stopGeneration, now) : null;
    const closed = closing !== null && closing !== "beat_closed" && closing.outcome === "queued_closed";
    return { kind: "start_refused", runId, reason: answer.reason, next, closed };
  }
  const issuedAt = answer.value.issuedAt;
  const session = answer.value.session;
  const generation = isObject(session) && Number.isSafeInteger(session.generation) ? (session.generation as number) : -1;
  // 여기부터 장부에는 시작이 적혔다. 실패는 그 실행을 그대로 두고 재전송 박자에 맡긴다(새 요청 ID로 다시 만들지 않는다).
  const drafted = sessionStartDraft({
    run: answer.value.run as Parameters<typeof sessionStartDraft>[0]["run"],
    session: { generationMarkerDigest: chosen.marker, takeoverReceiptId: chosen.takeoverReceiptId, ruleCheckId: chosen.ruleCheckId, handoffDigest: null },
    requestId,
    stopGeneration,
    issuedAt: issuedAt as number | null | undefined,
  });
  // 봉하는 시각은 박자의 now와 장부의 발행 시각 가운데 늦은 값이다(assign-loop.ts의 시작과 같은 이유).
  const sealAt = isTime(issuedAt) && issuedAt > now ? issuedAt : now;
  const sealed = seal(ports, drafted, sealAt);
  if (typeof sealed === "string") return { kind: "recorded_not_sent", runId, requestId, sessionId, reason: sealed };
  const notSent = await deliver(ports, sealed);
  return notSent === null ? { kind: "sent", runId, requestId, sessionId, generation } : { kind: "recorded_not_sent", runId, requestId, sessionId, reason: notSent };
}
