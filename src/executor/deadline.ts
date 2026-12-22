// 기한이 있는 기다림. 두 실행기의 조립(runtime.ts, src/session/runtime.ts), 다시 붙기의 문(reconnect-gate.ts), TLS 재료 다시 읽기(tls-reload.ts)가 함께 쓴다.
export interface DeadlineClock {
  // 단조 시계(ms). setTimer와 같은 시간 기준이어야 한다.
  monoNow(): number;
  // ms 뒤에 한 번 부른다. 돌려준 함수로 취소한다.
  setTimer(ms: number, fire: () => void): () => void;
}

export type Waited<T> =
  | { readonly kind: "done"; readonly value: T }
  | { readonly kind: "failed"; readonly error: unknown }
  // 기한 정각 이후에 결과를 받았거나 상한 타이머가 기한에 닿았다.
  | { readonly kind: "lapsed" }
  // 상한 타이머를 걸지 못했다(기다리지 않는다).
  | { readonly kind: "unarmed" }
  | { readonly kind: "aborted" };

// 기한이 있는 기다림 하나. 기한(limit)은 단조 시계(monoNow)의 절대 시각이다. 판정은 시각이 한다: 결과(성공·거절)를 받아들이는 때
// monoNow가 기한 정각 이후면 콜백 차례와 상관없이 lapsed다. 타이머는 깨우는 수단이라 정각 전에 불리면 시각을 다시 보고 남은 시간으로
// 다시 건다(올림, 최소 1ms라 실제 시계에서 끝난다).
// 함정: 정각에 결과와 상한 타이머가 같은 차례에 서면 이벤트 루프가 고른 쪽이 이긴다. 결과 쪽에서 시각을 보지 않으면 기한이 지난 결과로
// 다음 단계(기동, 다시 붙기)에 들어간다. 진행 중인 작업 자체는 취소하지 않는다. 늦게 끝난 결과는 버린다.
export function untilDeadline<T>(work: Promise<T>, limit: number, deps: DeadlineClock, signal?: AbortSignal): Promise<Waited<T>> {
  return new Promise((resolve) => {
    let ended = false;
    let cancel: () => void = () => {};
    const end = (outcome: Waited<T>) => {
      if (ended) return;
      ended = true;
      resolve(outcome);
      try {
        cancel();
      } catch {
        // 취소하지 못한 상한 타이머가 늦게 불려도 이미 정해진 결과는 바뀌지 않는다
      }
    };
    const accept = (outcome: Waited<T>) => end(deps.monoNow() >= limit ? { kind: "lapsed" } : outcome);
    const arm = () => {
      try {
        cancel = deps.setTimer(Math.max(1, Math.ceil(limit - deps.monoNow())), () => (deps.monoNow() >= limit ? end({ kind: "lapsed" }) : arm()));
      } catch {
        end({ kind: "unarmed" });
      }
    };
    work.then(
      (value) => accept({ kind: "done", value }),
      (error: unknown) => accept({ kind: "failed", error }),
    );
    if (signal?.aborted) return end({ kind: "aborted" });
    signal?.addEventListener("abort", () => end({ kind: "aborted" }), { once: true });
    arm();
  });
}
