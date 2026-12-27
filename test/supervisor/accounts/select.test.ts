// 배정과 본체의 새 세션이 쓸 계정 고르기(select.ts). 실제 임시 장부에 실제 판정이 남기는 꼴의 상태를 적고, 고른 답과 기다리는 까닭을 본다. 실제 조립을 지나는 길은
// ../admin/accounts-boot.test.ts가 본다. 계정 이름과 시각은 이 시험이 지어낸 값이다.
import { describe, expect, test } from "bun:test";
import type { Role } from "../../../src/contract/v1/index.ts";
import { ACCOUNT_SEATS, type AccountBlock, type AccountMethod, type AccountSeat, type Ledger, type LedgerRunState } from "../../../src/ledger/index.ts";
import { ACCOUNT_WAITS, selectAccount } from "../../../src/supervisor/accounts/fixed.ts";
import { startableRuns } from "../../../src/supervisor/dispatch/assign-loop.ts";
import { type AccountRegistry, accountRegistry, fixedRegistry } from "../../../src/supervisor/accounts/registry.ts";
import { type AccountSelectPorts, createAccountSelect, createSessionSelect, SESSION_SWITCH_WINDOW_MS, switchesAccount, switchRefusal } from "../../../src/supervisor/accounts/select.ts";
import { digest, id, must, NOW, open, ready, session, tempPath, worker } from "../../ledger/helpers.ts";

const HOUR = 60 * 60_000;
const FIXED = [{ account: "first", method: "subscription" }] as const;
const DOC = {
  schema: "olive-account-registry/v1",
  creditsEnabled: false,
  accounts: ["first", "second", "third"].map((name) => ({ name, enabled: name !== "third", methods: ["subscription", "api_key"] })),
  orders: { orchestrator: { subscriptions: ["first"] }, diagnosis: { credits: [], subscriptions: ["third", "first", "second"] }, isolated_reader: { subscriptions: ["first"] } },
};
const registryOf = (doc: object = DOC): AccountRegistry => {
  const read = accountRegistry(new TextEncoder().encode(JSON.stringify(doc)), null);
  if (!read.ok) throw new Error(read.reason);
  return read.registry;
};
const credential = (account: string, method: AccountMethod = "subscription") => ({ account, method, revision: "cred-1", digest: digest("cred-1") });

const QUEUE = { queue: { alertMaxWaitMs: HOUR, requestBudget: { admin: 100_000, alert: 100_000 } }, originOf: () => "admin" as const };

function world(over: Partial<AccountSelectPorts> = {}) {
  const time = { at: NOW, pending: false };
  const ledger = ready(open(tempPath(), { clock: () => time.at }));
  const select = createAccountSelect({ ledger, registry: registryOf(), clock: { peek: () => ({ state: "ok", at: time.at }) }, failurePending: () => time.pending, startable: (now) => startableRuns(ledger, QUEUE, now), fixed: selectAccount, ...over });
  // 고른 계정의 이름이나 기다리는 까닭.
  const pick = (role: Role = "diagnosis") => {
    const got = select(role, FIXED);
    return got.kind === "fixed" ? got.account.account : got.reason;
  };
  return { ledger, time, pick };
}
function asked(ledger: Ledger): string {
  const requestId = id();
  must(ledger.enqueueInput({ requestId, source: "admin-dm", sourceRef: { ref: `inbox/${requestId}`, expiresAt: NOW + 2 * HOUR }, receivedAt: NOW }));
  return requestId;
}
// 그 계정의 실행이 실패했다고 적는다. 실행은 남기지 않는다.
function fails(ledger: Ledger, account: string, block: AccountBlock, cause: Parameters<Ledger["recordAccountFailure"]>[0]["cause"], failedAt = NOW) {
  const { run } = must(ledger.admitRun(worker({ credential: credential(account) })));
  must(ledger.recordAccountFailure({ runId: run.runId, cause, block, failedAt, now: failedAt }));
  must(ledger.recordStopInstruction({ runId: run.runId, requestId: id(), action: "task_cancel", stopGeneration: 0, now: NOW }));
}
const limit = (ledger: Ledger, account: string, recheckAt: number) => fails(ledger, account, { state: "limited", recheckAt }, "usage_limit_reached");

