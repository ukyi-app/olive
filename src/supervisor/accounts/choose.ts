// 판정이 계정에 남길 상태와 다시 확인할 때를 계산하고, 역할의 순서에서 다음 후보 하나를 고른다.
// 지금 시각도 상태도 인자로 받는다. 비상 정지와 "한 후보의 확인은 한 실행만"은 부르는 쪽이 지킨다.
import type { Role } from "../../contract/v1/index.ts";
import { type AuthMethod, ROLE_POLICIES } from "../roles/policy.ts";
import type { AccountRef } from "./fixed.ts";
import type { Verdict } from "./judge.ts";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const RESET_MARGIN = MINUTE;
const RETRY = 30 * MINUTE;
// 도구가 준 시각을 믿는 범위. 가장 긴 한도가 한 달이다. 단위가 바뀐 값을 믿으면 그 계정이 영영 빠진다.
const OPENS_WITHIN = 32 * DAY;

export type TimedState = "limited" | "spend_limited" | "exhausted" | "held";
// locked는 관리자가 풀 때까지, waiting은 접근 정책이나 구독 결제가 풀릴 때까지다. 둘 다 시각으로 풀리지 않는다.
export type Block = { readonly state: "locked" } | { readonly state: "waiting" } | { readonly state: TimedState; readonly recheckAt: number };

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

export function recheckAt(state: TimedState, { failedAt, opensAt, grant }: Seen): number {
  const opens = opensAt !== null && opensAt > failedAt && opensAt <= failedAt + OPENS_WITHIN ? opensAt : null;
  // 날짜만 알면 그날이 지난 뒤다.
  const granted = grant === null ? null : grant.at + (grant.precision === "date" ? DAY : 0);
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

// 판정이 그 실행의 계정·방식에 남길 상태. null이면 계정 상태를 바꾸지 않는다.
export function blockAfter(verdict: Verdict, failedAt: number, grant: Grant | null): Block | null {
  if (verdict.place === "none") return null;
  if (verdict.kind === "lock") return { state: "locked" };
  if (verdict.kind === "wait") return { state: "waiting" };
  const state = verdict.kind === "unknown" ? "held" : verdict.place === "subscription" ? "limited" : "spend_limited";
  return { state, recheckAt: recheckAt(state, { failedAt, opensAt: verdict.opensAt, grant }) };
}

export type Seat = "orchestrator" | Role;

export interface AccountOrder {
  // 계정 이름의 차례. 이름은 설정에서 온다.
  readonly credits: readonly string[];
  readonly subscriptions: readonly string[];
  // 크레딧 후보를 켠다. true가 아니면 꺼져 있다.
  readonly creditsEnabled?: boolean;
}

export function candidatesFor(seat: Seat, order: AccountOrder): AccountRef[] {
  const methods: readonly AuthMethod[] = seat === "orchestrator" ? ["subscription"] : Object.hasOwn(ROLE_POLICIES, seat) ? ROLE_POLICIES[seat].methods : [];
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
  readonly until: number;
}

// refused는 끝 시각이 없거나 그 역할의 순서에 없는 후보라 받지 않은 것이다. blocked는 고른 계정이 막혀 순서로 돌아간 것이다.
export type ManualOutcome = "none" | "used" | "blocked" | "expired" | "refused";

export type Choice = { readonly manual: ManualOutcome } & (
  // confirming이면 다시 확인할 때가 된 후보다. 상태는 실제 일이 성공한 뒤에 지운다.
  | { readonly kind: "candidate"; readonly candidate: AccountRef; readonly confirming: boolean }
  // recheckAt은 가장 이른 확인 때다. 시각으로 풀릴 후보가 없으면 null이다.
  | { readonly kind: "none"; readonly reason: "no_candidate" | "all_blocked" | "account_waiting"; readonly recheckAt: number | null }
);

const same = (a: AccountRef, b: AccountRef): boolean => a.account === b.account && a.method === b.method;

function acceptManual(manual: ManualPick | null, order: readonly AccountRef[], now: number): ManualOutcome {
  if (manual === null) return "none";
  if (!Number.isFinite(manual.until) || !order.some((candidate) => same(candidate, manual.pick))) return "refused";
  return now < manual.until ? "used" : "expired";
}

export function chooseCandidate(input: {
  readonly seat: Seat;
  readonly order: AccountOrder;
  readonly accounts: readonly AccountStatus[];
  readonly manual: ManualPick | null;
  readonly now: number;
}): Choice {
  const { manual, now } = input;
  const order = candidatesFor(input.seat, input.order);
  const accepted = acceptManual(manual, order, now);
  const picked = accepted === "used" && manual !== null ? manual.pick : null;
  const line = picked === null ? order : [picked, ...order.filter((candidate) => !same(candidate, picked))];
  let known = false;
  let earliest: number | null = null;
  const outcome = (candidate: AccountRef | null): ManualOutcome => (picked === null || (candidate !== null && same(candidate, picked)) ? accepted : "blocked");
  for (const { account, method } of line) {
    const candidate = { account, method };
    const row = input.accounts.find((status) => same(status, candidate));
    if (row === undefined || row.enabled !== true) continue;
    known = true;
    // 기다리는 계정은 건너뛰지 않는다. 건너뛰면 한 조직의 접근 정책 거절을 다른 계정으로 돌아가는 길이 된다.
    if (row.blocks.some(({ state }) => state === "waiting")) return { kind: "none", reason: "account_waiting", recheckAt: earliest, manual: outcome(null) };
    const until = Math.max(-Infinity, ...row.blocks.map((block) => (block.state === "locked" || block.state === "waiting" ? Infinity : block.recheckAt)));
    if (until <= now) return { kind: "candidate", candidate, confirming: row.blocks.length > 0, manual: outcome(candidate) };
    if (Number.isFinite(until)) earliest = Math.min(earliest ?? Infinity, until);
  }
  return { kind: "none", reason: known ? "all_blocked" : "no_candidate", recheckAt: earliest, manual: outcome(null) };
}
