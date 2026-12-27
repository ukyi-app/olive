// 진단의 근거에 등급을 매기는 순수한 계산. 파일, 네트워크, 시계를 쓰지 않는다. 규칙의 표와 까닭은 grade.md에 있다.
// 나쁜 표시가 없다는 것은 좋다는 뜻이 아니다. 코드가 확인한 사실이 모두 있는 조회만 확실에 쓰이고, 모르는 칸은 모자란 칸으로 본다.
// 모델이 정하는 것은 어느 영수증을 어느 자리에 대는가뿐이다. 모델이 쓴 글은 있는지와 길이만 보고 뜻을 읽지 않는다.
import { withoutInvisible } from "../secret-scan/scan.ts";
import { CLAIM_LIMITS, CONTINUITY_GAP_MS } from "./limits.ts";
import { oneLine } from "./memo.ts";
import { finishedOf, kubeSourceOf } from "./relay-routes.ts";
import type { QueryRecord } from "./shared.ts";

export type Grade = "certain" | "plausible" | "unknown";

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

const KINDS = ["object_state", "event", "metric", "log"] as const;
// 기록을 처음 만든 쪽. 객체의 상태를 옮긴 지표(kube-state-metrics)는 지표로 물어도 kubernetes다.
const ORIGINS = ["kubernetes", "metrics", "logs"] as const;

export interface Source {
  readonly kind: (typeof KINDS)[number];
  readonly origin: (typeof ORIGINS)[number];
  // 무엇의 자료인가.
  readonly object: string;
}

export interface Span {
  readonly start: string;
  readonly end: string;
}

// 조회 하나를 확실에 쓰려면 코드가 확인해야 하는 사실. null은 모름이다. 모델이 질의에 적은 것을 옮겨 채우지 않는다.
export interface Checked {
  // 이 답에 든 실제 항목의 수. 질의가 지어낸 값(상수)은 항목이 아니다.
  readonly items: number | null;
  // 실제로 받은 자료의 첫 시각과 끝 시각. 중계가 조회한 바깥 창이나 지표를 계산한 시각이 아니고, 받은 것의 때를 모르면 null이다. 한 시점이면 두 값이 같다.
  readonly span: Span | null;
  readonly source: Source | null;
  // 앱과 사람이 쓴 글을 하나도 빼지 않았다.
  readonly fullText: boolean | null;
  // 잘리지 않았거나, 온전한 답이 올 때까지 이어 읽었다.
  readonly complete: boolean | null;
}

// 조회 하나의 영수증. 값은 모두 코드가 채운다.
export interface Receipt extends Checked {
  readonly id: string;
  // 답을 받았다. "대상 없음"도 답이다.
  readonly answered: boolean;
}

const rangeOf = (span: Span | null | undefined) => ({ start: Date.parse(span?.start ?? ""), end: Date.parse(span?.end ?? "") });

// 칸마다 무엇이어야 확인된 것인가. Checked에 칸을 더하면 여기에도 더해야 타입이 맞는다. grade.md의 표와 글까지 같다.
export const CHECKS: { readonly [K in keyof Checked]-?: { readonly means: string; readonly ok: (value: Checked[K] | undefined) => boolean } } = {
  items: { means: "실제 항목이 하나 이상 있었다", ok: (value) => Number.isSafeInteger(value) && value! > 0 },
  span: { means: "받은 자료의 첫 시각과 끝 시각을 안다", ok: (value) => rangeOf(value).start <= rangeOf(value).end },
  source: { means: "자료의 종류, 처음 만든 쪽, 대상을 안다", ok: (value) => KINDS.includes(value?.kind!) && ORIGINS.includes(value?.origin!) && typeof value?.object === "string" && value.object !== "" },
  fullText: { means: "뺀 글이 없다", ok: (value) => value === true },
  complete: { means: "잘리지 않았거나 온전한 답이 올 때까지 이어 읽었다", ok: (value) => value === true },
};

const confirmed = (receipt: Receipt): boolean => receipt.answered === true && (Object.keys(CHECKS) as (keyof Checked)[]).every((key) => (CHECKS[key].ok as (value: unknown) => boolean)(receipt[key]));

