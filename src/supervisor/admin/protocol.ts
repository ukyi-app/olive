// 감독 관리 통로의 말(D-60·D-101). 관리 진입점(src/main/admin.ts)이 감독 컨테이너 안의 경로 유닉스 소켓에 붙어 요청 한 줄을 쓰고
// 답 한 줄을 읽는다. 두 쪽이 이 파일 하나의 꼴을 쓴다. 설명은 README "감독 관리 통로"다.
// 이 파일은 장부·박자·연결 서버를 import하지 않는다: 관리 진입점이 끌어오는 감독 쪽 코드는 이 파일과 client.ts뿐이다.

// 감독 컨테이너 안의 고정 경로. 차트가 감독 컨테이너에만 붙인 /tmp emptyDir(이미지가 쓰는 유일한 자리) 아래다. 환경으로 받지 않는다:
// 관리 진입점은 kubectl exec로 고정 argv만 받으므로 두 쪽이 같은 값을 코드에서 읽어야 한다.
export const ADMIN_SOCKET_PATH = "/tmp/olive-admin.sock";
// 감독과 kubectl exec로 들어온 관리 진입점은 같은 컨테이너의 같은 uid다. 그 밖의 uid는 붙지 못한다.
export const ADMIN_SOCKET_MODE = 0o600;

// 상한 표(README "감독 관리 통로"와 같다).
export const ADMIN_LIMITS = {
  // 요청 한 줄(줄바꿈 포함)의 상한. 넘으면 감독은 답하지 않고 닫는다.
  requestMaxBytes: 1_024,
  // 답 한 줄(줄바꿈 포함)의 상한. homelab CLI가 받는 진입점 출력의 상한(4,096바이트)과 같다.
  replyMaxBytes: 4_096,
  // 관리 진입점: 붙기 전에 정한 절대 기한. 답 한 줄을 받는 순간의 단조 시각으로 판정한다. CLI의 kubectl 요청 상한(20초)보다 짧게.
  clientWaitMs: 5_000,
  // 감독: 연결을 받은 순간부터 요청 한 줄을 다 받기까지. 받는 순간의 단조 시각으로 판정한다.
  serverWaitMs: 2_000,
  // 감독: 답을 쓰기 시작한 순간부터 다 쓰기까지. 상대가 받지 않아(drain이 오지 않아) 남은 바이트와 연결 자리를 쥐는 상한이다.
  // drain·타이머를 받는 순간의 단조 시각으로 판정한다. 요청 받기와 합쳐도 진입점의 기한(clientWaitMs)보다 짧다.
  serverWriteWaitMs: 2_000,
  // 감독이 동시에 쥐는 관리 연결의 상한. 넘친 연결에는 busy를 답하고 닫는다.
  maxConnections: 4,
} as const;

// homelab CLI(cli/src/core/olive-admin.ts)가 검사하는 상태 꼴. 칸을 바꾸면 판을 올린다(감독 이미지와 CLI는 따로 배포된다).
export const STATUS_SCHEMA = "olive-supervisor-status/v1";
// CLI가 받는 수의 상한(미만). 이 이상이면 상태를 내지 않고 모름이다.
export const STATUS_MAX_COUNT = 1_000_000;

// 관리 명령. 새 명령은 이 표와 commands.ts의 처리기 표에 함께 더한다.
export const ADMIN_COMMANDS = [
  "status",
  "test-job",
  "holds",
  "runs",
  "close-unconfirmed",
  "abandon-result",
  "close-store-reset",
  "release-hold",
  "waive-finalize",
  "accounts",
  "account-status",
  "account-use",
  "account-auto",
  "account-unlock",
  "account-resume",
] as const;
export type AdminCommand = (typeof ADMIN_COMMANDS)[number];

// 자리 풀기(D-149 ④, D-156)의 쓰기 명령과 칸. 장부 쓰기마다 명령 하나다: 관리자 닫기(closeRunByOperator, pod_replaced), 결과 포기
// (abandonResult), 저장소 비움 닫기(closeRunByOperator, store_reset), 점유 관측 풀기(releaseSlotHold), 닫힌 실행의 확정 멈춤(waiveFinalize,
// D-173 출구, 판 10). 칸의 차례는 관리 진입점의 argv 차례이고, 칸 이름은 장부 연산의 입력 이름 그대로다(CLI·통로·장부가 같은 이름을 쓴다).
// 닫기·풀기의 확인 방법(checkedBy)은 명령이 정하고 시각(now)은 감독이 읽으므로 칸이 아니다. 확정 멈춤의 checkedBy는 장부의 목록
// (FINALIZE_WAIVER_CHECKS, 처음에는 store_reset 하나)이 늘 수 있어 결과 포기의 reason처럼 칸으로 싣는다. 값은 모두 문자열로 싣고 감독이 장부의 꼴로 본다(release.ts). 이 파일은 장부를 import하지 않는다.
// fromState는 장부 입력이 아니다: 두 닫기에서 CLI가 holds로 본 앞 상태(그 줄의 state)이고, 감독이 쓰기 직전 같은 동기 구간에서 지금
// 줄과 견준다(다르면 state_changed, D-156의 재조회). 근거 줄의 fromState와 같은 이름이다. 결과 포기는 종료 영수증 ID, 점유 관측 풀기는
// 관측 번호·세대로 이미 그 줄에 묶여 장부가 거절한다. 확정 멈춤의 executorId는 관리자가 저장소를 비운 실행기이고, 그 실행의 지정
// 실행기와 다르면 장부가 reference_mismatch로 거절한다(다른 실행기의 파드로 멈추지 않는다). 점유 관측 풀기와 같이 실행기, 실행 차례다.
export const RELEASE_COMMANDS = ["close-unconfirmed", "abandon-result", "close-store-reset", "release-hold", "waive-finalize"] as const;
export type ReleaseCommand = (typeof RELEASE_COMMANDS)[number];
export const RELEASE_FIELDS: { readonly [Command in ReleaseCommand]: readonly string[] } = {
  "close-unconfirmed": ["runId", "fromState", "podName", "podStartedAt"],
  "abandon-result": ["runId", "reason", "stopReceiptId"],
  "close-store-reset": ["runId", "fromState", "podName", "podStartedAt"],
  "release-hold": ["executorId", "runId", "runGeneration", "observation", "podName", "podStartedAt"],
  "waive-finalize": ["executorId", "runId", "checkedBy", "podName", "podStartedAt"],
};
export const isReleaseCommand = (value: unknown): value is ReleaseCommand => typeof value === "string" && (RELEASE_COMMANDS as readonly string[]).includes(value);

