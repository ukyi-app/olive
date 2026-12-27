// 진단 배정: 배포가 넣는 숫자(환경 값)와, 진단 부탁의 실행 계획·허용 표·배정 전 사실. 환경 값이 모두 비면 아무것도 켜지 않는다:
// 실행 계획이 없고 요청 한도가 0이라 배정 박자가 늘 거절된다. 설명은 diagnosis-assign.md다. 파일·환경·시계·난수를 직접 읽지 않는다.
import type { Role } from "../../contract/v1/index.ts";
import type { Ledger } from "../../ledger/index.ts";
import type { AssignLoopPolicy, FactSource } from "../dispatch/assign-loop.ts";
import type { PreAssignFact, PreAssignFacts, RunPlan } from "../dispatch/pick.ts";
import { REVISION } from "../roles/assign.ts";
import type { BriefReadAnswer, BriefReadInput } from "../scheduler/result-store.ts";
import type { ToolPolicyPort } from "../scheduler/tools.ts";
import type { ProfileRevisions } from "./assign-policy.ts";
import { isObject, priorRunFacts, type PriorRunLedger, UNKNOWN_FACTS } from "./prior-run.ts";

export const DIAGNOSIS_ROLE = "diagnosis" satisfies Role;
// 진단 부탁의 목적. 본체 지시(src/body/config.ts)가 같은 이름을 적고 test/body/init.test.ts가 대조한다.
export const DIAGNOSIS_PURPOSE = "diagnose";

// 읽는 환경. 모두 있거나 모두 비어야 한다. 차례는 README의 환경 표와 같다.
export const DIAGNOSIS_ENV = [
  "OLIVE_DIAGNOSIS_PROGRAM_LIMIT_MS",
  "OLIVE_DIAGNOSIS_ASSIGN_DEADLINE_MS",
  "OLIVE_DIAGNOSIS_RUN_TOKENS",
  "OLIVE_DIAGNOSIS_OUTPUT_TOKENS",
  "OLIVE_DIAGNOSIS_QUERY_LIMIT",
  "OLIVE_DIAGNOSIS_REQUEST_TOKENS",
  "OLIVE_DIAGNOSIS_BRIEF_PROFILE",
] as const;
export type DiagnosisEnvName = (typeof DIAGNOSIS_ENV)[number];

// 배정 기한이 프로그램의 상한보다 길어야 하는 최소 여유. 실행기는 기한을 넘긴 결과를 버리므로, 시작 대기와 결과 보고가 이 안에 들어야
// 상한에 닿아 끝낸 메모가 버려지지 않는다.
export const DEADLINE_MARGIN_MS = 60_000;

export interface DiagnosisSettings {
  // 진단 프로그램이 스스로 멈추고 메모를 내는 상한. 관리자에게 알리는 "최대 몇 분"이다.
  readonly programLimitMs: number;
  // 배정 시각부터 실행의 기한까지. 넘기면 감독이 멈추고 실행기가 결과를 버린다.
  readonly assignDeadlineMs: number;
  // 실행 하나의 예산(장부의 남은 예산).
  readonly runTokens: number;
  readonly outputTokens: number;
  readonly queryLimit: number;
  // 요청(관리자 입력) 하나에서 시작하는 실행들의 예산 합 한도.
  readonly requestTokens: number;
  // 질문을 stdin으로 받는(stdin: "brief") 진단 프로필의 revision.
  readonly briefProfile: string;
}

export type DiagnosisEnv = { readonly ok: true; readonly value: DiagnosisSettings | null } | { readonly ok: false; readonly name: DiagnosisEnvName; readonly problem: "missing" | "invalid" };

// 앞에 0이 붙거나 부호·단위·구분 기호가 든 값은 받지 않는다. 자릿수 상한은 오타 하나로 며칠짜리 기한이 되는 것을 막는다.
export const COUNT = /^[1-9][0-9]{0,8}$/;

