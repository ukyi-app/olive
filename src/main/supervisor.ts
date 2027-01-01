// 감독의 진입점. 환경을 값으로 바꾸고 실제 파일·장부 열기·서버 시작·시계·타이머·CSPRNG를 src/supervisor/runtime/boot.ts의 조립에 넘긴다.
// 환경 읽기는 이 파일에만 둔다(감독 쪽). 환경이 하나라도 없거나 틀리면 아무 파일도 읽기 전에 91로 끝난다(빈 값으로 뜨지 않는다).
// 듣는 곳은 둘이다: 실행기를 받는 연결 서버(tls-server.ts의 TCP)와, 기동 뒤에 여는 관리 통로(admin/listener.ts의 경로 유닉스 소켓).
import { getRandomValues } from "node:crypto";
import { chmodSync, lstatSync, unlinkSync } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import pkg from "../../package.json" with { type: "json" };
import { limits } from "../contract/v1/index.ts";
import { openLedger } from "../ledger/index.ts";
import { nodeCredentialFiles } from "../supervisor/accounts/credential-ref.ts";
import { answerLine, createAdminHandlers } from "../supervisor/admin/commands.ts";
import { type AdminFs, type AdminListening, AdminListenRefused, listenAdmin } from "../supervisor/admin/listener.ts";
import { ADMIN_SOCKET_MODE, ADMIN_SOCKET_PATH } from "../supervisor/admin/protocol.ts";
import {
  bootSupervisor,
  type FrontDoorPorts,
  type FrontDoorSource,
  type LiveFrontDoor,
  type LogFields,
  type RunningSupervisor,
  SUPERVISOR_EXIT,
  type SupervisorDeps,
  type SupervisorSettings,
} from "../supervisor/runtime/boot.ts";
import { frontDoorOriginOf } from "../supervisor/frontdoor/effects.ts";
import { createFrontDoorKeys, FrontDoorKeyError, type FrontDoorKeyName } from "../supervisor/frontdoor/keys.ts";
import { FRONT_DOOR_PEER } from "../supervisor/frontdoor/link.ts";
import { TEST_FRONT_DOOR_ENVIRONMENT, testFrontDoorPorts, testOriginOf } from "../supervisor/frontdoor/test-double.ts";
import { frontDoorPairProblem, ledgerCopyPairProblem } from "../supervisor/transport/tls-server.ts";
import { accountFromEnv, accountRevisionFromEnv, accountRevisionsFromEnv, assignmentFrom, type ProfileUse, profileRevisionsFromEnv } from "../supervisor/runtime/assign-policy.ts";
import { AUTHOR_ENV, authorFromEnv } from "../supervisor/runtime/author-assign.ts";
import { PULL_REVIEW_ENV, pullReviewFromEnv } from "../supervisor/runtime/pull-assign.ts";
import { READER_ENV, readerFromEnv } from "../supervisor/runtime/reader-assign.ts";
import { REVIEW_ENV, reviewFromEnv } from "../supervisor/runtime/review-assign.ts";
import { DIAGNOSIS_ENV, DIAGNOSIS_ROLE, diagnosisFromEnv, withDiagnosis } from "../supervisor/runtime/diagnosis-assign.ts";
import { testAssignPolicy } from "../supervisor/runtime/test-assign.ts";
import { RENEW_MARGIN_MS } from "../supervisor/scheduler/lifecycle.ts";
import { createFileResultBackend } from "../supervisor/scheduler/result-store-file.ts";
import { AUTHOR_ROLE, READER_ROLE, REVIEW_ROLE } from "../supervisor/scheduler/tools.ts";
import { ROLE_POLICIES } from "../supervisor/roles/policy.ts";
import { RegistryState, type RegistryTarget } from "../supervisor/transport/registry.ts";
import { startConnectionServer } from "../supervisor/transport/server.ts";
import { CREDENTIAL_MAX_BYTES } from "../transport/framing.ts";
import { LEDGER_FILE } from "./ledger-path.ts";

