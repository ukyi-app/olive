// 배정·시작 순환의 한 박자. 대기 실행 하나에 시작을 장부에 적은 뒤에만 시작 지시를 내보내고, 대기 부탁을 골라 실행 줄에 잇는다.
// 상태를 갖지 않는다: 장부·접수·연결 후보·사실·자격·난수·서명·내보내기는 포트로, 정책과 지금 시각은 인자로 받는다.
// 소켓·타이머·시계·난수를 직접 부르지 않는다.
//
// 지키는 것:
// 1. 닫혔거나 모르면 새 일을 쓰지 않는다. 접수, 정지 세대, 대기 부탁 목록, 후보 연결, 맡기지 않을 실행기, 시작 판단의 읽기 넷을 쓰기 전에 모두 읽고,
//    하나라도 닫힘·모름·틀림이면 그 박자에는 잇기도 시작도 부르지 않는다. 쓰기 직전마다 접수를 다시 본다(포트가 비동기라 박자 중에 닫힐 수 있다).
//    잇기의 고르기는 그때마다 후보 연결을 다시 읽는다: 사실·자격을 기다리는 사이 같은 실행기의 연결이 다른 인사로 바뀔 수 있다.
// 2. 잇기는 pickAssignment가 assign을 낸 부탁만, 난수 포트에서 만든 새 실행 ID로 한다. 한 부탁의 보류·거절·실패는 그 부탁만 건너뛴다.
// 3. 시작은 planNext의 작업자 후보만 startRun에 넘기고, 장부의 성공 답(issuedAt)을 받은 뒤에만 초안 → 봉하기 → 송신 표식 → 내보내기를 한다.
//    표식과 내보내기는 send-gate.ts의 sendInstruction 하나로만 하고, 표식이 ok가 아니면 싣지 않는다(D-90 자동 닫기의 전제).
// 4. 내보내지 못하면 그 실행을 장부에 적힌 그대로 두고, 새 실행 ID·새 요청 ID로 다시 만들지 않는다(다시 보내기는 resend.ts의 재전송 박자가
//    장부의 미응답 지시로 한다).
// 5. 맡기지 않을 실행기(withheld)에는 새 부탁을 잇지 않고, 그 실행기에 이미 배정된 대기 실행도 startRun 직전에 막는다.
//    후보에서 빼기만 하면 이미 배정된 대기 실행은 장부 목록에서 따로 골라 시작되므로 두 자리 모두에서 본다.
// 6. 줄의 정책 revision이 지금 기대와 다른 대기 실행과, 맡길 수 없게 된 작성·자체 리뷰의 대기 실행은 시작하지 않고 닫는다. 뒤의 닫기는 접수가
//    닫혔거나 다른 읽기가 모름이어도 한다. 지정 실행기가 지금 줄의 프로필로 붙어 있지 않거나 기한까지 송신 여유가 없으면 어느 역할이든 시작을 적지
//    않는다: 작성·자체 리뷰는 닫고 나머지는 대기로 둔다(holdBack).
// 7. 작성·자체 리뷰와 다른 작업자 실행은 앞의 실행이 자리를 놓을 때까지 뒤의 부탁을 배정하지 않는다: 기한은 배정 때부터 흐른다.
//
// 시작 판단은 쓰기 전에 읽은 장부 하나로 한다. 그래서 이번 박자에 이은 실행은 다음 박자의 읽기에서 시작 후보가 된다.
// 잇기 뒤에 다시 읽으면 그 읽기가 모름일 때 이미 이은 박자에 "모르면 잇지 않는다"를 지킬 수 없다.
import { type Envelope, executorName, parsePrincipal, PULL_REQUEST_SUBJECT, type Role } from "../../contract/v1/index.ts";
import {
  type CredentialRef,
  type InputEntry,
  type Ledger,
  REFUSALS as LEDGER_REFUSALS,
  type Refusal as LedgerRefusal,
  type Restorer,
  type Run,
  SLOT_FREE,
  type StartBar,
  type WaitingToolRequest,
} from "../../ledger/index.ts";
import { type AccountRef, type AccountSelection, selectAccount } from "../accounts/fixed.ts";
import type { AssignmentContext } from "../roles/assign.ts";
import { PULL_PURPOSE } from "../scheduler/pull-purpose.ts";
import { type Origin, planNext, type SchedulerInput, type SchedulerPolicy, type SchedulerRun, type SchedulerView, startable } from "../scheduler/queue.ts";
import type { Candidate } from "../transport/connections.ts";
import { newUuid, type RefusalReason as DraftRefusalReason, SEND_MARGIN_MS, sealDraft, startDraft, type StartDraftInput } from "./envelopes.ts";
import { type Pick as PickResult, pickAssignment, type PickInput, type PreAssignFacts, type RunPlan } from "./pick.ts";
import type { BriefDesk, BriefFailure } from "./brief-send.ts";
import type { BundleClaim, BundleDesk, BundleFailure } from "./bundle-send.ts";
import type { CredentialPort, InstructionSink, Random, Signer } from "./ports.ts";
import { callAfterGate, holdBeatValid, type MarkFailure, sendInstruction } from "./send-gate.ts";

const REVIEW = "pr_review" satisfies Role;
// 다른 작업자가 자리를 놓을 때까지 배정하지 않는 역할과, 그 역할을 맡길 수 없게 된 대기 실행을 닫을 때의 이름.
// pull_off는 자체 리뷰와 역할이 같은 공개 PR 리뷰의 것이다.
type LongOff = "author_off" | "review_off" | "pull_off" | "reader_off";
const LONG: { readonly [R in Role]?: LongOff } = { code_author: "author_off", [REVIEW]: "review_off", isolated_reader: "reader_off" };
const isLong = (role: string | null): role is keyof typeof LONG => role !== null && Object.hasOwn(LONG, role);

// 장부 포트. 실제 장부(openLedger가 연 Ledger)가 그대로 맞는 꼴이다. markStartDispatch는 시작 봉투의 송신 표식이고,
// startRun을 부른 그 장부 객체로 적는다(표식은 장부 열기마다 따로 센다).
export type AssignLoopLedger = Pick<
  Ledger,
  "listWaitingToolRequests" | "assignToolRequest" | "queueView" | "listRuns" | "slotHolds" | "listInputs" | "startRun" | "markStartDispatch" | "recordStopInstruction"
>;

// 접수와 정지 세대. 실제로는 재시작 복원기(Restorer)다. 정지 세대는 startRun과 시작 지시의 머리에 싣는다.
export type IntakeSource = Pick<Restorer, "intakeOpen" | "stopGeneration">;

// 배정 후보 연결. 조립 코드가 Connections.candidates(복원기)를 감싼다. 그 함수는 세대를 모르면 빈 목록을 내므로
// "후보 없음"과 "모름"을 가르려면 감싸는 쪽이 복원기의 정지 세대를 보고 모름이면 known: false를 낸다.
export interface CandidateSource {
  candidates(): { known: true; value: readonly Candidate[] } | { known: false };
}

// 배정 전 거절의 사실(pick.ts의 PRE_ASSIGN_FACTS)을 그 부탁과 대조해 채운다. 모르는 칸은 비운다(false로 채우지 않는다).
// 던지면 이 박자에서는 모든 칸을 모름으로 보고 고르기가 보류한다.
export interface FactSource {
  facts(request: WaitingToolRequest): PreAssignFacts | Promise<PreAssignFacts>;
}

// 맡기지 않을 실행기. 장부가 그 실행기의 점유를 아직 반영하지 못한 실행기의 주체 이름(executor/<역할>/<인스턴스>/<저장소>)이다.
// 조립이 인사 처리기(hello-answers.ts)의 withhold를 모아 낸다. 빈 목록은 "맡기지 않을 실행기 없음"이고, 모름은 known: false다.
// 박자 처음에 읽고, startRun 직전과 고르기 직전에 다시 읽는다.
export interface WithheldSource {
  executors(): { known: true; value: readonly string[] } | { known: false };
}

