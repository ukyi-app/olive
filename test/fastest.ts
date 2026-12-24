// 걸린 시간의 시험이 함께 도는 다른 일에 흔들리지 않게, 상한을 넘으면 몇 번 더 재서 가장 빠른 것을 본다.
// 제곱으로 느려진 코드는 몇 번을 재도 상한을 크게 넘는다. 그때는 더 재지 않고 바로 돌려준다.
export function fastest(limit: number, run: () => void): number {
  let best = Number.POSITIVE_INFINITY;
  for (let attempt = 0; attempt < 5 && best >= limit && (attempt === 0 || best < limit * 5); attempt += 1) {
    const started = performance.now();
    run();
    best = Math.min(best, performance.now() - started);
  }
  return best;
}