// 읽는 환경. 차례는 README "감독 진입점"의 표와 같다: 차트가 이미 주는 이름이 앞, 차트 짝(N5c)이 더할 이름이 뒤다.
export const SUPERVISOR_ENV = [
  "OLIVE_SUPERVISOR_PORT",
  "OLIVE_LEDGER_DIR",
  "OLIVE_SIGNING_KEY_DIR",
  "OLIVE_ACCOUNTS_DIR",
  "OLIVE_TLS_DIR",
  "OLIVE_TRUST_DIR",
  "OLIVE_REGISTRY_FILE",
  "OLIVE_ENVIRONMENT",
  "OLIVE_TARGETS",
  "OLIVE_POLICY_REVISION",
  "OLIVE_RESULT_DIR",
] as const;
// 없어도 되는 환경. README "감독 진입점"의 표에서 필수 이름 뒤에 이 차례로 둔다.
// OLIVE_ACCOUNT_NAME: 고정 계정의 별칭(D-126, 계정 Secret을 붙이는 차트 값 supervisor.account.name을 같이 렌더한다). 계정 폴더 이름 꼴이다.
// 없거나 빈 값이면 계정이 없어 배정이 no_account로 보류하고 자격 파일을 읽지 않는다. 별칭과 판이 함께 있어야 자격 참조가 생긴다.
// OLIVE_ACCOUNT_REVISION: 고정 계정 자격의 판(D-111, 차트 값 하나를 사람 PR이 계정 Secret과 함께 올린다). v1 revision 꼴이다.
// OLIVE_PROFILE_REVISIONS: 역할별 기대 프로필 revision의 JSON 객체 { "<v1 역할>": "<revision>" }(역할 프로필 차트가 렌더한다).
// 세 값은 없거나 빈 값이면 모름이고 배정은 채우기 전처럼 보류된다. 꼴이 틀리면 다른 이름처럼 91이다: 오타가 "값 없음"과 같은
// 보류로 조용히 남으면 켜는 사람이 원인을 찾지 못한다.
// OLIVE_TEST_JOBS: 시험 작업 넣기(D-98·D-101). "on"이면 켜고, 없거나 빈 값이나 "off"면 꺼짐이다. 그 밖의 값은 91: 오타가 조용히 켜짐·꺼짐으로
// 읽히지 않게. 운영 값에서 켜면 차트의 CI가 거절한다(차트 짝의 일, README "감독 관리 통로"). "on"이면 시험 배정 값(runtime/test-assign.ts)도 쓴다.
// OLIVE_TEST_FRONTDOOR: 시험 현관 대역(D-109). 값의 규칙은 OLIVE_TEST_JOBS와 같고, 더해 "on"은 OLIVE_TEST_JOBS도 "on"이고 OLIVE_ENVIRONMENT가
// 시험 클러스터 이름(test-double.ts의 TEST_FRONT_DOOR_ENVIRONMENT, "vm")과 글자까지 같을 때만 받는다(D-125). 감독이 아는 "시험 값"의 표시는 이 둘이고,
// 하나라도 아니면 운영 값으로 보고 91이다. 운영 값에서 켠 것은 homelab 차트 CI(tools/ci/olive.ts의 checkTestEnv)도 대역 켜짐과 그 이름을
// 함께 대조해 거절한다(D-125, 감독·차트 CI 이중).
// OLIVE_LIVE_FRONTDOOR: 실제 현관(O08, D-202·D-229). 값의 규칙은 OLIVE_TEST_FRONTDOOR와 같고, "on"은 OLIVE_ENVIRONMENT가 실제 현관을 받는
// 클러스터 이름의 닫힌 목록(LIVE_FRONT_DOOR_ENVIRONMENTS, 시험 클러스터와 운영)의 하나와 글자까지 같을 때만 받는다. 목록 밖 이름의 "on"은 91이다.
// 시험 현관 대역과 함께 켜면 91이다(현관은 하나다). OLIVE_TEST_JOBS는 보지 않는다: 실제 현관은 지어낸 값이 아니라 클러스터만 가른다.
// OLIVE_FRONTDOOR_NAMESPACE: 받을 현관의 네임스페이스(배포 값). 현관 신원 URI의 ns와 글자까지 대조한다(tls-server.ts의 frontDoorNamespace).
// OLIVE_FRONTDOOR_KEY_FILE: 현관의 효과 서명 공개 키(PEM) 파일 경로(차트 값). OLIVE_V2_SIGNING_KEY_FILE: 감독의 v2 효과 서명 개인 키(PEM) 파일
// 경로(Infisical에서 오는 Secret, v1 서명 키와 따로인 새 키, D-200). 이 셋은 실제 현관을 고를 때만 읽고, 그때 없거나 꼴이 틀리면 91이다.
// 그 밖에서는 읽지 않는다(값이 있어도 보지 않는다).
// OLIVE_TEST_REPLY: 시험 고정 답(D-233, frontdoor/test-reply.ts). 값의 규칙은 OLIVE_TEST_JOBS와 같고, "on"은 OLIVE_ENVIRONMENT가 시험 클러스터
// 이름과 글자까지 같고 실제 현관(OLIVE_LIVE_FRONTDOOR=on)이며 대역이 꺼졌을 때만 받는다. 그 밖의 on은 91이다. OLIVE_TEST_JOBS를 요구하거나
// 켜지 않는다(관리 명령·시험 배정과 따로다). 운영 값에서 켠 것을 거절하는 차트 CI는 homelab의 일이다.
// OLIVE_LEDGER_COPY_NAMESPACE: 장부 사본 작업(D-266)의 네임스페이스(배포 값). 사본 작업 신원 URI의 ns와 글자까지 대조한다(tls-server.ts의
// ledgerCopyNamespace). 없거나 빈 값이면 사본 내주기를 열지 않는다(기본 꺼짐). 꼴이 틀리면 91이다.
// OLIVE_ACCOUNT_REGISTRY_FILE: 계정 등록 설정(accounts/registry.ts)의 파일 경로(배포 값). 관리 통로의 계정 명령과 계정 바꾸기가 보고, 파일은 조립이 읽는다.
// 없거나 빈 값이면 고정 계정이 등록이고, 고정 계정도 없으면 등록은 0개다. 절대 경로가 아니거나, 읽지 못하거나, 설정이 틀리면 91이다.
// OLIVE_ACCOUNT_RECORD: 모델의 실패를 계정 상태로 적고 성공으로 지우기(accounts/record.ts). 값의 규칙은 OLIVE_TEST_JOBS와 같다.
// OLIVE_ACCOUNT_SWITCHING: 작업자의 배정이 장부의 계정 상태를 보고 고른 계정을 쓰기(accounts/select.ts). 값의 규칙은 OLIVE_TEST_JOBS와 같고, "on"은
// OLIVE_ACCOUNT_RECORD도 "on"일 때만 받는다: 실패가 적히지 않으면 막힌 계정을 계속 고른다. 켤 수 없는 등록과 판은 조립이 91로 끝낸다.
// OLIVE_ACCOUNT_REVISIONS: 계정마다의 자격 판 { "<별칭>": "<revision>" }. 계정 바꾸기를 켰을 때만 쓰고, 꼴은 늘 본다. 고정 계정을 적으면
// OLIVE_ACCOUNT_REVISION과 같아야 한다.
// OLIVE_MEMO_KEEP: 완료된 진단의 메모를 30일 남기기(supervisor/memos/memos.ts). 없거나 빈 값이거나 off면 담지 않고, on이면 담고, purge면 담지 않고 남은
// 메모를 모두 지운다. 그 밖의 값은 91이다. 이미 담긴 메모의 만료와 잊기는 이 값과 상관없이 돈다.
// OLIVE_SEARCH_MEMORY: 지난 진단과 장애를 찾는 도구(supervisor/memory/search-memory.ts). 값의 규칙은 OLIVE_TEST_JOBS와 같다. 본체 init의 인자 search-memory보다 먼저 켠다.
// OLIVE_KNOWLEDGE: 그 도구로 관리자가 병합한 지식 글까지 찾기(supervisor/knowledge/knowledge.ts). 값의 규칙은 OLIVE_TEST_JOBS와 같고, "on"은 OLIVE_SEARCH_MEMORY도
// "on"일 때만 받는다: 도구가 없으면 켜도 아무도 부르지 못한다.
// OLIVE_LEARN: 대화에서 배운 문장을 쓰기(supervisor/learned/). 값의 규칙은 OLIVE_TEST_JOBS와 같고, "on"은 OLIVE_KNOWLEDGE도 "on"일 때만 받는다: 병합된 글을 읽지 못하면
// 병합됐는지, 관리자가 지웠는지 알 수 없다. 이미 저장한 문장의 취소, 잊기, 기한은 이 값과 상관없이 돈다.
// OLIVE_REPLY_START: 본체가 시작 알림이라고 적은 글을 현관에 목적 start로 내기(frontdoor/reply-tool.ts). 값의 규칙은 OLIVE_TEST_JOBS와 같다. 함정: 현관이 그
// 목적을 받는지는 연결로 알 수 없다. 받지 않는 현관에 켜면 시작 알림이 거절되어 사람에게 가지 않는다.
// OLIVE_CARD_PATHS: 확인 카드로 물을 보호 파일을 고친 변경을 현관까지 내기(README "보호 파일과 확인 카드"). 값의 규칙은 OLIVE_TEST_JOBS와 같다. 함정: 카드 칸을
// 모르는 판의 작성·리뷰 실행기는 모든 부탁을 거절한다. 두 이미지를 먼저 올린다.
// OLIVE_CHANGE_NOTES: 통과한 변경의 답에 바뀐 파일의 이름과 작성 모델의 제목, 설명을 싣기(README "고친 내용을 답에 넣기"). 값의 규칙은 OLIVE_TEST_JOBS와 같다.
// 함정: 이 칸을 모르는 본체는 설명을 받고도 받지 못했다고 답한다. 본체 init의 인자 change-notes를 먼저 켠다.
// OLIVE_DIAGNOSIS_*: 진단 배정의 숫자(runtime/diagnosis-assign.ts). 모두 비면 진단이 꺼지고, 일부만 있거나 꼴·서로의 관계가 틀리면 91이다.
// 시험 작업(OLIVE_TEST_JOBS=on)과 함께 켜면 91이다: 같은 역할의 실행 계획이 둘이 된다.
// OLIVE_AUTHOR_*: 작성 배정의 숫자(runtime/author-assign.ts). 둘 다 비면 작성이 꺼지고, 하나만 있거나 꼴·관계가 틀리면 91이다. 진단이 꺼졌거나,
// 작성 역할의 기대 프로필 revision이나 대상이 없어도 91이다.
// OLIVE_REVIEW_*: 자체 리뷰 배정의 숫자(runtime/review-assign.ts). 규칙은 위와 같고, 작성이 꺼졌어도 91이다.
// OLIVE_READER_*: 격리 읽기 배정의 숫자(runtime/reader-assign.ts). 규칙은 작성과 같다. 작성과 자체 리뷰가 꺼져 있어도 켤 수 있다.
// OLIVE_PULL_REVIEW_*: 공개 PR 리뷰 배정의 숫자(runtime/pull-assign.ts). 규칙은 위와 같고, 자체 리뷰와 따로 켜고 끈다.
export const SUPERVISOR_OPTIONAL_ENV = [
  "OLIVE_ACCOUNT_NAME",
  "OLIVE_ACCOUNT_REVISION",
  "OLIVE_PROFILE_REVISIONS",
  "OLIVE_TEST_JOBS",
  "OLIVE_TEST_FRONTDOOR",
  "OLIVE_LIVE_FRONTDOOR",
  "OLIVE_FRONTDOOR_NAMESPACE",
  "OLIVE_FRONTDOOR_KEY_FILE",
  "OLIVE_V2_SIGNING_KEY_FILE",
  "OLIVE_TEST_REPLY",
  "OLIVE_LEDGER_COPY_NAMESPACE",
  "OLIVE_ACCOUNT_REGISTRY_FILE",
  "OLIVE_ACCOUNT_RECORD",
  "OLIVE_ACCOUNT_SWITCHING",
  "OLIVE_ACCOUNT_REVISIONS",
  "OLIVE_MEMO_KEEP",
  "OLIVE_SEARCH_MEMORY",
  "OLIVE_KNOWLEDGE",
  "OLIVE_LEARN",
  "OLIVE_REPLY_START",
  "OLIVE_CARD_PATHS",
  "OLIVE_CHANGE_NOTES",
  ...DIAGNOSIS_ENV,
  ...AUTHOR_ENV,
  ...REVIEW_ENV,
  ...READER_ENV,
  ...PULL_REVIEW_ENV,
] as const;

