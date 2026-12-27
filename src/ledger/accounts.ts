// 계정 상태(판 20)의 값 확인과 SQL. 트랜잭션, 장부의 건강, 거절은 부르는 쪽(ledger.ts의 Ledger)이 맡는다.
// 상태를 정하는 계산은 src/supervisor/accounts/에 있고 장부는 그 폴더를 import하지 않는다. 그래서 상태·까닭의 이름을 여기 다시 두고,
// 이관의 목록과 같은지, 계산이 내는 짝과 같은지는 test/ledger/ledger-v20.test.ts가 대조한다.
import type { Database } from "bun:sqlite";
import { type Role, ROLES } from "../contract/v1/index.ts";
import { LedgerUnavailableError } from "./errors.ts";
import { ACCOUNT, AUTH_METHODS, bool, exact, LedgerInputError, oneOf, str, time, UUID } from "./input.ts";

export type AccountMethod = (typeof AUTH_METHODS)[number];
export type AccountSeat = "orchestrator" | Role;
export const ACCOUNT_SEATS: readonly AccountSeat[] = ["orchestrator", ...ROLES];
const STATES = ["locked", "waiting", "limited", "spend_limited", "exhausted", "held"] as const;
type State = (typeof STATES)[number];

// 방식:상태:까닭. 이 밖의 짝은 적지도 읽지도 않는다.
export const ACCOUNT_BLOCK_KINDS = [
  "subscription:limited:rate_limit",
  "subscription:limited:usage_limit_reached",
  "subscription:locked:subscription_auth_failed",
  "api_key:locked:api_auth_failed",
  "api_key:spend_limited:workspace_spend_limit",
  "api_key:held:api_billing_unclear",
  "api_key:exhausted:",
  "subscription:waiting:access_policy",
  "subscription:waiting:subscription_billing",
] as const;
const fits = (method: string, state: string, cause: string | null) => cause !== "" && (ACCOUNT_BLOCK_KINDS as readonly string[]).includes(`${method}:${state}:${cause ?? ""}`);

export const ACCOUNT_GRANT_SOURCES = ["console_expiry", "admin_input"] as const;
const PRECISIONS = ["date", "time"] as const;
const DAY = 86_400_000;

// 아래 넷은 src/supervisor/accounts/choose.ts의 Block·AccountStatus·ManualPick·Grant에 그대로 들어가는 꼴이다.
export type AccountBlock =
  | { readonly state: "locked" }
  | { readonly state: "waiting"; readonly seat: AccountSeat; readonly since: number }
  | { readonly state: Exclude<State, "locked" | "waiting">; readonly recheckAt: number };
export interface AccountEntry {
  readonly account: string;
  readonly method: AccountMethod;
  readonly enabled: boolean;
  readonly blocks: readonly AccountBlock[];
}
export interface AccountPick {
  readonly pick: { readonly account: string; readonly method: AccountMethod };
  readonly pickedAt: number;
  readonly until: number;
}
export interface AccountGrant {
  readonly at: number;
  readonly precision: (typeof PRECISIONS)[number];
  readonly source: (typeof ACCOUNT_GRANT_SOURCES)[number];
  readonly confirmedAt: number;
}

