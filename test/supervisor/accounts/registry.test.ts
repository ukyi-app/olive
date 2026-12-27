// 계정 등록 설정의 파서와, 설정이 없을 때의 고정 계정. 이름은 이 시험이 지어낸 값이다.
import { describe, expect, test } from "bun:test";
import { ROLES } from "../../../src/contract/v1/index.ts";
import { chooseCandidate, SEATS } from "../../../src/supervisor/accounts/choose.ts";
import { type AccountRef, selectAccount } from "../../../src/supervisor/accounts/fixed.ts";
import { ACCOUNT_REGISTRY_LIMITS, accountRegistry } from "../../../src/supervisor/accounts/registry.ts";

const NOW = 1_800_000_000_000;
const bytes = (value: unknown) => new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value));
const DOC = {
  schema: "olive-account-registry/v1",
  creditsEnabled: false,
  accounts: [
    { name: "first", enabled: true, methods: ["subscription"] },
    { name: "second", enabled: true, methods: ["subscription", "api_key"] },
    { name: "third", enabled: false, methods: ["subscription"] },
  ],
  orders: {
    orchestrator: { subscriptions: ["first", "second", "third"] },
    diagnosis: { credits: ["second"], subscriptions: ["first", "second"] },
    isolated_reader: { subscriptions: ["second"] },
  },
};
const FIRST: AccountRef = { account: "first", method: "subscription" };
const reason = (value: unknown, fixed: AccountRef | null = null) => {
  const read = accountRegistry(bytes(value), fixed);
  return read.ok ? "ok" : read.reason;
};
const accounts = (...rows: unknown[]) => ({ ...DOC, accounts: rows });
const orders = (over: object) => ({ ...DOC, orders: { ...DOC.orders, ...over } });

describe("설정 없음", () => {
  test("고정 계정 하나와 같다: 역할마다 다음 후보가 지금 배정의 selectAccount와 같고, 계정이 없으면 후보도 없다", () => {
    for (const fixed of [FIRST, { account: "second", method: "api_key" } as const, null]) {
      const read = accountRegistry(null, fixed);
      if (!read.ok) throw new Error(read.reason);
      const { registry } = read;
      expect(registry.source).toBe("fixed");
      expect(registry.registered).toEqual(fixed === null ? [] : [{ ...fixed, enabled: true }]);
      for (const role of ROLES) {
        const now = selectAccount(role, fixed === null ? [] : [fixed]);
        const next = chooseCandidate({ seat: role, order: registry.orders[role]!, accounts: registry.registered.map((row) => ({ ...row, blocks: [] })), manual: null, now: NOW });
        expect(next.kind === "candidate" ? next.candidate : null, role).toEqual(now.kind === "fixed" ? now.account : null);
      }
    }
  });
});

