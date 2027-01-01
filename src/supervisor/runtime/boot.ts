// 감독 프로세스의 조립. 재료 → 등록표 → 장부·복원기 → 순서기·서버·발급·내보내기 포트·답 줄 → 주기·TLS 재료 다시 읽기의 차례로 띄우고,
// 끝낼 때 "다시 읽기 멈춤 → 발급 닫기 → 서버 닫기 → 장부 닫기" 차례를 밟는다. 설명 문서는 boot.md다.
// 환경을 읽지 않는다. 실제 파일·장부 열기·서버 시작·시계·타이머·난수는 진입점(src/main/supervisor.ts)이 포트로 넘긴다.
//
// 이 파일이 지키는 것:
// 1. 프로세스 하나 = 장부 열기 하나 = 공유 시계 하나 = 복원기 하나 = 서버 하나 = 순서기 하나. 다시 열거나 바꿔 끼우지 않는다.
//    장부를 쓸 수 없게 됐거나, 결과 보관소에 잇달아 쓰지 못했거나, 낸 접수 허가가 버려졌거나, 박자·복원 단계가 기한을 넘기거나 거부되면 끝 차례를 밟고 96으로 끝내
//    재시작(새 장부 열기·새 복원기)에 맡긴다. 5단계가 필수 실행기 빠짐만으로 닫혔다가 그 실행기가 모두 돌아오면 끝 차례를 밟고
//    99로 끝내 같은 재시작에 맡긴다(고장 아님, D-197). 실제 현관의 풀기 확정은 그 바로 답을 실은 뒤 100으로 끝낸다(고장 아님, D-217·D-221).
//    현관의 정지 준비·정지 확정이 버린 허가는 끝낼 사유가 아니다: 닫힌 채 계속 돈다(D-221).
// 2. 연결을 받기 전에 거를 것(재료, 등록표, 장부, 결과 폴더, 순서기 정책)은 서버를 시작하기 전에 거른다. 서버를 연 뒤의 실패는
//    서버를 닫고 장부를 닫은 뒤에 코드를 돌려준다.
// 3. 서버가 돌려준 뒤의 같은 동기 구간에서 발급·내보내기 포트·답 줄을 만든다. 그 전의 deliver는 던져 그 연결을 닫는다(받지 않는다).
// 4. 복원 단계는 주기마다 하나씩 부르고(이미 도는 단계가 있으면 부르지 않는다), 받아들인 단계만 센다. 순서기는 5단계를, 답 줄과
//    D-90 박자는 2단계를 받아들인 뒤에만 연다.
// 5. 기한이 있는 기다림은 일을 부르기 전에 절대 기한을 정하고(runBy), 결과를 받아들이는 순간의 단조 시각으로 판정한다(waitUntil).
//    일의 동기 비용도 기한 안에 든다. 정각 이후면 타이머보다 먼저 처리된 결과여도 만료다. 현관 답은 복원기에 넘기기 전에 단계 기한을 본다.
// 6. 효과의 문은 둘이다. 박자 유효 문(effectsOpen): 끝 코드가 정해졌거나, 진행 중인 박자의 기한이 지났거나, 장부를 쓸 수 없거나,
//    받아들인 허가가 사라졌거나 받아들이지 않은 허가가 있으면 닫힘이다. 접수 문(intake): 박자 유효 문에 복원기의 접수를 더한다.
//    기존 실행의 정리(종료·조회·끊김·D-90·재전송)는 박자 유효 문만, 새 일(접수·시작·갱신·자격 값)과 결과 판정은 접수 문을 본다. D-90의 새 인사
//    닫기(연결 하나 닫기)는 발급 깃발과 박자 유효 문을 함께 본다(서버는 발급 깃발을 모른다). 박자 여섯은
//    장부에 쓰기 직전(마지막 외부 호출 뒤의 같은 동기 구간)에 박자 유효 문을 다시 본다(beatValid 포트).
import type { KeyObject } from "node:crypto";
import { executorName, parsePrincipal, type Role, ROLES } from "../../contract/v1/index.ts";
import type { Envelope, SealInput } from "../../contract/v2/index.ts";
import {
  type InputRecord,
  type Ledger,
  type OpenOptions,
  type OpenResult,
  type PeerContractAnswer,
  type PublicationPort,
  type Read,
  type RestorePorts,
  Restorer,
  RestoreStepError,
  type StopAuthorityPort,
} from "../../ledger/index.ts";
import type { CredentialFiles, CredentialRefPolicy } from "../accounts/credential-ref.ts";
import { createAccountNote } from "../accounts/note.ts";
import { type AccountRecorder, createAccountRecorder } from "../accounts/record.ts";
import { ACCOUNT_REGISTRY_LIMITS, type AccountRegistry, accountRegistry, fixedRegistry } from "../accounts/registry.ts";
import { createAccountSelect, createSessionCredentialGate, createSessionSelect, switchesAccount, switchRefusal } from "../accounts/select.ts";
import { createAccountWatch } from "../accounts/watch.ts";
import { roleCredentialPort } from "../dispatch/role-credential.ts";
import { type AssignLoopPolicy, assignAndStartTick, type CandidateSource, candidateName, type FactSource, mismatchedWorkers, startableRuns, type TickResult, type WithheldSource } from "../dispatch/assign-loop.ts";
import type { CancelDelivery } from "../dispatch/cancel.ts";
import { lifeTick } from "../dispatch/life-loop.ts";
import { linkLossTick } from "../dispatch/link-loss.ts";
import type { Random } from "../dispatch/ports.ts";
import type { AnswerSettlement, LedgerAlarm } from "../dispatch/receipts.ts";
import { resendTick } from "../dispatch/resend.ts";
import { createSessionInput, type SessionInputSender, type SessionInputTick, type SessionReceiptResult } from "../dispatch/session-input.ts";
import { createToolCalls, type ToolCalls } from "../dispatch/tool-calls.ts";
import { rotationBoundaryAt, type SessionLoopPolicy, type SessionTickResult, sessionTick } from "../dispatch/session-loop.ts";
import { checkingRunIds, createResultWaitAlarm, createStoppedAnswerBook, RESULT_WAIT_ALERT_MS, type ResultCheckTickResult, resultCheckTick } from "../dispatch/result-check.ts";
import { createRehelloMemory, type UnreceivedRehello, type UnreceivedTickResult, unreceivedTick } from "../dispatch/unreceived.ts";
import { createKnowledge, type Knowledge } from "../knowledge/knowledge.ts";
import { openLearnedFiles } from "../learned/files.ts";
import { createLearned } from "../learned/index.ts";
import type { LearnedPorts } from "../learned/types.ts";
import { createSearchMemory, type SearchMemory } from "../memory/search-memory.ts";
import { openMemoFiles } from "../memos/files.ts";
import { createMemos, type MemoMode } from "../memos/memos.ts";
import type { LifecyclePolicy } from "../scheduler/lifecycle.ts";
import { acceptArtifact, type ArtifactStore, openArtifactStore } from "../scheduler/artifact-store.ts";
import type { FileBackendAnswer, FileBackendOptions } from "../scheduler/result-store-file.ts";
import { ROLE_POLICIES } from "../roles/policy.ts";
import { type Answer, type AttachedWorkers, AUTHOR_ROLE, READER_ROLE, REVIEW_ROLE, type ToolConfig, type ToolPolicyPort, type ToolPorts } from "../scheduler/tools.ts";
import { scanText } from "../../secret-scan/scan.ts";
import { ledgerAnswers, ledgerPublicationRequests } from "../frontdoor/answers.ts";
import { readPublicationAsk } from "../frontdoor/asked-publication.ts";
import { type BlockedNotice, createBlockedNotice } from "../frontdoor/blocked-notice.ts";
import { ledgerCandidates } from "../frontdoor/candidates.ts";
import { readAskedPull } from "../frontdoor/pull-request.ts";
import { readRepositoryBase } from "../frontdoor/repository-base.ts";
import { type LedgerEffects, ledgerAuthority, ledgerEffects } from "../frontdoor/effects.ts";
import { createFrontDoorLink, FRONT_DOOR_PEER, type FrontDoorLink, type Inbound, linkFrontPeers, linkRecoveryQueries } from "../frontdoor/link.ts";
import { createSourceReader } from "../frontdoor/sources.ts";
import { BACKOFF_MAX_BEATS, createTestReply, type TestReply, testReplyMarks } from "../frontdoor/test-reply.ts";
import { recoveryPorts } from "../frontdoor/recovery.ts";
import type { Candidate, ConnectionSettings } from "../transport/connections.ts";
import { createFrontDoorReceiver, type FrontDoorReceiver } from "../transport/frontdoor-socket.ts";
import { createLedgerCopyReceiver, DEFAULT_REQUEST_WAIT_MS, DEFAULT_TRANSFER_WAIT_MS } from "../transport/ledger-copy-socket.ts";
import { frontDoorPairProblem, ledgerCopyPairProblem } from "../transport/tls-server.ts";
import { type ExecutorSlot, RegistryState, type RegistrySettings, SESSION_SLOT } from "../transport/registry.ts";
import type { ConnectionServer, ConnectionServerOptions, Delivered, StartResult } from "../transport/server.ts";
import { type AnswerLines, type AnswerNote, createAnswerEvidenceBook, createAnswerLines } from "./answers.ts";
import { ACCOUNT_WAITS, selectAccount } from "../accounts/fixed.ts";
import { type BriefDesk, createBriefDesk } from "../dispatch/brief-send.ts";
import { type BundleDesk, createBundleDesk } from "../dispatch/bundle-send.ts";
import { registrationsFrom, sessionPolicyFrom } from "./assign-policy.ts";
import { authorFactSource, authorPort, type AuthorSettings, authorSettingsFit, withAuthor, withAuthorPolicy } from "./author-assign.ts";
import { diagnosisUsage } from "./diagnosis-usage.ts";
import { roleUsage } from "./role-usage.ts";
import { DIAGNOSIS_BRIEF_MAX_CHARS, DIAGNOSIS_ROLE, type DiagnosisSettings, diagnosisFactSource, diagnosisToolPolicy } from "./diagnosis-assign.ts";
import { publicationWork, reviewBundleReader, reviewFactSource, reviewPort, type ReviewSettings, reviewSettingsFit, withReview } from "./review-assign.ts";
import { pullPublicationWork, pullReviewBytes, pullReviewFactSource, pullReviewPort, type PullReviewSettings, pullReviewSettingsFit, pullRunOf, runPurpose, withPullReview } from "./pull-assign.ts";
import { readerFactSource, readerPort, type ReaderSettings, readerSettingsFit, readerTokens, withReader } from "./reader-assign.ts";
import { testFactSource } from "./test-assign.ts";
import { type BeatReport, type Cycle, type CycleBeats, type CyclePolicy, createCycle, type Step } from "./cycle.ts";
import { createEraseWiring } from "./erase-tool-wiring.ts";
import { createIssuance, type Issuance } from "./issuance.ts";
import { createPeers, type FrontPeers } from "./peers.ts";
import { createQueryBook, createResultWaitQueries } from "./query-book.ts";
import { createSharedClock, type PeekableClock } from "./shared-clock.ts";
import { createSigning, SigningKeyError, type SupervisorSigning } from "./signer.ts";
import { createWireSink, type WireSink } from "./sink.ts";
import { createStoreProbe, probeStore, STORE_PROBE_EVERY_MS } from "./store-probe.ts";
import { createStoreSweeps } from "./store-sweeps.ts";
import { MATERIAL_RELOAD_EVERY_MS, type MaterialRead, type MaterialReloader, startMaterialReload } from "./material-reload.ts";
import { briefReader, createToolPorts, pullReviewReader } from "./tools-adapter.ts";
import { attachedWorkersOf, createWorkerWiring, type ReadBase, type ReadPull, type WorkerWiring } from "./worker-tool-wiring.ts";
import { createWorkerWatch, heldByRole } from "./worker-watch.ts";
import { createReplyWiring, type ReplyWiring } from "./reply-tool-wiring.ts";
import { createPublicationWiring } from "./publication-tool-wiring.ts";
import type { AdminSources } from "../admin/status.ts";
import type { AccountNote, AccountPorts } from "../admin/accounts.ts";
import type { ReleaseNote, ReleasePorts } from "../admin/release.ts";
import type { TestJobPorts } from "../admin/test-job.ts";

// 종료 코드. 0은 요청된 멈춤(SIGTERM 등)을 끝 차례까지 마쳤을 때뿐이다. 64·69는 이미지의 다른 진입점, 81~89는 작업자 실행기가 쓴다.
export const SUPERVISOR_EXIT = {
  // 진입점: 환경이 없거나 꼴이 틀렸다. 조립의 설정 값이 틀린 것도 여기다.
  config: 91,
  // TLS 인증서·키, 신뢰 묶음, 서명 개인 키를 읽지 못했거나 비었거나 꼴이 틀렸다.
  material: 92,
  // 등록표 파일을 읽지 못했거나 적용이 거절됐다(환경 이름 불일치 포함).
  registry: 93,
  // 장부를 열지 못했거나(not_initialized 포함, 첫 설치로 넘어가지 않는다) 결과 보관 폴더가 틀렸거나 쓸 수 없거나 복원기를 만들지 못했다.
  ledger: 94,
  // 순서기 정책이 범위 밖이거나 서버를 시작하지 못했거나 조립 생성자가 던졌다.
  server: 95,
  // 띄운 뒤 끝 차례를 밟아 끝냈다(장부 고장, 결과 보관소에 쓰지 못함, 허가 폐기, 박자·복원 단계의 거부·기한 넘김, 끝 차례의 실패).
  fatal: 96,
  // 끝 차례를 밟지 못하고 끝났다(처리하지 않은 거부·예외). 진입점만 쓴다.
  uncaught: 97,
  // 고장이 아니다: 5단계가 필수 실행기 빠짐만으로 닫힌 뒤 빠졌던 필수 실행기가 모두 다시 붙어 끝 차례를 밟았다. 재시작한 프로세스의
  // 2단계가 그 실행기를 센다(D-197). 96과 나눠야 경보·안내가 진짜 고장과 섞이지 않는다. 98은 같은 파드의 결과 폴더 준비(init)가 쓴다.
  rejoined: 99,
  // 고장이 아니다: 실제 현관의 풀기 확정(released)을 이 프로세스의 처리기가 적용했고 그 바로 답을 실은 뒤 끝 차례를 밟았다. 풀어도 접수는
  // 새 복원 시도가 마쳐야 열리므로 다시 여는 길이 재시작이다(D-217·D-221). 정지 준비·정지 확정은 끝내지 않는다. 96과 나누는 까닭은 99와 같다.
  frontdoor_restart: 100,
} as const;

export type BootStep = "config" | "material" | "registry" | "ledger" | "server" | "aborted";

// 실제 현관 링크의 답 기다림은 복원 단계 기한에서 이만큼 짧다. 붙었지만 답하지 않는 현관의 물음이 단계 기한(96)보다 먼저 링크의
// timeout(모름)으로 끝나야 같은 단계를 다음 주기에 다시 부른다: 같게 두면 링크 타이머는 단계 기한을 정한 뒤에 걸려 늘 단계 기한이
// 먼저 지나고, 멎은 현관 하나가 재시작 고리(경보)를 만든다. 5초는 단계 기한을 정한 때부터 링크가 물음을 싣기까지(장부 읽기·봉하기)와
// 답이 온 뒤 복원기가 반영하기까지의 여유다. 4단계는 게시 여럿이 기한 하나를 나눠 쓰므로 여럿이 멎으면 그 단계만은 기한을 넘겨 96이다.
export const FRONT_REPLY_MARGIN_MS = 5_000;

// 현관 조각(O08)이 채울 포트. 현관이 없으면 셋 다 던져(모름) 복원 1단계가 실패하고 감독은 닫힌 채 듣는다(D-76).
export interface FrontDoorPorts {
  readonly stopAuthority: StopAuthorityPort;
  readonly publications: PublicationPort;
  readonly peers: FrontPeers;
  // 시험 현관 대역(D-109, frontdoor/test-double.ts)만 채운다. 받은 시각(장부 시계)으로 장부에 넣을 시험 소유자 입력 하나를 만든다.
  // 없으면(운영) 조립은 이 자리에서 아무것도 읽지 않는다. 넣는 차례는 아래 admitTestInput이다.
  readonly testInput?: (receivedAt: number) => InputRecord;
}

// 실제 현관(O08). 조립이 현관 수신(transport/frontdoor-socket.ts)을 연결 서버에 잇고 연결마다 현관 링크(frontdoor/link.ts)를 만들어,
// 복원 포트·2단계 이웃 행·효과 처리기·세대 권위 값을 그 링크와 이 프로세스의 장부로 채운다. 키는 포트로만 받는다(키 파일을 읽는 것은 진입점).
// 함정: 진입점은 실제 현관을 받는 클러스터 이름의 닫힌 목록(main/supervisor.ts의 LIVE_FRONT_DOOR_ENVIRONMENTS)에서만 이것을 고른다. 필수 이웃은 현관 하나여야 한다(D-222, 조립이 거른다).
export interface LiveFrontDoor {
  readonly kind: "live";
  // 받을 현관의 네임스페이스(배포 값). 연결 서버의 frontDoorNamespace로 넘긴다.
  readonly namespace: string;
  // 감독의 v2 효과 서명. FRONTDOOR_CONTRACT.seal(input, 감독 v2 개인 키) 그대로여야 한다. 키 재료는 이 포트의 구현만 쥔다.
  // 두 키 포트는 this에 기대지 않는 함수여야 한다: 조립이 부르지 않고 링크에 그대로 넘긴다.
  readonly seal: (input: SealInput) => Envelope;
  // 현관의 효과 서명 공개 키. undefined면 현관의 봉투는 모두 unknown_sender다.
  readonly frontDoorKey: () => KeyObject | undefined;
}

// 진입점이 넘기는 현관: 포트 셋(현관 전의 모름, 시험 대역)이거나 실제 현관.
export type FrontDoorSource = FrontDoorPorts | LiveFrontDoor;

const isLiveFrontDoor = (source: FrontDoorSource): source is LiveFrontDoor => (source as { kind?: unknown }).kind === "live";

export interface SupervisorTiming {
  // 주기. 박자가 끝난 뒤 이만큼 쉬고 다음 박자를 부른다. 수명 박자가 갱신 구간(기본 7000ms) 안에서 여러 번 돌 만큼 짧게.
  readonly beatEveryMs: number;
  // 박자 하나의 기한. 넘기면 96(박자는 멈출 수 없으므로 끝 차례도 그 박자를 기한까지만 기다린다).
  readonly beatWaitMs: number;
  // 복원 단계 하나의 기한. 넘기면 96(복원기는 그 단계를 쥔 채라 같은 복원기로 다시 부를 수 없다).
  readonly restoreStepWaitMs: number;
  // 기동의 기다림(파일 읽기 하나, 서버 시작) 하나의 기한.
  readonly startupWaitMs: number;
  // 끝 차례(issuance.shutdown)의 기한. 넘기면 96.
  readonly stopWaitMs: number;
}