// 계정 명령(README "계정")의 칸. 차례는 관리 진입점의 argv 차례이고 값은 모두 문자열이다. accounts는 칸이 없다.
// account-use의 minutes만 뺄 수 있다. 빼면 감독이 ACCOUNT_PICK_MINUTES.standard를 쓴다.
export const ACCOUNT_WRITES = ["account-use", "account-auto", "account-unlock", "account-resume"] as const;
export type AccountWrite = (typeof ACCOUNT_WRITES)[number];
export type AccountCommand = "account-status" | AccountWrite;
export const ACCOUNT_FIELDS: { readonly [Command in AccountCommand]: readonly string[] } = {
  "account-status": ["account"],
  "account-use": ["account", "method", "seat", "minutes"],
  "account-auto": ["seat"],
  "account-unlock": ["account", "method"],
  "account-resume": ["account", "seat"],
};
export const isAccountWrite = (value: unknown): value is AccountWrite => typeof value === "string" && (ACCOUNT_WRITES as readonly string[]).includes(value);
export const isAccountCommand = (value: unknown): value is AccountCommand => value === "account-status" || isAccountWrite(value);
// 수동 선택이 이어지는 시간(분). 끝이 없는 선택은 만들 수 없다.
export const ACCOUNT_PICK_MINUTES = { standard: 24 * 60, max: 7 * 24 * 60 } as const;

// 시험 작업 넣기(test-job, D-98·D-101)의 칸. 차례는 관리 진입점의 argv 차례다. 값의 꼴은 감독이 장부의 규칙으로 본다
// (supervisor/admin/test-job.ts). 이 파일은 장부를 import하지 않으므로 여기서는 칸의 이름과 수만 정한다.
export const TEST_JOB_FIELDS = ["owner", "key", "role", "purpose", "sourceRef", "inputDigest"] as const;
export type TestJobField = (typeof TEST_JOB_FIELDS)[number];
export type TestJobRequest = { readonly [Field in TestJobField]: string };
// 관리 진입점이 요청 한 줄로 보낼 말. status·holds·runs는 칸이 없다. 자리 풀기 쓰기의 fields는 RELEASE_FIELDS의 칸 이름 → 값이다.
export type AdminCall =
  | { readonly command: "status" }
  | { readonly command: "holds" }
  | { readonly command: "runs" }
  | { readonly command: "test-job"; readonly job: TestJobRequest }
  | { readonly command: ReleaseCommand; readonly fields: Readonly<Record<string, string>> }
  | { readonly command: "accounts" }
  | { readonly command: AccountCommand; readonly fields: Readonly<Record<string, string>> };
// 시험 작업의 답: created는 이 요청이 새 줄을 적었다, existing은 같은 소유자·키·내용의 줄이 이미 있어 적지 않았다.
export const TEST_JOB_OUTCOMES = ["created", "existing"] as const;
export type TestJobOutcome = (typeof TEST_JOB_OUTCOMES)[number];
// 관리 진입점이 시험 작업을 받았을 때 stdout에 쓰는 한 줄의 판. 칸을 바꾸면 판을 올린다.
export const TEST_JOB_SCHEMA = "olive-test-job/v1";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// 실행기 ID의 꼴. 장부의 REF(ledger/input.ts)와 같아야 한다: 다르면 holds 답이 장부가 받은 실행기 ID를 거절한다. 이 파일은 장부를
// import하지 않으므로 사본을 두고, release.test.ts "실행기 ID의 꼴은 장부의 REF와 같다"가 정규식 원문과 깃발을 대조한다.
export const EXECUTOR_REF = /^[A-Za-z0-9][A-Za-z0-9._:/@+=-]{0,199}$/;

// 관리 진입점이 holds·자리 풀기를 받았을 때 stdout에 쓰는 한 줄의 판. 칸을 바꾸면 판을 올린다(CLI는 따로 배포된다).
export const HOLDS_SCHEMA = "olive-holds/v2";
// 자리 풀기 답(release)의 칸은 판 10에서도 그대로라 v1이다: 확정 멈춤의 outcome(waived)은 그 명령을 보낸 쪽만 받는다.
export const RELEASE_SCHEMA = "olive-release/v1";
// 장부의 실행 상태(ledger/states.ts의 LEDGER_RUN_STATES와 같은 차례, 시험이 대조한다).
export const RUN_STATES = ["queued", "preparing", "running", "stopping", "checking", "ready_result", "finalized", "not_started", "failed_stopped", "unknown_running", "cleanup_pending"] as const;
export type RunState = (typeof RUN_STATES)[number];
export const RUN_KINDS = ["worker", "session"] as const;
// holds가 자리를 쥔 줄마다 싣는 다음 행동(release.ts의 nextFor가 장부의 앞 상태로 정한다). close_unconfirmed: 파드를 바꾼 뒤
// close-unconfirmed, abandon_result: abandon-result(결과를 버린다), wait_cleanup: 확정·정리 영수증을 기다린다(실행기가 영영 돌아오지
// 않으면 저장소를 비운 뒤 close-store-reset), close_store_reset: 실패 시각은 있으나 확정 outcome을 장부 사실로 정할 수 없는 failed_stopped
// (수명 박자의 finalize_withheld/outcome_unknown과 같은 계산)라 기다려도 확정·정리가 오지 않는다. D-158의 전제(실행기 저장소 비움·작업자
// 파드 교체)를 확인한 뒤 close-store-reset, release_hold: 파드를 바꾼 뒤 release-hold, none: 이 통로의 명령이 없다(진행 중이거나 장부 초기화).
export const HOLD_ACTIONS = ["close_unconfirmed", "abandon_result", "wait_cleanup", "close_store_reset", "release_hold", "none"] as const;
export type HoldAction = (typeof HOLD_ACTIONS)[number];
export interface HoldRun {
  readonly runId: string;
  readonly kind: (typeof RUN_KINDS)[number];
  readonly state: RunState;
  readonly executorId: string;
  readonly runGeneration: number;
  readonly accepted: boolean;
  readonly finalizeSent: boolean;
  readonly closableAt: number | null;
  // checking 실행이 결과를 기다리기 시작한 장부 시각(Unix epoch ms, 종료 확인 영수증을 받은 시각). 다른 상태는 null이다. 감독이 다시 떠도
  // 같다. 결과 기다림 경보의 waitedMs는 그 프로세스가 checking을 처음 본 박자부터 세어 재시작하면 다시 센다.
  readonly checkingSince: number | null;
  readonly stopReceiptId: string | null;
  readonly next: HoldAction;
}
export interface HoldObservation {
  readonly observation: number;
  readonly executorId: string;
  readonly runId: string;
  readonly kind: (typeof RUN_KINDS)[number];
  readonly runGeneration: number;
  readonly why: string;
  readonly heldAt: number;
  readonly next: "release_hold";
}
// slotFree: 새 작업자 실행이 자리를 받을 수 있는가. truncated: 답 한 줄 상한(4,096바이트) 때문에 뒤의 줄을 뺐다.
export interface Holds {
  readonly slotFree: boolean;
  readonly runs: readonly HoldRun[];
  readonly slotHolds: readonly HoldObservation[];
  readonly truncated: boolean;
}
// 관리 진입점이 runs를 받았을 때 stdout에 쓰는 한 줄의 판. 칸을 바꾸면 판을 올린다(CLI는 따로 배포된다).
export const RUNS_SCHEMA = "olive-runs/v1";
// 실행의 종류. 세션(본체)과 계약의 역할 이름이다. 이 파일은 계약을 import하지 않으므로 이름을 다시 둔다(runs.test.ts가 대조한다).
export const RUN_ROLES = ["session", "diagnosis", "isolated_reader", "code_author", "pr_review", "memory_curator"] as const;
export type RunRole = (typeof RUN_ROLES)[number];
// 끝난 상태. 까닭은 이 상태의 줄에만 있다(장부의 TERMINAL과 같다, 시험이 대조한다).
export const ENDED_STATES = ["finalized", "not_started"] as const;
// 끝난 까닭. unknown은 장부의 사실로 나머지 넷 가운데 하나로 정하지 못했다는 뜻이다(runs.ts의 reasonOf).
export const RUN_END_REASONS = ["completed", "cancelled", "deadline", "failed", "unknown"] as const;
export type RunEndReason = (typeof RUN_END_REASONS)[number];
// 칸은 이름·단계·시각뿐이다. 글이나 부탁, 사람, 계정을 가리키는 칸을 더하지 않는다.
export interface RunLine {
  readonly runId: string;
  readonly role: RunRole;
  readonly executorId: string;
  readonly state: RunState;
  // 지금 상태가 된 장부 시각(Unix epoch ms).
  readonly changedAt: number;
  // 끝나지 않은 줄은 null이다.
  readonly reason: RunEndReason | null;
}
// runs: 자리를 쥔 것, 대기, 끝난 것의 차례이고 각각 새 것부터다. truncated: 상한 때문에 뺀 줄이 있다. 끝난 것을 정한 수까지만 싣는 것은 세지 않는다.
export interface Runs {
  readonly runs: readonly RunLine[];
  readonly truncated: boolean;
}