// 함정: 감독이 실제로 지키는 것은 배정 기한, 실행 예산, 요청 한도, 프로필 revision이다. 프로그램의 상한, 출력 토큰, 조회 횟수는 계약 v1에
// 실행기로 보낼 칸이 없어 진단 프로그램이 자기 값으로 지킨다. 여기서는 서로 어긋난 값을 거르고 기동 기록에 남긴다.
export function diagnosisFromEnv(env: Readonly<Record<string, string | undefined>>, profiles: ProfileRevisions): DiagnosisEnv {
  const raw = (name: DiagnosisEnvName) => env[name] ?? "";
  if (DIAGNOSIS_ENV.every((name) => raw(name) === "")) return { ok: true, value: null };
  for (const name of DIAGNOSIS_ENV) if (raw(name) === "") return { ok: false, name, problem: "missing" };
  const invalid = (name: DiagnosisEnvName) => ({ ok: false, name, problem: "invalid" }) as const;
  for (const name of DIAGNOSIS_ENV) if (name !== "OLIVE_DIAGNOSIS_BRIEF_PROFILE" && !COUNT.test(raw(name))) return invalid(name);
  const value: DiagnosisSettings = Object.freeze({
    programLimitMs: Number(raw("OLIVE_DIAGNOSIS_PROGRAM_LIMIT_MS")),
    assignDeadlineMs: Number(raw("OLIVE_DIAGNOSIS_ASSIGN_DEADLINE_MS")),
    runTokens: Number(raw("OLIVE_DIAGNOSIS_RUN_TOKENS")),
    outputTokens: Number(raw("OLIVE_DIAGNOSIS_OUTPUT_TOKENS")),
    queryLimit: Number(raw("OLIVE_DIAGNOSIS_QUERY_LIMIT")),
    requestTokens: Number(raw("OLIVE_DIAGNOSIS_REQUEST_TOKENS")),
    briefProfile: raw("OLIVE_DIAGNOSIS_BRIEF_PROFILE"),
  });
  if (value.assignDeadlineMs < value.programLimitMs + DEADLINE_MARGIN_MS) return invalid("OLIVE_DIAGNOSIS_ASSIGN_DEADLINE_MS");
  if (value.outputTokens > value.runTokens) return invalid("OLIVE_DIAGNOSIS_OUTPUT_TOKENS");
  // 실행 하나의 예산이 요청 한도를 넘으면 시작 판단이 그 실행을 늘 보류한다.
  if (value.requestTokens < value.runTokens) return invalid("OLIVE_DIAGNOSIS_REQUEST_TOKENS");
  // 배정은 실행기의 인사가 감독의 기대 revision과 같을 때만 고른다. 그 기대값이 질문을 받는 프로필의 revision이 아니면, 질문이 없는
  // 프로필의 실행이 시작돼 프로그램이 질문 없이 돈다. 역할마다 기대값이 다르면 배정이 하나로 고르지 못해 늘 보류되므로 함께 거절한다.
  const expected = Object.values(profiles);
  if (!REVISION.test(value.briefProfile) || profiles[DIAGNOSIS_ROLE] !== value.briefProfile || expected.some((revision) => revision !== value.briefProfile)) return invalid("OLIVE_DIAGNOSIS_BRIEF_PROFILE");
  return { ok: true, value };
}

// 실행 줄의 snapshot digest. 진단 프로그램은 snapshot을 받지 않고 관측 중계로만 읽으므로 "snapshot 없음"을 뜻하는 고정 표지
// "olive-diagnosis/no-snapshot"의 SHA-256이다. 장부와 실행기는 이 값을 대조하지 않는다.
export const NO_SNAPSHOT_DIGEST = "208fd0cb69c9688cb51a7a79e0ee22b8b866991cf0b34ae11ff416fea21e5d0b";

// 배정 정책의 빈 칸 둘(실행 계획, 요청 한도)을 채운다. 설정이 없으면 받은 정책 그대로다.
export function withDiagnosis(base: AssignLoopPolicy, settings: DiagnosisSettings | null): AssignLoopPolicy {
  if (settings === null) return base;
  const plan: RunPlan = Object.freeze({ role: DIAGNOSIS_ROLE, snapshotDigest: NO_SNAPSHOT_DIGEST, budgetLeft: settings.runTokens, runDurationMs: settings.assignDeadlineMs });
  // 시작 판단(scheduler/queue.ts의 planNext)은 두 출처의 한도가 모두 양수일 때만 정책을 받는다.
  return { ...base, plans: Object.freeze([plan]), queue: { ...base.queue, requestBudget: Object.freeze({ admin: settings.requestTokens, alert: settings.requestTokens }) } };
}

// 질문 글의 상한(글자). UTF-8은 한 글자에 4바이트까지라 결과 보관소의 질문 상한(16,384바이트)에 늘 든다.
export const DIAGNOSIS_BRIEF_MAX_CHARS = 4_000;