// 파일 이름. 폴더는 환경이 주고 이름은 코드가 정한다. 장부 파일 이름은 장부 초기화 진입점과 함께 쓴다(ledger-path.ts).
// 서명 키의 이름은 차트의 Secret 키 이름과 맞춰야 한다(차트 짝에서 맞춘다).
const SIGNING_KEY_FILE = "supervisor-signing.key";
// 듣는 주소. 파드 안의 모든 주소다(Service가 앞에 선다).
const LISTEN_HOST = "0.0.0.0";
// 실행기 밖의 필수 이웃. 현관은 계약의 주체 이름, 관측 중계는 계약에 이름이 없어 이 값을 현관 조각(O08)과 맞춘다.
const OTHER_PEERS = ["front-door", "observation-relay"] as const;
// 실제 현관을 고를 때의 필수 이웃: 현관 하나(D-222). 현관 링크는 자기 행만 내므로 관측 중계가 남으면 2단계가 늘 peer_unconfirmed로 닫힌다.
// 관측 중계가 감독에 붙는 길이 생기면 그 조각에서 다시 넣는다.
const LIVE_OTHER_PEERS = [FRONT_DOOR_PEER] as const;

// 운영 숫자의 임시값. 시험 클러스터의 실측 뒤 바꾼다.
const TIMING: SupervisorSettings["timing"] = {
  // 갱신 구간(기본 7,000ms) 안에서 수명 박자가 여러 번 돈다.
  beatEveryMs: 1_000,
  // 박자 하나가 갱신 구간을 넘기기 전에 끊는다.
  beatWaitMs: 5_000,
  restoreStepWaitMs: 30_000,
  startupWaitMs: 10_000,
  // Kubernetes 기본 종료 유예(30초) 안에 끝 차례를 마친다.
  stopWaitMs: 10_000,
};
// 갱신을 낼 수 있는 구간을 7,000ms로 둔다(lifecycle.ts의 LifecyclePolicy 설명).
const LIFE: SupervisorSettings["life"] = { renewEveryMs: limits.RUN_LEASE_MAX_MS - RENEW_MARGIN_MS - 7_000, answerTimeoutMs: 20_000 };
const CYCLE: SupervisorSettings["cycle"] = { judgeMs: limits.DISCONNECT_JUDGE_MS, resendEveryMs: 5_000, assignCallsPerBeat: 4 };

// 실제 현관(OLIVE_LIVE_FRONTDOOR=on)을 받는 클러스터 이름의 닫힌 목록(D-202·D-229): 시험 클러스터와 운영. 목록 밖 이름의 on은 91이다(잘못 켠
// 설정을 조용히 받지 않는다). 시험 대역·시험 고정 답은 이 목록이 아니라 TEST_FRONT_DOOR_ENVIRONMENT 하나만 본다: 여기에 이름을 더해도 시험 길은
// 그 이름에서 열리지 않는다.
// 함정: 운영 이름은 homelab 운영 값의 cluster.olive.registryEnvironment와 같은 글자여야 한다. 실제 현관을 켜면 목록 밖 이름은 91이다.
// vm도 목록에 있어 운영 값이 vm으로 잘못 가면 이 이름 검사는 통과한다. 그 오설정은 homelab 차트 CI가 시험 클러스터 밖 감독의 vm을 거절해 막는다.
const PROD_ENVIRONMENT = "prod";
export const LIVE_FRONT_DOOR_ENVIRONMENTS: readonly string[] = Object.freeze([TEST_FRONT_DOOR_ENVIRONMENT, PROD_ENVIRONMENT]);

