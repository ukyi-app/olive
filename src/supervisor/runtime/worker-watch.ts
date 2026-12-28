// 작업자 자리의 상태 줄(worker_watch). 활성 작업자 역할마다 한 줄이고, 바깥의 경보가 이 줄을 지표로 바꿔 작업자의 묶임과 끊김을 본다. 줄의 꼴은
// 바깥의 변환이 글자로 읽으므로 칸의 이름·차례·값의 꼴을 바꾸려면 그 변환과 함께 바꾼다(boot-worker-watch.test.ts가 줄 전체를 고정한다).
//
// - linked: 새 부탁을 배정받을 수 있는 작업자가 붙어 있으면 1, 아니면 0. 배정의 고르기와 같은 판정이다(worker-tool-wiring.ts의 attachedWorkersOf).
// - held_s: 그 줄의 역할이 작업자 자리를 쥔 나이(초). 쥐지 않았으면 0이다. 자리는 역할이 함께 쓰는 하나지만 한 번에 걸리는 시간이 역할마다
//   달라, 다른 역할이 쥔 시간을 섞으면 긴 역할의 정상 실행이 짧은 역할의 묶임으로 보인다. 제 줄이 없는 것은 진단의 줄에 센다(heldByRole).
// 하나라도 모르면 어느 역할의 줄도 내지 않는다: 지어낸 0이나 1은 경보를 거짓으로 울리거나 끈다. 줄이 없는 것은 바깥의 경보가 따로 본다.
// 싣는 것은 역할 이름과 수뿐이다. 실행 ID, 부탁의 글, 까닭은 싣지 않는다.
import type { Role } from "../../contract/v1/index.ts";
import type { Read, WorkerSlotPeek } from "../../ledger/index.ts";
import type { AttachedWorkers } from "../scheduler/tools.ts";
import type { Candidate } from "../transport/connections.ts";
import { DIAGNOSIS_ROLE } from "./diagnosis-assign.ts";
import type { ClockReading } from "./shared-clock.ts";

export const WORKER_WATCH_EVERY_MS = 60_000;

export interface WorkerWatchPorts {
  // 첫 줄의 역할.
  readonly role: Role;
  // 그 뒤에 이 차례로 줄을 낼 역할. 없으면 줄은 하나다.
  readonly others?: readonly Role[];
  // 받은 연결만으로 답해야 한다. 정지 세대를 읽는 함수를 넘기면 그 읽기가 역할 수만큼 늘고, 한 번의 실패로 감독이 끝난다.
  readonly attached: (connections: readonly Candidate[], role: Role) => AttachedWorkers;
  // 자리를 쥔 가장 오래된 것의 시작 시각(장부 시계). 수는 role의 것이고 비어 있으면 null이다. 줄이 여럿이면 역할마다의 표를 준다(없는 역할은
  // 쥐지 않은 것). 줄의 수와 상관없이 박자에 한 번만 부른다.
  readonly heldSince: () => Read<number | null | ReadonlyMap<Role, number>>;
  // 공유 시계의 하한을 올리지 않는 읽기여야 한다: 관측이 다음 박자의 시계 판정을 바꾸지 않게.
  readonly now: () => ClockReading;
  readonly monoNow: () => number;
  readonly log: (event: "worker_watch", fields: { readonly target: Role; readonly linked: 0 | 1; readonly held_s: number }) => void;
}

// 자리를 쥔 것을 줄마다 나눈다. 역할을 모르거나 그 역할의 줄이 없으면 진단의 것으로 센다: 버리면 새 일을 막는 자리가 어느 줄에도 나오지 않는다.
// 진단의 줄도 없으면 나올 곳이 없다.
export function heldByRole(slots: readonly WorkerSlotPeek[], lines: readonly Role[]): ReadonlyMap<Role, number> {
  const held = new Map<Role, number>();
  for (const { role, since } of slots) {
    const line = role !== null && lines.includes(role) ? role : DIAGNOSIS_ROLE;
    held.set(line, Math.min(since, held.get(line) ?? since));
  }
  return held;
}

// tick은 주기마다 불러도 된다. 앞에 읽은 때부터 WORKER_WATCH_EVERY_MS가 지났을 때만 읽는다. 읽지 못한 것도 한 번으로 세어, 고장 난 장부를
// 주기마다 다시 읽지 않는다. 던지지 않는다. connections는 그 주기에 읽은 연결이다: 빈 목록은 붙은 실행기가 없는 것이고, null은 읽지 못한 것이라 줄을
// 내지 않는다.
export function createWorkerWatch(ports: WorkerWatchPorts): { tick(connections: readonly Candidate[] | null): void } {
  const roles = [ports.role, ...(ports.others ?? [])];
  let last: number | null = null;
  return {
    tick(connections) {
      try {
        const mono = ports.monoNow();
        if (!Number.isFinite(mono) || (last !== null && mono - last < WORKER_WATCH_EVERY_MS)) return;
        last = mono;
        if (connections === null) return;
        const linked = new Map<Role, 0 | 1>(roles.map((role) => [role, ports.attached(connections, role) === "matched" ? 1 : 0]));
        const held = ports.heldSince();
        if (!held.known) return;
        const now = ports.now();
        if (now.state !== "ok") return;
        const since = held.value;
        const sinceOf = (role: Role): number | null => (typeof since === "object" && since !== null ? (since.get(role) ?? null) : role === ports.role ? since : null);
        const lines = roles.map((role) => ({ target: role, linked: linked.get(role) ?? 0, since: sinceOf(role) }));
        // 감독이 다시 뜬 뒤 벽시계가 시작 시각보다 뒤로 가 있을 수 있다. 쥔 자리의 나이를 모르는 것이고, 0은 빈 자리로 읽힌다.
        if (lines.some((line) => line.since !== null && line.since > now.at)) return;
        for (const { target, linked, since } of lines) ports.log("worker_watch", { target, linked, held_s: since === null ? 0 : Math.floor((now.at - since) / 1_000) });
      } catch {
        // 연결 표나 시계를 읽지 못했다. 모름이다.
      }
    },
  };
}
