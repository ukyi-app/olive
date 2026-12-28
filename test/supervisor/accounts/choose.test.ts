import { describe, expect, test } from "bun:test";
import type { AuthMethod } from "../../../src/supervisor/roles/policy.ts";
import { type AccountOrder, type AccountStatus, type Block, blockAfter, candidatesFor, chooseCandidate, type Grant, knownRecheck, type ManualPick, recheckAt, type Seat } from "../../../src/supervisor/accounts/choose.ts";
import { type FailureSignal, judgeFailure } from "../../../src/supervisor/accounts/judge.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2030, 0, 10, 12);
const ORDER: AccountOrder = { credits: ["second", "third"], subscriptions: ["first", "second", "third"] };
const WITH_CREDITS: AccountOrder = { ...ORDER, creditsEnabled: true };
const names = (list: readonly { account: string; method: AuthMethod }[]) => list.map(({ account, method }) => `${account}/${method}`);

const ACCOUNTS: readonly [string, AuthMethod][] = [["first", "subscription"], ["second", "subscription"], ["third", "subscription"], ["second", "api_key"], ["third", "api_key"]];
const accounts = (blocks: Record<string, Block[]> = {}): AccountStatus[] => ACCOUNTS.map(([account, method]) => ({ account, method, enabled: true, blocks: blocks[`${account}/${method}`] ?? [] }));
const choose = (blocks: Record<string, Block[]> = {}, over: { seat?: Seat; order?: AccountOrder; manual?: ManualPick | null; now?: number; accounts?: AccountStatus[] } = {}) =>
  chooseCandidate({ seat: "orchestrator", order: ORDER, accounts: accounts(blocks), manual: null, now: NOW, ...over });
const chosen = (choice: ReturnType<typeof choose>) => (choice.kind === "candidate" ? names([choice.candidate])[0] : choice.reason);
const limited = (recheckAt: number): Block => ({ state: "limited", recheckAt });
const LOCKED: Block = { state: "locked" };
const REFUSED_AT = NOW - 2 * HOUR;
const waiting = (seat: Seat = "orchestrator", since = REFUSED_AT): Block => ({ state: "waiting", seat, since });
const BAD_TIMES: readonly number[] = [Number.NaN, Infinity, -Infinity, 0, -1, NOW + 0.5, 1e100];

