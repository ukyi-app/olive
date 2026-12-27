// 감독의 출력 효과(답·카드·게시·진행 후보)를 현관에 내는 송신기. 출력을 부르는 생산자(도구 request_reply·request_approval·
// request_publication과 진행 단계)는 O10이다(D-223): 이 모듈은 포트다. src/에서 송신기를 만드는 곳은 감독이 만든 답 글의 내부 연산
// (reply-candidates.ts, D-233)과 게시 도구의 처리기(publication-tool.ts, 잇는 곳은 runtime/publication-tool-wiring.ts) 둘이고, 답 글의 내부 연산을 부르는 생산자는 시험 클러스터의 고정 답 도구(test-reply.ts), request_reply 처리기
// 후보(reply-tool.ts), 쓸 계정이 없을 때의 고정 안내(blocked-notice.ts) 셋이다. 처리기 후보는 잇기 조각(runtime/reply-tool-wiring.ts)만 만든다(test/supervisor/frontdoor/outputs.test.ts의 정적 시험).
//
// 내는 차례. 하나라도 막히면 싣지 않는다.
// 1. 장부 묶음 쓰기(recordFrontDoorOutput, 쓰기 모드 start): 낸 효과 줄과 내용 줄(게시면 게시 연결까지)을 싣기 전에 한 트랜잭션으로 적는다.
//    본문의 두 세대가 장부의 지금 정지 세대·실행 세대인지는 장부가 그 트랜잭션 안에서 닫는다(계약 출력 넷의 세대 규칙은 둘 다 current).
// 2. 조립의 접수 문(IntakeGate): 열려 있고 그 정지 세대가 본문의 것과 같아야 한다. 계약은 닫힌 접수에서 출력을 받지 않는다(intake_closed).
//    장부 쓰기와 문 사이에 조립의 래치가 닫혔을 수 있어 장부의 허가만 믿지 않는다.
// 2a. 자체 후보 등록을 실은 답 글(attempt.self)은 그 등록이 지금 장부 시각으로도 열려 있는지 다시 본다(selfOpen). 장부 쓰기가 걸린 사이
//    입력의 기한이 지났을 수 있다. 닫혔으면 input_closed, 확인하지 못하면 eligibility_unknown으로 싣지 않는다. 열려 있으면 그 확인이 쓴
//    기한(closesAt)을 링크에 넘겨, 봉하기 직전에 읽은 issued_at이 그 기한 이상이면 싣지 않는다. 확인 트랜잭션 자체가 걸린 시간도 기한
//    안에 든다. 링크가 유효한 시각으로 만료를 보면 그 닫힘을 장부에 커밋(selfExpired)한 뒤에만 input_closed이고, 시계가 무효이거나
//    커밋하지 못하면 eligibility_unknown이다(다시 낼 수 있다). 게시 도구는 같은 자리의 확인을 부를 때 넘긴다(DeliverOptions.open). 적을 닫힘이 없어 봉하기
//    직전에 본 만료도 eligibility_unknown이다.
// 3. 봉하기·싣기: 지금 링크(current)의 sendOutput. 봉투의 body_digest가 장부에 적은 request_digest와 같을 때만 싣는다.
// 4. 바로 답(job_status) 반영. 게시의 확정 답이면 확정과 PR 번호를 settleFrontDoorPublication 한 번으로 적는다. 답을 잃으면(시간 초과·
//    끊김·답 거절, 또는 싣지 못함) 같은 job_id·request_digest로 job_lookup을 한 번 하고 같은 길로 반영한다.
//
// 장부에 적었지만 싣지 못한 줄(문이 닫힘, 지금 링크 없음, 싣기 실패)은 그대로 둔다. 낸 효과 줄은 고치거나 지울 수 없고(판 15 트리거),
// 그 줄은 "현관에 내기로 한 것"이지 "현관이 받은 것"이 아니다. 같은 세대 안이면 같은 본문(같은 job_id)으로 다시 낸다(계약 "다시 보낼 때는
// 같은 본문", 장부는 existing). 게시는 게시 연결이 확정 전으로 남아 재시작 복원 4단계가 현관에 묻는다: 현관이 모르면 unknown으로 남아 그
// 자리만 막고 접수는 닫지 않는다(ledger.md 4단계). 다시 낼 때의 규칙은 retryStep 하나다. 그 규칙을 걸음마다 따라가는 루프는 output-retry.ts의 runOutputRetry이고, 시험 고정 답은
// 자기 표식 루프에서 같은 판정(failsAgain)을 쓴다.
//
// 함정: 후보 내용·본문을 기록에 싣지 않는다. 결과의 갈래 이름과 job_id만 낸다.
import { digestOf } from "../../contract/v1/index.ts";
import type {
  ApprovalCardRequest,
  JobRef,
  JobStatus,
  LookupOutcome,
  NoAnswerCause,
  ProgressUpdate,
  PublicationCandidate,
  ReplyCandidate,
} from "../../contract/v2/index.ts";
import type { FrontDoorSelfCandidateInput, Ledger } from "../../ledger/index.ts";
import type { Random } from "../dispatch/ports.ts";
import type { IntakeGate } from "./effects.ts";
import { type FrontDoorLink, SendDeadlinePassed, SendDeadlineUnknown } from "./link.ts";

