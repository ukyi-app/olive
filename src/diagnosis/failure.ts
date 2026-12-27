// 모델이 답하지 못한 까닭을 결과의 항목 하나로 나르는 꼴. 역할이 쓰고(memo.ts) 감독이 읽는다. 싣는 것은 판정(judge.ts)의 이름과 풀리는 시각뿐이다.
// 결과의 다른 글은 모델이 쓴 것일 수 있다. 메모가 싣는 모델의 글은 늘 다른 이름표 뒤에 붙으므로 이 이름표로 시작하지 못한다.
import type { Result } from "../contract/v1/index.ts";
import { type Cause, isTime, RULES, type Verdict } from "../supervisor/accounts/judge.ts";

type Item = Result["items"][number];

export const FAILURE_LABEL = "모델 실패";
const LABEL = `${FAILURE_LABEL}: `;
const UNKNOWN_TIME = "-";
const CAUSES = Object.keys(RULES) as Cause[];
const isFailure = ({ text }: Item): boolean => text.startsWith(LABEL);

// 실패가 아닌 판정이면 null.
export function failureItem({ cause, opensAt }: Pick<Verdict, "cause" | "opensAt">): Item | null {
  return RULES[cause].kind === "none" ? null : { kind: "risk", text: `${LABEL}${cause} ${opensAt ?? UNKNOWN_TIME}` };
}

// 이름표가 붙은 항목이 정확히 하나이고 failureItem이 쓰는 글과 글자까지 같을 때만 그 판정이다. 그 밖은 모두 null이다.
// 역할 칸은 결과를 쓴 쪽의 주장이다. 그 실행이 정말 진단인지는 부르는 쪽이 실행의 기록으로 확인한다.
export function failureOf({ role, items }: Pick<Result, "role" | "items">): Verdict | null {
  const [found, ...others] = role === "diagnosis" ? items.filter(isFailure) : [];
  if (found === undefined || others.length > 0) return null;
  const [name, time] = found.text.slice(LABEL.length).split(" ");
  const cause = CAUSES.find((known) => known === name);
  if (cause === undefined) return null;
  const opensAt = time === UNKNOWN_TIME ? null : Number(time);
  if (opensAt !== null && !isTime(opensAt)) return null;
  const written = failureItem({ cause, opensAt });
  return written?.kind === found.kind && written.text === found.text ? { cause, ...RULES[cause], opensAt } : null;
}

// 사람과 본체에 보일 결과. 읽지 못하는 꼴이어도 이름표가 붙었으면 뺀다: 역할의 이미지가 더 새것이면 모르는 이름이 온다.
export function withoutFailure(result: Result): Result {
  return result.role === "diagnosis" && result.items.some(isFailure) ? { ...result, items: result.items.filter((item) => !isFailure(item)) } : result;
}