export interface AssignLoopPorts {
  readonly ledger: AssignLoopLedger;
  readonly intake: IntakeSource;
  readonly connections: CandidateSource;
  readonly withheld: WithheldSource;
  readonly facts: FactSource;
  readonly credentials: CredentialPort;
  // 실행 ID·시작 지시의 요청 ID·nonce가 모두 여기서 온다.
  readonly random: Random;
  readonly signer: Signer;
  readonly sink: InstructionSink;
  // 이 박자가 아직 유효한가(박자 기한, 끝 코드, 장부 건강, 낸 허가의 폐기). 장부 쓰기(startRun·assignToolRequest)는 장부 포트 객체와
  // 인자를 얻은 뒤 바로 앞에서, 송신 표식과 송신은 공유 함수(send-gate.ts)가 내보내기 포트의 수신 객체와 send를 얻은 뒤 바로 앞에서 본다.
  // 거짓·던짐이면 그 쓰기·송신을 부르지 않는다. 빠지면 늘 유효다(이 부품 단독의 쓰임). 조립은 반드시 넘긴다.
  readonly beatValid?: () => boolean;
  // 저장한 질문을 startRun 앞에서 읽어 쥐는 자리(brief-send.ts). 빠지면 질문을 보지 않고 시작한다(이 부품 단독의 쓰임). 조립은 반드시 넘긴다.
  readonly briefs?: Pick<BriefDesk, "prepare">;
  // 자체 리뷰가 볼 묶음의 지문과 길이를 startRun 앞에서 확인하는 자리(bundle-send.ts). 빠지면 자체 리뷰를 시작하지 않는다.
  readonly bundles?: Pick<BundleDesk, "claim">;
  // 리뷰 실행이 맡은 부탁의 목적(runtime/pull-assign.ts의 runPurpose). 실행 줄에는 두 리뷰를 가를 칸이 없다. 빠지면 모두 자체 리뷰로 본다.
  readonly purposeOf?: (run: Run) => { readonly known: true; readonly value: string | null } | { readonly known: false };
}

// 배포가 넣는 값. 코드에 기본값이 없다.
export interface AssignLoopPolicy {
  readonly assignment: AssignmentContext;
  readonly accounts: readonly AccountRef[];
  readonly plans: readonly RunPlan[];
  readonly queue: SchedulerPolicy;
  // 접수 출처 이름(listInputs의 source)을 관리자·경보로 나누는 접수 정책. 모르면 undefined이고 그 입력의 실행은 planNext가 보류한다.
  readonly originOf: (source: string) => Origin | undefined;
  // PickInput.selectAccount 그대로다.
  readonly selectAccount?: typeof selectAccount;
}

export const LOOP_READS = ["waiting_requests", "candidates", "withheld", "queue_view", "runs", "slot_holds", "inputs"] as const;
export type LoopRead = (typeof LOOP_READS)[number];

// pickAssignment가 assign이 아닌 답을 낸 부탁. 그 답을 그대로 싣는다(원문·자격 값이 없는 이름과 목록뿐이다).
export type NotPicked = Exclude<PickResult, { kind: "assign" }>;

// 맡기지 않을 실행기 때문에 쓰지 않은 이유. listed는 그 실행기가 집합에 있고, executor_unknown은 대기 실행의 지정 실행기가
// 작업자 실행기 이름으로 읽히지 않았고(집합이 비어 있어도), withheld_unknown은 쓰기 직전에 다시 읽은 집합이 모름이다.
// policy_mismatch는 대기 실행의 지정 실행기가 감독의 기대와 다른 정책 revision으로 인사해 있다(mismatchedWorkers).
// 나머지 셋은 HoldBack이다.
export type WithheldReason = "listed" | "executor_unknown" | "withheld_unknown" | "policy_mismatch" | HoldBack;

// 시작을 적어도 지시를 싣지 못하거나 실행기가 버릴 까닭. not_attached는 지정 실행기가 지금 붙어 있지 않다. profile_mismatch는 붙어 있지만 실행 줄과 다른
// 프로필로 인사했다. deadline_too_close는 실행 기한까지 송신 여유(SEND_MARGIN_MS)가 남지 않았다.
export type HoldBack = "not_attached" | "profile_mismatch" | "deadline_too_close";
// 작성, 자체 리뷰, 격리 읽기를 그 까닭으로 닫을 때의 이름.
const CLOSED_AS = { not_attached: "executor_absent", profile_mismatch: "profile_mismatch", deadline_too_close: "deadline_too_close" } as const satisfies Record<HoldBack, string>;

export type RequestOutcome =
  | { readonly ref: string; readonly outcome: "skipped"; readonly pick: NotPicked }
  // 맞는 실행기가 맡기지 않을 실행기뿐이다(listed: 그 실행기를 빼지 않았다면 고르기가 고른 실행기), 또는 집합을 다시 읽지 못했다.
  // 이 호출이 그 부탁을 잇지 않았다는 뜻이고 그 부탁의 지금 장부 상태는 보장하지 않는다(겹친 박자의 다른 호출이 이미 이었을 수 있다).
  // 기존의 no_executor(지금의 연결·정책 조합에 맞는 후보 없음)와 다르다.
  | { readonly ref: string; readonly outcome: "withheld"; readonly reason: Extract<WithheldReason, "listed" | "withheld_unknown">; readonly executorId: string | null }
  // 고르기 직전에 다시 읽은 후보 연결이 모름이다(던짐, known이 true가 아님, 꼴이 틀림). 그 고르기 뒤의 효과(자격 조회·잇기)를 부르지 않았다.
  | { readonly ref: string; readonly outcome: "candidates_unknown" }
  | { readonly ref: string; readonly outcome: "assigned"; readonly runId: string; readonly executorId: string }
  // 이미 이어진 부탁. 넘긴 실행 ID는 쓰이지 않았고 장부가 돌려준 실행이 그 부탁의 실행이다.
  | { readonly ref: string; readonly outcome: "already_assigned"; readonly runId: string; readonly executorId: string }
  | { readonly ref: string; readonly outcome: "assign_refused"; readonly reason: LedgerRefusal }
  // 장부를 부르지 않았거나(random_unavailable) 장부가 던졌거나 답의 꼴이 틀렸다. 실제 장부가 던지는 것은 트랜잭션 전의 입력 검사뿐이다.
  | { readonly ref: string; readonly outcome: "assign_failed"; readonly failure: "random_unavailable" | "threw" | "malformed_answer" };

// 시작은 장부에 적혔지만 지시를 내보내지 못한 이유. 앞의 넷과 봉하기 거절은 봉투를 만들지 못한 것이고, no_connection·too_late_to_send는
// 내보내기 포트의 거절이다. send_threw·send_answer_malformed는 포트가 연결에 실었는지 모른다(delivery: "unknown").
// sink_unavailable은 내보내기 포트를 얻지 못해 부르지 않은 것이고(표식도 적지 않았다), start_unmarked는 송신 표식이 ok가 아니어서
// 포트를 부르지 않은 것이다(markReason에 그 이유). beat_closed는 공유 함수 직전에 본 박자 유효 문이 닫혀 표식을 적지 않고 싣지 않은 것이다.
export type NotSentReason =
  | "beat_closed"
  | "ledger_answer_malformed"
  | "draft_threw"
  | "seal_threw"
  | DraftRefusalReason
  | "sink_unavailable"
  | "start_unmarked"
  | "no_connection"
  | "too_late_to_send"
  | "send_threw"
  | "send_answer_malformed";