// 자리 풀기 쓰기의 답. outcome: closed(관리자 닫기·저장소 비움 닫기), abandoned(결과 포기), hold_released(점유 관측 풀기),
// waived(닫힌 실행의 확정 멈춤).
// released: 이 쓰기의 대상(실행 줄, 점유 관측)이 작업자 자리를 놓았다. 결과 포기는 false다(failed_stopped는 확정·정리 영수증 뒤에 놓는다).
// 확정 멈춤도 false다: 그 실행은 닫을 때 이미 자리를 놓았고 이 쓰기는 자리를 바꾸지 않는다.
// slotFree: 쓰기 뒤에 읽은 "작업자 자리를 쓸 수 있다". 다른 실행·점유 관측이 막으면 released가 true여도 false다. 읽지 못하면 null.
export const RELEASE_OUTCOMES = ["closed", "abandoned", "hold_released", "waived"] as const;
export type ReleaseOutcome = (typeof RELEASE_OUTCOMES)[number];
// 쓰기 명령마다 성공 답이 가질 outcome·released. 관리 진입점이 답을 요청과 대조한다(client.ts의 exitFor): 다르면 적혔는지 모른다.
export const RELEASE_EXPECTED: { readonly [Command in ReleaseCommand]: { readonly outcome: ReleaseOutcome; readonly released: boolean } } = {
  "close-unconfirmed": { outcome: "closed", released: true },
  "abandon-result": { outcome: "abandoned", released: false },
  "close-store-reset": { outcome: "closed", released: true },
  "release-hold": { outcome: "hold_released", released: true },
  "waive-finalize": { outcome: "waived", released: false },
};
export interface ReleaseAnswer {
  readonly outcome: ReleaseOutcome;
  readonly runId: string;
  readonly released: boolean;
  readonly slotFree: boolean | null;
}

// 계정 명령의 답. 칸을 바꾸면 판을 올린다(CLI는 따로 배포된다). 계정은 별칭으로만 싣고 까닭은 아래의 닫힌 이름뿐이다.
export const ACCOUNTS_SCHEMA = "olive-accounts/v2";
export const ACCOUNT_ACTION_SCHEMA = "olive-account-action/v1";
// 이 파일은 장부와 판단 조각을 import하지 않으므로 이름을 다시 둔다. 같은지는 test/supervisor/admin/accounts.test.ts가 대조한다.
export const ACCOUNT_ALIAS = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const ACCOUNT_METHODS = ["subscription", "api_key"] as const;
export const ACCOUNT_SEAT_NAMES = ["orchestrator", "diagnosis", "isolated_reader", "code_author", "pr_review", "memory_curator"] as const;
// none: 막는 상태가 없다. 역할의 대기는 상태가 아니라 waits에 싣는다.
export const ACCOUNT_STATES = ["none", "locked", "limited", "spend_limited", "exhausted", "held"] as const;
export const ACCOUNT_CAUSES = ["rate_limit", "usage_limit_reached", "subscription_auth_failed", "api_auth_failed", "workspace_spend_limit", "api_billing_unclear"] as const;
export const ACCOUNT_WAIT_CAUSES = ["access_policy", "subscription_billing"] as const;
// 수동 선택의 처지. used: 그 계정이 다음 후보다. blocked: 살아 있지만 그 계정을 지금 쓰지 못한다. expired: 끝이 지났다.
// refused: 고른 때가 앞날이거나 그 역할의 차례에서 빠진 계정이다.
export const ACCOUNT_MANUAL = ["none", "used", "blocked", "expired", "refused"] as const;
// 다음 후보가 없는 까닭. account_waiting: 그 역할이 거절당해 관리자를 기다린다.
export const ACCOUNT_IDLE = ["no_candidate", "all_blocked", "account_waiting"] as const;
export type AccountMethodName = (typeof ACCOUNT_METHODS)[number];
export type AccountSeatName = (typeof ACCOUNT_SEAT_NAMES)[number];

