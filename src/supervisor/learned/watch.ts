// 배운 문장의 기록 줄. homelab의 platform/observability/stack/vector/vector.yaml이 글자로 읽어 지표 olive_supervisor_learned_notes{state}와
// olive_supervisor_learned_count{event}로 바꾸므로, 칸의 이름과 차례는 그 변환과 함께 바꾼다. 문장, 번호, 경로는 싣지 않는다.
import type { Ledger } from "../../ledger/index.ts";
import type { LearnedPorts } from "./types.ts";

// 일이 있을 때만 내는 줄의 지표는 바깥에서 곧 사라져, 정리 때마다 장부에서 센 수를 낸다. 읽지 못했으면 내지 않는다: 지어낸 0과 가를 수 없다.
export function noteLearned(ledger: Pick<Ledger, "peekLearnedCounts">, log: LearnedPorts["log"], now: number): void {
  const read = ledger.peekLearnedCounts({ now });
  if (!read.known) return;
  const { waiting, merged, saved, corrected, recorrected, dropped, mergedEver } = read.value;
  log("learned_notes", { waiting, merged, saved, corrected, recorrected, dropped, merged_ever: mergedEver });
}
