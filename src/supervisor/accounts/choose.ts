// 판정이 계정에 남길 상태와 다시 확인할 때를 계산하고, 역할의 순서에서 다음 후보 하나를 고른다.
// 지금 시각도 상태도 인자로 받는다. 비상 정지와 "한 후보의 확인은 한 실행만"은 부르는 쪽이 지킨다.
import { type Role, ROLES } from "../../contract/v1/index.ts";
import { type AuthMethod, ROLE_POLICIES } from "../roles/policy.ts";
import type { AccountRef } from "./fixed.ts";
import { isTime, type Verdict } from "./judge.ts";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const RESET_MARGIN = MINUTE;
const RETRY = 30 * MINUTE;
// 도구가 준 시각을 믿는 범위. 가장 긴 한도가 한 달이다. 단위가 바뀐 값을 믿으면 그 계정이 영영 빠진다.
const OPENS_WITHIN = 32 * DAY;

export type Seat = "orchestrator" | Role;
export const SEATS: readonly Seat[] = ["orchestrator", ...ROLES];
// 그 역할이 쓸 수 있는 방식.
export const methodsOf = (seat: Seat): readonly AuthMethod[] => (seat === "orchestrator" ? ["subscription"] : Object.hasOwn(ROLE_POLICIES, seat) ? ROLE_POLICIES[seat].methods : []);
const isSeat = (value: unknown): value is Seat => value === "orchestrator" || (typeof value === "string" && Object.hasOwn(ROLE_POLICIES, value));

const TIMED_STATES = ["limited", "spend_limited", "exhausted", "held"] as const;
export type TimedState = (typeof TIMED_STATES)[number];
// locked와 waiting은 시각이나 성공으로 풀리지 않는다. 관리자가 풀면 그 줄이 빠진다.
// waiting은 seat가 since에 접근 정책이나 구독 결제로 거절당한 것이다. 그 역할만 막는다.
export type Block =
  | { readonly state: "locked" }
  | { readonly state: "waiting"; readonly seat: Seat; readonly since: number }
  | { readonly state: TimedState; readonly recheckAt: number };

// 그 계정에 다음 크레딧이 들어올 예정. date면 at은 그날의 00:00 UTC다.
export interface Grant {
  readonly at: number;
  readonly precision: "date" | "time";
}

export interface Seen {
  readonly failedAt: number;
  readonly opensAt: number | null;
  readonly grant: Grant | null;
}

// 실패한 때가 무효면 NaN이고, 그 값이 든 행은 깨진 행이라 쓰이지 않는다.
export function recheckAt(state: TimedState, { failedAt, opensAt, grant }: Seen): number {
  if (!isTime(failedAt)) return Number.NaN;
  const opens = isTime(opensAt) && opensAt > failedAt && opensAt <= failedAt + OPENS_WITHIN ? opensAt : null;
  // 날짜만 알면 그날이 지난 뒤다.
  const due = grant !== null && isTime(grant.at) ? grant.at + (grant.precision === "date" ? DAY : 0) : null;
  const granted = isTime(due) ? due : null;
  const ahead = granted !== null && granted > failedAt ? granted : null;
  switch (state) {
    case "limited":
      return opens === null ? failedAt + RETRY : opens + RESET_MARGIN;
    case "spend_limited":
      return opens ?? failedAt + RETRY;
    case "exhausted":
      // 예정일이 지났는데 들어오지 않았으면 짧게, 예정일을 모르면 하루 뒤에 본다.
      return ahead ?? failedAt + (granted === null ? DAY : RETRY);
    case "held":
      return Math.min(failedAt + DAY, ahead ?? Infinity);
  }
}

// 다시 확인할 때가 도구가 준 풀리는 시각에서 나왔으면 그 때, 짐작이면 null이다. 장부에는 풀리는 시각이 따로 없어 시각을 모를 때의 계산과 견준다.
// 함정: 짐작한 한도 위에 더 일찍 풀리는 한도가 겹치면 장부가 실패한 때만 뒤로 옮겨(src/ledger/accounts.ts의 recordFailure) 짐작이 진짜로 보인다. 그 때는
// 실제로 풀리는 시각보다 늦은 쪽으로만 틀린다.
export function knownRecheck(block: Block, failedAt: number): number | null {
  if (block.state !== "limited" && block.state !== "spend_limited") return null;
  return isTime(block.recheckAt) && block.recheckAt !== recheckAt(block.state, { failedAt, opensAt: null, grant: null }) ? block.recheckAt : null;
}

// 판정이 그 실행의 계정·방식에 남길 상태. null이면 계정 상태를 바꾸지 않는다.
export function blockAfter(verdict: Verdict, seat: Seat, failedAt: number, grant: Grant | null): Block | null {
  if (verdict.place === "none") return null;
  if (verdict.kind === "lock") return { state: "locked" };
  if (verdict.kind === "wait") return { state: "waiting", seat, since: failedAt };
  const state = verdict.kind === "unknown" ? "held" : verdict.place === "subscription" ? "limited" : "spend_limited";
  return { state, recheckAt: recheckAt(state, { failedAt, opensAt: verdict.opensAt, grant }) };
}

export interface AccountOrder {
  // 계정 이름의 차례. 이름은 설정에서 온다.
  readonly credits: readonly string[];
  readonly subscriptions: readonly string[];
  // 크레딧 후보를 켠다. true가 아니면 꺼져 있다.
  readonly creditsEnabled?: boolean;
}

