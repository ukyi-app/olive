// 오케스트레이터 세션이 부르는 감독의 도구 넷(start_worker, worker_status, worker_result, cancel_worker)을 받는 순수 처리기.
// 후보다(O10이 소비하기 전). 도구의 입력·반환 세부는 O09·O10이 계약 파일로 정한다고만 설계에 있고(supervisor.md §4),
// 그 판을 언제 고정할지는 아직 정하지 않았다. 이 파일의 이름과 칸은 그 전까지 바뀔 수 있다.
//
// 상태를 갖지 않는다. 장부 읽기·쓰기, 질문의 저장, 역할 정책은 주입받은 포트로만 만나고, 시각은 문맥으로 받는다.
// 틀리는 방향은 늘 닫는 쪽이다.
// - 권한은 인자 밖의 문맥(인증된 세션·논리 요청·호출 ID)에서만 온다. 그런 칸이 인자에 오면 거절한다.
// - 남의 실행(참조·단계·결과)은 "없음"과 같은 거절로 답한다. 재시도 키 조회는 그 소유자의 줄만 돌려준다는 것이 포트의 전제이고,
//   남의 줄이 돌아오면 충돌이나 성공이 아니라 unknown이다.
// - 포트가 모른다고 답하거나 던지거나 정한 꼴 밖의 값을 내면 unknown이다. 빈 성공으로 바꾸지 않는다.
import { limits, type Result, type Role, ROLES } from "../../contract/v1/index.ts";
import { BASE_REPOSITORY, PULL_UNAVAILABLE_REASONS, type PullUnavailableReason } from "../../contract/v2/index.ts";
import { changeBasisOf, changeKeyOf, EXCLUDED_ROLE, LEDGER_RUN_STATES, type LedgerRunState } from "../../ledger/index.ts";
import { type AuthorRequest, requestText, TARGET_NAMES, type TargetName, TARGETS } from "../../author/request.ts";
import { type Question, QUESTIONS, requestBytes, TARGET_KINDS, type TargetKind } from "../../reader/request.ts";
import { READ_TARGET_NAMES, type ReadTargetName } from "../../reader/targets.ts";
import { type PullRequest, pullRequestText } from "../../reviewer/pull-request.ts";
import { reviewRequestText } from "../../reviewer/request.ts";
import type { AuthorChange } from "./author-result.ts";
import { PULL_PURPOSE } from "./pull-purpose.ts";
import type { PullReviewOutcome } from "./pull-review-result.ts";
import type { Reading } from "./reader-result.ts";
import type { ReviewOutcome } from "./review-result.ts";

export const TOOL_NAMES = ["start_worker", "worker_status", "worker_result", "cancel_worker"] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

// ---- 문맥: 처리기가 인자 밖에서 받는 것 ----

// 인증된 연결과 세션 쪽(U6/O10)이 채운다. 모델이 보낸 값을 여기에 넣지 않는다.
export interface ToolCallContext {
  readonly session: { readonly id: string; readonly generation: number };
  // 그 세션이 지금 처리 중인 논리 요청(장부 inputs의 요청 ID). 실행의 소유자다. 세션이 바뀌어도 같은 요청이면 같은 값이다.
  readonly requestId: string;
  readonly callId: string;
  readonly now: number;
  readonly stop: { readonly known: true; readonly stopped: boolean } | { readonly known: false };
}

// ---- 인자: 모델이 보내는 것 ----

export interface StartWorkerArgs {
  readonly role: Role;
  // 고칠 저장소의 닫힌 이름. 작성 부탁에만 있고 그때는 반드시 있다. 저장소, 커밋, 명령은 감독이 이 이름에서 정한다.
  readonly target?: TargetName;
  // 이 변경이 보고 고치는 진단 작업의 참조(진단의 start_worker가 준 ref). 작성 부탁에만 있다. 장애 색인을 잇는 데만 쓰고 접수, 배정, 작업자가 받는 글을
  // 바꾸지 않는다. 참조의 꼴이 아닌 값은 null이다: 이을 수 없는 참조는 거절하지 않고 버린다.
  readonly diagnosisRef?: string | null;
  readonly task: {
    // 목적의 분류 코드. 역할과의 허용 조합은 정책 포트가 이 코드로만 판단한다.
    readonly purpose: string;
    // 작업자에게 넘길 질문. 어떤 판단(역할·우선순위·예산·권한·재시도 키)에도 쓰지 않는다. 내용은 저장하고, 장부에는 저장한 자리의
    // 참조와 digest만 남는다. 그 둘은 모델이 줄 수 없다: 주게 하면 저장하지 않은 글을 고정된 입력이라고 주장할 수 있다.
    readonly brief: string;
  };
}

// 자체 리뷰의 부탁. ref는 앞서 맡긴 작성 작업의 참조이고 인자는 이것이 전부다: 저장소, 커밋, 지문, 리뷰어를 모델이 정하지 않는다.
export interface StartReviewArgs {
  readonly role: typeof REVIEW_ROLE;
  readonly ref: string;
}

// 공개 PR 리뷰의 부탁. 저장소의 이름과 PR 번호가 전부다: 커밋은 감독이 현관에 물어 정하고, 글이나 주소를 받는 칸은 없다.
export interface StartPullReviewArgs {
  readonly role: typeof REVIEW_ROLE;
  // "소유 계정/저장소". 어느 저장소를 리뷰해도 되는지는 현관이 답한다.
  readonly repository: string;
  readonly number: number;
}

// 격리 읽기의 부탁. 읽을 저장소의 닫힌 이름, 종류와 번호, 닫힌 질문이 전부다: 글이나 주소를 받으면 앞서 읽은 글이 다음에 읽을 곳을 고른다.
export interface StartReadingArgs {
  readonly role: typeof READER_ROLE;
  readonly target: ReadTargetName;
  // 인자에 없으면 PR이다: 이 칸을 모르는 앞 판의 본체는 PR만 부탁한다.
  readonly kind: TargetKind;
  readonly number: number;
  readonly question: Question;
}

export interface RunRefArgs {
  readonly ref: string;
}

// ---- 응답 ----

// 모델에게 보이는 단계. 장부 상태 이름에 배정 전 대기 하나를 더했다.
// waiting_assignment: 맞는 실행기나 계정이 아직 없어 실행 줄(실행기·자격 참조)을 만들지 않은 접수다.
export const PHASES = ["waiting_assignment", ...LEDGER_RUN_STATES] as const;
export type Phase = "waiting_assignment" | LedgerRunState;

export const TOOL_REFUSALS = [
  // 문맥이나 설정이 꼴에 맞지 않는다(감독 쪽 결함). 모델의 잘못이 아니지만 아무것도 하지 않는다.
  "context_invalid",
  "unknown_tool",
  "stopped",
  "stop_unknown",
  // 문맥의 세션이 지금 살아 있는 세션·세대가 아니다(호출권을 거둔 세션).
  "session_retired",
  "forbidden_field",
  "unknown_field",
  "malformed_argument",
  "role_not_allowed",
  "purpose_not_allowed",
  // 저장한 질문이 없거나 부탁한 글과 다르다. 기한이 지나 지운 것은 input_closed다.
  "input_not_fixed",
  // 이 요청의 입력이 닫혔다(만료·잊음·취소). 같은 부탁을 다시 해도 같다.
  "input_closed",
  "retry_conflict",
  "intake_closed",
  // 없는 실행과 남의 실행을 구별하지 않는다.
  "not_found",
  "result_not_ready",
  "result_check_failed",
  "result_expired",
  "result_cleanup_pending",
  "already_ended",
  // 붙어 있는 작업자의 정책 revision이 모두 감독과 다르다. 다시 배포해야 풀리므로 받아 두지 않는다.
  "executor_policy_mismatch",
  // 고칠 수 있는(작성) 저장소나 읽을 수 있는(격리 읽기) 저장소의 이름이 아니다.
  "target_not_allowed",
  // 작성 부탁에만 난다. 저장소의 지금 커밋과 트리를 읽지 못했다. 아무것도 적지 않았다.
  "base_unavailable",
  // 아래 둘은 작성, 자체 리뷰, 공개 PR 리뷰, 격리 읽기의 부탁에 난다.
  // 관리자가 말로 시킨 입력이 아니다(경보가 만든 입력).
  "origin_not_allowed",
  // 지금 계정으로는 이 역할을 돌릴 수 없다(구독 계정 하나가 아니거나, 역할 표가 그 역할의 방식을 비워 두었다).
  "account_not_allowed",
  // 아래 넷은 자체 리뷰의 부탁에만 난다.
  // 가리킨 작업이 검증을 통과한 변경을 내지 않았다(작성 작업이 아닌 것도 같다).
  "change_not_passed",
  // 통과한 변경의 묶음이 보관소에 없다.
  "bundle_lost",
  // 작성을 맡길 때의 글에 비밀로 보이는 것이 있다. 부탁의 글은 리뷰 역할의 컨테이너까지 가므로 넘기지 않는다.
  "secret_in_request",
  // 앞선 리뷰가 모두 시작하지 못한 채 끝났고 다시 부탁할 수 있는 수를 넘었다. ref는 마지막 리뷰의 것이다.
  "review_attempts_exhausted",
  // 작성 부탁에만 난다. 이 입력에서 격리 읽기를 이미 부탁했다(취소했거나 끝난 것도 같다). 관리자의 다음 말에서만 맡길 수 있다.
  "reading_requested",
  // 격리 읽기의 부탁에만 난다. 이 입력에서 작성을 이미 부탁했다.
  "change_requested",
  // 공개 PR 리뷰의 부탁에만 난다. 이 입력에서 관리자가 말한 글이 인자의 PR 하나를 가리키지 않는다: 다른 PR이거나, 없거나, 둘 이상이다. 현관에 묻지
  // 않았고 아무것도 적지 않았다.
  "pull_not_named",
  // 공개 PR 리뷰의 부탁에만 난다. 현관이 PR을 고정하지 못한 까닭 그대로이고 아무것도 적지 않았다. 다시 물어도 되는 것은 PULL_RETRYABLE뿐이다.
  ...PULL_UNAVAILABLE_REASONS,
] as const;
export const PULL_RETRYABLE: readonly PullUnavailableReason[] = ["pull_changed", "read_failed"];
export type ToolRefusal = (typeof TOOL_REFUSALS)[number];