interface Facts {
  readonly claim: GradeClaim;
  readonly receipts: readonly Receipt[];
  readonly find: (ref: string) => Receipt | undefined;
  // 원인을 지지한다고 댄 영수증 가운데 무엇이든 봤을 수 있는 것.
  readonly support: readonly Receipt[];
  // 그 가운데 서로 독립인 둘.
  readonly pairs: readonly (readonly [Receipt, Receipt])[];
}

// 0건이라고 확인된 답만 뺀다. 몇 건인지 모르는 답은 그럴듯까지는 받친다.
const shows = (receipt: Receipt | undefined): receipt is Receipt => receipt?.answered === true && receipt.items !== 0;

function independent({ source: a }: Receipt, { source: b }: Receipt): boolean {
  if (a === null || b === null || !CHECKS.source.ok(a) || !CHECKS.source.ok(b)) return false;
  // 같은 사건을 옮긴 로그와 이벤트는 근거 하나다. 영수증만으로는 같은 사건인지 알 수 없어 늘 하나로 센다.
  const retold = [a, b].every(({ kind }) => kind === "log" || kind === "event");
  return a.kind !== b.kind && a.origin !== b.origin && !retold;
}

// 때를 모르는 것이 하나라도 있으면 이어진다고 하지 않는다.
function continuous(receipts: readonly Receipt[]): boolean {
  const spans = receipts.map(({ span }) => rangeOf(span)).sort((a, b) => a.start - b.start);
  if (!spans.every(({ start, end }) => start <= end)) return false;
  let reached = spans[0]?.end ?? 0;
  for (const { start, end } of spans) {
    if (start - reached > CONTINUITY_GAP_MS) return false;
    reached = Math.max(reached, end);
  }
  return true;
}

const citedIn = ({ claim }: Pick<Facts, "claim">) => [...claim.evidence, ...claim.excluded.flatMap(({ refs }) => refs)];

// grade.md의 표와 줄, 차례, 등급, 글이 같고, 그 표의 예를 시험이 그대로 돌린다(test/diagnosis/grade.test.ts).
// claim_invalid는 칸을 읽지 못한 것이라 gradeOf가 먼저 가른다.
export const RULES = [
  { reason: "claim_invalid", grade: "unknown", when: "칸이 빠졌거나, 모르는 칸이 있거나, 상한을 넘었거나, 글자나 숫자가 없는 글이 있다", hit: () => false },
  { reason: "no_evidence", grade: "unknown", when: "원인을 지지하는 근거를 하나도 대지 않았다", hit: ({ claim }) => claim.evidence.length === 0 },
  { reason: "ref_missing", grade: "unknown", when: "근거나 배제에 댄 참조 가운데 영수증에 없는 것이 있다", hit: (facts) => citedIn(facts).some((ref) => facts.find(ref) === undefined) },
  { reason: "evidence_unseen", grade: "unknown", when: "근거로 댄 조회가 모두 답을 받지 못했거나 0건이다", hit: ({ claim, support }) => claim.evidence.length > 0 && support.length === 0 },
  { reason: "fact_missing", grade: "plausible", when: "근거나 배제에 댄 조회 가운데 확인된 사실이 하나라도 모자란 것이 있다", hit: (facts) => !citedIn(facts).map(facts.find).every((receipt) => receipt !== undefined && confirmed(receipt)) },
  { reason: "single_source", grade: "plausible", when: "근거 가운데 서로 독립인 둘이 없다", hit: ({ pairs }) => pairs.length === 0 },
  {
    reason: "time_gap",
    grade: "plausible",
    when: "독립인 두 근거 가운데 때가 서로 이어지는 한 쌍이 없거나, 근거와 배제에 댄 조회 전체의 때가 이어지지 않는다",
    hit: (facts) => (facts.pairs.length > 0 && !facts.pairs.some(continuous)) || !continuous(citedIn(facts).map(facts.find).filter(shows)),
  },
  { reason: "no_exclusion", grade: "plausible", when: "배제한 원인이 없다", hit: ({ claim }) => claim.excluded.length === 0 },
  { reason: "exclusion_unseen", grade: "plausible", when: "배제한 원인 가운데 무엇이든 본 조회를 대지 않은 것이 있다", hit: ({ claim, find }) => claim.excluded.some(({ refs }) => !refs.map(find).some(shows)) },
  { reason: "alternatives_left", grade: "plausible", when: "배제하지 못한 원인이 남았다", hit: ({ claim }) => claim.alternatives.length > 0 },
  { reason: "answer_cut", grade: "plausible", when: "이 진단이 받은 답 가운데 끝까지 봤다고 확인되지 않은 것이 있다", hit: ({ receipts }) => receipts.some(({ answered, complete }) => answered && !CHECKS.complete.ok(complete)) },
  { reason: "text_withheld", grade: "plausible", when: "이 진단이 받은 답 가운데 글을 빼지 않았다고 확인되지 않은 것이 있다", hit: ({ receipts }) => receipts.some(({ answered, fullText }) => answered && !CHECKS.fullText.ok(fullText)) },
  { reason: "query_failed", grade: "plausible", when: "이 진단의 조회 가운데 답을 받지 못했거나 상한에 닿아 묻지 못한 것이 있다", hit: ({ receipts }) => receipts.some(({ answered }) => answered !== true) },
] as const satisfies readonly { readonly reason: string; readonly grade: Exclude<Grade, "certain">; readonly when: string; readonly hit: (facts: Facts) => boolean }[];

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
  const support = claim.evidence.map(find).filter(shows);
  const pairs = support.flatMap((a) => support.filter((b) => independent(a, b)).map((b) => [a, b] as const));
  const facts: Facts = { claim, receipts, find, support, pairs };
  for (const grade of ["unknown", "plausible"] as const) {
    const reasons = RULES.filter((rule) => rule.grade === grade && rule.hit(facts)).map(({ reason }) => reason);
    if (reasons.length > 0) return { grade, reasons };
  }
  return { grade: "certain", reasons: [] };
}

