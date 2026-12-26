// 진단의 근거에 등급을 매기는 순수한 계산. 파일, 네트워크, 시계를 쓰지 않는다. 규칙의 표와 까닭은 grade.md에 있다.
// 모델이 정하는 것은 어느 영수증을 어느 자리에 대는가뿐이다. 모델이 쓴 글은 있는지와 길이만 보고 뜻을 읽지 않는다.
import type { QueryRecord } from "./shared.ts";

export type Grade = "certain" | "plausible" | "unknown";

// 상한을 넘은 칸은 잘라 읽지 않는다: 잘린 뒤의 참조나 대안이 없는 것으로 읽혀 등급이 올라간다.
export const CLAIM_LIMITS = { evidence: 3, excluded: 3, excludedRefs: 3, alternatives: 3, refChars: 16, textChars: 200 } as const;

// 조회한 때가 이보다 벌어지면 같은 때의 일로 잇지 않는다. 장애 앞뒤로 먼저 읽는 로그의 폭(한쪽 10분)과 같다.
export const CONTINUITY_GAP_MS = 10 * 60_000;

// 모델이 채우는 칸. 등급이나 확신을 적는 칸은 없고, 모르는 칸이 있으면 통째로 거절한다.
export interface GradeClaim {
  // 원인을 지지하는 영수증의 ID.
  readonly evidence: readonly string[];
  readonly excluded: readonly ExcludedCause[];
  // 배제하지 못한 다른 원인.
  readonly alternatives: readonly string[];
}

export interface ExcludedCause {
  readonly cause: string;
  // 무엇을 보고 배제했는가. 비어 있으면 배제한 것으로 치지 않는다.
  readonly refs: readonly string[];
}

export type ReceiptKind = "object_state" | "event" | "metric" | "log";
// 기록을 처음 만든 쪽. 객체의 상태를 옮긴 지표(kube-state-metrics)는 지표로 물어도 kubernetes다.
export type ReceiptOrigin = "kubernetes" | "metrics" | "logs";

// 조회 하나의 영수증. 값은 모두 코드가 채운다.
export interface Receipt {
  readonly id: string;
  readonly kind: ReceiptKind;
  // null: 어디서 온 값인지 모른다. 독립 근거로 세지 않는다.
  readonly origin: ReceiptOrigin | null;
  // 답이 말하는 때. 한 시점이면 두 값이 같다. null: 모른다.
  readonly span: { readonly start: string; readonly end: string } | null;
  // cut: 일부만 봤다. nothing: 답은 왔지만 0건이거나 대상이 없다. failed: 보지 못했다.
  readonly outcome: "seen" | "cut" | "nothing" | "failed";
  // 앱과 사람이 쓴 글을 빼고 온 답이다.
  readonly withheld: boolean;
}

interface Facts {
  readonly claim: GradeClaim;
  readonly receipts: readonly Receipt[];
  readonly find: (ref: string) => Receipt | undefined;
  // 원인을 지지한다고 댄 영수증 가운데 무엇이든 본 것.
  readonly support: readonly Receipt[];
}

const shows = (receipt: Receipt | undefined): receipt is Receipt => receipt?.outcome === "seen" || receipt?.outcome === "cut";

// 같은 사건을 옮긴 로그와 이벤트는 근거 하나다. 영수증만으로는 같은 사건인지 알 수 없어 늘 하나로 센다.
const retold = (a: Receipt, b: Receipt) => [a, b].every(({ kind }) => kind === "log" || kind === "event");
const independent = (a: Receipt, b: Receipt) => a.kind !== b.kind && a.origin !== null && b.origin !== null && a.origin !== b.origin && !retold(a, b);

// 때를 모르는 것이 하나라도 있으면 이어진다고 하지 않는다.
function continuous(receipts: readonly Receipt[]): boolean {
  const spans = receipts.map(({ span }) => (span === null ? { start: Number.NaN, end: Number.NaN } : { start: Date.parse(span.start), end: Date.parse(span.end) })).sort((a, b) => a.start - b.start);
  if (!spans.every(({ start, end }) => start <= end)) return false;
  let reached = spans[0]?.end ?? 0;
  for (const { start, end } of spans) {
    if (start - reached > CONTINUITY_GAP_MS) return false;
    reached = Math.max(reached, end);
  }
  return true;
}

const citedIn = ({ claim }: Facts) => [...claim.evidence, ...claim.excluded.flatMap(({ refs }) => refs)];

// grade.md의 표와 줄, 차례, 등급이 같다(test/diagnosis/grade.test.ts가 견준다). claim_invalid는 칸을 읽지 못한 것이라 gradeOf가 먼저 가른다.
export const RULES = [
  { reason: "claim_invalid", grade: "unknown", hit: () => false },
  { reason: "no_evidence", grade: "unknown", hit: ({ claim }) => claim.evidence.length === 0 },
  { reason: "ref_missing", grade: "unknown", hit: (facts) => citedIn(facts).some((ref) => facts.find(ref) === undefined) },
  { reason: "evidence_unseen", grade: "unknown", hit: ({ claim, support }) => claim.evidence.length > 0 && support.length === 0 },
  { reason: "single_source", grade: "plausible", hit: ({ support }) => !support.some((a) => support.some((b) => independent(a, b))) },
  { reason: "time_gap", grade: "plausible", hit: (facts) => !continuous(citedIn(facts).map(facts.find).filter(shows)) },
  { reason: "no_exclusion", grade: "plausible", hit: ({ claim }) => claim.excluded.length === 0 },
  { reason: "exclusion_unseen", grade: "plausible", hit: ({ claim, find }) => claim.excluded.some(({ refs }) => !refs.map(find).some(shows)) },
  { reason: "alternatives_left", grade: "plausible", hit: ({ claim }) => claim.alternatives.length > 0 },
  { reason: "answer_cut", grade: "plausible", hit: ({ receipts }) => receipts.some(({ outcome }) => outcome === "cut") },
  { reason: "text_withheld", grade: "plausible", hit: ({ receipts }) => receipts.some(({ withheld }) => withheld) },
  { reason: "query_failed", grade: "plausible", hit: ({ receipts }) => receipts.some(({ outcome }) => outcome === "failed") },
] as const satisfies readonly { readonly reason: string; readonly grade: Exclude<Grade, "certain">; readonly hit: (facts: Facts) => boolean }[];