// 계정·방식·역할은 받지 않는다. 실행 줄에 고정된 것을 쓴다.
export interface AccountFailureInput {
  runId: string;
  // 판정의 까닭. exhausted만 null이다.
  cause: string | null;
  block: AccountBlock;
  // 감독이 그 실패를 처음 본 때. 되풀이해 적을 때도 같은 값이어야 같은 실패로 본다.
  failedAt: number;
  now: number;
}
// 적지 못한 실패를 처음 적으려 한 때와, 그때까지 이 장부 객체가 커밋한 해제의 수(Ledger.accountReleases).
export interface AccountFirstTry {
  readonly at: number;
  readonly releases: number;
}
export interface AccountSuccessInput {
  runId: string;
  succeededAt: number;
  now: number;
}
// 실패를 적은 답. 부르는 쪽의 다음 동작이 갈리는 만큼만 나눈다(src/supervisor/accounts/account-judge.md "장부").
// - recorded: 적었다. settled: 이미 적은 실패이거나, 뒤의 실패·성공·해제가 이미 앞선다.
// - recorded_clock_doubt: 적었다. 저장된 해제나 성공이 앞날이거나 실패, 해제, 지금이 모두 같은 때라, 이미 풀린 실패의 되풀이일 수도 있다.
// - kept_locked: 잠긴 계정에 온 다른 실패라 적지 않았다. 다시 확인할 때가 없다.
export type AccountFailureOutcome = "recorded" | "recorded_clock_doubt" | "settled" | "kept_locked";
// 성공을 적은 답. cleared: 시각이 있는 상태를 지웠다. nothing_to_clear: 그 성공보다 앞선 상태가 없다. kept_locked: 잠금은 그대로다.
export type AccountSuccessOutcome = "cleared" | "nothing_to_clear" | "kept_locked";
export interface AccountPickInput {
  seat: AccountSeat;
  account: string;
  method: AccountMethod;
  // 관리자가 고른 때. 적용된 때가 아니다.
  pickedAt: number;
  until: number;
  now: number;
}
export interface AccountGrantInput extends AccountGrant {
  account: string;
  now: number;
}
export interface AccountCandidatesInput {
  seat: AccountSeat;
  // 등록된 계정·방식. 장부에는 등록 표가 없어 부르는 쪽이 준다.
  registered: readonly { account: string; method: AccountMethod; enabled: boolean }[];
}
export interface AccountCandidates {
  readonly accounts: AccountEntry[];
  readonly manual: AccountPick | null;
}

// 계정 표 셋(상태, 거절, 수동 선택)의 모든 줄. 막는 것이 없는 줄(block이 null)과 푼 거절(releasedAt이 있음)도 싣는다.
export interface AccountView {
  readonly states: readonly {
    readonly account: string;
    readonly method: AccountMethod;
    readonly block: AccountBlock | null;
    readonly cause: string | null;
    // 막는 상태가 없으면 null이다.
    readonly failedAt: number | null;
    readonly lastSuccessAt: number | null;
  }[];
  readonly refusals: readonly {
    readonly account: string;
    readonly method: AccountMethod;
    readonly cause: string;
    readonly releasedAt: number | null;
    readonly block: Extract<AccountBlock, { state: "waiting" }>;
  }[];
  readonly picks: readonly { readonly seat: AccountSeat; readonly manual: AccountPick }[];
}

// 실행 줄이 고정한 계정과 역할.
export interface RunAccount {
  readonly runId: string;
  readonly account: string;
  readonly method: string;
  readonly seat: string;
}

// ---- 입력의 확인 ----

const accountOf = (value: unknown) => str(value, ACCOUNT, "account");
const methodOf = (value: unknown) => oneOf(value, AUTH_METHODS, "method");
const seatOf = (value: unknown) => oneOf(value, ACCOUNT_SEATS, "seat");
const maybe = <T>(value: unknown, read: (value: unknown) => T): T | null => (value === null ? null : read(value));

// 앞날의 때를 받으면 그때까지 오는 진짜 실패와 성공이 모두 더 오래된 것이 된다.
function past(at: number, now: number, where: string): void {
  if (at > now) throw new LedgerInputError(`${where}: 앞날이다`);
}

function blockOf(value: unknown, failedAt: number): AccountBlock {
  const state = oneOf((value as { state?: unknown } | null)?.state, STATES, "block.state");
  if (state === "locked") {
    exact(value, ["state"], "block");
    return { state };
  }
  if (state === "waiting") {
    const v = exact(value, ["state", "seat", "since"], "block");
    if (v.since !== failedAt) throw new LedgerInputError("block.since: 실패한 때와 다르다");
    return { state, seat: seatOf(v.seat), since: failedAt };
  }
  const recheckAt = time(exact(value, ["state", "recheckAt"], "block").recheckAt, "block.recheckAt");
  if (recheckAt <= failedAt) throw new LedgerInputError("block.recheckAt: 실패한 때보다 늦어야 한다");
  return { state, recheckAt };
}