test("차례의 앞부터 고른다: 한도와 잠금은 건너뛰고, 풀릴 때가 되면 앞 계정으로 돌아오며, 모두 막히면 기다린다", () => {
  const { ledger, time, pick } = world();
  expect(pick()).toBe("first");
  limit(ledger, "first", NOW + HOUR);
  expect(pick()).toBe("second");
  fails(ledger, "second", { state: "locked" }, "subscription_auth_failed");
  expect(pick()).toBe("all_blocked");
  time.at = NOW + HOUR - 1;
  expect(pick()).toBe("all_blocked");
  time.at = NOW + HOUR;
  expect(pick()).toBe("first");
  must(ledger.releaseAccountLock({ account: "second", method: "subscription", now: NOW }));
  time.at = NOW;
  expect(pick()).toBe("second");
});

test("정책 거절을 받은 역할은 다른 계정으로 가지 않고 기다린다. 거절 뒤에 관리자가 고른 계정으로만 나간다", () => {
  const { ledger, time, pick } = world();
  fails(ledger, "first", { state: "waiting", seat: "diagnosis", since: NOW }, "access_policy");
  expect(pick()).toBe("account_waiting");
  time.at = NOW + 2;
  must(ledger.setAccountPick({ seat: "diagnosis", account: "second", method: "subscription", pickedAt: NOW + 1, until: NOW + HOUR, now: NOW + 1 }));
  expect(pick()).toBe("second");
  time.at = NOW + HOUR;
  expect(pick()).toBe("account_waiting");
});

test("수동 선택은 만료 전까지만 앞선다", () => {
  const { ledger, time, pick } = world();
  must(ledger.setAccountPick({ seat: "diagnosis", account: "second", method: "subscription", pickedAt: NOW, until: NOW + HOUR, now: NOW }));
  expect(pick()).toBe("second");
  time.at = NOW + HOUR;
  expect(pick()).toBe("first");
});

test("확인할 때가 된 계정은 실행 하나만 맡는다: 그 계정의 작업자 실행이 끝나기 전에는 기다리고, 본체의 실행과 다른 계정의 실행은 세지 않는다", () => {
  const { ledger, time, pick } = world();
  limit(ledger, "first", NOW + 1);
  time.at = NOW + 1;
  must(ledger.admitRun(session({ credential: credential("first"), inputRequestId: asked(ledger) })));
  must(ledger.admitRun(worker({ credential: credential("second"), inputRequestId: asked(ledger) })));
  must(ledger.admitRun(worker({ role: "isolated_reader", executorId: "executor/isolated_reader/0/store-a", credential: credential("first"), inputRequestId: asked(ledger) })));
  expect(pick()).toBe("first");
  const { run } = must(ledger.admitRun(worker({ credential: credential("first"), inputRequestId: asked(ledger) })));
  expect(pick()).toBe("account_confirming");
  must(ledger.startRun({ runId: run.runId, requestId: id(), stopGeneration: 0, now: NOW }));
  expect(pick()).toBe("account_confirming");
  // 막힌 적 없는 계정은 실행이 있어도 함께 쓴다.
  must(ledger.setAccountPick({ seat: "diagnosis", account: "second", method: "subscription", pickedAt: NOW, until: NOW + HOUR, now: NOW }));
  expect(pick()).toBe("second");
});

test("하루 내내 도는 본체의 세션은 그 계정의 확인을 맡은 것으로 세지 않는다", () => {
  const { ledger } = world();
  limit(ledger, "first", NOW + 1);
  const { run } = must(ledger.admitRun(session({ credential: credential("first") })));
  const listRuns = () => ({ known: true as const, value: [{ ...run, state: "running" as const }] });
  expect(world({ clock: { peek: () => ({ state: "ok", at: NOW + 1 }) }, ledger: { peekAccounts: () => ledger.peekAccounts(), listRuns } }).pick()).toBe("first");
});

test("시작할 수 없게 된 줄은 확인을 맡은 것으로 세지 않는다. 시작한 실행은 기한이 지나도 자리를 놓을 때까지 센다", () => {
  const cases: [string, (ledger: Ledger, input: string, runId: string) => void, string][] = [
    ["곧 시작할 줄", () => {}, "account_confirming"],
    ["취소한 입력", (ledger, input) => void must(ledger.cancelInput(input, NOW)), "first"],
    ["바닥난 요청 예산", (ledger, input) => void must(ledger.recordBudget({ runId: must(ledger.admitRun(worker({ credential: credential("second"), inputRequestId: input }))).run.runId, budgetLeft: 0, now: NOW })), "first"],
  ];
  for (const [name, spoil, expected] of cases) {
    const { ledger, time, pick } = world();
    limit(ledger, "first", NOW + 1);
    time.at = NOW + 1;
    const input = asked(ledger);
    const { run } = must(ledger.admitRun(worker({ credential: credential("first"), inputRequestId: input })));
    spoil(ledger, input, run.runId);
    expect([name, pick()]).toEqual([name, expected]);
  }
  for (const started of [false, true]) {
    const { ledger, time, pick } = world();
    limit(ledger, "first", NOW + 1);
    const { run } = must(ledger.admitRun(worker({ credential: credential("first"), inputRequestId: asked(ledger), deadlineAt: NOW + 600_000 })));
    if (started) must(ledger.startRun({ runId: run.runId, requestId: id(), stopGeneration: 0, now: NOW }));
    time.at = NOW + 600_000 - 1;
    expect([started, pick()]).toEqual([started, "account_confirming"]);
    time.at = NOW + 600_000;
    expect([started, pick()]).toEqual([started, started ? "account_confirming" : "first"]);
  }
});