// 결과로 내주는 것. 계약 v1 결과에서 역할을 뺀 칸이다. 포트가 준 결과가 계약 v1 꼴(어느 깊이에도 더 붙은 칸 없음)일 때만
// 배열 원소까지 새 객체로 만들어 준다.
export type ResultSummary = Pick<Result, "outcome" | "summary" | "items" | "refs">;

// 배정이나 시작을 기다리는 작성, 자체 리뷰, 공개 PR 리뷰, 격리 읽기 작업의 까닭: 작업자 자리는 하나이고 다른 작업자가 쓰는 중이다. 진단의 답에는 이 칸이 없다.
export interface AuthorWaiting {
  readonly waiting?: "another_worker";
}

// 진단을 가리킨(diagnosis_ref) 작성 부탁의 답에만 있다. not_linked여도 부탁은 받았다: 가리킨 것이 이을 수 있는 진단이 아니거나, 이 입력의 작성을 이미 다른 연결로
// 맡겼다. linked는 부탁이 그 진단을 가리킨다는 것이고, 색인이 채워졌다는 뜻이 아니다.
export interface DiagnosisLink {
  readonly diagnosis_link?: "linked" | "not_linked";
}

export type ToolAnswer =
  // workers는 배정을 기다리는 까닭이 작업자 쪽에 있을 때만 있다. 없으면 배정받을 수 있는 작업자가 붙어 있거나 이미 배정됐다.
  | ({ readonly outcome: "ok"; readonly tool: "start_worker"; readonly ref: string; readonly phase: Phase; readonly workers?: Exclude<AttachedWorkers, "matched"> } & AuthorWaiting & DiagnosisLink)
  | ({ readonly outcome: "ok"; readonly tool: "worker_status"; readonly ref: string; readonly phase: Phase } & AuthorWaiting)
  | { readonly outcome: "ok"; readonly tool: "worker_result"; readonly ref: string; readonly result: ResultSummary }
  | { readonly outcome: "ok"; readonly tool: "worker_result"; readonly ref: string; readonly change: AuthorChange }
  | { readonly outcome: "ok"; readonly tool: "worker_result"; readonly ref: string; readonly review: ReviewOutcome }
  | { readonly outcome: "ok"; readonly tool: "worker_result"; readonly ref: string; readonly pull_review: PullReviewOutcome }
  | { readonly outcome: "ok"; readonly tool: "worker_result"; readonly ref: string; readonly reading: Reading }
  // 취소 접수는 완료가 아니다. phase는 접수한 그때의 단계다.
  | { readonly outcome: "ok"; readonly tool: "cancel_worker"; readonly ref: string; readonly cancel: "accepted"; readonly phase: Phase }
  // field는 거절의 원인이 된 인자 칸의 경로(모델이 보낸 이름)다. 칸과 무관한 거절이면 null.
  // ref는 이 요청이 같은 재시도 키로 이미 맡긴 작업이다(retry_conflict·input_closed). 있을 때만 싣는다: 본체가 그 작업을 이어서 물을 수 있다.
  | { readonly outcome: "refused"; readonly tool: string; readonly reason: ToolRefusal; readonly field: string | null; readonly ref?: string }
  | { readonly outcome: "unknown"; readonly tool: string };

// ---- 포트 ----

// 모름은 known: false 하나다. 이유를 모델에게 넘기지 않으므로 이유 칸이 없다.
export type Answer<T> = { readonly known: true; readonly value: T } | { readonly known: false };

// 재시도 키의 내용. 같은 키에 이 넷 가운데 하나라도 다르면 충돌이다. 질문 글이 다르면 digest가 다르므로 충돌이다.
export interface StartContent {
  readonly role: Role;
  readonly purpose: string;
  readonly sourceRef: string;
  readonly inputDigest: string;
}

// 작업 요청 한 건. ref는 장부가 낸 불투명 UUID이고 배정 전 대기에서 실행이 된 뒤에도 같다.
export interface WorkRecord {
  readonly ref: string;
  // 이 요청을 낸 논리 요청 ID.
  readonly owner: string;
  readonly retryKey: string;
  readonly content: StartContent;
  readonly phase: Phase;
}

export interface StartRecordInput {
  readonly retryKey: string;
  readonly owner: string;
  readonly content: StartContent;
  readonly sessionId: string;
  readonly callId: string;
  readonly now: number;
}

// 같은 소유자의 같은 재시도 키가 이미 있으면 새 줄을 만들지 않고 그 줄을 돌려준다. 다른 소유자의 줄을 돌려주지 않는다
// (findByRetryKey의 전제). 처리기는 돌려받은 줄의 소유자와 내용을 다시 대조한다.
// excluded_by_request: 같은 소유자가 함께 부탁할 수 없는 역할의 줄이 있다(장부의 EXCLUDED_ROLE). 기록과 같은 트랜잭션에서 본 답이다.
export type StartWrite = { readonly ok: true; readonly record: WorkRecord } | { readonly ok: false; readonly reason: "stopped" | "intake_closed" | "excluded_by_request" };

export interface CancelInput {
  readonly ref: string;
  readonly owner: string;
  readonly sessionId: string;
  readonly callId: string;
  readonly now: number;
}
export type CancelWrite = { readonly ok: true; readonly phase: Phase } | { readonly ok: false; readonly reason: "already_ended" };

// 결과 쪽(S6)이 내준 확인. 이 처리기는 결과의 내용을 검증하지 않는다. 세 확인이 모두 true이고 결과가 계약 v1 꼴일 때만 내준다.
export type ResultView =
  | { readonly state: "none" }
  | {
      readonly state: "settled";
      readonly checksPassed: boolean;
      // 원문·결과가 만료되지 않았다.
      readonly valid: boolean;
      readonly cleanupPending: boolean;
      readonly result: Result | null;
      // 작성 작업의 결과를 읽은 것. 다른 역할의 결과에는 없다.
      readonly change?: AuthorChange;
      // 자체 리뷰의 결과를 읽은 것. 다른 역할의 결과에는 없다.
      readonly review?: ReviewOutcome;
      // 공개 PR 리뷰의 결과를 읽은 것. 다른 결과에는 없다.
      readonly pullReview?: PullReviewOutcome;
      // 격리 읽기의 결과를 읽은 것. 다른 역할의 결과에는 없다.
      readonly reading?: Reading;
    };

// 장부가 내줘야 하는 연산. 조립은 감독 런타임의 도구 어댑터(src/supervisor/runtime/tools-adapter.ts)가 장부 연산에 잇고, 어느 포트가
// 장부에 이어졌고 어느 포트가 늘 모름인지는 그 어댑터 문서(tools-adapter.md)에 있다.
export interface ToolLedgerPort {
  // 지금 호출권을 가진 세션과 그 세대. 없으면 null.
  liveSession(): Answer<{ readonly id: string; readonly generation: number } | null>;
  // 이 원본 참조와 digest가 이 논리 요청의 고정된 입력인가. expired는 그 요청의 입력이 now에 닫혔다는 것이다(만료·잊음·취소). 지워서
  // 없는 것과 바뀐 것을 가르지 못하면 기한이 지난 부탁이 "입력이 바뀜"으로 거절된다.
  inputPinned(query: { readonly owner: string; readonly sourceRef: string; readonly inputDigest: string; readonly now: number }): Answer<boolean | "expired">;
  // 전제: 재시도 키는 소유자(논리 요청)에 묶인다. 이 조회와 recordStart는 owner의 줄만 돌려주고, 다른 소유자의 줄은 없는 것으로 다룬다.
  // 처리기는 키에 요청 ID를 넣지만 장부가 키만으로 찾으면 이 전제가 깨진다. 깨진 줄이 돌아오면 처리기는 unknown으로 닫고 쓰지 않는다.
  findByRetryKey(query: { readonly owner: string; readonly retryKey: string }): Answer<WorkRecord | null>;
  // 소유자로 찾는 읽기. 처리기는 돌려받은 줄의 소유자를 다시 대조한다.
  readOwnedWork(query: { readonly owner: string; readonly ref: string }): Answer<WorkRecord | null>;
  // asked는 묻는 논리 요청과 시각이다. 기한과 입력의 끝은 묻는 때마다 다시 봐야 하고, 소유자는 결과를 읽는 자리에서도 대조한다.
  readResult(ref: string, asked: { readonly owner: string; readonly now: number }): Answer<ResultView>;
  // 배정 전 대기의 기록. 실행기·자격 참조 없이 요청을 적는다.
  recordStart(input: StartRecordInput): Answer<StartWrite>;
  requestCancel(input: CancelInput): Answer<CancelWrite>;
}