export interface SupervisorSettings {
  readonly listen: { readonly host: string; readonly port: number };
  readonly files: { readonly certificate: string; readonly privateKey: string; readonly trustBundle: string; readonly signingKey: string; readonly registry: string };
  readonly ledgerPath: string;
  readonly resultDir: string;
  readonly maxResultRecordBytes: number;
  readonly registry: RegistrySettings;
  // 실행기 밖의 필수 이웃(현관, 관측 중계). 등록표의 활성 세션 실행기와 합쳐 복원기의 requiredPeers가 된다. 실제 현관(LiveFrontDoor)이면 현관
  // 하나(FRONT_DOOR_PEER)만 받는다(D-222): 현관 링크는 자기 행만 내므로 다른 이웃이 있으면 2단계가 늘 peer_unconfirmed로 닫힌다.
  readonly otherPeers: readonly string[];
  // 실행기의 인사에서 기대하는 정책 revision. 복원 2단계의 정책 대조에 쓴다.
  readonly expectedPolicyRevision: string;
  readonly credentials: CredentialRefPolicy;
  readonly assign: AssignLoopPolicy;
  readonly life: LifecyclePolicy;
  readonly cycle: CyclePolicy;
  readonly connection: ConnectionSettings;
  readonly maxPendingWriteBytes: number;
  readonly timing: SupervisorTiming;
  // 시험 작업 넣기(D-98·D-101). 참일 때만 관리 통로에 장부 쓰기 포트를 만든다. 없으면 꺼짐이다. 운영 값에서는 켜지 않는다(README "감독 관리 통로").
  readonly testJobs?: boolean;
  // 시험 배정 값(O-D). 참일 때만 배정 전 사실을 시험 공급자(test-assign.ts)로 채운다. 없으면 사실은 모두 모름이다. 운영 값에서는 켜지 않는다
  // (README "시험 배정 값"). 실행 계획·요청 한도는 assign 칸에 진입점이 넣는다.
  readonly testAssign?: boolean;
  // 진단 배정의 값(diagnosis-assign.ts). 있고 활성 진단 실행기가 등록돼 있을 때만 작업자 도구 넷을 잇는다. 없으면 대화만 된다.
  readonly diagnosis?: DiagnosisSettings;
  // 작성 배정의 값(author-assign.ts). 진단 설정 위에만 더한다. 활성 작성 실행기까지 있을 때만 작성 부탁을 받고, 없으면 진단만
  // 있을 때와 같다.
  readonly author?: AuthorSettings;
  // 자체 리뷰 배정의 값(review-assign.ts). 작성 설정 위에만 더한다. 작성이 켜졌고 활성 리뷰 실행기까지 있을 때만 리뷰의 부탁을 받는다.
  readonly review?: ReviewSettings;
  // 공개 PR 리뷰 배정의 값(pull-assign.ts). 진단 설정 위에만 더하고 작성, 자체 리뷰와는 따로다. 활성 리뷰 실행기까지 있을 때만 PR 리뷰의 부탁을 받는다.
  readonly pullReview?: PullReviewSettings;
  // 격리 읽기 배정의 값(reader-assign.ts). 진단 설정 위에만 더하고 작성과는 따로다. 활성 읽기 실행기까지 있을 때만 읽기의 부탁을 받는다.
  readonly reader?: ReaderSettings;
  // 시험 고정 답(D-233, frontdoor/test-reply.ts). 참이고 실제 현관일 때만 표식 배정과 처리 루프를 조립한다. 없으면 꺼짐이다. 진입점은
  // OLIVE_ENVIRONMENT=vm, 실제 현관, 대역 꺼짐일 때만 참을 넘긴다(README "시험 고정 답"). 실제 현관이 아닌데 참이면 설정 오류다.
  readonly testReply?: boolean;
  // 결과 기다림 경보(D-151)의 한도(ms, 양의 정수). checking에 이만큼 머문 실행마다 감독 로그에 경보 한 줄을 남긴다. 판정은 하지 않는다.
  // 없으면 잠정 기본값 RESULT_WAIT_ALERT_MS다(T1 다음 바퀴 실측 뒤 정한다).
  readonly resultWaitAlertMs?: number;
  // 장부 사본 작업(D-266)의 네임스페이스. 있을 때만 연결 서버에 사본 내주기(transport/ledger-copy-socket.ts)를 잇는다. 없으면 사본 작업
  // 인증서는 identity_mismatch로 거절된다(기본 꺼짐). 꼴이 틀리면 설정 오류다.
  readonly ledgerCopyNamespace?: string;
  // 계정 등록 설정(accounts/registry.ts)의 파일 경로. 관리 통로의 계정 명령과 계정 바꾸기(accountSwitching)가 본다. 세션은 assign.accounts의 고정 계정으로 돈다.
  // 없으면 그 고정 계정 하나가 등록이다. 있는데 읽지 못하거나 틀리면 설정 오류다: 고정 계정으로 물러나면 관리자가 보는 등록이 배포한 설정과 달라진다.
  readonly accountRegistryFile?: string;
  // 모델의 실패를 계정 상태로 적는가(accounts/record.ts). 참일 때만 그 부품을 만든다. 적힌 상태는 accountSwitching이 참일 때만 배정의 계정을 바꾼다.
  readonly accountRecord?: boolean;
  // 작업자의 배정이 장부의 상태를 보고 고른 계정을 쓰는가(accounts/select.ts). accountRecord가 참일 때만 받는다. 없으면 고정 계정이다.
  readonly accountSwitching?: boolean;
  // 진단 메모를 30일 남기는가(memos/memos.ts). 없으면 새로 담지 않는다. purge는 담지 않고 남은 것을 모두 지운다. 이미 담긴 메모의 만료와 잊기는 이 값과
  // 상관없이 돈다.
  readonly memoKeep?: Exclude<MemoMode, "off">;
  // 지난 일을 찾는 도구(memory/search-memory.ts)를 세션에 잇는가. 참이고 실제 현관과 세션 정책이 있을 때만 잇는다. 진단 배정과는 따로다. 메모는 memoKeep이
  // on일 때만 찾는다.
  readonly searchMemory?: boolean;
  // 그 도구에 관리자가 병합한 지식 글의 범위(knowledge/knowledge.ts)를 잇는가. searchMemory가 참일 때만 받는다. 없으면 현관에 묻지 않는다.
  readonly knowledge?: boolean;
  // 대화에서 배운 문장을 쓰는가(learned/index.ts). knowledge가 참일 때만 받는다. 이미 저장한 문장의 정리는 이 값과 상관없이 돈다.
  readonly learn?: boolean;
  // 본체가 시작 알림이라고 적은 글을 현관에 목적 start로 내는가(frontdoor/reply-tool.ts의 starts). 현관이 그 목적을 받을 때만 켠다.
  readonly replyStart?: boolean;
  // 확인 카드로 물을 보호 파일(src/author/protected-paths.json의 card_files와 publication-judge.ts의 REPOSITORY_PROTECTED)을 고친 변경을 현관까지 내는가.
  // 없으면 보호 파일을 모두 거절한다. 현관이 카드를 띄울 수 있을 때만 켠다.
  readonly cardPaths?: boolean;
  // 통과한 변경의 답에 파일 이름과 작성 모델의 설명을 싣는가(scheduler/author-notes.ts). 없으면 상태만 준다. 이 칸을 아는 본체를 먼저 켠다.
  readonly changeNotes?: boolean;
}

export type LogFields = Readonly<Record<string, string | number | boolean | null>>;

// 박자 여섯의 함수. 시험이 각 박자에 넘긴 포트(박자 유효 문)를 보려고 바꿔 끼운다.
export interface BeatTicks {
  readonly linkLoss: typeof linkLossTick;
  readonly resultCheck: typeof resultCheckTick;
  readonly life: typeof lifeTick;
  readonly resend: typeof resendTick;
  readonly unreceived: typeof unreceivedTick;
  readonly assign: typeof assignAndStartTick;
  // 세션 박자. 순서기의 박자가 아니라 배정 박자 뒤에 같은 자리에서 부른다(세션 대상이 있을 때만).
  readonly session: typeof sessionTick;
}

// 같은 객체가 넘어가는지 시험이 보려고 바꿔 끼우는 생성자. 운영은 넘기지 않는다(기본값이 실제 생성자다).
export interface SupervisorMakers {
  readonly sharedClock: typeof createSharedClock;
  readonly restorer: (ledger: Ledger, ports: RestorePorts, clock: () => number, requiredPeers: readonly string[]) => Restorer;
  readonly cycle: typeof createCycle;
  readonly queries: typeof createQueryBook;
  readonly issuance: typeof createIssuance;
  readonly sink: typeof createWireSink;
  readonly lines: typeof createAnswerLines;
  readonly ticks: BeatTicks;
  // 실제 현관에서만 부른다. 처리기는 프로세스에 하나, 수신은 하나, 링크와 권위 값은 연결마다 하나다.
  readonly frontDoorEffects: typeof ledgerEffects;
  readonly frontDoorAuthority: typeof ledgerAuthority;
  readonly frontDoorReceiver: typeof createFrontDoorReceiver;
  readonly frontDoorLink: typeof createFrontDoorLink;
  // 세션 정책과 실제 현관이 함께 있을 때만 부른다(프로세스에 하나).
  readonly sessionInput: typeof createSessionInput;
  // 세션 입력 송신기와 같은 조건에서만 부른다(프로세스에 하나).
  readonly toolCalls: typeof createToolCalls;
  readonly storeProbe: typeof createStoreProbe;
  // 배정이 역할의 계정을 고르는 함수. 역할 표가 방식을 비워 둔 역할(자체 리뷰)의 길을 시험이 끝까지 돌려 볼 때만 바꾼다.
  readonly selectAccount: typeof selectAccount;
}

const MAKERS: SupervisorMakers = {
  sharedClock: createSharedClock,
  restorer: (ledger, ports, clock, requiredPeers) => new Restorer(ledger, ports, clock, { requiredPeers }),
  cycle: createCycle,
  queries: createQueryBook,
  issuance: createIssuance,
  sink: createWireSink,
  lines: createAnswerLines,
  ticks: { linkLoss: linkLossTick, resultCheck: resultCheckTick, life: lifeTick, resend: resendTick, unreceived: unreceivedTick, assign: assignAndStartTick, session: sessionTick },
  frontDoorEffects: ledgerEffects,
  frontDoorAuthority: ledgerAuthority,
  frontDoorReceiver: createFrontDoorReceiver,
  frontDoorLink: createFrontDoorLink,
  sessionInput: createSessionInput,
  toolCalls: createToolCalls,
  storeProbe: createStoreProbe,
  selectAccount,
};

export interface SupervisorDeps {
  // 파일 하나를 바이트로 읽는다(계정 등록 설정·재료·등록표). limit을 주면 앞에서 그만큼만 읽고 멈춘다.
  readonly readFile: (path: string, limit?: number) => Promise<Uint8Array>;
  readonly openLedger: (path: string, options: OpenOptions) => OpenResult;
  readonly createResultBackend: (options: FileBackendOptions) => FileBackendAnswer;
  readonly startServer: (options: ConnectionServerOptions) => Promise<StartResult>;
  readonly credentialFiles: CredentialFiles;
  readonly frontDoor: FrontDoorSource;
  // 장부 시계의 원천(Unix epoch 밀리초). 이 파일이 공유 시계로 한 번 감싸 모든 소비자에 넘긴다.
  readonly wallNow: () => number;
  // 기다림의 기한과 끊김 판정을 재는 단조 시계(밀리초).
  readonly monoNow: () => number;
  // ms 뒤에 fire를 한 번 부른다. 돌려준 함수는 취소다. monoNow와 같은 시간 기준이어야 한다.
  readonly setTimer: (ms: number, fire: () => void) => () => void;
  // CSPRNG. 요청 ID·nonce·실행 ID가 모두 여기서 온다.
  readonly random: Random;
  // 한 줄 기록. 값·자격·봉투 본문을 싣지 않는다(이름·수·사유뿐). 던져도 무시한다.
  readonly log: (event: string, fields?: LogFields) => void;
  readonly make?: Partial<SupervisorMakers>;
}

export interface RunningSupervisor {
  // 끝 차례를 시작한다. 몇 번 불러도 같은 약속이다. 돌려주는 값은 done과 같다.
  stop(): Promise<number>;
  // 끝 차례가 끝난 뒤의 코드(0, 96, 99 또는 100).
  readonly done: Promise<number>;
  // 도구 처리기(scheduler/tools.ts)에 넘길 포트를 이 프로세스의 같은 장부·공유 시계·CSPRNG·연결 문·내보내기 포트로 만든다.
  // 처리기를 부르는 길(본체 도구 호출이 감독에 닿는 길)은 아직 없다. 그 조각은 이것만 쓰고, 처리기 문맥의 now도 여기의 now로 읽고,
  // 처리기 호출을 박자와 겹치지 않게 부른다.
  tools(policy: ToolPolicyPort, config: ToolConfig, observe: (event: CancelDelivery) => void): { readonly ports: ToolPorts; readonly now: () => number };
  // 관리 통로(src/supervisor/admin/)의 읽기 포트. 조립 상태, 복원기의 부작용 없는 상태 읽기, 공유 시계의 peek만 담는다(쓰기·송신·래치·하한 갱신 없음).
  readonly admin: AdminSources;
  // 관리 통로의 시험 작업 넣기 포트(장부 쓰기 recordToolRequest 하나와 그 문). 설정(testJobs)이 켜졌을 때만 있고, 꺼져 있으면 null이다.
  readonly testJob: TestJobPorts | null;
  // 관리 통로의 자리 풀기 포트(장부 쓰기 closeRunByOperator·abandonResult·releaseSlotHold·waiveFinalize, 고장을 표시하지 않는 읽기, 그 문, 기록). 설정 없이 늘 있다(운영 관리 기능, D-91).
  readonly release: ReleasePorts;
  // 관리 통로의 계정 포트(장부 쓰기 넷, 고장을 표시하지 않는 읽기 하나, 등록 설정, 고른 때의 시계, 그 문, 기록). 설정 없이 늘 있다.
  readonly accounts: AccountPorts;
}

export type BootResult = { readonly ok: true; readonly running: RunningSupervisor } | { readonly ok: false; readonly step: BootStep; readonly code: number; readonly reason: string };

export type Waited<T> =
  | { readonly kind: "done"; readonly value: T }
  | { readonly kind: "failed"; readonly error: unknown }
  // 기한 정각 이후에 받아들였다(결과가 먼저 왔든 타이머가 먼저 왔든).
  | { readonly kind: "lapsed" }
  // 상한 타이머를 걸지 못했다.
  | { readonly kind: "unarmed" }
  | { readonly kind: "aborted" };

type Clocks = Pick<SupervisorDeps, "monoNow" | "setTimer">;

// 시각을 읽지 못하면 기한이 지난 것으로 본다(모름을 시간이 남은 것으로 읽지 않는다).
const pastLimit = (clocks: Clocks, limit: number): boolean => {
  try {
    const at = clocks.monoNow();
    return !(Number.isFinite(at) && at < limit);
  } catch {
    return true;
  }
};

// 기한이 있는 기다림 하나. 결과를 받아들이는 순간(성공·실패 모두) 단조 시각을 다시 보고 정각 이후면 lapsed다. 상한 타이머는 깨우는
// 수단이라, 일찍 불리면 남은 시간만큼 다시 건다. 함정: 정각에 결과와 타이머가 같은 차례에 서면 이벤트 루프가 고른 쪽이 이긴다. 결과 쪽에서
// 시각을 보지 않으면 기한이 지난 결과로 다음 단계에 들어간다. 진행 중인 작업은 취소하지 않는다(늦게 끝난 결과는 버린다).
export function waitUntil<T>(work: Promise<T>, limit: number, clocks: Clocks, signal?: AbortSignal): Promise<Waited<T>> {
  return new Promise((resolve) => {
    let ended = false;
    let cancel: () => void = () => {};
    const end = (outcome: Waited<T>) => {
      if (ended) return;
      ended = true;
      resolve(outcome);
      try {
        cancel();
      } catch {
        // 취소하지 못한 타이머가 늦게 불려도 정해진 결과는 바뀌지 않는다.
      }
    };
    const accept = (outcome: Waited<T>) => end(pastLimit(clocks, limit) ? { kind: "lapsed" } : outcome);
    const arm = () => {
      let left: number;
      try {
        left = Math.max(1, Math.ceil(limit - clocks.monoNow()));
        if (!Number.isFinite(left)) throw new RangeError("clock");
      } catch {
        return end({ kind: "unarmed" });
      }
      try {
        cancel = clocks.setTimer(left, () => (pastLimit(clocks, limit) ? end({ kind: "lapsed" }) : arm()));
      } catch {
        end({ kind: "unarmed" });
      }
    };
    work.then(
      (value) => accept({ kind: "done", value }),
      (error: unknown) => accept({ kind: "failed", error }),
    );
    if (signal?.aborted) return end({ kind: "aborted" });
    signal?.addEventListener("abort", () => end({ kind: "aborted" }), { once: true });
    if (!ended) arm();
  });
}

// 복원 2단계를 부르기 전에 필수 실행기가 연결 표에 모이기를 기다리는 상한(D-142, kickRestore). 기다리는 것은 필수 실행기가 정확히
// 하나일 때뿐이다(D-143, peerWaitOver). 감독이 다시 뜨면 붙어 있던 실행기는 끊겼다가 재접속 간격(1초부터 두 배씩, src/main/executor.ts)에
// 맞춰 다시 붙는다. 2단계를 부른 순간의 표만 세면 곧 붙을 실행기를 빠진 이웃으로 닫고 그 프로세스 동안 접수가 닫힌 채 남는다. 기다리는
// 동안은 2단계 전이라 답 줄의 보류 해제·D-90·박자 여섯(기존 실행의 정지 지시·상태 조회)이 그만큼 늦으므로, 그 지연을 이 값으로 묶는다.
// 끝나면 모였든 아니든 2단계를 부르고 2단계는 자기 기한을 새로 받는다.
const PEER_WAIT_MS = 25_000;

const isExecutorPeer = (peer: string): boolean => {
  const kind = parsePrincipal(peer)?.kind;
  return kind === "worker_executor" || kind === "session_executor";
};

const isPositive = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const TIMING_FIELDS = ["beatEveryMs", "beatWaitMs", "restoreStepWaitMs", "startupWaitMs", "stopWaitMs"] as const;
const UTF8 = new TextDecoder("utf-8", { fatal: true });

// 등록표 문서의 활성 실행기 행을 실행기 이름으로. 적용(RegistryState.apply)이 받아들인 같은 바이트에서만 부른다.
// 필수 이웃에는 세션 실행기만 넣고 작업자 실행기는 넣지 않는다: 필수 이웃이면 작업자 하나가 없거나 늦는 것만으로 대화 접수가 닫히고,
// 필수 실행기가 둘이 되어 2단계 앞에서 세션 실행기를 기다리지도 않는다. 빠진 작업자의 앞 실행은 장부의 실행 줄이 계속 자리를 막는다(boot.md).
// reviewers와 readers는 역할 표의 대상까지 맞는 행만이다: 다른 대상의 실행기에는 배정하지 못해, 그것만 보고 켜면 부탁을 받아 두고 끝내 맡기지 못한다.
function activeExecutors(content: Uint8Array): { readonly sessions: string[]; readonly workers: string[]; readonly diagnosis: string[]; readonly authors: string[]; readonly reviewers: string[]; readonly readers: string[]; readonly roles: readonly Role[] } {
  const doc = JSON.parse(UTF8.decode(content)) as { executors: { role: ExecutorSlot; instance: string; storage: string; active: boolean; target: string }[] };
  const active = doc.executors.filter((row) => row.active === true);
  const placed = (role: Role) => active.filter((row) => row.role === role && row.target === ROLE_POLICIES[role].target);
  const names = (rows: typeof active) => rows.map((row) => executorName(row.role, row.instance, row.storage));
  return { sessions: names(active.filter((row) => row.role === SESSION_SLOT)), workers: names(active.filter((row) => row.role !== SESSION_SLOT)), diagnosis: names(active.filter((row) => row.role === DIAGNOSIS_ROLE)), authors: names(active.filter((row) => row.role === AUTHOR_ROLE)), reviewers: names(placed(REVIEW_ROLE)), readers: names(placed(READER_ROLE)), roles: ROLES.filter((role) => active.some((row) => row.role === role)) };
}