// 계약 v1 hello의 revision 칸 꼴(contract/v1/schema.ts의 REVISION과 같다). 계약은 index.ts로만 import하므로 같은 꼴을 여기 둔다.
// 둘이 갈리면 test/entrypoints.test.ts의 대조 사례가 걸린다.
// 꼴이 틀린 값으로 뜨면 모든 실행기의 정책 대조가 mismatch가 되어 접수가 늘 닫힌다.
export const REVISION = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

// frontDoor: 진입점이 조립에 넘길 현관. absent(현관 전, 늘 모름)가 기본이고 test_double은 시험 현관 대역(frontDoorFor), live는 실제 현관이다.
// live: 실제 현관일 때만 그 배포 값(네임스페이스, 키 파일 경로 둘). 키는 아직 읽지 않았다(liveFrontDoorFrom).
// assignInputs: 배정 정책에 채운 배포 값의 요약(값은 싣지 않는다). 진입점이 기동 기록에 남긴다.
export type EnvResult =
  | {
      readonly ok: true;
      readonly settings: SupervisorSettings;
      readonly frontDoor: FrontDoorChoice;
      readonly live: LiveFrontDoorEnv | null;
      readonly assignInputs: AssignInputs;
    }
  | { readonly ok: false; readonly name: string; readonly problem: "missing" | "invalid" };
export type FrontDoorChoice = "absent" | "test_double" | "live";
export interface LiveFrontDoorEnv {
  readonly namespace: string;
  readonly keyFiles: { readonly frontDoorKey: string; readonly seal: string };
}
export interface AssignInputs {
  readonly accountRevision: boolean;
  readonly profileRevisions: ProfileUse;
}