// 계정·방식 하나. registered가 거짓이면 등록에 없는데 장부에 남은 줄이고 enabled도 거짓이다. 때는 모두 Unix epoch ms다.
export interface AccountRow {
  readonly account: string;
  readonly method: AccountMethodName;
  readonly registered: boolean;
  readonly enabled: boolean;
  readonly state: (typeof ACCOUNT_STATES)[number];
  // 상태가 none이거나 exhausted면 null이다.
  readonly cause: (typeof ACCOUNT_CAUSES)[number] | null;
  readonly seenAt: number | null;
  readonly recheckAt: number | null;
  readonly lastSuccessAt: number | null;
  // 구독 토큰이 끊기는 때. null은 셀 대상이 아닌 줄(등록 밖, 꺼 둔 계정, 구독이 아닌 방식)이고 unknown은 발급 기록을 모르는 것이다.
  // 함정: 이 칸을 모르는 CLI는 같은 판이어도 답 전체를 버린다. 이 칸을 읽는 CLI를 감독보다 먼저 깐다.
  readonly tokenExpiry: { readonly kind: "unknown" } | { readonly kind: "known"; readonly at: number } | null;
  readonly waits: readonly { readonly seat: AccountSeatName; readonly cause: (typeof ACCOUNT_WAIT_CAUSES)[number]; readonly since: number }[];
}
export interface AccountSeatRow {
  readonly seat: AccountSeatName;
  // 지금 고르면 나올 후보. 이 줄의 switching이 거짓이면 실제로 도는 계정이라는 보장이 없는 계산이다.
  readonly next: { readonly account: string; readonly method: AccountMethodName } | null;
  // next가 있으면 null이다.
  readonly idle: (typeof ACCOUNT_IDLE)[number] | null;
  readonly manual: (typeof ACCOUNT_MANUAL)[number];
  readonly pick: { readonly account: string; readonly method: AccountMethodName; readonly pickedAt: number; readonly until: number } | null;
  // 이 역할이 고른 계정으로 바뀌는가. 역할마다 따로 켜지므로 줄마다 있다.
  readonly switching: boolean;
}
// omitted: 답 한 줄의 상한 때문에 뺀 계정 줄의 수.
export interface Accounts {
  readonly at: number;
  readonly source: "fixed" | "file";
  readonly creditsEnabled: boolean;
  readonly accounts: readonly AccountRow[];
  readonly seats: readonly AccountSeatRow[];
  readonly omitted: number;
}
// 쓰기마다 받을 수 있는 outcome. nothing_*은 풀거나 되돌릴 것이 없어 장부가 그대로라는 뜻이다.
export const ACCOUNT_OUTCOMES = {
  "account-use": ["picked"],
  "account-auto": ["pick_cleared", "nothing_to_clear"],
  "account-unlock": ["unlocked", "nothing_to_unlock"],
  "account-resume": ["resumed", "nothing_to_resume"],
} as const satisfies { readonly [Command in AccountWrite]: readonly string[] };
export type AccountOutcome = (typeof ACCOUNT_OUTCOMES)[AccountWrite][number];
// 요청에 없는 칸은 null이다. until과 effect는 picked에만 있다. effect가 blocked면 적었지만 그 계정이 지금 막혀 있다. switching은 그
// 역할이 고른 계정으로 바뀌는가이고, 역할이 없는 답은 계정을 고를 수 있는 역할이 모두 바뀔 때만 참이다.
export interface AccountAction {
  readonly outcome: AccountOutcome;
  readonly account: string | null;
  readonly method: AccountMethodName | null;
  readonly seat: AccountSeatName | null;
  readonly until: number | null;
  readonly effect: "used" | "blocked" | null;
  readonly switching: boolean;
}

// 현관 사실의 이상 신호 건수(장부 peekStatus의 frontDoorSignals와 같은 칸). 상태 한 줄(STATUS_SCHEMA v1, CLI가 칸을 정확히 대조)에는 싣지
// 않고 관리 통로의 상태 답에만 싣는다. 경보 판정은 하지 않는다(O16).
export interface FrontDoorSignalCounts {
  readonly unknownTarget: number;
  readonly conflict: number;
  readonly candidateMismatch: number;
}

export interface SupervisorStatus {
  readonly alive: boolean;
  readonly queued: number;
  readonly running: number;
  readonly diagnosis: "active" | "paused";
  readonly stop: "none" | "stopping" | "stopped";
  readonly stopGeneration: number;
  readonly intakeOpen: boolean;
}

// 모르는 사유. 감독은 답했지만 상태를 알려진 값으로 내지 못한다. 시험 작업에서는 write_unknown만 "장부에 적혔는지 모른다"이고,
// 나머지는 쓰기를 부르기 전에 멈췄다는 뜻이다(random_unavailable: 참조 후보·호출 ID를 만들지 못했다).
export const UNKNOWN_REASONS = ["restore_not_done", "ledger_unreadable", "stop_unrecorded", "clock_unavailable", "out_of_range", "read_threw", "random_unavailable", "write_unknown"] as const;
export type UnknownReason = (typeof UNKNOWN_REASONS)[number];
// 요청을 처리하지 않은 사유. 어느 사유든 장부에 새로 적힌 것이 없다. disabled부터 ledger_refused까지는 시험 작업의 것이고, 자리 풀기는
// 그 가운데 disabled(포트 없음)·not_alive·late·ledger_refused를 같은 뜻으로 쓴다. pod_started_later·state_changed는 자리 풀기만 낸다(README "감독 관리 통로").
export const REFUSED_REASONS = [
  "malformed",
  "unknown_command",
  "busy",
  "disabled",
  "not_alive",
  "stopped",
  "intake_closed",
  "owner_inactive",
  "limit",
  "late",
  "conflict",
  "invariant_violation",
  "ledger_refused",
  // 자리 풀기: 넘긴 파드가 뜬 시각이 감독 시계의 지금보다 늦다(시계 어긋남이거나 잘못 읽은 값). 장부를 부르지 않는다.
  "pod_started_later",
  // 자리 풀기의 두 닫기: 쓰기 직전에 읽은 실행 줄의 상태가 요청의 fromState(CLI가 holds로 본 앞 상태)와 다르다. 장부를 부르지 않는다.
  // CLI는 holds를 다시 읽고 절차를 다시 고른다.
  "state_changed",
  // 계정: 등록에도 장부에도 없는 이름.
  "account_unknown",
  // 고르기: 그 계정·방식이 등록에 없다, 꺼져 있다, 역할이 쓸 수 없는 방식이다, 크레딧 후보가 꺼져 있다, 역할의 차례에 없다, 잠겼다.
  "account_not_registered",
  "account_disabled",
  "method_not_allowed",
  "credits_disabled",
  "not_in_order",
  "method_locked",
  // 고르기: 그 역할이 바로 그 계정에서 거절당해 기다린다. 다시 고르는 것은 해제가 아니다(account-resume).
  "account_waiting",
  // 고르기: 그 역할의 거절이 고른 때(공유 시계의 하한)와 같거나 뒤다. 적어도 그 거절을 넘지 못한다.
  "clock_behind",
  // 고르기: 1분보다 짧거나 상한(ACCOUNT_PICK_MINUTES.max)보다 길다.
  "duration_out_of_range",
  // 잠금 풀기: 구독 밖의 방식.
  "unlock_subscription_only",
] as const;
export type RefusedReason = (typeof REFUSED_REASONS)[number];