export type GradeReason = (typeof RULES)[number]["reason"];

export interface Graded {
  readonly grade: Grade;
  // 이 등급에 머문 까닭 전부. 확실이면 비어 있다.
  readonly reasons: readonly GradeReason[];
}

// receipts는 이 진단의 조회 전부다. 근거로 댄 것만 주면 모델이 잘린 답이나 실패한 조회를 빼고 대어 등급을 올릴 수 있다.
export function gradeOf(claim: GradeClaim | null, receipts: readonly Receipt[]): Graded {
  if (claim === null) return { grade: "unknown", reasons: ["claim_invalid"] };
  const byId = new Map(receipts.map((receipt) => [receipt.id, receipt]));
  const find = (ref: string) => byId.get(ref);
  const facts: Facts = { claim, receipts, find, support: claim.evidence.map(find).filter(shows) };
  for (const grade of ["unknown", "plausible"] as const) {
    const reasons = RULES.filter((rule) => rule.grade === grade && rule.hit(facts)).map(({ reason }) => reason);
    if (reasons.length > 0) return { grade, reasons };
  }
  return { grade: "certain", reasons: [] };
}

const isText = (value: unknown, max: number): value is string => typeof value === "string" && value.trim() !== "" && [...value].length <= max;
const isList = <T>(value: unknown, max: number, item: (one: unknown) => one is T): value is T[] => Array.isArray(value) && value.length <= max && value.every(item);
const hasOnly = (value: unknown, keys: readonly string[]): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

const isRef = (value: unknown): value is string => isText(value, CLAIM_LIMITS.refChars);
const isCause = (value: unknown): value is string => isText(value, CLAIM_LIMITS.textChars);
const isExcluded = (value: unknown): value is ExcludedCause => hasOnly(value, ["cause", "refs"]) && isCause(value.cause) && isList(value.refs, CLAIM_LIMITS.excludedRefs, isRef);

// 모델이 낸 값을 읽는다. 칸이 빠지거나 더 있거나 상한을 넘으면 null이다.
export function readClaim(value: unknown): GradeClaim | null {
  if (!hasOnly(value, ["evidence", "excluded", "alternatives"])) return null;
  const { evidence, excluded, alternatives } = value;
  if (!isList(evidence, CLAIM_LIMITS.evidence, isRef) || !isList(excluded, CLAIM_LIMITS.excluded, isExcluded) || !isList(alternatives, CLAIM_LIMITS.alternatives, isCause)) return null;
  return { evidence, excluded, alternatives };
}

// 경로의 리소스 이름. 네임스페이스의 이름이 events일 수 있어 자리로 찾는다.
function resourceOf(target: string): string | undefined {
  const [root, ...rest] = target.split(" ")[0]!.split("/").slice(1);
  const parts = rest.slice(root === "apis" ? 2 : 1);
  return parts[0] === "namespaces" && parts.length > 2 ? parts[2] : parts[0];
}

// 연결기의 조회 기록을 영수증으로 옮긴다. 기록에 없는 것은 지어내지 않고 모르는 것으로 둔다.
// id는 기록을 쓰는 쪽이 붙여야 한다: 읽는 쪽은 깨진 줄을 버리므로 줄 번호로 매기면 뒤의 참조가 다른 조회를 가리킨다.
export function receiptsFrom(queries: readonly (QueryRecord & { readonly id: string })[]): Receipt[] {
  const answered = queries.filter(({ outcome }) => outcome !== "failed" && outcome !== "refused");
  // 이어 읽은 쪽은 다 본 것이다. memo.ts의 unseenFrom과 같은 규칙이고 시험이 둘을 견준다.
  const continued = new Set(answered.map(({ cursor }) => cursor));
  const outcomeOf = ({ outcome, empty, next }: QueryRecord): Receipt["outcome"] => {
    if (outcome === "failed" || outcome === "refused") return "failed";
    if (outcome === "absent" || empty) return "nothing";
    return outcome === "partial" && (next === null || !continued.has(next)) ? "cut" : "seen";
  };
  return queries.map((query) => ({
    id: query.id,
    ...(query.family === "kube"
      ? { kind: resourceOf(query.target) === "events" ? ("event" as const) : ("object_state" as const), origin: "kubernetes" as const }
      : query.family === "logs"
        ? { kind: "log" as const, origin: "logs" as const }
        : // 지표가 객체의 상태를 옮긴 것인지는 질의를 풀어야 안다. 기록에는 그 답이 없다.
          { kind: "metric" as const, origin: null }),
    span: query.window,
    outcome: outcomeOf(query),
    withheld: query.withheld === true,
  }));
}