test("읽지 못하면 고르지 않는다: 계정 상태, 실행 목록, 시계, 던짐, 아직 적지 않은 실패마다 까닭이 다르고 고정 계정으로 물러나지 않는다", () => {
  const unread = { known: false, reason: "ledger_unreadable" } as never;
  const thrown = () => { throw new Error("secret-looking text"); };
  const { ledger } = world();
  limit(ledger, "first", NOW + 1);
  // 줄 선 실행이 있어야 시작할 수 있는지를 묻는다.
  must(ledger.admitRun(worker({ credential: credential("first"), inputRequestId: asked(ledger) })));
  const over = (ports: Partial<AccountSelectPorts["ledger"]>) => ({ clock: { peek: () => ({ state: "ok" as const, at: NOW + 1 }) }, ledger: { peekAccounts: () => ledger.peekAccounts(), listRuns: () => ledger.listRuns(), ...ports } });
  const cases: [Partial<AccountSelectPorts>, string][] = [
    [over({}), "first"],
    [over({ peekAccounts: () => unread }), "accounts_unread"],
    [over({ peekAccounts: thrown }), "accounts_unread"],
    [over({ listRuns: () => unread }), "runs_unread"],
    [{ ...over({}), startable: () => null }, "runs_unread"],
    [{ ...over({}), clock: { peek: () => ({ state: "unavailable" }) as never } }, "clock_invalid"],
    [{ ...over({}), failurePending: () => true }, "failure_unrecorded"],
    [{ ...over({}), failurePending: thrown }, "accounts_unread"],
    [{ ...over({}), registry: { ...registryOf(), orders: {} } }, "no_candidate"],
  ];
  for (const [ports, expected] of cases) expect(world(ports).pick(), expected).toBe(expected);
  const waits = cases.map(([, name]) => name).filter((name) => name !== "first");
  expect(new Set([...waits, "all_blocked", "account_waiting", "account_confirming", "account_switch_capped"])).toEqual(new Set(ACCOUNT_WAITS));
});

test("배정이 바꾸는 역할은 진단과 격리 읽기뿐이다: 나머지는 장부를 읽지 않고 고정 고르기의 답 그대로다. 모델의 계정이 실제로 바뀌는 것은 본체와 진단이다", () => {
  let reads = 0;
  const { pick } = world({ failurePending: () => (reads += 1, false), registry: { ...registryOf(), orders: {} } });
  const fixed = (role: Role) => { const got = selectAccount(role, FIXED); return got.kind === "fixed" ? got.account.account : got.reason; };
  for (const role of ["code_author", "pr_review", "memory_curator"] as const) expect(pick(role), role).toBe(fixed(role));
  expect(reads).toBe(0);
  expect([pick("diagnosis"), pick("isolated_reader"), reads]).toEqual(["no_candidate", "no_candidate", 2]);
  expect(ACCOUNT_SEATS.filter((seat: AccountSeat) => switchesAccount(seat))).toEqual(["orchestrator", "diagnosis"]);
});