const FRONT_DOOR = "front-door";

type Generated = "job_id" | "stop_generation" | "execution_generation";
type Fields<T> = T extends unknown ? Omit<T, Generated> : never;

// 생산자가 넘기는 출력 하나. job_id와 두 세대는 송신기가 채운다(세대는 내는 순간의 지금 값이어야 한다).
export type OutputDraft =
  | { readonly action: "reply_candidate"; readonly fields: Fields<ReplyCandidate> }
  | { readonly action: "approval_card_request"; readonly fields: Fields<ApprovalCardRequest> }
  | { readonly action: "publication_candidate"; readonly fields: Fields<PublicationCandidate> }
  | { readonly action: "progress_update"; readonly fields: Fields<ProgressUpdate> };

// 한 job_id의 본문. 다시 낼 때(retryStep의 resend)는 이 값을 그대로 다시 넘긴다: 같은 작업은 같은 본문이다.
// self는 감독이 스스로 만든 답 글의 등록(장부 판 17)이고 답 글 내부 연산(reply-candidates.ts)만 싣는다. 등록은 장부 묶음 쓰기의 같은
// 트랜잭션에 들어가고, 등록된 작업을 등록 없이 다시 내면 장부가 conflict로 막는다.
export interface OutputAttempt {
  readonly job: JobRef;
  readonly body: Readonly<Record<string, unknown>>;
  readonly stopGeneration: number;
  readonly executionGeneration: number;
  readonly self?: FrontDoorSelfCandidateInput;
}

// 게시 확정 답의 반영. settled·existing: 확정(과 번호)을 적었거나 이미 같게 적혀 있었다. already_confirmed: 현관의 게시 변화 사실이 다른
// 결과로 먼저 확정했다(publication_confirmed, 오류·경보가 아니다). refused: 장부가 적지 않았다(reason은 장부의 거절 이름).
export type PublicationSettle =
  | { readonly kind: "settled" | "existing" | "already_confirmed" }
  | { readonly kind: "refused"; readonly reason: string };

// 한 번 내기의 결과.
// - not_prepared: 본문을 만들지 못했다(세대를 모름, 난수 없음). 장부에 적지 않았다.
// - not_recorded: 장부가 적지 않았다(접수 닫힘·세대 어긋남·장부 고장, 또는 같은 job_id에 다른 본문·다른 자체 후보 등록 conflict). 싣지 않았다.
// - not_sent: 적었지만 싣기 전에 멈췄다(접수 문이 닫힘·세대 바뀜, 봉하기 거절, 자체 후보 등록의 입력이 닫힘(input_closed)이나 그
//   확인을 못 함(eligibility_unknown)).
// - answered: 바로 답이나 job_lookup의 답을 받았다(via). publication은 게시의 확정 답을 적은 결과이고 그 밖은 null이다.
// - unanswered: 실었을 수도 있지만 바로 답도 조회 답도 받지 못했다(no_link: 물을 지금 링크가 없음).
export type OutputOutcome =
  | { readonly kind: "not_prepared"; readonly reason: "generation_unknown" | "random_unavailable" | "body_malformed" }
  | { readonly kind: "not_recorded"; readonly attempt: OutputAttempt; readonly reason: string }
  | { readonly kind: "not_sent"; readonly attempt: OutputAttempt; readonly reason: "intake_closed" | "seal_refused" | "input_closed" | "eligibility_unknown" }
  | { readonly kind: "answered"; readonly attempt: OutputAttempt; readonly via: "reply" | "lookup"; readonly status: JobStatus; readonly publication: PublicationSettle | null }
  | { readonly kind: "unanswered"; readonly attempt: OutputAttempt; readonly cause: NoAnswerCause | "no_link" };