// 환경을 값으로 바꾼다. 처음 걸린 이름 하나를 돌려준다(값은 담지 않는다). 연결 전에 거를 수 있는 것(포트, 절대 경로, 등록표 설정,
// revision의 꼴)까지 여기서 본다.
export function settingsFromEnv(env: Readonly<Record<string, string | undefined>>): EnvResult {
  for (const name of SUPERVISOR_ENV) if ((env[name] ?? "") === "") return { ok: false, name, problem: "missing" };
  const value = (name: (typeof SUPERVISOR_ENV)[number]) => env[name]!;
  const invalid = (name: string): EnvResult => ({ ok: false, name, problem: "invalid" });
  const port = /^\d{1,5}$/.test(value("OLIVE_SUPERVISOR_PORT")) ? Number(value("OLIVE_SUPERVISOR_PORT")) : 0;
  if (port < 1 || port > 65_535) return invalid("OLIVE_SUPERVISOR_PORT");
  for (const name of ["OLIVE_LEDGER_DIR", "OLIVE_SIGNING_KEY_DIR", "OLIVE_ACCOUNTS_DIR", "OLIVE_TLS_DIR", "OLIVE_TRUST_DIR", "OLIVE_REGISTRY_FILE", "OLIVE_RESULT_DIR"] as const) {
    if (!isAbsolute(value(name))) return invalid(name);
  }
  let targets: RegistryTarget[];
  try {
    targets = JSON.parse(value("OLIVE_TARGETS"));
  } catch {
    return invalid("OLIVE_TARGETS");
  }
  const registry = { environment: value("OLIVE_ENVIRONMENT"), targets };
  // 등록표 설정은 RegistryState가 검사한다. 함정: 틀린 설정에도 start는 던지지 않고 아무도 믿지 않는 상태를 만들며, 적용할 때에야
  // bad_settings로 거절한다. 그래서 빈 문서를 적용해 보고 그 사유로 가른다(환경 이름만 따로 먼저 본다).
  const settingsRejected = (settings: { environment: string; targets: unknown }) => {
    try {
      const probe = RegistryState.start(settings as never).apply({ kind: "content", content: new Uint8Array() });
      return probe.kind === "rejected" && probe.reason === "bad_settings";
    } catch {
      return true;
    }
  };
  if (settingsRejected({ environment: registry.environment, targets: [] })) return invalid("OLIVE_ENVIRONMENT");
  if (settingsRejected(registry)) return invalid("OLIVE_TARGETS");
  const policyRevision = value("OLIVE_POLICY_REVISION");
  if (!REVISION.test(policyRevision)) return invalid("OLIVE_POLICY_REVISION");
  const account = accountFromEnv(env.OLIVE_ACCOUNT_NAME);
  if (!account.ok) return invalid("OLIVE_ACCOUNT_NAME");
  const accountRevision = accountRevisionFromEnv(env.OLIVE_ACCOUNT_REVISION);
  if (!accountRevision.ok) return invalid("OLIVE_ACCOUNT_REVISION");
  const profileRevisions = profileRevisionsFromEnv(env.OLIVE_PROFILE_REVISIONS);
  if (!profileRevisions.ok) return invalid("OLIVE_PROFILE_REVISIONS");
  const testJobs = env.OLIVE_TEST_JOBS ?? "";
  if (testJobs !== "" && testJobs !== "on" && testJobs !== "off") return invalid("OLIVE_TEST_JOBS");
  const testFrontDoor = env.OLIVE_TEST_FRONTDOOR ?? "";
  if (testFrontDoor !== "" && testFrontDoor !== "on" && testFrontDoor !== "off") return invalid("OLIVE_TEST_FRONTDOOR");
  // 이름은 글자까지 비교한다. "VM"·" vm"처럼 꼴부터 틀린 이름은 이 줄에 오기 전에 위 꼴 검사가 OLIVE_ENVIRONMENT로 거절한다(필수 이름이 먼저다).
  if (testFrontDoor === "on" && (testJobs !== "on" || registry.environment !== TEST_FRONT_DOOR_ENVIRONMENT)) return invalid("OLIVE_TEST_FRONTDOOR");
  // 실제 현관(D-202·D-229): 목록의 이름에서만, 대역과 함께가 아닐 때만 받는다. 이름은 대역과 같은 글자 비교다(고쳐 읽지 않는다).
  const liveFrontDoor = env.OLIVE_LIVE_FRONTDOOR ?? "";
  if (liveFrontDoor !== "" && liveFrontDoor !== "on" && liveFrontDoor !== "off") return invalid("OLIVE_LIVE_FRONTDOOR");
  if (liveFrontDoor === "on" && (!LIVE_FRONT_DOOR_ENVIRONMENTS.includes(registry.environment) || testFrontDoor === "on")) return invalid("OLIVE_LIVE_FRONTDOOR");
  let live: LiveFrontDoorEnv | null = null;
  if (liveFrontDoor === "on") {
    for (const name of ["OLIVE_FRONTDOOR_NAMESPACE", "OLIVE_FRONTDOOR_KEY_FILE", "OLIVE_V2_SIGNING_KEY_FILE"] as const) {
      if ((env[name] ?? "") === "") return { ok: false, name, problem: "missing" };
    }
    const namespace = env.OLIVE_FRONTDOOR_NAMESPACE!;
    if (frontDoorPairProblem(true, namespace) !== null) return invalid("OLIVE_FRONTDOOR_NAMESPACE");
    for (const name of ["OLIVE_FRONTDOOR_KEY_FILE", "OLIVE_V2_SIGNING_KEY_FILE"] as const) if (!isAbsolute(env[name]!)) return invalid(name);
    live = { namespace, keyFiles: { frontDoorKey: env.OLIVE_FRONTDOOR_KEY_FILE!, seal: env.OLIVE_V2_SIGNING_KEY_FILE! } };
  }
  const frontDoor: FrontDoorChoice = live !== null ? "live" : testFrontDoor === "on" ? "test_double" : "absent";
  // 시험 고정 답: 시험 클러스터 이름 + 실제 현관 + 대역 꺼짐일 때만 on을 받는다. 이름 대조는 대역과 같은 상수(시험 클러스터 하나)·같은 글자
  // 비교다. 실제 현관의 목록을 쓰지 않는다: 운영 이름에서 시험 길을 열지 않는다.
  const testReply = env.OLIVE_TEST_REPLY ?? "";
  if (testReply !== "" && testReply !== "on" && testReply !== "off") return invalid("OLIVE_TEST_REPLY");
  if (testReply === "on" && (registry.environment !== TEST_FRONT_DOOR_ENVIRONMENT || frontDoor !== "live" || testFrontDoor === "on")) return invalid("OLIVE_TEST_REPLY");
  const ledgerCopyNamespace = env.OLIVE_LEDGER_COPY_NAMESPACE ?? "";
  if (ledgerCopyNamespace !== "" && ledgerCopyPairProblem(true, ledgerCopyNamespace) !== null) return invalid("OLIVE_LEDGER_COPY_NAMESPACE");
  const accountRegistryFile = env.OLIVE_ACCOUNT_REGISTRY_FILE ?? "";
  if (accountRegistryFile !== "" && !isAbsolute(accountRegistryFile)) return invalid("OLIVE_ACCOUNT_REGISTRY_FILE");
  const accountRecord = env.OLIVE_ACCOUNT_RECORD ?? "";
  if (accountRecord !== "" && accountRecord !== "on" && accountRecord !== "off") return invalid("OLIVE_ACCOUNT_RECORD");
  const accountSwitching = env.OLIVE_ACCOUNT_SWITCHING ?? "";
  if (accountSwitching !== "" && accountSwitching !== "on" && accountSwitching !== "off") return invalid("OLIVE_ACCOUNT_SWITCHING");
  if (accountSwitching === "on" && accountRecord !== "on") return invalid("OLIVE_ACCOUNT_SWITCHING");
  const accountRevisions = accountRevisionsFromEnv(env.OLIVE_ACCOUNT_REVISIONS, account.value, accountRevision.value);
  if (!accountRevisions.ok) return invalid("OLIVE_ACCOUNT_REVISIONS");
  const memoKeep = env.OLIVE_MEMO_KEEP ?? "";
  if (memoKeep !== "" && memoKeep !== "on" && memoKeep !== "off" && memoKeep !== "purge") return invalid("OLIVE_MEMO_KEEP");
  const searchMemory = env.OLIVE_SEARCH_MEMORY ?? "";
  if (searchMemory !== "" && searchMemory !== "on" && searchMemory !== "off") return invalid("OLIVE_SEARCH_MEMORY");
  const knowledge = env.OLIVE_KNOWLEDGE ?? "";
  if (knowledge !== "" && knowledge !== "on" && knowledge !== "off") return invalid("OLIVE_KNOWLEDGE");
  if (knowledge === "on" && searchMemory !== "on") return invalid("OLIVE_KNOWLEDGE");
  const learn = env.OLIVE_LEARN ?? "";
  if (learn !== "" && learn !== "on" && learn !== "off") return invalid("OLIVE_LEARN");
  if (learn === "on" && knowledge !== "on") return invalid("OLIVE_LEARN");
  const replyStart = env.OLIVE_REPLY_START ?? "";
  if (replyStart !== "" && replyStart !== "on" && replyStart !== "off") return invalid("OLIVE_REPLY_START");
  const cardPaths = env.OLIVE_CARD_PATHS ?? "";
  if (cardPaths !== "" && cardPaths !== "on" && cardPaths !== "off") return invalid("OLIVE_CARD_PATHS");
  const changeNotes = env.OLIVE_CHANGE_NOTES ?? "";
  if (changeNotes !== "" && changeNotes !== "on" && changeNotes !== "off") return invalid("OLIVE_CHANGE_NOTES");
  const diagnosis = diagnosisFromEnv(env, profileRevisions.value);
  if (!diagnosis.ok) return diagnosis;
  if (diagnosis.value !== null && testJobs === "on") return invalid("OLIVE_TEST_JOBS");
  // 진단은 고정 대상 하나로만 배정된다. 그 대상이 진단 역할과 함께 대상 표에 없으면 부탁을 받아 두고 끝내 배정하지 못한다.
  const hasTarget = (role: typeof DIAGNOSIS_ROLE | typeof AUTHOR_ROLE | typeof REVIEW_ROLE | typeof READER_ROLE) => targets.some((t) => t.target === ROLE_POLICIES[role].target && t.roles.includes(role));
  if (diagnosis.value !== null && !hasTarget(DIAGNOSIS_ROLE)) return invalid("OLIVE_TARGETS");
  const author = authorFromEnv(env);
  if (!author.ok) return author;
  if (author.value !== null) {
    // 작성은 진단이 이은 작업자 도구 위에만 더한다.
    if (diagnosis.value === null) return { ok: false, name: DIAGNOSIS_ENV[0], problem: "missing" };
    // 기대 revision이나 대상이 없으면 부탁을 받아 두고 끝내 배정하지 못한다. revision이 진단과 같은지는 진단의 대조가 이미 봤다.
    if (!Object.hasOwn(profileRevisions.value, AUTHOR_ROLE)) return invalid("OLIVE_PROFILE_REVISIONS");
    if (!hasTarget(AUTHOR_ROLE)) return invalid("OLIVE_TARGETS");
  }
  const review = reviewFromEnv(env);
  if (!review.ok) return review;
  if (review.value !== null) {
    // 리뷰할 것은 작성이 낸 변경뿐이다.
    if (author.value === null) return { ok: false, name: AUTHOR_ENV[0], problem: "missing" };
    if (!Object.hasOwn(profileRevisions.value, REVIEW_ROLE)) return invalid("OLIVE_PROFILE_REVISIONS");
    if (!hasTarget(REVIEW_ROLE)) return invalid("OLIVE_TARGETS");
  }
  const reader = readerFromEnv(env);
  if (!reader.ok) return reader;
  if (reader.value !== null) {
    if (diagnosis.value === null) return { ok: false, name: DIAGNOSIS_ENV[0], problem: "missing" };
    if (!Object.hasOwn(profileRevisions.value, READER_ROLE)) return invalid("OLIVE_PROFILE_REVISIONS");
    if (!hasTarget(READER_ROLE)) return invalid("OLIVE_TARGETS");
  }
  const pullReview = pullReviewFromEnv(env);
  if (!pullReview.ok) return pullReview;
  if (pullReview.value !== null) {
    if (diagnosis.value === null) return { ok: false, name: DIAGNOSIS_ENV[0], problem: "missing" };
    if (!Object.hasOwn(profileRevisions.value, REVIEW_ROLE)) return invalid("OLIVE_PROFILE_REVISIONS");
    if (!hasTarget(REVIEW_ROLE)) return invalid("OLIVE_TARGETS");
  }
  // 시험 배정 값(O-D)은 시험 작업 넣기와 같은 시험 값에서만 쓴다. 운영 값에서는 null이고 실행 계획 없음·요청 한도 0·사실 모름이다.
  const testAssign = testJobs === "on" ? testAssignPolicy() : null;
  const assignment = assignmentFrom(targets, profileRevisions.value, policyRevision);
  const revision = accountRevision.value;
  const tlsDir = value("OLIVE_TLS_DIR");
  const trustDir = value("OLIVE_TRUST_DIR");
  return {
    ok: true,
    settings: {
      listen: { host: LISTEN_HOST, port },
      files: {
        certificate: join(tlsDir, "tls.crt"),
        privateKey: join(tlsDir, "tls.key"),
        trustBundle: join(trustDir, "ca-bundle.pem"),
        signingKey: join(value("OLIVE_SIGNING_KEY_DIR"), SIGNING_KEY_FILE),
        registry: value("OLIVE_REGISTRY_FILE"),
      },
      ledgerPath: join(value("OLIVE_LEDGER_DIR"), LEDGER_FILE),
      resultDir: value("OLIVE_RESULT_DIR"),
      // 판단의 기록은 [4바이트][머리][본문 ≤ RESULT_MAX_BYTES]다. 머리에 넉넉한 여유를 둔다.
      maxResultRecordBytes: limits.RESULT_MAX_BYTES + 4_096,
      registry,
      otherPeers: frontDoor === "live" ? LIVE_OTHER_PEERS : OTHER_PEERS,
      expectedPolicyRevision: policyRevision,
      credentials: {
        dir: value("OLIVE_ACCOUNTS_DIR"),
        keys: { subscription: "CLAUDE_CODE_OAUTH_TOKEN" },
        maxBytes: CREDENTIAL_MAX_BYTES,
        // 고정 계정 하나의 자격 판(D-111). 없으면 모름이고 새 자격 참조를 만들지 않는다(credential-ref.md). 계정·방식을 가리지 않는 것은
        // 배정이 묻는 계정이 selectAccount가 고른 하나뿐이기 때문이다(둘 이상이면 고르지 않는다). 계정 바꾸기를 켜면 계정마다의 판을 쓴다.
        // 이미 접수된 실행의 값 송신(borrowCredentialValue)은 revision을 보지 않고 계정·방식·지문과 실행 상태·접수 문으로 판단한다.
        revisionOf: accountSwitching === "on" ? (name) => accountRevisions.value.get(name) ?? null : () => revision,
      },
      // 배정 정책. 허용 표와 기대 revision은 대상 표·역할별 기대 프로필 revision에서(runtime/assign-policy.ts의 assignmentFrom), 등록행은
      // 조립이 적용한 등록표에서 채운다(여기서는 비운다). 계정은 별칭 env 하나에서 고정 계정 하나다(D-126). 별칭이 없으면 비어 있고
      // 고르기가 no_account로 보류하며 자격 참조를 묻지 않는다. 별칭만 있고 판이 없으면 자격 참조는 파일을 열기 전에 모름이다.
      // 실행 계획·요청 한도는 시험 값에서만 시험 숫자(runtime/test-assign.ts)이고, 배정 전 사실은 같은 시험 값에서만 조립이 시험 공급자로 채운다(testAssign).
      // 운영 값에서는 셋 다 비어 있다: 요청 한도 0은 planNext가 거절해 박자가 policy_rejected로 끝난다.
      // 접수 출처는 실제 현관이면 계약의 출처 이름 둘(admin·alert)을 그대로(frontDoorOriginOf), 시험 현관 대역이면 그 대역의 출처 하나를
      // 관리자 요청으로 본다(D-109). 그 밖은 늘 모름이라 입력의 일을 보류한다.
      // 진단 설정이 있으면 실행 계획과 요청 한도를 그 숫자로 채운다(runtime/diagnosis-assign.ts).
      assign: withDiagnosis(
        {
          assignment: assignment.context,
          accounts: account.value === null ? [] : [account.value],
          plans: testAssign === null ? [] : testAssign.plans,
          queue: { alertMaxWaitMs: 60_000, requestBudget: testAssign === null ? { admin: 0, alert: 0 } : testAssign.requestBudget },
          originOf: frontDoor === "live" ? frontDoorOriginOf : frontDoor === "test_double" ? testOriginOf : () => undefined,
        },
        diagnosis.value,
      ),
      life: LIFE,
      cycle: CYCLE,
      connection: {},
      // 같은 박자에 한 연결로 나가는 ack·지시·자격 값 틀 하나씩과 여유 하나.
      maxPendingWriteBytes: limits.MAX_MESSAGE_BYTES * 4,
      timing: TIMING,
      testJobs: testJobs === "on",
      testAssign: testAssign !== null,
      testReply: testReply === "on",
      ...(ledgerCopyNamespace !== "" ? { ledgerCopyNamespace } : {}),
      ...(accountRegistryFile !== "" ? { accountRegistryFile } : {}),
      ...(accountRecord === "on" ? { accountRecord: true } : {}),
      ...(accountSwitching === "on" ? { accountSwitching: true } : {}),
      ...(memoKeep === "on" || memoKeep === "purge" ? { memoKeep } : {}),
      ...(searchMemory === "on" ? { searchMemory: true } : {}),
      ...(knowledge === "on" ? { knowledge: true } : {}),
      ...(learn === "on" ? { learn: true } : {}),
      ...(replyStart === "on" ? { replyStart: true } : {}),
      ...(cardPaths === "on" ? { cardPaths: true } : {}),
      ...(changeNotes === "on" ? { changeNotes: true } : {}),
      ...(diagnosis.value !== null ? { diagnosis: diagnosis.value } : {}),
      ...(author.value !== null ? { author: author.value } : {}),
      ...(review.value !== null ? { review: review.value } : {}),
      ...(reader.value !== null ? { reader: reader.value } : {}),
      ...(pullReview.value !== null ? { pullReview: pullReview.value } : {}),
    },
    frontDoor,
    live,
    assignInputs: { accountRevision: revision !== null, profileRevisions: assignment.profile },
  };
}