test("켤 수 없는 설정: 켜진 후보가 없거나, 자격의 판이나 키가 없는 후보가 있으면 그 역할과 까닭을 낸다", () => {
  const revisions = new Map([["first", "r1"], ["second", "r2"]]);
  const credentials = { keys: { subscription: "KEY" }, revisionOf: (name: string) => revisions.get(name) ?? null };
  const both = ["diagnosis", "isolated_reader"] as const;
  const orders = (diagnosis: object) => registryOf({ ...DOC, orders: { ...DOC.orders, diagnosis } });
  // third는 꺼져 있어 판이 없어도 된다.
  expect(switchRefusal(registryOf(), both, credentials)).toBeNull();
  expect(switchRefusal(orders({ credits: [], subscriptions: ["third"] }), both, credentials)).toBe("diagnosis:no_candidate");
  revisions.delete("second");
  expect(switchRefusal(registryOf(), both, credentials)).toBe("diagnosis:revision_missing");
  expect(switchRefusal(orders({ credits: [], subscriptions: ["first"] }), both, credentials)).toBeNull();
  const credits = registryOf({ ...DOC, creditsEnabled: true, orders: { ...DOC.orders, diagnosis: { credits: ["first"], subscriptions: ["first"] } } });
  expect(switchRefusal(credits, both, credentials)).toBe("diagnosis:method_without_key");
  const { isolated_reader: _, ...rest } = DOC.orders;
  const readerless = registryOf({ ...DOC, orders: { ...rest, diagnosis: { credits: [], subscriptions: ["first"] } } });
  expect([switchRefusal(readerless, ["diagnosis"], credentials), switchRefusal(readerless, both, credentials)]).toEqual([null, "isolated_reader:no_candidate"]);
  expect(switchRefusal(fixedRegistry(null), ["diagnosis"], credentials)).toBe("diagnosis:no_candidate");
  // 본체의 자격도 고른 계정의 것이라 판과 키를 본다.
  const body = (subscriptions: string[]) => registryOf({ ...DOC, orders: { ...DOC.orders, orchestrator: { subscriptions } } });
  expect([["first"], ["third"], ["first", "second"]].map((line) => switchRefusal(body(line), ["orchestrator"], credentials))).toEqual([null, "orchestrator:no_candidate", "orchestrator:revision_missing"]);
  expect(switchRefusal(body(["first"]), ["orchestrator"], { ...credentials, keys: {} })).toBe("orchestrator:method_without_key");
});