// 배정 박자가 맡기지 못한 부탁과 시작하지 않은 실행 가운데 까닭이 작업자 실행기나 고를 계정 쪽에 있는 것. key는 같은 항목을 박자마다 되풀이해 적지 않게 묶는 이름이다.
function executorHolds(result: TickResult): { readonly key: string; readonly fields: LogFields }[] {
  const out: { key: string; fields: LogFields }[] = [];
  for (const start of result.kind === "ran" ? result.starts : (result.closed ?? [])) {
    if (start.outcome === "withheld" && (start.reason === "policy_mismatch" || start.reason === "not_attached" || start.reason === "profile_mismatch" || start.reason === "deadline_too_close")) out.push({ key: start.runId, fields: { runId: start.runId, reason: start.reason, executor: start.executorId } });
    if (start.outcome === "policy_stale" || start.outcome === "author_off" || start.outcome === "review_off" || start.outcome === "pull_off" || start.outcome === "reader_off" || start.outcome === "executor_absent" || start.outcome === "policy_mismatch" || start.outcome === "profile_mismatch" || start.outcome === "deadline_too_close" || start.outcome === "bundle_unusable") out.push({ key: start.runId, fields: { runId: start.runId, reason: start.outcome, closed: start.closed } });
  }
  for (const request of result.kind === "ran" ? result.requests : []) {
    if (request.outcome !== "skipped" || request.pick.kind !== "held") continue;
    // 고정 계정이 없는 까닭은 기동 기록(assign_inputs)에 있다. 여기는 고를 계정을 기다리는 까닭만 적는다.
    if (request.pick.reason === "no_account" && (ACCOUNT_WAITS as readonly string[]).includes(request.pick.account)) out.push({ key: request.ref, fields: { ref: request.ref, reason: request.pick.account } });
    if (request.pick.reason !== "no_executor") continue;
    out.push({ key: request.ref, fields: { ref: request.ref, reason: request.pick.reason, holds: tally(request.pick.holds.map((hold) => hold.reason)) } });
  }
  return out;
}

// 박자 보고의 요약. 결과 객체(실행 ID·상태가 든다)를 그대로 싣지 않고 갈래 이름만 싣는다.
// 세션 박자 결과의 한 줄. 이름과 사유만 싣는다(증거·자격 값 없음). null은 박자 함수가 던진 것이다.
// 세션 입력 보내기의 결과. 이름·ID만 싣는다(원문 없음).
function sessionInputSummary(result: SessionInputTick): LogFields {
  if (result.kind === "skipped") return { kind: result.kind, reason: result.reason };
  if (result.kind === "sent") return { kind: result.kind, inputJobId: result.inputJobId, runId: result.runId };
  return { kind: result.kind, inputJobId: result.inputJobId, reason: result.reason };
}

// 취소의 전달 결과. 이름과 ID만 싣는다.
function cancelSummary(note: CancelDelivery): LogFields {
  return { outcome: note.outcome, ref: note.ref, ...("runId" in note ? { runId: note.runId } : {}), ...("reason" in note ? { reason: note.reason } : {}) };
}

function sessionReceiptSummary(result: SessionReceiptResult): LogFields {
  switch (result.kind) {
    case "ignored":
    case "ledger_refused":
      return { kind: result.kind, reason: result.reason };
    case "applied":
      return { kind: result.kind, inputJobId: result.inputJobId, processedSeq: result.processedSeq, ack: result.ack };
    case "refused":
      return { kind: result.kind, refusal: result.refusal, resend: result.resend, ack: result.ack };
  }
}

function sessionSummary(result: SessionTickResult | null): LogFields {
  if (result === null) return { kind: "threw" };
  if (result.kind === "started") return { kind: result.start.kind, ...("reason" in result.start ? { reason: result.start.reason } : {}) };
  if (result.kind === "stopped") return { kind: "stopped", stops: result.stops.map((s) => `${s.cause}:${s.outcome}`).join(","), settles: result.settles.map((s) => s.outcome).join(",") };
  if (result.kind === "reports_settled") return { kind: "reports_settled", settles: result.settles.map((s) => s.outcome).join(",") };
  return { kind: result.kind, reason: result.reason };
}

function summarize(report: BeatReport): LogFields {
  if (report.kind === "skipped") return { kind: "skipped", reason: report.reason };
  const step = (value: { kind: string; reason?: string }) => (value.kind === "skipped" ? `skipped:${value.reason}` : value.kind);
  return {
    kind: "ran",
    serverTick: report.serverTick,
    clock: report.clock,
    linkLoss: step(report.linkLoss),
    ...resultCheckFields(report.resultCheck),
    life: step(report.life),
    resend: step(report.resend),
    ...unreceivedFields(report.unreceived),
    assign: report.assign.map(step).join(","),
    rereads: report.rereads.length,
    rereadCauses: tally(report.rereads.map((item) => `${item.beat}:${item.cause}`)),
  };
}

// 이름별 건수를 "이름=수" 꼴로 정렬해 한 칸에 싣는다. 이름은 박자 결과의 정해진 갈래뿐이다(실행 ID·요청 ID를 싣지 않는다).
function tally(names: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  return [...counts].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([name, count]) => `${name}=${count}`).join(",");
}

// D-90 박자의 결과. 항목마다 닫힘·거절·건너뜀(사유)·장부 고장을 세고, 멈춘 이유를 따로 싣는다. M1a가 이 기록으로 닫았는지를 가른다.
function unreceivedFields(value: Step<UnreceivedTickResult>): LogFields {
  if (value.kind === "skipped") return { unreceived: `skipped:${value.reason}` };
  if (value.kind === "threw") return { unreceived: "threw" };
  const result = value.result;
  if (result.kind === "not_run") return { unreceived: `not_run:${result.reason}` };
  const names = result.runs.map((run) =>
    run.outcome === "skipped" || run.outcome === "refused" || run.outcome === "ledger_failed" ? `${run.outcome}:${run.reason}` : run.outcome === "rehello" ? `rehello:${run.result}` : run.outcome,
  );
  return { unreceived: "ran", unreceivedOutcomes: tally(names), unreceivedHalted: result.halted };
}

// 장부 경보 한 줄의 칸과 반복을 가르는 열쇠. 열쇠가 null이면 거르지 않는다.
type LedgerAlert = { readonly key: string | null; readonly fields: LogFields };

// 장부가 답에 실은 닫힌 실행의 경보(D-127·D-128)를 기록 한 줄씩의 칸으로 옮긴다. 꼴은 result_check_alert와 같은 reason·runId이고,
// 영수증은 delivery(new·duplicate), 실행기의 답은 coverage(상태 보고와 그 밀린 사본은 partial, 인사는 full)를 더한다.
// 열쇠는 영수증이면 (실행 ID, 영수증 ID), 답이면 (실행 ID, 경보 이름)이다. 영수증 ID는 열쇠에만 쓰고 줄에 싣지 않는다(boot.md S44).
// unreadable은 열쇠가 없다: 답의 경보는 실행 ID가 null이라 열쇠를 만들면 서로 다른 읽기 실패가 한 열쇠로 뭉쳐 뒤 줄을 삼킨다.
function ledgerAlerts(note: AnswerNote): LedgerAlert[] {
  const alert = (alarm: LedgerAlarm, part: string, extra: LogFields): LedgerAlert => ({
    key: alarm.alarm === "unreadable" ? null : JSON.stringify([alarm.runId, part]),
    fields: { reason: alarm.alarm, runId: alarm.runId, ...extra },
  });
  const answer = (alarm: LedgerAlarm, coverage: string): LedgerAlert => alert(alarm, `answer:${alarm.alarm}`, { coverage });
  const applied = (settled: readonly AnswerSettlement[]): LedgerAlert[] =>
    settled.flatMap((item) => (item.settled === "applied" ? (item.alarms ?? []).map((alarm) => answer(alarm, item.answer.coverage)) : []));
  if (note.kind === "receipt") {
    const outcome = note.outcome;
    if ((outcome.outcome === "ack" || outcome.outcome === "applied_without_ack") && outcome.alarm !== undefined) return [alert(outcome.alarm, `receipt:${outcome.id}`, { delivery: outcome.delivery })];
    return [];
  }
  if (note.kind === "status") return note.outcome.outcome === "status_matched" ? applied(note.outcome.settled) : [];
  if (note.kind === "backlog") return note.outcome.outcome === "backlog_settled" ? applied(note.outcome.settled) : [];
  if (note.kind === "hello") return note.outcome.kind === "applied" ? (note.outcome.alarms ?? []).map((alarm) => answer(alarm, "full")) : [];
  return [];
}

// 결과 검사 박자의 결과. 실행마다 판정·대기·충돌·거절·장부 고장을 세고, 멈춘 이유를 따로 싣는다.
function resultCheckFields(value: Step<ResultCheckTickResult>): LogFields {
  if (value.kind === "skipped") return { resultCheck: `skipped:${value.reason}` };
  if (value.kind === "threw") return { resultCheck: "threw" };
  const result = value.result;
  if (result.kind === "not_run") return { resultCheck: `not_run:${result.reason}` };
  const names = result.runs.map((run) => (run.outcome === "refused" || run.outcome === "ledger_failed" ? `${run.outcome}:${run.reason}` : run.outcome));
  return { resultCheck: "ran", resultCheckOutcomes: tally(names), resultCheckHalted: result.halted };
}

