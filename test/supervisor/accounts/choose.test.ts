import { describe, expect, test } from "bun:test";
import type { AuthMethod } from "../../../src/supervisor/roles/policy.ts";
import { type AccountOrder, type AccountStatus, type Block, blockAfter, candidatesFor, chooseCandidate, type Grant, type ManualPick, recheckAt, type Seat } from "../../../src/supervisor/accounts/choose.ts";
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
const WAITING: Block = { state: "waiting" };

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
    for (const opensAt of [NOW, NOW - DAY, NOW + 33 * DAY, NOW * 1000, Number.NaN]) expect(at("limited", opensAt), String(opensAt)).toBe(NOW + 30 * MINUTE);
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
});

test("판정이 계정에 남기는 상태", () => {
  const hook = (error: string): FailureSignal => ({ tool: "interactive", event: "StopFailure", error });
  const after = (method: AuthMethod, signal: FailureSignal) => blockAfter(judgeFailure(method, signal), NOW, null);
  const quota: FailureSignal = { tool: "opencode", exit: "failed", event: { type: "error", error: { type: "provider.quota", status: 402 } } };
  const spend = { error: { type: "invalid_request_error", message: "You have reached your specified workspace API usage limits." } };
  const limit: FailureSignal = { tool: "opencode", exit: "failed", event: { type: "error", error: { type: "provider.invalid-request", status: 400, response: { body: JSON.stringify(spend) } } } };
  expect(after("subscription", hook("rate_limit"))).toEqual({ state: "limited", recheckAt: NOW + 30 * MINUTE });
  expect(after("subscription", hook("authentication_failed"))).toEqual({ state: "locked" });
  expect(after("subscription", hook("oauth_org_not_allowed"))).toEqual({ state: "waiting" });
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
    for (const role of ["diagnosis", "code_author"] as const) expect(names(candidatesFor(role, WITH_CREDITS))).toEqual(["second/api_key", "third/api_key", ...subscriptions]);
    // 도구 없는 격리 읽기는 API 키로만 돈다. 리뷰와 기억은 이 순서 밖이다.
    expect(names(candidatesFor("isolated_reader", WITH_CREDITS))).toEqual(["second/api_key", "third/api_key"]);
    for (const seat of ["pr_review", "memory_curator", "constructor"] as Seat[]) expect(candidatesFor(seat, WITH_CREDITS)).toEqual([]);
  });

  test("막힌 후보를 건너 다음 하나를 고르고, 확인할 때가 되면 앞 후보로 돌아간다", () => {
    expect(choose()).toEqual({ kind: "candidate", candidate: { account: "first", method: "subscription" }, confirming: false, manual: "none" });
    const blocks = { "first/subscription": [limited(NOW + HOUR)], "second/subscription": [LOCKED] };
    expect(chosen(choose(blocks))).toBe("third/subscription");
    expect(choose(blocks, { now: NOW + HOUR })).toMatchObject({ candidate: { account: "first" }, confirming: true });
    // 여러 상태가 걸려 있으면 가장 늦은 것까지 막힌다.
    expect(chosen(choose({ "first/subscription": [limited(NOW - 1), limited(NOW + 1)] }))).toBe("second/subscription");
    expect(chosen(choose({ "first/subscription": [limited(Number.NaN)] }))).toBe("second/subscription");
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

  test("접근 정책 거절로 기다리는 계정에서 다른 계정으로 넘어가지 않는다", () => {
    expect(choose({ "first/subscription": [WAITING] })).toEqual({ kind: "none", reason: "account_waiting", recheckAt: null, manual: "none" });
    expect(choose({ "first/subscription": [limited(NOW + HOUR)], "second/subscription": [WAITING] })).toMatchObject({ kind: "none", reason: "account_waiting", recheckAt: NOW + HOUR });
  });

  test("모두 막히면 가장 이른 확인 때를 낸다. 잠긴 계정은 때가 없다", () => {
    const blocks = { "first/subscription": [limited(NOW + 3 * HOUR)], "second/subscription": [limited(NOW + 2 * HOUR), limited(NOW + HOUR)], "third/subscription": [LOCKED, limited(NOW + MINUTE)] };
    expect(choose(blocks)).toEqual({ kind: "none", reason: "all_blocked", recheckAt: NOW + 2 * HOUR, manual: "none" });
    expect(choose({ ...blocks, "first/subscription": [limited(NOW + HOUR)] })).toMatchObject({ reason: "all_blocked", recheckAt: NOW + HOUR });
    expect(choose({ "first/subscription": [LOCKED], "second/subscription": [LOCKED], "third/subscription": [LOCKED] })).toMatchObject({ reason: "all_blocked", recheckAt: null });
  });
});

describe("수동 선택", () => {
  const manual = (account: string, until: unknown = NOW + HOUR, method: AuthMethod = "subscription"): ManualPick => ({ pick: { account, method }, until: until as number });

  test("끝 시각까지 앞에 서고, 지나면 순서로 돌아간다", () => {
    const pick = { manual: manual("third") };
    expect(choose({}, pick)).toMatchObject({ candidate: { account: "third" }, manual: "used" });
    expect(choose({}, { ...pick, now: NOW + HOUR - 1 })).toMatchObject({ candidate: { account: "third" }, manual: "used" });
    expect(choose({}, { ...pick, now: NOW + HOUR })).toMatchObject({ candidate: { account: "first" }, manual: "expired" });
  });

  test("끝 시각이 없거나 역할의 순서에 없는 선택은 받지 않는다", () => {
    for (const until of [undefined, null, Number.NaN, Infinity]) {
      const pick = { pick: { account: "third", method: "subscription" }, until } as unknown as ManualPick;
      expect(choose({}, { manual: pick }), String(until)).toMatchObject({ candidate: { account: "first" }, manual: "refused" });
    }
    expect(choose({}, { manual: manual("second", NOW + HOUR, "api_key"), order: WITH_CREDITS })).toMatchObject({ candidate: { account: "first" }, manual: "refused" });
    expect(choose({}, { manual: manual("other") })).toMatchObject({ manual: "refused" });
  });

  test("고른 계정이 한도에 걸리면 순서로 돌아가고, 접근 정책 거절이면 그 자리에서 기다린다", () => {
    expect(choose({ "third/subscription": [limited(NOW + HOUR)] }, { manual: manual("third") })).toMatchObject({ candidate: { account: "first" }, manual: "blocked" });
    expect(choose({ "third/subscription": [WAITING] }, { manual: manual("third") })).toMatchObject({ kind: "none", reason: "account_waiting", manual: "blocked" });
    // 앞 계정이 기다리는 동안 관리자가 다른 계정을 고를 수 있다.
    expect(choose({ "first/subscription": [WAITING] }, { manual: manual("third") })).toMatchObject({ candidate: { account: "third" }, manual: "used" });
  });
});