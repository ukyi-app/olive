// 감독에 다시 붙기 전의 문: 앞 연결에서 시작한 지시 처리가 모두 끝난 뒤에만 새 연결을 연다. 작업자 실행기(runtime.ts)와 세션 실행기
// (src/session/runtime.ts)의 조립이 함께 쓴다.
//
// - 닫기는 늦추지 않는다. 연결은 정한 때 닫히고, 기다리는 것은 그다음 붙기다.
// - 처리가 거절되면 fatal이 정해져 붙지 않는다. 함정: 소켓은 연결이 닫히면 그 연결의 처리를 기다리지 않고 다시 붙기를 건다. 기다리지 않으면
//   끝나야 할 실행기가 감독과 다시 맞추고 인사·영수증 재전송을 한 뒤에야 끝나거나, 앞 처리와 새 연결의 처리가 같은 저장소에서 겹친다.
// - 함정: 처리 안의 저장소 쓰기(맞춤 답의 정지 세대 쓰기, 검증의 nonce, 영수증·실행 기록)에는 상한이 없다. 그 쓰기가 돌아오지 않으면
//   이 기다림도 끝나지 않아, 실행기가 살아 있는 채 다시 붙지도 끝나지도 않는다. 그래서 기다림마다 waitMs를 걸고, 넘으면 다시 붙지 않고
//   fatal로 끝내 컨테이너 재시작에 맡긴다. 저장소는 쓰기를 차례로 하므로 멈춘 쓰기 뒤에서는 새 연결의 맞춤도 끝나지 않는다.
// - 소켓의 멈춤(중단 신호)이면 기다리지 않고 거절한다. 처리의 끝을 받아들이는 때에도 시각을 본다(untilDeadline): 기한 정각 이후에 끝난
//   처리는 상한 타이머보다 먼저 처리돼도 lapsed라, 새 TCP를 열기 전에 fatal이 정해진다. 상한을 걸지 못해도 기다리지 않고 같은 길로 끝낸다
//   (끝나지 않을 수 있는 처리에 다시 붙기를 묶지 않는다).
import type { TlsClient } from "../transport/tls-client.ts";
import { type DeadlineClock, untilDeadline } from "./deadline.ts";

export interface ReconnectGateOptions {
  readonly client: Pick<TlsClient, "connect" | "close">;
  readonly waitMs: number;
  readonly clock: DeadlineClock;
  // 끝내기가 정해졌는가. 참이면 새 연결을 열지 않는다. fatal을 부른 뒤에는 참이어야 한다.
  readonly halting: () => boolean;
  readonly fatal: (reason: "receive_failed" | "in_flight_stalled") => void;
  readonly log: (line: string) => void;
}

export interface ReconnectGate {
  // 지시 처리 하나를 센다. 받은 약속을 그대로 돌려준다. 거절은 fatal로 바로 잇는다: 연결이 먼저 닫혔으면 소켓의 receive_failed 닫힘은
  // 다시 나오지 않는다(socket.ts의 shut은 한 연결에 한 번).
  track(handled: Promise<void>): Promise<void>;
  // 끝나지 않은 지시 처리(맞춤 답 포함)가 있는가. 함정: 처리의 끝보다 한 차례 늦게 빠진다. 소켓은 맞춤 답의 처리가 끝난 바로 다음에
  // 미리 다시 붙기를 판단하므로, 맞춘 직후의 판단은 늘 "있음"이다. 같은 차례에 빼면 맞추자마자, 밀린 지시를 받기 전에 끊는다.
  busy(): boolean;
  // 소켓에 넘기는 클라이언트.
  readonly client: Pick<TlsClient, "connect" | "close">;
}

export function createReconnectGate(options: ReconnectGateOptions): ReconnectGate {
  const { client, clock, halting, fatal } = options;
  // 처리의 끝. 거절이면 fatal을 정한 뒤에 풀리므로 이 약속 자체는 거절되지 않는다.
  const inFlight = new Set<Promise<void>>();
  return {
    track: (handled) => {
      const settled = handled.then(
        () => {},
        () => fatal("receive_failed"),
      );
      inFlight.add(settled);
      void settled.then(() => inFlight.delete(settled));
      return handled;
    },
    busy: () => inFlight.size > 0,
    client: {
      connect: async (signal) => {
        const limit = clock.monoNow() + options.waitMs;
        while (inFlight.size > 0 && !signal?.aborted && !halting()) {
          options.log("앞 연결의 지시 처리가 끝나기를 기다린 뒤 다시 붙는다");
          const waited = await untilDeadline(Promise.all([...inFlight]), limit, clock, signal);
          if (waited.kind !== "done" && waited.kind !== "aborted") fatal("in_flight_stalled");
        }
        if (signal?.aborted) throw new Error("connect_aborted");
        if (halting()) throw new Error("executor_stopping");
        return client.connect(signal);
      },
      close: () => client.close(),
    },
  };
}
