// 작성 배정: 접수의 판단(출처, 계정, 이미 적힌 부탁의 글, 자리), 배정 전 사실, 실행 계획. 파일·환경·시계·난수를 직접 읽지 않는다. 설명은 author-assign.md다.
import { type AuthorRequest, readRequest, targetOf } from "../../author/request.ts";
import { type Ledger, SLOT_FREE } from "../../ledger/index.ts";
import { type AccountRef, selectAccount } from "../accounts/fixed.ts";
import type { AssignLoopPolicy, FactSource } from "../dispatch/assign-loop.ts";
import type { PreAssignFacts, RunPlan } from "../dispatch/pick.ts";
import type { BriefReadAnswer, BriefReadInput } from "../scheduler/result-store.ts";
import type { Origin } from "../scheduler/queue.ts";
import { type Answer, AUTHOR_PURPOSE, AUTHOR_ROLE, type ToolAuthorPort, type ToolPolicyPort } from "../scheduler/tools.ts";
export { AUTHOR_PURPOSE };
import { COUNT, type DiagnosisFactLedger, pinnedBrief } from "./diagnosis-assign.ts";
import { priorRunFacts, UNKNOWN_FACTS } from "./prior-run.ts";

// 읽는 환경. 둘 다 있거나 둘 다 비어야 한다. 차례는 README의 환경 표와 같다.
export const AUTHOR_ENV = ["OLIVE_AUTHOR_ASSIGN_DEADLINE_MS", "OLIVE_AUTHOR_RUN_TOKENS"] as const;
export type AuthorEnvName = (typeof AUTHOR_ENV)[number];
export type AuthorEnv = { readonly ok: true; readonly value: AuthorSettings | null } | { readonly ok: false; readonly name: AuthorEnvName; readonly problem: "missing" | "invalid" };

export interface AuthorSettings {
  // 배정 시각부터 실행의 기한까지. 역할의 단계마다의 상한을 더한 값보다 길어야 한다(src/author/author.md "띄우기").
  readonly assignDeadlineMs: number;
  // 실행 하나의 예산(장부의 남은 예산).
  readonly runTokens: number;
}
// 원본 2분, 작성 30분, 수집 1분, 시험 2분과 시작 대기, 보고의 여유. 이보다 짧으면 끝까지 간 작업의 결과를 실행기가 버린다.
export const AUTHOR_DEADLINE_MIN_MS = 40 * 60_000;
// adminTokens는 작성을 더하기 전의 관리자 요청 한도다. 더한 한도(withAuthor)가 안전한 정수를 넘으면 시작 판단이 정책 전체를 거절해 진단까지 멈춘다.
export const authorSettingsFit = ({ assignDeadlineMs, runTokens }: AuthorSettings, adminTokens: number): boolean =>
  Number.isSafeInteger(assignDeadlineMs) && assignDeadlineMs > AUTHOR_DEADLINE_MIN_MS && Number.isSafeInteger(runTokens) && runTokens > 0 && Number.isSafeInteger(adminTokens + runTokens);

// 작성, 두 리뷰, 격리 읽기의 환경 값은 [기한, 예산] 둘이다. 둘 다 비면 null, 하나만 있으면 missing이다. minTokens보다 작은 예산은 예산의 이름으로 거절한다.
export function pairFromEnv<N extends string>(names: readonly [N, N], env: Readonly<Record<string, string | undefined>>, fits: (value: AuthorSettings) => boolean, minTokens = 1): { readonly ok: true; readonly value: AuthorSettings | null } | { readonly ok: false; readonly name: N; readonly problem: "missing" | "invalid" } {
  const raw = (name: N) => env[name] ?? "";
  if (names.every((name) => raw(name) === "")) return { ok: true, value: null };
  for (const name of names) if (raw(name) === "") return { ok: false, name, problem: "missing" };
  for (const name of names) if (!COUNT.test(raw(name))) return { ok: false, name, problem: "invalid" };
  const value: AuthorSettings = Object.freeze({ assignDeadlineMs: Number(raw(names[0])), runTokens: Number(raw(names[1])) });
  // 위의 꼴을 지난 예산은 다른 한도(같은 꼴)와 더해도 늘 맞으므로 fits가 가르는 것은 기한뿐이다. 실제 한도와의 합은 조립(boot.ts)이 본다.
  if (!fits(value)) return { ok: false, name: names[0], problem: "invalid" };
  return value.runTokens < minTokens ? { ok: false, name: names[1], problem: "invalid" } : { ok: true, value };
}

