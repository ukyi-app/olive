// 계정 관리 명령의 감독 쪽 처리기(README "계정"). 읽기 둘(accounts, account-status)과 장부 쓰기마다 명령 하나다: 고르기(setAccountPick),
// 자동으로 되돌리기(clearAccountPick), 구독 잠금 풀기(releaseAccountLock), 거절당해 기다리는 역할 풀기(releaseAccountWait).
// 고르기는 장부에 적기만 한다. 도는 실행을 바꾸거나 끝내지 않는다.
//
// 쓰기의 차례(한 동기 구간): 칸 검사 → 상태 읽기 → 시각(하한을 올리지 않는 읽기) → 계정 읽기 → 거절 판단 → 쓰기 함수 꺼내기 → 문 → 호출 하나 → 기록 한 줄.
// 고르기는 거절 판단 뒤에 문을 먼저 지나고, 하한을 올리는 시계로 고른 때를 정해 거절 판단을 한 번 더 한다.
// 함정:
// - 고른 때(pickNow)를 거절 판단과 문보다 먼저 읽지 않는다. 하한을 올리므로, 벽시계가 튄 순간의 거절된 명령 하나가 배정을 멈춘다.
// - 이 파일에 await를 들이지 않는다. 계정 읽기와 쓰기 사이에 다른 장부 쓰기가 끼면 그 사이에 잠긴 계정을 고르게 된다.
// - 계정 읽기(peekAccounts)를 거치지 않고 쓰지 않는다. 계정 표가 없는 옛 장부에 바로 쓰면 장부 전체가 고장으로 표시되고 감독이 끝난다.
import { type AccountView, candidatesIn, type Ledger, LedgerInputError, type Read } from "../../ledger/index.ts";
import { type AccountOrder, candidatesFor, chooseCandidate, type ManualPick, methodsOf, SEATS } from "../accounts/choose.ts";
import type { AccountRegistry } from "../accounts/registry.ts";
import {
  ACCOUNT_ALIAS,
  ACCOUNT_CAUSES,
  ACCOUNT_FIELDS,
  ACCOUNT_METHODS,
  ACCOUNT_PICK_MINUTES,
  ACCOUNT_SEAT_NAMES,
  ACCOUNT_WAIT_CAUSES,
  type AccountAction,
  type AccountCommand,
  type AccountMethodName,
  type AccountOutcome,
  type AccountRow,
  type Accounts,
  type AccountSeatName,
  type AccountSeatRow,
  type AccountWrite,
  ADMIN_LIMITS,
  type AdminArgs,
  type AdminReply,
  encodeReply,
  LEDGER_REFUSALS,
  type LedgerRefusal,
  type RefusedReason,
  type UnknownReason,
} from "./protocol.ts";
import type { ReleasePorts } from "./release.ts";
import { type AdminSources, readStatus } from "./status.ts";

// 감독 로그 한 줄의 칸. account는 등록이나 장부에 있는 이름일 때만 싣는다: 잘못 붙여 넣은 글이 로그로 나가지 않게.
export type AccountNote = {
  readonly command: AccountWrite;
  readonly account: string | null;
  readonly seat: AccountSeatName | null;
  readonly result: AccountOutcome | "refused" | "unknown";
  readonly reason: string | null;
};

export interface AccountLedger extends Pick<Ledger, "setAccountPick" | "clearAccountPick" | "releaseAccountLock" | "releaseAccountWait"> {
  // 계정 표를 한 번에 읽는다(ledger/accounts.ts의 readAccountView). 실패해도 장부를 고장으로 표시하지 않고 접수 허가를 버리지 않아야 한다.
  readonly peekAccounts: () => Read<AccountView>;
}