export type StartOutcome =
  | { readonly runId: string; readonly outcome: "sent"; readonly requestId: string; readonly issuedAt: number; readonly executorId: string }
  // 장부에는 시작(preparing, task_start 지시)이 적혔고 전송 성공은 확인하지 못했다. 연결에 실렸는지는 delivery로 읽는다.
  // 그 실행과 지시를 가리키는 식별값을 싣는다. 다시 보내기는 재전송 박자(resend.ts)가 장부의 미응답 지시로 한다.
  // issuedAt·executorId는 장부의 답에서 읽지 못했으면 null이다.
  | {
      readonly runId: string;
      readonly outcome: "recorded_not_sent";
      readonly requestId: string;
      readonly stopGeneration: number;
      readonly issuedAt: number | null;
      readonly executorId: string | null;
      readonly reason: NotSentReason;
      readonly delivery: "not_sent" | "unknown";
      readonly field?: string;
      readonly sealReason?: string;
      readonly markReason?: MarkFailure;
    }
  | { readonly runId: string; readonly outcome: "start_refused"; readonly reason: LedgerRefusal }
  // 장부를 부르지 않았거나(random_unavailable) 장부가 던졌거나 답이 성공·거절의 꼴이 아니다. 적혔는지 모르므로 지시를 만들지 않는다.
  | { readonly runId: string; readonly outcome: "start_failed"; readonly failure: "random_unavailable" | "threw" | "malformed_answer" }
  // 맡기지 않을 실행기에 배정된 대기 실행이거나 그것을 가리지 못했다. 이 호출은 startRun을 부르지 않았다(그 실행을 queued에서 바꾸지 않았다).
  // executorId는 지정 실행기이고, executor_unknown과 withheld_unknown이면 null이다.
  | { readonly runId: string; readonly outcome: "withheld"; readonly reason: WithheldReason; readonly executorId: string | null }
  // 실행 줄의 정책 revision이 감독의 지금 기대와 다르다. startRun을 부르지 않고 대기 실행을 not_started로 닫았다(closed가 거짓이면 닫기를 적지 못했다).
  | { readonly runId: string; readonly outcome: "policy_stale"; readonly closed: boolean }
  // 작성(author_off), 자체 리뷰(review_off), 공개 PR 리뷰(pull_off), 격리 읽기(reader_off)의 대기 실행인데 그 역할을 맡기지 않는 감독이거나 지정 실행기의 활성 등록이 없다. 위와 같이 닫았다.
  | { readonly runId: string; readonly outcome: LongOff; readonly closed: boolean }
  // 작성, 자체 리뷰, 격리 읽기를 HoldBack의 까닭으로 시작하지 않고 위와 같이 닫았다(CLOSED_AS). 다른 역할은 같은 까닭의 withheld다.
  | { readonly runId: string; readonly outcome: (typeof CLOSED_AS)[HoldBack]; readonly closed: boolean }
  // 공개 PR 리뷰의 지정 실행기가 기대와 다른 정책으로 붙어 있다. 위와 같이 닫았다. 다른 역할은 같은 까닭의 withheld다.
  | { readonly runId: string; readonly outcome: "policy_mismatch"; readonly closed: boolean }
  // 위를 가릴 후보 연결을 지금은 읽지 못했다. startRun을 부르지 않았고 실행은 대기 그대로다. 다음 박자가 다시 읽는다.
  | { readonly runId: string; readonly outcome: "candidates_unknown" }
  // 저장한 질문을 지금은 읽지 못했다. startRun을 부르지 않았고 실행은 대기 그대로다. 다음 박자가 다시 읽는다.
  | { readonly runId: string; readonly outcome: "brief_unread" }
  // 저장한 질문을 쓸 수 없다. startRun을 부르지 않고 대기 실행을 not_started로 닫았다(closed가 거짓이면 닫기를 적지 못했다).
  | { readonly runId: string; readonly outcome: "brief_unusable"; readonly reason: BriefFailure; readonly closed: boolean }
  // 자체 리뷰가 볼 묶음이나, 리뷰 실행이 맡은 부탁의 목적을 지금은 읽지 못했다. startRun을 부르지 않았고 실행은 대기 그대로다. 다음 박자가 다시 읽는다.
  | { readonly runId: string; readonly outcome: "bundle_unread" }
  // 그 묶음이 보관소에 없거나 지문이 다르다. startRun을 부르지 않고 대기 실행을 not_started로 닫았다(closed는 위와 같다).
  | { readonly runId: string; readonly outcome: "bundle_unusable"; readonly reason: Exclude<BundleFailure, "unknown">; readonly closed: boolean }
  // 세션 후보. 세션 실행의 시작은 증거 대조가 필요해 세션 박자(session-loop.ts)가 startSession으로 한다. 이 박자는 내지 않는다.
  | { readonly runId: string; readonly outcome: "not_worker" };

// 박자가 멈춘 자리: 보통 결과를 내지 못한 첫 항목(시작 후보의 실행, 또는 대기 부탁).
// 멈춘 대기 부탁의 ref를 읽지 못하면(ref getter, 목록의 빈 원소) 앞서 결과를 낸 항목이나 null로 남는다.
export type HaltedAt = { readonly step: "start"; readonly runId: string } | { readonly step: "assign"; readonly ref: string };

// not_run의 closed는 새 일을 하지 못한 박자가 닫은 대기 실행(LongOff)이다. 없으면 칸이 없다.
export type TickResult =
  | { readonly kind: "not_run"; readonly reason: "malformed_now" | "intake_closed" | "stop_generation_unknown" | "policy_rejected"; readonly closed?: readonly StartOutcome[] }
  | { readonly kind: "not_run"; readonly reason: "read_unknown"; readonly read: LoopRead; readonly closed?: readonly StartOutcome[] }
  | {
      readonly kind: "ran";
      readonly starts: readonly StartOutcome[];
      readonly requests: readonly RequestOutcome[];
      // 남은 일을 하지 않고 멈춘 이유. intake_closed는 박자 중에 접수가 닫혀 남은 쓰기를 부르지 않은 것이고,
      // beat_closed는 장부 쓰기(startRun·assignToolRequest) 바로 앞에서 박자 유효 문이 닫혀 그 쓰기와 남은 일을 부르지 않은 것이고,
      // threw는 항목을 처리하다 예상하지 못한 예외가 난 것이다. 목록에는 그 전까지 한 것이 모두 있다.
      // 멈춘 자리의 항목은 목록에 없다. threw이면 그 항목에 장부 쓰기가 있었는지 이 값으로는 모르고, haltedAt이 앞 항목을
      // 가리킬 수 있으므로 부르는 쪽은 결과 목록에 없는 대기 부탁·실행 전체를 장부에서 다시 읽는다.
      // kind와 빈 두 목록은 정상 유휴 박자와 같으므로 완료 여부는 이 값으로 가른다.
      readonly halted: "intake_closed" | "beat_closed" | "threw" | null;
      readonly haltedAt: HaltedAt | null;
    };

// 장부의 시각 꼴(양의 안전 정수 ms). pickAssignment·장부와 같은 조건이다.
const isTime = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;
const isRefusal = (value: unknown): value is LedgerRefusal => (LEDGER_REFUSALS as readonly unknown[]).includes(value);
// 장부가 대기 실행에 붙이는 시작 불가 사유 전부. Record라 장부가 사유를 더하거나 빼면 타입 검사가 여기서 실패한다.
const START_BARS: Record<StartBar, true> = { run_generation_stale: true, run_blocked: true, input_cancelled: true, input_expired: true, deadline_passed: true };
const isStartBar = (value: unknown): value is StartBar => typeof value === "string" && Object.hasOwn(START_BARS, value);

// 난수 포트가 던지면 null(random_unavailable)이다. 예외를 박자 밖으로 내면 앞서 장부에 적은 시작·잇기의 결과까지 부르는 쪽이 잃는다.
function freshUuid(random: Random): string | null {
  try {
    return newUuid(random);
  } catch {
    return null;
  }
}

// 읽기 포트의 답. 던지거나 꼴이 틀리면 모름이다. 항목은 모두 객체여야 한다: 칸을 읽다가 던지면 구별된 답 대신 예외가 된다.
// 칸의 값은 여기서 보지 않는다(고르기·판단이 보고 보류한다).
function readList<T>(read: () => unknown): readonly T[] | null {
  try {
    const answer = read();
    if (!isObject(answer) || answer.known !== true || !Array.isArray(answer.value)) return null;
    return answer.value.every(isObject) ? (answer.value as T[]) : null;
  } catch {
    return null;
  }
}

// 내보내기 포트(runtime/sink.ts)도 같은 집합의 원소를 이 검사로 본다. 둘이 같은 목록을 다르게 읽지 않게 한 곳에 둔다.
export const isWorkerName = (value: unknown): value is string => parsePrincipal(value)?.kind === "worker_executor";

// 맡기지 않을 실행기의 집합. 포트가 없거나 던지거나 꼴이 틀리면(배열이 아님, 작업자 실행기 주체 이름이 아닌 항목) null(모름)이다.
// value는 한 번만 읽고 그 값에 배열 검사와 원소 검사를 모두 건다: 읽을 때마다 다른 값을 내는 접근자면 검사한 값과 쓰는 값이 갈린다.
// 빈 원소는 every가 건너뛰므로 길이만큼 직접 본다. 받은 배열은 곧바로 집합으로 옮긴다(부르는 쪽이 뒤에 바꿔도 이 판정은 그대로다).
function readWithheld(ports: AssignLoopPorts): ReadonlySet<string> | null {
  try {
    const answer: unknown = ports.withheld.executors();
    if (!isObject(answer) || answer.known !== true) return null;
    const value: unknown = answer.value;
    if (!Array.isArray(value)) return null;
    const names = new Set<string>();
    for (let i = 0; i < value.length; i += 1) {
      const name = value[i];
      if (!isWorkerName(name)) return null;
      names.add(name);
    }
    return names;
  } catch {
    return null;
  }
}