export const authorFromEnv = (env: Readonly<Record<string, string | undefined>>): AuthorEnv => pairFromEnv(AUTHOR_ENV, env, (value) => authorSettingsFit(value, 0));

// 실행 줄의 snapshot digest. 기준은 부탁의 글에 고정돼 있어 "snapshot 없음"의 표지 "olive-author/no-snapshot"의 SHA-256이다.
export const AUTHOR_SNAPSHOT_DIGEST = "ade79503879564ef84b5dac07a75c2ffdbfb31c331a9115c9bd34192058a389d";

// 진단까지 채운 정책에 작성의 실행 계획을 더한다. 관리자 입력 하나가 진단과 작성을 하나씩 맡길 수 있어 요청 한도에 작성 하나의 예산을 더한다.
// 진단은 입력마다 하나라 늘어난 몫을 쓰지 못한다. 경보의 한도는 그대로다: 경보에서는 작성을 맡기지 않는다.
export function withAuthor(base: AssignLoopPolicy, { assignDeadlineMs, runTokens }: AuthorSettings): AssignLoopPolicy {
  const plan: RunPlan = Object.freeze({ role: AUTHOR_ROLE, snapshotDigest: AUTHOR_SNAPSHOT_DIGEST, budgetLeft: runTokens, runDurationMs: assignDeadlineMs });
  const { admin, alert } = base.queue.requestBudget;
  return { ...base, plans: Object.freeze([...base.plans, plan]), queue: { ...base.queue, requestBudget: Object.freeze({ admin: admin + runTokens, alert }) } };
}

export const withAuthorPolicy = (base: ToolPolicyPort): ToolPolicyPort => ({
  judge: (role, purpose) => (role !== AUTHOR_ROLE ? base.judge(role, purpose) : purpose === AUTHOR_PURPOSE ? "allowed" : "purpose_not_allowed"),
});

type ReadBrief = (query: BriefReadInput) => BriefReadAnswer;
type OriginOf = (source: string) => Origin | undefined;
const UNKNOWN = { known: false } as const;

// 그 입력을 누가 시켰나. 장부의 접수 출처로만 정한다: 모델의 글이나 인용으로는 바뀌지 않는다. 입력이 없거나 모르는 출처면 undefined다.
export function originFor(ledger: Pick<Ledger, "listInputs">, originOf: OriginOf, owner: string): Origin | undefined {
  const inputs = ledger.listInputs();
  const entry = inputs.known ? inputs.value.find(({ requestId }) => requestId === owner) : undefined;
  return entry === undefined ? undefined : originOf(entry.source);
}