export function failureInput(input: AccountFailureInput): AccountFailureInput {
  const v = exact(input, ["runId", "cause", "block", "failedAt", "now"], "recordAccountFailure");
  const failedAt = time(v.failedAt, "failedAt");
  const block = blockOf(v.block, failedAt);
  const cause = maybe(v.cause, String);
  if (!AUTH_METHODS.some((method) => fits(method, block.state, cause))) throw new LedgerInputError("cause: 그 상태의 까닭이 아니다");
  return { runId: str(v.runId, UUID, "runId"), cause, block, failedAt, now: time(v.now, "now") };
}

export function successInput(input: AccountSuccessInput): AccountSuccessInput {
  const v = exact(input, ["runId", "succeededAt", "now"], "recordAccountSuccess");
  return { runId: str(v.runId, UUID, "runId"), succeededAt: time(v.succeededAt, "succeededAt"), now: time(v.now, "now") };
}

export function lockInput(input: { account: string; method: AccountMethod; now: number }) {
  const v = exact(input, ["account", "method", "now"], "releaseAccountLock");
  return { account: accountOf(v.account), method: methodOf(v.method), now: time(v.now, "now") };
}

export function waitInput(input: { account: string; method: AccountMethod; seat: AccountSeat; now: number }) {
  const v = exact(input, ["account", "method", "seat", "now"], "releaseAccountWait");
  return { account: accountOf(v.account), method: methodOf(v.method), seat: seatOf(v.seat), now: time(v.now, "now") };
}

export function pickInput(input: AccountPickInput): AccountPickInput {
  const v = exact(input, ["seat", "account", "method", "pickedAt", "until", "now"], "setAccountPick");
  const pickedAt = time(v.pickedAt, "pickedAt");
  const until = time(v.until, "until");
  past(pickedAt, time(v.now, "now"), "pickedAt");
  if (until <= pickedAt) throw new LedgerInputError("until: 고른 때보다 늦어야 한다");
  return { seat: seatOf(v.seat), account: accountOf(v.account), method: methodOf(v.method), pickedAt, until, now: v.now as number };
}

export function pickSeat(input: { seat: AccountSeat }): AccountSeat {
  return seatOf(exact(input, ["seat"], "clearAccountPick").seat);
}

export function grantInput(input: AccountGrantInput): AccountGrantInput {
  const v = exact(input, ["account", "at", "precision", "source", "confirmedAt", "now"], "setAccountGrant");
  const grant = grantOf(v);
  past(grant.confirmedAt, time(v.now, "now"), "confirmedAt");
  return { account: accountOf(v.account), ...grant, now: v.now as number };
}

function grantOf(v: Record<string, unknown>): AccountGrant {
  const at = time(v.at, "at");
  const precision = oneOf(v.precision, PRECISIONS, "precision");
  if (precision === "date" && at % DAY !== 0) throw new LedgerInputError("at: 날짜만 알면 그날의 00:00 UTC다");
  return { at, precision, source: oneOf(v.source, ACCOUNT_GRANT_SOURCES, "source"), confirmedAt: time(v.confirmedAt, "confirmedAt") };
}

export function grantAccount(input: { account: string }): string {
  return accountOf(exact(input, ["account"], "accountGrant").account);
}

export function candidatesInput(input: AccountCandidatesInput): AccountCandidatesInput {
  const v = exact(input, ["seat", "registered"], "accountCandidates");
  if (!Array.isArray(v.registered)) throw new LedgerInputError("registered: 목록이 아니다");
  const registered = v.registered.map((entry: unknown) => {
    const e = exact(entry, ["account", "method", "enabled"], "registered");
    return { account: accountOf(e.account), method: methodOf(e.method), enabled: bool(e.enabled, "enabled") };
  });
  if (new Set(registered.map(keyOf)).size !== registered.length) throw new LedgerInputError("registered: 같은 계정·방식이 둘이다");
  return { seat: seatOf(v.seat), registered };
}