// 장부의 거절 이름(ledger/ledger.ts의 REFUSALS와 같은 차례, 시험이 대조한다). 자리 풀기는 장부가 거절하면 이 이름을 refusal 칸에 그대로
// 싣는다(reason은 ledger_refused). 통로의 사유와 칸을 나눈 까닭: stopped·intake_closed·invariant_violation처럼 같은 글자가 통로와 장부에서
// 뜻이 다르다.
export const LEDGER_REFUSALS = [
  "ledger_unwritable",
  "intake_closed",
  "stop_unknown",
  "stopped",
  "stop_generation_mismatch",
  "stop_generation_lower",
  "slot_busy",
  "run_blocked",
  "input_cancelled",
  "input_expired",
  "transition_denied",
  "unknown_run",
  "unknown_instruction",
  "receipt_conflict",
  "sender_mismatch",
  "run_generation_mismatch",
  "run_generation_stale",
  "not_startable",
  "deadline_passed",
  "deadline_too_close",
  "budget_grows",
  "publication_confirmed",
  "publication_conflict",
  "reference_mismatch",
  "permit_used",
  "snapshot_hold",
  "invariant_violation",
  "answer_time_unknown",
  "answer_too_early",
  "run_in_answer",
  "receipt_seen",
  "run_sighted",
  "sent_by_other_open",
  "started_before_migration",
  "budget_reduced",
  "snapshot_bound_unknown",
  "created_before_snapshot",
  "run_not_worker",
  "run_ended",
  "stop_confirmed",
  "start_may_launch",
  "pod_started_too_early",
  "not_checking",
  "stop_unconfirmed",
  "slot_not_held",
  "report_pending",
  "outcome_unknown",
  "failed_at_unknown",
  "not_operator_closed",
  "waiver_exists",
  "finalize_not_due",
  "stop_preparing",
  "session_candidate_ambiguous",
  "rule_check_unproven",
  "session_id_used",
  "takeover_required",
  "marker_mismatch",
  "takeover_unknown",
  "takeover_used",
  "takeover_other_executor",
  "takeover_not_latest",
  "previous_session_live",
  "session_stop_missing",
  "excluded_by_request",
] as const;
export type LedgerRefusal = (typeof LEDGER_REFUSALS)[number];

// refused의 refusal은 자리 풀기 쓰기를 장부가 거절했을 때만 있다(reason은 늘 ledger_refused). 시험 작업의 ledger_refused에는 없다.
export type AdminReply =
  | { readonly kind: "status"; readonly status: SupervisorStatus; readonly signals?: FrontDoorSignalCounts }
  | { readonly kind: "test_job"; readonly outcome: TestJobOutcome; readonly ref: string }
  | { readonly kind: "holds"; readonly holds: Holds }
  | { readonly kind: "runs"; readonly runs: Runs }
  | { readonly kind: "release"; readonly release: ReleaseAnswer }
  | { readonly kind: "accounts"; readonly accounts: Accounts }
  | { readonly kind: "account_action"; readonly action: AccountAction }
  | { readonly kind: "unknown"; readonly reason: UnknownReason }
  | { readonly kind: "refused"; readonly reason: RefusedReason; readonly refusal?: LedgerRefusal };

// 요청의 명령 밖 칸. status·holds·runs·accounts는 받지 않는다. 받는 명령(test-job, 자리 풀기 쓰기, 나머지 계정 명령)은 자기 처리기에서 칸을 검사한다.
export type AdminArgs = Readonly<Record<string, unknown>>;
export type AdminRequest = { readonly ok: true; readonly command: AdminCommand; readonly args: AdminArgs } | { readonly ok: false; readonly reason: "malformed" | "unknown_command" };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isCommand = (value: unknown): value is AdminCommand => typeof value === "string" && (ADMIN_COMMANDS as readonly string[]).includes(value);
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) < STATUS_MAX_COUNT;
const exactKeys = (value: Record<string, unknown>, keys: readonly string[]) => {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
};

// 줄 하나를 JSON 객체로. 줄바꿈이 든 줄, 객체가 아닌 값은 null이다.
function objectOf(line: string): Record<string, unknown> | null {
  if (line.includes("\n")) return null;
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  return isRecord(value) ? value : null;
}

// 명령 이름만 주면 칸 없는 요청이다. 시험 작업의 칸은 TEST_JOB_FIELDS, 자리 풀기는 RELEASE_FIELDS, 계정은 ACCOUNT_FIELDS의 차례로 하나씩 옮긴다
// (받은 객체를 펼치지 않는다).
export function encodeRequest(call: AdminCommand | AdminCall): string {
  if (typeof call === "string") return `${JSON.stringify({ command: call })}\n`;
  if (call.command === "status" || call.command === "holds" || call.command === "runs" || call.command === "accounts") return `${JSON.stringify({ command: call.command })}\n`;
  const body: Record<string, string> = { command: call.command };
  if (call.command === "test-job") for (const field of TEST_JOB_FIELDS) body[field] = call.job[field];
  else if (isAccountCommand(call.command)) {
    for (const field of ACCOUNT_FIELDS[call.command]) if (Object.hasOwn(call.fields, field)) body[field] = call.fields[field]!;
  }
  else for (const field of RELEASE_FIELDS[call.command]) body[field] = call.fields[field]!;
  return `${JSON.stringify(body)}\n`;
}

// 요청 한 줄(줄바꿈 뺀 것). command 칸이 문자열이 아니면 malformed, 모르는 이름이면 unknown_command다.
export function parseRequest(line: string): AdminRequest {
  const value = objectOf(line);
  if (value === null || typeof value.command !== "string") return { ok: false, reason: "malformed" };
  if (!isCommand(value.command)) return { ok: false, reason: "unknown_command" };
  const args = Object.fromEntries(Object.entries(value).filter(([key]) => key !== "command"));
  return { ok: true, command: value.command, args };
}

// 상태 칸을 CLI의 규칙으로 본다(칸 여덟, 수는 0 이상 상한 미만의 정수, 좁은 enum).
export function validStatus(value: unknown): value is SupervisorStatus {
  if (!isRecord(value)) return false;
  return (
    typeof value.alive === "boolean" &&
    isCount(value.queued) &&
    isCount(value.running) &&
    (value.diagnosis === "active" || value.diagnosis === "paused") &&
    (value.stop === "none" || value.stop === "stopping" || value.stop === "stopped") &&
    Number.isSafeInteger(value.stopGeneration) &&
    (value.stopGeneration as number) >= 0 &&
    typeof value.intakeOpen === "boolean"
  );
}

// CLI가 읽는 상태 한 줄(줄바꿈 없음). 칸의 차례는 CLI의 STATUS_FIELDS와 같다. 받은 값을 펼치지 않고 칸마다 옮긴다(다른 칸이 실리지 않게).
export function statusLine(status: SupervisorStatus): string {
  return JSON.stringify({
    schema: STATUS_SCHEMA,
    alive: status.alive,
    queued: status.queued,
    running: status.running,
    diagnosis: status.diagnosis,
    stop: status.stop,
    stopGeneration: status.stopGeneration,
    intakeOpen: status.intakeOpen,
  });
}

