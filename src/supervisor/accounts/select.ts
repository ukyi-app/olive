// 배정이 부탁 하나에 쓸 계정과 본체의 새 세션이 쓸 계정을 고른다. 장부의 계정 상태와 등록 설정으로 choose.ts의 판단을 부르고, 기다릴 까닭을 이름으로 낸다. 설명은 account-judge.md의 "고른 계정을 쓰는 곳"이다.
// 스위치를 켠 감독만 만든다. 부를 때마다 장부를 다시 읽으므로 답이 바뀔 수 있다: 부르는 쪽이 부탁마다(dispatch/assign-loop.ts), 박자마다(dispatch/session-loop.ts) 한 번만 부른다.
import type { Role } from "../../contract/v1/index.ts";
import { type AccountView, candidatesIn, type Ledger, SLOT_FREE } from "../../ledger/index.ts";
import { ROLE_POLICIES } from "../roles/policy.ts";
import type { PeekableClock } from "../runtime/shared-clock.ts";
import { type AccountOrder, candidatesFor, type Choice, chooseCandidate, type ManualPick, sameAccount, type Seat } from "./choose.ts";
import type { CredentialRefPolicy } from "./credential-ref.ts";
import type { AccountRef, AccountSelection, AccountWait, selectAccount } from "./fixed.ts";
import type { AccountRegistry } from "./registry.ts";

// 고른 계정으로 배정하는 작업자 역할. 격리 읽기는 중계의 자격으로 모델을 부르므로, 고른 계정은 기다릴지와 실행 줄의 이름만 정한다.
const SWITCHED_WORKERS = ["diagnosis", "isolated_reader"] as const satisfies readonly Role[];
type SwitchedWorker = (typeof SWITCHED_WORKERS)[number];
const isSwitchedWorker = (seat: Seat): seat is SwitchedWorker => (SWITCHED_WORKERS as readonly Seat[]).includes(seat);
const SWITCHED = ["orchestrator", ...SWITCHED_WORKERS] as const satisfies readonly Seat[];
type SwitchedSeat = (typeof SWITCHED)[number];
const isSwitched = (seat: Seat): seat is SwitchedSeat => (SWITCHED as readonly Seat[]).includes(seat);
// 세션 실행의 역할 칸은 null이라 여기에 들지 않는다.
const workerOwnsAccount = (role: string | null): boolean => role !== null && Object.hasOwn(ROLE_POLICIES, role) && ROLE_POLICIES[role as Role].credential === "account";
const ownsAccount = (seat: Seat): boolean => seat === "orchestrator" || workerOwnsAccount(seat);

// 이 역할이 부르는 모델의 계정이 고른 계정으로 실제로 바뀌는가. 관리 명령이 이 값으로 답한다.
export const switchesAccount = (seat: Seat): boolean => isSwitched(seat) && ownsAccount(seat);

export const NO_ORDER: AccountOrder = { credits: [], subscriptions: [] };

// 그 역할의 다음 후보. 배정과 관리 명령의 목록이 함께 쓴다: 따로 세면 목록이 배정하지 않을 계정을 보인다.
export function nextAccount(registry: AccountRegistry, view: AccountView, seat: Seat, now: number, manual?: ManualPick): { readonly pick: ManualPick | null; readonly choice: Choice } {
  const read = candidatesIn(view, { seat, registered: registry.registered });
  return { pick: read.manual, choice: chooseCandidate({ seat, order: registry.orders[seat] ?? NO_ORDER, accounts: read.accounts, manual: manual ?? read.manual, now }) };
}

// 켠 채로 뜨면 풀리지 않을 설정. 켜진 후보가 없거나, 고른 뒤 자격 참조를 만들지 못할 후보가 있으면 그 역할의 부탁이나 본체의 새 세션이 까닭 없이 멈춘다.
export function switchRefusal(registry: AccountRegistry, roles: readonly SwitchedSeat[], credentials: Pick<CredentialRefPolicy, "keys" | "revisionOf">): string | null {
  for (const role of roles) {
    const usable = candidatesFor(role, registry.orders[role] ?? NO_ORDER).filter(({ account, method }) => registry.registered.some((row) => row.account === account && row.method === method && row.enabled));
    if (usable.length === 0) return `${role}:no_candidate`;
    if (!ownsAccount(role)) continue;
    if (usable.some(({ method }) => credentials.keys[method] === undefined)) return `${role}:method_without_key`;
    if (usable.some(({ account, method }) => credentials.revisionOf(account, method) === null)) return `${role}:revision_missing`;
  }
  return null;
}

export interface AccountSelectPorts {
  readonly ledger: Pick<Ledger, "peekAccounts" | "listRuns">;
  readonly registry: AccountRegistry;
  // 관리 명령의 목록과 같은 읽기(peek)다. 하한을 올리지 않는다.
  readonly clock: Pick<PeekableClock, "peek">;
  // 받았지만 아직 장부에 적지 않은 실패가 있는가(record.ts의 awaitFailures). 그대로 고르면 방금 막힌 계정이 나온다.
  readonly failurePending: () => boolean;
  // 자리와 차례만 오면 시작할 수 있는 작업자 실행의 ID(dispatch/assign-loop.ts의 startableRuns). 읽지 못하면 null이다.
  readonly startable: (now: number) => readonly string[] | null;
  // 바꾸지 않는 역할의 고르기.
  readonly fixed: typeof selectAccount;
}