// 후보 연결의 주체 이름. 고르기가 장부에 적는 이름(executorName(역할, 인스턴스, 저장소), 인스턴스·저장소는 그 주체와 같아야 고른다)과 같은 조립이다.
// 작업자 실행기 주체가 아니거나 이름을 만들 수 없는 후보는 null이고 빼지 않는다: 정상 후보면 고르기도 그 후보를 고르지 않고,
// 주체를 읽을 때마다 다른 값을 내는 후보를 고르기가 골랐다면 고른 뒤의 대조(assignOne)가 막는다.
export function candidateName(candidate: Candidate): string | null {
  try {
    const principal: unknown = candidate.principal;
    if (!isObject(principal) || principal.kind !== "worker_executor") return null;
    return executorName(principal.role as Role, principal.instance as string, principal.storage as string);
  } catch {
    return null;
  }
}

// 기대와 다른 정책 revision으로 인사한 작업자 실행기의 이름. 새 부탁은 고르기(roles/assign.ts)가 인사를 대조하지만 이미 배정된 실행의
// 시작과 재전송은 고르기를 지나지 않는다. 실행기는 정책이 다른 시작 지시를 답 없이 버리므로, 보내면 그 실행이 자리를 쥔 채 남는다.
// 인사를 읽다 던지면 맞다고 볼 근거가 없어 다른 것으로 센다.
export function mismatchedWorkers(candidates: readonly Candidate[], expectedPolicy: string): ReadonlySet<string> {
  const names = new Set<string>();
  for (const candidate of candidates) {
    const name = candidateName(candidate);
    if (name === null) continue;
    let same = false;
    try {
      same = candidate.hello.policy_revision === expectedPolicy;
    } catch {
      same = false;
    }
    if (!same) names.add(name);
  }
  return names;
}

// 후보 연결에서 맡기지 않을 실행기를 뺀다. 집합이 비었거나, 목록이 배열이 아니거나, 빈 자리가 있으면 받은 값을 그대로 낸다:
// filter는 빈 자리를 건너뛰므로 고르기가 malformed_connections로 거절할 목록을 정상 목록으로 바꾸고, 배열이 아니면 던진다.
// 읽기 포트가 검사한 값과 넘긴 값이 다를 수 있으므로(접근자) 받은 값을 여기서 다시 본다.
function withoutWithheld(connections: readonly Candidate[], withheld: ReadonlySet<string>): readonly Candidate[] {
  if (withheld.size === 0 || !Array.isArray(connections)) return connections;
  for (let i = 0; i < connections.length; i += 1) {
    if (!(i in connections)) return connections;
  }
  return connections.filter((connection) => {
    const name = candidateName(connection);
    return name === null || !withheld.has(name);
  });
}

// startRun 직전의 판정. 집합은 여기서 다시 읽는다(박자 처음의 읽기로 정하지 않는다). 막지 않으면 null이다.
// 지정 실행기는 집합이 비어 있어도 본다: 작업자 실행기 이름으로 읽히지 않으면 시작 지시를 받을 쪽을 모르는 것이다.
function startWithheld(ports: AssignLoopPorts, row: Run | undefined, mismatched: () => ReadonlySet<string>): { reason: WithheldReason; executorId: string | null } | null {
  const withheld = readWithheld(ports);
  if (withheld === null) return { reason: "withheld_unknown", executorId: null };
  let executorId: unknown;
  try {
    executorId = row?.executorId;
  } catch {
    executorId = undefined;
  }
  // 빠졌거나 빈 문자열이거나 꼴이 틀리면 그 실행기가 집합에 있는지 가릴 수 없다. 시작하지 않는다.
  if (!isWorkerName(executorId)) return { reason: "executor_unknown", executorId: null };
  if (withheld.has(executorId)) return { reason: "listed", executorId };
  return mismatched().has(executorId) ? { reason: "policy_mismatch", executorId } : null;
}

// 배정 때 줄에 적은 정책 revision이 감독의 지금 기대와 다른가(정책을 올려 감독을 다시 띄운 뒤에 남은 대기 실행). 시작 지시는 줄에 적힌 값을
// 싣고 실행기는 정책이 다른 지시를 답 없이 버리므로, 이 실행은 지금 기대에 맞는 어느 실행기로도 시작되지 않는다.
// 값이 없거나 읽다 던지면 다르다고 볼 근거가 없다: 닫지 않고 startRun이 가른다.
function stalePolicy(row: Run | undefined, expectedPolicy: string): boolean {
  try {
    const revision: unknown = row?.policyRevision;
    return typeof revision === "string" && revision !== expectedPolicy;
  } catch {
    return false;
  }
}

const assignsLong = (policy: AssignLoopPolicy): boolean => policy.plans.some((plan) => isLong(plan.role));

// 작성, 자체 리뷰, 격리 읽기의 대기 실행을 지금 정책으로는 맡길 수 없는가(실행 계획이 없거나 지정 실행기의 활성 등록이 없음). 시작을 적으면 받을 실행기가 없어 종료
// 근거가 오지 않고, 그 실행이 하나뿐인 작업자 자리를 쥔다. 지정 실행기의 이름을 읽지 못하면 등록이 없다고 볼 근거가 없어 닫지 않는다.
function longOff(ports: AssignLoopPorts, run: Pick<SchedulerRun, "role" | "state">, row: Run | undefined, policy: AssignLoopPolicy): LongOff | null {
  const { role } = run;
  if (!isLong(role) || run.state !== "queued") return null;
  const isPull = role === REVIEW && isPullRun(ports, row);
  const off = isPull === true ? "pull_off" : LONG[role]!;
  // 어느 리뷰인지 읽지 못했으면 둘 다 맡기지 않는 감독만 닫는다.
  if (!policy.plans.some((plan) => plan.role === role && (isPull === null || (plan.purpose === PULL_PURPOSE) === isPull))) return off;
  const executorId: unknown = row?.executorId;
  return isWorkerName(executorId) && !policy.assignment.registrations.some((entry) => entry.active && entry.role === role && executorName(role, entry.instance, entry.storage) === executorId) ? off : null;
}

// 공개 PR 리뷰의 실행인가. 읽지 못했으면 null이다.
function isPullRun({ purposeOf }: AssignLoopPorts, row: Run | undefined): boolean | null {
  if (purposeOf === undefined || row === undefined) return false;
  try {
    const purpose = purposeOf(row);
    return purpose.known === true ? purpose.value === PULL_PURPOSE : null;
  } catch {
    return null;
  }
}

// 대기 실행의 취소는 지시를 내지 않고 그 자리에서 not_started로 닫고 자리를 놓는다. 닫을 실행은 이 박자의 읽기에서 queued인 줄뿐이고, 그 뒤로 이
// 순환 밖에서 시작을 적는 곳이 없다. 장부가 닫기를 적었는지를 돌려준다.
function closeQueued(ports: AssignLoopPorts, runId: string, stopGeneration: number, now: number): boolean | "beat_closed" {
  const requestId = freshUuid(ports.random);
  if (requestId === null) return false;
  const stopInput = { runId, requestId, action: "task_cancel" as const, stopGeneration, now };
  const call = callAfterGate(() => { const ledger = ports.ledger; return { receiver: ledger, fn: ledger.recordStopInstruction, args: [stopInput] }; }, () => beatValid(ports));
  if (call.kind === "closed") return "beat_closed";
  return call.kind !== "threw" && isObject(call.value) && call.value.ok === true;
}

// 맡길 수 없게 된 작성, 자체 리뷰, 격리 읽기의 대기 실행을 모두 닫아 closed에 적는다. 박자 유효 문이 닫히면 그 자리의 실행 ID를 돌려준다.
function closeOff(ports: AssignLoopPorts, policy: AssignLoopPolicy, lines: Iterable<readonly [Pick<SchedulerRun, "runId" | "role" | "state">, Run | undefined]>, stopGeneration: number, now: number, closed: StartOutcome[]): string | null {
  for (const [run, row] of lines) {
    const outcome = longOff(ports, run, row, policy);
    if (outcome === null) continue;
    const done = closeQueued(ports, run.runId, stopGeneration, now);
    if (done === "beat_closed") return run.runId;
    closed.push({ runId: run.runId, outcome, closed: done });
  }
  return null;
}

