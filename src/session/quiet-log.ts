// 진단 로그 함수를 던지지 않는 함수로 감싼다. 거절·기록 삭제처럼 판정이 이미 정해진 길에서 쓴다:
// 로그가 던지면 그 예외가 "넣었는지 모름"(넣은 것으로 봄)이나 넣기 줄의 중단으로 번져 판정을 바꾼다.
export function quietLog(log: (line: string) => void): (line: string) => void {
  return (line) => {
    try {
      log(line);
    } catch {
      // 진단 로그의 실패는 판정에 들지 않는다.
    }
  };
}