// 현관(O08) 전의 현관 포트. 모두 모름(던짐)이라 복원 1단계가 실패하고 감독은 닫힌 채 듣는다(D-76). "기록 없음"을 지어내지 않는다.
const absent = () => Promise.reject(new Error("front_door_absent"));
const ABSENT_FRONT_DOOR: FrontDoorPorts = { stopAuthority: { latestStop: absent }, publications: { lookup: absent }, peers: { contracts: absent } };

// 조립에 넘길 현관 포트. 시험 현관 대역은 settingsFromEnv가 시험 값에서만 test_double을 낸다. 실제 현관(live)은 포트가 아니라
// liveFrontDoorFrom이 키를 읽어 만든다.
export function frontDoorFor(choice: FrontDoorChoice): FrontDoorPorts {
  return choice === "test_double" ? testFrontDoorPorts() : ABSENT_FRONT_DOOR;
}

export type LiveFrontDoorResult =
  | { readonly ok: true; readonly front: LiveFrontDoor }
  | { readonly ok: false; readonly name: "OLIVE_FRONTDOOR_KEY_FILE" | "OLIVE_V2_SIGNING_KEY_FILE"; readonly reason: string };

const KEY_ENV: Record<FrontDoorKeyName, "OLIVE_FRONTDOOR_KEY_FILE" | "OLIVE_V2_SIGNING_KEY_FILE"> = { frontDoorKey: "OLIVE_FRONTDOOR_KEY_FILE", seal: "OLIVE_V2_SIGNING_KEY_FILE" };
const UTF8 = new TextDecoder("utf-8", { fatal: true });