// 상태 답의 이상 신호(줄바꿈 없음). 칸마다 옮긴다.
function signalsLine(signals: FrontDoorSignalCounts): string {
  return JSON.stringify({ unknownTarget: signals.unknownTarget, conflict: signals.conflict, candidateMismatch: signals.candidateMismatch });
}

// 이상 신호 칸의 꼴. 칸 셋, 수는 0 이상 상한 미만의 정수. 하나라도 다르면 null이다.
function signalsOf(value: unknown): FrontDoorSignalCounts | null {
  if (!isRecord(value) || !exactKeys(value, ["unknownTarget", "conflict", "candidateMismatch"])) return null;
  if (!isCount(value.unknownTarget) || !isCount(value.conflict) || !isCount(value.candidateMismatch)) return null;
  return { unknownTarget: value.unknownTarget, conflict: value.conflict, candidateMismatch: value.candidateMismatch };
}

// 관리 진입점이 stdout에 쓰는 시험 작업 한 줄(줄바꿈 없음).
export function testJobLine(reply: { readonly outcome: TestJobOutcome; readonly ref: string }): string {
  return JSON.stringify({ schema: TEST_JOB_SCHEMA, outcome: reply.outcome, ref: reply.ref });
}

// 관리 진입점이 stdout에 쓰는 holds 한 줄(줄바꿈 없음). 받은 값을 펼치지 않고 칸마다 옮긴다(다른 칸이 실리지 않게).
export function holdsLine(holds: Holds): string {
  return JSON.stringify({
    schema: HOLDS_SCHEMA,
    slotFree: holds.slotFree,
    runs: holds.runs.map((run) => ({
      runId: run.runId,
      kind: run.kind,
      state: run.state,
      executorId: run.executorId,
      runGeneration: run.runGeneration,
      accepted: run.accepted,
      finalizeSent: run.finalizeSent,
      closableAt: run.closableAt,
      checkingSince: run.checkingSince,
      stopReceiptId: run.stopReceiptId,
      next: run.next,
    })),
    slotHolds: holds.slotHolds.map((hold) => ({
      observation: hold.observation,
      executorId: hold.executorId,
      runId: hold.runId,
      kind: hold.kind,
      runGeneration: hold.runGeneration,
      why: hold.why,
      heldAt: hold.heldAt,
      next: hold.next,
    })),
    truncated: holds.truncated,
  });
}

// 관리 진입점이 stdout에 쓰는 실행 목록 한 줄(줄바꿈 없음). 받은 값을 펼치지 않고 칸마다 옮긴다(다른 칸이 실리지 않게).
export function runsLine(runs: Runs): string {
  return JSON.stringify({
    schema: RUNS_SCHEMA,
    runs: runs.runs.map((run) => ({ runId: run.runId, role: run.role, executorId: run.executorId, state: run.state, changedAt: run.changedAt, reason: run.reason })),
    truncated: runs.truncated,
  });
}

// 관리 진입점이 stdout에 쓰는 자리 풀기 한 줄(줄바꿈 없음).
export function releaseLine(answer: ReleaseAnswer): string {
  return JSON.stringify({ schema: RELEASE_SCHEMA, outcome: answer.outcome, runId: answer.runId, released: answer.released, slotFree: answer.slotFree });
}

// 관리 진입점이 stdout에 쓰는 계정 한 줄과 계정 쓰기 한 줄(줄바꿈 없음). 칸마다 옮긴다.
export function accountsLine(accounts: Accounts): string {
  return JSON.stringify({
    schema: ACCOUNTS_SCHEMA,
    at: accounts.at,
    source: accounts.source,
    creditsEnabled: accounts.creditsEnabled,
    accounts: accounts.accounts.map((row) => ({
      account: row.account,
      method: row.method,
      registered: row.registered,
      enabled: row.enabled,
      state: row.state,
      cause: row.cause,
      seenAt: row.seenAt,
      recheckAt: row.recheckAt,
      lastSuccessAt: row.lastSuccessAt,
      tokenExpiry: row.tokenExpiry === null ? null : row.tokenExpiry.kind === "known" ? { kind: "known", at: row.tokenExpiry.at } : { kind: "unknown" },
      waits: row.waits.map((wait) => ({ seat: wait.seat, cause: wait.cause, since: wait.since })),
    })),
    seats: accounts.seats.map((row) => ({
      seat: row.seat,
      next: row.next === null ? null : { account: row.next.account, method: row.next.method },
      idle: row.idle,
      manual: row.manual,
      pick: row.pick === null ? null : { account: row.pick.account, method: row.pick.method, pickedAt: row.pick.pickedAt, until: row.pick.until },
      switching: row.switching,
    })),
    omitted: accounts.omitted,
  });
}

export function accountActionLine(action: AccountAction): string {
  const { outcome, account, method, seat, until, effect, switching } = action;
  return JSON.stringify({ schema: ACCOUNT_ACTION_SCHEMA, outcome, account, method, seat, until, effect, switching });
}

export function encodeReply(reply: AdminReply): string {
  let body: string;
  if (reply.kind === "status" && reply.signals !== undefined) body = `{"reply":"status","status":${statusLine(reply.status)},"signals":${signalsLine(reply.signals)}}`;
  else if (reply.kind === "status") body = `{"reply":"status","status":${statusLine(reply.status)}}`;
  else if (reply.kind === "test_job") body = JSON.stringify({ reply: "test_job", outcome: reply.outcome, ref: reply.ref });
  else if (reply.kind === "holds") body = `{"reply":"holds","holds":${holdsLine(reply.holds)}}`;
  else if (reply.kind === "runs") body = `{"reply":"runs","runs":${runsLine(reply.runs)}}`;
  else if (reply.kind === "release") body = `{"reply":"release","release":${releaseLine(reply.release)}}`;
  else if (reply.kind === "accounts") body = `{"reply":"accounts","accounts":${accountsLine(reply.accounts)}}`;
  else if (reply.kind === "account_action") body = `{"reply":"account_action","action":${accountActionLine(reply.action)}}`;
  else if (reply.kind === "refused" && reply.refusal !== undefined) body = JSON.stringify({ reply: "refused", reason: reply.reason, refusal: reply.refusal });
  else body = JSON.stringify({ reply: reply.kind, reason: reply.reason });
  return `${body}\n`;
}

const isInt = (value: unknown, min: number): value is number => Number.isSafeInteger(value) && (value as number) >= min;
const oneOf = <T extends string>(value: unknown, list: readonly T[]): value is T => typeof value === "string" && (list as readonly string[]).includes(value);