export interface AccountPorts {
  readonly ledger: AccountLedger;
  readonly registry: AccountRegistry;
  // 이 감독이 고른 계정으로 실제로 바꾸는가. 거짓이면 고르기는 장부에만 남고 고정 계정이 계속 돈다. 답에 그대로 실어 CLI가 거짓 약속을 하지 않게 한다.
  readonly switching: boolean;
  // 고른 때를 읽는 시계. 공유 시계의 하한을 올리는 읽기(SharedClock.now)여야 한다: 하한이 그대로면 고른 뒤 물러난 시계로 적힌 거절이
  // 고른 때보다 이르게 남아, 거절을 모르고 고른 선택이 그 거절을 넘는 예외가 된다. 쓸 수 있는 선택일 때만 부른다.
  readonly pickNow: () => number;
  // 자리 풀기와 같은 문.
  readonly gate: ReleasePorts["gate"];
  // 던져도 답은 그대로다.
  readonly note: (fields: AccountNote) => void;
}

interface Target {
  readonly account: string | null;
  readonly method: AccountMethodName | null;
  readonly seat: AccountSeatName | null;
}
interface Parsed extends Target {
  readonly minutes: number;
}

const refused = (reason: RefusedReason): AdminReply => ({ kind: "refused", reason });
const unknown = (reason: UnknownReason): AdminReply => ({ kind: "unknown", reason });
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const among = <T extends string>(value: unknown, list: readonly T[]): T | undefined => list.find((known) => known === value);
const NO_ORDER: AccountOrder = { credits: [], subscriptions: [] };
const MINUTE = 60_000;

// 칸이 정확히 그 명령의 것이고 꼴이 맞을 때만 읽는다. minutes의 범위는 여기서 보지 않는다(거절의 이름이 다르다).
function parse(command: AccountCommand, args: AdminArgs): Parsed | null {
  const names = ACCOUNT_FIELDS[command].filter((name) => name !== "minutes" || Object.hasOwn(args, name));
  if (Object.keys(args).length !== names.length || !names.every((name) => Object.hasOwn(args, name))) return null;
  const account = names.includes("account") ? (typeof args.account === "string" && ACCOUNT_ALIAS.test(args.account) ? args.account : undefined) : null;
  const method = names.includes("method") ? among(args.method, ACCOUNT_METHODS) : command === "account-resume" ? "subscription" : null;
  const seat = names.includes("seat") ? among(args.seat, ACCOUNT_SEAT_NAMES) : null;
  const minutes = !names.includes("minutes") ? ACCOUNT_PICK_MINUTES.standard : typeof args.minutes === "string" && /^(0|[1-9][0-9]{0,8})$/.test(args.minutes) ? Number(args.minutes) : undefined;
  return account === undefined || method === undefined || seat === undefined || minutes === undefined ? null : { account, method, seat, minutes };
}

const isRegistered = (registry: AccountRegistry, account: string) => registry.registered.some((known) => known.account === account);
const isKnown = (registry: AccountRegistry, view: AccountView, account: string) =>
  isRegistered(registry, account) || [...view.states, ...view.refusals].some((row) => row.account === account) || view.picks.some(({ manual }) => manual.pick.account === account);

// 그 역할의 다음 후보. 실제로 고르는 쪽과 같은 두 함수(candidatesIn, chooseCandidate)로 센다.
function chosen(registry: AccountRegistry, view: AccountView, seat: AccountSeatName, now: number, manual?: ManualPick) {
  const read = candidatesIn(view, { seat, registered: registry.registered });
  return { pick: read.manual, choice: chooseCandidate({ seat, order: registry.orders[seat] ?? NO_ORDER, accounts: read.accounts, manual: manual ?? read.manual, now }) };
}

// ---- 읽기 ----