// 질문 글이 놓이는 자리. 장부의 부탁 줄에 적는 두 칸이다.
export interface BriefPlace {
  readonly sourceRef: string;
  // 질문 글의 UTF-8 바이트의 SHA-256.
  readonly inputDigest: string;
}
export interface BriefQuery {
  readonly owner: string;
  readonly retryKey: string;
  readonly brief: string;
}
// too_large: 저장할 수 있는 바이트를 넘는다. expired: 질문을 낸 입력이 닫혔거나(만료·잊음·취소) 저장돼 있던 같은 질문의 기한이 지났다.
// discard는 이번 호출이 새로 만든 파일을 지운다. 이미 있던 파일이면 없다: 앞선 부탁이 장부에 적은 질문일 수 있다.
export type BriefWrite = ({ readonly ok: true; readonly discard?: () => void } & BriefPlace) | { readonly ok: false; readonly reason: "too_large" | "expired" };

export interface ToolBriefPort {
  // 이 질문이 놓일 자리. 아무것도 저장하지 않는다. 같은 셋이면 늘 같은 자리이고, 질문이 다르면 다른 자리다.
  place(query: BriefQuery): Answer<BriefPlace>;
  // 질문을 그 자리에 저장한다. 같은 질문이 이미 있으면 새로 만들지 않는다. 저장한 글을 다시 읽어 확인한 뒤에만 ok다.
  store(query: BriefQuery & { readonly now: number }): Answer<BriefWrite>;
}

export interface ToolPolicyPort {
  judge(role: Role, purpose: string): "allowed" | "role_not_allowed" | "purpose_not_allowed";
}

// 설정값(미확정 기본). 목적 자유 글의 길이 상한은 설계와 계약 v1에 없다. 코드에 기본값을 두지 않고 배포가 넣는다.
export interface ToolConfig {
  readonly purposeBriefMaxChars: number;
}

// 이 도구가 맡기는 역할의 작업자 실행기가 지금 붙어 있는가. matched는 배정의 자격 판정을 지나는 작업자가 하나라도 붙어 있음, policy_mismatch는
// 붙어 있는 작업자의 정책 revision이 모두 다름, profile_mismatch는 정책이 맞는 작업자는 있지만 자격을 지나는 것이 없음(프로필 revision이 다름)이다.
export const ATTACHED_WORKERS = ["matched", "none_attached", "policy_mismatch", "profile_mismatch"] as const;
export type AttachedWorkers = (typeof ATTACHED_WORKERS)[number];
export interface ToolWorkersPort {
  attached(role: Role): Answer<AttachedWorkers>;
}

export const AUTHOR_ROLE = "code_author" satisfies Role;
// 작성 부탁의 목적. 하나뿐이고 입력 하나에 작성 작업도 하나다(장부의 recordToolRequest가 지킨다). 본체 지시(src/body/config.ts)가 같은 이름을
// 적고 test/body/init.test.ts가 대조한다.
export const AUTHOR_PURPOSE = "change";
// 고칠 저장소의 기준. 현관의 답(커밋과 트리는 GitHub의 값)을 그대로 옮긴 것이다.
export interface AuthorBase {
  readonly repository: string;
  readonly repositoryId: number;
  readonly commit: string;
  readonly tree: string;
}
export interface ToolAuthorPort {
  // 확인 카드로 물을 보호 파일을 고치게 하는가(OLIVE_CARD_PATHS). 새로 짓는 부탁에만 쓰고, 이미 적힌 부탁은 그때의 글을 따른다.
  readonly cardPaths?: boolean;
  // 이 입력에서 새 작성 작업을 시작해도 되는가.
  admit(owner: string): Answer<"allowed" | "origin_not_allowed" | "account_not_allowed">;
  // 저장소의 지금 기준. null은 읽지 못했다는 확정이다.
  base(repository: string): Answer<AuthorBase | null>;
  // 이 입력이 이미 적은 작성 부탁의 재시도 키. 없으면 null이다.
  requestedKey(owner: string): Answer<string | null>;
  // 그 참조가 변경과 이어도 되는 진단인가. 없는 것과 이을 수 없는 것을 가르지 않는다.
  linkable(diagnosisRef: string, now: number): Answer<boolean>;
  // 이미 적힌 작성 부탁의 저장한 글. 없거나 그 부탁의 글이 아니면 null이다.
  stored(record: WorkRecord, now: number): Answer<AuthorRequest | "expired" | null>;
  // 다른 작업자 실행이 자리를 쓰고 있는가.
  busy(): Answer<boolean>;
}

export const REVIEW_ROLE = "pr_review" satisfies Role;
export const REVIEW_PURPOSE = "review";
export interface ToolReviewPort {
  // 이 입력에서 새 리뷰를 시작해도 되는가.
  admit(owner: string): Answer<"allowed" | "origin_not_allowed" | "account_not_allowed">;
  // 끝난 작성 작업의 실행 ID와 저장한 부탁. 부탁을 읽을 수 없게 됐으면 null이다.
  source(author: WorkRecord, now: number): Answer<{ readonly runId: string; readonly request: AuthorRequest } | "expired" | null>;
  // 다른 작업자 실행이 자리를 쓰고 있는가.
  busy(): Answer<boolean>;
}

export interface ToolPullPort {
  // 이 입력에서 새 PR 리뷰를 시작해도 되는가.
  admit(owner: string): Answer<"allowed" | "origin_not_allowed" | "account_not_allowed">;
  // PR의 지금 커밋을 고정한 부탁이나, 현관이 고정하지 못한 까닭. pull_not_named는 관리자가 말한 PR이 아니라 현관에 묻지 않은 것이다.
  pin(repository: string, number: number): Answer<PullRequest | PullUnavailableReason | "pull_not_named">;
  // 이미 적힌 PR 리뷰 부탁의 저장한 글. 없거나 그 부탁의 글이 아니면 null이다.
  stored(record: WorkRecord, now: number): Answer<PullRequest | "expired" | null>;
  // 다른 작업자 실행이 자리를 쓰고 있는가.
  busy(): Answer<boolean>;
}

export const READER_ROLE = "isolated_reader" satisfies Role;
// 입력 하나에 읽기는 종류(PR, 이슈)마다 하나다(readKeyOf). 끝난 읽기를 다시 부탁하면 그 작업이 돌아온다: 한도에 걸린 계정을 또 부르거나, 마음에 드는 답이 나올 때까지
// 되풀이하지 않는다.
export const READER_PURPOSE = "read";
export interface ToolReaderPort {
  // 이 입력에서 작성을 이미 부탁했는가. 단계와 작성이 켜져 있는지를 보지 않는다.
  changeRequested(owner: string): Answer<boolean>;
  // 이 입력에서 새 읽기를 시작해도 되는가.
  admit(owner: string): Answer<"allowed" | "origin_not_allowed" | "account_not_allowed">;
  // 다른 작업자 실행이 자리를 쓰고 있는가.
  busy(): Answer<boolean>;
}

export interface ToolPorts {
  readonly ledger: ToolLedgerPort;
  readonly briefs: ToolBriefPort;
  readonly policy: ToolPolicyPort;
  readonly config: ToolConfig;
  // 없으면 작업자가 붙어 있는지 보지 않고 받는다.
  readonly workers?: ToolWorkersPort;
  // 없으면 작성 부탁을 받지 않는다: target은 모르는 칸이다.
  readonly author?: ToolAuthorPort;
  // 없으면 자체 리뷰의 부탁을 받지 않는다: 그 역할의 ref는 모르는 칸이다.
  readonly review?: ToolReviewPort;
  // 없으면 공개 PR 리뷰의 부탁을 받지 않는다: repository와 number는 모르는 칸이다. 자체 리뷰와 따로 켜진다.
  readonly pull?: ToolPullPort;
  // 없으면 격리 읽기의 부탁을 받지 않는다: 그 역할의 kind, number, question은 모르는 칸이다.
  readonly reader?: ToolReaderPort;
}

// ---- 꼴 ----

// uuid·sha256은 계약 v1과 장부, sourceRef는 장부의 원문 참조(<저장소 이름>/<UUID>)와 같은 꼴이다.
// 계약·장부의 공개 면이 내지 않아 여기 다시 두고, 같은지는 시험이 대조한다.
// purpose와 sessionId의 꼴은 설계에 없어 이 후보가 고른 것이다.
export const PATTERNS = {
  uuid: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  sha256: /^[0-9a-f]{64}$/,
  sourceRef: /^[a-z][a-z0-9-]{0,31}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  purpose: /^[a-z][a-z0-9_]{0,63}$/,
  sessionId: /^[A-Za-z0-9][A-Za-z0-9._:/@+=-]{0,199}$/,
} as const;