export async function bootSupervisor(settings: SupervisorSettings, deps: SupervisorDeps, signal: AbortSignal): Promise<BootResult> {
  const make: SupervisorMakers = { ...MAKERS, ...deps.make };
  const log = (event: string, fields?: LogFields) => {
    try {
      deps.log(event, fields);
    } catch {
      // 기록 실패는 기동·종료에 영향을 주지 않는다.
    }
  };
  const fail = (step: BootStep, code: number, reason: string): BootResult => {
    log("boot_failed", { step, code, reason });
    return { ok: false, step, code, reason };
  };
  const aborted = (reason: string): BootResult => fail("aborted", 0, reason);
  const timing = settings.timing;
  for (const field of TIMING_FIELDS) if (!isPositive(timing?.[field])) return fail("config", SUPERVISOR_EXIT.config, `timing.${field}`);
  // 결과 기다림 경보(D-151)의 한도. 틀린 값은 기동 전에 설정 오류로 끝낸다: 조용히 기본값으로 바꾸면 넣은 값이 쓰이지 않는다.
  const waitLimit: unknown = settings.resultWaitAlertMs ?? RESULT_WAIT_ALERT_MS;
  if (!isPositive(waitLimit)) return fail("config", SUPERVISOR_EXIT.config, "resultWaitAlertMs");
  // 실제 현관의 설정. 필수 이웃은 현관 하나(D-222)이고 네임스페이스는 연결 서버가 받는 꼴이어야 한다. 틀리면 파일을 읽기 전에 설정 오류다:
  // 관측 중계가 남으면 2단계가 늘 peer_unconfirmed로 닫혀 접수가 조용히 열리지 않는다.
  const liveFront: LiveFrontDoor | null = isLiveFrontDoor(deps.frontDoor) ? deps.frontDoor : null;
  if (liveFront !== null) {
    const peers: unknown = settings.otherPeers;
    if (!Array.isArray(peers) || peers.length !== 1 || peers[0] !== FRONT_DOOR_PEER) return fail("config", SUPERVISOR_EXIT.config, "otherPeers");
    if (frontDoorPairProblem(true, liveFront.namespace) !== null) return fail("config", SUPERVISOR_EXIT.config, "frontDoor.namespace");
    if (timing.restoreStepWaitMs <= FRONT_REPLY_MARGIN_MS) return fail("config", SUPERVISOR_EXIT.config, "timing.restoreStepWaitMs");
  }
  // 시험 고정 답은 실제 현관에서만 연다. 현관 없음·대역에서 참이면 조용히 끄지 않고 설정 오류로 끝낸다(켜는 사람이 원인을 찾게).
  if (settings.testReply === true && liveFront === null) return fail("config", SUPERVISOR_EXIT.config, "testReply");
  const ledgerCopyNamespace = settings.ledgerCopyNamespace;
  if (ledgerCopyNamespace !== undefined && ledgerCopyPairProblem(true, ledgerCopyNamespace) !== null) return fail("config", SUPERVISOR_EXIT.config, "ledgerCopyNamespace");
  if (settings.author !== undefined && (settings.diagnosis === undefined || !authorSettingsFit(settings.author, settings.assign.queue.requestBudget.admin))) return fail("config", SUPERVISOR_EXIT.config, "author");
  if (settings.review !== undefined && (settings.author === undefined || !reviewSettingsFit(settings.review, settings.assign.queue.requestBudget.admin + settings.author.runTokens))) return fail("config", SUPERVISOR_EXIT.config, "review");
  const adminTokens = settings.assign.queue.requestBudget.admin + (settings.author?.runTokens ?? 0) + (settings.review?.runTokens ?? 0);
  if (settings.reader !== undefined && (settings.diagnosis === undefined || !readerSettingsFit(settings.reader, adminTokens))) return fail("config", SUPERVISOR_EXIT.config, "reader");
  if (settings.pullReview !== undefined && (settings.diagnosis === undefined || !pullReviewSettingsFit(settings.pullReview, adminTokens + (settings.reader === undefined ? 0 : readerTokens(settings.reader))))) return fail("config", SUPERVISOR_EXIT.config, "pullReview");
  if (settings.accountSwitching === true && settings.accountRecord !== true) return fail("config", SUPERVISOR_EXIT.config, "accountSwitching:record_off");
  if (settings.knowledge === true && settings.searchMemory !== true) return fail("config", SUPERVISOR_EXIT.config, "knowledge:search_off");
  if (settings.learn === true && settings.knowledge !== true) return fail("config", SUPERVISOR_EXIT.config, "learn:knowledge_off");
  const testReplyOn = settings.testReply === true && liveFront !== null;
  const waitAlarm = createResultWaitAlarm(waitLimit);
  // 결과 없음 판정의 근거(실행기의 failed_stopped 답, D-147). 답 줄이 적고 결과 검사 박자가 읽는다. 프로세스에 하나다.
  const stoppedAnswers = createStoppedAnswerBook();
  // 이 박자가 결과 검사에 넘긴 시각. 박자 기록 뒤의 경보가 이 박자에 결과 검사가 불렸는가로만 읽고 비운다(watchResultWait).
  let judgedAt: number | null = null;
  // 기한은 일을 부르기 전에 정한다. 부른 뒤에 정하면 일의 동기 비용(파일 읽기, 장부 조회)이 상한에서 빠진다.
  const deadline = (waitMs: number): number | null => {
    try {
      const at = deps.monoNow();
      return Number.isFinite(at) ? at + waitMs : null;
    } catch {
      return null;
    }
  };
  // limit이 null이면(시각을 읽지 못함) 일을 부르지 않는다. 닫기처럼 반드시 불러야 하는 일은 NaN을 넘긴다: 부르되 unarmed로 끝난다.
  const runBy = <T>(limit: number | null, begin: () => Promise<T>, abort?: AbortSignal): Promise<Waited<T>> => {
    if (limit === null) return Promise.resolve({ kind: "unarmed" });
    let work: Promise<T>;
    try {
      work = begin();
    } catch (error) {
      work = Promise.reject(error);
    }
    return waitUntil(work, limit, deps, abort);
  };
  const bounded = <T>(begin: () => Promise<T>): Promise<Waited<T>> => runBy(deadline(timing.startupWaitMs), begin, signal);
  const readText = async (path: string): Promise<{ ok: true; text: string } | { ok: false; reason: string }> => {
    const read = await bounded(() => deps.readFile(path));
    if (read.kind !== "done") return { ok: false, reason: read.kind === "failed" ? "unreadable" : read.kind };
    if (!(read.value instanceof Uint8Array) || read.value.length === 0) return { ok: false, reason: "empty" };
    try {
      return { ok: true, text: UTF8.decode(read.value) };
    } catch {
      return { ok: false, reason: "not_utf8" };
    }
  };

  // 계정 등록 설정. 경로가 없으면 파일을 읽지 않는다.
  const fixedAccount = settings.assign.accounts[0] ?? null;
  let registeredAccounts: AccountRegistry = fixedRegistry(fixedAccount);
  const accountRegistryFile = settings.accountRegistryFile;
  if (accountRegistryFile !== undefined) {
    if (signal.aborted) return aborted("before_account_registry");
    // 상한보다 하나 더 읽어야 해석이 넘친 파일을 알아본다.
    const read = await bounded(() => deps.readFile(accountRegistryFile, ACCOUNT_REGISTRY_LIMITS.maxBytes + 1));
    if (signal.aborted) return aborted("account_registry");
    if (read.kind !== "done") return fail("config", SUPERVISOR_EXIT.config, `accountRegistry:${read.kind === "failed" ? "unreadable" : read.kind}`);
    const parsed = accountRegistry(read.value, fixedAccount);
    if (!parsed.ok) return fail("config", SUPERVISOR_EXIT.config, `accountRegistry:${parsed.reason}`);
    registeredAccounts = parsed.registry;
    log("account_registry", { accounts: new Set(registeredAccounts.registered.map((row) => row.account)).size, seats: Object.keys(registeredAccounts.orders).length, creditsEnabled: registeredAccounts.creditsEnabled });
  }
  if (settings.accountSwitching === true) {
    const refusal = switchRefusal(registeredAccounts, ["diagnosis", ...(settings.reader === undefined ? [] : (["isolated_reader"] as const)), "orchestrator"], settings.credentials);
    if (refusal !== null) return fail("config", SUPERVISOR_EXIT.config, `accountSwitching:${refusal}`);
  }

  // 2. 재료. 바이트로 읽어 넘긴다. 비었거나 읽지 못하면 소켓을 열기 전에 끝낸다. TLS 세 파일은 기동 뒤 9가 주기마다 다시 읽는다.
  if (signal.aborted) return aborted("before_material");
  const texts: Record<"certificate" | "privateKey" | "trustBundle" | "signingKey", string> = { certificate: "", privateKey: "", trustBundle: "", signingKey: "" };
  for (const name of ["certificate", "privateKey", "trustBundle", "signingKey"] as const) {
    const read = await readText(settings.files[name]);
    if (signal.aborted) return aborted("material");
    if (!read.ok) return fail("material", SUPERVISOR_EXIT.material, `${name}:${read.reason}`);
    texts[name] = read.text;
  }
  let signing: SupervisorSigning;
  try {
    signing = createSigning(texts.signingKey, deps.random);
  } catch (error) {
    return fail("material", SUPERVISOR_EXIT.material, `signingKey:${error instanceof SigningKeyError ? error.reason : "unreadable"}`);
  }
  const material = { certificatePem: texts.certificate, privateKeyPem: texts.privateKey, trustBundlePem: texts.trustBundle };
  log("boot_step", { step: "material" });

  // 3. 등록표. 빈 판으로 뜨면 감독이 떴는데 아무도 붙지 못하는 상태가 조용히 남으므로 적용에 성공해야만 넘어간다.
  const registryRead = await bounded(() => deps.readFile(settings.files.registry));
  if (signal.aborted) return aborted("registry");
  if (registryRead.kind !== "done") return fail("registry", SUPERVISOR_EXIT.registry, registryRead.kind === "failed" ? "unreadable" : registryRead.kind);
  let registry: RegistryState;
  let requiredPeers: string[];
  let executors: ReturnType<typeof activeExecutors>;
  try {
    const applied = RegistryState.start(settings.registry).apply({ kind: "content", content: registryRead.value });
    if (applied.kind !== "applied") return fail("registry", SUPERVISOR_EXIT.registry, applied.kind === "rejected" ? `rejected:${applied.reason}` : applied.kind);
    registry = applied.state;
    executors = activeExecutors(registryRead.value);
    requiredPeers = [...settings.otherPeers, ...executors.sessions];
  } catch {
    return fail("registry", SUPERVISOR_EXIT.registry, "settings_or_document");
  }
  if (requiredPeers.length === 0 || new Set(requiredPeers).size !== requiredPeers.length) return fail("registry", SUPERVISOR_EXIT.registry, "required_peers");
  // 2단계 앞 기다림이 세는 실행기. 복원기가 전체 점유를 요구하는 이웃(requiredPeers 가운데 실행기 주체, restore.ts)과 같은 셈이다.
  const requiredExecutors = requiredPeers.filter(isExecutorPeer);
  log("boot_step", { step: "registry", requiredPeers: requiredPeers.length });
  // 배정의 등록행은 방금 적용한 같은 바이트와 그 상태에서만 만든다. 설정의 registrations 칸은 쓰지 않는다: 명단을 채우는 길은 적용 하나다(D-63).
  // 만들지 못하면 빈 목록이라 배정이 보류될 뿐 기동은 계속한다(assign-policy.ts). 등록표는 기동 때 한 번 읽으므로 프로세스 동안 같다.
  const author = settings.author !== undefined && executors.diagnosis.length > 0 && executors.authors.length > 0 ? settings.author : null;
  const review = settings.review !== undefined && author !== null && executors.reviewers.length > 0 ? settings.review : null;
  const reader = settings.reader !== undefined && executors.diagnosis.length > 0 && executors.readers.length > 0 ? settings.reader : null;
  const pullReview = settings.pullReview !== undefined && executors.diagnosis.length > 0 && executors.reviewers.length > 0 ? settings.pullReview : null;
  const authorPolicy = author === null ? settings.assign : withAuthor(settings.assign, author);
  const reviewPolicy = review === null ? authorPolicy : withReview(authorPolicy, review);
  const readerPolicy = reader === null ? reviewPolicy : withReader(reviewPolicy, reader);
  const assignPolicy: AssignLoopPolicy = {
    ...(pullReview === null ? readerPolicy : withPullReview(readerPolicy, pullReview)),
    selectAccount: make.selectAccount,
    assignment: { ...settings.assign.assignment, registrations: registrationsFrom(registryRead.value, registry, settings.registry.targets) },
  };
  log("assign_policy", { registrations: assignPolicy.assignment.registrations.length });
  // 세션 박자의 정책도 같은 적용한 바이트에서만 만든다. 대상 표에 session 자리가 없거나 활성 세션 실행기 행이 하나가 아니면 null이고
  // 세션 박자를 부르지 않는다(장부 쓰기·송신 0).
  const sessionPolicy = sessionPolicyFrom(registryRead.value, registry, settings.registry.targets, settings.assign.accounts, settings.expectedPolicyRevision);
  // 접수는 열리는데 받은 대화를 넘길 세션이 없는 구성이다. 다른 기록에는 드러나지 않는다.
  if (liveFront !== null && sessionPolicy === null) log("session_policy_missing", { sessionExecutors: executors.sessions.length, accounts: settings.assign.accounts.length });
  // 도구 처리기는 세션 정책과 실제 현관이 함께 있을 때만 만들어진다. 등록만 보고 참이라 하면 켜는 사람이 이어지지 않은 감독을 이어졌다고 읽는다.
  if (settings.author !== undefined) log("author_tools", { linked: author !== null && liveFront !== null && sessionPolicy !== null, authorExecutors: executors.authors.length });
  if (settings.review !== undefined) log("review_tools", { linked: review !== null && liveFront !== null && sessionPolicy !== null, reviewExecutors: executors.reviewers.length });
  if (settings.reader !== undefined) log("reader_tools", { linked: reader !== null && liveFront !== null && sessionPolicy !== null, readerExecutors: executors.readers.length });
  if (settings.pullReview !== undefined) log("pull_review_tools", { linked: pullReview !== null && liveFront !== null && sessionPolicy !== null, reviewExecutors: executors.reviewers.length });
  if (settings.searchMemory === true) log("search_memory_tool", { linked: liveFront !== null && sessionPolicy !== null, memos: settings.memoKeep === "on" });
  if (settings.knowledge === true) log("knowledge_search", { linked: liveFront !== null && sessionPolicy !== null });
  // 세션 틀 디코더(값 틀을 받는 디코더)를 쓸 배포 대상. 정책이 없으면 비어 모든 연결이 봉투만 받는다(transport/server.ts의 sessionTargets).
  const sessionTargets = sessionPolicy === null ? [] : settings.registry.targets.filter((entry) => entry.roles.includes(SESSION_SLOT)).map((entry) => entry.target);

  // 4. 공유 시계 하나, 장부 열기 하나(reopen만), 결과 보관, 복원기 하나(단계는 아직 부르지 않아 세대 null).
  if (signal.aborted) return aborted("ledger");
  const shared: PeekableClock = make.sharedClock({ now: () => deps.wallNow() });
  const ledgerClock = () => shared.now();
  let opened: OpenResult;
  try {
    opened = deps.openLedger(settings.ledgerPath, { clock: ledgerClock, mode: "reopen" });
  } catch {
    return fail("ledger", SUPERVISOR_EXIT.ledger, "open:threw");
  }
  if (!opened.ok) return fail("ledger", SUPERVISOR_EXIT.ledger, `open:${opened.reason}`);
  const ledger = opened.ledger;
  const closeLedger = (): boolean => {
    try {
      ledger.close();
      return true;
    } catch {
      return false;
    }
  };
  let backend: FileBackendAnswer;
  try {
    backend = deps.createResultBackend({ dir: settings.resultDir, maxRecordBytes: settings.maxResultRecordBytes });
  } catch {
    closeLedger();
    return fail("ledger", SUPERVISOR_EXIT.ledger, "result_dir:threw");
  }
  if (backend.status !== "ok") {
    closeLedger();
    return fail("ledger", SUPERVISOR_EXIT.ledger, `result_dir:${backend.reason}`);
  }
  const memoFiles = openMemoFiles(settings.resultDir, deps.createResultBackend);
  const memos = createMemos({ ledger, backend: backend.backend, files: memoFiles, mode: settings.memoKeep ?? "off", clock: shared, callsOpen: (now) => toolCalls?.unfinished(now) ?? false, log });
  // 함정: 장부의 잠금을 쥔 뒤에만 시험한다. 시험 기록의 자리는 하나라, 같은 폴더를 쓰는 앞 감독이 아직 살아 있으면 서로의 기록을 지운다.
  // 지우기 모드면 쓰지 못할 때 메모부터 지우고 다시 시험한다: 메모가 볼륨을 채웠으면 그것을 지울 감독이 여기서 끝나 버린다.
  // 이때 장부에 적는 메모의 닫은 때는 아래의 정리가 읽는 마지막 시각(peekLastSeenAt)에 들지 않는다.
  let writable = probeStore(backend.backend);
  while (!writable && memos.makeRoom()) writable = probeStore(backend.backend);
  if (!writable) {
    closeLedger();
    return fail("ledger", SUPERVISOR_EXIT.ledger, "result_dir:unwritable");
  }
  const storeProbe = make.storeProbe({ backend: backend.backend, everyMs: STORE_PROBE_EVERY_MS, monoNow: deps.monoNow, log });
  // 결과 묶음은 작성 역할의 대상이 있을 때만 받는다. 없으면 폴더도 만들지 않는다. 위의 쓰기 시험 뒤에 연다: 여는 일도 같은 폴더에 쓰므로,
  // 먼저 열면 폴더 전체에 쓰지 못하는 고장이 묶음 폴더의 고장(artifact_dir:)으로 기록된다.
  const artifactTargets = settings.registry.targets.filter((entry) => entry.roles.includes("code_author")).map((entry) => entry.target);
  let artifacts: ArtifactStore | undefined;
  if (artifactTargets.length > 0) {
    const made = openArtifactStore(settings.resultDir, deps.createResultBackend);
    if (!made.ok) {
      closeLedger();
      return fail("ledger", SUPERVISOR_EXIT.ledger, `artifact_dir:${made.reason}`);
    }
    artifacts = made.store;
  }
  // 원문 요청기와 지식 글의 판은 아래 7에서 생긴다.
  const learned = createLearned({
    enabled: settings.learn === true,
    ledger,
    files: openLearnedFiles(settings.resultDir, deps.createResultBackend),
    originOf: assignPolicy.originOf,
    clock: shared,
    monoNow: () => deps.monoNow(),
    setTimer: deps.setTimer,
    random: deps.random,
    source: () => inputSource,
    knowledge: () => knowledge,
    log,
  });
  // 켰는데 모두 거짓이면 배우는 부품이 없는 이미지다.
  if (settings.learn === true) log("learning", { tool: learned.tool !== undefined, search: learned.search !== undefined, front: learned.answer !== undefined });
  // 정리를 부르는 곳은 주기(loop)다. 여기서 만드는 까닭은 장부에 아직 아무것도 적지 않은 때의 마지막 시각을 읽어야 하기 때문이다.
  const sweeps = createStoreSweeps({ ledger, backend: backend.backend, ...(artifacts === undefined ? {} : { artifacts }), memos: memos.sweep, learned: learned.sweep, clock: shared, monoNow: deps.monoNow, log });
  const accountRecorder: AccountRecorder | null =
    settings.accountRecord === true
      ? createAccountRecorder({
          ledger,
          backend: backend.backend,
          clock: shared,
          callsOpen: (now) => toolCalls?.unfinished(now) ?? false,
          repliesDue: (runId, now) => toolCalls?.unfinished(now) === true || replyWiring?.unregistered(runId) === true,
          switching: settings.accountSwitching === true,
          monoNow: () => deps.monoNow(),
          log,
          onOverdue: (note) => log("replies_overdue", note),
        })
      : null;
  // 배정 박자에만 넘긴다. 부탁의 접수는 assignPolicy의 고정 계정으로 본다: 고른 계정으로 보면 모두 막힌 동안의 부탁을 기다리지 않고 거절한다.
  const loopPolicy: AssignLoopPolicy =
    settings.accountSwitching === true && accountRecorder !== null
      ? { ...assignPolicy, selectAccount: createAccountSelect({ ledger, registry: registeredAccounts, clock: shared, failurePending: accountRecorder.awaitFailures, startable: (now) => startableRuns(ledger, assignPolicy, now), fixed: make.selectAccount }) }
      : assignPolicy;
  // 세션 박자에만 넘긴다. 도구의 접수와 세션 입력은 sessionPolicy의 고정 계정과 실행기 이름만 본다.
  const sessionLoopPolicy: SessionLoopPolicy | null =
    sessionPolicy !== null && settings.accountSwitching === true && accountRecorder !== null
      ? { ...sessionPolicy, selectAccount: createSessionSelect({ ledger, registry: registeredAccounts, clock: shared, failurePending: accountRecorder.awaitFailures, dayStart: rotationBoundaryAt }) }
      : sessionPolicy;
  // 서버는 아래에서 시작한다. 복원 포트 둘(이웃, 점유)은 2단계에서만 서버를 읽고, 2단계는 서버가 선 뒤의 주기에서만 부른다.
  let server: ConnectionServer | null = null;
  const table = () => {
    if (server === null) throw new Error("server_not_started");
    return server.table();
  };
  // 지금 도는 복원 단계의 절대 기한. 단계를 부르기 전에 정한다(kickRestore). 현관 답은 복원기가 장부에 반영하기 전에 이 기한을 본다:
  // 정각 이후의 답은 복원기에 모름(거부)으로 넘긴다. 4단계의 여러 게시도 이 기한 하나를 함께 쓴다(각자 새 기한을 얻지 않는다).
  let stepLimit: number | null = null;
  const inStep = <T>(ask: () => Promise<T>): Promise<T> => {
    const limit = stepLimit;
    if (limit === null || pastLimit(deps, limit)) return Promise.reject(new Error("restore_step_lapsed"));
    let pending: Promise<T>;
    try {
      pending = ask();
    } catch (error) {
      return Promise.reject(error);
    }
    return Promise.resolve(pending).then((value) => {
      if (pastLimit(deps, limit)) throw new Error("restore_step_lapsed");
      return value;
    });
  };
  // 실제 현관의 수신(아래 6 앞에서 만든다)과 그 지금 링크. 복원 포트·이웃 행은 부를 때마다 지금 링크를 고른다(연결마다 새 링크다).
  let receiver: FrontDoorReceiver | null = null;
  const currentLink = (): FrontDoorLink | undefined => receiver?.current();
  // 실제 현관의 효과 처리기. 프로세스에 하나다: 재시작 신호와 정지 적용(래치의 예외 근거)이 프로세스 전체의 값이어야 한다.
  // 시계는 장부 시계 그대로(링크·연결 서버·현관 수신과 같은 함수)다. 풀기 거절의 까닭은 기록 한 줄이다(계약 결과는 refused 그대로).
  let frontEffects: LedgerEffects | null = null;
  const front: FrontDoorPorts =
    liveFront === null
      ? (deps.frontDoor as FrontDoorPorts)
      : { ...recoveryPorts(linkRecoveryQueries(currentLink, ledgerPublicationRequests(ledger))), peers: linkFrontPeers(currentLink) };
  let restorer: Restorer;
  try {
    if (liveFront !== null) {
      frontEffects = make.frontDoorEffects(
        ledger,
        ledgerClock,
        (note) => log("frontdoor_release_refused", { action: note.action, reason: note.reason }),
        // 시험 고정 답의 표식 배정. 시험 허용일 때만 넘긴다(없으면 처리기는 장부에 표식을 싣지 않는다).
        testReplyOn ? testReplyMarks(deps.random) : undefined,
      );
    }
    const ports: RestorePorts = {
      stopAuthority: { latestStop: () => inStep(() => front.stopAuthority.latestStop()) },
      publications: { lookup: (frontJobId) => inStep(() => front.publications.lookup(frontJobId)) },
      peers: createPeers({ front: { contracts: () => inStep(() => front.peers.contracts()) }, table, get restorer() { return restorer; }, requiredPeers, expectedPolicy: settings.expectedPolicyRevision }),
      occupancy: { occupancy: async () => table().occupancy(restorer) },
    };
    restorer = make.restorer(ledger, ports, ledgerClock, requiredPeers);
  } catch {
    closeLedger();
    return fail("ledger", SUPERVISOR_EXIT.ledger, "restorer");
  }
  // 게시 함수는 늘 같은 복원기를 낸다. 서버·내보내기 포트·답 줄·발급·박자가 이 함수 하나를 함께 쓴다.
  const published = () => restorer;
  log("boot_step", { step: "ledger", migratedTo: opened.migrated.to });

  // 받아들인 복원 단계(0~5). 순서기는 5, 답 줄과 D-90 박자는 2 이상일 때만 연다.
  let stage = 0;
  const observationsSettled = () => stage >= 2;
  const restored = () => stage >= 5;

  // 효과의 문. 끝 차례가 정한 코드, 진행 중인 박자의 절대 기한, 받아들인 5단계의 허가를 한 판단으로 본다.
  let stopping = false;
  let exitCode: number = 0;
  let granted = false;
  // 복원 단계를 불렀고 그 결과를 아직 받지 않았다(kickRestore).
  let restoring = false;
  let beatLimit: number | null = null;
  // 처음 본 끝낼 사유. 한 번 보면 다음 읽기가 정상이어도 풀지 않는다: 박자 안의 문이 본 사유(허가 읽기 한 번의 예외 등)를
  // 거짓 한 값으로만 쓰면 주기가 그 사유를 다시 보지 못하고 감독이 계속 돈다.
  let halted: string | null = null;
  // 5단계를 부른 뒤 그 결과를 받기 전에 장부에 이미 낸 허가. 닫힘이지만 끝낼 사유는 아니다: 5단계는 첫 호출 안에서 동기로 허가를 내고
  // 결과는 그 뒤의 마이크로태스크에 받으므로, 그 사이(같은 동기 구간의 서버 tick 등)에 문을 읽으면 이 상태다. 사유로 붙잡으면
  // 정상 기동이 96으로 끝난다. 결과를 기한 안에 받지 못하면 kickRestore가 따로 끝낸다.
  const PENDING = { pending: true } as const;
  // 현관이 버린 허가(D-221). 받아들인 허가가 사라졌을 때 이 프로세스의 처리기가 풀기 확정을 적용했거나(재시작 신호), 5단계를 부른 뒤
  // 정지 준비·정지 확정을 적용했으면 끝낼 사유가 아니라 닫힘이다. 한 번 세우면 그대로이고 그 뒤로는 장부의 허가가 보여도 닫힘이다(이
  // 프로세스는 새 복원 시도를 하지 않는다). 그 밖의 폐기(장부 쓰기 실패 뒤, 처리기 밖의 정지)는 지금처럼 intake_discarded(96)다.
  // 함정: 정지 적용은 5단계를 부르기 직전의 수(stopsAtStep5)보다 늘었을 때만 센다. 5단계 전에 적용한 정지는 5단계가 이미 보고 닫았다.
  let closedByFront: "frontdoor_release" | "frontdoor_stop" | null = null;
  let stopsAtStep5 = 0;
  const frontClosing = (): "frontdoor_release" | "frontdoor_stop" | null => {
    if (frontEffects === null) return null;
    if (frontEffects.restart() !== null) return "frontdoor_release";
    return frontEffects.stopsApplied() > stopsAtStep5 ? "frontdoor_stop" : null;
  };
  // 장부 건강과 허가를 읽는다. 모름을 건강·닫힘으로 읽지 않는다: 장부 건강을 읽다 던지면 ledger_unwritable, 허가를 읽다 던지면
  // intake_unreadable이다. 후자는 처음부터 닫힌 판정(기존 실행의 정리를 허락)과 다르다: 허가가 있는지조차 모르므로 끝낸다.
  // 판정과 그 판정에서 읽은 허가(open)를 함께 낸다. 접수 문은 이 open을 쓰고 허가를 다시 읽지 않는다: 다시 읽으면 그 둘째 읽기의
  // 예외가 래치 밖에서 닫힌 접수로만 읽혀(배정 박자는 그냥 다음 주기로 간다) 감독이 계속 돈다.
  const look = (): { readonly seen: string | typeof PENDING | null; readonly open: boolean } => {
    if (halted !== null) return { seen: halted, open: false };
    let seen: string | typeof PENDING | null = null;
    let open = false;
    try {
      if (ledger.health().writable !== true) seen = "ledger_unwritable";
    } catch {
      seen = "ledger_unwritable";
    }
    if (seen === null) {
      try {
        open = restorer.intakeOpen() === true;
      } catch {
        seen = "intake_unreadable";
      }
    }
    if (closedByFront !== null) open = false;
    // 받아들인 허가가 사라졌다(새 정지 기록, 장부 고장). 현관의 정지·풀기가 버린 것이면 닫힘만이다(위 closedByFront). 반대로 조립이
    // 받아들이지 않은 허가(기한을 넘겨 끝난 5단계가 장부에 이미 낸 것)도 소비자에게 보이지 않게 닫힘으로 본다.
    if (seen === null && granted && !open) {
      const cause = frontClosing();
      if (cause === null) seen = "intake_discarded";
      else closedByFront ??= cause;
    }
    if (seen === null && !granted && open) seen = restoring ? PENDING : "intake_unaccepted";
    if (typeof seen === "string") halted = seen;
    return { seen, open };
  };
  const judge = (): string | typeof PENDING | null => look().seen;
  // 끝낼 사유가 이미 생겼는가. 박자 앞뒤와 끝 차례가 본다.
  const haltReason = (): string | null => {
    const seen = judge();
    return typeof seen === "string" ? seen : null;
  };
  // 박자 유효 문. 차례가 판단이다: 끝 코드 → 장부 건강·허가 읽기 → 단조 시각 비교. 시각을 맨 끝에 보아야 읽기에 쓴 시간까지
  // 기한 비교에 든다. 처음부터 닫힌 5단계(받아들인 허가 없음, 장부의 허가도 없음)는 열림이다: 기존 실행의 정지·상태 조회는 나간다.
  // 새 접수·시작·갱신·자격 값은 아래 접수 문이 따로 막는다. 박자 여섯의 beatValid 포트에 이 함수 그대로를 넘긴다(빠지면 그 부품은
  // 늘 유효로 읽으므로 조립이 빠뜨리면 안 된다: boot-effects.test.ts의 같은 객체 단언). 이 함수는 읽기만 한다(답 줄·증거·연결·장부를
  // 바꾸지 않는다): D-90 박자가 마지막 증거 확인 뒤에 부른다(unreceived.md, boot-effects.test.ts "읽기만 한다").
  const SHUT = { open: false, intake: false } as const;
  const effects = (): { readonly open: boolean; readonly intake: boolean } => {
    if (exitCode !== 0) return SHUT;
    const view = look();
    if (view.seen !== null) return SHUT;
    if (beatLimit !== null && pastLimit(deps, beatLimit)) return SHUT;
    return { open: true, intake: view.open };
  };
  const effectsOpen = (): boolean => effects().open;
  // 박자 넷이 장부에 발급을 적기 직전에, 결과 검사가 판정을 적기 직전에 보는 접수 문. 효과의 문과 같은 판정 하나에서 허가를 한 번 읽고 그 값을 쓴다. 정지 세대는 복원기 그대로다.
  const intake = {
    intakeOpen: (): boolean => {
      const seen = effects();
      return seen.open && seen.intake;
    },
    stopGeneration: (): number | null => restorer.stopGeneration(),
  };
  // 후보 내용 조회(candidates.ts)의 접수 문. 같은 판정 하나에서 허가를 한 번 읽되 셋을 가른다: 열림은 true, 닫힘(복원 전, 현관의 정지·
  // 풀기로 닫힘)은 false, 판정 불능(장부 건강·허가를 읽지 못함 등 끝낼 사유, 끝내는 중, 박자 기한 지남)은 던진다. 후보 포트는 던짐을
  // 답하지 않음(모름)으로 옮긴다. 함정: 판정 불능을 false로 넘기면 줄 수 있는 후보를 unavailable로 확정해 보낸다. 감독이 곧 끝나도 이미
  // 보낸 확정 답은 회수되지 않는다.
  const candidateIntake = {
    intakeOpen: (): boolean => {
      if (exitCode !== 0) throw new Error("intake_unknown");
      const view = look();
      if (typeof view.seen === "string") throw new Error("intake_unknown");
      if (view.seen !== null) return false;
      if (beatLimit !== null && pastLimit(deps, beatLimit)) throw new Error("intake_unknown");
      return view.open;
    },
    stopGeneration: (): number | null => restorer.stopGeneration(),
  };
  // D-90 박자의 관측 문. 닫기마다 이 칸을 다시 보므로(unreceived.ts의 readGate) 효과의 문이 닫히면 다음 닫기를 적지 않는다.
  const unreceivedSettled = (): boolean => observationsSettled() && effectsOpen();
  // D-90 박자가 새 인사를 부르려고 연결 하나를 닫는 포트. 기억은 프로세스에 하나다: 박자마다 새로 만들면 같은 연결을 박자마다 닫는다.
  // 문은 발급 깃발과 같은 판정(순서기의 발급 && 박자 유효 문)이다. 서버는 발급 깃발을 모르므로 발급을 닫은 뒤에는 이 문이 막는다
  // (transport/server.md "뒤 조각이 지켜야 할 것"). 순서기·서버는 아래에서 만들고, 박자가 부를 때 읽는다.
  const rehello: UnreceivedRehello = {
    closeConnection: (connection) => need(server).closeConnection(connection),
    valid: () => cycle.issuanceOpen() && effectsOpen(),
    memory: createRehelloMemory(),
    reconnectWindowMs: settings.connection.reconnect?.windowMs ?? null,
  };

  // 결과 검사가 판정하지 않은 digest 충돌의 경보. 충돌한 실행마다 이 프로세스에서 한 줄만 남긴다: 판정하지 않은 보고는 반영 전으로 남아
  // 박자마다 같은 충돌이 다시 나온다. 기억은 메모리뿐이라 감독이 다시 뜨면 다시 한 줄을 남긴다.
  const conflicted = new Set<string>();
  const alertConflicts = (report: BeatReport): void => {
    if (report.kind !== "ran" || report.resultCheck.kind !== "returned" || report.resultCheck.result.kind !== "ran") return;
    for (const run of report.resultCheck.result.runs) {
      if (run.outcome !== "digest_conflict" || conflicted.has(run.runId)) continue;
      conflicted.add(run.runId);
      log("result_check_alert", { reason: "digest_conflict", runId: run.runId, digests: run.digests, reports: run.reports });
    }
  };

  const noteSettledResults = (report: BeatReport): void => {
    if ((accountRecorder === null && memos.keeper === null) || report.kind !== "ran" || report.resultCheck.kind !== "returned" || report.resultCheck.result.kind !== "ran") return;
    for (const run of report.resultCheck.result.runs) if (run.outcome === "judged") {
      if (settings.accountSwitching !== true) accountRecorder?.resultSettled(run.runId);
      memos.keeper?.resultSettled(run.runId);
    }
  };

  // 결과 기다림 경보(D-151)와 결과 기다림 조회의 등록부 정리. 경보는 실행마다 이 프로세스에서 한 줄만 남긴다(result-check.ts의
  // createResultWaitAlarm). 감시 목록은 박자 뒤에 장부의 관측 읽기로 본 checking 실행이다(checkingRunIds): 접수가 닫혀 결과 검사가
  // 판정하지 않는 동안에도 센다. 그 읽기는 실패해도 장부 건강·허가를 바꾸지 않고, 읽지 못한 박자는 세지도 잊지도 않는다.
  // 머문 시간은 프로세스 단조 시계(monoNow)로 잰다. 경보 기억이 이 프로세스의 메모리뿐이라 같은 프로세스 안의 차이면 된다. 벽시계(공유
  // 시계)는 쓰지 않는다: peek()의 표본 하나가 앞서면 그것이 첫 관측이면 경보가 그만큼 늦고 뒤 관측이면 실제 몇 초에 울리며, read()는
  // 하한까지 올려 다음 박자의 결과 검사·배정을 clock_untrusted로 건너뛰게 한다. 판정·배정의 시각은 이 자리와 따로 공유 시계로 간다.
  // 단조 시각도 목록을 읽은 뒤에 읽는다: 판정 시각(judgedAt)이나 목록 앞의 시각으로 재면 박자 도중(배정을 기다리는 동안 등) checking이
  // 된 실행의 대기가 앞당겨진다. judgedAt은 이 박자의 결과 검사가 시각을 받았는지로만 본다. 받지 않은 박자(복원 전·시계를 믿지 못함)는
  // 경보를 건너뛰고 장부도 읽지 않는다: 복원 2단계 앞의 기다림 동안 장부를 읽지 않아야 한다(D-142, 그 읽기가 던져도 감독이 끝나지 않게).
  // 그 박자의 등록부 정리는 수만 줄인다. 기록과 등록부 정리만 하고 장부·박자·공유 시계를 바꾸지 않는다. 돌지 않은 박자(진행 중·발급
  // 닫힘)는 보지 않는다: 진행 중인 박자가 넘긴 시각을 가로채지 않게.
  const waitQueries = createResultWaitQueries();
  const watchResultWait = (report: BeatReport): void => {
    if (report.kind !== "ran") return;
    const at = judgedAt;
    judgedAt = null;
    const checking = at === null ? null : checkingRunIds(ledger);
    if (at !== null) for (const due of waitAlarm.observe(checking, Math.floor(deps.monoNow()))) log("result_check_alert", { reason: "result_wait_overdue", runId: due.runId, waitedMs: due.waitedMs });
    const life = report.life.kind === "returned" && report.life.result.kind === "ran" ? report.life.result.runs : [];
    const sent = life.flatMap((run) => (run.outcome === "query_sent" && run.cause === "result_wait" ? [{ runId: run.runId, requestId: run.requestId }] : []));
    const release = waitQueries.due(sent, checking);
    if (release.size > 0) waitQueries.unreleased(lines === null ? release : lines.releaseQueries(release));
  };

  // 장부 경보(ledger_alert)도 같은 경보마다 이 프로세스에서 한 줄만 남긴다: 실행기는 ack를 받을 때까지 같은 시작 영수증을 다시 보내고
  // (정지 세대를 모르면 계속), 인사·조회의 답은 연결·조회마다 다시 온다. 기억은 메모리뿐이라 감독이 다시 뜨면 다시 한 줄을 남긴다.
  const alerted = new Set<string>();
  const alertLedger = (note: AnswerNote): void => {
    for (const { key, fields } of ledgerAlerts(note)) {
      if (key !== null) {
        if (alerted.has(key)) continue;
        alerted.add(key);
      }
      log("ledger_alert", fields);
    }
  };

  // 작업자 실행기가 없거나 맞지 않아 멈춘 부탁·실행의 까닭. 같은 항목은 까닭이 바뀔 때만 다시 적는다. 끝까지 돈 박자의 목록에 없는 항목은
  // 잊는다(중간에 멈춘 박자의 목록에는 남은 항목이 빠져 있다).
  let heldBefore: ReadonlyMap<string, string> = new Map();
  const noteHolds = (result: TickResult): void => {
    const seen = new Map(result.kind === "ran" && result.halted === null ? [] : heldBefore);
    for (const { key, fields } of executorHolds(result)) {
      const text = JSON.stringify(fields);
      if (heldBefore.get(key) !== text) log("assign_held", fields);
      seen.set(key, text);
    }
    heldBefore = seen;
  };

  // 정책 revision이 다른 작업자 실행기. 배정의 고르기와 같은 기대값으로 본다.
  const mismatched = (): ReadonlySet<string> => mismatchedWorkers(table().candidates(restorer), assignPolicy.assignment.expected.policy_revision);
  // 그 역할의 작업자 실행기가 지금 붙어 있는가. 세대를 모르면 연결 표가 빈 후보를 내므로, 붙은 작업자가 없다는 답으로 바꾸지 않는다.
  const attachedWorkers = (role: Role): Answer<AttachedWorkers> => {
    if (restorer.stopGeneration() === null) return { known: false };
    return { known: true, value: attachedWorkersOf(table().candidates(restorer), role, assignPolicy.assignment) };
  };
  // 활성 작업자 실행기 가운데 붙지 않은 것과 정책이 다른 것. 필수 이웃이 아니라 빠지거나 어긋나도 접수는 열리므로 다른 기록에는 드러나지 않는다.
  // 5단계를 받아들인 뒤 처음 한 번과 바뀔 때만 적는다: 그 앞에는 다시 뜬 감독에 실행기가 아직 다시 붙는 중이다.
  let workersBefore: string | null = null;
  // 본 연결을 돌려준다. 빈 목록은 붙은 실행기가 없다는 답이고 null은 읽지 못한 것이다.
  const watchWorkers = (): readonly Candidate[] | null => {
    if (executors.workers.length === 0 || stage < 5) return null;
    try {
      const connections = table().candidates(restorer);
      // 세대를 모르면 연결 표가 빈 후보를 낸다. 모두 끊긴 것으로 적지 않는다. 후보를 읽은 뒤에 본다: 그 안의 세대 읽기가 실패한 것도 여기서 드러난다.
      if (restorer.stopGeneration() === null) return null;
      const here = new Set(connections.map(candidateName));
      const differ = mismatchedWorkers(connections, assignPolicy.assignment.expected.policy_revision);
      const fields = {
        missing: executors.workers.filter((name) => !here.has(name)).join(","),
        policyMismatch: executors.workers.filter((name) => differ.has(name)).join(","),
      };
      const text = JSON.stringify(fields);
      if (text !== workersBefore) {
        workersBefore = text;
        log("worker_executors", fields);
      }
      return connections;
    } catch {
      // 연결 표를 읽지 못한 주기는 적지 않는다. 다음 주기가 다시 본다.
      return null;
    }
  };
  // 활성 작업자 역할마다 1분마다 적는 상태 한 줄. 차례는 ROLES의 것이라 진단이 먼저다. 정지 중에도 적는다: 연결과 자리는 정지와 무관하게 아는
  // 값이고, 정지 중에 조용할지는 정지 기록을 보는 바깥의 경보가 정한다.
  const [firstWorker, ...otherWorkers] = executors.roles;
  // 진단뿐이면 누가 쥐었든 진단의 줄에 세므로 나누지 않고 읽는다.
  const heldSince = (): Read<number | null | ReadonlyMap<Role, number>> => {
    if (firstWorker === DIAGNOSIS_ROLE && otherWorkers.length === 0) return ledger.peekWorkerSlotSince();
    const slots = ledger.peekWorkerSlots();
    return slots.known ? { known: true, value: heldByRole(slots.value, executors.roles) } : slots;
  };
  const workerWatch =
    firstWorker === undefined ? null : createWorkerWatch({ role: firstWorker, others: otherWorkers, attached: (connections, role) => attachedWorkersOf(connections, role, assignPolicy.assignment), heldSince, now: shared.peek, monoNow: () => deps.monoNow(), log });
  // 계정 바꾸기를 켠 감독이 1분마다 적는 구독 계정의 상태 줄. 정지 중에도 적는다: 멈추면 바깥의 경보가 풀린 것을 알지 못한다.
  const accountWatch = settings.accountSwitching === true ? createAccountWatch({ ledger, registry: registeredAccounts, clock: shared, monoNow: () => deps.monoNow(), log }) : null;
  // 계정 바꾸기를 꺼도 적는다: 토큰은 계정이 하나여도 만료된다.
  const accountNote = createAccountNote({ ledger, registry: registeredAccounts, switching: settings.accountSwitching === true, files: deps.credentialFiles, dir: settings.credentials.dir, clock: shared, log });

  // 5. 순서기를 서버보다 먼저 만든다: 정책이 범위 밖이면 소켓을 열기 전에 끝낸다. 박자 여섯은 아래에서 만드는 객체에 부를 때 위임한다.
  let wire: WireSink | null = null;
  let lines: AnswerLines | null = null;
  // 세션 입력 송신기(아래 7에서 만든다). 세션 정책과 실제 현관이 함께 있을 때만 있다: 입력 원문은 현관에만 있고(원문 요청기),
  // 정책이 없으면 세션 실행기가 없다. 없으면 보내기·영수증 반영이 모두 0이다.
  let sessionInput: SessionInputSender | null = null;
  // 세션 실행기의 도구 호출(dispatch/tool-calls.ts)과 그 request_reply 처리기(runtime/reply-tool-wiring.ts). 송신기와 같은 조건에서만
  // 아래 7에서 만든다. 값 틀은 서버가 받은 차례대로 도구 호출 모듈에 넘긴다(만들기 전이면 0으로 채워 버린다).
  let toolCalls: ToolCalls | null = null;
  let replyWiring: ReplyWiring | null = null;
  // 작업자 도구 넷의 잇기 조각. 진단 설정과 활성 진단 실행기까지 있을 때만 만든다. 없으면 넷은 unknown_tool이다.
  let workerTools: WorkerWiring | null = null;
  // 지난 일을 찾는 도구. 켠 감독에서만 만든다.
  let searchMemory: SearchMemory | null = null;
  // 입력 원문의 요청기와 지식 글의 판. 송신기와 같은 조건에서만 만든다.
  let inputSource: ReturnType<LearnedPorts["source"]> = null;
  let knowledge: Knowledge | null = null;
  // 박자는 보내기를 깨우기만 하고 기다리지 않는다: 원문 요청기의 묻기(SOURCE_ASSEMBLY_BUDGET_MS까지)를 박자 기한에 넣지 않는다.
  // 겹친 깨우기는 송신기가 tick_running으로 건너뛴다. 끝 차례가 시작되면 깨우지 않는다.
  const kickSessionInput = (executorId: string): void => {
    const sender = sessionInput;
    if (sender === null || stopping) return;
    void sender.tick({ executorId }).then(
      (result) => log("session_input", sessionInputSummary(result)),
      () => log("session_input", { kind: "threw" }),
    );
  };
  const need = <T>(value: T | null): T => {
    if (value === null) throw new Error("not_wired");
    return value;
  };
  const beats: CycleBeats = {
    linkLoss: (clocks, policy, input) =>
      make.ticks.linkLoss({ ledger, connections: { occupancy: (source) => table().occupancy(source) }, restorer, ...clocks, beatValid: effectsOpen }, policy, input),
    // 판정은 접수 문을 본다: 정지 중·허가 폐기·복원 전에는 확정도 열리지 않으므로 판정만 앞당기지 않는다(result-check.md "접수").
    // 실행기의 failed_stopped 답은 답 줄이 같은 자리(stoppedAnswers)에 적는다(result-check.md "결과 없음 판정").
    resultCheck: (now) => {
      judgedAt = now;
      const checked = make.ticks.resultCheck({ ledger, intake, beatValid: effectsOpen, stopped: stoppedAnswers }, now);
      // 같은 박자의 배정과 세션 박자보다 먼저 넘긴다: 앞의 감독이 받은 결과는 이 감독의 기억에 없어, 박자 뒤에 넘기면 그 실패를 모른 채 계정을 고른다.
      if (settings.accountSwitching === true && checked.kind === "ran") for (const run of checked.runs) if (run.outcome === "judged") accountRecorder?.resultSettled(run.runId);
      return checked;
    },
    life: (clock, input) =>
      make.ticks.life(
        { ledger, intake, links: need(wire).links, clock, random: deps.random, signer: signing.signer, sink: need(wire).sink, beatValid: effectsOpen },
        settings.life,
        input,
      ),
    resend: (clock, policy, input) =>
      make.ticks.resend({ ledger, intake, links: need(wire).links, clock, random: deps.random, signer: signing.signer, sink: need(wire).sink, beatValid: effectsOpen, ...(bundles === null ? {} : { bundles }), isPullRun }, policy, input),
    // 증거·맡기지 않을 실행기는 같은 답 줄의 것이다: confirm이 보는 연결(내보내기 포트의 answers)과 정지 세대(published)가 이 박자의
    // intake·배정과 같은 원천이어야 장부 직전의 확인이 닫기의 근거와 같은 줄을 본다(unreceived.md "같은 객체"). 답 줄은 부를 때
    // 읽는다(박자 함수 본문에서 위임한다).
    unreceived: (now) => {
      const answered = need(lines);
      return make.ticks.unreceived({ ledger, evidence: answered.evidence, withheld: answered.withheld, intake, observationsSettled: unreceivedSettled, beatValid: effectsOpen, rehello }, now);
    },
    assign: async (now) => {
      const result = await make.ticks.assign(assignPorts(), loopPolicy, now);
      noteHolds(result);
      if (sessionPolicy !== null) {
        let session: SessionTickResult | null = null;
        try {
          session = await make.ticks.session(sessionPorts(), sessionLoopPolicy, now);
        } catch {
          session = null;
        }
        log("session_beat", sessionSummary(session));
        kickSessionInput(sessionPolicy.executorId);
        blockedNotice?.beat();
      }
      return result;
    },
  };
  // 세대를 모르면 "후보 없음"이 아니라 모름이다(assign-loop.ts의 CandidateSource). 연결 표도 안에서 세대를 읽고 모르면 빈 목록을 내므로, 읽은 뒤에도
  // 세대가 그대로인지 본다.
  const candidates: CandidateSource = {
    candidates: () => {
      const generation = restorer.stopGeneration();
      if (generation === null) return { known: false };
      const value = table().candidates(restorer);
      return restorer.stopGeneration() === generation ? { known: true, value } : { known: false };
    },
  };
  // 배정이 고른 계정의 자격 참조. 값 송신(issuance)과 같은 파일 포트·같은 정책이라 참조와 송신이 같은 계정 폴더 규칙을 본다.
  // 정책의 revisionOf가 모름이면 파일을 열지 않고 모름이다(credential-ref.md). 박자마다 새로 만들지 않는다.
  const credentials = roleCredentialPort(deps.credentialFiles, settings.credentials);
  // 배정 전 사실. 시험 배정 값이면 시험 공급자(앞 실행의 종료는 장부에서, 다섯 사실은 고정 T1 부탁일 때만, D-130)이고, 아니면 모두 모름이다:
  // 고르기가 보류하고 시작하지 않는다.
  // 박자마다 새로 만들지 않는다.
  const facts: FactSource = settings.testAssign === true ? testFactSource(ledger) : { facts: () => ({}) };
  // 진단 배정이면 저장한 질문을 확인한 진단 부탁의 사실을 채운다. 진입점은 시험 배정 값과 함께 켜지 않는다.
  const storedBrief = briefReader(ledger, backend.backend);
  // 링크가 물음 하나의 답을 기다리는 시간. 게시 도구도 이 값으로 남은 시간을 센다.
  const frontReplyWaitMs = timing.restoreStepWaitMs - FRONT_REPLY_MARGIN_MS;
  const diagnosisFacts = settings.diagnosis === undefined ? null : diagnosisFactSource(ledger, storedBrief, ledgerClock);
  const authorFacts = author === null ? null : authorFactSource(ledger, storedBrief, ledgerClock, assignPolicy.originOf);
  const otherFacts = diagnosisFacts ?? facts;
  const reviewFacts = review === null || artifacts === undefined ? null : reviewFactSource(ledger, storedBrief, ledgerClock, assignPolicy.originOf, artifacts);
  const readerFacts = reader === null ? null : readerFactSource(ledger, storedBrief, ledgerClock, assignPolicy.originOf);
  const pullReviewFacts = pullReview === null ? null : pullReviewFactSource(ledger, storedBrief, ledgerClock, assignPolicy.originOf, reviewFacts ?? otherFacts);
  // 맡기지 않는 역할의 부탁은 다른 사실로 떨어진다. 진단의 사실은 자기 역할이 아니면 앞 실행 밖의 칸을 비운다.
  const factsByRole = new Map<string, FactSource | null>([[AUTHOR_ROLE, authorFacts], [REVIEW_ROLE, pullReviewFacts ?? reviewFacts], [READER_ROLE, readerFacts]]);
  const roleFacts: FactSource = { facts: (request) => (factsByRole.get(request.role) ?? otherFacts).facts(request) };
  // PR 리뷰를 끈 감독도 가른다: 켠 동안 적힌 대기 실행을 닫아야 한다.
  const purposeOf = runPurpose(ledger);
  const isPullRun = pullRunOf(ledger);
  let briefs: BriefDesk | null = null;
  // 자체 리뷰를 맡기지 않는 감독에서는 null이다.
  let bundles: BundleDesk | null = null;
  const assignPorts = () => ({
    ledger,
    intake,
    connections: candidates,
    withheld: need(lines).withheld,
    facts: roleFacts,
    credentials,
    random: deps.random,
    signer: signing.signer,
    sink: need(wire).sink,
    beatValid: effectsOpen,
    briefs: need(briefs),
    ...(bundles === null ? {} : { bundles }),
    purposeOf,
  });
  const sessionPorts = () => ({
    ledger,
    intake,
    connections: candidates,
    credentials,
    random: deps.random,
    signer: signing.signer,
    sink: need(wire).sink,
    unsettled: (runId: string, at: number) => sessionInput?.unsettled(runId, at) ?? [],
    beatValid: effectsOpen,
    ...(learned.served === undefined ? {} : { served: learned.served }),
    ...(blockedNotice === null ? {} : { blocked: blockedNotice.notice }),
    ...(accountRecorder?.sessionBlocked === undefined ? {} : { accountBlocked: accountRecorder.sessionBlocked }),
  });
  let cycle: Cycle;
  try {
    cycle = make.cycle({
      beats,
      serverTick: () => need(server).tick(),
      ledgerClock: shared,
      monotonic: { now: () => Math.floor(deps.monoNow()) },
      // 순서기가 박자 여섯을 부르기 직전마다 본다. 5단계를 받아들였고 효과의 문이 열렸을 때만 참이다(기한을 넘긴 박자의 남은 박자를 막는다).
      restoreDone: () => restored() && effectsOpen(),
      ledger,
      policy: settings.cycle,
      observe: (report) => {
        log("beat", summarize(report));
        alertConflicts(report);
        noteSettledResults(report);
        watchResultWait(report);
      },
    });
  } catch (error) {
    closeLedger();
    return fail("server", SUPERVISOR_EXIT.server, `cycle:${error instanceof Error ? error.message : "invalid"}`);
  }
  if (signal.aborted) {
    closeLedger();
    return aborted("before_server");
  }

  // 실제 현관의 수신. 서버보다 먼저 만들어 서버의 frontDoor로 넘긴다(서버의 tick·재료 교체·종료가 이 수신에도 닿는다). 링크는 연결마다
  // 수신이 만든다. 링크가 받는 것: 시계는 장부 시계 하나(연결 서버·수신·처리기와 같은 함수), 권위 값은 이 조립의 접수 문 그대로(intake:
  // 허가는 복원기의 접수, 정지 세대는 복원기의 정지 기록), nonce는 장부의 것(재시작에도 남는다, 감독 전체 하나), 답은 장부 읽기, 효과는
  // 프로세스에 하나인 처리기다. 링크마다 풀기 확정의 끝을 지켜본다(watchRestart).
  // 풀기 확정 신호가 있고 그 효과의 receive가 돌아왔다(바로 답 쓰기가 끝났거나 실을 길이 없다). 주기가 다음 차례에 100으로 끝낸다.
  let frontRestartReady = false;
  // 시험 고정 답의 처리 루프(시험 허용일 때만). 수신 처리는 기다리지 않고, 입력을 받은 뒤 한 바퀴를 깨우기만 한다.
  let testReply: TestReply | null = null;
  // 고정 안내(세션 정책이 있고 실제 현관일 때만). 쓸 계정이 없다는 안내는 세션 박자의 blocked 포트가 여는데, 그 포트는 계정을 고르는 감독의 박자만
  // 부른다. 앞 세션이 끝맺지 못한 말의 안내와 이어 묻기는 고르지 않는 감독에서도 돈다.
  let blockedNotice: BlockedNotice | null = null;
  const noteRestart = (inbound: Inbound | null) => {
    const signal = frontEffects?.restart() ?? null;
    if (signal === null || frontRestartReady) return;
    // 다른 봉투의 처리가 끝난 것은 기다림의 끝이 아니다. receive가 던졌으면(inbound null) 그 연결로 답을 실을 길이 없으므로 기다리지 않는다.
    // 함정: null 갈래는 던진 봉투가 그 풀기 확정인지 보지 않는다. link.ts의 receive는 처리 중 예외를 모두 Inbound(failed 등)로 바꿔 던지지
    // 않으므로 지금은 닿지 않는다. 링크가 던지게 바뀌면 다른 연결의 예외가 답 쓰기 전에 끝낼 수 있으니 이 갈래를 그 링크로 좁힌다.
    if (inbound !== null && !(inbound.kind === "effect" && inbound.action === signal.action && inbound.job.job_id === signal.jobId)) return;
    frontRestartReady = true;
  };
  const watchRestart = (link: FrontDoorLink): FrontDoorLink => ({
    receive: async (raw) => {
      let inbound: Inbound | null = null;
      try {
        inbound = await link.receive(raw);
        return inbound;
      } finally {
        noteRestart(inbound);
        if (inbound?.kind === "effect" && inbound.action === "input_submit") testReply?.kick();
      }
    },
    handshake: () => link.handshake(),
    readStopRecord: () => link.readStopRecord(),
    lookupJob: (job) => link.lookupJob(job),
    sendOutput: (job, body, options) => link.sendOutput(job, body, options),
    fetchSourcePiece: (asked, options) => link.fetchSourcePiece(asked, options),
    lookupRepositoryBase: (repository, options) => link.lookupRepositoryBase(repository, options),
    lookupPullRequest: (repository, number, options) => link.lookupPullRequest(repository, number, options),
    fetchKnowledgePiece: (asked, options) => link.fetchKnowledgePiece(asked, options),
    peerRow: () => link.peerRow(),
    close: () => link.close(),
  });
  if (liveFront !== null && frontEffects !== null) {
    const effectsPort = frontEffects;
    try {
      const authority = make.frontDoorAuthority(ledger, intake);
      const nonces = ledger.nonceStore();
      const answers = ledgerAnswers(ledger);
      // 후보 내용 조회의 답. 묻기 상한이 프로세스 전체 값이라 연결마다 만들지 않는다. 기록은 갈래 이름뿐이다(내용·digest 없음).
      const candidates = ledgerCandidates({
        ledger,
        backend: backend.backend, ...(artifacts === undefined ? {} : { artifacts }),
        ...(pullReview === null ? {} : { reviews: pullReviewBytes(ledger, pullReviewReader(ledger, backend.backend), ledgerClock) }),
        gate: candidateIntake,
        now: ledgerClock,
        observe: (note) => log("frontdoor_candidate", note.kind === "limited" ? { kind: note.kind } : { kind: note.kind, cause: note.cause }),
      });
      // 시험 고정 답. 문은 출력 송신기와 같은 조립의 접수 문(intake), 링크는 지금 링크, 결과 보관소는 후보 조회와 같은 백엔드다.
      // 주기는 서버가 선 뒤에 시작한다(아래 8).
      if (testReplyOn) {
        testReply = createTestReply({
          ledger,
          backend: backend.backend,
          gate: intake,
          current: currentLink,
          now: ledgerClock,
          random: deps.random,
          everyMs: timing.beatEveryMs,
          setTimer: deps.setTimer,
          observe: (note) => log("test_reply", note.kind === "skipped" ? { kind: note.kind, reason: note.reason } : { kind: note.kind, outcome: note.outcome, reason: note.reason }),
        });
      }
      if (sessionPolicy !== null) {
        blockedNotice = createBlockedNotice({
          ledger,
          backend: backend.backend,
          gate: intake,
          current: currentLink,
          now: ledgerClock,
          floor: () => shared.floor(),
          random: deps.random,
          observe: (note) => log("blocked_notice", { step: note.step, outcome: note.outcome, reason: note.reason }),
        });
      }
      receiver = make.frontDoorReceiver({
        createLink: (send) =>
          watchRestart(
            make.frontDoorLink({
              now: ledgerClock,
              // 두 키 포트는 부르지 않고 그대로 넘긴다: 조립은 v2 봉투를 봉하지 않는다(start-send.test.ts의 봉하는 자리 목록).
              frontDoorKey: liveFront.frontDoorKey,
              seal: liveFront.seal,
              random: deps.random,
              policyRevision: settings.expectedPolicyRevision,
              authority,
              nonces,
              send,
              answers,
              effects: effectsPort,
              candidates,
              ...(learned.answer === undefined ? {} : { learned: learned.answer }),
              setTimer: deps.setTimer,
              // 링크의 묻기는 복원 단계 안에서만 부른다. 단계 기한보다 짧게 두는 까닭은 FRONT_REPLY_MARGIN_MS.
              replyWaitMs: frontReplyWaitMs,
            }),
          ),
        clock: ledgerClock,
        maxPendingWriteBytes: settings.maxPendingWriteBytes,
        observe: (note) =>
          log(
            "front_door_link",
            note.kind === "closed"
              ? { kind: note.kind, connection: note.connection, cause: note.cause, frame: note.frame ?? null }
              : note.kind === "refused"
                ? { kind: note.kind, reason: note.reason }
                : { kind: note.kind, connection: note.connection },
          ),
      });
    } catch {
      closeLedger();
      return fail("server", SUPERVISOR_EXIT.server, "front_door");
    }
  }
  const frontReceiver = receiver;

  // 사본 내주기는 장부의 snapshotImage 하나만 쓴다(송신·래치·복원기와 닿지 않는다).
  const ledgerCopy =
    ledgerCopyNamespace === undefined
      ? null
      : createLedgerCopyReceiver({
          snapshot: (maxBytes) => ledger.snapshotImage({ maxBytes }),
          setTimer: deps.setTimer,
          requestWaitMs: DEFAULT_REQUEST_WAIT_MS,
          transferWaitMs: DEFAULT_TRANSFER_WAIT_MS,
          observe: (note) => log("ledger_copy", { ...note }),
        });

  // 6. 서버. 답 줄이 서기 전의 deliver는 던져 그 연결을 닫는다. 1단계 전이라 맞춤에 답하지 않으므로 실제로는 오지 않는다.
  let deliver: (output: Delivered) => void = () => {
    throw new Error("not_ready");
  };
  const start: { work: Promise<StartResult> | null } = { work: null };
  const started = await runBy(
    deadline(timing.startupWaitMs),
    () =>
      (start.work = deps.startServer({
      host: settings.listen.host,
      port: settings.listen.port,
      material,
      clock: ledgerClock,
      registry,
      restorer: published,
      runGeneration: (runId) => ledger.runGeneration(runId),
      nonces: ledger.nonceStore(),
      reply: signing.reply,
      settings: settings.connection,
      deliver: (output) => deliver(output),
      observe: (note) => log("server", note.kind === "closed" ? { kind: note.kind, cause: note.cause, ...(note.frame === undefined ? {} : { frame: note.frame }) } : note.kind === "rejected_tls" || note.kind === "artifact_rejected" ? { kind: note.kind, reason: note.reason } : { kind: note.kind }),
      maxPendingWriteBytes: settings.maxPendingWriteBytes,
      ...(frontReceiver !== null && liveFront !== null ? { frontDoor: frontReceiver, frontDoorNamespace: liveFront.namespace } : {}),
      ...(ledgerCopy !== null ? { ledgerCopy, ledgerCopyNamespace } : {}),
      ...(sessionTargets.length > 0 ? { sessionTargets } : {}),
      ...(artifacts === undefined
        ? {}
        : {
            artifacts: {
              targets: artifactTargets,
              take: (principal: string, artifact: { readonly runId: string; readonly digest: string; readonly bytes: Uint8Array }) => {
                const refused = acceptArtifact({ store: artifacts, ledger }, principal, artifact, ledgerClock());
                log("artifact", { kind: refused === null ? "kept" : "refused", runId: artifact.runId, digest: artifact.digest, bytes: artifact.bytes.length, reason: refused });
              },
            },
          }),
      ...(sessionPolicy !== null && liveFront !== null
        ? {
            values: (connection: number, value: { readonly value: Uint8Array; readonly id: string; readonly digest: string }) => {
              const calls = toolCalls;
              if (calls !== null) calls.onValue(connection, value);
              else value.value.fill(0);
            },
          }
        : {}),
      })),
    signal,
  );
  if (started.kind !== "done" || !started.value.ok) {
    // 받아들이지 않은 시작(기한 넘김·멈춤·타이머 없음)이 서버를 세웠으면 그 서버를 닫는다. 기다리지 않는다: 프로세스가 곧 끝난다.
    const late = start.work;
    if (late !== null && started.kind !== "done" && started.kind !== "failed") {
      void late.then(
        (late) => {
          if (late.ok) late.server.close().catch(() => {});
        },
        () => {},
      );
    }
    closeLedger();
    if (started.kind === "aborted") return aborted("server_start");
    if (started.kind !== "done") return fail("server", SUPERVISOR_EXIT.server, `start:${started.kind}`);
    const failure = (started.value as Extract<StartResult, { ok: false }>).failure;
    if (failure.kind === "no_material") return fail("material", SUPERVISOR_EXIT.material, `tls:${failure.reason}`);
    return fail("server", SUPERVISOR_EXIT.server, `start:${failure.kind}`);
  }
  const live: ConnectionServer = started.value.server;
  server = live;

  // 7. 서버가 돌려준 이 동기 구간에서 발급·내보내기 포트·답 줄을 만든다. 사이에 await가 없어 소켓 사건이 끼지 않는다.
  let issuance: Issuance;
  let madeIssuance: Issuance | null = null;
  try {
    const queries = make.queries();
    // 자격 값 보내기와 같은 서버·장부·시계·두 문이다.
    const desk = {
      server: live,
      ledger,
      gate: { stopGeneration: () => published().stopGeneration(), intakeOpen: () => cycle.issuanceOpen() && effectsOpen() && published().intakeOpen() === true },
      clock: shared,
    };
    if (review !== null && artifacts !== undefined) bundles = createBundleDesk({ ...desk, read: reviewBundleReader(ledger, artifacts), isPullRun, observe: (note) => log("bundle", { ...note }) });
    briefs = createBriefDesk({
      ...desk,
      read: briefReader(ledger, backend.backend),
      observe: (note) => log("brief", { ...note }),
    });
    issuance = make.issuance({
      // 발급 깃발은 순서기의 깃발에 효과의 문을 더한 것이다. 내보내기 포트의 lastCheck와 자격 값의 두 문이 이 깃발을 맨 앞에서 본다.
      // 닫기는 순서기 그대로다.
      cycle: { issuanceOpen: () => cycle.issuanceOpen() && effectsOpen(), closeIssuance: () => cycle.closeIssuance() },
      server: live,
      restorer: published,
      ledger,
      clock: shared,
      files: deps.credentialFiles,
      policy: settings.credentials,
      ...(settings.accountSwitching === true ? { sessionAccount: createSessionCredentialGate(ledger) } : {}),
      briefs,
      ...(bundles === null ? {} : { bundles }),
      observe: (note) =>
        log("issuance", note.kind === "credential" ? { kind: note.note.kind, outcome: note.note.kind === "attempt" ? note.note.outcome : null } : note.kind === "shutdown" ? { kind: "shutdown", step: note.step } : { kind: note.kind }),
    });
    madeIssuance = issuance;
    const holder: { lines: AnswerLines | null } = { lines: null };
    // 정책이 다른 작업자에게는 새 실행을 여는 지시를 싣지 않는다. 배정 박자의 대조 뒤에 바뀐 인사와 시작의 재전송이 여기서 걸린다. D-90 박자에는
    // 넘기지 않는다: 그 박자는 맡기지 않을 실행기의 시작을 닫지 않으므로, 넣으면 받지 않은 시작이 정책이 맞을 때까지 자리를 쥔다.
    const withheld: WithheldSource = {
      executors: () => {
        const held = need(holder.lines).withheld.executors();
        if (held.known !== true || executors.workers.length === 0) return held;
        const differ = mismatched();
        return differ.size === 0 ? held : { known: true, value: [...new Set([...held.value, ...differ])] };
      },
    };
    // 맡기지 않을 실행기로 가는 시작은 막힌 동안 재전송 박자마다 다시 걸린다. 같은 지시의 기록은 한 줄이면 된다.
    const withheldNoted = new Set<string>();
    wire = make.sink({
      server: live,
      restorer: published,
      // 답 줄이 내보내기 포트를 받아야 하므로 내보내기 포트를 먼저 만든다. 맡기지 않을 실행기는 같은 답 줄에 위임한다.
      withheld,
      clock: shared,
      queries,
      observe: (note) => {
        if (note.kind === "not_sent" && note.reason === "withheld") {
          if (withheldNoted.has(note.requestId)) return;
          withheldNoted.add(note.requestId);
        }
        log("sink", note.kind === "not_sent" ? { kind: note.kind, action: note.action, reason: note.reason } : { kind: note.kind });
      },
      issuanceOpen: issuance.issuanceOpen,
    });
    lines = make.lines({
      table: () => live.table(),
      restorer: published,
      ledger,
      results: { backend: backend.backend, ledger, ...(artifacts === undefined ? {} : { artifacts }), ...(accountRecorder === null ? {} : { onStored: accountRecorder.resultStored }) },
      random: deps.random,
      signer: signing.signer,
      clock: shared,
      wire,
      queries,
      cycle,
      observationsSettled,
      // 프로세스에 하나인 D-90 증거 장부. 답 줄을 다시 만드는 길이 생기면 같은 장부를 넘겨야 번호가 이어지고 앞 줄이 쥔 답이 오염으로 남는다.
      evidenceBook: createAnswerEvidenceBook(),
      stopped: stoppedAnswers,
      onAccepted: (forward, outcome) => {
        const usage = diagnosisUsage(forward, outcome);
        if (usage !== null) log("diagnosis_usage", usage);
        const role = roleUsage(forward, outcome);
        if (role !== null) log("role_usage", role);
      },
      observe: (note) => {
        if (note.kind === "fault") log("answer_fault", { where: note.where });
        else if (note.kind === "hello") log("hello", { outcome: note.outcome.kind });
        // 바이트가 없어 받지 않은 작성 결과는 ack가 없어 되풀이된다. 다른 기록에는 까닭이 없다.
        else if (note.kind === "receipt" && note.outcome.outcome === "result_refused" && note.outcome.reason.startsWith("artifact_")) log("artifact", { kind: "result_refused", runId: note.outcome.runId, reason: note.outcome.reason });
        // 답 줄은 장부 반영·ack 초안·줄의 상태를 정한 뒤에 기록하고 기록의 예외를 삼킨다(answers.ts의 note). 그래서 경보 줄은 ack·장부·줄을 바꾸지 않는다.
        alertLedger(note);
      },
      credentials: issuance.credentials,
    });
    holder.lines = lines;
    if (sessionPolicy !== null && liveFront !== null) {
      const source = createSourceReader({
        ledger,
        link: currentLink,
        // 이 프로세스의 복원기 하나가 허가를 낸다. 버려진 허가는 이 프로세스에서 다시 열리지 않으므로(look의 halted·closedByFront) 같은 객체로 충분하다.
        intakePermit: () => (intake.intakeOpen() ? restorer : null),
        elapsed: () => deps.monoNow(),
      });
      inputSource = source;
      sessionInput = make.sessionInput({
        ledger,
        // 새 일의 문(접수 문)이다. 보내기는 새 입력을 세션에 넣는 일이다.
        gate: intake,
        source,
        signer: signing.session,
        ackSigner: signing.signer,
        wire: live,
        clock: shared,
        random: deps.random,
        handed: (word) => searchMemory?.wordHanded(word),
        ...(learned.served === undefined ? {} : { served: learned.served }),
      });
      const { diagnosis } = settings;
      const cardPaths = settings.cardPaths === true;
      const linked = diagnosis !== undefined && executors.diagnosis.length > 0;
      let publication: ReturnType<typeof createPublicationWiring> | null = null;
      if (diagnosis !== undefined) log("worker_tools", { linked, diagnosisExecutors: executors.diagnosis.length });
      if (linked) {
        const ports = createToolPorts({
          ledger,
          results: backend.backend,
          policy: author === null ? diagnosisToolPolicy : withAuthorPolicy(diagnosisToolPolicy),
          config: { purposeBriefMaxChars: DIAGNOSIS_BRIEF_MAX_CHARS },
          random: deps.random,
          ...(artifacts === undefined ? {} : { artifacts }),
          cardPaths,
          changeNotes: settings.changeNotes === true,
          cancel: { links: wire.links, clock: shared, signer: signing.signer, sink: wire.sink, observe: (note) => log("worker_cancel", cancelSummary(note)) },
        });
        const reviewing = review === null ? {} : { review: reviewPort(ledger, storedBrief, assignPolicy) };
        const reading = reader === null ? {} : { reader: readerPort(ledger, assignPolicy) };
        const readBase: ReadBase | null =
          author === null
            ? null
            : async (...asked) => {
                const answer = await readRepositoryBase(currentLink, ...asked);
                if (answer.kind !== "pinned") log("author_base", { kind: answer.kind, why: answer.kind === "unavailable" ? answer.reason : answer.cause });
                return answer;
              };
        const readPull: ReadPull = async (...asked) => {
          const answer = await readAskedPull({ source, link: currentLink, elapsed: () => deps.monoNow() }, ...asked);
          if (answer.kind !== "pinned") log("pull_pin", { kind: answer.kind, ...("reason" in answer ? { why: answer.reason } : "cause" in answer ? { why: answer.cause } : {}) });
          return answer;
        };
        workerTools = createWorkerWiring({
          ...(pullReview === null ? {} : { pull: { port: pullReviewPort(ledger, storedBrief, assignPolicy), readPull } }),
          ...(readBase === null ? {} : { author: { port: { ...authorPort(ledger, storedBrief, assignPolicy.originOf, assignPolicy.accounts), cardPaths }, readBase } }),
          ledger, ports: { ...ports, ...reviewing, ...reading, workers: { attached: attachedWorkers } }, now: ledgerClock, monoNow: () => deps.monoNow(), setTimer: deps.setTimer, programLimitMs: diagnosis.programLimitMs });
        // 자체 리뷰를 맡기지 못하는 감독은 변경을 낼 근거가 없어, 변경의 작업을 없는 작업으로 답한다.
        const changes = review !== null && artifacts !== undefined;
        if (changes || pullReview !== null) {
          const changeWork: ReturnType<typeof publicationWork> = changes ? publicationWork(ledger, ports.ledger.readResult, storedBrief, ledgerClock) : () => ({ known: true, value: null });
          publication = createPublicationWiring({
            ledger,
            work: pullReview === null ? changeWork : pullPublicationWork(pullReviewReader(ledger, backend.backend), ledgerClock, changeWork),
            ...(changes ? { artifacts } : {}),
            asked: (inputJobId, waitMs) => readPublicationAsk(source, inputJobId, waitMs),
            cardPaths,
            outputs: { ledger, gate: intake, current: currentLink, now: ledgerClock, random: deps.random },
            replyWaitMs: frontReplyWaitMs,
            monoNow: () => deps.monoNow(),
          });
          log("publication_tool", { linked: true, ...(pullReview === null ? {} : { changes, pullReviews: true }) });
        }
      }
      // 복원이 앞 실행을 옮기기 전에는 앞 감독에게서 판을 받은 세션이 다시 이어져 물을 수 있다. 고른 판은 앞 감독의 메모리에 있었으므로, 그때 현관에 물으면
      // 한 세션이 두 판을 본다.
      if (settings.knowledge === true) knowledge = createKnowledge({ link: () => (restored() ? currentLink() : undefined), elapsed: () => deps.monoNow(), setTimer: deps.setTimer, observe: (note) => log("knowledge_read", { ...note }) });
      if (settings.searchMemory === true) searchMemory = createSearchMemory({ ...(knowledge === null ? {} : { knowledge }), ...(learned.search === undefined ? {} : { learned: learned.search }), ledger, files: memoFiles, memosKept: settings.memoKeep === "on", originOf: assignPolicy.originOf, clock: shared, monoNow: () => deps.monoNow(), setTimer: deps.setTimer });
      // request_reply의 내부 연산 의존은 시험 고정 답과 같은 값이다(문은 접수 문, 링크는 지금 링크, 결과 보관소는 같은 백엔드).
      // 다시 내기 루프의 쉼은 시험 고정 답의 쉼과 같은 값(박자 주기, 두 배씩, 상한 BACKOFF_MAX_BEATS 박자)이다. 관리자가 정할 값(J9)이다.
      replyWiring = createReplyWiring({
        ledger,
        replies: { ledger, backend: backend.backend, gate: intake, current: currentLink, now: ledgerClock, random: deps.random },
        // 진단 결과나 지난 메모(남이 쓴 로그가 섞인 글)가 세션에 들어오는 조립에서만 답 글에 비밀 검사를 건다. 대화만 되는 조립의 답은 봇이 막을 꼴만 본다.
        ...(linked || searchMemory !== null ? { screen: scanText } : {}),
        ...(settings.replyStart === true ? { starts: true } : {}),
        pace: { everyMs: timing.beatEveryMs, maxBeats: BACKOFF_MAX_BEATS, setTimer: deps.setTimer },
        observe: (note) => log("reply_follow", note),
        onTurnFailure: (failure) => {
          log("turn_failure", { runId: failure.runId, error: failure.error });
          accountRecorder?.turnFailed(failure);
        },
        ...(accountRecorder === null ? {} : { onModelReply: accountRecorder.modelReplied }),
      });
      const erasing = createEraseWiring({
        ledger,
        outputs: { ledger, gate: intake, current: currentLink, now: ledgerClock, random: deps.random },
        replyWaitMs: frontReplyWaitMs,
        monoNow: () => deps.monoNow(),
      });
      const modelTools = { ...workerTools?.handlers, ...publication, ...erasing, ...searchMemory?.handlers, ...learned.tool };
      toolCalls = make.toolCalls({
        ledger,
        gate: intake,
        signer: signing.session,
        wire: live,
        clock: shared,
        random: deps.random,
        handlers: { ...replyWiring.handlers, ...(accountRecorder === null ? modelTools : accountRecorder.watchModel(modelTools)) },
        watchReceipt: sessionInput.watchReceipt,
        setTimer: deps.setTimer,
        observe: (note) => log("tool_call", note),
      });
    }
    const ready = lines;
    const sessionIo = sessionInput;
    const calls = toolCalls;
    deliver = (output) => {
      if (output.kind !== "session_io") return ready.deliver(output);
      // 세션 입출력 판. receipt_input은 송신기가 처리 위치에 반영하고 ack한다. tool_call은 도구 호출 모듈이 값 틀을 기다려 처리기에 넘기고
      // 같은 연결로 답한다(boot.md "세션 입출력 받기·보내기"). 송신기·도구 호출 모듈이 없으면(정책 또는 현관 없음) 기록 한 줄만 남긴다.
      const action = output.verified.action;
      if (action === "receipt_input" && sessionIo !== null) return log("session_receipt", sessionReceiptSummary(sessionIo.onReceipt(output.connection, output.verified)));
      if (action === "tool_call" && calls !== null) return calls.onCall(output.connection, output.verified);
      log("session_io_unhandled", { action, connection: output.connection });
    };
  } catch {
    // 발급 문을 만들었으면 그 문으로 닫는다(깃발 → 서버). 만들기 전에 실패했으면 서버를 직접 닫는다. 닫기는 시각을 읽지 못해도 부른다.
    const made = madeIssuance;
    const closed = await runBy(deadline(timing.stopWaitMs) ?? Number.NaN, () => (made !== null ? made.shutdown() : live.close()));
    const ledgerClosed = closeLedger();
    log("boot_cleanup", { serverClosed: closed.kind === "done", ledgerClosed });
    return fail("server", SUPERVISOR_EXIT.server, "wiring");
  }
  log("boot_step", { step: "server", port: live.port });
  testReply?.start();

  // 8. 주기와 끝 차례.
  const answerLines: AnswerLines = lines;
  let wake: () => void = () => {};
  let ending: Promise<number> | null = null;
  // done은 끝 차례가 시작될 때(stop() 또는 치명 실패) 그 약속을 따른다.
  let settle: (code: number) => void = () => {};
  const settled = new Promise<number>((resolve) => {
    settle = resolve;
  });
  let lastRestoreFailure = "";
  let closedByFrontNoted = false;

  // 치명 코드를 처음 정할 때 박자 안의 문이 이미 붙잡은 사유(halted)가 있으면 그것을 사유로 적는다. 그 사유를 붙잡은 박자가 뒤이어
  // 기한을 넘기면 끝 차례는 beat_lapsed로 들어오는데, 그 이름만 적으면 먼저 생긴 원인(허가 읽기 실패 등)이 기록에서 사라진다.
  // 나중에 온 이름은 later 칸에 남긴다. 이 자리는 halted 변수만 읽는다(장부를 다시 읽지 않는다).
  // fatal은 한 번만 적고, 적었는지는 코드(96)가 아니라 이 깃발로 가른다: 명시적 정지(why = stop)는 여기서 코드를 정하지 않으므로
  // 서버 닫기 실패가 96을 먼저 정하면, 코드로 가르는 자리는 붙잡은 사유를 적지 않고 지나간다.
  let fatalLogged = false;
  // TLS 재료 다시 읽기(아래 9). 끝 차례가 첫머리에서 멈춘다.
  let reloader: MaterialReloader | null = null;
  const REJOINED = "restore_peers_rejoined";
  const FRONT_RESTART = "frontdoor_restart";
  const markFatal = (why: string) => {
    // 돌아온 실행기와 현관의 풀기 확정의 끝 차례는 치명이 아니라 코드만 정한다. 끝 차례 안의 실패(닫기 실패·기한 넘김·붙잡은 사유)는
    // 그 뒤에 96으로 덮는다. 먼저 시작된 끝 차례(정지 요청 등)의 코드는 바꾸지 않는다.
    if (why === REJOINED || why === FRONT_RESTART) {
      if (ending === null && exitCode === 0) exitCode = why === REJOINED ? SUPERVISOR_EXIT.rejoined : SUPERVISOR_EXIT.frontdoor_restart;
      return;
    }
    if (why !== "stop" && !fatalLogged) {
      exitCode = SUPERVISOR_EXIT.fatal;
      fatalLogged = true;
      if (halted !== null && halted !== why) log("fatal", { reason: halted, later: why });
      else log("fatal", { reason: why });
    }
  };
  const finish = (why: string): Promise<number> => {
    if (ending !== null) {
      markFatal(why);
      return ending;
    }
    // 끝 차례의 기한은 진입 즉시, 치명 기록·깨우기·시계 읽기보다 먼저 정한다. 시각을 읽지 못해도 닫기는 부른다(NaN 기한은 unarmed → 96).
    const limit = deadline(timing.stopWaitMs) ?? Number.NaN;
    markFatal(why);
    stopping = true;
    reloader?.stop();
    // 쥐고 있는 worker_result를 먼저 깨운다. 아래에서 도구 호출의 처리기가 끝나기를 기다린다.
    workerTools?.stop();
    searchMemory?.stop();
    learned.stop();
    wake();
    ending = (async () => {
      // shutdown()을 부른 시점. 자격 값 쪽 intake_closed가 깃발 때문인지 진짜 접수 닫힘인지 가르는 기준이다.
      const reading = shared.read();
      // 현관 재시작의 까닭(처리기가 붙잡은 신호)을 같은 줄에 싣는다. 작업 ID는 싣지 않는다.
      const signal = why === FRONT_RESTART ? (frontEffects?.restart() ?? null) : null;
      log("shutdown_called", { reason: why, at: reading.state === "ok" ? reading.at : null, ...(signal !== null ? { cause: signal.cause, action: signal.action } : {}) });
      const closed = await runBy(limit, () => issuance.shutdown());
      if (closed.kind !== "done") {
        exitCode = SUPERVISOR_EXIT.fatal;
        log("shutdown_incomplete", { kind: closed.kind });
      }
      // 장부를 닫기 전에 이미 생긴 고장·허가 폐기를 코드에 반영한다. 멈춤 요청이 먼저 왔어도 0으로 덮지 않는다. 위 닫기 실패가
      // 96을 먼저 정했어도 fatal을 아직 적지 않았으면 그 사유를 적는다(닫기 실패의 진단은 shutdown_incomplete로 따로 남는다).
      const known = haltReason();
      if (known !== null && !fatalLogged) {
        exitCode = SUPERVISOR_EXIT.fatal;
        fatalLogged = true;
        log("fatal", { reason: known });
      }
      // 시험 고정 답의 바퀴가 장부를 쓰는 중일 수 있다. 새 바퀴를 막고 도는 바퀴를 끝 차례의 기한 안에서 기다린 뒤 장부를 닫는다.
      const reply = testReply;
      if (reply !== null) await runBy(limit, () => reply.stop());
      // 고정 안내의 이어 묻기도 답을 받은 뒤 장부를 읽고 적는다.
      const notices = blockedNotice;
      if (notices !== null) await runBy(limit, () => notices.stop());
      // 도구 호출의 처리기와 request_reply의 다시 내기 루프도 장부를 쓰는 중일 수 있다. 새 호출을 막고(도구 호출 먼저: 새 루프가 생기지 않게)
      // 도는 일을 같은 기한 안에서 기다린다.
      const calls = toolCalls;
      const wiring = replyWiring;
      if (calls !== null || wiring !== null)
        await runBy(limit, async () => {
          await calls?.stop();
          await wiring?.stop();
        });
      if (!closeLedger()) exitCode = SUPERVISOR_EXIT.fatal;
      // 마지막 장부 닫기(동기)도 끝 차례의 상한 안에 든다. 반드시 할 닫기를 모두 마친 뒤의 시각으로 판정한다. 발급 닫기가 이미 만료면
      // 그 기록이 있으므로 다시 적지 않는다.
      if (closed.kind === "done" && pastLimit(deps, limit)) {
        exitCode = SUPERVISOR_EXIT.fatal;
        log("shutdown_incomplete", { kind: "lapsed" });
      }
      log("stopped", { code: exitCode });
      return exitCode;
    })();
    void ending.then(settle);
    return ending;
  };

  const restoreSteps = [() => restorer.step1(), () => restorer.step2(), () => restorer.step3(), () => restorer.step4(), () => restorer.step5()] as const;
  // 2단계 앞 기다림(D-142). 처음 기다리기 시작한 단조 시각이다. 한 번 끝나면(모임, 상한, 시각·표를 읽지 못함) 이 프로세스에서 다시
  // 기다리지 않는다: 2단계가 모름으로 실패해 다시 부를 때는 곧바로 부른다.
  let peerWaitSince: number | null = null;
  // 필수 실행기가 정확히 하나일 때만 기다린다(D-143). 둘 이상이면 1단계 다음 주기에 곧바로 2단계를 부른다: 기다리는 동안 먼저 붙은
  // 실행기의 연결이 바뀌면(끊김, 다른 상태로 재접속) 2단계는 그 실행기의 앞 인사(장부 밖·정리 중 실행)를 보지 못하고, 답 줄도 끊긴
  // 연결의 인사로는 장부 밖 실행을 적지 않아 작업자 슬롯 차단이 빠진다. 하나면 그 실행기가 모이는 첫 주기에 기다림이 끝난다(그래도
  // 두 확인 사이에 붙었다 끊긴 연결의 답은 보지 못한다, boot.md 남는 한계). 0이면 기다릴 것이 없다.
  let peerWaitOver = requiredExecutors.length !== 1;
  // 5단계가 닫힌 까닭이 필수 실행기 빠짐뿐이었다(D-197). 서면 주기마다 연결 표를 보고, 빠졌던 필수 실행기가 모두 이번 복원기로 인사한
  // 연결 하나씩을 가지면 끝 차례를 밟아(99) 재시작에 맡긴다. 이 프로세스는 다시 판정하지 않는다(정한 것 1): 판정·장부 쓰기·기한은
  // 그대로이므로 그 시각에 관리자가 감독을 다시 띄운 것과 같은 순서다. 2단계 읽기와 5단계 수락 사이에 붙은 실행기는 선 다음 주기에 센다.
  let rejoinArmed = false;
  // 2단계가 본 빠짐이 필수 실행기뿐이었는가. 5단계의 peer_unconfirmed는 이웃의 종류를 가르지 않으므로 2단계 결과에서 가른다.
  // 현관·관측 중계가 빠졌으면 연결 표로 돌아옴을 알 수 없고, 연결은 있는데 full 답이 아닌 실행기(occupancy_unconfirmed만)는
  // 연결 표의 셈으로는 이미 붙어 있어, 어느 쪽이든 세우면 재시작이 되풀이된다.
  let onlyExecutorsMissing = false;
  const executorsOnly = (value: unknown): boolean => {
    try {
      const { missingPeers, duplicatePeers, occupancyUnconfirmed } = value as { missingPeers: unknown; duplicatePeers: unknown; occupancyUnconfirmed: unknown };
      if (!Array.isArray(missingPeers) || !Array.isArray(duplicatePeers) || !Array.isArray(occupancyUnconfirmed)) return false;
      const absent: unknown[] = [...missingPeers, ...duplicatePeers];
      return absent.every((peer) => typeof peer === "string" && requiredExecutors.includes(peer)) && occupancyUnconfirmed.every((executor) => absent.includes(executor));
    } catch {
      return false;
    }
  };
  const ONLY_PEERS: readonly string[] = ["peer_unconfirmed", "occupancy_unconfirmed"];
  // 이번 복원기로 맞추고 인사한 열린 연결이 정확히 하나가 아닌 필수 실행기의 수(2단계 occupancy_unconfirmed와 같은 셈). 연결 표의
  // 메모리만 읽는다(greetedCounts): 정지 세대·장부·실행 목록을 읽지 않는다. 주기마다 부르므로 장부를 읽으면 그 읽기의 일시 실패가
  // 2단계 전에 장부 고장(96)이 된다. 정지 세대와 점유의 확인은 2단계가 한다. 표를 읽지 못하면 null이다.
  const missingExecutors = (): number | null => {
    try {
      const greeted = table().greetedCounts(restorer);
      return requiredExecutors.filter((executor) => greeted.get(executor) !== 1).length;
    } catch {
      return null;
    }
  };
  // 이번 주기에 2단계를 미루는가. 모였거나, 상한이 지났거나, 시각이나 표를 읽지 못하면 기다림을 끝내고 2단계를 부르게 한다(모름을
  // 시간이 남은 것으로 읽지 않는다. 그 뒤는 예전과 같아 2단계 기한을 정하지 못하면 restore_unarmed다).
  const holdForPeers = (): boolean => {
    if (peerWaitOver) return false;
    const missing = missingExecutors();
    let at: number | null = null;
    try {
      const read = deps.monoNow();
      if (Number.isFinite(read)) at = read;
    } catch {
      at = null;
    }
    if (peerWaitSince === null) {
      if (missing !== null && missing > 0 && at !== null) {
        peerWaitSince = at;
        log("restore_wait", { step: 2, missing });
        return true;
      }
      peerWaitOver = true;
      return false;
    }
    const waitedMs = at === null ? null : at - peerWaitSince;
    if (missing !== null && missing > 0 && waitedMs !== null && waitedMs < PEER_WAIT_MS) return true;
    peerWaitOver = true;
    const outcome = missing === 0 ? "gathered" : waitedMs === null || missing === null ? "unknown" : "lapsed";
    log("restore_wait_end", { step: 2, outcome, missing, waitedMs: waitedMs === null ? null : Math.max(0, Math.floor(waitedMs)) });
    return false;
  };
  const kickRestore = () => {
    if (restoring || stage >= 5 || stopping) return;
    const index = stage;
    // 다음이 2단계면 필수 실행기가 모일 때까지 다음 주기에 다시 본다. 기다림이 끝난 뒤의 2단계는 아래에서 새 기한을 받는다.
    // 함정: 기다림을 끝내는 같은 동기 구간(표·시계 읽기, 기록 포트)에서 끝 차례가 시작될 수 있어 멈춤을 다시 본다.
    if (index === 1 && (holdForPeers() || stopping)) return;
    // 단계의 기한은 부르기 전에 정한다: 5단계의 판정·허가는 첫 호출 안에서 동기로 끝나므로, 부른 뒤에 정하면 그 비용이 상한에서 빠진다.
    const limit = deadline(timing.restoreStepWaitMs);
    if (limit === null) return void finish("restore_unarmed");
    // 함정: 기한을 정하는 시계 읽기(주입 포트) 안에서도 끝 차례가 시작될 수 있다. 멈춤이면 2단계를 부르지 않는다(D-142).
    if (index === 1 && stopping) return;
    restoring = true;
    stepLimit = limit;
    if (index === 4) stopsAtStep5 = frontEffects?.stopsApplied() ?? 0;
    const step: () => Promise<unknown> = restoreSteps[index]!;
    void runBy(limit, step).then((waited) => {
      restoring = false;
      // 기한 안에 받은 단계는 멈춤 중이어도 센다: 5단계가 장부에 낸 허가를 받아들인 허가로 맞춰야 끝 차례의 haltReason이 그 허가를
      // "받아들이지 않은 허가"로 읽지 않는다. 멈춤 중에는 기록만 남기지 않는다. 실패·기한 넘김은 멈춤보다 먼저 96이다.
      if (waited.kind === "done") {
        stage = index + 1;
        lastRestoreFailure = "";
        const step5 = stage === 5 ? (waited.value as { intakeMayOpen: boolean; closedBecause: readonly string[] }) : null;
        if (step5 !== null) granted = step5.intakeMayOpen === true;
        if (stage === 2) onlyExecutorsMissing = executorsOnly(waited.value);
        if (stopping) return;
        if (step5 !== null) log("restore_step", { step: 5, intakeMayOpen: granted, closedBecause: step5.closedBecause.join(",") });
        else log("restore_step", { step: stage });
        // 정지·사본 보류·장부 고장·판 어긋남·현관이나 관측 중계 빠짐이 섞이면 세우지 않는다: 재시작해도 다시 닫힌다.
        const why = step5?.closedBecause ?? [];
        if (step5 !== null && !granted && onlyExecutorsMissing && why.includes("occupancy_unconfirmed") && why.every((reason) => ONLY_PEERS.includes(reason))) {
          rejoinArmed = true;
          log("restore_rejoin_armed", { missing: missingExecutors() });
        }
        return;
      }
      // 모름(현관 없음 등)이면 같은 복원기로 같은 단계를 다음 주기에 다시 부른다. 재시작하지 않는다: 되풀이 재기동이 생기지 않게.
      if (waited.kind === "failed" && waited.error instanceof RestoreStepError) {
        if (stopping) return;
        const reason = `${index + 1}`;
        if (reason !== lastRestoreFailure) log("restore_retry", { step: index + 1 });
        lastRestoreFailure = reason;
        return;
      }
      void finish(`restore_${waited.kind}`);
    });
  };

  // 시험 현관 대역의 소유자 입력(D-109). 5단계의 허가를 받아들인 뒤, 주기의 박자 밖(답 처리 뒤)에서 장부가 받을 때까지 주기마다 한 번 넣는다.
  // 같은 요청 ID라 다시 넣어도 줄은 하나다(enqueueInput의 created:false). 차례: 입력 만들기(장부 시계) → 데이터 사본 → 쓰기 함수 얻기 →
  // 문 한 번(intake.intakeOpen + 끝 차례) → 호출 하나. 문 뒤에는 그 호출만 있다(사본이라 장부가 칸을 읽어도 대역의 코드가 돌지 않는다).
  // 장부의 거절(접수 닫힘·정지)은 다음 주기에 다시 본다. 호출이 던지거나 답의 꼴이 틀리면 적혔는지 몰라 다시 넣지 않는다(장부 고장이면 주기가 96으로 끝낸다).
  const makeTestInput = front.testInput;
  let testInputSettled = makeTestInput === undefined;
  let lastTestInputNote = "";
  const noteTestInput = (outcome: string, reason: string | null = null) => {
    const key = `${outcome}:${reason ?? ""}`;
    if (key !== lastTestInputNote) log("front_door_test_input", { outcome, reason });
    lastTestInputNote = key;
  };
  const admitTestInput = () => {
    if (testInputSettled || makeTestInput === undefined || stopping || stage < 5 || !granted) return;
    let input: InputRecord;
    let write: Ledger["enqueueInput"];
    try {
      const made = makeTestInput(shared.now());
      input = { requestId: made.requestId, source: made.source, sourceRef: { ref: made.sourceRef.ref, expiresAt: made.sourceRef.expiresAt }, receivedAt: made.receivedAt };
      write = ledger.enqueueInput;
    } catch {
      return noteTestInput("not_made");
    }
    if (typeof write !== "function") return noteTestInput("not_made");
    // 문: 접수 문(장부 건강·허가를 읽고 끝낼 사유를 붙잡는다)과 끝 차례를 한 판단으로 본다. 끝 차례는 맨 끝에 읽는다: 입력을 만드는 사이나
    // 접수 문의 읽기 사이에 시작된 끝 차례도 본다(먼저 읽으면 그 뒤에 시작된 것을 놓친다).
    if (!intake.intakeOpen() || stopping) return noteTestInput("closed");
    // 답의 해석도 같은 try 안이다: 꼴이 틀린 답이나 칸을 읽다 던진 것은 적혔는지 모름(unknown)이다.
    let outcome: "created" | "existing" | "refused" | "unknown";
    let reason: string | null = null;
    try {
      const result: unknown = write.call(ledger, input);
      const ok = typeof result === "object" && result !== null ? (result as { ok?: unknown }).ok : undefined;
      if (ok === true) outcome = (result as { created?: unknown }).created === true ? "created" : "existing";
      else if (ok === false) {
        outcome = "refused";
        const why = (result as { reason?: unknown }).reason;
        reason = typeof why === "string" ? why : "unknown";
      } else outcome = "unknown";
    } catch {
      outcome = "unknown";
      reason = "threw";
    }
    if (outcome !== "refused") testInputSettled = true;
    noteTestInput(outcome, reason);
  };

  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      let cancel: () => void = () => {};
      wake = () => {
        cancel();
        resolve();
      };
      try {
        cancel = deps.setTimer(ms, resolve);
      } catch {
        void finish("timer_unarmed");
        resolve();
      }
    });

  const loop = async (): Promise<void> => {
    while (!stopping) {
      // 박자 전에 끝낼 사유를 본다: 장부 고장·허가 폐기 뒤에는 서버 tick도 박자도 부르지 않는다.
      const before = haltReason();
      if (before !== null) return void finish(before);
      // 현관이 접수를 닫았다(D-221). 끝내지 않고 한 줄만 남긴다: 박자는 계속 돌아 기존 실행에 종료 지시·상태 조회가 간다.
      if (closedByFront !== null && !closedByFrontNoted) {
        closedByFrontNoted = true;
        log("front_door_closed_intake", { cause: closedByFront });
      }
      // 풀기 확정의 바로 답을 실은 뒤다(watchRestart). 장부 고장 등 끝낼 사유가 먼저면 위에서 96이다.
      if (frontRestartReady) return void finish(FRONT_RESTART);
      kickRestore();
      if (stopping) return;
      // 연결 표의 메모리만 읽는다(장부·현관 없음). 표를 읽지 못하면(null) 끝내지 않는다.
      if (rejoinArmed && missingExecutors() === 0) return void finish(REJOINED);
      // 박자의 절대 기한은 박자를 부르기 전에 정한다. 박자 안의 효과 자리(effectsOpen)와 결과 수락이 같은 기한을 본다.
      // 시각을 읽지 못하면(유한하지 않음 포함) 박자를 부르지 않는다: 기한 없는 박자는 그 안의 쓰기를 막을 기준이 없다.
      const limit = deadline(timing.beatWaitMs);
      if (limit === null) return void finish("beat_unarmed");
      const beatStarted = limit - timing.beatWaitMs;
      beatLimit = limit;
      const waited = await waitUntil(cycle.beat(), limit, deps);
      // 거부·기한 넘김은 멈춤 요청보다 먼저 코드에 반영한다. 기한을 넘긴 박자는 계속 돌 수 있으므로 beatLimit을 그대로 둔다.
      if (waited.kind !== "done") return void finish(`beat_${waited.kind}`);
      beatLimit = null;
      // 박자 시간 기록(시계 읽기·기록 포트)은 아래 확인보다 먼저 한다: 확인과 pump 사이에 외부 호출이 없게. 기록 포트 안에서 생긴
      // 장부 고장·허가 폐기도 아래 확인이 본다.
      log("beat_time", { startedMs: beatStarted, endedMs: deps.monoNow() });
      const connections = watchWorkers();
      // 상태 줄은 방금 본 연결을 받아 정지 세대를 다시 읽지 않는다: 그 읽기는 실패하면 장부를 고장으로 표시해 감독이 끝난다.
      // 복원 전에는 실행기가 다시 붙는 중이고 장부의 자리도 맞춰 보기 전이라 모름이다.
      if (stage >= 5) workerWatch?.tick(connections);
      // 답 처리(pump) 바로 앞에서 다시 본다: 박자 안이나 기록 안에서 생긴 장부 고장·허가 폐기 뒤에는 쥔 답을 장부에 넘기지 않는다.
      const after = haltReason();
      if (after !== null) return void finish(after);
      if (stopping) return;
      answerLines.pump();
      const requery = answerLines.takeRequery();
      if (requery.length > 0) log("requery", { count: requery.length });
      if (stopping) return;
      admitTestInput();
      // 보관소의 정리. 접수가 닫혀 있어도 돈다: 정지 중에도 만료와 잊기는 집행한다. 5단계 전에는 돌지 않는다: 2단계 앞의 기다림에서는
      // 장부를 읽지 않아야 하고, 그 전에 온 잊기·취소는 어차피 다음 주기에 읽는다.
      if (stage >= 5 && !stopping) sweeps.tick();
      if (stage >= 5 && !stopping) accountRecorder?.tick();
      // 적는 부품 바로 뒤에서 본다: 이번 주기에 적힌 실패와 성공이 같은 줄에 든다.
      if (stage >= 5 && !stopping) accountWatch?.tick();
      if (stage >= 5 && !stopping) accountNote.tick(beatStarted);
      if (stage >= 5 && !stopping) memos.keeper?.tick();
      // 복원 전과 접수가 닫힌 동안에도 시험한다: 그때도 기존 실행의 결과 보고를 보관해야 한다. 먼저 시작된 끝 차례의 코드는 바꾸지 않는다.
      if (!stopping && !storeProbe.tick() && !stopping) return void finish("result_dir_unwritable");
      await sleep(timing.beatEveryMs);
    }
  };

  if (signal.aborted) {
    const code = await finish("stop");
    return { ok: false, step: "aborted", code, reason: "after_server" };
  }
  // 9. TLS 재료 다시 읽기(D-210·D-211). 기동 때와 같은 경로를 같은 읽기(readText)로 읽어 서버의 reloadMaterial에 넘긴다. 서버가 세 파일을
  // 판정해 맞으면 TLS 문맥과 받아들이기 재료를 함께 바꾸고, 빠진 발급 기관의 맺은 연결을 trust_changed로 닫는다(D-208). 하나라도 읽지
  // 못하거나 맞지 않으면 옛 재료 그대로이고 경보 한 줄이다. 끝 차례 중에는 읽지 않는다(파일 사이에서도 본다).
  const readMaterial = async (): Promise<MaterialRead> => {
    const got = { certificate: "", privateKey: "", trustBundle: "" };
    for (const name of ["certificate", "privateKey", "trustBundle"] as const) {
      if (stopping) return { ok: false, file: name, reason: "stopping" };
      const read = await readText(settings.files[name]);
      if (!read.ok) return { ok: false, file: name, reason: read.reason };
      got[name] = read.text;
    }
    return { ok: true, material: { certificatePem: got.certificate, privateKeyPem: got.privateKey, trustBundlePem: got.trustBundle } };
  };
  reloader = startMaterialReload({
    everyMs: MATERIAL_RELOAD_EVERY_MS,
    setTimer: deps.setTimer,
    read: readMaterial,
    reload: (raw) => live.reloadMaterial(raw),
    stopping: () => stopping,
    log,
  });
  void loop().then(
    () => {
      if (!stopping) void finish("loop_ended");
    },
    () => void finish("loop_threw"),
  );
  const wired: WireSink = wire;
  const tools: RunningSupervisor["tools"] = (policy, config, observe) => ({
    ports: createToolPorts({ ledger, results: backend.backend, policy, config, random: deps.random, cancel: { links: wired.links, clock: shared, signer: signing.signer, sink: wired.sink, observe } }),
    now: () => shared.now(),
  });
  // 관리 통로가 읽는 자리. 감독의 어떤 상태도 바꾸지 않는 읽기만 넘긴다: 조립 상태는 변수를 읽기만 하고, 장부는 복원기의 statusView
  // (실패해도 장부를 고장으로 표시하지 않고 허가를 버리지 않는 읽기 하나), 시계는 공유 하한을 올리지 않는 peek다.
  // look()·haltReason()을 부르지 않는다: 끝낼 사유를 붙잡는 래치를 관리 요청이 움직이지 않게. 도구 처리기의 포트(tools)를 쓰지 않는다(tools-adapter.md "관리 통로").
  const admin: AdminSources = Object.freeze({
    progress: () => ({ restored: stage >= 5, alive: !stopping && exitCode === 0 && halted === null, granted }),
    view: (cap: number) => restorer.statusView(cap),
    now: () => shared.peek(),
  });
  // 시험 작업 넣기의 쓰기 포트. 설정이 켜졌을 때만 만든다: 설정이 끄는 것은 관리 통로의 recordToolRequest 쓰기 하나다(자리 풀기의 장부 쓰기는
  // 아래 const release가 설정과 무관하게 늘 연다). 장부 객체를 넘기지 않고
  // 쓰기 recordToolRequest 하나와, 소유자 입력과 대기 부탁이 배정될 수 있는지 볼 읽기 둘(listInputs·listWaitingToolRequests)만 담는다. 문은 조립의 변수·박자 기한·요청 기한만 본다: look()·haltReason()을 부르지 않고(래치를 움직이지 않는다)
  // 장부를 읽지 않는다. 접수 허가·정지는 장부가 쓰기 트랜잭션 안에서 다시 본다(쓰기 모드 start).
  const testJob: TestJobPorts | null =
    settings.testJobs === true
      ? Object.freeze({
          ledger: Object.freeze({
            recordToolRequest: (input: Parameters<Ledger["recordToolRequest"]>[0]) => ledger.recordToolRequest(input),
            listInputs: () => ledger.listInputs(),
            listWaitingToolRequests: () => ledger.listWaitingToolRequests(),
          }),
          gate: (limit: number) => {
            if (stopping || exitCode !== 0 || halted !== null || stage < 5 || !granted) return "closed";
            if (beatLimit !== null && pastLimit(deps, beatLimit)) return "closed";
            // 요청 기한은 맨 끝에 본다: 위 판단에 쓴 시간까지 기한 비교에 든다. 정각이면 late, 시각을 읽지 못해도 late.
            return pastLimit(deps, limit) ? "late" : "open";
          },
          random: deps.random,
        })
      : null;
  // 자리 풀기의 포트. 설정 없이 늘 만든다. 장부 객체를 넘기지 않고 쓰기 넷(closeRunByOperator·abandonResult·releaseSlotHold·waiveFinalize)과 고장을
  // 표시하지 않는 읽기 셋(peekHolds, 두 닫기의 앞 상태 peekRunState, 실행 목록의 peekRuns)만 담는다. 문은 조립의 변수·박자 기한·요청 기한만 본다: look()·haltReason()을 부르지 않고(래치를 움직이지 않는다)
  // 장부를 읽지 않는다. 접수 허가는 보지 않는다(장부의 쓰기 모드 new가 접수 닫힘·정지·사본 보류를 막지 않는다). 복원 5단계 전에는
  // restore_not_done이다(README "감독 관리 통로"의 "자리 풀기"). 기록은 admin_release 한 줄이고 파드 이름을 싣지 않는다(release.ts의 ReleaseNote).
  const release: ReleasePorts = Object.freeze({
    ledger: Object.freeze({
      closeRunByOperator: (input: Parameters<Ledger["closeRunByOperator"]>[0]) => ledger.closeRunByOperator(input),
      abandonResult: (input: Parameters<Ledger["abandonResult"]>[0]) => ledger.abandonResult(input),
      releaseSlotHold: (input: Parameters<Ledger["releaseSlotHold"]>[0]) => ledger.releaseSlotHold(input),
      waiveFinalize: (input: Parameters<Ledger["waiveFinalize"]>[0]) => ledger.waiveFinalize(input),
      peekHolds: (cap: number) => ledger.peekHolds(cap),
      peekRunState: (runId: string) => ledger.peekRunState(runId),
      peekRuns: (limits: Parameters<Ledger["peekRuns"]>[0]) => ledger.peekRuns(limits),
    }),
    gate: (limit: number) => {
      if (stopping || exitCode !== 0 || halted !== null) return "closed";
      if (stage < 5) return "restore_not_done";
      if (beatLimit !== null && pastLimit(deps, beatLimit)) return "closed";
      // 요청 기한은 맨 끝에 본다: 위 판단에 쓴 시간까지 기한 비교에 든다. 정각이면 late, 시각을 읽지 못해도 late.
      return pastLimit(deps, limit) ? "late" : "open";
    },
    note: (fields: ReleaseNote) => log("admin_release", fields),
  });
  // 계정 명령의 포트. 설정 없이 늘 만들고 문은 자리 풀기와 같다. 읽기는 고장을 표시하지 않는 peekAccounts 하나다: 사람이 부른 조회의 일시
  // 오류가 접수를 닫고 감독을 끝내지 않게.
  const accounts: AccountPorts = Object.freeze({
    ledger: Object.freeze({
      setAccountPick: (input: Parameters<Ledger["setAccountPick"]>[0]) => ledger.setAccountPick(input),
      clearAccountPick: (input: Parameters<Ledger["clearAccountPick"]>[0]) => ledger.clearAccountPick(input),
      releaseAccountLock: (input: Parameters<Ledger["releaseAccountLock"]>[0]) => ledger.releaseAccountLock(input),
      releaseAccountWait: (input: Parameters<Ledger["releaseAccountWait"]>[0]) => ledger.releaseAccountWait(input),
      peekAccounts: () => ledger.peekAccounts(),
    }),
    registry: registeredAccounts,
    switches: settings.accountSwitching === true ? switchesAccount : () => false,
    tokenExpiry: accountNote.expiryOf,
    floor: () => shared.floor(),
    gate: release.gate,
    note: (fields: AccountNote) => log("admin_account", fields),
  });
  return { ok: true, running: { stop: () => finish("stop"), done: settled, tools, admin, testJob, release, accounts } };
}
