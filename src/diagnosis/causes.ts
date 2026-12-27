// 모델이 도구로 넘기는 배제한 원인, 남은 원인, 첫 추정의 근거. 칸을 읽고 근거의 번호를 조회 기록과 맞춘다.
// 메모의 글에서는 읽지 않는다: 자유로운 글에서는 어느 줄이 어느 원인의 것인지 가릴 수 없다. 비밀 검사와 싣는 자리는 memo.ts가 정한다.
import { gradeOf, type GradeClaim, readClaim, type Receipt, receiptsFrom, shows } from "./grade.ts";
import { CLAIM_LIMITS } from "./limits.ts";
import { oneLine } from "./memo.ts";
import { CAUSES_TOOL_NAME } from "./relay-routes.ts";
import type { Family, QueryRecord } from "./shared.ts";
import { withoutInvisible } from "../secret-scan/scan.ts";

export const CAUSE_LABELS = { excluded: "배제", left: "남은 원인" } as const;

const REF = "^Q[0-9]{1,4}$";
const refs = (maxItems: number, description: string) => ({ type: "array", maxItems, items: { type: "string", pattern: REF }, description });
const cause = { type: "string", maxLength: CLAIM_LIMITS.textChars } as const;

// 칸은 GradeClaim과 같다.
export const CAUSES_TOOL = {
  name: CAUSES_TOOL_NAME,
  description: `조회가 끝나면 메모를 쓰기 전에 한 번 부른다. 조회가 아니다. 원인은 한 줄에 ${CLAIM_LIMITS.textChars}자까지 쓰고, 그 글에는 조회 번호를 쓰지 않는다. 번호는 조회의 답 끝에 있다.`,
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

export const CAUSES_SHAPE = `evidence, excluded, alternatives가 모두 있어야 하고 저마다 최대 ${CLAIM_LIMITS.excluded}개다. 원인은 번호 없는 한 줄 ${CLAIM_LIMITS.textChars}자까지, 번호는 "Q1" 꼴의 배열이다`;

const LINE_BREAK = /[\n\v\f\r\u0085\u2028\u2029]/;
// 글에 번호가 있으면 배열의 번호와 어긋난 조회를 가리킬 수 있다.
const NUMBERED = /(?<![A-Za-z0-9_-])Q\d/i;

// 꼴이 하나라도 틀리면 null이다. 일부만 받으면 빠진 배제나 대안이 없는 것으로 읽힌다.
export function causesFrom(value: unknown): GradeClaim | null {
  const claim = readClaim(value);
  if (claim === null) return null;
  const texts = [...claim.excluded.map(({ cause }) => cause), ...claim.alternatives];
  const cited = [...claim.evidence, ...claim.excluded.flatMap(({ refs }) => refs)];
  if (texts.some((text) => LINE_BREAK.test(text) || NUMBERED.test(withoutInvisible(text))) || !cited.every((ref) => new RegExp(REF).test(ref))) return null;
  const tidy = (text: string) => oneLine(withoutInvisible(text));
  return { evidence: claim.evidence, excluded: claim.excluded.map(({ cause, refs }) => ({ cause: tidy(cause), refs })), alternatives: claim.alternatives.map(tidy) };
}

// "없음"을 원인으로 실으면 확인하지 않은 "다른 원인은 없다"로 읽힌다.
export const isNone = (text: string): boolean => /^(?:해당\s*)?없(?:음|다|습니다)\.?$/.test(text.trim());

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

export interface Excluded {
  readonly cause: string;
  // 이 원인을 배제할 때 실제로 무엇이든 본 자료의 종류.
  readonly families: readonly Family[];
}

// 댄 조회가 모두 이 실행에서 답을 받았고 하나는 무엇이든 본 배제만 남긴다. 0건은 이름을 잘못 쓴 조회에서도 온다.
export function excludedFrom({ excluded }: GradeClaim, queries: readonly QueryRecord[]): Excluded[] {
  const known = numbered(queries);
  return excluded.flatMap(({ cause, refs }) => {
    const found = refs.map((ref) => known.find(({ receipt }) => receipt.id === ref));
    if (isNone(cause) || !found.every((one) => one?.receipt.answered === true)) return [];
    const families = found.flatMap((one) => (one !== undefined && shows(one.receipt) ? [one.family] : []));
    return families.length === 0 ? [] : [{ cause, families }];
  });
}