// 등록된 줄 다음에 등록 밖의 줄이 온다.
function rowsOf(registry: AccountRegistry, view: AccountView): AccountRow[] {
  const keys = new Map<string, { account: string; method: AccountMethodName; registered: boolean; enabled: boolean }>();
  const add = (row: { account: string; method: AccountMethodName }, registered: boolean, enabled: boolean) => {
    const key = `${row.account}/${row.method}`;
    if (!keys.has(key)) keys.set(key, { account: row.account, method: row.method, registered, enabled });
  };
  for (const row of registry.registered) add(row, true, row.enabled);
  for (const row of [...view.states, ...view.refusals, ...view.picks.map(({ manual }) => manual.pick)]) add(row, false, false);
  return [...keys.values()].map((key) => {
    const mine = (row: { account: string; method: string }) => row.account === key.account && row.method === key.method;
    const state = view.states.find(mine);
    const block = state?.block ?? null;
    return {
      ...key,
      state: block === null || block.state === "waiting" ? "none" : block.state,
      cause: among(state?.cause, ACCOUNT_CAUSES) ?? null,
      seenAt: state?.failedAt ?? null,
      recheckAt: block !== null && "recheckAt" in block ? block.recheckAt : null,
      lastSuccessAt: state?.lastSuccessAt ?? null,
      waits: view.refusals.flatMap((row) => {
        const cause = among(row.cause, ACCOUNT_WAIT_CAUSES);
        return mine(row) && row.releasedAt === null && cause !== undefined ? [{ seat: row.block.seat, cause, since: row.block.since }] : [];
      }),
    };
  });
}

function seatsOf(registry: AccountRegistry, view: AccountView, now: number): AccountSeatRow[] {
  return SEATS.filter((seat) => methodsOf(seat).length > 0 || view.picks.some((row) => row.seat === seat)).map((seat) => {
    const { pick, choice } = chosen(registry, view, seat, now);
    if (choice.kind === "none" && choice.reason === "clock_invalid") throw new RangeError("clock");
    return {
      seat,
      next: choice.kind === "candidate" ? { account: choice.candidate.account, method: choice.candidate.method } : null,
      idle: choice.kind === "none" && choice.reason !== "clock_invalid" ? choice.reason : null,
      manual: choice.manual,
      pick: pick === null ? null : { ...pick.pick, pickedAt: pick.pickedAt, until: pick.until },
    };
  });
}

const BYTES = new TextEncoder();

// 상한을 넘을 때 줄을 남기는 순위. 작은 것부터 뺀다. 등록된 계정의 이름은 설정에도 있지만 등록 밖의 이름은 이 목록에만 있으므로, 막힌 줄은
// 등록된 것을 먼저 뺀다. 역할을 기다리게 하는 등록 밖의 줄이 맨 뒤다: 빠지면 관리자가 멈춘 까닭인 계정의 이름을 알 길이 없다.
function keepRank({ registered, state, waits }: AccountRow): number {
  if (state === "none" && waits.length === 0) return registered ? 0 : 1;
  return (registered ? 2 : 4) + (waits.length > 0 ? 1 : 0);
}

// 답 한 줄이 상한 안에 들도록 계정 줄을 뺀다. 순위가 같으면 뒤의 줄부터 뺀다.
export function fitAccounts(accounts: Accounts): Accounts {
  let fitted = accounts;
  while (fitted.accounts.length > 0 && BYTES.encode(encodeReply({ kind: "accounts", accounts: fitted })).length > ADMIN_LIMITS.replyMaxBytes) {
    const lowest = Math.min(...fitted.accounts.map(keepRank));
    const drop = fitted.accounts.findLastIndex((row) => keepRank(row) === lowest);
    fitted = { ...fitted, accounts: fitted.accounts.filter((_, index) => index !== drop), omitted: fitted.omitted + 1 };
  }
  return fitted;
}

const timeOf = (at: number): number | null => (Number.isSafeInteger(at) && at > 0 ? at : null);

function clockOf(sources: AdminSources): number | null {
  const clock = sources.now();
  return clock.state === "ok" ? timeOf(clock.at) : null;
}

// 공유 시계의 now는 원천이 던지면 던지고, 무효 값이면 그 값을 그대로 낸다.
function pickTimeOf(ports: AccountPorts): number | null {
  try {
    return timeOf(ports.pickNow());
  } catch {
    return null;
  }
}