// 새 일을 하지 못하는 박자의 닫기. 접수가 열리기를 기다리면, 끄는 동안 접수가 닫힌 감독은 대기 줄을 남긴다. 그 줄을 모르는 앞 이미지로 되돌리면
// 그 감독이 시작을 적어 작업자 자리가 묶인다. 닫기는 새 일을 열지 않는다.
function closeOffShut(ports: AssignLoopPorts, policy: AssignLoopPolicy, now: number): readonly StartOutcome[] {
  const closed: StartOutcome[] = [];
  try {
    const stopGeneration = ports.intake.stopGeneration();
    const runs = stopGeneration === null ? null : readList<Run>(() => ports.ledger.listRuns());
    if (stopGeneration !== null && runs !== null) closeOff(ports, policy, runs.map((run) => [run, run] as const), stopGeneration, now, closed);
  } catch {
    // 앞서 닫은 것은 그대로 낸다. 나머지는 다음 박자가 다시 본다.
  }
  return closed;
}

// 지정 실행기가 지금 실행 줄의 프로필로 붙어 있는가. 실행기는 프로필이 다른 시작 지시를 답 없이 버린다. 후보 연결을 읽지 못하면 unknown이다.
function attachment(ports: AssignLoopPorts, row: Run | undefined): "attached" | "unknown" | Extract<HoldBack, "not_attached" | "profile_mismatch"> {
  const connections = readList<Candidate>(() => ports.connections.candidates());
  if (connections === null) return "unknown";
  const own = connections.filter((connection) => candidateName(connection) === row?.executorId);
  if (own.length === 0) return "not_attached";
  return own.some((connection) => connection.hello.profile_revision === row?.profileRevision) ? "attached" : "profile_mismatch";
}

// 시작을 적지 않은 대기 실행의 처리. 작성, 자체 리뷰, 격리 읽기는 닫는다: 대기로 두면 뒤의 진단이 그 긴 기한까지 배정되지 않는다(mustWait). 나머지는 대기로 둔다.
function holdBack(ports: AssignLoopPorts, runId: string, row: Run | undefined, reason: HoldBack, stopGeneration: number, now: number): StartOutcome | "beat_closed" {
  if (!isLong(row?.role ?? null)) return { runId, outcome: "withheld", reason, executorId: row?.executorId ?? null };
  const closed = closeQueued(ports, runId, stopGeneration, now);
  return closed === "beat_closed" ? closed : { runId, outcome: CLOSED_AS[reason], closed };
}

function intakeOpen(intake: IntakeSource): boolean {
  try {
    return intake.intakeOpen() === true;
  } catch {
    return false;
  }
}

// 박자 유효 문. 포트가 없으면 유효, 던지거나 true가 아니면 무효다(모름을 유효로 읽지 않는다). 칸은 부를 때마다 한 번만 읽고 그 포트
// 객체를 수신자로 부른다(send-gate.ts의 holdBeatValid): 같은 칸을 두 번 읽으면 접근자의 시간이 두 번 들고 두 읽기가 다른 함수를 낼 수 있다.
function beatValid(ports: AssignLoopPorts): boolean {
  return holdBeatValid(ports)();
}

// rows는 listRuns의 행(실행 ID → 행)이다. 시작 직전에 지정 실행기를 읽는 데만 쓴다(대기 실행의 지정 실행기는 배정 뒤 바뀌지 않는다).
// connections는 시작 앞의 정책 대조에만 쓴다. 잇기의 고르기는 이 값을 쓰지 않고 그때마다 다시 읽는다(decide). 이 값을 읽은 뒤에 바뀐 인사는
// 내보내기 포트가 싣기 직전에 다시 본다(runtime/boot.ts가 넘기는 withheld).
type Snapshot = { stopGeneration: number; waiting: readonly WaitingToolRequest[]; view: SchedulerView; rows: ReadonlyMap<string, Run>; connections: readonly Candidate[] };

// 쓰기 전의 읽기 전부. 하나라도 닫힘·모름이면 그 이유를 낸다.
function readAll(ports: AssignLoopPorts, policy: AssignLoopPolicy, now: number): Snapshot | Extract<TickResult, { kind: "not_run" }> {
  if (!intakeOpen(ports.intake)) return { kind: "not_run", reason: "intake_closed" };
  let stopGeneration: unknown;
  try {
    stopGeneration = ports.intake.stopGeneration();
  } catch {
    stopGeneration = null;
  }
  if (!Number.isSafeInteger(stopGeneration) || (stopGeneration as number) < 0) return { kind: "not_run", reason: "stop_generation_unknown" };
  const { ledger } = ports;
  const waiting = readList<WaitingToolRequest>(() => ledger.listWaitingToolRequests());
  if (waiting === null) return { kind: "not_run", reason: "read_unknown", read: "waiting_requests" };
  const connections = readList<Candidate>(() => ports.connections.candidates());
  if (connections === null) return { kind: "not_run", reason: "read_unknown", read: "candidates" };
  // 빠뜨린 입력을 빈 집합으로 치지 않는다: 빈 집합은 "없음"이고 빠뜨린 것은 모름이다.
  if (readWithheld(ports) === null) return { kind: "not_run", reason: "read_unknown", read: "withheld" };
  const schedule = readSchedule(ledger, policy, now);
  return "kind" in schedule ? schedule : { stopGeneration: stopGeneration as number, waiting, connections, ...schedule };
}

type ScheduleLedger = Pick<AssignLoopLedger, "queueView" | "listRuns" | "slotHolds" | "listInputs">;
type SchedulePolicy = Pick<AssignLoopPolicy, "queue" | "originOf">;

// 시작 판단의 읽기 넷과 그 해석. 하나라도 모름이면 그 읽기의 이름을 낸다.
function readSchedule(ledger: ScheduleLedger, policy: SchedulePolicy, now: number): Pick<Snapshot, "view" | "rows"> | Extract<TickResult, { kind: "not_run" }> {
  let queue: unknown;
  try {
    // 다른 읽기와 같이 불리언 true일 때만 안 것으로 친다("false" 같은 값은 참으로 읽히지 않게).
    const answer: unknown = ledger.queueView();
    queue = isObject(answer) && answer.known === true ? answer.value : null;
  } catch {
    queue = null;
  }
  if (!isObject(queue) || !Array.isArray(queue.runs) || !queue.runs.every(isObject)) return { kind: "not_run", reason: "read_unknown", read: "queue_view" };
  const runs = readList<Run>(() => ledger.listRuns());
  if (runs === null) return { kind: "not_run", reason: "read_unknown", read: "runs" };
  const holds = readList<SchedulerView["slotHolds"][number]>(() => ledger.slotHolds());
  if (holds === null) return { kind: "not_run", reason: "read_unknown", read: "slot_holds" };
  const inputs = readList<InputEntry>(() => ledger.listInputs());
  if (inputs === null) return { kind: "not_run", reason: "read_unknown", read: "inputs" };

  // 대기 실행의 시작 불가 사유는 queueView만 준다. 대기 실행의 사유는 명시적 null이거나 장부가 정한 이름이어야 한다.
  // 두 읽기가 어긋나 줄이 없거나, 칸이 빠졌거나(undefined) 다른 값이면 null(막지 않음)로 읽지 않고 모름이다.
  // 검사는 행마다 본 범위다: 같은 실행의 행이 여럿이면 Map에 마지막 행만 남아 앞 행의 틀린 사유가 가려진다(실제 장부는 한 실행에 한 행).
  // 이 해석은 try 밖이라 행의 칸 getter나 배열의 빈 원소가 던지면 박자가 예외로 끝난다(아직 쓰기 전이다).
  const bars = new Map((queue.runs as Record<string, unknown>[]).map((r) => [r.runId, r.startBar]));
  const view: SchedulerRun[] = [];
  const rows = new Map<string, Run>();
  for (const run of runs) {
    const bar = bars.get(run.runId);
    if (run.state === "queued" && bar !== null && !isStartBar(bar)) return { kind: "not_run", reason: "read_unknown", read: "queue_view" };
    const entry: SchedulerRun = {
      runId: run.runId,
      kind: run.kind,
      role: run.role,
      state: run.state,
      queueSeq: run.queueSeq,
      inputRequestId: run.inputRequestId,
      deadlineAt: run.deadlineAt,
      budgetLeft: run.budgetLeft,
      // 장부가 싣은 두 값 그대로 넘긴다. 예약이 빠졌거나 꼴이 틀린 작업자 줄이 같은 요청에 있으면 planNext가 그 요청의 대기 실행을
      // budget_unknown으로 보류하고, 관리자가 닫았거나 닫았는지 모르는 not_started 줄의 예약 0도 같다(막는 쪽).
      closedByOperator: run.closedByOperator,
      reservedBudget: run.reservedBudget,
      startBar: isStartBar(bar) ? bar : null,
    };
    view.push(entry);
    // 시작 후보의 실행 ID는 planNext가 view의 값에서 꺼내므로 같은 값을 열쇠로 쓴다. 행의 칸을 다시 읽으면 다른 값이 나와 다른 행의 지정 실행기와 대조될 수 있다.
    rows.set(entry.runId, run);
  }
  // 출처를 나누지 못한 입력은 넣지 않는다. 그 입력의 실행은 planNext가 input_unknown으로 보류한다.
  const known: SchedulerInput[] = [];
  for (const input of inputs) {
    let origin: Origin | undefined;
    try {
      origin = policy.originOf(input.source);
    } catch {
      origin = undefined;
    }
    if (origin !== undefined) known.push({ requestId: input.requestId, origin, receivedAt: input.receivedAt, expiresAt: input.expiresAt, cancelled: input.cancelled });
  }
  return { view: { runs: view, inputs: known, slotHolds: holds, now }, rows };
}

