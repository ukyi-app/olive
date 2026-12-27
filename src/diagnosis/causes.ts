// 모델이 도구로 고르는 배제한 원인, 남은 원인, 첫 추정의 근거. 칸을 읽고 근거의 번호를 조회 기록과 맞춘다.
// 원인은 아래 목록에서만 고른다: 모델이 쓴 글을 받으면 비밀이나 로그의 글이 섞였는지 가려야 한다. 싣는 자리는 memo.ts가 정한다.
import { type ExcludedCause, gradeOf, type GradeClaim, readClaim, type Receipt, receiptsFrom, shows } from "./grade.ts";
import { CLAIM_LIMITS } from "./limits.ts";
import { CAUSES_TOOL_NAME } from "./relay-routes.ts";
import type { Family, QueryRecord } from "./shared.ts";

export const CAUSE_LABELS = { excluded: "배제", left: "남은 원인" } as const;

// 모델이 고르는 값과 메모에 보이는 글.
export const CAUSES = {
  node: "노드 문제",
  memory: "메모리 부족",
  cpu: "CPU 부족",
  storage: "디스크나 볼륨 문제",
  image: "이미지 문제",
  config: "설정 오류",
  permission: "권한이나 자격 문제",
  rollout: "최근 배포",
  dependency: "의존하는 서비스의 문제",
  network: "네트워크 문제",
  probe: "상태 확인(probe) 설정 문제",
  load: "부하 증가",
  app: "앱 자체의 오류",
} as const;
export type Cause = keyof typeof CAUSES;
const isCause = (value: unknown): value is Cause => typeof value === "string" && Object.hasOwn(CAUSES, value);

export interface Causes extends GradeClaim {
  readonly excluded: readonly (ExcludedCause & { readonly cause: Cause })[];
  readonly alternatives: readonly Cause[];
}

const refs = (maxItems: number, description: string) => ({ type: "array", maxItems, items: { type: "string", pattern: "^Q[0-9]{1,4}$" }, description });
const cause = { type: "string", enum: Object.keys(CAUSES) } as const;

// 칸은 GradeClaim과 같다.
export const CAUSES_TOOL = {
  name: CAUSES_TOOL_NAME,
  description: `조회가 끝나면 메모를 쓰기 전에 한 번 부른다. 조회가 아니다. 원인은 이 목록의 값으로만 고른다: ${Object.entries(CAUSES).map(([value, text]) => `${value}(${text})`).join(", ")}. 목록에 없는 원인은 여기에 넣지 말고 메모의 추정이나 다음에 쓴다. 번호는 이미 받은 조회의 답 끝에 있다.`,
  inputSchema: {
    type: "object",
    properties: {
      evidence: refs(CLAIM_LIMITS.evidence, "첫 추정을 뒷받침한 조회의 번호. 뒷받침한 조회가 없으면 빈 배열"),
      excluded: {
        type: "array",
        maxItems: CLAIM_LIMITS.excluded,
        description: "조회해 보고 아니라고 본 다른 원인. 실패했거나 0건인 조회로는 배제하지 않는다. 없으면 빈 배열",
        items: { type: "object", properties: { cause, refs: refs(CLAIM_LIMITS.excludedRefs, "그 조회의 번호") }, required: ["cause", "refs"], additionalProperties: false },
      },
      alternatives: { type: "array", maxItems: CLAIM_LIMITS.alternatives, items: cause, description: "아직 아니라고 하지 못한 다른 원인. 없으면 빈 배열" },
    },
    required: ["evidence", "excluded", "alternatives"],
    additionalProperties: false,
  },
} as const;

export const CAUSES_SHAPE = `evidence, excluded, alternatives가 모두 있어야 하고 저마다 최대 ${CLAIM_LIMITS.excluded}개다. 번호는 "Q1" 꼴의 배열이다`;

const only = (list: unknown, ok: (one: any) => boolean): unknown => (Array.isArray(list) ? list.filter(ok) : list);

// 칸의 꼴이 틀리면 null이다. 목록에 없는 원인과 answered가 아닌 번호를 댄 배제는 그 항목만, 근거에서는 그 번호만 뺀다. dropped는 뺀 수다.
export function causesFrom(value: unknown, answered: (ref: string) => boolean = () => true): { readonly causes: Causes; readonly dropped: number } | null {
  const given = (value ?? {}) as Record<string, unknown>;
  const claim = readClaim({ ...given, excluded: only(given.excluded, (one) => isCause(one?.cause)), alternatives: only(given.alternatives, isCause) }) as Causes | null;
  if (claim === null) return null;
  const causes = { ...claim, evidence: claim.evidence.filter(answered), excluded: claim.excluded.filter(({ refs }) => refs.every(answered)) };
  const size = (of: object) => Object.values(of).flat().length;
  return { causes, dropped: size(given) - size(causes) };
}

// 번호가 겹친 조회는 어느 쪽을 가리키는지 알 수 없어 뺀다. 연결기가 다시 뜨면 번호를 처음부터 매긴다.
// 건수를 모르는 로그 답은 0건으로 센다: 센 값이 0인 한 줄도 항목으로 오고, 파이프가 그 이름을 바꾸면 갈리지 않는다.
function numbered(queries: readonly QueryRecord[]): readonly { readonly family: Family; readonly receipt: Receipt }[] {
  const receipts = receiptsFrom(queries);
  return queries
    .map(({ family, counted }, at) => ({ family, receipt: family === "logs" && counted !== true ? { ...receipts[at]!, items: 0 } : receipts[at]! }))
    .filter(({ receipt: { id } }) => receipts.filter((other) => other.id === id).length === 1);
}

// 배제와 남은 원인은 넣지 않는다: 배제의 번호만 틀려도 모름이 되어, 근거가 맞는 추정에 알림이 붙는다.
export function isUnbacked({ evidence }: GradeClaim, queries: readonly QueryRecord[]): boolean {
  const { reasons } = gradeOf({ evidence, excluded: [], alternatives: [] }, numbered(queries).map(({ receipt }) => receipt));
  return reasons.includes("no_evidence") || reasons.includes("evidence_unseen");
}

// 댄 조회가 모두 이 실행에서 답을 받았고 하나는 무엇이든 본 배제만, 원인마다 실제로 본 자료의 종류와 함께 돌려준다. 0건은 이름을 잘못 쓴 조회에서도 온다.
// 남은 원인으로도 고른 것은 배제하지 않는다: 어느 쪽이 맞는지 모르면 덜 단정한다.
export function excludedFrom({ excluded, alternatives }: Causes, queries: readonly QueryRecord[]): ReadonlyMap<Cause, readonly Family[]> {
  const known = numbered(queries);
  const out = new Map<Cause, readonly Family[]>();
  for (const { cause, refs } of excluded) {
    const found = refs.map((ref) => known.find(({ receipt }) => receipt.id === ref));
    const families = found.flatMap((one) => (one !== undefined && shows(one.receipt) ? [one.family] : []));
    if (families.length > 0 && found.every((one) => one?.receipt.answered === true) && !alternatives.includes(cause)) out.set(cause, [...(out.get(cause) ?? []), ...families]);
  }
  return out;
}
