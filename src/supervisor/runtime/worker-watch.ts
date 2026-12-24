// 작업자 자리의 상태 한 줄(worker_watch). 바깥의 경보가 이 줄을 지표로 바꿔 작업자의 묶임과 끊김을 본다. 줄의 꼴은 바깥의 변환이 글자로
// 읽으므로 칸의 이름·차례·값의 꼴을 바꾸려면 그 변환과 함께 바꾼다(boot-worker-watch.test.ts가 줄 전체를 고정한다).
//
// - linked: 새 부탁을 배정받을 수 있는 작업자가 붙어 있으면 1, 아니면 0. 배정의 고르기와 같은 판정이다(worker-tool-wiring.ts의 attachedWorkersOf).
// - held_s: 작업자 자리를 쥔 것 가운데 가장 오래된 것의 나이(초). 비어 있으면 0이다. 작업자 자리는 역할이 함께 쓰는 하나라, 다른 역할의
//   실행이 쥐고 있어도 센다(그동안 이 역할의 부탁도 시작하지 못한다).
// 하나라도 모르면 줄을 내지 않는다: 지어낸 0이나 1은 경보를 거짓으로 울리거나 끈다. 줄이 없는 것은 바깥의 경보가 따로 본다.
// 싣는 것은 역할 이름과 수뿐이다. 실행 ID, 부탁의 글, 까닭은 싣지 않는다.
import type { Role } from "../../contract/v1/index.ts";
import type { Read } from "../../ledger/index.ts";
import type { Answer, AttachedWorkers } from "../scheduler/tools.ts";
import type { ClockReading } from "./shared-clock.ts";

export const WORKER_WATCH_EVERY_MS = 60_000;

export interface WorkerWatchPorts {
  readonly role: Role;
  readonly attached: (role: Role) => Answer<AttachedWorkers>;
  // 자리를 쥔 가장 오래된 것의 시작 시각(장부 시계). 비어 있으면 null이다.
  readonly heldSince: () => Read<number | null>;
  // 공유 시계의 하한을 올리지 않는 읽기여야 한다: 관측이 다음 박자의 시계 판정을 바꾸지 않게.
  readonly now: () => ClockReading;
  readonly monoNow: () => number;
  readonly log: (event: "worker_watch", fields: { readonly target: Role; readonly linked: 0 | 1; readonly held_s: number }) => void;
}

// tick은 주기마다 불러도 된다. 앞에 읽은 때부터 WORKER_WATCH_EVERY_MS가 지났을 때만 읽는다. 읽지 못한 것도 한 번으로 세어, 고장 난 장부를
// 주기마다 다시 읽지 않는다. 던지지 않는다.
export function createWorkerWatch(ports: WorkerWatchPorts): { tick(): void } {
  let last: number | null = null;
  return {
    tick() {
      try {
        const mono = ports.monoNow();
        if (!Number.isFinite(mono) || (last !== null && mono - last < WORKER_WATCH_EVERY_MS)) return;
        last = mono;
        const attached = ports.attached(ports.role);
        if (!attached.known) return;
        const since = ports.heldSince();
        if (!since.known) return;
        const now = ports.now();
        if (now.state !== "ok") return;
        // 감독이 다시 뜬 뒤 벽시계가 시작 시각보다 뒤로 가 있을 수 있다. 쥔 자리의 나이를 모르는 것이고, 0은 빈 자리로 읽힌다.
        if (since.value !== null && since.value > now.at) return;
        const held = since.value === null ? 0 : Math.floor((now.at - since.value) / 1_000);
        ports.log("worker_watch", { target: ports.role, linked: attached.value === "matched" ? 1 : 0, held_s: held });
      } catch {
        // 연결 표나 시계를 읽지 못했다. 모름이다.
      }
    },
  };
}