describe("다시 확인하는 때", () => {
  const at = (state: Parameters<typeof recheckAt>[0], opensAt: number | null, grant: Grant | null = null) => recheckAt(state, { failedAt: NOW, opensAt, grant });
  const grantOn = (day: number, precision: Grant["precision"]): Grant => ({ at: Date.UTC(2030, 0, day), precision });

  test("구독 한도는 리셋 + 1분, 모르면 30분. 지출 한도는 풀리는 시각, 모르면 30분", () => {
    expect(at("limited", NOW + 5 * HOUR)).toBe(NOW + 5 * HOUR + MINUTE);
    expect(at("limited", null)).toBe(NOW + 30 * MINUTE);
    expect(at("spend_limited", Date.UTC(2030, 1, 1))).toBe(Date.UTC(2030, 1, 1));
    expect(at("spend_limited", null)).toBe(NOW + 30 * MINUTE);
    // 한도는 지급 예정일로 풀리지 않는다.
    expect(at("limited", null, grantOn(11, "time"))).toBe(NOW + 30 * MINUTE);
  });

  test("이미 지났거나 한 달보다 먼 시각은 모르는 것으로 본다", () => {
    for (const opensAt of [NOW, NOW - DAY, NOW + 33 * DAY, NOW * 1000, ...BAD_TIMES]) expect(at("limited", opensAt), String(opensAt)).toBe(NOW + 30 * MINUTE);
  });

  test("소진은 다음 달 1일이 아니라 그 계정의 지급 예정일 뒤다", () => {
    expect(at("exhausted", null, grantOn(20, "date"))).toBe(Date.UTC(2030, 0, 21));
    expect(at("exhausted", null, { at: Date.UTC(2030, 0, 20, 3), precision: "time" })).toBe(Date.UTC(2030, 0, 20, 3));
    // 예정일이 지났는데 아직 소진이면 30분마다.
    expect(at("exhausted", null, grantOn(5, "date"))).toBe(NOW + 30 * MINUTE);
    expect(at("exhausted", null)).toBe(NOW + DAY);
  });

  test("미상 보류는 하루 뒤와 지급 예정일 뒤 가운데 먼저 오는 때다", () => {
    expect(at("held", null)).toBe(NOW + DAY);
    expect(at("held", null, grantOn(20, "date"))).toBe(NOW + DAY);
    expect(at("held", null, { at: NOW + HOUR, precision: "time" })).toBe(NOW + HOUR);
    expect(at("held", null, grantOn(5, "time"))).toBe(NOW + DAY);
  });

  test("받은 풀리는 시각에서 나온 때만 진짜다. 짐작, 한도가 아닌 상태, 무효한 때는 없다", () => {
    const seen = (state: "limited" | "spend_limited", opensAt: number | null) => knownRecheck({ state, recheckAt: at(state, opensAt) }, NOW);
    expect(seen("limited", NOW + 5 * HOUR)).toBe(NOW + 5 * HOUR + MINUTE);
    expect(seen("spend_limited", NOW + 5 * HOUR)).toBe(NOW + 5 * HOUR);
    // 받았지만 쓸 수 없는 시각도 짐작이 된다.
    for (const opensAt of [null, NOW - DAY, NOW + 33 * DAY]) for (const state of ["limited", "spend_limited"] as const) expect([state, opensAt, seen(state, opensAt)]).toEqual([state, opensAt, null]);
    const none: Block[] = [LOCKED, waiting(), { state: "exhausted", recheckAt: NOW + DAY }, { state: "held", recheckAt: NOW + HOUR }, limited(Number.NaN)];
    for (const block of none) expect(knownRecheck(block, NOW), block.state).toBeNull();
  });

  test("무효한 지급 예정일은 모르는 것이고, 실패한 때가 무효면 확인 때도 없다", () => {
    for (const precision of ["date", "time"] as const) {
      for (const bad of [...BAD_TIMES, ...(precision === "date" ? [Number.MAX_SAFE_INTEGER - 1] : [])]) {
        expect(at("exhausted", null, { at: bad, precision }), String(bad)).toBe(NOW + DAY);
        expect(at("held", null, { at: bad, precision }), String(bad)).toBe(NOW + DAY);
      }
    }
    for (const failedAt of BAD_TIMES) expect(recheckAt("limited", { failedAt, opensAt: null, grant: null }), String(failedAt)).toBeNaN();
  });
});

test("판정이 계정에 남기는 상태", () => {
  const hook = (error: string): FailureSignal => ({ tool: "interactive", event: "StopFailure", error });
  const after = (method: AuthMethod, signal: FailureSignal) => blockAfter(judgeFailure(method, signal), "diagnosis", NOW, null);
  const quota: FailureSignal = { tool: "opencode", exit: "failed", event: { type: "error", error: { type: "provider.quota", status: 402 } } };
  const spend = { error: { type: "invalid_request_error", message: "You have reached your specified workspace API usage limits." } };
  const limit: FailureSignal = { tool: "opencode", exit: "failed", event: { type: "error", error: { type: "provider.invalid-request", status: 400, response: { body: JSON.stringify(spend) } } } };
  expect(after("subscription", hook("rate_limit"))).toEqual({ state: "limited", recheckAt: NOW + 30 * MINUTE });
  expect(after("subscription", hook("authentication_failed"))).toEqual({ state: "locked" });
  expect(after("subscription", hook("oauth_org_not_allowed"))).toEqual({ state: "waiting", seat: "diagnosis", since: NOW });
  expect(after("api_key", limit)).toEqual({ state: "spend_limited", recheckAt: NOW + 30 * MINUTE });
  expect(after("api_key", quota)).toEqual({ state: "held", recheckAt: NOW + DAY });
  for (const error of ["overloaded", "invalid_request", "unknown"]) expect(after("subscription", hook(error)), error).toBeNull();
});