// 자리와 차례만 오면 지금 시작할 수 있는 작업자 실행의 ID. 읽지 못하면 null이다. 기한이 지났거나 입력이 끝난 줄은 닫히지 않은 채 남으므로, 줄 선
// 상태만 보고 곧 돌 실행으로 세면 안 된다.
export function startableRuns(ledger: ScheduleLedger, policy: SchedulePolicy, now: number): readonly string[] | null {
  try {
    const schedule = readSchedule(ledger, policy, now);
    return "kind" in schedule ? null : startable(planNext(schedule.view, policy.queue), "worker");
  } catch {
    return null;
  }
}

const isPair = (run: SchedulerRun, role: Role): boolean => run.kind === "worker" && (isLong(role) || isLong(run.role));
// 한쪽이 작성이나 자체 리뷰이고, 그 실행이 작업자 자리를 아직 놓지 않았는가. 종료 영수증이 와도 정리 영수증이 올 때까지는 자리를 쥔다.
const holdsSlot = (run: SchedulerRun, role: Role): boolean => isPair(run, role) && !SLOT_FREE.includes(run.state);

// 이 역할의 부탁을 지금 배정하면 다른 실행이 자리를 놓을 때까지 기한을 쓰게 되는가(한쪽이 작성이나 자체 리뷰일 때만 본다). 읽지 못하면 null이다. 줄의
// 차례(planNext의 순서)는 보지 않는다: 작업자 자리가 하나라 어느 쪽이 먼저 시작하든 남은 쪽은 앞 실행이 자리를 놓을 때까지 기한을 쓴다.
function mustWait(ledger: AssignLoopLedger, policy: AssignLoopPolicy, role: Role, now: number): boolean | null {
  try {
    const schedule = readSchedule(ledger, policy, now);
    if ("kind" in schedule) return null;
    const ready = startable(planNext(schedule.view, policy.queue), "worker");
    return schedule.view.runs.some((run) => holdsSlot(run, role) || (isPair(run, role) && ready.includes(run.runId)));
  } catch {
    return null;
  }
}

export async function assignAndStartTick(ports: AssignLoopPorts, policy: AssignLoopPolicy, now: number): Promise<TickResult> {
  if (!isTime(now)) return { kind: "not_run", reason: "malformed_now" };
  const snapshot = readAll(ports, policy, now);
  if ("kind" in snapshot) {
    const closed = closeOffShut(ports, policy, now);
    return closed.length === 0 ? snapshot : { ...snapshot, closed };
  }
  let plan: ReturnType<typeof planNext>;
  try {
    plan = planNext(snapshot.view, policy.queue);
  } catch {
    // 진단까지 모두 끈 감독은 요청 한도가 0이라 늘 여기서 끝난다.
    const closed = closeOffShut(ports, policy, now);
    return { kind: "not_run", reason: "policy_rejected", ...(closed.length === 0 ? {} : { closed }) };
  }

  const starts: StartOutcome[] = [];
  const requests: RequestOutcome[] = [];
  let at: HaltedAt | null = null;
  const halt = (halted: "intake_closed" | "beat_closed" | "threw"): TickResult => ({ kind: "ran", starts, requests, halted, haltedAt: at });
  // 시작·잇기에 들어선 뒤에는(따라서 장부에 쓰기가 한 번이라도 성공한 뒤에는) 예외를 박자 밖으로 내지 않는다. 내면 이미 장부에 적은 시작(recorded_not_sent·sent)과 이은 부탁의 결과를
  // 부르는 쪽이 잃고, 그 실행은 아무도 모르는 채 자리를 쥔다. 포트의 예외는 항목 안에서 구별된 결과가 되고, 이 catch는 그 밖의 예외를 받는다.
  try {
    // 시작 후보가 아닌 줄도 닫는다: 작성의 예산은 진단만의 한도를 넘을 수 있어, 작성을 끈 감독에서는 후보가 되지 못한 채 남는다.
    const haltedOff = closeOff(ports, policy, snapshot.view.runs.map((run) => [run, snapshot.rows.get(run.runId)] as const), snapshot.stopGeneration, now, starts);
    if (haltedOff !== null) {
      at = { step: "start", runId: haltedOff };
      return halt("beat_closed");
    }
    const off = new Set(starts.map((start) => start.runId));
    // 시작을 먼저 한다: 판단은 박자 처음의 읽기로 했으므로, 잇기의 비동기 포트를 기다리는 동안 그 판단과 봉투의 시각이 낡지 않게 한다.
    for (const candidate of plan.candidates) {
      if (off.has(candidate.runId)) continue;
      at = { step: "start", runId: candidate.runId };
      if (candidate.kind !== "worker") {
        starts.push({ runId: candidate.runId, outcome: "not_worker" });
        continue;
      }
      if (!intakeOpen(ports.intake)) return halt("intake_closed");
      const row = snapshot.rows.get(candidate.runId);
      const expectedPolicy = policy.assignment.expected.policy_revision;
      if (stalePolicy(row, expectedPolicy)) {
        const closed = closeQueued(ports, candidate.runId, snapshot.stopGeneration, now);
        if (closed === "beat_closed") return halt("beat_closed");
        starts.push({ runId: candidate.runId, outcome: "policy_stale", closed });
        continue;
      }
      const withheld = startWithheld(ports, row, () => mismatchedWorkers(snapshot.connections, expectedPolicy));
      if (withheld !== null) {
        // 대기로 두면 뒤의 진단이 이 리뷰의 긴 기한까지 배정되지 않는다(mustWait).
        const closed = withheld.reason === "policy_mismatch" && row?.role === REVIEW && isPullRun(ports, row) === true ? closeQueued(ports, candidate.runId, snapshot.stopGeneration, now) : null;
        if (closed === "beat_closed") return halt("beat_closed");
        starts.push(closed === null ? { runId: candidate.runId, outcome: "withheld", ...withheld } : { runId: candidate.runId, outcome: "policy_mismatch", closed });
        continue;
      }
      // 붙지 않은 실행기에 시작을 적으면 송신 표식만 남는다. 다시 보내기 전에 감독이 다시 뜨면 자동 닫기가 그 표식 때문에 거절되어 관리자가 풀 때까지
      // 자리가 묶인다.
      const attached = attachment(ports, row);
      if (attached === "unknown") {
        starts.push({ runId: candidate.runId, outcome: "candidates_unknown" });
        continue;
      }
      const started =
        attached === "attached"
          ? await startOne(ports, candidate.runId, row, snapshot.stopGeneration, now)
          : holdBack(ports, candidate.runId, row, attached, snapshot.stopGeneration, now);
      if (started === "beat_closed") return halt("beat_closed");
      starts.push(started);
    }
    let behindLong = false;
    for (const request of snapshot.waiting) {
      at = { step: "assign", ref: request.ref };
      const outcome = await assignOne(ports, policy, request, snapshot.view, now, behindLong);
      if (outcome === "intake_closed" || outcome === "beat_closed") return halt(outcome);
      if (isLong(request.role) && assignsLong(policy) && awaitsPriorRun(outcome)) behindLong = true;
      requests.push(outcome);
    }
  } catch {
    return halt("threw");
  }
  return { kind: "ran", starts, requests, halted: null, haltedAt: null };
}

// 자격만 빠져 보류된 답. 자격 없이(null) 고른 답이 이것이면 자격 앞의 검사를 모두 통과한 후보와 고정 계정이 있다.
const awaitsCredential = (outcome: RequestOutcome): boolean => outcome.outcome === "skipped" && outcome.pick.kind === "held" && outcome.pick.reason === "credential_unknown";