export function authorPort(ledger: Pick<Ledger, "listInputs" | "listRuns" | "slotHolds" | "changeRequestKey" | "finishedDiagnosis" | "inputSource">, read: ReadBrief, originOf: OriginOf, accounts: readonly AccountRef[]): Omit<ToolAuthorPort, "base"> {
  return {
    admit(owner) {
      const origin = originFor(ledger, originOf, owner);
      if (origin === undefined) return UNKNOWN;
      if (origin !== "admin") return { known: true, value: "origin_not_allowed" };
      return { known: true, value: selectAccount(AUTHOR_ROLE, accounts).kind === "fixed" ? "allowed" : "account_not_allowed" };
    },
    requestedKey: (owner) => ledger.changeRequestKey({ owner }),
    // 관리자의 말이나 경보가 맡겨 결과를 확정한 진단이고, 그 결과를 본체에 지금도 줄 수 있을 때다(결과를 주는 자리와 같은 범위: 거둠, 만료, 같은 세션의 잊음).
    linkable(diagnosisRef, now) {
      const diagnosis = ledger.finishedDiagnosis({ ref: diagnosisRef });
      if (!diagnosis.known) return UNKNOWN;
      if (diagnosis.value === null || originOf(diagnosis.value.source) === undefined) return { known: true, value: false };
      const source = ledger.inputSource({ requestId: diagnosis.value.owner, now, scope: "result" });
      return source.known ? { known: true, value: source.value !== null && !source.value.ended } : UNKNOWN;
    },
    stored({ owner, content }, now): Answer<AuthorRequest | "expired" | null> {
      const brief = read({ ref: content.sourceRef, owner, digest: content.inputDigest, now });
      if (brief.status === "unknown") return UNKNOWN;
      return { known: true, value: brief.status === "ok" ? readRequest(brief.bytes) : brief.status === "expired" ? "expired" : null };
    },
    busy: () => slotBusy(ledger),
  };
}

// 배정과 시작을 막는 것과 같은 셈이다(scheduler/queue.ts의 slotBlock). 묻는 작업 자신은 아직 시작 전이라 세지 않는다.
export function slotBusy(ledger: Pick<Ledger, "listRuns" | "slotHolds">): Answer<boolean> {
  const [runs, holds] = [ledger.listRuns(), ledger.slotHolds()];
  if (!runs.known || !holds.known) return UNKNOWN;
  return { known: true, value: runs.value.some(({ kind, state }) => kind === "worker" && !SLOT_FREE.includes(state)) || holds.value.some(({ kind, holdsSlot }) => kind === "worker" && holdsSlot) };
}

// 올리브 자신과 올리브를 지키는 저장소. 고칠 수 있는 목록(TARGETS)에 실수로 들어가도 여기서 막는다. GitHub는 이름의 대소문자를 가르지 않는다.
export const SELF_REPOSITORIES: readonly string[] = ["ukyi-app/homelab-bot", "ukyi-app/olive", "ukyi-app/homelab-app-template", "ukyi-app/homelab-bot-ops"];

// 작성 부탁의 배정 전 사실. 저장한 글을 다시 읽어 부탁의 꼴이 맞을 때만 앞 실행 밖의 칸을 채우고, 근거를 읽지 못한 칸은 비운다(고르기가 보류한다).
// - source_not_pinned: 커밋과 트리가 그 글 안에 있고 글의 digest가 장부의 줄과 같다.
// - external_code: 고칠 수 있는 목록의 저장소면 도는 코드는 표에 고정된 명령과 관리자의 저장소뿐이고, 네트워크 없는 샌드박스 안이다
//   (src/author/sandbox.md, claude.md). 목록에 바깥 사람이 쓰는 저장소를 더하면 이 근거가 거짓이 된다.
export function authorFactSource(ledger: DiagnosisFactLedger & Pick<Ledger, "listInputs">, read: ReadBrief, now: () => number, originOf: OriginOf): FactSource {
  return {
    facts: (item): PreAssignFacts => {
      const prior = priorRunFacts(ledger);
      if (prior === UNKNOWN_FACTS) return UNKNOWN_FACTS;
      const bytes = pinnedBrief({ role: AUTHOR_ROLE, purpose: AUTHOR_PURPOSE }, ledger, read, now, item);
      const request = bytes === null ? null : readRequest(bytes);
      if (request === null) return prior;
      const origin = originFor(ledger, originOf, item.owner);
      return Object.freeze({
        ...prior,
        role_purpose_not_allowed: false,
        source_not_pinned: false,
        self_repo_write: SELF_REPOSITORIES.includes(request.repository.toLowerCase()),
        ...(targetOf(request.repository) === null ? {} : { external_code: false }),
        ...(origin === undefined ? {} : { self_fix_basis_closed: origin !== "admin" }),
      });
    },
  };
}