describe("순서", () => {
  test("오케스트레이터에는 크레딧이 없고, 크레딧은 켜야만 앞에 온다", () => {
    const subscriptions = ["first/subscription", "second/subscription", "third/subscription"];
    expect(names(candidatesFor("orchestrator", WITH_CREDITS))).toEqual(subscriptions);
    expect(names(candidatesFor("diagnosis", ORDER))).toEqual(subscriptions);
    expect(names(candidatesFor("diagnosis", { ...ORDER, creditsEnabled: "false" as unknown as boolean }))).toEqual(subscriptions);
    expect(names(candidatesFor("diagnosis", WITH_CREDITS))).toEqual(["second/api_key", "third/api_key", ...subscriptions]);
    // 작성, 격리 읽기, 리뷰의 프로그램은 구독 자격만 받는다. 기억은 이 순서 밖이다.
    for (const seat of ["code_author", "isolated_reader", "pr_review"] as const) expect(names(candidatesFor(seat, WITH_CREDITS)), seat).toEqual(subscriptions);
    for (const seat of ["memory_curator", "constructor"] as Seat[]) expect(candidatesFor(seat, WITH_CREDITS)).toEqual([]);
  });

  test("막힌 후보를 건너 다음 하나를 고르고, 확인할 때가 되면 앞 후보로 돌아간다", () => {
    expect(choose()).toEqual({ kind: "candidate", candidate: { account: "first", method: "subscription" }, confirming: false, manual: "none" });
    const blocks = { "first/subscription": [limited(NOW + HOUR)], "second/subscription": [LOCKED] };
    expect(chosen(choose(blocks))).toBe("third/subscription");
    expect(choose(blocks, { now: NOW + HOUR })).toMatchObject({ candidate: { account: "first" }, confirming: true });
    // 여러 상태가 걸려 있으면 가장 늦은 것까지 막힌다.
    expect(chosen(choose({ "first/subscription": [limited(NOW - 1), limited(NOW + 1)] }))).toBe("second/subscription");
    expect(chosen(choose({ "first/subscription": [limited(Number.NaN)] }))).toBe("second/subscription");
    expect(choose({ "first/subscription": [waiting("diagnosis"), limited(NOW - 1)] })).toMatchObject({ candidate: { account: "first" }, confirming: true });
  });

  test("한 방식의 상태는 같은 계정의 다른 방식에 걸리지 않는다", () => {
    const over = { seat: "diagnosis", order: WITH_CREDITS } as const;
    expect(chosen(choose({ "second/subscription": [LOCKED] }, over))).toBe("second/api_key");
    expect(chosen(choose({ "second/api_key": [LOCKED], "third/api_key": [{ state: "held", recheckAt: NOW + DAY }], "first/subscription": [LOCKED] }, over))).toBe("second/subscription");
  });

  test("등록되지 않았거나 꺼진 계정은 고르지 않는다", () => {
    const rows = accounts();
    expect(chosen(choose({}, { accounts: rows.filter(({ account }) => account !== "first") }))).toBe("second/subscription");
    expect(chosen(choose({}, { accounts: rows.map((row) => ({ ...row, enabled: row.account !== "first" })) }))).toBe("second/subscription");
    expect(choose({}, { accounts: [] })).toEqual({ kind: "none", reason: "no_candidate", recheckAt: null, manual: "none" });
  });

  test("거절당한 역할은 앞 후보의 한도가 풀려도, 거절한 계정이 꺼져도 기다린다", () => {
    const stuck = { kind: "none", reason: "account_waiting", recheckAt: null, manual: "none" } as const;
    expect(choose({ "first/subscription": [waiting()] })).toEqual(stuck);
    const blocks = { "first/subscription": [limited(NOW + HOUR)], "third/subscription": [waiting()] };
    for (const now of [NOW, NOW + HOUR, NOW + 365 * DAY]) expect(choose(blocks, { now })).toEqual(stuck);
    expect(choose({}, { accounts: accounts(blocks).map((row) => ({ ...row, enabled: row.account !== "third" })), now: NOW + HOUR })).toEqual(stuck);
    // 구독의 거절을 켜 둔 크레딧으로 돌아가지 않는다.
    expect(choose({ "first/subscription": [waiting("diagnosis")] }, { seat: "diagnosis", order: WITH_CREDITS })).toEqual(stuck);
    // 해제는 그 줄이 빠지는 것이다.
    expect(chosen(choose({ "first/subscription": [] }))).toBe("first/subscription");
  });

  test("다른 역할의 거절은 이 역할을 막지도, 다음 계정으로 보내지도 않는다", () => {
    expect(choose({ "first/subscription": [waiting("diagnosis")] })).toEqual({ kind: "candidate", candidate: { account: "first", method: "subscription" }, confirming: false, manual: "none" });
  });

  test("깨진 상태 행은 쓰지 않고, 누구의 거절인지 모르면 모든 역할이 기다린다", () => {
    const first = (block: unknown) => choose({ "first/subscription": [block as Block] });
    for (const bad of BAD_TIMES) {
      expect(chosen(first(limited(bad))), String(bad)).toBe("second/subscription");
      expect(chosen(first(waiting("diagnosis", bad))), String(bad)).toBe("second/subscription");
      expect(chosen(first(waiting("orchestrator", bad))), String(bad)).toBe("account_waiting");
    }
    // 이미 지난 때여도 읽을 수 없는 값이면 풀린 것이 아니다.
    expect(chosen(first(limited(NOW - 0.5)))).toBe("second/subscription");
    expect(chosen(first({ state: "paused", recheckAt: NOW - 1 }))).toBe("second/subscription");
    for (const seat of [undefined, "constructor", "worker"]) expect(chosen(first({ state: "waiting", seat, since: REFUSED_AT })), String(seat)).toBe("account_waiting");
  });

  test("지금 시각이 무효면 아무것도 고르지 않는다", () => {
    for (const now of BAD_TIMES) {
      for (const blocks of [[], [LOCKED]]) expect(choose({ "first/subscription": blocks }, { now }), String(now)).toEqual({ kind: "none", reason: "clock_invalid", recheckAt: null, manual: "none" });
    }
  });

  test("모두 막히면 가장 이른 확인 때를 낸다. 잠긴 계정은 때가 없다", () => {
    const blocks = { "first/subscription": [limited(NOW + 3 * HOUR)], "second/subscription": [limited(NOW + 2 * HOUR), limited(NOW + HOUR)], "third/subscription": [LOCKED, limited(NOW + MINUTE)] };
    expect(choose(blocks)).toEqual({ kind: "none", reason: "all_blocked", recheckAt: NOW + 2 * HOUR, manual: "none" });
    expect(choose({ ...blocks, "first/subscription": [limited(NOW + HOUR)] })).toMatchObject({ reason: "all_blocked", recheckAt: NOW + HOUR });
    expect(choose({ "first/subscription": [LOCKED], "second/subscription": [LOCKED], "third/subscription": [LOCKED] })).toMatchObject({ reason: "all_blocked", recheckAt: null });
  });
});