// 권한·자원·주체를 주장하는 칸의 이름. 엄격한 꼴 검사가 어차피 모르는 칸을 거절하지만, 이 이름은 깊이 MAX_DEPTH까지 먼저 찾아
// forbidden_field로 따로 거절한다(모델이 무엇을 시도했는지 구별해 남기기 위해). 한도를 먼저 만나면 malformed_argument다. 이름은 소문자로 바꾸고 -·_·공백을 지워 대조한다.
// 앞부분은 계약 v1의 FORBIDDEN_FIELD_NAMES와 같은 뜻의 이름이고, 뒤는 설계 §4 공통 줄(URL·경로·셸·PodSpec·모델명·계정명·승인)과
// 이 계약이 더한 것(PID·화면·목적지, 세션·소유자·호출 ID, 우선순위·예산·기한)이다.
const FORBIDDEN = new Set([
  "command", "commands", "cmd", "entrypoint", "shell", "exec", "script", "executable", "binary", "program", "bin",
  "image", "images", "imageref", "volume", "volumes", "mount", "mounts", "hostpath", "argv", "args", "arguments",
  "env", "envs", "environment", "envvars", "path", "paths", "file", "filepath", "filename", "cwd", "workdir", "dir", "directory",
  "url", "uri", "endpoint", "host", "podspec", "pod",
  "model", "modelname", "account", "accountname", "accounts", "credential", "credentials", "token", "apikey", "secret", "password", "authmethod",
  "pid", "pids", "process", "screen", "terminal", "pane", "tty",
  "approval", "approved", "approve", "approver", "destination", "dest", "channel", "recipient",
  "session", "sessionid", "sessiongeneration", "generation", "owner", "ownerid", "requestid", "callid", "caller", "principal", "executor", "executorid",
  "priority", "budget", "budgettokens", "tokens", "deadline", "deadlineat", "profile", "profilerevision", "policyrevision",
]);
const normalizeName = (name: string) => name.toLowerCase().replace(/[-_\s]/g, "");
const MAX_DEPTH = 16;

// 사람이 읽는 짧은 글. 제어 문자(줄바꿈·탭 제외)와 짝 없는 서로게이트, 빈 글을 받지 않는다(계약 v1 schema.ts의 text와 같은 규칙).
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\p{Zl}\p{Zp}\p{Bidi_Control}]/u;
const isText = (value: unknown, maxChars: number): value is string =>
  typeof value === "string" && value.isWellFormed() && value.trim().length > 0 && [...value].length <= maxChars && !CONTROL.test(value);

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};
const matches = (value: unknown, pattern: RegExp): value is string => typeof value === "string" && pattern.test(value);
const isGeneration = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

// ---- 거절의 모양 ----

// 두 표식은 private 칸으로 이름을 가진 타입이 된다. 빈 클래스면 어떤 객체든 그 타입으로 보여 좁히기가 깨진다.
class Refuse {
  private readonly mark = "refuse";
  constructor(
    readonly reason: ToolRefusal,
    readonly field: string | null = null,
    readonly ref: string | null = null,
  ) {}
}
// 포트가 모르거나 꼴이 틀린 값을 냈다.
class Unknown {
  private readonly mark = "unknown";
}

type Step<T> = T | Refuse | Unknown;
const stopped = (value: unknown): value is Refuse | Unknown => value instanceof Refuse || value instanceof Unknown;

// 포트 호출 하나. 던지거나 Answer 꼴이 아니면 모름이다.
function ask<T>(call: () => Answer<T>): Step<T> {
  try {
    const answer: unknown = call();
    if (isPlainObject(answer) && answer.known === true && Object.hasOwn(answer, "value")) return answer.value as T;
    return new Unknown();
  } catch {
    return new Unknown();
  }
}

// ---- 인자 ----

function findForbidden(value: unknown, path: string, depth: number): Step<null> {
  if (depth > MAX_DEPTH) return new Refuse("malformed_argument", path || null);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const hit = findForbidden(value[i], `${path}[${i}]`, depth + 1);
      if (hit !== null) return hit;
    }
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  for (const [key, inner] of Object.entries(value)) {
    const at = path === "" ? key : `${path}.${key}`;
    if (FORBIDDEN.has(normalizeName(key))) return new Refuse("forbidden_field", at);
    const hit = findForbidden(inner, at, depth + 1);
    if (hit !== null) return hit;
  }
  return null;
}

// 닫힌 객체: 모르는 칸은 거절하고, 정한 칸은 모두 있어야 한다.
function closed(value: unknown, keys: readonly string[], path: string): Step<Record<string, unknown>> {
  if (!isPlainObject(value)) return new Refuse("malformed_argument", path || null);
  for (const key of Object.keys(value)) if (!keys.includes(key)) return new Refuse("unknown_field", path === "" ? key : `${path}.${key}`);
  for (const key of keys) if (!Object.hasOwn(value, key)) return new Refuse("malformed_argument", path === "" ? key : `${path}.${key}`);
  return value;
}

// 역할이 같은 두 리뷰의 부탁 가운데 PR 리뷰의 꼴인가. 칸 하나만 있어도 그 꼴로 보고, 자체 리뷰의 칸이 섞였으면 모르는 칸으로 거절한다.
const asksPull = (args: Record<string, unknown>): boolean => args.role === REVIEW_ROLE && (Object.hasOwn(args, "repository") || Object.hasOwn(args, "number"));

function parseStart(args: unknown, ports: ToolPorts): Step<StartWorkerArgs | StartReviewArgs | StartPullReviewArgs | StartReadingArgs> {
  const briefMax = ports.config.purposeBriefMaxChars;
  const [authoring, reviewing] = [ports.author !== undefined, ports.review !== undefined];
  if (ports.reader !== undefined && isPlainObject(args) && args.role === READER_ROLE) {
    const named = Object.hasOwn(args, "kind");
    const top = closed(args, ["role", "target", ...(named ? ["kind"] : []), "number", "question"], "");
    if (stopped(top)) return top;
    const target = READ_TARGET_NAMES.find((name) => name === top.target);
    if (target === undefined) return new Refuse("target_not_allowed", "target");
    if (!Number.isSafeInteger(top.number) || (top.number as number) < 1) return new Refuse("malformed_argument", "number");
    const kind = named ? TARGET_KINDS.find((name) => name === top.kind) : "pull_request";
    if (kind === undefined) return new Refuse("malformed_argument", "kind");
    const question = QUESTIONS.find((name) => name === top.question);
    return question === undefined ? new Refuse("malformed_argument", "question") : { role: READER_ROLE, target, kind, number: top.number as number, question };
  }
  if (ports.pull !== undefined && isPlainObject(args) && asksPull(args)) {
    const top = closed(args, ["role", "repository", "number"], "");
    if (stopped(top)) return top;
    if (!matches(top.repository, BASE_REPOSITORY)) return new Refuse("malformed_argument", "repository");
    if (!Number.isSafeInteger(top.number) || (top.number as number) < 1) return new Refuse("malformed_argument", "number");
    return { role: REVIEW_ROLE, repository: top.repository, number: top.number as number };
  }
  if (reviewing && isPlainObject(args) && args.role === REVIEW_ROLE) {
    const top = closed(args, ["role", "ref"], "");
    if (stopped(top)) return top;
    return matches(top.ref, PATTERNS.uuid) ? { role: REVIEW_ROLE, ref: top.ref } : new Refuse("malformed_argument", "ref");
  }
  const author = authoring && isPlainObject(args) && args.role === AUTHOR_ROLE;
  const linking = author && Object.hasOwn(args, "diagnosis_ref");
  const top = closed(args, author ? ["role", "target", ...(linking ? ["diagnosis_ref"] : []), "task"] : ["role", "task"], "");
  if (stopped(top)) return top;
  const task = closed(top.task, ["purpose", "brief"], "task");
  if (stopped(task)) return task;
  if (!(ROLES as readonly unknown[]).includes(top.role)) return new Refuse("role_not_allowed", "role");
  if (!matches(task.purpose, PATTERNS.purpose)) return new Refuse("malformed_argument", "task.purpose");
  // 작성 부탁의 길이는 기준까지 붙인 글 전체의 바이트로 저장할 때 본다(too_large).
  if (!isText(task.brief, author ? Number.POSITIVE_INFINITY : briefMax)) return new Refuse("malformed_argument", "task.brief");
  const start = { role: top.role as Role, task: { purpose: task.purpose, brief: task.brief } };
  if (!author) return start;
  if (typeof top.target !== "string") return new Refuse("malformed_argument", "target");
  const target = TARGET_NAMES.find((name) => name === top.target);
  return target === undefined ? new Refuse("target_not_allowed", "target") : { ...start, target, ...(linking ? { diagnosisRef: matches(top.diagnosis_ref, PATTERNS.uuid) ? top.diagnosis_ref : null } : {}) };
}