describe("본체의 새 세션", () => {
  const MINUTE = 60_000;
  type Opened = readonly [account: string, minutesAgo: number, state?: LedgerRunState];
  // opened는 장부의 세션 실행이다(만든 차례대로). 실행 줄의 꼴은 실제 장부에서 얻고 계정, 만든 때, 상태만 바꾼다.
  function body(opened: readonly Opened[] = [], over: Partial<AccountSelectPorts> = {}) {
    const time = { at: NOW, pending: false };
    const ledger = ready(open(tempPath(), { clock: () => time.at }));
    const { run } = must(ledger.admitRun(session()));
    const rows = opened.map(([account, ago, state = "finalized"], i) => ({ ...run, runId: id(), queueSeq: i + 1, credential: credential(account), createdAt: NOW - ago * MINUTE, state }));
    const registry = registryOf({ ...DOC, accounts: DOC.accounts.map((row) => ({ ...row, enabled: true })), orders: { ...DOC.orders, orchestrator: { subscriptions: ["first", "second", "third"] } } });
    const select = createSessionSelect({
      ledger: { peekAccounts: () => ledger.peekAccounts(), listRuns: () => ({ known: true, value: rows }) },
      registry,
      clock: { peek: () => ({ state: "ok", at: time.at }) },
      failurePending: () => time.pending,
      ...over,
    });
    const pick = () => { const got = select(); return typeof got === "string" ? got : got.account; };
    return { ledger, time, registry, pick };
  }

  test("본체의 차례에서 막히지 않은 앞 계정을 고른다. 모두 막히거나, 거절당했거나, 적지 않은 실패가 있으면 기다린다", () => {
    const { ledger, time, pick } = body();
    expect(pick()).toBe("first");
    limit(ledger, "first", NOW + HOUR);
    expect(pick()).toBe("second");
    time.pending = true;
    expect(pick()).toBe("failure_unrecorded");
    time.pending = false;
    fails(ledger, "second", { state: "locked" }, "subscription_auth_failed");
    limit(ledger, "third", NOW + 2 * HOUR);
    expect(pick()).toBe("all_blocked");
    time.at = NOW + HOUR;
    expect(pick()).toBe("first");
    const { run } = must(ledger.admitRun(session({ credential: credential("third") })));
    must(ledger.recordAccountFailure({ runId: run.runId, cause: "access_policy", block: { state: "waiting", seat: "orchestrator", since: NOW }, failedAt: NOW, now: NOW }));
    expect(pick()).toBe("account_waiting");
  });

  test("확인할 때가 된 계정은 진단이 확인하고 있어도 기다리지 않고 쓴다", () => {
    const { ledger, time, pick } = body();
    limit(ledger, "first", NOW + 1);
    time.at = NOW + 1;
    must(ledger.admitRun(worker({ credential: credential("first"), inputRequestId: asked(ledger) })));
    expect(pick()).toBe("first");
  });

  test("한 시간 안에 이미 바뀌었으면 저절로 또 바꾸지 않는다: 마지막 계정이 멀쩡하면 그 계정이고, 막혔으면 기다린다", () => {
    expect(SESSION_SWITCH_WINDOW_MS).toBe(60 * MINUTE);
    const cases: [string, readonly Opened[], readonly string[], string][] = [
      ["세션이 없었다", [], ["first"], "second"],
      ["바뀐 적이 없다", [["first", 5], ["first", 1]], ["first"], "second"],
      ["방금 바뀌었고 마지막 계정이 막혔다", [["first", 90], ["second", 59]], ["first", "second"], "account_switch_capped"],
      ["바뀐 지 한 시간이 됐다", [["first", 90], ["second", 60]], ["first", "second"], "third"],
      ["바뀐 뒤 같은 계정으로 다시 열었다", [["first", 90], ["second", 59], ["second", 1]], ["first", "second"], "account_switch_capped"],
      ["앞 계정이 풀렸지만 마지막 계정이 멀쩡하다", [["first", 90], ["second", 59]], [], "second"],
      ["앞 계정이 풀렸고 한 시간이 지났다", [["first", 90], ["second", 60]], [], "first"],
      ["앞 계정이 풀렸고 마지막 계정이 막혔다", [["first", 90], ["second", 59]], ["second"], "account_switch_capped"],
      ["고른 계정이 마지막 계정과 같다", [["second", 90], ["first", 1]], ["second"], "first"],
      ["바뀐 실행이 시작하지 않았다", [["first", 90], ["second", 59, "not_started"], ["third", 1, "queued"]], ["first"], "second"],
      ["만든 때가 앞날로 읽힌다", [["first", 90], ["second", -5]], ["first", "second"], "account_switch_capped"],
    ];
    for (const [name, opened, blocked, expected] of cases) {
      const { ledger, pick } = body(opened);
      for (const account of blocked) limit(ledger, account, NOW + HOUR);
      expect([name, pick()]).toEqual([name, expected]);
    }
  });

  test("관리자가 고른 계정은 상한을 받지 않는다. 고른 계정이 막혀 차례로 돌아가면 상한을 받는다", () => {
    const { ledger, pick } = body([["first", 90], ["second", 5]]);
    must(ledger.setAccountPick({ seat: "orchestrator", account: "third", method: "subscription", pickedAt: NOW, until: NOW + HOUR, now: NOW }));
    expect(pick()).toBe("third");
    limit(ledger, "third", NOW + HOUR);
    expect(pick()).toBe("second");
    limit(ledger, "second", NOW + HOUR);
    expect(pick()).toBe("account_switch_capped");
  });

  test("마지막 계정이 꺼졌거나 차례에서 빠졌으면 멀쩡해도 그 계정으로 돌아가지 않는다", () => {
    const { registry } = body();
    const off = { ...registry, registered: registry.registered.map((row) => ({ ...row, enabled: row.account !== "second" })) };
    const gone = { ...registry, orders: { ...registry.orders, orchestrator: { credits: [], subscriptions: ["first", "third"] } } };
    for (const changed of [off, gone]) expect(body([["first", 90], ["second", 5]], { registry: changed }).pick()).toBe("account_switch_capped");
  });

  test("읽지 못하거나 던지면 까닭을 내고 고르지 않는다", () => {
    const { ledger } = body();
    const unread = { known: false, reason: "ledger_unreadable" } as never;
    const thrown = () => { throw new Error("secret-looking text"); };
    const read = { peekAccounts: () => ledger.peekAccounts(), listRuns: () => ledger.listRuns() };
    const cases: [Partial<AccountSelectPorts>, string][] = [
      [{ ledger: { ...read, peekAccounts: () => unread } }, "accounts_unread"],
      [{ ledger: { ...read, peekAccounts: thrown } }, "accounts_unread"],
      [{ ledger: { ...read, listRuns: () => unread } }, "runs_unread"],
      [{ ledger: { ...read, listRuns: thrown } }, "accounts_unread"],
      [{ clock: { peek: () => ({ state: "unavailable" }) as never } }, "clock_invalid"],
      [{ failurePending: thrown }, "accounts_unread"],
    ];
    for (const [ports, expected] of cases) expect(body([], ports).pick(), expected).toBe(expected);
  });
});