// 실제 현관의 키 두 파일을 읽어 조립에 넘길 현관을 만든다(D-200). 읽지 못했거나 비었거나 꼴이 틀리면 그 환경 이름과 사유만 돌려준다
// (경로·키 내용은 싣지 않는다). 진입점은 이것을 91로 끝낸다: 키 없이 뜨면 현관의 모든 봉투가 unknown_sender라 붙어도 아무것도 되지 않는다.
// 차례는 공개 키 → 개인 키이고 둘 다 읽은 뒤 꼴을 본다.
export async function liveFrontDoorFrom(env: LiveFrontDoorEnv, readFile: (path: string) => Promise<Uint8Array>): Promise<LiveFrontDoorResult> {
  const texts: Record<FrontDoorKeyName, string> = { frontDoorKey: "", seal: "" };
  for (const key of ["frontDoorKey", "seal"] as const) {
    let bytes: Uint8Array;
    try {
      bytes = await readFile(env.keyFiles[key]);
    } catch {
      return { ok: false, name: KEY_ENV[key], reason: "unreadable" };
    }
    if (!(bytes instanceof Uint8Array) || bytes.length === 0) return { ok: false, name: KEY_ENV[key], reason: "empty" };
    try {
      texts[key] = UTF8.decode(bytes);
    } catch {
      return { ok: false, name: KEY_ENV[key], reason: "not_utf8" };
    }
  }
  try {
    const keys = createFrontDoorKeys(texts.frontDoorKey, texts.seal);
    return { ok: true, front: { kind: "live", namespace: env.namespace, seal: keys.seal, frontDoorKey: keys.frontDoorKey } };
  } catch (error) {
    if (error instanceof FrontDoorKeyError) return { ok: false, name: KEY_ENV[error.key], reason: error.reason };
    return { ok: false, name: KEY_ENV.frontDoorKey, reason: "unreadable" };
  }
}

const format = (event: string, fields?: LogFields) =>
  [event, ...Object.entries(fields ?? {}).map(([key, item]) => `${key}=${item === null ? "-" : String(item)}`)].join(" ");
// 감독이 내는 기록 한 줄. 바깥의 경보가 글자로 읽는 줄(worker_watch)의 시험이 이 함수로 줄 전체를 만든다.
export const logLine = (event: string, fields?: LogFields) => `olive supervisor: ${format(event, fields)}`;

