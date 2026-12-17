// 앞 실행의 본체 쪽 세션 폴더 지우기(D-264의 본체 쪽). 본체 init이 자격을 받아 지금 실행 이름을 안 뒤, 그 실행의 폴더를 만들기 전에 한 번 부른다.
// 판단은 제어 쪽과 같은 규칙 하나(src/session/sweep.ts의 sweepRoot)를 쓴다. 본체 쪽만의 기준은 하나다: 본체 init은 세대를 모르므로 지금 실행
// (자격 소켓이 있던 실행 폴더 이름)을 남기고 나머지를 앞 실행의 것으로 본다. 한 본체 컨테이너에는 본체 init이 하나이고 그 실행은 하나다.
// 실패해도 본체 init은 로그만 남기고 이어 간다(init.ts). 이 뿌리에 쓰는 것은 본체 uid뿐이고, 부를 때는 Claude를 띄우기 전이다.
import { type RootSweepResult, sweepRoot } from "../session/sweep.ts";

export type { SweepRefusal } from "../session/sweep.ts";
export type SweepResult = RootSweepResult;

export function sweepEarlierRuns(root: string, current: string): Promise<SweepResult> {
  return sweepRoot(root, current);
}