// 앞의 실행이 자리를 놓기만 기다리는 답. 작성이나 자체 리뷰가 이 답이면 그 박자의 뒤 부탁도 기다린다: 보류된 부탁은 실행 줄이 없어 mustWait에 보이지 않고, 뒤의
// 진단을 대기 줄로 만들면 다음 박자가 그 줄부터 시작해 그 부탁을 다시 앞지른다. 다른 까닭의 보류는 자리가 비어도 풀리지 않을 수 있어 세지 않는다.
const awaitsPriorRun = (outcome: RequestOutcome): boolean => outcome.outcome === "skipped" && outcome.pick.kind === "refused" && outcome.pick.reason === "prior_run_end_unconfirmed";

// 지금의 접수, 맡기지 않을 실행기, 후보 연결을 다시 읽고 고른다. 비동기 포트(사실·자격)를 기다린 뒤마다 부른다: 그 사이 닫혔거나 바뀌었을 수 있다.
// 고른 답(assign)이면 그 답을, 아니면 그 부탁의 결과를 낸다.
function decide(
  ports: AssignLoopPorts,
  ref: string,
  given: Omit<PickInput, "connections" | "intakeOpen">,
): Extract<PickResult, { kind: "assign" }> | RequestOutcome | "intake_closed" {
  const open = intakeOpen(ports.intake);
  if (open !== true) return "intake_closed";
  // 접수가 닫혔으면 이보다 먼저 멈춘다.
  const withheld = readWithheld(ports);
  if (withheld === null) return { ref, outcome: "withheld", reason: "withheld_unknown", executorId: null };
  // 박자 처음의 후보 목록으로 고르지 않는다. 연결 표는 부를 때마다 지금 열린 연결로 새 목록을 만들고, 장부는 넘긴 실행기 이름과
  // 기대 revision을 그대로 적는다. 그래서 조회를 기다리는 사이 같은 실행기가 다른 프로필로 다시 인사하면 옛 목록의 고르기가 지금 연결과
  // 맞지 않는 실행을 적는다. 모르면 빈 목록으로 치지 않고 이 고르기 뒤의 효과(자격 파일 읽기, 잇기)를 닫는다.
  const connections = readList<Candidate>(() => ports.connections.candidates());
  if (connections === null) return { ref, outcome: "candidates_unknown" };
  const input = { ...given, intakeOpen: open };
  const kept = withoutWithheld(connections, withheld);
  let picked = pickAssignment({ ...input, connections: kept });
  // 거르지 않았으면(같은 참조) 길이를 다시 읽지 않는다: 읽기마다 답이 다른 목록이면 그 읽기가 박자를 멈춘다.
  if (picked.kind === "held" && picked.reason === "no_executor" && kept !== connections && kept.length < connections.length) {
    // 뺀 실행기가 맞았는지만 가린다(이 답으로는 잇지 않는다). 맞았다면 no_executor와 구별해 내고,
    // 아니면 빼지 않은 고르기의 답(맞는 실행기 없음, 자격 모름 등)을 그대로 싣는다.
    const unfiltered = pickAssignment({ ...input, connections });
    if (unfiltered.kind === "assign") return { ref, outcome: "withheld", reason: "listed", executorId: unfiltered.input.executorId };
    picked = unfiltered;
  }
  if (picked.kind === "intake_closed") return "intake_closed";
  if (picked.kind !== "assign") return { ref, outcome: "skipped", pick: picked };
  // 고른 실행기를 같은 집합과 한 번 더 대조한다. 후보의 주체를 거를 때 읽지 못해 남긴 후보를 고르기가 고를 수 있다.
  if (withheld.has(picked.input.executorId)) return { ref, outcome: "withheld", reason: "listed", executorId: picked.input.executorId };
  return picked;
}

async function assignOne(
  ports: AssignLoopPorts,
  policy: AssignLoopPolicy,
  request: WaitingToolRequest,
  atStart: SchedulerView,
  now: number,
  behindLong: boolean,
): Promise<RequestOutcome | "intake_closed" | "beat_closed"> {
  const ref = request.ref;
  let facts: PreAssignFacts;
  try {
    facts = await ports.facts.facts(request);
  } catch {
    facts = {};
  }
  // 기다리게 하는 실행은 끝을 확인하지 못한 앞 실행과 같게 본다. 작성이나 자체 리뷰를 맡기는 감독은 부탁마다 장부를 다시 읽는다: 앞의 부탁이 방금 이 박자에서
  // 대기 줄이 됐을 수 있다. 맡기지 않는 감독은 그런 줄을 새로 만들지 않으므로, 끄기 전에 시작한 것을 박자 처음의 읽기에서만 찾는다.
  const waits = behindLong || (assignsLong(policy) ? mustWait(ports.ledger, policy, request.role, now) : atStart.runs.some((run) => holdsSlot(run, request.role)));
  if (waits !== false) facts = { ...facts, prior_run_end_unconfirmed: waits ?? undefined };
  // 계정은 부탁마다 한 번만 고른다. 고르는 함수가 장부를 읽으면 자격을 기다리는 사이 답이 바뀔 수 있고, 그러면 물은 자격과 고른 계정이 달라 보류된다.
  let selected: AccountSelection | undefined;
  const selectOnce: typeof selectAccount = (role, accounts) => (selected ??= (policy.selectAccount ?? selectAccount)(role, accounts));
  const given: Omit<PickInput, "connections" | "intakeOpen" | "credential"> = {
    request: { ref, role: request.role, inputDigest: request.inputDigest, input: request.input },
    assignment: policy.assignment,
    accounts: policy.accounts,
    selectAccount: selectOnce,
    plans: policy.plans,
    facts,
    now,
  };
  // 자격은 자격 앞의 검사(부탁·사실·역할·대상·허용 표·등록행·기대 revision·계정)를 통과한 후보가 있을 때만 묻는다. 실제 포트는
  // 계정의 자격 파일을 읽으므로 맞는 실행기가 없는 부탁마다 파일을 열지 않게 한다. 그래서 자격 없이(null) 먼저 고르고, 그 답이
  // credential_unknown일 때만 묻는다. 맡기지 않을 실행기를 빼서 후보가 없어도 빼지 않은 고르기가 자격까지 닿으면 묻는다: 그래야 listed를 가린다.
  const first = decide(ports, ref, { ...given, credential: null });
  if (first === "intake_closed" || ("outcome" in first && !awaitsCredential(first))) return first;
  // 고르기가 쓴 그 계정의 자격을 묻는다. 답이 다른 계정의 것이면 고르기가 credential_mismatch로 보류한다.
  // 모르면 null이고 고르기가 credential_unknown으로 보류한다.
  let credential: CredentialRef | null = null;
  const account = selectOnce(request.role, policy.accounts);
  if (account.kind === "fixed") {
    try {
      const answer: unknown = await ports.credentials.reference({ account: account.account.account, method: account.account.method, role: request.role });
      // 꼴은 고르기가 본다(틀리면 malformed_credential).
      if (isObject(answer) && answer.known === true) credential = (answer.credential ?? null) as CredentialRef | null;
    } catch {
      credential = null;
    }
  }
  // 조회를 기다리는 사이 접수가 닫히거나 맡기지 않을 실행기·후보 연결이 바뀌었을 수 있다. decide가 셋을 다시 읽고 처음부터 다시 고른다.
  const picked = decide(ports, ref, { ...given, credential });
  if (picked === "intake_closed" || "outcome" in picked) return picked;

  const runId = freshUuid(ports.random);
  if (runId === null) return { ref, outcome: "assign_failed", failure: "random_unavailable" };
  // 장부 포트 객체·메서드·인자를 먼저 얻고, 마지막 외부 호출(난수, 장부 포트 얻기) 뒤 장부 호출 바로 앞에서 박자 유효 문을 본다(callAfterGate).
  const assignInput = { ...picked.input, runId };
  const call = callAfterGate(() => { const ledger = ports.ledger; return { receiver: ledger, fn: ledger.assignToolRequest, args: [assignInput] }; }, () => beatValid(ports));
  if (call.kind === "closed") return "beat_closed";
  if (call.kind === "threw") return { ref, outcome: "assign_failed", failure: "threw" };
  const answer: unknown = call.value;
  if (!isObject(answer)) return { ref, outcome: "assign_failed", failure: "malformed_answer" };
  if (answer.ok === false) return isRefusal(answer.reason) ? { ref, outcome: "assign_refused", reason: answer.reason } : { ref, outcome: "assign_failed", failure: "malformed_answer" };
  const run = answer.run;
  if (answer.ok !== true || !isObject(run) || typeof run.runId !== "string" || typeof run.executorId !== "string") {
    return { ref, outcome: "assign_failed", failure: "malformed_answer" };
  }
  if (answer.outcome === "assigned") {
    // 새로 이었다면 그 실행은 이번에 만든 실행 ID여야 한다. 다르면 장부의 답을 믿지 않는다.
    return run.runId === runId ? { ref, outcome: "assigned", runId, executorId: run.executorId } : { ref, outcome: "assign_failed", failure: "malformed_answer" };
  }
  if (answer.outcome === "already_assigned") return { ref, outcome: "already_assigned", runId: run.runId, executorId: run.executorId };
  return { ref, outcome: "assign_failed", failure: "malformed_answer" };
}