function parseRef(args: unknown): Step<RunRefArgs> {
  const top = closed(args, ["ref"], "");
  if (stopped(top)) return top;
  if (!matches(top.ref, PATTERNS.uuid)) return new Refuse("malformed_argument", "ref");
  return { ref: top.ref };
}

// ---- 문맥과 포트의 값 ----

function validContext(ctx: unknown, config: unknown): boolean {
  if (!isPlainObject(ctx) || !isPlainObject(ctx.session) || !isPlainObject(ctx.stop)) return false;
  if (!matches(ctx.session.id, PATTERNS.sessionId) || !isGeneration(ctx.session.generation)) return false;
  if (!matches(ctx.requestId, PATTERNS.uuid) || !matches(ctx.callId, PATTERNS.uuid)) return false;
  if (typeof ctx.now !== "number" || !Number.isFinite(ctx.now)) return false;
  if (ctx.stop.known === true ? typeof ctx.stop.stopped !== "boolean" : ctx.stop.known !== false) return false;
  return isPlainObject(config) && Number.isSafeInteger(config.purposeBriefMaxChars) && (config.purposeBriefMaxChars as number) > 0;
}

const isPhase = (value: unknown): value is Phase => (PHASES as readonly unknown[]).includes(value);

function validRecord(value: unknown): value is WorkRecord {
  if (!isPlainObject(value) || !isPlainObject(value.content)) return false;
  const c = value.content;
  return (
    matches(value.ref, PATTERNS.uuid) &&
    typeof value.owner === "string" &&
    typeof value.retryKey === "string" &&
    isPhase(value.phase) &&
    (ROLES as readonly unknown[]).includes(c.role) &&
    typeof c.purpose === "string" &&
    typeof c.sourceRef === "string" &&
    typeof c.inputDigest === "string"
  );
}

const sameContent = (a: StartContent, b: StartContent) => a.role === b.role && a.purpose === b.purpose && a.sourceRef === b.sourceRef && a.inputDigest === b.inputDigest;

// 재시도 키는 논리 요청과 목적 분류로만 만든다. 호출 ID와 세션은 넣지 않는다: 세션이 교체된 뒤의 같은 부탁도 같은 키여야 한다.
const retryKeyOf = (requestId: string, purpose: string) => `start_worker:${requestId}:${purpose}`;

// 읽기의 키. 종류가 다른 두 읽기는 다른 부탁이고, 결과를 읽을 때 부탁한 종류도 이 키에서 안다(readKindOf).
// 함정: PR의 키에는 종류를 붙이지 않는다. 이슈를 모르던 감독이 적은 줄과 달라지면 올린 직후의 재전송이 새 읽기가 된다.
export const readKeyOf = (requestId: string, kind: TargetKind) => `${retryKeyOf(requestId, READER_PURPOSE)}${kind === "pull_request" ? "" : `:${kind}`}`;
// 그 부탁이 이 요청의 읽기이면 부탁한 종류, 아니면 null이다.
export const readKindOf = ({ owner, retryKey, role }: { readonly owner: string; readonly retryKey: string; readonly role: string }): TargetKind | null =>
  role === READER_ROLE ? (TARGET_KINDS.find((kind) => retryKey === readKeyOf(owner, kind)) ?? null) : null;

// 그 입력에서 이 역할과 함께 부탁할 수 없는 역할을 이미 부탁했으면 거절이다. 마지막에 막는 것은 장부의 기록이고(StartWrite), 여기서는 기준을 묻거나 글을
// 저장하기 전에 답한다. 읽기를 끈 감독도 앞선 읽기를 본다: 끄기 전에 적힌 읽기의 결과가 본체의 문맥에 있을 수 있다. 작성을 끈 감독도 앞선 작성을 보므로 그 조회는 읽기 포트에 있다.
const EXCLUDED_AS = { [AUTHOR_ROLE]: "reading_requested", [READER_ROLE]: "change_requested" } as const satisfies { readonly [R in keyof typeof EXCLUDED_ROLE]?: ToolRefusal };
function excludedByReading(ctx: ToolCallContext, ports: ToolPorts): Refuse | Unknown | null {
  for (const kind of TARGET_KINDS) {
    const other = ask(() => ports.ledger.findByRetryKey({ owner: ctx.requestId, retryKey: readKeyOf(ctx.requestId, kind) }));
    if (stopped(other)) return other;
    if (other === null) continue;
    if (!validRecord(other) || other.owner !== ctx.requestId) return new Unknown();
    if (other.content.role === EXCLUDED_ROLE[AUTHOR_ROLE]) return new Refuse(EXCLUDED_AS[AUTHOR_ROLE]);
  }
  return null;
}
function excludedByChange(ctx: ToolCallContext, reader: ToolReaderPort): Refuse | Unknown | null {
  const requested = ask(() => reader.changeRequested(ctx.requestId));
  if (stopped(requested)) return requested;
  if (typeof requested !== "boolean") return new Unknown();
  return requested ? new Refuse(EXCLUDED_AS[READER_ROLE]) : null;
}

// 자체 리뷰의 키. 장부에서 리뷰와 그 리뷰가 본 작성 실행을 잇는 것은 이 키 하나다: 부탁 줄의 키는 적은 뒤 바뀌지도 지워지지도 않는다.
// 함정: 꼴을 바꾸면 이미 적힌 리뷰의 관계를 읽지 못한다(reviewedRunOf).
export const REVIEW_ATTEMPTS_MAX = 3;
export const reviewKeyOf = (requestId: string, authorRunId: string, attempt: number) => `${retryKeyOf(requestId, REVIEW_PURPOSE)}:${authorRunId}:${attempt}`;
// 그 부탁이 이 요청의 리뷰이면 본 작성 실행의 ID, 아니면 null이다.
export function reviewedRunOf({ owner, retryKey, role }: { readonly owner: string; readonly retryKey: string; readonly role: string }): string | null {
  const [runId = "", attempt] = retryKey.split(":").slice(3);
  return role === REVIEW_ROLE && PATTERNS.uuid.test(runId) && retryKey === reviewKeyOf(owner, runId, Number(attempt)) ? runId : null;
}

// 이미 있는 줄을 이 요청의 같은 부탁으로 받아도 되는가. 소유자를 내용보다 먼저 본다.
// 남의 줄은 포트가 전제를 어긴 것이다. retry_conflict로 답하면 빈 키의 새 접수(ok)와 구별돼 그 키에 줄이 있다는 것이 드러나므로 unknown이다.
function acceptExisting(record: unknown, ctx: ToolCallContext, key: string, content: StartContent): Step<WorkRecord> {
  if (!isPlainObject(record)) return new Unknown();
  if (record.owner !== ctx.requestId) return new Unknown();
  if (!validRecord(record)) return new Unknown();
  if (record.retryKey !== key) return new Refuse("retry_conflict");
  if (!sameContent(record.content, content)) return new Refuse("retry_conflict", null, record.ref);
  return record;
}

// 소유자가 이 요청인 줄만 받는다. 없는 줄과 남의 줄은 같은 거절이다.
function ownedWork(ports: ToolPorts, ctx: ToolCallContext, ref: string): Step<WorkRecord> {
  const record = ask(() => ports.ledger.readOwnedWork({ owner: ctx.requestId, ref }));
  if (stopped(record)) return record;
  if (record === null) return new Refuse("not_found");
  if (!isPlainObject(record)) return new Unknown();
  // 식별 칸이 없으면 남의 줄인지 가릴 수 없다. not_found로 바꾸지 않는다.
  if (typeof record.owner !== "string" || typeof record.ref !== "string") return new Unknown();
  if (record.owner !== ctx.requestId || record.ref !== ref) return new Refuse("not_found");
  if (!validRecord(record)) return new Unknown();
  return record;
}

// ---- 처리기 ----

// 질문을 저장하고, 저장한 자리가 앞서 계산한 자리와 같은지 본다. 다르면 장부의 내용과 저장한 글이 갈라진다.
// 돌려주는 것은 이번 저장을 되돌리는 함수다. 지우지 못한 파일은 정리가 기한에 지우므로 실패를 답에 싣지 않는다.
function storeBrief(ports: ToolPorts, query: BriefQuery, now: number, place: BriefPlace): Step<() => void> {
  const written: unknown = ask(() => ports.briefs.store({ ...query, now }));
  if (stopped(written)) return written;
  if (!isPlainObject(written)) return new Unknown();
  if (written.ok === false) {
    if (written.reason === "too_large") return new Refuse("malformed_argument", "task.brief");
    if (written.reason === "expired") return new Refuse("input_closed");
    return new Unknown();
  }
  if (written.ok !== true || written.sourceRef !== place.sourceRef || written.inputDigest !== place.inputDigest) return new Unknown();
  const { discard } = written;
  return () => {
    try {
      if (typeof discard === "function") discard();
    } catch {
      // 위의 이유로 삼킨다.
    }
  };
}