describe("수동 선택", () => {
  const manual = (account: string, until: unknown = NOW + HOUR, method: AuthMethod = "subscription", pickedAt = NOW - HOUR): ManualPick => ({ pick: { account, method }, until: until as number, pickedAt });

  test("끝 시각까지 앞에 서고, 지나면 순서로 돌아간다", () => {
    const pick = { manual: manual("third") };
    expect(choose({}, pick)).toMatchObject({ candidate: { account: "third" }, manual: "used" });
    expect(choose({}, { ...pick, now: NOW + HOUR - 1 })).toMatchObject({ candidate: { account: "third" }, manual: "used" });
    expect(choose({}, { ...pick, now: NOW + HOUR })).toMatchObject({ candidate: { account: "first" }, manual: "expired" });
  });

  test("끝 시각이 없거나 역할의 순서에 없는 선택은 받지 않는다", () => {
    for (const bad of [undefined, null, ...BAD_TIMES]) {
      expect(choose({}, { manual: manual("third", bad === undefined ? null : bad) }), String(bad)).toMatchObject({ candidate: { account: "first" }, manual: "refused" });
      expect(choose({}, { manual: { ...manual("third"), pickedAt: bad as number } }), String(bad)).toMatchObject({ candidate: { account: "first" }, manual: "refused" });
    }
    // 앞날에 골랐다는 선택은 아직 오지 않은 거절까지 넘는다.
    expect(choose({}, { manual: manual("third", NOW + HOUR, "subscription", NOW + 1) })).toMatchObject({ candidate: { account: "first" }, manual: "refused" });
    expect(choose({}, { manual: manual("second", NOW + HOUR, "api_key"), order: WITH_CREDITS })).toMatchObject({ candidate: { account: "first" }, manual: "refused" });
    expect(choose({}, { manual: manual("other") })).toMatchObject({ manual: "refused" });
  });

  test("고른 계정이 한도에 걸리면 순서로 돌아가고, 접근 정책 거절이면 기한이 지나도 기다린다", () => {
    expect(choose({ "third/subscription": [limited(NOW + HOUR)] }, { manual: manual("third") })).toMatchObject({ candidate: { account: "first" }, manual: "blocked" });
    const refused = { "third/subscription": [waiting("orchestrator", NOW - 1)] };
    expect(choose(refused, { manual: manual("third") })).toMatchObject({ kind: "none", reason: "account_waiting", manual: "blocked" });
    expect(choose(refused, { manual: manual("third"), now: NOW + HOUR })).toMatchObject({ kind: "none", reason: "account_waiting", manual: "expired" });
  });

  test("거절 뒤에 새로 고른 계정만 쓰고, 그 계정이 막히면 순서로 돌아가지 않는다", () => {
    const pick = (pickedAt: number) => ({ manual: manual("third", NOW + HOUR, "subscription", pickedAt) });
    const refused = { "first/subscription": [waiting()] };
    expect(choose(refused, pick(REFUSED_AT + 1))).toMatchObject({ candidate: { account: "third" }, manual: "used" });
    for (const pickedAt of [REFUSED_AT, REFUSED_AT - 1]) expect(choose(refused, pick(pickedAt)), String(pickedAt)).toMatchObject({ reason: "account_waiting", manual: "blocked" });
    // 거절이 여럿이면 마지막 거절보다 뒤여야 한다.
    expect(choose({ ...refused, "second/subscription": [waiting("orchestrator", REFUSED_AT + 2)] }, pick(REFUSED_AT + 1))).toMatchObject({ reason: "account_waiting" });
    // 거절한 때를 모르면 뒤에 골랐는지도 모른다.
    expect(choose({ "first/subscription": [waiting("orchestrator", Number.NaN)] }, pick(REFUSED_AT + 1))).toMatchObject({ reason: "account_waiting" });
    // 거절한 계정을 다시 고르는 것은 해제가 아니다.
    expect(choose({ "third/subscription": [waiting()] }, pick(REFUSED_AT + 1))).toMatchObject({ reason: "account_waiting", manual: "blocked" });
    const limitedPick = { ...refused, "third/subscription": [limited(NOW + MINUTE)] };
    expect(choose(limitedPick, pick(REFUSED_AT + 1))).toEqual({ kind: "none", reason: "account_waiting", recheckAt: NOW + MINUTE, manual: "blocked" });
    expect(choose(limitedPick, { ...pick(REFUSED_AT + 1), now: NOW + MINUTE })).toMatchObject({ candidate: { account: "third" }, confirming: true, manual: "used" });
    expect(choose(refused, { ...pick(REFUSED_AT + 1), now: NOW + HOUR })).toMatchObject({ reason: "account_waiting", manual: "expired" });
  });
});