export function accountReadHandler(command: "accounts" | "account-status", sources: AdminSources, ports: AccountPorts): (args: AdminArgs) => AdminReply {
  return (args) => {
    const only = command === "accounts" ? null : (parse(command, args)?.account ?? undefined);
    if (only === undefined || (only === null && Object.keys(args).length !== 0)) return refused("malformed");
    try {
      if (sources.progress().restored !== true) return unknown("restore_not_done");
      const now = clockOf(sources);
      if (now === null) return unknown("clock_unavailable");
      const read = ports.ledger.peekAccounts();
      if (read.known !== true) return unknown("ledger_unreadable");
      const { registry, switching } = ports;
      if (only !== null && !isKnown(registry, read.value, only)) return refused("account_unknown");
      const accounts = rowsOf(registry, read.value).filter((row) => only === null || row.account === only);
      const { source, creditsEnabled } = registry;
      return { kind: "accounts", accounts: fitAccounts({ at: now, source, switching, creditsEnabled, accounts, seats: seatsOf(registry, read.value, now), omitted: 0 }) };
    } catch {
      return unknown("read_threw");
    }
  };
}

// ---- 쓰기 ----

type NewPick = { readonly account: string; readonly method: AccountMethodName; readonly seat: AccountSeatName; readonly pickedAt: number; readonly until: number };

// 고를 수 없는 까닭. 앞에서 걸리면 뒤를 보지 않는다.
function pickRefusal(registry: AccountRegistry, view: AccountView, pick: NewPick): RefusedReason | null {
  const { account, method, seat, pickedAt } = pick;
  const same = (row: { account: string; method: string }) => row.account === account && row.method === method;
  if (!methodsOf(seat).includes(method)) return "method_not_allowed";
  const entry = registry.registered.find(same);
  if (entry === undefined) return "account_not_registered";
  if (!entry.enabled) return "account_disabled";
  if (method === "api_key" && !registry.creditsEnabled) return "credits_disabled";
  if (!candidatesFor(seat, registry.orders[seat] ?? NO_ORDER).some(same)) return "not_in_order";
  if (view.states.some((row) => same(row) && row.block?.state === "locked")) return "method_locked";
  const waits = view.refusals.filter((row) => row.releasedAt === null && row.block.seat === seat);
  if (waits.some(same)) return "account_waiting";
  // 거절보다 뒤에 고른 선택만 그 거절을 넘는다. 시계가 물러나 있으면 적어도 쓰이지 않는 선택이 된다.
  return waits.some((row) => row.block.since >= pickedAt) ? "clock_behind" : null;
}

// 장부의 답에서 outcome을 읽는다. 꼴이 다르면 무엇이 적혔는지 모른다.
function outcomeOf(command: AccountWrite, written: Record<string, unknown>): AccountOutcome | null {
  if (command === "account-use") return "picked";
  const done = command === "account-auto" ? written.cleared : written.released;
  if (typeof done !== "boolean") return null;
  if (command === "account-auto") return done ? "pick_cleared" : "nothing_to_clear";
  if (command === "account-unlock") return done ? "unlocked" : "nothing_to_unlock";
  return done ? "resumed" : "nothing_to_resume";
}