// 파일의 앞에서 limit바이트까지만 읽는다. 크기를 먼저 묻지 않는다: 읽는 동안 늘어나는 파일은 그 값으로 막지 못한다.
export async function readFileHead(path: string, limit: number): Promise<Uint8Array> {
  const handle = await open(path, "r");
  try {
    const buffer = new Uint8Array(limit);
    let length = 0;
    while (length < limit) {
      const { bytesRead } = await handle.read(buffer, length, limit - length, null);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    return buffer.subarray(0, length);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

const productionDeps: SupervisorDeps = {
  readFile: (path, limit) => (limit === undefined ? readFile(path) : readFileHead(path, limit)),
  openLedger,
  createResultBackend: createFileResultBackend,
  startServer: startConnectionServer,
  credentialFiles: nodeCredentialFiles,
  frontDoor: ABSENT_FRONT_DOOR,
  wallNow: Date.now,
  monoNow: () => performance.now(),
  setTimer: (ms, fire) => {
    const handle = setTimeout(fire, ms);
    return () => clearTimeout(handle);
  },
  random: { bytes: (length) => getRandomValues(new Uint8Array(length)) },
  log: (event, fields) => console.error(logLine(event, fields)),
};

// 관리 소켓 경로의 파일 조작. 링크를 따라가지 않는다(lstat).
export const adminFs: AdminFs = {
  kind: (path) => {
    try {
      return lstatSync(path).isSocket() ? "socket" : "other";
    } catch (error) {
      if (typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT") return "absent";
      throw error;
    }
  },
  unlink: (path) => unlinkSync(path),
  chmod: (path, mode) => chmodSync(path, mode),
};

// 관리 통로(D-60·D-101)를 듣는다. 듣지 못해도 감독은 계속 돈다: 감독의 일은 관리 통로에 기대지 않고, 상태 조회는 "감독에 닿지 못함(모름)"으로
// 남는다(시험 작업도 자리 풀기도 하지 못한다). 사유는 기록에 남긴다. 시험 작업 넣기가 켜졌는지는 듣기 시작 기록에 남긴다. 자리 풀기는 늘 켜져 있다.
function startAdmin(running: RunningSupervisor): AdminListening | null {
  const handlers = createAdminHandlers(running.admin, running.testJob, running.release, running.accounts);
  try {
    const listening = listenAdmin({
      path: ADMIN_SOCKET_PATH,
      mode: ADMIN_SOCKET_MODE,
      fs: adminFs,
      monoNow: productionDeps.monoNow,
      setTimer: productionDeps.setTimer,
      answer: (line, limit) => answerLine(line, handlers, limit),
      note: (note) => productionDeps.log("admin", { note }),
    });
    productionDeps.log("admin_listening", { testJobs: running.testJob !== null });
    return listening;
  } catch (error) {
    productionDeps.log("admin_listen_failed", { reason: error instanceof AdminListenRefused ? error.reason : "threw" });
    return null;
  }
}

async function main(): Promise<never> {
  // 신호 처리기는 무엇보다 먼저 건다. 함정: 이 프로세스가 컨테이너의 PID 1이면 커널은 처리기가 없는 신호를 버린다(SIGKILL 제외).
  // 기동 중의 신호는 기동을 멈추고(서버를 열었으면 닫고) 0으로, 기동 뒤의 신호는 끝 차례를 밟는다.
  const stop = new AbortController();
  let running: RunningSupervisor | undefined;
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => {
      if (running === undefined) stop.abort();
      else void running.stop();
    });
  }
  // 끝 차례 밖에서 빠진 예외는 상태를 모르므로 끝 차례를 밟지 않고 97로 끝낸다. 메시지는 싣지 않는다(무엇이 실렸는지 모른다).
  for (const event of ["uncaughtException", "unhandledRejection"] as const) {
    process.on(event, (error: unknown) => {
      console.error(`olive supervisor: ${event} ${error instanceof Error ? error.name : typeof error}`);
      process.exit(SUPERVISOR_EXIT.uncaught);
    });
  }
  const parsed = settingsFromEnv(process.env);
  if (!parsed.ok) {
    console.error(`olive supervisor ${pkg.version}: 환경 ${parsed.name}이(가) ${parsed.problem === "missing" ? "없다" : "틀렸다"}`);
    process.exit(SUPERVISOR_EXIT.config);
  }
  // 시험 현관 대역이면 기록에 먼저 남긴다: 이 감독의 정지 아님 기록·이웃 행·소유자 입력이 지어낸 값이라는 것을 기록만 보고도 알게.
  productionDeps.log("front_door", { mode: parsed.frontDoor });
  // 배정에 채운 배포 값의 요약. 값 없이 켜져 배정이 늘 보류되는 것을 기록만 보고도 알게.
  productionDeps.log("assign_inputs", { accountRevision: parsed.assignInputs.accountRevision, profileRevisions: parsed.assignInputs.profileRevisions, accounts: parsed.settings.assign.accounts.length });
  // 시험 배정 값의 요약. 운영 값이면 mode=off·실행 계획 0·요청 한도 0이고 배정 전 사실은 모두 모름이다(README "시험 배정 값").
  const { plans, queue } = parsed.settings.assign;
  productionDeps.log("test_assign", { mode: parsed.settings.testAssign === true ? "on" : "off", plans: plans.length, requestBudget: `admin:${queue.requestBudget.admin},alert:${queue.requestBudget.alert}` });
  // 시험 고정 답이 켜졌는지. 켜졌으면 이 감독이 새 admin 입력마다 고정 문구 하나를 낸다는 것을 기록만 보고도 알게.
  productionDeps.log("test_reply", { mode: parsed.settings.testReply === true ? "on" : "off" });
  if (parsed.settings.accountRecord === true) productionDeps.log("account_recording", { mode: "on" });
  if (parsed.settings.accountSwitching === true) productionDeps.log("account_switching", { mode: "on" });
  if (parsed.settings.memoKeep !== undefined) productionDeps.log("memo_keeping", { mode: parsed.settings.memoKeep });
  if (parsed.settings.replyStart === true) productionDeps.log("reply_start", { mode: "on" });
  if (parsed.settings.cardPaths === true) productionDeps.log("card_paths", { mode: "on" });
  if (parsed.settings.changeNotes === true) productionDeps.log("change_notes", { mode: "on" });
  // 진단 배정의 숫자. 꺼졌으면 적지 않는다.
  if (parsed.settings.diagnosis !== undefined) productionDeps.log("diagnosis_assign", { ...parsed.settings.diagnosis });
  if (parsed.settings.author !== undefined) productionDeps.log("author_assign", { ...parsed.settings.author });
  if (parsed.settings.review !== undefined) productionDeps.log("review_assign", { ...parsed.settings.review });
  if (parsed.settings.reader !== undefined) productionDeps.log("reader_assign", { ...parsed.settings.reader });
  if (parsed.settings.pullReview !== undefined) productionDeps.log("pull_review_assign", { ...parsed.settings.pullReview });
  // 실제 현관은 키 두 파일을 읽어야 만든다. 읽기·꼴 실패는 설정 오류(91)다: 빈 키로 뜨지 않는다.
  let frontDoor: FrontDoorSource = frontDoorFor(parsed.frontDoor);
  if (parsed.live !== null) {
    const loaded = await liveFrontDoorFrom(parsed.live, (path) => readFile(path));
    if (!loaded.ok) {
      console.error(`olive supervisor ${pkg.version}: 환경 ${loaded.name}의 키를 쓸 수 없다(${loaded.reason})`);
      process.exit(SUPERVISOR_EXIT.config);
    }
    frontDoor = loaded.front;
  }
  const started = await bootSupervisor(parsed.settings, { ...productionDeps, frontDoor }, stop.signal);
  if (!started.ok) {
    console.error(`olive supervisor ${pkg.version}: 기동 단계 ${started.step}에서 멈췄다(${started.reason})`);
    process.exit(started.code);
  }
  running = started.running;
  // 복원 전에도 듣는다: 그때의 상태 조회는 "복원 전 모름"으로 답한다.
  const admin = startAdmin(running);
  // 조립의 마지막 멈춤 확인과 이 줄 사이에 온 신호는 위 처리기가 abort만 했다. 여기서 끝 차례로 잇는다.
  if (stop.signal.aborted) void running.stop();
  const code = await running.done;
  admin?.stop();
  process.exit(code);
}

if (import.meta.main) await main();