// 저장하고 장부에 고정할 작성 부탁의 키와 글. 이미 맡긴 같은 부탁이면 그때의 키와 글을 그대로 낸다: 기준을 새로 읽으면 그사이 커밋이 늘었을 때 같은
// 부탁이 retry_conflict가 되고, 진단을 다시 판정하면 그사이 이을 수 없게 됐을 때 같은 부탁이 다른 키가 된다.
function authorBrief(target: TargetName, request: string, diagnosisRef: string | null | undefined, plain: string, ctx: ToolCallContext, ports: ToolPorts, author: ToolAuthorPort): Step<{ readonly key: string; readonly brief: string }> {
  const { repository, id } = TARGETS[target];
  const requested = ask(() => author.requestedKey(ctx.requestId));
  if (stopped(requested)) return requested;
  const key = requested ?? plain;
  const existing = ask(() => ports.ledger.findByRetryKey({ owner: ctx.requestId, retryKey: key }));
  if (stopped(existing)) return existing;
  if (existing !== null) {
    if (!validRecord(existing) || existing.owner !== ctx.requestId) return new Unknown();
    const { ref } = existing;
    if (existing.content.role !== AUTHOR_ROLE) return new Refuse("retry_conflict", null, ref);
    const stored = ask(() => author.stored(existing, ctx.now));
    if (stopped(stored)) return stored;
    if (stored === "expired") return new Refuse("input_closed", null, ref);
    if (stored === null) return new Refuse("input_not_fixed", "task.brief", ref);
    if (stored.repository !== repository || stored.request !== request) return new Refuse("retry_conflict", null, ref);
    const brief = requestText(stored);
    return brief === null ? new Unknown() : { key, brief };
  }
  const excluded = excludedByReading(ctx, ports);
  if (excluded !== null) return excluded;
  const admitted = ask(() => author.admit(ctx.requestId));
  if (stopped(admitted)) return admitted;
  if (admitted === "origin_not_allowed" || admitted === "account_not_allowed") return new Refuse(admitted);
  if (admitted !== "allowed") return new Unknown();
  const base = ask(() => author.base(repository));
  if (stopped(base)) return base;
  if (base === null) return new Refuse("base_unavailable");
  // 다른 저장소의 답이거나 이름은 같고 번호가 다른 저장소다(지우고 새로 만들었거나 옮긴 것). 그 기준으로 고치지 않는다.
  if (base.repository !== repository || base.repositoryId !== id) return new Refuse("base_unavailable");
  const brief = requestText({ repository, base_commit: base.commit, base_tree: base.tree, request, ...(author.cardPaths === true ? { card_paths: "on" } : {}) });
  if (brief === null) return new Unknown();
  if (typeof diagnosisRef !== "string") return { key: changeKeyOf(plain, { kind: diagnosisRef === undefined ? "unstated" : "unlinked" }), brief };
  const linkable = ask(() => author.linkable(diagnosisRef, ctx.now));
  if (stopped(linkable)) return linkable;
  return { key: changeKeyOf(plain, linkable === true ? { kind: "linked", diagnosisRef } : { kind: "unlinked" }), brief };
}

// 저장하고 장부에 고정할 리뷰 부탁의 키와 글. 이미 맡긴 리뷰가 있으면 그 리뷰의 것이라 같은 작업을 돌려주게 된다. 시작하지 않은 것이 확실한 리뷰(not_started)만
// 다음 번호의 새 부탁이 된다: 한 번 돈 리뷰를 다시 부르면 한도에 걸린 계정을 또 부르거나, 마음에 드는 판정이 나올 때까지 되풀이할 수 있다.
// 함정: 시작 영수증도 결과도 없이 finalized인 실행은 뜨지 못한 것이 아니다. 띄운 뒤 영수증을 적기 전에 파드가 바뀌어도 같은 줄이 남는다.
function reviewBrief(ref: string, ctx: ToolCallContext, ports: ToolPorts, review: ToolReviewPort): Step<{ readonly key: string; readonly brief: string }> {
  const author = ownedWork(ports, ctx, ref);
  if (stopped(author)) return author;
  if (author.content.role !== AUTHOR_ROLE || author.phase === "not_started" || author.phase === "failed_stopped") return new Refuse("change_not_passed", "ref");
  if (author.phase !== "finalized") return new Refuse("result_not_ready", "ref");
  // 본체에 "검증을 지난 변경"이라고 답하는 그 읽기다.
  const view = ask(() => ports.ledger.readResult(ref, { owner: ctx.requestId, now: ctx.now }));
  if (stopped(view)) return view;
  if (!isPlainObject(view) || view.state !== "settled") return new Unknown();
  if (view.valid !== true) return new Refuse("input_closed");
  const change = view.checksPassed === true ? view.change : undefined;
  if (change?.state === "bundle_lost") return new Refuse("bundle_lost", "ref");
  if (change?.state !== "changed") return new Refuse("change_not_passed", "ref");
  const source = ask(() => review.source(author, ctx.now));
  if (stopped(source)) return source;
  if (source === "expired") return new Refuse("input_closed");
  if (source === null) return new Refuse("input_not_fixed", "ref");
  const written = reviewRequestText({ ...source.request, bundle_digest: change.bundle_digest });
  if (!written.ok) return written.reason === "secret_in_request" ? new Refuse("secret_in_request", "ref") : new Unknown();
  const brief = written.text;

  let last: string | null = null;
  for (let attempt = 1; attempt <= REVIEW_ATTEMPTS_MAX; attempt += 1) {
    const key = reviewKeyOf(ctx.requestId, source.runId, attempt);
    const existing = ask(() => ports.ledger.findByRetryKey({ owner: ctx.requestId, retryKey: key }));
    if (stopped(existing)) return existing;
    if (existing === null) {
      const admitted = ask(() => review.admit(ctx.requestId));
      if (stopped(admitted)) return admitted;
      if (admitted === "origin_not_allowed" || admitted === "account_not_allowed") return new Refuse(admitted);
      return admitted === "allowed" ? { key, brief } : new Unknown();
    }
    if (!validRecord(existing) || existing.owner !== ctx.requestId) return new Unknown();
    if (existing.phase !== "not_started") return { key, brief };
    last = existing.ref;
  }
  return new Refuse("review_attempts_exhausted", null, last);
}

// 저장하고 장부에 고정할 PR 리뷰 부탁의 글. 이미 맡긴 같은 부탁이면 그때의 글을 그대로 낸다: 현관에 다시 물으면 그사이 커밋이 늘었을 때 같은
// 부탁이 retry_conflict가 된다.
function pullBrief({ repository, number }: StartPullReviewArgs, key: string, ctx: ToolCallContext, ports: ToolPorts, pull: ToolPullPort): Step<string> {
  const existing = ask(() => ports.ledger.findByRetryKey({ owner: ctx.requestId, retryKey: key }));
  if (stopped(existing)) return existing;
  if (existing !== null) {
    if (!validRecord(existing) || existing.owner !== ctx.requestId) return new Unknown();
    const { ref } = existing;
    if (existing.content.role !== REVIEW_ROLE) return new Refuse("retry_conflict", null, ref);
    const stored = ask(() => pull.stored(existing, ctx.now));
    if (stopped(stored)) return stored;
    if (stored === "expired") return new Refuse("input_closed", null, ref);
    if (stored === null) return new Refuse("input_not_fixed", null, ref);
    if (stored.repository !== repository || stored.number !== number) return new Refuse("retry_conflict", null, ref);
    return pullRequestText(stored) ?? new Unknown();
  }
  const admitted = ask(() => pull.admit(ctx.requestId));
  if (stopped(admitted)) return admitted;
  if (admitted === "origin_not_allowed" || admitted === "account_not_allowed") return new Refuse(admitted);
  if (admitted !== "allowed") return new Unknown();
  const pinned = ask(() => pull.pin(repository, number));
  if (stopped(pinned)) return pinned;
  if (typeof pinned === "string") return pinned === "pull_not_named" || PULL_UNAVAILABLE_REASONS.includes(pinned) ? new Refuse(pinned) : new Unknown();
  // 다른 저장소나 다른 번호의 답으로 리뷰하지 않는다.
  if (pinned.repository !== repository || pinned.number !== number) return new Unknown();
  return pullRequestText(pinned) ?? new Unknown();
}

// 다른 작업자를 기다리는 작성, 자체 리뷰, 공개 PR 리뷰, 격리 읽기 작업이면 그 까닭. 자리를 읽지 못하면 칸을 싣지 않는다: 단계는 아는 값이라 답 전체를 모름으로 바꾸지 않는다.
function waitingOf(record: WorkRecord, ports: ToolPorts): AuthorWaiting {
  const { role, purpose } = record.content;
  const port = role === AUTHOR_ROLE ? ports.author : role === REVIEW_ROLE ? (purpose === PULL_PURPOSE ? ports.pull : ports.review) : role === READER_ROLE ? ports.reader : undefined;
  if (port === undefined || (record.phase !== "waiting_assignment" && record.phase !== "queued")) return {};
  return ask(() => port.busy()) === true ? { waiting: "another_worker" } : {};
}