// ---- 줄의 확인 ----

interface StateRow {
  account: string;
  method: string;
  state: string | null;
  cause: string | null;
  run_id: string | null;
  failed_at: number | null;
  recheck_at: number | null;
  last_success_at: number | null;
  released_at: number | null;
}
interface RefusalRow {
  account: string;
  method: string;
  seat: string;
  cause: string;
  run_id: string;
  refused_at: number;
  released_at: number | null;
}
interface PickRow {
  seat: string;
  account: string;
  method: string;
  picked_at: number;
  until_at: number;
}

// 읽지 못하는 줄을 건너뛰면 막힌 계정이 쓸 수 있는 것으로 보인다. 그래서 줄 하나가 깨지면 그 읽기나 쓰기 전체를 거절한다.
function stored<T>(table: string, read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof LedgerInputError) throw new LedgerUnavailableError("corrupt", `${table}: 읽을 수 없는 줄(${error.message})`);
    throw error;
  }
}
function need(ok: boolean, what: string): void {
  if (!ok) throw new LedgerInputError(what);
}

const stateOf = (row: StateRow) =>
  stored("account_states", () => {
    const at = (value: unknown) => time(value, "시각");
    const [failedAt, recheckAt, lastSuccessAt, releasedAt] = [maybe(row.failed_at, at), maybe(row.recheck_at, at), maybe(row.last_success_at, at), maybe(row.released_at, at)];
    const base = { account: accountOf(row.account), method: methodOf(row.method), cause: row.cause, runId: row.run_id, failedAt: failedAt ?? 0, lastSuccessAt, releasedAt };
    if (row.state === null) {
      need(row.cause === null && row.run_id === null && failedAt === null && recheckAt === null, "상태 없는 줄의 칸");
      return { ...base, block: null };
    }
    str(row.run_id, UUID, "run_id");
    need(fits(base.method, row.state, row.cause) && failedAt !== null && (row.state !== "locked" || releasedAt === null), "상태의 칸");
    return { ...base, block: blockOf(recheckAt === null ? { state: row.state } : { state: row.state, recheckAt }, base.failedAt) };
  });

const refusalOf = (row: RefusalRow) =>
  stored("account_refusals", () => {
    const since = time(row.refused_at, "refused_at");
    str(row.run_id, UUID, "run_id");
    need(fits(row.method, "waiting", row.cause), "거절의 까닭");
    const releasedAt = maybe(row.released_at, (value) => time(value, "released_at"));
    need(releasedAt === null || releasedAt >= since, "거절보다 이른 해제");
    return { account: accountOf(row.account), method: methodOf(row.method), cause: row.cause, releasedAt, block: { state: "waiting" as const, seat: seatOf(row.seat), since } };
  });

const pickOf = (row: PickRow) =>
  stored("account_picks", () => {
    const v = pickInput({ seat: row.seat, account: row.account, method: row.method, pickedAt: row.picked_at, until: row.until_at, now: row.picked_at } as AccountPickInput);
    return { seat: v.seat, manual: { pick: { account: v.account, method: v.method }, pickedAt: v.pickedAt, until: v.until } };
  });

// ---- 읽기 ----

const keyOf = (ref: { account: string; method: string }) => `${ref.account}/${ref.method}`;

// 한 동기 구간에서 부른다. 표 셋을 읽는 사이에 다른 쓰기가 끼면 상태와 선택이 서로 다른 때의 것이 된다.
export function readAccountView(db: Database): AccountView {
  const states = (db.query("SELECT * FROM account_states ORDER BY account, method").all() as StateRow[]).map(stateOf);
  const refusals = (db.query("SELECT * FROM account_refusals ORDER BY account, method, seat").all() as RefusalRow[]).map(refusalOf);
  const picks = (db.query("SELECT * FROM account_picks ORDER BY seat").all() as PickRow[]).map(pickOf);
  return {
    states: states.map(({ account, method, block, cause, failedAt, lastSuccessAt }) => ({ account, method, block, cause, failedAt: block === null ? null : failedAt, lastSuccessAt })),
    refusals,
    picks,
  };
}

