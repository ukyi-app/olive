// test/run.ts가 나란히 띄우는 bun test 프로세스(갈래)마다의 파일 목록.
// run.ts는 시험을 띄우는 스크립트라 import하면 돈다. 나누기만 여기 두어 test/lanes.test.ts가 직접 부른다.

// 시험마다 자식 프로세스를 띄우는 것이 많아 갈래 하나가 CPU를 하나보다 더 쓴다. CI 실행기의 CPU는 넷이다.
export const LANES = 2;

// 정렬한 목록을 돌아가며 나눈다. 오래 걸리는 파일은 같은 폴더에 모여 있어, 앞뒤로 자르면 한쪽에 몰린다.
// 빈 갈래는 내지 않는다: 파일 인자가 없는 bun test는 저장소의 시험을 모두 찾아 돌린다.
export function splitLanes(files: readonly string[], count: number = LANES): string[][] {
  return Array.from({ length: count }, (_, lane) => files.filter((_, at) => at % count === lane)).filter((lane) => lane.length > 0);
}