// holds 칸의 꼴. 하나라도 다르면 null이다. 칸마다 옮긴다.
function holdsOf(value: unknown): Holds | null {
  if (!isRecord(value) || !exactKeys(value, ["schema", "slotFree", "runs", "slotHolds", "truncated"]) || value.schema !== HOLDS_SCHEMA) return null;
  if (typeof value.slotFree !== "boolean" || typeof value.truncated !== "boolean" || !Array.isArray(value.runs) || !Array.isArray(value.slotHolds)) return null;
  const runs: HoldRun[] = [];
  for (const run of value.runs as unknown[]) {
    if (!isRecord(run) || !exactKeys(run, ["runId", "kind", "state", "executorId", "runGeneration", "accepted", "finalizeSent", "closableAt", "checkingSince", "stopReceiptId", "next"])) return null;
    if (typeof run.runId !== "string" || !UUID.test(run.runId) || !oneOf(run.kind, RUN_KINDS) || !oneOf(run.state, RUN_STATES)) return null;
    if (typeof run.executorId !== "string" || !EXECUTOR_REF.test(run.executorId) || !isInt(run.runGeneration, 0)) return null;
    if (typeof run.accepted !== "boolean" || typeof run.finalizeSent !== "boolean" || !(run.closableAt === null || isInt(run.closableAt, 1))) return null;
    if (!(run.checkingSince === null || isInt(run.checkingSince, 1))) return null;
    if (!(run.stopReceiptId === null || (typeof run.stopReceiptId === "string" && UUID.test(run.stopReceiptId))) || !oneOf(run.next, HOLD_ACTIONS)) return null;
    runs.push({
      runId: run.runId,
      kind: run.kind,
      state: run.state,
      executorId: run.executorId,
      runGeneration: run.runGeneration,
      accepted: run.accepted,
      finalizeSent: run.finalizeSent,
      closableAt: run.closableAt,
      checkingSince: run.checkingSince,
      stopReceiptId: run.stopReceiptId,
      next: run.next,
    });
  }
  const slotHolds: HoldObservation[] = [];
  for (const hold of value.slotHolds as unknown[]) {
    if (!isRecord(hold) || !exactKeys(hold, ["observation", "executorId", "runId", "kind", "runGeneration", "why", "heldAt", "next"])) return null;
    if (!isInt(hold.observation, 0) || typeof hold.executorId !== "string" || !EXECUTOR_REF.test(hold.executorId) || typeof hold.runId !== "string" || !UUID.test(hold.runId)) return null;
    if (!oneOf(hold.kind, RUN_KINDS) || !isInt(hold.runGeneration, 0) || typeof hold.why !== "string" || !/^[a-z_]{1,32}$/.test(hold.why) || !isInt(hold.heldAt, 0) || hold.next !== "release_hold") return null;
    slotHolds.push({ observation: hold.observation, executorId: hold.executorId, runId: hold.runId, kind: hold.kind, runGeneration: hold.runGeneration, why: hold.why, heldAt: hold.heldAt, next: "release_hold" });
  }
  return { slotFree: value.slotFree, runs, slotHolds, truncated: value.truncated };
}

// 실행 목록 칸의 꼴. 하나라도 다르면 null이다. 까닭은 끝난 줄에만, 끝난 줄에는 반드시 있다.
function runsOf(value: unknown): Runs | null {
  if (!isRecord(value) || !exactKeys(value, ["schema", "runs", "truncated"]) || value.schema !== RUNS_SCHEMA) return null;
  if (typeof value.truncated !== "boolean" || !Array.isArray(value.runs)) return null;
  const runs: RunLine[] = [];
  for (const run of value.runs as unknown[]) {
    if (!isRecord(run) || !exactKeys(run, ["runId", "role", "executorId", "state", "changedAt", "reason"])) return null;
    const { runId, role, executorId, state, changedAt, reason } = run;
    if (typeof runId !== "string" || !UUID.test(runId) || !oneOf(role, RUN_ROLES) || typeof executorId !== "string" || !EXECUTOR_REF.test(executorId)) return null;
    if (!oneOf(state, RUN_STATES) || !isInt(changedAt, 1) || !(reason === null || oneOf(reason, RUN_END_REASONS)) || oneOf(state, ENDED_STATES) !== (reason !== null)) return null;
    runs.push({ runId, role, executorId, state, changedAt, reason });
  }
  return { runs, truncated: value.truncated };
}

// 자리 풀기 답 칸의 꼴. 하나라도 다르면 null이다.
function releaseOf(value: unknown): ReleaseAnswer | null {
  if (!isRecord(value) || !exactKeys(value, ["schema", "outcome", "runId", "released", "slotFree"]) || value.schema !== RELEASE_SCHEMA) return null;
  if (!oneOf(value.outcome, RELEASE_OUTCOMES) || typeof value.runId !== "string" || !UUID.test(value.runId) || typeof value.released !== "boolean") return null;
  if (!(value.slotFree === null || typeof value.slotFree === "boolean")) return null;
  return { outcome: value.outcome, runId: value.runId, released: value.released, slotFree: value.slotFree };
}

const isAlias = (value: unknown): value is string => typeof value === "string" && ACCOUNT_ALIAS.test(value);
const isTimeOrNull = (value: unknown): value is number | null => value === null || isInt(value, 1);
const isNullOr = <T extends string>(value: unknown, list: readonly T[]): value is T | null => value === null || oneOf(value, list);

// 꼴이 다르면 undefined다. null은 맞는 값이다.
function tokenExpiryOf(value: unknown): AccountRow["tokenExpiry"] | undefined {
  if (value === null) return null;
  if (!isRecord(value)) return undefined;
  if (value.kind === "unknown" && exactKeys(value, ["kind"])) return { kind: "unknown" };
  return value.kind === "known" && exactKeys(value, ["kind", "at"]) && isInt(value.at, 1) ? { kind: "known", at: value.at } : undefined;
}

function accountRowOf(value: unknown): AccountRow | null {
  if (!isRecord(value) || !exactKeys(value, ["account", "method", "registered", "enabled", "state", "cause", "seenAt", "recheckAt", "lastSuccessAt", "tokenExpiry", "waits"])) return null;
  const { account, method, registered, enabled, state, cause, seenAt, recheckAt, lastSuccessAt } = value;
  const tokenExpiry = tokenExpiryOf(value.tokenExpiry);
  if (tokenExpiry === undefined) return null;
  if (!isAlias(account) || !oneOf(method, ACCOUNT_METHODS) || typeof registered !== "boolean" || typeof enabled !== "boolean") return null;
  if (!oneOf(state, ACCOUNT_STATES) || !isNullOr(cause, ACCOUNT_CAUSES) || !isTimeOrNull(seenAt) || !isTimeOrNull(recheckAt) || !isTimeOrNull(lastSuccessAt) || !Array.isArray(value.waits)) return null;
  const waits: AccountRow["waits"][number][] = [];
  for (const wait of value.waits as unknown[]) {
    if (!isRecord(wait) || !exactKeys(wait, ["seat", "cause", "since"]) || !oneOf(wait.seat, ACCOUNT_SEAT_NAMES) || !oneOf(wait.cause, ACCOUNT_WAIT_CAUSES) || !isInt(wait.since, 1)) return null;
    waits.push({ seat: wait.seat, cause: wait.cause, since: wait.since });
  }
  return { account, method, registered, enabled, state, cause, seenAt, recheckAt, lastSuccessAt, tokenExpiry, waits };
}