export type OutputLedger = Pick<Ledger, "recordFrontDoorOutput" | "settleFrontDoorPublication" | "runEpoch">;

export interface OutputDeps {
  readonly ledger: OutputLedger;
  // 본문의 실행 세대를 읽는 자리. 빠지면 ledger다.
  readonly reads?: Pick<Ledger, "runEpoch">;
  // 조립의 접수 문(runtime/boot.ts의 intake와 같은 객체). 장부(복원기)의 허가와 조립의 래치를 함께 본다.
  readonly gate: IntakeGate;
  // 지금 붙어 있는 현관 링크(조립의 currentLink). 없으면 undefined.
  readonly current: () => FrontDoorLink | undefined;
  // 장부 시계(Unix epoch 밀리초).
  readonly now: () => number;
  // CSPRNG. job_id가 여기서 온다.
  readonly random: Random;
  // 자체 후보 등록(attempt.self)을 실은 출력의 마지막 자격 확인. 장부에 적은 뒤 싣기 직전에 부른다. 없으면 그런 출력은 싣지 않는다.
  // 열려 있으면 그 등록이 닫히는 시각(closesAt, Unix epoch 밀리초)을 낸다.
  readonly selfOpen?: (attempt: OutputAttempt) => SelfOpen;
  // 링크가 봉하기 직전에 유효한 시각(observedAt)으로 그 등록의 기한이 지났음을 봤을 때, 그 닫힘을 장부에 커밋한다. 커밋했으면 true.
  readonly selfExpired?: (attempt: OutputAttempt, observedAt: number) => boolean;
}

export type SelfOpen = { readonly state: "open"; readonly closesAt: number } | { readonly state: "closed" | "unknown" };

// 한 번 내기에 부르는 쪽이 거는 조건.
export interface DeliverOptions {
  // 자체 후보 등록이 없는 출력의 마지막 자격 확인. 장부에 적은 뒤 싣기 직전에 부른다. 없으면 보지 않는다.
  readonly open?: () => SelfOpen;
  // 바로 답을 잃은 뒤 job_lookup의 답까지 기다려도 되는가. 거짓이면 묻지 않고 unanswered로 끝낸다.
  readonly mayLookup?: () => boolean;
}

export interface FrontDoorOutputs {
  // 본문만 만든다(새 job_id와 지금의 두 세대). 장부에 적지 않고 싣지 않는다. 내용을 job_id의 자리에 먼저 보관해야 하는 답 글 내부
  // 연산이 쓰고, 이어서 resend로 낸다. assignedJobId는 시험 고정 답의 대기 표식(장부 판 18)이 이미 배정한 job_id다: 그 값으로 만들고 새로
  // 뽑지 않는다(중단 뒤 다시 낼 때 다른 작업이 생기지 않게). 꼴이 틀리면 random_unavailable처럼 만들지 않는다.
  prepare(draft: OutputDraft, assignedJobId?: string): OutputAttempt | Extract<OutputOutcome, { kind: "not_prepared" }>;
  // 출력 하나를 새 job_id로 낸다.
  issue(draft: OutputDraft, options?: DeliverOptions): Promise<OutputOutcome>;
  // 앞서 만든 본문(같은 job_id)을 다시 낸다. 장부는 같은 본문이면 existing이다.
  resend(attempt: OutputAttempt, options?: DeliverOptions): Promise<OutputOutcome>;
  // 앞서 낸 작업의 결과를 같은 job_id로 한 번 묻고 반영한다(retryStep의 lookup).
  lookup(attempt: OutputAttempt): Promise<OutputOutcome>;
}

const hex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