test("역할과 계정 상태의 전수 대조: 거절당한 역할은 다른 계정을 받지 않고, 잠긴 계정과 꺼 둔 크레딧은 나오지 않는다", () => {
  const DUE = NOW + HOUR;
  const SUBSCRIPTIONS = ["first/subscription", "second/subscription", "third/subscription"];
  const REVERSED = ["third/subscription", "second/subscription", "first/subscription"];
  const CREDITS = ["second/api_key", "third/api_key"];
  // 역할마다 나올 수 있는 이름의 차례. 제품의 순서 계산을 부르지 않고 손으로 적는다.
  const LINES = [
    { order: ORDER, orchestrator: SUBSCRIPTIONS, diagnosis: SUBSCRIPTIONS },
    { order: WITH_CREDITS, orchestrator: SUBSCRIPTIONS, diagnosis: [...CREDITS, ...SUBSCRIPTIONS] },
    { order: { ...WITH_CREDITS, subscriptions: ["third", "second", "first"] }, orchestrator: REVERSED, diagnosis: [...CREDITS, ...REVERSED] },
  ] as const;
  const STATES = ["clear", "limited", "spend_limited", "exhausted", "held", "locked", "waiting"] as const;
  const block = (state: (typeof STATES)[number], refused: Seat): Block[] =>
    state === "clear" ? [] : state === "locked" ? [LOCKED] : state === "waiting" ? [waiting(refused)] : [{ state, recheckAt: DUE }];
  // 만료된 선택은 거절 뒤에 고른 것이다. 기한만 아니면 예외가 됐을 선택이어야 기한을 시험한다.
  const PICKS = [{ kind: "before", pickedAt: REFUSED_AT - 1, until: DUE + HOUR }, { kind: "after", pickedAt: REFUSED_AT + 1, until: DUE + HOUR }, { kind: "expired", pickedAt: REFUSED_AT + 1, until: NOW }] as const;
  const manuals = [null, ...PICKS.flatMap((pick) => (["first/subscription", "third/subscription", "second/api_key"] as const).map((name) => ({ ...pick, name })))];

  const wrong: string[] = [];
  const seen = { checks: 0, stuck: 0, excepted: 0, free: 0 };
  for (const line of LINES) for (const a of STATES) for (const b of STATES) for (const c of STATES) for (const credit of STATES) for (const refused of ["orchestrator", "diagnosis"] as const) {
    const states: Record<string, (typeof STATES)[number]> = { "first/subscription": a, "second/subscription": b, "third/subscription": c, "second/api_key": credit, "third/api_key": "clear" };
    const rows = accounts(Object.fromEntries(Object.entries(states).map(([name, state]) => [name, block(state, refused)])));
    for (const seat of ["orchestrator", "diagnosis"] as const) for (const now of [NOW, DUE]) for (const manual of manuals) {
      const waits = refused === seat && Object.values(states).includes("waiting");
      const usable = (name: string) => {
        const state = states[name];
        return state === "clear" || (state === "waiting" ? refused !== seat : state !== "locked" && now === DUE);
      };
      const live = manual !== null && manual.kind !== "expired" && (line[seat] as readonly string[]).includes(manual.name) ? manual : null;
      const choices = waits ? (live?.kind === "after" ? [live.name] : []) : [...(live === null ? [] : [live.name]), ...line[seat]];
      const expected = choices.find(usable) ?? (waits ? "account_waiting" : "all_blocked");
      const [account, method] = (manual?.name ?? "/").split("/") as [string, AuthMethod];
      const pick = manual === null ? null : { pick: { account, method }, pickedAt: manual.pickedAt, until: manual.until };
      const got = chosen(chooseCandidate({ seat, order: line.order, accounts: rows, manual: pick, now }));
      seen.checks += 1;
      if (expected === "account_waiting") seen.stuck += 1;
      else if (waits) seen.excepted += 1;
      else if (expected !== "all_blocked") seen.free += 1;
      if (got !== expected) wrong.push(JSON.stringify({ seat, states, refused, manual, due: now === DUE, credits: line.order.creditsEnabled === true, expected, got }));
    }
  }
  expect(wrong.slice(0, 5)).toEqual([]);
  expect(seen.checks).toBe(3 * 7 ** 4 * 2 * 2 * 2 * 10);
  for (const kind of ["stuck", "excepted", "free"] as const) expect(seen[kind], kind).toBeGreaterThan(1000);
});