export const readCandidates = (db: Database, input: AccountCandidatesInput): AccountCandidates => candidatesIn(readAccountView(db), input);

// 등록 목록에 없는 계정의 줄도 꺼진 계정으로 싣는다. 빼면 그 계정의 거절이 사라져 거절당한 역할이 다음 계정으로 간다.
export function candidatesIn(view: AccountView, { seat, registered }: AccountCandidatesInput): AccountCandidates {
  const entries = new Map(registered.map((entry) => [keyOf(entry), { ...entry, blocks: [] as AccountBlock[] }]));
  for (const { account, method, block } of [...view.states, ...view.refusals.filter((row) => row.releasedAt === null)]) {
    if (block === null) continue;
    const entry = entries.get(keyOf({ account, method })) ?? { account, method, enabled: false, blocks: [] };
    entry.blocks.push(block);
    entries.set(keyOf(entry), entry);
  }
  return { accounts: [...entries.values()], manual: view.picks.find((row) => row.seat === seat)?.manual ?? null };
}

export function readGrant(db: Database, account: string): AccountGrant | null {
  const row = db.query("SELECT due_at AS at, precision, source, confirmed_at AS confirmedAt FROM account_grants WHERE account = ?").get(account) as Record<string, unknown> | null;
  return row === null ? null : stored("account_grants", () => grantOf(row));
}

// ---- 쓰기 ----

const readState = (db: Database, run: RunAccount) => {
  const row = db.query("SELECT * FROM account_states WHERE account = ? AND method = ?").get(run.account, run.method) as StateRow | null;
  return row === null ? null : stateOf(row);
};

function putState(db: Database, run: RunAccount, row: Omit<StateRow, "account" | "method">): void {
  db.query(
    `INSERT INTO account_states (account, method, state, cause, run_id, failed_at, recheck_at, last_success_at, released_at)
     VALUES ($account, $method, $state, $cause, $run_id, $failed_at, $recheck_at, $last_success_at, $released_at)
     ON CONFLICT (account, method) DO UPDATE SET state = excluded.state, cause = excluded.cause, run_id = excluded.run_id, failed_at = excluded.failed_at,
       recheck_at = excluded.recheck_at, last_success_at = excluded.last_success_at, released_at = excluded.released_at`,
  ).run({ account: run.account, method: run.method, ...row });
}

// 그 실행의 계정과 역할에 맞는 실패인가. 구독의 까닭을 API 키 실행에 적으면 엉뚱한 방식이 막힌다.
export function failureFitsRun({ cause, block }: AccountFailureInput, run: RunAccount): boolean {
  return fits(run.method, block.state, cause) && (block.state !== "waiting" || block.seat === run.seat);
}

// 저장된 해제나 성공(settledAt)과 견준 이 때의 자리. 같은 때는 tie가 정한다.
// doubtful: 저장된 때가 앞날이다. 시계가 튄 동안 적힌 값이라 이 때보다 정말 뒤의 일인지 알 수 없다. 이 때도 앞날이면 같은 시계에서 나온
// 값끼리라 그대로 견준다. 지금까지 셋이 같은 때도 doubtful이다. 공유 시계는 벽시계가 물러난 동안 같은 때를 계속 내므로 앞뒤를 가를 수 없다.
function against(at: number, settledAt: number | null, now: number, tie: "newer" | "older" = "older"): "newer" | "older" | "doubtful" {
  if (settledAt === null || at > settledAt || (at === settledAt && tie === "newer")) return "newer";
  if (at === settledAt && now === settledAt) return "doubtful";
  return at <= now && settledAt > now ? "doubtful" : "older";
}

