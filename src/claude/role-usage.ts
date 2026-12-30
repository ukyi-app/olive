// 작성과 리뷰가 감독에만 보내는 수다. 영수증과 지적에 자리를 먼저 주고, 계약의 상한에 닿으면 수를 뺀다.
import { canonicalJson, limits, type Result } from "../contract/v1/index.ts";
import { scanText } from "../secret-scan/scan.ts";

export interface RoleUsage {
  readonly used: number | null;
  readonly responses: number | null;
  readonly output: number | null;
}

export type OnUsage = (usage: RoleUsage | null) => void;

export const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

export function sumCounts(...parts: unknown[]): number | null {
  if (!parts.every(isCount)) return null;
  const sum = parts.reduce((total, part) => total + part, 0);
  return isCount(sum) ? sum : null;
}

const LABEL = "역할 사용량: ";
const hidden = ({ text }: Result["items"][number]) => text.startsWith(LABEL);
const carriesUsage = ({ role }: Result) => role === "code_author" || role === "pr_review";
const written = ({ used, responses, output }: RoleUsage) => LABEL + [used, responses, output].map((n) => n ?? "-").join(" ");

export function withRoleUsage(result: Result, usage: RoleUsage | null): Result {
  if (!carriesUsage(result) || usage === null || result.items.length >= limits.RESULT_MAX_ITEMS || result.items.some(hidden)) return result;
  const carried: Result = { ...result, items: [...result.items, { kind: "finding", text: written(usage) }] };
  // 감독은 항목을 줄바꿈으로 이어서 비밀을 찾는다. 앞 글이 `--token` 처럼 끝나면 이 항목이 그 값으로 읽혀 결과 전체가 막히므로 수를 버린다.
  if (scanText([carried.summary, ...carried.items.map(({ text }) => text)].join("\n")).verdict !== "clean") return result;
  return Buffer.byteLength(canonicalJson(carried)) > limits.RESULT_MAX_BYTES ? result : carried;
}

// 글을 로그에 옮기지 않는다. 수로 읽어 다시 쓴 항목과 글자까지 맞아야 한다.
export function roleUsageOf(result: Result): RoleUsage | null {
  if (!carriesUsage(result)) return null;
  const [item, ...others] = result.items.filter(hidden);
  if (item?.kind !== "finding" || others.length > 0) return null;
  const fields = item.text.slice(LABEL.length).split(" ").map((field) => field === "-" ? null : Number(field));
  if (fields.length !== 3 || fields.some((n) => n !== null && !isCount(n))) return null;
  const [used, responses, output] = fields;
  const usage = { used, responses, output };
  return written(usage) === item.text ? usage : null;
}

// 역할의 판이 달라 수를 읽지 못해도 이름표가 붙었으면 뺀다.
export function withoutRoleUsage(result: Result): Result {
  return carriesUsage(result) && result.items.some(hidden) ? { ...result, items: result.items.filter((item) => !hidden(item)) } : result;
}