// 소문자 UUID(v4 표기). 난수를 얻지 못하면 null이다(지어낸 ID로 대신하지 않는다).
function jobIdFrom(random: Random): string | null {
  let raw: Uint8Array;
  try {
    raw = random.bytes(16);
  } catch {
    return null;
  }
  if (!(raw instanceof Uint8Array) || raw.length !== 16) return null;
  const b = Uint8Array.from(raw);
  b[6] = ((b[6] as number) & 0x0f) | 0x40;
  b[8] = ((b[8] as number) & 0x3f) | 0x80;
  const h = hex(b);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// 배정된 job_id의 꼴(소문자 UUID). 장부의 UUID 칸과 같다.
const ASSIGNED = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const isGeneration = (value: unknown, min: number): value is number => Number.isSafeInteger(value) && (value as number) >= min;

export function createFrontDoorOutputs(deps: OutputDeps): FrontDoorOutputs {
  function prepare(draft: OutputDraft, assignedJobId?: string): OutputAttempt | Extract<OutputOutcome, { kind: "not_prepared" }> {
    let stop: number | null;
    let epoch: ReturnType<OutputLedger["runEpoch"]>;
    try {
      stop = deps.gate.stopGeneration();
      epoch = (deps.reads ?? deps.ledger).runEpoch();
    } catch {
      return { kind: "not_prepared", reason: "generation_unknown" };
    }
    if (!isGeneration(stop, 0) || !epoch.known || !isGeneration(epoch.value, 1)) return { kind: "not_prepared", reason: "generation_unknown" };
    const jobId = assignedJobId === undefined ? jobIdFrom(deps.random) : ASSIGNED.test(assignedJobId) ? assignedJobId : null;
    if (jobId === null) return { kind: "not_prepared", reason: "random_unavailable" };
    const body: Record<string, unknown> = { ...draft.fields, job_id: jobId, stop_generation: stop, execution_generation: epoch.value };
    let requestDigest: string;
    try {
      requestDigest = digestOf(body);
    } catch {
      return { kind: "not_prepared", reason: "body_malformed" };
    }
    return { job: { job_id: jobId, action: draft.action, request_digest: requestDigest }, body, stopGeneration: stop, executionGeneration: epoch.value };
  }

  // 1. 장부 묶음 쓰기. 진행 표시만 후보가 없고, 게시만 게시 연결의 실행을 싣는다(장부 입력의 꼴).
  function record(attempt: OutputAttempt): string | null {
    const action = attempt.job.action;
    const candidate = action === "progress_update" ? null : (attempt.body.candidate_digest as string);
    const publication = action === "publication_candidate" ? { runId: attempt.body.run_id as string | null } : null;
    // 시계를 읽지 못하면 적지 않고 다시 낼 수 있는 결과로 끝낸다. 장부 입력 검사(ledger_input)로 넘기면 같은 본문을 영구히 버린다.
    let now: number;
    try {
      now = deps.now();
    } catch {
      now = Number.NaN;
    }
    if (!Number.isSafeInteger(now) || now <= 0) return "clock_unavailable";
    let written: ReturnType<OutputLedger["recordFrontDoorOutput"]>;
    try {
      written = deps.ledger.recordFrontDoorOutput({
        recipient: FRONT_DOOR,
        jobId: attempt.job.job_id,
        action,
        requestDigest: attempt.job.request_digest,
        candidateDigest: candidate,
        stopGeneration: attempt.stopGeneration,
        executionGeneration: attempt.executionGeneration,
        publication,
        now,
        ...(attempt.self !== undefined ? { selfCandidate: attempt.self } : {}),
      });
    } catch {
      return "ledger_input";
    }
    if (!written.ok) return written.reason;
    return written.outcome === "conflict" ? "conflict" : null;
  }

  function readOpen(read: () => SelfOpen | undefined): SelfOpen {
    try {
      const answer = read();
      if (answer?.state === "open") return Number.isSafeInteger(answer.closesAt) ? { state: "open", closesAt: answer.closesAt } : { state: "unknown" };
      return answer?.state === "closed" ? { state: "closed" } : { state: "unknown" };
    } catch {
      return { state: "unknown" };
    }
  }

  // 2. 조립의 접수 문. 읽다 던지면 닫힘이다.
  function gateOpen(attempt: OutputAttempt): boolean {
    try {
      return deps.gate.intakeOpen() === true && deps.gate.stopGeneration() === attempt.stopGeneration;
    } catch {
      return false;
    }
  }

  // 게시의 확정 답이면 확정과 번호를 한 트랜잭션에 적는다. 그 밖의 답은 적을 것이 없다(답·카드·진행의 결과는 장부 칸이 없다).
  function reflect(attempt: OutputAttempt, status: JobStatus): PublicationSettle | null {
    if (attempt.job.action !== "publication_candidate" || status.state !== "confirmed") return null;
    const result = status.result as { outcome?: unknown; pr_number?: unknown };
    const outcome = result?.outcome;
    if (outcome !== "posted" && outcome !== "not_posted") return { kind: "refused", reason: "result_malformed" };
    let written: ReturnType<OutputLedger["settleFrontDoorPublication"]>;
    try {
      written = deps.ledger.settleFrontDoorPublication({
        recipient: FRONT_DOOR,
        jobId: attempt.job.job_id,
        outcome,
        prNumber: outcome === "posted" ? (result.pr_number as number) : null,
        now: deps.now(),
      });
    } catch {
      return { kind: "refused", reason: "result_malformed" };
    }
    if (written.ok) return { kind: written.outcome };
    // 현관의 게시 변화 사실이 같은 게시 연결을 다른 결과로 먼저 확정했다. 오류가 아니라 이미 확정이다.
    if (written.reason === "publication_confirmed") return { kind: "already_confirmed" };
    return { kind: "refused", reason: written.reason };
  }

  async function lookup(attempt: OutputAttempt): Promise<OutputOutcome> {
    const link = deps.current();
    if (link === undefined) return { kind: "unanswered", attempt, cause: "no_link" };
    let found: LookupOutcome;
    try {
      found = await link.lookupJob({ ...attempt.job });
    } catch {
      return { kind: "unanswered", attempt, cause: "disconnected" };
    }
    if (!found.answered) return { kind: "unanswered", attempt, cause: found.cause };
    return { kind: "answered", attempt, via: "lookup", status: found.status, publication: reflect(attempt, found.status) };
  }

  async function deliver(attempt: OutputAttempt, options: DeliverOptions = {}): Promise<OutputOutcome> {
    const refused = record(attempt);
    if (refused !== null) return { kind: "not_recorded", attempt, reason: refused };
    if (!gateOpen(attempt)) return { kind: "not_sent", attempt, reason: "intake_closed" };
    // 장부 쓰기(커밋)가 걸린 사이 입력이 닫혔을 수 있다. 장부 시각으로 다시 보고, 여기서 싣기까지 기다림이 없다.
    let closesAt: number | undefined;
    const open = attempt.self === undefined ? options.open : () => (deps.selfOpen === undefined ? ({ state: "closed" } as const) : deps.selfOpen(attempt));
    if (open !== undefined) {
      const eligible = readOpen(open);
      if (eligible.state !== "open") return { kind: "not_sent", attempt, reason: eligible.state === "closed" ? "input_closed" : "eligibility_unknown" };
      closesAt = eligible.closesAt;
    }
    const link = deps.current();
    if (link !== undefined) {
      let sent: LookupOutcome;
      try {
        sent = await link.sendOutput(
          { ...attempt.job },
          attempt.body,
          closesAt === undefined ? undefined : { closesAt, expire: (observedAt) => deps.selfExpired?.(attempt, observedAt) === true },
        );
      } catch (error) {
        // 마지막 확인이 쓴 기한이 봉하기 직전에 지났고 그 닫힘을 장부에 적었다. 실리지 않았고 입력은 닫혔다.
        if (error instanceof SendDeadlinePassed) return { kind: "not_sent", attempt, reason: "input_closed" };
        // 봉하기 직전의 시계가 무효이거나 본 만료를 적지 못했다. 실리지 않았고 자격은 모른다(다시 낼 수 있다).
        if (error instanceof SendDeadlineUnknown) return { kind: "not_sent", attempt, reason: "eligibility_unknown" };
        // 계약이 봉하기를 거절했다(본문의 꼴). 실리지 않았다.
        return { kind: "not_sent", attempt, reason: "seal_refused" };
      }
      if (sent.answered) return { kind: "answered", attempt, via: "reply", status: sent.status, publication: reflect(attempt, sent.status) };
      if (options.mayLookup !== undefined && !options.mayLookup()) return { kind: "unanswered", attempt, cause: sent.cause };
    }
    // 바로 답을 잃었거나 싣지 못했다. 현관이 받았는지 모르므로 같은 작업을 한 번 묻는다(지금 링크가 바뀌었으면 새 링크로).
    return lookup(attempt);
  }

  return {
    prepare,
    issue: async (draft, options) => {
      const attempt = prepare(draft);
      return "kind" in attempt ? attempt : deliver(attempt, options);
    },
    resend: deliver,
    lookup,
  };
}

// 다시 낼 때의 규칙(S2 리뷰 D2, S3 계획 I4). 앞 결과와 지금의 접수·세대로 다음 한 걸음을 고른다.
// - done: 현관이 결과를 확정했다.
// - lookup: 현관이 받았거나(pending) 받았는지 모른다(unanswered). 같은 job_id로 묻는다. 다시 내지 않는다.
// - resend: 적었고 현관은 모른다(싣지 못함, 현관의 unknown). 세대가 그대로면 같은 본문(같은 job_id)을 다시 낸다.
// - new_job: 장부가 적지 않았다(접수가 닫혀 있었다 등). 다시 열렸고 세대가 그대로면 새 job_id로 낸다. 후보는 결과 보관소에 그대로 있다.
// - wait: 접수가 닫혀 있거나 지금 세대를 모른다. 다시 열리면 다시 본다.
// - discard: 세대가 바뀌었다. 옛 세대의 본문은 현관이 generation_mismatch로 닫으므로 그 후보를 버린다(새 세대에서 다시 낼지는 생산자가 정한다).
//   같은 job_id에 다른 본문이나 다른 자체 후보 등록(conflict)도 버린다: 한 job_id는 한 본문·한 등록이다(본문이 같아도 등록이 다르면 conflict). 같은 본문이 늘 같은 거절을 받는 실패(봉하기 거절 seal_refused,
//   digest를 내지 못한 본문 body_malformed, 장부 입력의 꼴 ledger_input, 자체 후보 등록의 참조 어긋남 reference_mismatch)도 버린다: 세대·접수와
//   상관없이 다시 내면 같은 자리에서 끝없이 돈다.
//   자체 후보 등록의 입력이 닫힌 것(input_closed)도 버린다: 취소·잊음·만료·닫힘 관측은 되돌아가지 않는다.
export type RetryStep = "done" | "lookup" | "resend" | "new_job" | "wait" | "discard";

export interface RetryNow {
  readonly intakeOpen: boolean;
  readonly stopGeneration: number | null;
  readonly executionGeneration: number | null;
}

// 같은 본문을 다시 내도 늘 같은 거절을 받는 결과(위 discard의 실패들). 시험 고정 답과 쓸 계정이 없을 때의 고정 안내도 이 판정으로 더 묻기를 끝낸다(reply-candidates.ts의 replyFinished).
// reference_mismatch는 장부가 같은 입력에 늘 같은 거절을 낸다(src/ledger/ledger.md "자체 후보 등록").
export function failsAgain(previous: OutputOutcome): boolean {
  if (previous.kind === "not_recorded") return previous.reason === "conflict" || previous.reason === "ledger_input" || previous.reason === "reference_mismatch";
  if (previous.kind === "not_sent") return previous.reason === "seal_refused" || previous.reason === "input_closed";
  return previous.kind === "not_prepared" && previous.reason === "body_malformed";
}

export function retryStep(previous: OutputOutcome, now: RetryNow): RetryStep {
  if (previous.kind === "answered" && previous.status.state === "confirmed") return "done";
  if ((previous.kind === "answered" && previous.status.state === "pending") || previous.kind === "unanswered") return "lookup";
  if (failsAgain(previous)) return "discard";
  if (!isGeneration(now.stopGeneration, 0) || !isGeneration(now.executionGeneration, 1)) return "wait";
  if (previous.kind !== "not_prepared") {
    const attempt = previous.attempt;
    if (attempt.stopGeneration !== now.stopGeneration || attempt.executionGeneration !== now.executionGeneration) return "discard";
  }
  if (now.intakeOpen !== true) return "wait";
  return previous.kind === "not_recorded" || previous.kind === "not_prepared" ? "new_job" : "resend";
}