describe("설정 파일", () => {
  test("등록은 계정·방식마다 한 줄이고 꺼진 계정도 남는다. 차례는 적힌 그대로다", () => {
    expect(accountRegistry(bytes(DOC), FIRST)).toEqual({
      ok: true,
      registry: {
        source: "file",
        registered: [
          { account: "first", method: "subscription", enabled: true },
          { account: "second", method: "subscription", enabled: true },
          { account: "second", method: "api_key", enabled: true },
          { account: "third", method: "subscription", enabled: false },
        ],
        creditsEnabled: false,
        orders: {
          orchestrator: { credits: [], subscriptions: ["first", "second", "third"], creditsEnabled: false },
          diagnosis: { credits: ["second"], subscriptions: ["first", "second"], creditsEnabled: false },
          isolated_reader: { credits: [], subscriptions: ["second"], creditsEnabled: false },
        },
      },
    });
  });

  test("틀린 설정은 닫힌 이름으로 거절하고 까닭에 적힌 값을 싣지 않는다", () => {
    const cases: [unknown, string][] = [
      ["{", "not_json"],
      ["", "not_json"],
      [`${JSON.stringify(DOC).slice(0, -1)},"creditsEnabled":true}`, "duplicate_key"],
      [`${JSON.stringify(DOC)}${" ".repeat(ACCOUNT_REGISTRY_LIMITS.maxBytes)}`, "too_large"],
      [{ ...DOC, token: "x" }, "unknown_field"],
      [accounts({ name: "first", enabled: true, methods: ["subscription"], email: "x" }), "unknown_field"],
      [{ ...DOC, schema: "olive-account-registry/v2" }, "shape"],
      [{ ...DOC, creditsEnabled: "false" }, "shape"],
      [{ ...DOC, creditsEnabled: undefined }, "shape"],
      [accounts(), "shape"],
      [accounts(...Array.from({ length: ACCOUNT_REGISTRY_LIMITS.maxAccounts + 1 }, (_, i) => ({ name: `a${i}`, enabled: true, methods: ["subscription"] }))), "shape"],
      [accounts({ name: "First", enabled: true, methods: ["subscription"] }), "shape"],
      [accounts({ name: "first", enabled: 1, methods: ["subscription"] }), "shape"],
      [accounts({ name: "first", enabled: true, methods: [] }), "shape"],
      [accounts({ name: "first", enabled: true, methods: ["oauth"] }), "shape"],
      [accounts({ name: "first", enabled: true, methods: ["subscription", "subscription"] }), "shape"],
      [accounts(...DOC.accounts, { name: "first", enabled: false, methods: ["api_key"] }), "duplicate_account"],
      // 상태 줄이 이름을 가려 한 줄로 합치는 별칭이다. 꺼 둔 것도, 앞에 글자가 붙은 것도 같다.
      [accounts(...DOC.accounts, { name: "hidden", enabled: true, methods: ["subscription"] }), "secret_like_name"],
      [accounts(...DOC.accounts, { name: "task-diagnosis-north01", enabled: false, methods: ["subscription"] }), "secret_like_name"],
      [accounts(...DOC.accounts, { name: `x${"glpat-"}${"a".repeat(20)}`, enabled: true, methods: ["api_key"] }), "secret_like_name"],
      [accounts(...DOC.accounts, { name: "task-diagnosis", enabled: true, methods: ["subscription"] }), "ok"],
      [{ ...DOC, orders: { diagnosis: DOC.orders.diagnosis } }, "shape"],
      [orders({ sidekick: { subscriptions: ["first"] } }), "unknown_field"],
      [orders({ orchestrator: { subscriptions: ["first", "first"] } }), "duplicate_in_order"],
      [orders({ orchestrator: { subscriptions: ["fourth"] } }), "not_registered"],
      [orders({ diagnosis: { credits: ["first"], subscriptions: ["first"] } }), "method_not_registered"],
      [orders({ orchestrator: { subscriptions: ["first"], credits: ["second"] } }), "method_not_allowed"],
      [orders({ isolated_reader: { credits: ["second"], subscriptions: ["first"] } }), "method_not_allowed"],
      [orders({ pr_review: { credits: ["second"], subscriptions: ["first"] } }), "method_not_allowed"],
      [orders({ memory_curator: { subscriptions: ["first"] } }), "method_not_allowed"],
      [orders({ orchestrator: { subscriptions: [] } }), "empty_order"],
      [orders({ diagnosis: { subscriptions: ["first"] } }), "shape"],
      [orders({ orchestrator: null }), "shape"],
    ];
    for (const [value, expected] of cases) expect(reason(value), JSON.stringify(value).slice(0, 300)).toBe(expected);
    // 역할의 이름은 상속된 칸으로 찾지 않는다.
    expect(reason(JSON.stringify(DOC).replace('"diagnosis"', '"__proto__"'))).toBe("unknown_field");
  });

  test("지금 도는 고정 계정이 등록에 없거나 꺼져 있으면 거절한다", () => {
    expect(reason(DOC, FIRST)).toBe("ok");
    for (const fixed of [{ account: "fourth", method: "subscription" }, { account: "first", method: "api_key" }, { account: "third", method: "subscription" }] as const) expect(reason(DOC, fixed), fixed.account).toBe("fixed_not_registered");
  });

  test("차례를 적지 않은 역할에는 후보가 없다", () => {
    const read = accountRegistry(bytes({ ...DOC, orders: { orchestrator: DOC.orders.orchestrator } }), null);
    if (!read.ok) throw new Error(read.reason);
    expect(SEATS.filter((seat) => read.registry.orders[seat] !== undefined)).toEqual(["orchestrator"]);
  });
});
