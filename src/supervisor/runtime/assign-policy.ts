// 배정 박자(dispatch/assign-loop.ts)의 정책과 자격 참조 정책의 빈 칸을 배포 값으로 채우는 순수 함수들.
// 진입점(src/main/supervisor.ts)이 환경 값을, 조립(boot.ts)이 적용한 등록표를 넘긴다. 파일·환경·시계를 읽지 않는다.
// 값이 없거나 맞지 않으면 채우기 전의 닫힌 값(보류·모름)과 같은 결과를 낸다. 틀리는 방향은 늘 "배정하지 않음"이다.
import { executorName, type Role, ROLES } from "../../contract/v1/index.ts";
import { ACCOUNT_NAME, type AccountRef } from "../accounts/fixed.ts";
import { type AssignmentContext, type Registration, REVISION } from "../roles/assign.ts";
import type { SessionLoopPolicy } from "../dispatch/session-loop.ts";
import { type RegistryState, type RegistryTarget, SESSION_SLOT } from "../transport/registry.ts";

export type EnvValue<T> = { readonly ok: true; readonly value: T } | { readonly ok: false };

// 역할별로 감독이 기대하는 프로필 revision(실행기 hello의 profile_revision과 견준다). 칸이 없는 역할에는 기대값이 없다.
export type ProfileRevisions = { readonly [R in Role]?: string };

// 기대 프로필 revision을 어떻게 썼는가. none: 칸이 없다. single: 모든 칸이 한 값이다. split: 칸마다 값이 달라 하나로 고르지 못했다.
export type ProfileUse = "none" | "single" | "split";

// 고정 계정의 별칭(D-126). 계정 Secret을 붙이는 차트 값(supervisor.account.name)을 감독 env로도 렌더한 것이다.
// 없거나 빈 값이면 계정 없음(null), 계정 폴더 이름 꼴(accounts/fixed.ts의 ACCOUNT_NAME)이 아니면 틀림이다. 차트 스키마는 끝의 "-"까지 막아
// 이보다 좁으므로 차트가 렌더한 값은 모두 지난다. 방식은 구독 하나다: 차트의 계정 키가 CLAUDE_CODE_OAUTH_TOKEN 하나로 고정돼 있고
// 진입점의 자격 정책도 그 방식의 키만 둔다.
export function accountFromEnv(raw: string | undefined): EnvValue<AccountRef | null> {
  if (raw === undefined || raw === "") return { ok: true, value: null };
  return ACCOUNT_NAME.test(raw) ? { ok: true, value: Object.freeze({ account: raw, method: "subscription" }) } : { ok: false };
}

// 계정 자격의 판(D-111). 없거나 빈 값이면 모름(null)이고, v1 revision 꼴이 아니면 틀림이다.
export function accountRevisionFromEnv(raw: string | undefined): EnvValue<string | null> {
  if (raw === undefined || raw === "") return { ok: true, value: null };
  return REVISION.test(raw) ? { ok: true, value: raw } : { ok: false };
}

