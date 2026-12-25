// 오류로 끝난 턴의 기억과, 그 때문에 세션을 새로 여는 간격(부르는 곳은 input.ts의 넣기 줄 하나다).
//
// - failed는 "마지막으로 본 턴이 오류로 끝났고 그 뒤 아무것도 넣지 않았다"의 증거다. 넣기 직전에 지운다(take): 남겨 두면 도는 턴에 겹쳐 넣는
//   근거가 된다. 메모리에만 둔다: 제어가 다시 뜨면 본체도 새로 뜬다.
// - 새로 열기: 로그인·계정 오류로 끝난 턴 뒤의 blocked, 또는 오류로 끝난 턴이 ERROR_TURNS_MAX번 이어진 뒤의 error. hc의 blocked는 확인창 대기에도
//   쓰이므로 상태만으로는 열지 않는다.
// - 간격(REOPEN_DELAYS_MS)은 앞선 새로 열기부터 재고 저장소에 남긴다(store.ts의 reopens). 새로 열기는 파드 전체를 다시 띄우므로 메모리에만 두면
//   매번 첫 간격이 된다. 모델이 마친 턴만 처음으로 돌린다.
// - 새로 연 세션은 사람의 말이 와야 턴을 돌므로, 말이 없으면 새로 열기도 이어지지 않는다.
import type { SessionStore } from "./store.ts";
import { FAILURE_KINDS, type FailureKind, type StopFailure } from "./turn-report.ts";

const MINUTE = 60_000;
// n번 새로 연 뒤 다음 새로 열기까지의 간격. 끝의 값이 상한이다.
export const REOPEN_DELAYS_MS = [0, 10 * MINUTE, 30 * MINUTE, 60 * MINUTE] as const;
export const ERROR_TURNS_MAX = 3;

export interface FailedTurnsOptions {
  readonly store: Pick<SessionStore, "reopens" | "saveReopens">;
  readonly now: () => number;
  readonly log: (line: string) => void;
}

export class FailedTurns {
  private kind: FailureKind | null = null;
  // 이어서 오류로 끝난 턴의 수. 넣어도 지우지 않고, 모델이 마친 턴만 지운다.
  private streak = 0;
  private reports = 0;

  constructor(private readonly options: FailedTurnsOptions) {}

  get failed(): FailureKind | null {
    return this.kind;
  }

  // 턴 하나의 끝을 받는다. error가 null이면 모델이 마친 턴이다.
  ended(error: StopFailure | null): void {
    this.reports += 1;
    if (error !== null) {
      this.kind = FAILURE_KINDS[error];
      this.streak += 1;
      return;
    }
    this.kind = null;
    this.streak = 0;
    if (this.options.store.reopens().count === 0) return;
    // 적지 못하면 간격이 남아 늦게 여는 쪽으로 틀린다. 다음에 마친 턴이 다시 지운다.
    void this.options.store.saveReopens({ count: 0, last_at: 0 }).then((saved) => {
      this.options.log(saved ? "모델이 턴을 마쳐 새로 열기의 간격을 처음으로 돌린다" : "새로 열기의 간격을 처음으로 돌리지 못했다");
    });
  }

  // 넣기 직전에 failed를 지운다. 돌려주는 함수는 넣지 않은 것이 확실할 때 되살린다(그 사이 새 보고가 왔으면 그 보고를 둔다).
  take(): () => void {
    const { kind, reports } = this;
    this.kind = null;
    return () => {
      if (this.reports === reports) this.kind = kind;
    };
  }

  // 지금 기억으로 새로 열 수 있는 상태가 있는가. 없으면 상태를 볼 까닭이 없다.
  mayReopen(): boolean {
    return this.reopensAt("blocked") || this.reopensAt("error");
  }

  // 본체가 이 상태면 세션을 새로 열어야 하는가(간격은 waitMs가 따로 본다).
  reopensAt(state: "blocked" | "error"): boolean {
    if (this.kind === null) return false;
    return state === "blocked" ? this.kind === "login" || this.kind === "account" : this.streak >= ERROR_TURNS_MAX;
  }

  // 다음 새로 열기까지 남은 시간. 벽시계가 뒤로 가도 간격 하나보다 길게 기다리지 않는다.
  waitMs(): number {
    const { count, last_at } = this.options.store.reopens();
    const delay = REOPEN_DELAYS_MS[Math.min(count, REOPEN_DELAYS_MS.length - 1)]!;
    return Math.min(delay, Math.max(0, last_at + delay - this.options.now()));
  }

  // 새로 열기 하나를 적는다. 적지 못했으면 false이고 열지 않아야 한다: 간격 없이 되풀이된다.
  async reserve(): Promise<boolean> {
    const count = this.options.store.reopens().count + 1;
    const saved = await this.options.store.saveReopens({ count, last_at: this.options.now() });
    this.options.log(saved ? `실패한 턴 때문에 세션을 새로 연다(이어서 ${count}번째)` : "새로 열기의 간격을 적지 못해 세션을 새로 열지 않는다");
    return saved;
  }
}