export function candidatesFor(seat: Seat, order: AccountOrder): AccountRef[] {
  const methods = methodsOf(seat);
  const line = (method: AuthMethod, accounts: readonly string[]) => (methods.includes(method) ? accounts.map((account) => ({ account, method })) : []);
  return [...line("api_key", order.creditsEnabled === true ? order.credits : []), ...line("subscription", order.subscriptions)];
}

// 등록된 계정·방식 하나. 여기 없는 후보는 쓰지 않는다. 한 방식의 상태는 같은 계정의 다른 방식에 걸리지 않는다.
export interface AccountStatus extends AccountRef {
  readonly enabled: boolean;
  readonly blocks: readonly Block[];
}

export interface ManualPick {
  readonly pick: AccountRef;
  // 고른 때. 거절보다 앞선 선택은 그 거절을 넘지 못한다.
  readonly pickedAt: number;
  readonly until: number;
}

// refused는 시각이 무효하거나 그 역할의 순서에 없는 후보라 받지 않은 것이다. blocked는 받았지만 그 계정을 쓰지 못한 것이다.
export type ManualOutcome = "none" | "used" | "blocked" | "expired" | "refused";

export type Choice = { readonly manual: ManualOutcome } & (
  // confirming이면 다시 확인할 때가 된 후보다. 시각이 있는 상태만 실제 일이 성공한 뒤에 지운다.
  | { readonly kind: "candidate"; readonly candidate: AccountRef; readonly confirming: boolean }
  // recheckAt은 가장 이른 확인 때다. 시각으로 풀릴 후보가 없으면 null이다. clock_invalid면 수동 선택도 보지 않았다.
  | { readonly kind: "none"; readonly reason: "no_candidate" | "all_blocked" | "account_waiting" | "clock_invalid"; readonly recheckAt: number | null }
);

// 장부의 실행 줄은 방식을 글자로만 가진다.
interface AccountKey {
  readonly account: string;
  readonly method: string;
}
export const sameAccount = (a: AccountKey, b: AccountKey): boolean => a.account === b.account && a.method === b.method;

function acceptManual(manual: ManualPick | null, order: readonly AccountRef[], now: number): ManualOutcome {
  if (manual === null) return "none";
  // 앞날의 고른 때를 받으면 아직 오지 않은 거절까지 넘는다.
  if (!isTime(manual.until) || !isTime(manual.pickedAt) || manual.pickedAt > now || !order.some((candidate) => sameAccount(candidate, manual.pick))) return "refused";
  return now < manual.until ? "used" : "expired";
}

// 이 역할이 거절당한 때. 이 역할의 거절이 아니면 0이고, 누가 언제 당했는지 읽을 수 없으면 가장 늦은 거절(Infinity)로 본다.
function refusedAt(block: Block, seat: Seat): number {
  if (block.state !== "waiting" || (block.seat !== seat && isSeat(block.seat))) return 0;
  return isTime(block.since) ? block.since : Infinity;
}

// 그 상태가 이 역할을 막는 끝. 시각으로 풀리지 않거나 깨진 행이면 Infinity다.
function blockedUntil(block: Block, seat: Seat): number {
  if (block.state === "locked") return Infinity;
  if (block.state === "waiting") return refusedAt(block, seat) === 0 && isTime(block.since) ? 0 : Infinity;
  return TIMED_STATES.includes(block.state) && isTime(block.recheckAt) ? block.recheckAt : Infinity;
}

export function chooseCandidate(input: {
  readonly seat: Seat;
  readonly order: AccountOrder;
  readonly accounts: readonly AccountStatus[];
  readonly manual: ManualPick | null;
  readonly now: number;
}): Choice {
  const { manual, now, seat } = input;
  if (!isTime(now)) return { kind: "none", reason: "clock_invalid", recheckAt: null, manual: "none" };
  const order = candidatesFor(seat, input.order);
  const accepted = acceptManual(manual, order, now);
  const live = accepted === "used" ? manual : null;
  // 이 역할이 거절당했으면 순서를 돌지 않는다. 돌면 접근 정책 거절을 다른 계정으로 돌아가는 길이 된다.
  // 모든 거절보다 뒤에 고른 계정 하나만 예외다. 꺼졌거나 순서에서 빠진 계정의 거절도 센다.
  const refused = Math.max(0, ...input.accounts.flatMap(({ blocks }) => blocks.map((block) => refusedAt(block, seat))));
  const rest = refused > 0 ? [] : order;
  const line = live !== null && live.pickedAt > refused ? [live.pick, ...rest.filter((candidate) => !sameAccount(candidate, live.pick))] : rest;
  let known = false;
  let earliest: number | null = null;
  const outcome = (candidate: AccountRef | null): ManualOutcome => (live === null || (candidate !== null && sameAccount(candidate, live.pick)) ? accepted : "blocked");
  for (const { account, method } of line) {
    const candidate = { account, method };
    const row = input.accounts.find((status) => sameAccount(status, candidate));
    if (row === undefined || row.enabled !== true) continue;
    known = true;
    const until = Math.max(0, ...row.blocks.map((block) => blockedUntil(block, seat)));
    if (until <= now) return { kind: "candidate", candidate, confirming: until > 0, manual: outcome(candidate) };
    if (Number.isFinite(until)) earliest = Math.min(earliest ?? Infinity, until);
  }
  return { kind: "none", reason: refused > 0 ? "account_waiting" : known ? "all_blocked" : "no_candidate", recheckAt: earliest, manual: outcome(null) };
}
