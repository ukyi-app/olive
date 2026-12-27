// 구독 계정의 상태 줄(account_watch, account_watch_main). 바깥의 경보가 이 줄을 지표로 바꿔 넘어감, 잠김, 거절, 모두 막힘을 알린다. 줄의 꼴은 바깥의 변환이
// 글자로 읽으므로 칸의 이름·차례·값의 꼴을 바꾸려면 그 변환과 함께 바꾼다(boot-account-watch.test.ts가 줄 전체를 고정한다). 칸의 뜻은 account-judge.md의
// "알림이 읽는 상태 줄"이다.
// 풀린 계정에도 0을 낸다: 줄이 사라지면 바깥의 경보가 풀리지 않는다. 읽지 못한 바퀴에는 줄을 내지 않는다: 지어낸 0은 경보를 거짓으로 끈다.
// 싣는 것은 계정 이름과 0·1뿐이다. 까닭의 글, 시각, 실행 ID는 싣지 않는다.
import type { AccountView, Ledger } from "../../ledger/index.ts";
import { scanText } from "../../secret-scan/scan.ts";
import type { PeekableClock } from "../runtime/shared-clock.ts";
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

// 이름 대신 싣는 말. 별칭의 꼴은 토큰에도 맞아, 별칭 자리에 잘못 적은 비밀이 1분마다 로그로 나갈 수 있다. 비밀로 보이는 이름들은 이 이름의 한 줄로
// 합친다: 줄을 없애면 그 계정의 잠김과 거절이 바깥에 보이지 않는다.
const HIDDEN_NAME = "hidden";
// 비밀 앞에 다른 글자가 붙으면 검사기의 앞 경계에 걸리지 않으므로, 앞을 한 글자씩 뗀 나머지도 본다. 이름은 32자까지라 32번 안이다.
const looksSecret = (name: string): boolean => Array.from(name, (_, at) => name.slice(at)).some((rest) => scanText(rest).verdict !== "clean");

const NOTHING_BLOCKED: AccountView = { states: [], refusals: [], picks: [] };

// 한도 때문에 본체가 떠난 계정. 본체 차례의 맨 앞 켜진 계정이 한도이고 켜진 다른 후보가 있을 때만 있다.
function movedFrom(registry: AccountRegistry, view: AccountView, now: number): string | null {
  const line = registry.orders.orchestrator?.subscriptions ?? [];
  // 막힌 것이 없는 장부로 고르면 그 차례의 첫 켜진 후보가 나온다.
  const firstOf = (subscriptions: readonly string[]): string | null => {
    const { choice } = nextAccount({ ...registry, orders: { orchestrator: { credits: [], subscriptions } } }, NOTHING_BLOCKED, "orchestrator", now);
    return choice.kind === "candidate" ? choice.candidate.account : null;
  };
  const front = firstOf(line);
  if (front === null || firstOf(line.filter((account) => account !== front)) === null) return null;
  const block = view.states.find((row) => row.account === front && row.method === "subscription")?.block;
  return block?.state === "limited" && now < block.recheckAt + MOVED_HOLD_MS ? front : null;
}

// tick은 주기마다 불러도 된다. 앞에 읽은 때부터 ACCOUNT_WATCH_EVERY_MS가 지났을 때만 읽고, 읽지 못한 것도 한 번으로 센다. 던지지 않는다.
export function createAccountWatch({ ledger, registry, clock, monoNow, log }: AccountWatchPorts): { tick(): void } {
  let last: number | null = null;
  const shown = new Map<string, string>();
  const nameOf = (account: string): string => {
    const known = shown.get(account);
    if (known !== undefined) return known;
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
          log("account_watch", { account, locked: flag(locked), moved: flag(moved !== null && accounts.includes(moved)), refused_main: refused(accounts, "orchestrator"), refused_diagnosis: refused(accounts, "diagnosis") });
        }
        log("account_watch_main", { blocked: flag(choice.kind === "none" && choice.reason === "all_blocked") });
      } catch {
        // 읽지 못했다. 다음 바퀴에 다시 본다.
      }
    },
  };
}