const until = (block: AccountBlock | null): number => (block === null ? 0 : "recheckAt" in block ? block.recheckAt : Number.POSITIVE_INFINITY);

// 앞뒤를 가르지 못하는 실패는 버리지 않고 적는다. 잘못 막은 계정은 관리자가 다시 풀지만, 버린 잠금은 아무도 모른다.
// pickIsOlder면 그 역할의 수동 선택은 때가 어떻게 찍혔든 이 거절보다 먼저 고른 것이다. 고른 때를 거절의 때로 낮춰 그 선택이 거절을 넘지 못하게 한다.
// judgedAt은 저장된 해제와 성공이 앞날인지 가르는 때다. 다시 적는 실패는 처음 적으려 한 때로 가른다: 지금으로 가르면 그사이 시계가 지나간 옛 해제가
// 뒤의 해제로 보여 실패를 버린다. releasedSince면 그 뒤에 관리자가 푼 것이라 찍힌 때와 상관없이 해제가 앞선다.
// onePerRun이면 이 실행의 실패는 하나뿐이다. 줄에 이 실행이 남아 있으면 시계를 보지 않고 이미 적은 것으로 끝낸다: 때로 가르면 관리자가 푼 대기가 되살아난다.
// 함정: 푼 잠금과 성공이 지운 한도는 줄에 실행이 남지 않아(이관의 CHECK) 여전히 때로 가른다.
export function recordFailure(
  db: Database,
  run: RunAccount,
  { cause, block, failedAt, now }: AccountFailureInput,
  { pickIsOlder = false, judgedAt = now, releasedSince = false, onePerRun = false }: { readonly pickIsOlder?: boolean; readonly judgedAt?: number; readonly releasedSince?: boolean; readonly onePerRun?: boolean } = {},
): AccountFailureOutcome {
  const afterRelease = (releasedAt: number | null) => (releasedSince ? "older" : against(failedAt, releasedAt, judgedAt));
  if (block.state === "waiting") {
    const row = db.query("SELECT * FROM account_refusals WHERE account = ? AND method = ? AND seat = ?").get(run.account, run.method, run.seat) as RefusalRow | null;
    const before = row === null ? null : refusalOf(row);
    if (onePerRun && row?.run_id === run.runId) return "settled";
    const place = afterRelease(before?.releasedAt ?? null);
    const known = before !== null && before.releasedAt === null && failedAt <= before.block.since;
    // 같은 실행의 거절은 되풀이다. 그 거절 뒤에 고른 선택을 낮추면 안 된다.
    if (place === "older" || (known && (!pickIsOlder || row?.run_id === run.runId))) return "settled";
    past(failedAt, now, "failedAt");
    if (pickIsOlder) db.query("UPDATE account_picks SET picked_at = ? WHERE seat = ? AND picked_at > ?").run(failedAt, run.seat, failedAt);
    if (known) return "settled";
    db.query(
      `INSERT INTO account_refusals (account, method, seat, cause, run_id, refused_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (account, method, seat) DO UPDATE SET cause = excluded.cause, run_id = excluded.run_id, refused_at = excluded.refused_at, released_at = NULL`,
    ).run(run.account, run.method, run.seat, cause, run.runId, failedAt);
    return place === "doubtful" ? "recorded_clock_doubt" : "recorded";
  }
  const before = readState(db, run);
  const held = before?.block ?? null;
  const locks = block.state === "locked";
  if (held?.state === "locked" && !locks) return "kept_locked";
  if (onePerRun && held?.state === block.state && before?.runId === run.runId) return "settled";
  const places = [afterRelease(before?.releasedAt ?? null)];
  // 성공은 잠금을 풀지 못하므로 먼저 적힌 더 늦은 성공도 잠금을 막지 못한다. 같은 때의 성공과 실패는 적은 차례와 상관없이 실패가 남는다.
  if (!locks) places.push(against(failedAt, before?.lastSuccessAt ?? null, judgedAt, "newer"));
  const latest = failedAt > (before?.failedAt ?? 0);
  // 더 늦게까지 막는 쪽의 상태와 까닭이 남는다. 화면에 보이는 까닭이 다시 확인할 때를 설명해야 한다.
  const wins = until(block) > until(held) || (until(block) === until(held) && latest);
  if (places.includes("older") || (!wins && !latest)) return "settled";
  past(failedAt, now, "failedAt");
  const shown = wins || before === null || held === null ? { block, cause, runId: run.runId } : { block: held, cause: before.cause, runId: before.runId };
  putState(db, run, {
    state: shown.block.state,
    cause: shown.cause,
    run_id: shown.runId,
    failed_at: locks ? failedAt : Math.max(failedAt, before?.failedAt ?? 0),
    recheck_at: "recheckAt" in shown.block ? shown.block.recheckAt : null,
    last_success_at: before?.lastSuccessAt ?? null,
    released_at: locks ? null : (before?.releasedAt ?? null),
  });
  return places.includes("doubtful") ? "recorded_clock_doubt" : "recorded";
}