// limit은 관리 소켓이 이 요청 한 줄에 정한 기한이다. 쓰기는 그 기한 정각 전에만 부른다.
export function accountWriteHandler(command: AccountWrite, sources: AdminSources, ports: AccountPorts): (args: AdminArgs, limit: number) => AdminReply {
  const answer = (args: AdminArgs, limit: number): { readonly target: Pick<Target, "account" | "seat">; readonly reply: AdminReply } => {
    let target: Pick<Target, "account" | "seat"> = { account: null, seat: null };
    const end = (reply: AdminReply) => ({ target, reply });
    const parsed = parse(command, args);
    if (parsed === null) return end(refused("malformed"));
    const { account, method, seat, minutes } = parsed;
    target = { account: null, seat };
    if (command === "account-unlock" && method !== "subscription") return end(refused("unlock_subscription_only"));
    if (command === "account-use" && (minutes < 1 || minutes > ACCOUNT_PICK_MINUTES.max)) return end(refused("duration_out_of_range"));
    let calling = false;
    try {
      const status = readStatus(sources);
      if (!status.known) return end(unknown(status.reason));
      if (!status.status.alive) return end(refused("not_alive"));
      const now = clockOf(sources);
      if (now === null) return end(unknown("clock_unavailable"));
      const ledger = ports.ledger;
      const read = ledger.peekAccounts();
      if (read.known !== true) return end(unknown("ledger_unreadable"));
      const { registry, switching } = ports;
      if (account !== null && isKnown(registry, read.value, account)) target = { account, seat };
      const shut = (): AdminReply | null => {
        const gate = ports.gate(limit);
        if (gate === "open") return null;
        return gate === "restore_not_done" ? unknown("restore_not_done") : refused(gate === "late" ? "late" : "not_alive");
      };
      let input: Record<string, unknown>;
      let action: Omit<AccountAction, "outcome"> = { account, method, seat, until: null, effect: null, switching };
      if (command === "account-use") {
        const pickAt = (at: number) => ({ account, method, seat, pickedAt: at, until: at + minutes * MINUTE }) as NewPick;
        const early = pickRefusal(registry, read.value, pickAt(now));
        if (early !== null) return end(refused(early));
        const closed = shut();
        if (closed !== null) return end(closed);
        const at = pickTimeOf(ports);
        if (at === null) return end(unknown("clock_unavailable"));
        // 두 읽기 사이에 벽시계가 물러나면 고른 때가 앞의 판단보다 이르다. 적을 값으로 다시 본다.
        const pick = pickAt(at);
        const refusal = pickRefusal(registry, read.value, pick);
        if (refusal !== null) return end(refused(refusal));
        const { choice } = chosen(registry, read.value, pick.seat, at, { pick: { account: pick.account, method: pick.method }, pickedAt: pick.pickedAt, until: pick.until });
        action = { ...action, until: pick.until, effect: choice.manual === "used" ? "used" : "blocked" };
        input = { ...pick, now: at };
      } else {
        if (account !== null && target.account === null) return end(refused("account_unknown"));
        input = command === "account-auto" ? { seat } : command === "account-unlock" ? { account, method, now } : { account, method, seat, now };
      }
      const write =
        command === "account-use" ? ledger.setAccountPick : command === "account-auto" ? ledger.clearAccountPick : command === "account-unlock" ? ledger.releaseAccountLock : ledger.releaseAccountWait;
      if (typeof write !== "function") return end(unknown("read_threw"));
      const closed = shut();
      if (closed !== null) return end(closed);
      calling = true;
      const written: unknown = (write as (input: unknown) => unknown).call(ledger, input);
      if (!isRecord(written)) return end(unknown("write_unknown"));
      if (written.ok === false) {
        const refusal = among(written.reason, LEDGER_REFUSALS) as LedgerRefusal | undefined;
        return end(refusal === undefined ? unknown("write_unknown") : { kind: "refused", reason: "ledger_refused", refusal });
      }
      const outcome = written.ok === true ? outcomeOf(command, written) : null;
      return end(outcome === null ? unknown("write_unknown") : { kind: "account_action", action: { outcome, ...action } });
    } catch (error) {
      // 장부의 입력 오류는 트랜잭션을 열기 전에 던진다. 적힌 것이 없다.
      if (calling && error instanceof LedgerInputError) return end(refused("malformed"));
      return end(unknown(calling ? "write_unknown" : "read_threw"));
    }
  };
  return (args, limit) => {
    const { target, reply } = answer(args, limit);
    try {
      const result = reply.kind === "account_action" ? reply.action.outcome : reply.kind === "refused" ? "refused" : "unknown";
      const reason = reply.kind === "refused" ? (reply.refusal ?? reply.reason) : reply.kind === "unknown" ? reply.reason : null;
      ports.note({ command, account: target.account, seat: target.seat, result, reason });
    } catch {
      // 기록 실패는 답에 영향을 주지 않는다.
    }
    return reply;
  };
}