// 이름마다 revision 하나를 적은 JSON 객체. 없거나 빈 값이면 빈 목록이다. 모르는 이름(상속 이름 "__proto__" 포함), 꼴이 틀린 revision, 객체가 아닌 값,
// 거듭된 칸 이름은 틀림이다.
// 함정: JSON.parse는 같은 이름의 칸이 거듭되면 앞의 값을 조용히 버린다(앞의 값이 틀렸어도 지난다). 차트가 맵에서 렌더하면 거듭될 수 없지만
// 직접 넣은 값은 거듭될 수 있다. 그래서 원문의 문자열 토큰 수를 센다: 거듭됨이 없고 값이 모두 문자열이면 정확히 칸 수의 두 배이고,
// 거듭된 칸은 이름 토큰을 하나 이상 더한다(이스케이프로 쓴 같은 이름도 토큰 하나다).
function revisionsFromEnv<K extends string>(raw: string | undefined, isName: (name: string) => name is K): EnvValue<readonly (readonly [K, string])[]> {
  if (raw === undefined || raw === "") return { ok: true, value: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { ok: false };
  const out: [K, string][] = [];
  const entries = Object.entries(parsed);
  for (const [name, revision] of entries) {
    if (!isName(name) || typeof revision !== "string" || !REVISION.test(revision)) return { ok: false };
    out.push([name, revision]);
  }
  // 해석에 성공한 JSON이라 큰따옴표는 문자열의 경계나 이스케이프로만 나온다. 왼쪽부터 훑으면 문자열 토큰을 빠짐없이 센다.
  if ((raw.match(/"(?:[^"\\]|\\.)*"/g) ?? []).length !== entries.length * 2) return { ok: false };
  return { ok: true, value: out };
}

// 역할별 기대 프로필 revision. { "<v1 역할>": "<revision>" }이다.
export function profileRevisionsFromEnv(raw: string | undefined): EnvValue<ProfileRevisions> {
  const read = revisionsFromEnv(raw, isWorkerRole);
  return read.ok ? { ok: true, value: Object.freeze(Object.fromEntries(read.value)) } : read;
}

// 계정마다의 자격 판. { "<계정 별칭>": "<revision>" }이다. 고정 계정도 적을 수 있지만 그 판은 고정 계정의 판(accountRevisionFromEnv)과 같아야 한다: 본체는
// 고정 계정의 판으로, 작업자는 이 목록으로 같은 파일을 가리킨다.
export function accountRevisionsFromEnv(raw: string | undefined, fixed: AccountRef | null, fixedRevision: string | null): EnvValue<ReadonlyMap<string, string>> {
  const read = revisionsFromEnv(raw, (name): name is string => ACCOUNT_NAME.test(name));
  if (!read.ok) return read;
  const revisions = new Map(read.value);
  if (fixed === null) return { ok: true, value: revisions };
  const listed = revisions.get(fixed.account);
  if (listed !== undefined && listed !== fixedRevision) return { ok: false };
  if (fixedRevision !== null) revisions.set(fixed.account, fixedRevision);
  return { ok: true, value: revisions };
}

// 배정 판단의 허용 표와 기대 revision. 등록행은 비운다: 등록행은 적용한 등록표에서만 만든다(registrationsFrom).
// 함정: 배정 판단(roles/assign.ts의 judgeAssignment)은 기대 revision을 역할과 무관하게 하나만 받는다. 그래서 칸이 모두 한 값일 때만
// 그 값을 기대값으로 두고 허용 표에서 칸이 없는 역할을 뺀다(그 역할의 실행기가 같은 값을 내도 후보가 되지 않게).
// 칸마다 값이 다르면 기대값을 비운다: 모든 연결이 보류되고, 그 앞의 역할·대상·허용 표·등록행 검사를 통과한 연결의 사유가
// expected_revision_missing이다(앞에서 걸린 연결은 그 사유, 예: not_registered). 역할마다 견주려면 판단을 바꿔야 한다.
export function assignmentFrom(
  targets: readonly RegistryTarget[],
  profiles: ProfileRevisions,
  policyRevision: string,
): { readonly context: AssignmentContext; readonly profile: ProfileUse } {
  const mapped: Role[] = ROLES.filter((role) => Object.hasOwn(profiles, role));
  const values = [...new Set(mapped.map((role) => profiles[role] as string))];
  const profile: ProfileUse = values.length === 0 ? "none" : values.length === 1 ? "single" : "split";
  // 허용 표에는 작업자 역할만 넘긴다. 대상 표의 session 자리는 배정 판단의 역할이 아니고, 판단은 모르는 역할이 든 허용 표를
  // 입력 거절(unknown_role)로 보아 모든 연결을 후보에서 뺀다.
  const allowed = targets.map((t) => {
    const roles = t.roles.filter(isWorkerRole);
    return { target: t.target, roles: profile === "single" ? roles.filter((role) => mapped.includes(role)) : roles };
  });
  const expected = { profile_revision: profile === "single" ? (values[0] as string) : "", policy_revision: policyRevision };
  return { context: { allowed, registrations: [], expected }, profile };
}

const UTF8 = new TextDecoder("utf-8", { fatal: true });

// 적용한 등록표 문서의 활성 행을 배정 판단의 등록행으로 바꾼다. content는 RegistryState.apply가 받아들인 같은 바이트여야 한다
// (그 적용이 BOM·중복 키·꼴을 이미 걸렀다). keyId는 그 상태의 keyFor가 답한 값만 쓴다: 연결 표가 서명을 확인할 때 적는 keyId와 같은 원천이다.
// 무엇이든 어긋나면(해석 실패, 활성 행인데 상태가 그 주체의 키를 믿지 않음, 던짐) 행을 골라 받지 않고 빈 목록이다.
// 그러면 어느 연결도 등록되지 않은 것이라 배정이 보류된다(not_registered). 비활성 행은 넣지 않는다: 그 키의 연결은 연결 표가 닫아 후보에 오르지 않는다.
// 세션 실행기 행(role session)도 넣지 않고 건너뛴다: 세션 실행기는 작업자 일을 맡지 않는다(배정 판단도 그 주체를 principal_not_worker로 보류한다).
// 건너뛸 뿐 목록을 비우지 않는다. 비우면 세션 실행기를 등록한 것만으로 모든 작업자 배정이 보류된다.
export function registrationsFrom(content: Uint8Array, registry: RegistryState, targets: readonly RegistryTarget[]): readonly Registration[] {
  try {
    const doc: unknown = JSON.parse(UTF8.decode(content));
    const executors = (doc as { executors?: unknown } | null)?.executors;
    if (!Array.isArray(executors)) return [];
    const rows: Registration[] = [];
    for (const item of executors as unknown[]) {
      const { target, role, instance, storage, active } = item as Record<string, unknown>;
      if (active !== true) continue;
      if (role === SESSION_SLOT) continue;
      if (typeof target !== "string" || typeof instance !== "string" || typeof storage !== "string" || !(ROLES as readonly unknown[]).includes(role)) return [];
      const namespace = targets.find((entry) => entry.target === target)?.namespace;
      if (namespace === undefined) return [];
      // keyFor는 TLS 신원 가운데 종류·대상·네임스페이스만 본다. uri는 그 판단에 쓰이지 않아 빈 값으로 둔다.
      const trusted = registry.keyFor({ kind: "executor", target, namespace, uri: "" }, executorName(role as Role, instance, storage));
      if (trusted === undefined || typeof trusted.keyId !== "string") return [];
      rows.push(Object.freeze({ target, role: role as Role, instance, storage, keyId: trusted.keyId, active: true }));
    }
    return Object.freeze(rows);
  } catch {
    return [];
  }
}

// 세션 실행 줄의 기한(접수 시각부터). 장부의 시작 불가 판정(deadline_passed)에만 쓰이고 수명 박자는 세션 실행을 갱신·취소하지 않는다.
// 대기 세션 실행이 이 시간을 넘기면 세션 박자가 닫고 다시 접수한다. running 세션의 수명이 아니다: 세션을 끝내는 때는 하루 교체
// (session-loop.ts의 DAILY_ROTATION)가 정하고, 교체는 이 기한을 읽지 않는다. 값은 근거 없이 둔 것이다(관리자가 정한 값이 아니다).
export const SESSION_RUN_DEADLINE_MS = 24 * 60 * 60 * 1000;

// 세션 박자의 정책. 적용한 등록표의 활성 세션 실행기 행이 정확히 하나이고, 그 대상이 대상 표의 session 자리이며, 상태가 그 주체의 키를
// 믿고, 고정 계정이 하나일 때만 낸다. 그 밖은 null(세션 대상 없음)이고 조립은 세션 박자를 부르지 않는다. content는 registrationsFrom과
// 같은 적용한 바이트다. 세션 실행기 행이 둘 이상이면 어느 쪽에 세션을 열지 정할 수 없어 null이다.
export function sessionPolicyFrom(
  content: Uint8Array,
  registry: RegistryState,
  targets: readonly RegistryTarget[],
  accounts: readonly AccountRef[],
  policyRevision: string,
): SessionLoopPolicy | null {
  try {
    const doc: unknown = JSON.parse(UTF8.decode(content));
    const executors = (doc as { executors?: unknown } | null)?.executors;
    if (!Array.isArray(executors)) return null;
    const rows = (executors as Record<string, unknown>[]).filter((item) => item?.active === true && item.role === SESSION_SLOT);
    if (rows.length !== 1 || accounts.length !== 1) return null;
    const { target, instance, storage } = rows[0] as Record<string, unknown>;
    if (typeof target !== "string" || typeof instance !== "string" || typeof storage !== "string") return null;
    const entry = targets.find((t) => t.target === target);
    if (entry === undefined || !entry.roles.includes(SESSION_SLOT)) return null;
    const executorId = executorName(SESSION_SLOT, instance, storage);
    if (registry.keyFor({ kind: "executor", target, namespace: entry.namespace, uri: "" }, executorId) === undefined) return null;
    const account = accounts[0] as AccountRef;
    return Object.freeze({ executorId, account: Object.freeze({ account: account.account, method: account.method }), policyRevision, deadlineMs: SESSION_RUN_DEADLINE_MS });
  } catch {
    return null;
  }
}

function isWorkerRole(slot: string): slot is Role {
  return (ROLES as readonly string[]).includes(slot);
}