// start_worker가 받는 역할과 목적.
export const diagnosisToolPolicy: ToolPolicyPort = Object.freeze({
  judge: (role: Role, purpose: string) => (role !== DIAGNOSIS_ROLE ? "role_not_allowed" : purpose === DIAGNOSIS_PURPOSE ? "allowed" : "purpose_not_allowed"),
});

// 배정 전 사실 가운데 앞 실행의 종료를 뺀 다섯. 진단 부탁에서만 "해당 없음"이다. 근거:
// 진단에는 셸, 파일, 웹 도구가 없다. 모델이 부를 수 있는 것은 읽기만 하는 관측 중계의 조회 도구뿐이라 자기 저장소를 고치거나(self_repo_write),
// 바깥 코드를 돌리거나(external_code), 스스로 고치는 작성을 할(self_fix_basis_closed) 길이 없다. 역할과 목적은 위 허용 표로
// (role_purpose_not_allowed), 원본의 고정은 저장한 질문의 digest로(source_not_pinned) 부탁마다 확인한다.
// 함정: 진단에 셸, 파일, 웹 가운데 하나라도 주면 이 표는 거짓이 된다. 그때는 이 표를 쓰지 말고 사실마다 원천을 새로 정한다.
export const TOOLLESS_CLEAR: { readonly [F in Exclude<PreAssignFact, "prior_run_end_unconfirmed">]: false } = Object.freeze({
  role_purpose_not_allowed: false,
  source_not_pinned: false,
  self_repo_write: false,
  external_code: false,
  self_fix_basis_closed: false,
});

export type DiagnosisFactLedger = PriorRunLedger & Pick<Ledger, "readToolRequest">;

// 정한 역할과 목적의 부탁이면 그 저장한 글이다. 작성 배정(author-assign.ts)도 쓴다. 고르기가 쓰는 항목(소유자, 역할, digest)과 장부에서 다시 읽은
// 줄(목적, 질문의 자리까지)을 둘 다 대조하고, 저장한 글을 그 셋으로 다시 읽어 digest가 맞고 입력이 아직 열려 있을 때만 낸다. 읽기가 모름이거나
// 던지면 null이다(사실을 비운다).
export function pinnedBrief(kind: { readonly role: Role; readonly purpose: string }, ledger: DiagnosisFactLedger, read: (query: BriefReadInput) => BriefReadAnswer, now: () => number, request: unknown): Uint8Array | null {
  try {
    if (!isObject(request)) return null;
    const { ref, owner, role, inputDigest } = request;
    if (typeof ref !== "string" || typeof owner !== "string" || typeof inputDigest !== "string" || role !== kind.role) return null;
    const answer: unknown = ledger.readToolRequest({ owner, ref });
    if (!isObject(answer) || answer.known !== true || !isObject(answer.value)) return null;
    const row = answer.value;
    if (row.ref !== ref || row.owner !== owner || row.role !== role || row.inputDigest !== inputDigest) return null;
    if (row.purpose !== kind.purpose || typeof row.sourceRef !== "string") return null;
    const brief = read({ ref: row.sourceRef, owner, digest: inputDigest, now: now() });
    return brief.status === "ok" ? brief.bytes : null;
  } catch {
    return null;
  }
}

// 진단 부탁의 배정 전 사실. 앞 실행을 모르면 여섯을 모두 비운다: 장부를 읽지 못한 답이 확인된 사실처럼 보이지 않게 한다.
// read는 저장한 질문을 읽는 길 하나(tools-adapter.ts의 briefReader)여야 한다: 만료, 잊음, 취소로 닫힌 입력의 질문을 ok로 내지 않는다.
export function diagnosisFactSource(ledger: DiagnosisFactLedger, read: (query: BriefReadInput) => BriefReadAnswer, now: () => number): FactSource {
  return {
    facts: (request): PreAssignFacts => {
      const prior = priorRunFacts(ledger);
      if (prior === UNKNOWN_FACTS) return UNKNOWN_FACTS;
      return pinnedBrief({ role: DIAGNOSIS_ROLE, purpose: DIAGNOSIS_PURPOSE }, ledger, read, now, request) === null ? prior : Object.freeze({ ...prior, ...TOOLLESS_CLEAR });
    },
  };
}