// 정리한 뒤 글자나 숫자가 하나는 남아야 글이다. 빈칸으로 보이는 기호(U+2800 따위)는 글자가 아니라 여기서 걸린다.
// 한글 채움(U+3164 따위)은 유니코드에서 글자라 정리가 먼저 빼야 한다. 이집트 상형문자의 빈칸 둘은 글자인데 정리도 빼지 않는다.
const LETTER = /(?![\u{13441}\u{13442}])[\p{L}\p{N}]/u;
const isText = (value: unknown, max: number): value is string => typeof value === "string" && LETTER.test(oneLine(withoutInvisible(value))) && [...value].length <= max;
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

// 조회 기록에 연결기가 더해야 할 칸. checked는 중계의 답에서 코드가 읽은 것만 담는다. 없으면 모름이다.
// id는 기록을 쓰는 쪽이 붙여야 한다: 읽는 쪽은 깨진 줄을 버리므로 줄 번호로 매기면 뒤의 참조가 다른 조회를 가리킨다.
export type GradedQuery = QueryRecord & { readonly id: string; readonly checked?: Partial<Pick<Checked, "items" | "span" | "source" | "fullText">> };

const kubeSource = (target: string): Source | null => {
  const found = kubeSourceOf(target);
  return found === null ? null : { kind: found.kind, origin: "kubernetes", object: found.path };
};

// 연결기의 조회 기록을 영수증으로 옮긴다. 기록에 없는 것은 지어내지 않고 모르는 것으로 둔다.
// 기록의 window는 쓰지 않는다: 물은 창이지 받은 자료의 때가 아니다. 로그 질의의 _time은 창을 더 좁히고, 지표의 offset이나 [..]는 창 밖을 읽는다.
export function receiptsFrom(queries: readonly GradedQuery[]): Receipt[] {
  const finished = finishedOf(queries);
  return queries.map((query) => {
    const { id, family, target, outcome, empty, withheld, checked } = query;
    const absent = outcome === "absent";
    return {
      id,
      answered: absent || outcome === "ok" || outcome === "partial",
      items: absent || empty === true ? 0 : (checked?.items ?? null),
      span: checked?.span ?? null,
      // 로그와 지표의 질의는 모델의 글이라 무엇의 자료인지 말해 주지 않는다.
      source: family === "kube" ? kubeSource(target) : (checked?.source ?? null),
      fullText: withheld === true ? false : (checked?.fullText ?? null),
      complete: absent || finished.has(query),
    };
  });
}
