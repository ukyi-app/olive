// 오류로 끝난 턴의 기억과, 그 때문에 세션을 새로 여는 간격(부르는 곳은 input.ts의 넣기 줄 하나다).
//
// - 이어 받을 수 있는 까닭(RESUMABLE_ERRORS)으로 끝난 턴이면 resumable이다: "마지막으로 본 턴이 그 까닭으로 끝났고 그 뒤 아무것도 넣지 않았다"의 증거라
//   넣기 직전에 지운다(take). 남겨 두면 도는 턴에 겹쳐 넣는 근거가 된다.
// - 그 밖의 까닭이면 closed다. 한 번 정해지면 이 세션에서는 풀리지 않는다: 화면에 무엇이 떠 있는지 모르므로 상태가 idle·done으로 바뀌어도 믿지 않는다.
// - 둘 다 메모리에만 둔다: 제어가 다시 뜨면 본체도 새로 뜬다.
// - 새로 열기: closed이거나, resumable인 턴이 ERROR_TURNS_MAX번 이어졌을 때다.
// - 간격(REOPEN_DELAYS_MS)은 앞선 새로 열기부터 재고 저장소에 남긴다(store.ts의 reopens). 새로 열기는 파드 전체를 다시 띄우므로 메모리에만 두면
//   매번 첫 간격이 된다. 모델이 한 세션에서 턴 둘을 마쳐야 처음으로 돌린다: 하나로 돌리면 둘째 말의 끝을 늘 확인하지 못하는 본체가
//   간격 없이 되풀이해 열린다.
// - 사용 한도(limit)는 첫 간격 0을 건너뛰고, 실패한 때부터 잰다: 한도는 새 세션에서도 그대로라 바로 열면 파드만 다시 뜨고 다음 말이 또 실패한다.
//   풀리는 시각은 StopFailure 훅에 오지 않는다.
// - 새로 연 세션은 사람의 말이 와야 턴을 돌므로, 말이 없으면 새로 열기도 이어지지 않는다.
import type { Reopens, SessionStore } from "./store.ts";
import { FAILURE_KINDS, type FailureKind, opens, type StopFailure } from "./turn-report.ts";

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
  private canResume = false;
  private closing: { readonly kind: FailureKind; at: number } | null = null;
  // 이어서 오류로 끝난 턴의 수. 넣어도 지우지 않고, 모델이 마친 턴만 지운다.
  private streak = 0;
  // 이 세션에서 모델이 마친 턴의 수.
  private finished = 0;
  private reports = 0;
  // 적는 중이거나 적지 못한 간격의 기록. 저장소의 값보다 새것이다.
  private latest: Reopens | null = null;

  constructor(private readonly options: FailedTurnsOptions) {}

  get resumable(): boolean {
    return this.canResume;
  }

  // 이 세션에 더 넣지 않기로 한 까닭의 갈래.
  get closed(): FailureKind | null {
    return this.closing?.kind ?? null;
  }

  // 턴 하나의 끝을 받는다. error가 null이면 모델이 마친 턴이다.
  ended(error: StopFailure | null): void {
    this.reports += 1;
    this.canResume = false;
    if (error !== null) {
      this.streak += 1;
      if (opens(error)) this.canResume = true;
      // 표에 없는 이름도 넣지 않는 쪽이다.
      else this.closing ??= { kind: FAILURE_KINDS[error] ?? "error", at: this.options.now() };
      return;
    }
    this.streak = 0;
    this.finished += 1;
    if (this.finished < 2 || this.reopens().count === 0) return;
    // 적지 못하면 간격이 남아 늦게 여는 쪽으로 틀린다. 다음에 마친 턴이 다시 지운다.
    void this.save({ count: 0, last_at: 0 }).then((saved) => {
      this.options.log(saved ? "모델이 턴 둘을 마쳐 새로 열기의 간격을 처음으로 돌린다" : "새로 열기의 간격을 처음으로 돌리지 못했다");
    });
  }

  // 넣기 직전에 resumable을 지운다. 돌려주는 함수는 넣지 않은 것이 확실할 때 되살린다(그 사이 새 보고가 왔으면 그 보고를 둔다).
  take(): () => void {
    const { canResume, reports } = this;
    this.canResume = false;
    return () => {
      if (this.reports === reports) this.canResume = canResume;
    };
  }

  // 세션을 새로 열어야 하는가(간격은 waitMs가 따로 본다).
  mayReopen(): boolean {
    return this.closing !== null || (this.canResume && this.streak >= ERROR_TURNS_MAX);
  }

  // 다음 새로 열기까지 남은 시간. 재는 시작이 지금보다 뒤면(벽시계가 뒤로 감) 시작을 지금으로 고쳐 적어, 거듭 불러도 간격 하나만 기다린다.
  waitMs(): number {
    const now = this.options.now();
    const { count, last_at } = this.reopens();
    const limited = this.closing?.kind === "limit" ? this.closing : null;
    const delay = REOPEN_DELAYS_MS[Math.min(limited === null ? count : count + 1, REOPEN_DELAYS_MS.length - 1)]!;
    if (limited !== null) {
      limited.at = Math.min(limited.at, now);
      return Math.max(0, limited.at + delay - now);
    }
    if (last_at <= now) return Math.max(0, last_at + delay - now);
    this.latest = { count, last_at: now };
    void this.options.store.saveReopens(this.latest);
    return delay;
  }

  // 새로 열기 하나를 적는다. 적지 못했으면 false이고 열지 않아야 한다: 간격 없이 되풀이된다.
  async reserve(): Promise<boolean> {
    const count = this.reopens().count + 1;
    const saved = await this.save({ count, last_at: this.options.now() });
    this.options.log(saved ? `실패한 턴 때문에 세션을 새로 연다(이어서 ${count}번째)` : "새로 열기의 간격을 적지 못해 세션을 새로 열지 않는다");
    return saved;
  }

  private reopens(): Reopens {
    return this.latest ?? this.options.store.reopens();
  }

  // 적지 못했으면 저장소의 값으로 돌아간다.
  private async save(next: Reopens): Promise<boolean> {
    this.latest = next;
    const saved = await this.options.store.saveReopens(next);
    if (this.latest === next) this.latest = null;
    return saved;
  }
}