function startWorker(args: StartWorkerArgs, ctx: ToolCallContext, ports: ToolPorts): Step<ToolAnswer> {
  let verdict: unknown;
  try {
    verdict = ports.policy.judge(args.role, args.task.purpose);
  } catch {
    return new Unknown();
  }
  if (verdict === "role_not_allowed") return new Refuse("role_not_allowed", "role");
  if (verdict === "purpose_not_allowed") return new Refuse("purpose_not_allowed", "task.purpose");
  if (verdict !== "allowed") return new Unknown();

  const plain = retryKeyOf(ctx.requestId, args.task.purpose);
  const { target, diagnosisRef } = args;
  const asked = target === undefined || ports.author === undefined ? { key: plain, brief: args.task.brief } : authorBrief(target, args.task.brief, diagnosisRef, plain, ctx, ports, ports.author);
  if (stopped(asked)) return asked;
  const answer = recordWork({ role: args.role, purpose: args.task.purpose, ...asked }, ctx, ports);
  if (diagnosisRef === undefined || stopped(answer) || answer.outcome !== "ok" || answer.tool !== "start_worker") return answer;
  const basis = changeBasisOf(asked.key);
  return { ...answer, diagnosis_link: basis.kind === "linked" && basis.diagnosisRef === diagnosisRef ? "linked" : "not_linked" };
}

function startReview({ ref }: StartReviewArgs, ctx: ToolCallContext, ports: ToolPorts, review: ToolReviewPort): Step<ToolAnswer> {
  const asked = reviewBrief(ref, ctx, ports, review);
  return stopped(asked) ? asked : recordWork({ role: REVIEW_ROLE, purpose: REVIEW_PURPOSE, ...asked }, ctx, ports);
}

function startPullReview(args: StartPullReviewArgs, ctx: ToolCallContext, ports: ToolPorts, pull: ToolPullPort): Step<ToolAnswer> {
  const key = retryKeyOf(ctx.requestId, PULL_PURPOSE);
  const brief = pullBrief(args, key, ctx, ports, pull);
  return stopped(brief) ? brief : recordWork({ role: REVIEW_ROLE, purpose: PULL_PURPOSE, key, brief }, ctx, ports);
}

// 이미 적힌 부탁이면 접수의 판단을 다시 하지 않는다. 같은 종류의 다른 것을 읽자는 둘째 부탁은 recordWork가 retry_conflict로 답한다.
function startReading({ target, kind, number, question }: StartReadingArgs, ctx: ToolCallContext, ports: ToolPorts, reader: ToolReaderPort): Step<ToolAnswer> {
  const bytes = requestBytes({ question, target: { kind, repository: target, number } });
  if (bytes === null) return new Unknown();
  const key = readKeyOf(ctx.requestId, kind);
  const existing = ask(() => ports.ledger.findByRetryKey({ owner: ctx.requestId, retryKey: key }));
  if (stopped(existing)) return existing;
  if (existing === null) {
    const excluded = excludedByChange(ctx, reader);
    if (excluded !== null) return excluded;
    const admitted = ask(() => reader.admit(ctx.requestId));
    if (stopped(admitted)) return admitted;
    if (admitted === "origin_not_allowed" || admitted === "account_not_allowed") return new Refuse(admitted);
    if (admitted !== "allowed") return new Unknown();
  }
  return recordWork({ role: READER_ROLE, purpose: READER_PURPOSE, key, brief: new TextDecoder().decode(bytes) }, ctx, ports);
}

// 부탁의 글을 저장하고 장부에 적는다. 이미 적힌 같은 부탁이면 그 줄을 돌려준다.
function recordWork({ role, purpose, key, brief }: { readonly role: Role; readonly purpose: string; readonly key: string; readonly brief: string }, ctx: ToolCallContext, ports: ToolPorts): Step<ToolAnswer> {
  // 순서가 뜻이다. 장부의 같은 키를 먼저 봐야 이미 다른 질문이 적힌 키의 질문을 저장하지 않고, 질문을 저장한 뒤에 장부에 적어야 장부가
  // 없는 글을 가리키지 않는다. 저장한 뒤 장부에 적혔는지 모르는 질문은 같은 질문을 다시 부탁하면 그대로 쓰이고, 아니면 기한 뒤 정리된다.
  const query: BriefQuery = { owner: ctx.requestId, retryKey: key, brief };
  const place = ask(() => ports.briefs.place(query));
  if (stopped(place)) return place;
  if (!isPlainObject(place) || !matches(place.sourceRef, PATTERNS.sourceRef) || !matches(place.inputDigest, PATTERNS.sha256)) return new Unknown();
  const content: StartContent = { role, purpose, sourceRef: place.sourceRef, inputDigest: place.inputDigest };

  const existing = ask(() => ports.ledger.findByRetryKey({ owner: ctx.requestId, retryKey: key }));
  if (stopped(existing)) return existing;
  let record: Step<WorkRecord> | null = null;
  let discard = () => {};
  if (existing !== null) {
    record = acceptExisting(existing, ctx, key, content);
    if (stopped(record)) return record;
  }
  const attached: unknown = ports.workers === undefined ? "matched" : ask(() => ports.workers!.attached(role));
  if (stopped(attached)) return attached;
  if (!(ATTACHED_WORKERS as readonly unknown[]).includes(attached)) return new Unknown();
  if (record === null) {
    // 질문을 저장하기 전에 거절한다: 장부의 대기 줄도 보관소의 질문도 남기지 않는다. profile_mismatch는 거절하지 않는다: 프로필을 올리는
    // 중이면 맞는 작업자가 다시 붙어 스스로 풀린다.
    if (attached === "policy_mismatch") return new Refuse("executor_policy_mismatch");
    const kept = storeBrief(ports, query, ctx.now, content);
    if (stopped(kept)) return kept;
    discard = kept;
  }

  // 이미 적힌 부탁도 다시 본다: 저장한 질문이 바뀌었거나 사라졌으면 그 부탁은 부탁한 질문으로 돌 수 없다.
  const pinned = ask(() => ports.ledger.inputPinned({ owner: ctx.requestId, sourceRef: content.sourceRef, inputDigest: content.inputDigest, now: ctx.now }));
  if (stopped(pinned)) return pinned;
  if (pinned === "expired") return new Refuse("input_closed", null, record?.ref ?? null);
  if (pinned !== true) return pinned === false ? new Refuse("input_not_fixed", "task.brief") : new Unknown();

  if (record === null) {
    const written = ask(() => ports.ledger.recordStart({ retryKey: key, owner: ctx.requestId, content, sessionId: ctx.session.id, callId: ctx.callId, now: ctx.now }));
    if (stopped(written)) return written;
    if (!isPlainObject(written)) return new Unknown();
    if (written.ok === false) {
      const excluded = written.reason === "excluded_by_request" && (role === AUTHOR_ROLE || role === READER_ROLE) ? EXCLUDED_AS[role] : null;
      if (written.reason !== "stopped" && written.reason !== "intake_closed" && excluded === null) return new Unknown();
      // 적히지 않은 것이 확실할 때만 되돌린다. 모름이면 장부의 줄이 이 질문을 가리킬 수 있다.
      discard();
      return new Refuse(excluded ?? (written.reason as "stopped" | "intake_closed"));
    }
    if (written.ok !== true) return new Unknown();
    // 읽기와 쓰기 사이에 같은 키가 생겼을 수 있다. 쓰기가 돌려준 줄도 같은 대조를 거친다.
    record = acceptExisting(written.record, ctx, key, content);
    // 충돌이면 이 부탁은 적히지 않았다. 같은 질문을 다른 역할로 부탁한 앞 줄은 이 파일을 가리키므로 그때는 지우지 않는다.
    if (record instanceof Refuse && (written.record as WorkRecord).content.sourceRef !== content.sourceRef) discard();
  }
  if (stopped(record)) return record;
  const waits = attached !== "matched" && record.phase === "waiting_assignment" ? { workers: attached as Exclude<AttachedWorkers, "matched"> } : {};
  return { outcome: "ok", tool: "start_worker", ref: record.ref, phase: record.phase, ...waits, ...waitingOf(record, ports) };
}

function workerStatus(args: RunRefArgs, ctx: ToolCallContext, ports: ToolPorts): Step<ToolAnswer> {
  const record = ownedWork(ports, ctx, args.ref);
  if (stopped(record)) return record;
  return { outcome: "ok", tool: "worker_status", ref: record.ref, phase: record.phase, ...waitingOf(record, ports) };
}