async function startOne(ports: AssignLoopPorts, runId: string, row: Run | undefined, stopGeneration: number, now: number): Promise<StartOutcome | "beat_closed"> {
  const requestId = freshUuid(ports.random);
  if (requestId === null) return { runId, outcome: "start_failed", failure: "random_unavailable" };
  // 여기서 startRun까지 await가 없다: 읽어 쥔 사본과 장부에 적는 시작이 같은 때의 것이다.
  if (ports.briefs !== undefined) {
    const brief = ports.briefs.prepare({ runId, requestId, stopGeneration, now, beatValid: () => beatValid(ports) });
    if (brief.kind === "beat_closed") return "beat_closed";
    if (brief.kind === "unread") return { runId, outcome: "brief_unread" };
    if (brief.kind === "unusable") return { runId, outcome: "brief_unusable", reason: brief.reason, closed: brief.closed };
  }
  // 묶음을 확인하지 못한 채 시작을 적으면 지시를 만들 수 없고(startDraft가 거절한다) 그 실행이 하나뿐인 작업자 자리를 쥔다.
  let bundle: Extract<BundleClaim, { kind: "ready" }>["claim"] | undefined;
  const isPull = row?.role === REVIEW && isPullRun(ports, row);
  if (isPull === null) return { runId, outcome: "bundle_unread" };
  if (row?.role === REVIEW && !isPull) {
    const claimed: BundleClaim = ports.bundles === undefined ? { kind: "unusable", reason: "unknown" } : ports.bundles.claim({ runId, digest: row.snapshotDigest ?? "" });
    if (claimed.kind === "ready") bundle = claimed.claim;
    else if (claimed.reason === "unknown") return { runId, outcome: "bundle_unread" };
    else {
      const closed = closeQueued(ports, runId, stopGeneration, now);
      return closed === "beat_closed" ? closed : { runId, outcome: "bundle_unusable", reason: claimed.reason, closed };
    }
  }
  // 송신 표식은 startRun을 부른 이 장부 객체로 적는다(포트의 접근자가 부를 때마다 다른 객체를 내도 같은 열기에 남긴다).
  // 장부 포트 객체·메서드·인자 → 박자 유효 문 → 호출(callAfterGate). 마지막 외부 호출(난수, 장부 포트 얻기) 뒤다.
  let held: AssignLoopLedger | null = null;
  const startInput = { runId, requestId, stopGeneration, now, sendMarginMs: SEND_MARGIN_MS };
  const call = callAfterGate(() => { const ledger = (held = ports.ledger); return { receiver: ledger, fn: ledger.startRun, args: [startInput] }; }, () => beatValid(ports));
  if (call.kind === "closed") return "beat_closed";
  if (call.kind === "threw" || held === null) return { runId, outcome: "start_failed", failure: "threw" };
  const ledger: AssignLoopLedger = held;
  const answer: unknown = call.value;
  if (!isObject(answer) || (answer.ok !== true && answer.ok !== false)) return { runId, outcome: "start_failed", failure: "malformed_answer" };
  if (answer.ok === false && answer.reason === "deadline_too_close") return holdBack(ports, runId, row, answer.reason, stopGeneration, now);
  if (answer.ok === false) return isRefusal(answer.reason) ? { runId, outcome: "start_refused", reason: answer.reason } : { runId, outcome: "start_failed", failure: "malformed_answer" };

  // 여기부터 장부에는 시작이 적혔다. 실패는 그 실행을 그대로 두고 식별값을 낸다(새 실행 ID·요청 ID로 다시 만들지 않는다).
  // 다만 아래에서 결과를 만들기 전에 성공 답의 칸을 읽다 던지면 박자의 catch로 가서 halted "threw", haltedAt이 이 실행이다.
  const run = answer.run;
  const issuedAt = isTime(answer.issuedAt) ? answer.issuedAt : null;
  const executorId = isObject(run) && typeof run.executorId === "string" ? run.executorId : null;
  const notSent = (reason: NotSentReason, extra: { field?: string; sealReason?: string; markReason?: MarkFailure; delivery?: "unknown" } = {}): StartOutcome => ({
    runId,
    outcome: "recorded_not_sent",
    requestId,
    stopGeneration,
    issuedAt,
    executorId,
    reason,
    delivery: extra.delivery ?? "not_sent",
    ...(extra.field === undefined ? {} : { field: extra.field }),
    ...(extra.sealReason === undefined ? {} : { sealReason: extra.sealReason }),
    ...(extra.markReason === undefined ? {} : { markReason: extra.markReason }),
  });
  if (!isObject(run) || run.runId !== runId) return notSent("ledger_answer_malformed");

  let drafted: ReturnType<typeof startDraft>;
  try {
    drafted = startDraft({ run: run as unknown as StartDraftInput["run"], requestId, stopGeneration, issuedAt: answer.issuedAt as number | null | undefined, ...(bundle === undefined ? {} : { bundle }), ...(isPull ? { subject: PULL_REQUEST_SUBJECT } : {}) });
  } catch {
    return notSent("draft_threw");
  }
  if (!drafted.ok) return notSent(drafted.reason, { field: drafted.field });
  // 봉하는 시각은 박자의 now와 장부의 발행 시각 가운데 늦은 값이다. 장부는 박자의 now를 읽은 뒤 같은 시계로 발행 시각을 정하므로
  // now로만 봉하면 issued_in_future로 막힌다. 늦은 쪽도 같은 시계에서 읽은 값이고, 실제로 싣는 시각의 여유는 내보내기 포트가 다시 본다.
  const sealAt = issuedAt !== null && issuedAt > now ? issuedAt : now;
  let envelope: Envelope;
  try {
    const sealed = sealDraft(drafted.draft, sealAt, { random: ports.random, signer: ports.signer });
    if (!sealed.ok) return notSent(sealed.reason, { field: sealed.field, sealReason: sealed.sealReason });
    envelope = sealed.envelope;
  } catch {
    return notSent("seal_threw");
  }

  // 송신 표식 → 내보내기는 공유 함수 하나로만 한다(재전송 박자와 같은 자리, send-gate.md). 표식은 봉한 뒤, 포트 호출 직전이다:
  // 그 앞의 실패(초안·봉하기)에는 표식이 남지 않는다. 표식이 ok가 아니면 싣지 않고, 장부에 적힌 시작은 그대로 둔다(재전송이 다시 시도한다).
  // 표식은 이 박자의 now와 장부의 발행 시각 가운데 늦은 값(봉한 시각)으로 적는다. 박자는 시계 포트가 없고 그 뒤의 시각을 읽지 않는다.
  // 표식도 장부 쓰기다. 박자 유효 문(ports.beatValid)은 공유 함수가 포트의 수신 객체와 send를 얻은 뒤, 표식과 송신 바로 앞에서 본다
  // (send-gate.ts의 차례). 닫혔으면 적힌 시작은 그대로 두고 싣지 않는다(재전송이 다룬다).
  const gate = await sendInstruction(ports, envelope, { marker: ledger, at: sealAt });
  if (gate.kind === "beat_closed") return notSent("beat_closed");
  if (gate.kind === "unmarked") return notSent("start_unmarked", { markReason: gate.markReason });
  if (gate.kind === "sink_unavailable") return notSent("sink_unavailable");
  if (gate.kind !== "answered") return notSent("send_threw", { delivery: "unknown" });
  const sent = gate.answer;
  if (sent === "sent") return { runId, outcome: "sent", requestId, issuedAt: envelope.header.issued_at, executorId: envelope.header.recipient };
  if (sent === "no_connection" || sent === "too_late_to_send") return notSent(sent);
  return notSent("send_answer_malformed", { delivery: "unknown" });
}