function accountSeatOf(value: unknown): AccountSeatRow | null {
  if (!isRecord(value) || !exactKeys(value, ["seat", "next", "idle", "manual", "pick", "switching"])) return null;
  const { seat, next, idle, manual, pick, switching } = value;
  if (!oneOf(seat, ACCOUNT_SEAT_NAMES) || !isNullOr(idle, ACCOUNT_IDLE) || !oneOf(manual, ACCOUNT_MANUAL) || (next === null) !== (idle !== null) || typeof switching !== "boolean") return null;
  let candidate: AccountSeatRow["next"] = null;
  if (next !== null) {
    if (!isRecord(next) || !exactKeys(next, ["account", "method"]) || !isAlias(next.account) || !oneOf(next.method, ACCOUNT_METHODS)) return null;
    candidate = { account: next.account, method: next.method };
  }
  if (pick === null) return { seat, next: candidate, idle, manual, pick, switching };
  if (!isRecord(pick) || !exactKeys(pick, ["account", "method", "pickedAt", "until"]) || !isAlias(pick.account) || !oneOf(pick.method, ACCOUNT_METHODS)) return null;
  if (!isInt(pick.pickedAt, 1) || !isInt(pick.until, pick.pickedAt + 1)) return null;
  return { seat, next: candidate, idle, manual, pick: { account: pick.account, method: pick.method, pickedAt: pick.pickedAt, until: pick.until }, switching };
}

function accountsOf(value: unknown): Accounts | null {
  if (!isRecord(value) || !exactKeys(value, ["schema", "at", "source", "creditsEnabled", "accounts", "seats", "omitted"]) || value.schema !== ACCOUNTS_SCHEMA) return null;
  const { at, source, creditsEnabled, omitted } = value;
  if (!isInt(at, 1) || !oneOf(source, ["fixed", "file"]) || typeof creditsEnabled !== "boolean" || !isInt(omitted, 0)) return null;
  if (!Array.isArray(value.accounts) || !Array.isArray(value.seats)) return null;
  const accounts = (value.accounts as unknown[]).map(accountRowOf);
  const seats = (value.seats as unknown[]).map(accountSeatOf);
  if (accounts.includes(null) || seats.includes(null)) return null;
  return { at, source, creditsEnabled, accounts: accounts as AccountRow[], seats: seats as AccountSeatRow[], omitted };
}

function accountActionOf(value: unknown): AccountAction | null {
  if (!isRecord(value) || !exactKeys(value, ["schema", "outcome", "account", "method", "seat", "until", "effect", "switching"]) || value.schema !== ACCOUNT_ACTION_SCHEMA) return null;
  const { outcome, account, method, seat, until, effect, switching } = value;
  if (!oneOf(outcome, ACCOUNT_WRITES.flatMap((command): readonly AccountOutcome[] => ACCOUNT_OUTCOMES[command])) || !(account === null || isAlias(account))) return null;
  if (!isNullOr(method, ACCOUNT_METHODS) || !isNullOr(seat, ACCOUNT_SEAT_NAMES) || !isTimeOrNull(until) || !isNullOr(effect, ["used", "blocked"]) || typeof switching !== "boolean") return null;
  if ((outcome === "picked") !== (until !== null) || (until === null) !== (effect === null)) return null;
  return { outcome, account, method, seat, until, effect, switching };
}

// 답 한 줄(줄바꿈 뺀 것). 꼴이 하나라도 다르면 null이다(모르는 칸, 모르는 사유, 판이 다른 상태).
export function parseReply(line: string): AdminReply | null {
  const value = objectOf(line);
  if (value === null) return null;
  if (value.reply === "status") {
    const withSignals = exactKeys(value, ["reply", "status", "signals"]);
    if ((!exactKeys(value, ["reply", "status"]) && !withSignals) || !isRecord(value.status)) return null;
    const signals = withSignals ? signalsOf(value.signals) : null;
    if (withSignals && signals === null) return null;
    const status = value.status;
    if (!exactKeys(status, ["schema", "alive", "queued", "running", "diagnosis", "stop", "stopGeneration", "intakeOpen"]) || status.schema !== STATUS_SCHEMA) return null;
    if (!validStatus(status)) return null;
    // 칸마다 옮긴다(판 칸과 받은 객체를 싣지 않는다).
    return {
      kind: "status",
      status: {
        alive: status.alive,
        queued: status.queued,
        running: status.running,
        diagnosis: status.diagnosis,
        stop: status.stop,
        stopGeneration: status.stopGeneration,
        intakeOpen: status.intakeOpen,
      },
      ...(signals !== null ? { signals } : {}),
    };
  }
  if (value.reply === "test_job") {
    if (!exactKeys(value, ["reply", "outcome", "ref"])) return null;
    if (!(TEST_JOB_OUTCOMES as readonly unknown[]).includes(value.outcome) || typeof value.ref !== "string" || !UUID.test(value.ref)) return null;
    return { kind: "test_job", outcome: value.outcome as TestJobOutcome, ref: value.ref };
  }
  if (value.reply === "holds") {
    if (!exactKeys(value, ["reply", "holds"])) return null;
    const holds = holdsOf(value.holds);
    return holds === null ? null : { kind: "holds", holds };
  }
  if (value.reply === "runs") {
    if (!exactKeys(value, ["reply", "runs"])) return null;
    const runs = runsOf(value.runs);
    return runs === null ? null : { kind: "runs", runs };
  }
  if (value.reply === "release") {
    if (!exactKeys(value, ["reply", "release"])) return null;
    const release = releaseOf(value.release);
    return release === null ? null : { kind: "release", release };
  }
  if (value.reply === "accounts") {
    if (!exactKeys(value, ["reply", "accounts"])) return null;
    const accounts = accountsOf(value.accounts);
    return accounts === null ? null : { kind: "accounts", accounts };
  }
  if (value.reply === "account_action") {
    if (!exactKeys(value, ["reply", "action"])) return null;
    const action = accountActionOf(value.action);
    return action === null ? null : { kind: "account_action", action };
  }
  if (value.reply === "refused" && value.reason === "ledger_refused" && exactKeys(value, ["reply", "reason", "refusal"])) {
    return oneOf(value.refusal, LEDGER_REFUSALS) ? { kind: "refused", reason: "ledger_refused", refusal: value.refusal } : null;
  }
  if (!exactKeys(value, ["reply", "reason"])) return null;
  if (value.reply === "unknown" && (UNKNOWN_REASONS as readonly unknown[]).includes(value.reason)) return { kind: "unknown", reason: value.reason as UnknownReason };
  if (value.reply === "refused" && (REFUSED_REASONS as readonly unknown[]).includes(value.reason)) return { kind: "refused", reason: value.reason as RefusedReason };
  return null;
}