function workerResult(args: RunRefArgs, ctx: ToolCallContext, ports: ToolPorts): Step<ToolAnswer> {
  const record = ownedWork(ports, ctx, args.ref);
  if (stopped(record)) return record;
  const view = ask(() => ports.ledger.readResult(record.ref, { owner: ctx.requestId, now: ctx.now }));
  if (stopped(view)) return view;
  if (!isPlainObject(view)) return new Unknown();
  if (view.state === "none") return new Refuse("result_not_ready");
  if (view.state !== "settled") return new Unknown();
  const { checksPassed, valid, cleanupPending, result } = view;
  if (typeof checksPassed !== "boolean" || typeof valid !== "boolean" || typeof cleanupPending !== "boolean") return new Unknown();
  if (!checksPassed) return new Refuse("result_check_failed");
  if (!valid) return new Refuse("result_expired");
  if (cleanupPending) return new Refuse("result_cleanup_pending");
  if (record.content.role === AUTHOR_ROLE) {
    // 역할이 쓴 요약과 항목은 견주지 않은 주장이라 읽은 상태만 준다. 예외는 change의 author_notes 하나다: 비밀 검사를 마쳤고 확인하지 않은 설명이라고
    // 표시한 칸이며 OLIVE_CHANGE_NOTES를 켠 감독에만 있다. 작성 접수를 끈 감독도 같다: 앞서 맡긴 작업의 결과를 물을 수 있다.
    const change: unknown = view.change;
    if (!isPlainObject(change) || typeof change.state !== "string") return new Unknown();
    return { outcome: "ok", tool: "worker_result", ref: record.ref, change: change as AuthorChange };
  }
  if (record.content.role === REVIEW_ROLE && record.content.purpose === PULL_PURPOSE) {
    // 남의 코드를 읽은 모델의 글이라, 읽은 상태가 없으면 역할의 요약으로 대신하지 않는다.
    const review: unknown = view.pullReview;
    if (!isPlainObject(review) || typeof review.state !== "string") return new Unknown();
    return { outcome: "ok", tool: "worker_result", ref: record.ref, pull_review: review as PullReviewOutcome };
  }
  if (record.content.role === REVIEW_ROLE) {
    // 위와 같다. 리뷰어가 통과라고 적은 말이 아니라 영수증과 묶음을 견준 것을 준다.
    const review: unknown = view.review;
    if (!isPlainObject(review) || typeof review.state !== "string") return new Unknown();
    return { outcome: "ok", tool: "worker_result", ref: record.ref, review: review as ReviewOutcome };
  }
  if (record.content.role === READER_ROLE) {
    // 읽은 상태가 없으면 역할의 요약으로 대신하지 않는다: 남의 글을 읽은 말이 진단의 결과와 같은 칸으로 나간다.
    const reading: unknown = view.reading;
    if (!isPlainObject(reading) || typeof reading.state !== "string") return new Unknown();
    return { outcome: "ok", tool: "worker_result", ref: record.ref, reading: reading as unknown as Reading };
  }
  const summary = publicResult(result);
  if (summary === null) return new Unknown();
  return { outcome: "ok", tool: "worker_result", ref: record.ref, result: summary };
}

// 계약 v1 결과 꼴의 값 집합. Record라 계약(Result)이 값을 더하거나 빼면 타입 검사가 여기서 실패한다.
const RESULT_OUTCOMES: Record<Result["outcome"], true> = { completed: true, needs_input: true, failed: true };
const ITEM_KINDS: Record<Result["items"][number]["kind"], true> = { finding: true, next_step: true, risk: true, question: true };
const REF_KINDS: Record<Result["refs"][number]["kind"], true> = { artifact: true, commit: true, pull_request: true, path: true };
const isKeyOf = (set: Readonly<Record<string, true>>, value: unknown): boolean => typeof value === "string" && Object.hasOwn(set, value);
// 계약의 refs[].ref 꼴. 계약이 이 패턴을 내보내지 않아 사본이다: tools.test.ts "결과 꼴 검사는 계약의 parseResult와 같은 값을 받는다"가 대조한다.
export const RESULT_REF = /^[\x21-\x7e]{1,256}$/;
const hasExactly = (value: Record<string, unknown>, keys: readonly string[]) => {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
};

// 계약 v1 결과 꼴(src/contract/v1/result.ts)의 칸·값을 다시 확인하고 공개 칸만 새로 만든다. 맞지 않으면 null.
// 어느 깊이든 계약 밖의 칸이 있으면 결과 전체를 버린다: 그런 칸이 있다는 것은 결과 쪽 검사가 덜 됐다는 뜻이다.
// 전체 바이트 상한과 내용의 검증은 결과 쪽(S6) 몫이다.
export function publicResult(value: unknown): ResultSummary | null {
  if (!isPlainObject(value) || !hasExactly(value, ["role", "outcome", "summary", "items", "refs"])) return null;
  if (!(ROLES as readonly unknown[]).includes(value.role) || !isKeyOf(RESULT_OUTCOMES, value.outcome)) return null;
  if (!isText(value.summary, limits.RESULT_SUMMARY_MAX_CHARS)) return null;
  const { items, refs } = value;
  if (!Array.isArray(items) || items.length > limits.RESULT_MAX_ITEMS) return null;
  if (!Array.isArray(refs) || refs.length > limits.RESULT_MAX_REFS) return null;
  const outItems: Result["items"][number][] = [];
  for (const item of items) {
    if (!isPlainObject(item) || !hasExactly(item, ["kind", "text"])) return null;
    if (!isKeyOf(ITEM_KINDS, item.kind) || !isText(item.text, limits.RESULT_ITEM_MAX_CHARS)) return null;
    outItems.push({ kind: item.kind as Result["items"][number]["kind"], text: item.text });
  }
  const outRefs: Result["refs"][number][] = [];
  for (const ref of refs) {
    if (!isPlainObject(ref) || !hasExactly(ref, ["kind", "ref", "digest"])) return null;
    if (!isKeyOf(REF_KINDS, ref.kind) || !matches(ref.ref, RESULT_REF)) return null;
    if (ref.digest !== null && !matches(ref.digest, PATTERNS.sha256)) return null;
    if (ref.kind === "artifact" && ref.digest === null) return null;
    outRefs.push({ kind: ref.kind as Result["refs"][number]["kind"], ref: ref.ref, digest: ref.digest });
  }
  return { outcome: value.outcome as Result["outcome"], summary: value.summary, items: outItems, refs: outRefs };
}

function cancelWorker(args: RunRefArgs, ctx: ToolCallContext, ports: ToolPorts): Step<ToolAnswer> {
  const record = ownedWork(ports, ctx, args.ref);
  if (stopped(record)) return record;
  const written = ask(() => ports.ledger.requestCancel({ ref: record.ref, owner: ctx.requestId, sessionId: ctx.session.id, callId: ctx.callId, now: ctx.now }));
  if (stopped(written)) return written;
  if (!isPlainObject(written)) return new Unknown();
  if (written.ok === false) return written.reason === "already_ended" ? new Refuse("already_ended") : new Unknown();
  if (written.ok !== true || !isPhase(written.phase)) return new Unknown();
  return { outcome: "ok", tool: "cancel_worker", ref: record.ref, cancel: "accepted", phase: written.phase };
}

// 도구 하나의 호출. 순서: 문맥 → 정지 → 인자 → 살아 있는 세션 → 도구별 판단.
// 정지는 문맥만으로 거절해 포트를 하나도 부르지 않는다. 설계는 정지 중 모든 새 호출을 거절하고(supervisor.md §4 공통),
// 교체할 때 옛 세션의 호출권을 거둔다(§6의 3). 그래서 읽기와 취소도 정지·폐기 세션에서는 거절한다.
export function handleToolCall(tool: string, args: unknown, ctx: ToolCallContext, ports: ToolPorts): ToolAnswer {
  const answer = run(tool, args, ctx, ports);
  if (answer instanceof Refuse) return { outcome: "refused", tool, reason: answer.reason, field: answer.field, ...(answer.ref === null ? {} : { ref: answer.ref }) };
  if (answer instanceof Unknown) return { outcome: "unknown", tool };
  return answer;
}

function run(tool: string, args: unknown, ctx: ToolCallContext, ports: ToolPorts): Step<ToolAnswer> {
  if (!(TOOL_NAMES as readonly string[]).includes(tool)) return new Refuse("unknown_tool");
  if (!validContext(ctx, ports?.config)) return new Refuse("context_invalid");
  if (!ctx.stop.known) return new Refuse("stop_unknown");
  if (ctx.stop.stopped) return new Refuse("stopped");

  const forbidden = findForbidden(args, "", 0);
  if (forbidden !== null) return forbidden;
  const parsed = tool === "start_worker" ? parseStart(args, ports) : parseRef(args);
  if (stopped(parsed)) return parsed;

  const live = ask(() => ports.ledger.liveSession());
  if (stopped(live)) return live;
  if (live === null) return new Refuse("session_retired");
  if (!isPlainObject(live) || typeof live.id !== "string" || !isGeneration(live.generation)) return new Unknown();
  if (live.id !== ctx.session.id || live.generation !== ctx.session.generation) return new Refuse("session_retired");

  switch (tool as ToolName) {
    case "start_worker":
      // 꼴은 parseStart가 가른다. ref는 자체 리뷰, repository는 공개 PR 리뷰, question은 격리 읽기의 부탁에만 있다.
      if ("repository" in parsed && ports.pull !== undefined) return startPullReview(parsed, ctx, ports, ports.pull);
      if ("question" in parsed && ports.reader !== undefined) return startReading(parsed as StartReadingArgs, ctx, ports, ports.reader);
      return "ref" in parsed && ports.review !== undefined ? startReview(parsed as StartReviewArgs, ctx, ports, ports.review) : startWorker(parsed as StartWorkerArgs, ctx, ports);
    case "worker_status":
      return workerStatus(parsed as RunRefArgs, ctx, ports);
    case "worker_result":
      return workerResult(parsed as RunRefArgs, ctx, ports);
    case "cancel_worker":
      return cancelWorker(parsed as RunRefArgs, ctx, ports);
  }
}