// 고르기 전에 볼 것. 적지 않은 실패를 먼저 묻는다: 그대로 상태를 읽으면 방금 막힌 계정이 나온다.
function readState(ports: Pick<AccountSelectPorts, "ledger" | "clock" | "failurePending">): { readonly now: number; readonly view: AccountView } | AccountWait {
  if (ports.failurePending()) return "failure_unrecorded";
  const now = ports.clock.peek();
  if (now.state !== "ok") return "clock_invalid";
  const read = ports.ledger.peekAccounts();
  return read.known ? { now: now.at, view: read.value } : "accounts_unread";
}

function caught(choose: () => AccountRef | AccountWait): AccountRef | AccountWait {
  try {
    return choose();
  } catch {
    return "accounts_unread";
  }
}

export function createAccountSelect(ports: AccountSelectPorts): typeof selectAccount {
  // 확인할 때가 된 계정은 실행 하나로만 확인한다. 여럿을 맡기면 아직 막혀 있을 때 모두 실패한다. 자리를 쥔 실행과 곧 시작할 줄 선 실행을 센다: 자리를
  // 놓기 전에는 그 답이 장부에 없을 수 있다. 시작할 수 없게 된 줄은 세지 않는다: 닫히지 않고 남아 그 계정의 확인을 영영 막는다. 본체의 세션도 세지 않는다: 하루
  // 내내 자리를 쥐어 그 계정의 확인을 계속 막는다.
  const confirming = ({ account, method }: AccountRef, now: number): AccountWait | null => {
    const runs = ports.ledger.listRuns();
    if (!runs.known) return "runs_unread";
    const mine = runs.value.filter((run) => workerOwnsAccount(run.role) && (run.state === "queued" || !SLOT_FREE.includes(run.state)) && run.credential.account === account && run.credential.method === method);
    if (mine.some((run) => run.state !== "queued")) return "account_confirming";
    if (mine.length === 0) return null;
    const ready = ports.startable(now);
    if (ready === null) return "runs_unread";
    return mine.some((run) => ready.includes(run.runId)) ? "account_confirming" : null;
  };
  const choose = (role: SwitchedWorker): AccountRef | AccountWait => {
    const state = readState(ports);
    if (typeof state === "string") return state;
    const { choice } = nextAccount(ports.registry, state.view, role, state.now);
    if (choice.kind === "none") return choice.reason;
    return (choice.confirming ? confirming(choice.candidate, state.now) : null) ?? choice.candidate;
  };
  return (role, injected): AccountSelection => {
    if (!isSwitchedWorker(role)) return ports.fixed(role, injected);
    // 던지면 배정 박자가 멈춰 다른 부탁까지 밀린다.
    const chosen = caught(() => choose(role));
    return typeof chosen === "string" ? { kind: "none", reason: chosen } : { kind: "fixed", account: Object.freeze({ account: chosen.account, method: chosen.method }) };
  };
}

// 본체의 계정이 저절로 바뀌는 것은 이 시간에 한 번이다. 까닭의 이름은 본체 컨테이너가 주고 감독은 진짜인지 확인하지 못한다: 상한이 없으면 지어낸 까닭 하나하나가
// 새 세션을 열게 해 계정을 차례로 잠근다.
export const SESSION_SWITCH_WINDOW_MS = 60 * 60_000;

export type SessionSelect = () => AccountRef | AccountWait;

// 본체의 새 세션이 쓸 계정. 확인할 때가 된 계정이어도 다른 실행의 확인을 기다리지 않는다: 기다리는 동안 관리자의 말이 답을 받지 못한다. 대가는 아직 막힌
// 계정에서 두 실행이 함께 한 번 실패할 수 있는 것이다.
export function createSessionSelect(ports: Pick<AccountSelectPorts, "ledger" | "registry" | "clock" | "failurePending">): SessionSelect {
  // 상한에 걸렸을 때의 답. 마지막 세션의 계정이 아직 후보면 그 계정으로 연다. 차례를 그 계정 하나로 줄여 같은 판단을 다시 부른다: 수동 선택으로 넣어 보면 거절을
  // 넘을 수 있다.
  const capped = (picked: AccountRef, view: AccountView, now: number): AccountRef | AccountWait => {
    const runs = ports.ledger.listRuns();
    if (!runs.known) return "runs_unread";
    // 시작하지 않은 실행은 계정을 쓰지 않았다.
    const opened = runs.value.filter((run) => run.kind === "session" && run.state !== "not_started" && run.state !== "queued").sort((a, b) => a.queueSeq - b.queueSeq);
    const last = opened.at(-1)?.credential;
    if (last === undefined || sameAccount(last, picked)) return picked;
    // 만든 때가 앞날로 읽히는 실행(다시 뜬 감독의 시계가 물러남)도 방금 바뀐 것으로 센다.
    const switched = opened.some((run, i) => i > 0 && !sameAccount(run.credential, opened[i - 1]!.credential) && now - run.createdAt < SESSION_SWITCH_WINDOW_MS);
    if (!switched) return picked;
    const order = ports.registry.orders.orchestrator ?? NO_ORDER;
    const only: AccountRegistry = { ...ports.registry, orders: { orchestrator: { credits: [], subscriptions: order.subscriptions.filter((account) => account === last.account) } } };
    const { choice } = nextAccount(only, view, "orchestrator", now);
    return choice.kind === "candidate" && sameAccount(choice.candidate, last) ? choice.candidate : "account_switch_capped";
  };
  return () =>
    caught(() => {
      const state = readState(ports);
      if (typeof state === "string") return state;
      const { choice } = nextAccount(ports.registry, state.view, "orchestrator", state.now);
      if (choice.kind === "none") return choice.reason;
      // 관리자가 고른 계정은 상한을 받지 않는다.
      return choice.manual === "used" ? choice.candidate : capped(choice.candidate, state.view, state.now);
    });
}