// 앞날로 적힌 마지막 성공은 지금의 성공으로 바꾼다. 두면 그때까지 오는 성공이 상태를 지우지 못한다.
export function recordSuccess(db: Database, run: RunAccount, { succeededAt, now }: AccountSuccessInput): AccountSuccessOutcome {
  const before = readState(db, run);
  const held = before?.block ?? null;
  const kept = held?.state === "locked" ? "kept_locked" : "nothing_to_clear";
  if (against(succeededAt, before?.lastSuccessAt ?? null, now) === "older") return kept;
  past(succeededAt, now, "succeededAt");
  if (before === null || held === null || (held.state !== "locked" && succeededAt > before.failedAt)) {
    putState(db, run, { state: null, cause: null, run_id: null, failed_at: null, recheck_at: null, last_success_at: succeededAt, released_at: before?.releasedAt ?? null });
    return held === null ? kept : "cleared";
  }
  db.query("UPDATE account_states SET last_success_at = ? WHERE account = ? AND method = ?").run(succeededAt, run.account, run.method);
  return kept;
}

// 해제 둘은 푼 때를 실패한 때보다 이르게 적지 않는다. 시계가 물러난 뒤의 해제도 그 실패까지 풀어야 한다.
export function releaseLock(db: Database, { account, method, now }: ReturnType<typeof lockInput>): boolean {
  const sql = `UPDATE account_states SET state = NULL, cause = NULL, run_id = NULL, failed_at = NULL, recheck_at = NULL, released_at = MAX(?, failed_at)
    WHERE account = ? AND method = ? AND state = 'locked'`;
  return db.query(sql).run(now, account, method).changes === 1;
}

export function releaseWait(db: Database, { account, method, seat, now }: ReturnType<typeof waitInput>): boolean {
  const sql = "UPDATE account_refusals SET released_at = MAX(?, refused_at) WHERE account = ? AND method = ? AND seat = ? AND released_at IS NULL";
  return db.query(sql).run(now, account, method, seat).changes === 1;
}

export function setPick(db: Database, { seat, account, method, pickedAt, until }: AccountPickInput): void {
  db.query("INSERT OR REPLACE INTO account_picks (seat, account, method, picked_at, until_at) VALUES (?, ?, ?, ?, ?)").run(seat, account, method, pickedAt, until);
}

export function clearPick(db: Database, seat: AccountSeat): boolean {
  return db.query("DELETE FROM account_picks WHERE seat = ?").run(seat).changes === 1;
}

export function setGrant(db: Database, { account, at, precision, source, confirmedAt }: AccountGrantInput): void {
  db.query("INSERT OR REPLACE INTO account_grants (account, due_at, precision, source, confirmed_at) VALUES (?, ?, ?, ?, ?)").run(account, at, precision, source, confirmedAt);
}
