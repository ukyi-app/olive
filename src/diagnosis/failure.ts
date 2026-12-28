// 감독만 읽는 것을 결과의 항목으로 나르는 꼴: 모델이 답하지 못한 까닭과, 센 토큰(사용량). 역할이 쓰고(memo.ts, run.ts) 감독이 읽는다.
// 싣는 것은 판정(judge.ts)의 이름과 풀리는 시각, 수와 멈춘 까닭의 닫힌 이름뿐이다.
// 결과의 다른 글은 모델이 쓴 것일 수 있다. 메모가 싣는 모델의 글은 늘 다른 이름표 뒤에 붙으므로 이 이름표로 시작하지 못한다.
import { canonicalJson, limits as contract, type Result } from "../contract/v1/index.ts";
import { type Cause, isTime, RULES, type Verdict } from "../supervisor/accounts/judge.ts";
import { type Stop, STOPS } from "./limits.ts";

type Item = Result["items"][number];

const LABEL = "모델 실패: ";
const UNKNOWN = "-";
const CAUSES = Object.keys(RULES) as Cause[];
// 사용량이 실패와 이름표를 함께 쓰는 까닭: 사용량을 모르는 판의 감독도 이 이름표의 항목은 본체에 내주기 전에 뺀다. 새 이름표나 새 칸이면 그런 감독이
// 관리자의 답에 옮기거나 결과를 거절한다.
const USAGE = `${LABEL}사용량 `;
const isHidden = ({ text }: Item): boolean => text.startsWith(LABEL);
const isUsage = ({ text }: Item): boolean => text.startsWith(USAGE);
export const isFailure = (item: Item): boolean => isHidden(item) && !isUsage(item);

// 실패가 아닌 판정이면 null.
export function failureItem({ cause, opensAt }: Pick<Verdict, "cause" | "opensAt">): Item | null {
  return RULES[cause].kind === "none" ? null : { kind: "risk", text: `${LABEL}${cause} ${opensAt ?? UNKNOWN}` };
}

// 이름표가 붙은 항목이 정확히 하나이고 failureItem이 쓰는 글과 글자까지 같을 때만 그 판정이다. 그 밖은 모두 null이다.
// 역할 칸은 결과를 쓴 쪽의 주장이다. 그 실행이 정말 진단인지는 부르는 쪽이 실행의 기록으로 확인한다.
export function failureOf({ role, items }: Pick<Result, "role" | "items">): Verdict | null {
  const [found, ...others] = role === "diagnosis" ? items.filter(isFailure) : [];
  if (found === undefined || others.length > 0) return null;
  const [name, time] = found.text.slice(LABEL.length).split(" ");
  const cause = CAUSES.find((known) => known === name);
  if (cause === undefined) return null;
  const opensAt = time === UNKNOWN ? null : Number(time);
  if (opensAt !== null && !isTime(opensAt)) return null;
  const written = failureItem({ cause, opensAt });
  return written?.kind === found.kind && written.text === found.text ? { cause, ...RULES[cause], opensAt } : null;
}

// 사람과 본체에 보일 결과. 읽지 못하는 꼴이어도 이름표가 붙었으면 뺀다: 역할의 이미지가 더 새것이면 모르는 이름이 온다.
export function withoutFailure(result: Result): Result {
  return result.role === "diagnosis" && result.items.some(isHidden) ? { ...result, items: result.items.filter((item) => !isHidden(item)) } : result;
}

// 진단 한 번이 쓴 것. 세지 못한 수는 0이 아니라 null이다.
export interface Usage {
  // 응답마다의 입력, 캐시 쓰기, 캐시 읽기, 출력을 모두 더한 값(limits.ts의 tokens와 견주는 값).
  readonly used: number | null;
  readonly responses: number | null;
  readonly output: number | null;
  readonly queries: number | null;
  readonly stop: Stop | null;
}

const NO_STOP = "none";
const isCount = (value: number): boolean => Number.isSafeInteger(value) && value >= 0;
// 수에 토큰이라는 이름을 붙이지 않는다: 비밀 검사가 이름 뒤의 수를 자격으로 보고 가린다.
const usageItem = ({ used, responses, output, queries, stop }: Usage): Item => ({ kind: "finding", text: USAGE + [...[used, responses, output, queries].map((value) => value ?? UNKNOWN), stop ?? NO_STOP].join(" ") });

// 결과의 끝에 사용량을 더한다. 메모의 글은 바꾸지 않는다: 자리나 크기가 모자라면 더하지 않는다.
// 실패 항목이 있어도 더하지 않는다. 사용량을 모르는 판의 감독은 이 이름표가 둘이면 실패를 읽지 못해, 막힌 계정을 막힌 것으로 적지 않는다.
export function withUsage(result: Result, usage: Usage): Result {
  if (result.items.some(isHidden) || result.items.length >= contract.RESULT_MAX_ITEMS) return result;
  const carried = { ...result, items: [...result.items, usageItem(usage)] };
  return Buffer.byteLength(canonicalJson(carried)) > contract.RESULT_MAX_BYTES ? result : carried;
}

// 사용량 항목이 정확히 하나이고 usageItem이 쓰는 글과 글자까지 같을 때만 그 값이다. 그 밖은 모두 null이다.
export function usageOf({ role, items }: Pick<Result, "role" | "items">): Usage | null {
  const [found, ...others] = role === "diagnosis" ? items.filter(isUsage) : [];
  if (found === undefined || others.length > 0) return null;
  const fields = found.text.slice(USAGE.length).split(" ");
  const [used, responses, output, queries] = fields.map((field) => (field === UNKNOWN ? null : Number(field)));
  const stop = STOPS.find((known) => known === fields[4]) ?? null;
  const counts = [used, responses, output, queries];
  if (counts.some((value) => value === undefined || (value !== null && !isCount(value)))) return null;
  const usage = { used, responses, output, queries, stop } as Usage;
  const written = usageItem(usage);
  return written.kind === found.kind && written.text === found.text ? usage : null;
}
