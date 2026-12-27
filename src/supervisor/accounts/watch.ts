// 구독 계정의 상태 줄(account_watch, account_watch_main). 바깥의 경보가 이 줄을 지표로 바꿔 넘어감, 잠김, 거절, 모두 막힘을 알린다. 줄의 꼴은 바깥의 변환이
// 글자로 읽으므로 칸의 이름·차례·값의 꼴을 바꾸려면 그 변환과 함께 바꾼다(boot-account-watch.test.ts가 줄 전체를 고정한다). 칸의 뜻은 account-judge.md의
// "알림이 읽는 상태 줄"이다.
// 풀린 계정에도 0을 낸다: 줄이 사라지면 바깥의 경보가 풀리지 않는다. 읽지 못한 바퀴에는 줄을 내지 않는다: 지어낸 0은 경보를 거짓으로 끈다.
// 싣는 것은 계정 이름과 0·1뿐이다. 까닭의 글, 시각, 실행 ID는 싣지 않는다.
import type { AccountView, Ledger } from "../../ledger/index.ts";
import type { PeekableClock } from "../runtime/shared-clock.ts";
import { HIDDEN_NAME, looksSecret } from "./alias.ts";
import type { Seat } from "./choose.ts";
import { ACCOUNT_NAME } from "./fixed.ts";
import { isTime } from "./judge.ts";
import type { AccountRegistry } from "./registry.ts";
import { nextAccount } from "./select.ts";

export const ACCOUNT_WATCH_EVERY_MS = 60_000;
// 확인할 때가 지난 한도를 아직 넘어간 것으로 보는 시간. 풀리는 시각을 모르는 한도는 30분마다 확인할 때가 되므로, 바로 0으로 하면 한도가 그대로인데 풀렸다고 알린다.
export const MOVED_HOLD_MS = 24 * 60 * 60_000;

type Flag = 0 | 1;
const flag = (on: boolean): Flag => (on ? 1 : 0);

export type AccountWatchLog = {
  (event: "account_watch", fields: { readonly account: string; readonly locked: Flag; readonly moved: Flag; readonly refused_main: Flag; readonly refused_diagnosis: Flag }): void;
  (event: "account_watch_main", fields: { readonly blocked: Flag }): void;
};

export interface AccountWatchPorts {
  readonly ledger: Pick<Ledger, "peekAccounts">;
  readonly registry: AccountRegistry;
  // 이미 확정된 하한만 본다. 원천을 읽으면 관측이 다음 박자의 시계 판정을 바꿀 수 있다.
  readonly clock: Pick<PeekableClock, "floor">;
  readonly monoNow: () => number;
  readonly log: AccountWatchLog;
}

const NOTHING_BLOCKED: AccountView = { states: [], refusals: [], picks: [] };

// 한도 때문에 본체가 떠난 계정들. 본체 차례의 맨 앞 켜진 계정과 관리자가 본체에 직접 고른 계정 가운데 한도인 것이고, 켜진 다른 후보가 있을 때만 있다.
function movedFrom(registry: AccountRegistry, view: AccountView, now: number): readonly string[] {
  const line = registry.orders.orchestrator?.subscriptions ?? [];
  // 막힌 것이 없는 장부로 고르면 살아 있는 수동 선택이, 없으면 그 차례의 첫 켜진 후보가 나온다. 한도는 장부의 선택을 지우지 않는다.
  const firstOf = (subscriptions: readonly string[], picks: AccountView["picks"] = []): string | null => {
    const { choice } = nextAccount({ ...registry, orders: { orchestrator: { credits: [], subscriptions } } }, { ...NOTHING_BLOCKED, picks }, "orchestrator", now);
    return choice.kind === "candidate" ? choice.candidate.account : null;
  };
  const left = (account: string | null, since: number): account is string => {
    if (account === null || firstOf(line.filter((other) => other !== account)) === null) return false;
    const block = view.states.find((row) => row.account === account && row.method === "subscription")?.block;
    return block?.state === "limited" && since < block.recheckAt && now < block.recheckAt + MOVED_HOLD_MS;
  };
  const front = firstOf(line);
  const picked = firstOf(line, view.picks);
  // 고르기 전에 확인할 때가 지난 한도는 그 선택을 막은 적이 없다. 세면 풀린 계정을 고르자마자 한도에 걸렸다고 알린다.
  const pickedAt = view.picks.find((row) => row.seat === "orchestrator")?.manual.pickedAt ?? 0;
  return [...(left(front, 0) ? [front] : []), ...(left(picked, pickedAt) ? [picked] : [])];
}

// tick은 주기마다 불러도 된다. 앞에 읽은 때부터 ACCOUNT_WATCH_EVERY_MS가 지났을 때만 읽고, 읽지 못한 것도 한 번으로 센다. 던지지 않는다.
export function createAccountWatch({ ledger, registry, clock, monoNow, log }: AccountWatchPorts): { tick(): void } {
  let last: number | null = null;
  const shown = new Map<string, string>();
  const nameOf = (account: string): string => {
    const known = shown.get(account);
    if (known !== undefined) return known;
    // 줄을 없애면 그 계정의 잠김과 거절이 바깥에 보이지 않는다.
    const name = looksSecret(account) ? HIDDEN_NAME : account;
    shown.set(account, name);
    return name;
  };
  return {
    tick() {
      try {
        const mono = monoNow();
        if (!Number.isFinite(mono) || (last !== null && mono - last < ACCOUNT_WATCH_EVERY_MS)) return;
        last = mono;
        const now = clock.floor();
        if (!isTime(now)) return;
        const read = ledger.peekAccounts();
        if (!read.known) return;
        const view = read.value;
        // 등록 밖의 거절도 역할을 막으므로 장부에 줄이 남은 계정을 함께 센다.
        const names = new Set([...registry.registered, ...view.states, ...view.refusals].filter(({ method }) => method === "subscription").map(({ account }) => account));
        const moved = movedFrom(registry, view, now);
        const refused = (accounts: readonly string[], seat: Seat) => flag(view.refusals.some((row) => accounts.includes(row.account) && row.method === "subscription" && row.block.seat === seat && row.releasedAt === null));
        const { choice } = nextAccount(registry, view, "orchestrator", now);
        for (const [account, accounts] of Map.groupBy([...names].filter((name) => ACCOUNT_NAME.test(name)), nameOf)) {
          const locked = view.states.some((row) => accounts.includes(row.account) && row.method === "subscription" && row.block?.state === "locked");
          log("account_watch", { account, locked: flag(locked), moved: flag(accounts.some((name) => moved.includes(name))), refused_main: refused(accounts, "orchestrator"), refused_diagnosis: refused(accounts, "diagnosis") });
        }
        log("account_watch_main", { blocked: flag(choice.kind === "none" && choice.reason === "all_blocked") });
      } catch {
        // 읽지 못했다. 다음 바퀴에 다시 본다.
      }
    },
  };
}
