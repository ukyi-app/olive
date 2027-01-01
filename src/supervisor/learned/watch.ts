// 배운 문장의 기록 줄. 바깥이 이 줄을 지표로 바꾼다: learned_notes는 olive_learned_notes{state}, learned_count는 olive_learned_total{event}다. 줄의 꼴은 바깥의 변환이
// 글자로 읽으므로 칸의 이름을 바꾸려면 그 변환과 함께 바꾼다. 문장, 번호, 경로는 싣지 않는다.
import { type Ledger, stateOf } from "../../ledger/index.ts";
import type { LearnedPorts } from "./types.ts";

// 하나의 저장이 여럿을 낼 수 있다: 바로잡으며 저장하면 saved와 corrected이고, 바로잡은 것이 배운 문장이면 recorrected도다.
export type LearnEvent = "saved" | "corrected" | "recorrected" | "dropped" | "merged";
export const countLearned = (log: LearnedPorts["log"], ...events: readonly LearnEvent[]): void => {
  for (const event of events) log("learned_count", { event });
};

// 지금 쓰는 줄의 수. 없어도 0을 낸다: 줄이 사라지면 마지막 수가 남아 보인다. 읽지 못했으면 내지 않는다: 지어낸 0과 가를 수 없다.
export function noteLearned(ledger: Pick<Ledger, "peekLearned">, log: LearnedPorts["log"], now: number): void {
  const read = ledger.peekLearned({ now });
  if (!read.known) return;
  const states = read.value.entries.map((entry) => stateOf(entry, now));
  const count = (state: "waiting" | "merged"): number => states.filter((each) => each === state).length;
  log("learned_notes", { waiting: count("waiting"), merged: count("merged") });
}
