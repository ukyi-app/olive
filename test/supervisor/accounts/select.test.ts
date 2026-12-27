// 배정과 본체의 새 세션이 쓸 계정 고르기(select.ts). 실제 임시 장부에 실제 판정이 남기는 꼴의 상태를 적고, 고른 답과 기다리는 까닭을 본다. 실제 조립을 지나는 길은
// ../admin/accounts-boot.test.ts가 본다. 계정 이름과 시각은 이 시험이 지어낸 값이다.
import { describe, expect, test } from "bun:test";
import type { Role } from "../../../src/contract/v1/index.ts";
import { ACCOUNT_SEATS, type AccountBlock, type AccountMethod, type AccountRunPeek, type AccountSeat, type Ledger, type LedgerRunState } from "../../../src/ledger/index.ts";
import { blockAfter } from "../../../src/supervisor/accounts/choose.ts";
import { ACCOUNT_WAITS, selectAccount } from "../../../src/supervisor/accounts/fixed.ts";
import { judgeFailure } from "../../../src/supervisor/accounts/judge.ts";
import { startableRuns } from "../../../src/supervisor/dispatch/assign-loop.ts";
import { rotationBoundaryAt } from "../../../src/supervisor/dispatch/session-loop.ts";
import { type AccountRegistry, accountRegistry, fixedRegistry } from "../../../src/supervisor/accounts/registry.ts";
import { type AccountSelectPorts, createAccountSelect, createSessionCredentialGate, createSessionSelect, SESSION_SWITCH_WINDOW_MS, type SessionSelectPorts, switchesAccount, switchRefusal } from "../../../src/supervisor/accounts/select.ts";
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
  type Opened = readonly [account: string, startedMinutesAgo: number, state?: LedgerRunState];
  // opened는 장부의 세션 실행이다(만든 차례대로). 실행 줄의 꼴은 실제 장부에서 얻고 계정, 때, 상태만 바꾼다. 만든 때는 시작한 때보다 늘 한참 앞이다: 고르기가
  // 만든 때로 세면 어긋난다.
  // time.day는 업무일이 시작한 때다. 처음에는 opened의 모든 세션보다 앞이다.
  function body(opened: readonly Opened[] = [], over: Partial<SessionSelectPorts> = {}) {
    const time = { at: NOW, pending: false, day: NOW - 12 * HOUR };
    const ledger = ready(open(tempPath(), { clock: () => time.at }));
    const { run } = must(ledger.admitRun(session()));
    const rows = opened.map(([account, ago, state = "finalized"], i) => ({ ...run, runId: id(), queueSeq: i + 1, credential: credential(account), createdAt: NOW - ago * MINUTE - 13 * HOUR, state }));
    const starts = new Map<string, number>(opened.map(([, ago], i) => [rows[i]!.runId, NOW - ago * MINUTE]));
    const registry = registryOf({ ...DOC, accounts: DOC.accounts.map((row) => ({ ...row, enabled: true })), orders: { ...DOC.orders, orchestrator: { subscriptions: ["first", "second", "third"] } } });
    const choose = createSessionSelect({
      ledger: { peekAccounts: () => ledger.peekAccounts(), peekAccountRun: (runId) => ({ known: true, value: { startedAt: starts.get(runId) ?? null } as AccountRunPeek }) },
      registry,
      clock: { peek: () => ({ state: "ok", at: time.at }) },
      failurePending: () => time.pending,
      dayStart: () => time.day,
      ...over,
    });
    const select = () => choose(rows);
    const pick = () => { const got = select(); return "reason" in got ? got.reason : got.account; };
    return { ledger, time, registry, rows, select, pick };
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
      ["시작한 때가 앞날로 읽힌다", [["first", 90], ["second", -5]], ["first", "second"], "account_switch_capped"],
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
    limit(ledger, "second", NOW + HOUR);
    const read: SessionSelectPorts["ledger"] = { peekAccounts: () => ledger.peekAccounts(), peekAccountRun: () => ({ known: true, value: { startedAt: NOW } as AccountRunPeek }) };
    const started = (startedAt: number | null) => ({ known: true as const, value: { startedAt } as AccountRunPeek });
    // 마지막 실행의 때는 읽히고 바뀐 실행의 때만 읽지 못한다.
    let asked = 0;
    const cases: [Partial<SessionSelectPorts>, string][] = [
      [{ ledger: { ...read, peekAccounts: () => unread } }, "accounts_unread"],
      [{ ledger: { ...read, peekAccounts: thrown } }, "accounts_unread"],
      [{ ledger: { ...read, peekAccountRun: () => unread } }, "runs_unread"],
      [{ ledger: { ...read, peekAccountRun: () => ({ known: true, value: null }) } }, "runs_unread"],
      [{ ledger: { ...read, peekAccountRun: () => started(null) } }, "runs_unread"],
      [{ ledger: { ...read, peekAccountRun: () => ((asked += 1) === 1 ? started(NOW) : unread) } }, "runs_unread"],
      [{ ledger: { ...read, peekAccountRun: thrown } }, "accounts_unread"],
      [{ clock: { peek: () => ({ state: "unavailable" }) as never } }, "clock_invalid"],
      [{ failurePending: thrown }, "accounts_unread"],
    ];
    for (const [ports, expected] of cases) expect(body([["first", 300], ["second", 120]], ports).select(), expected).toEqual({ reason: expected as never, opensAt: null });
  });

  // 풀리는 시각을 모르는 한도. 확인할 때는 실제 판정이 정한다.
  const guessed = (ledger: Ledger, account: string, failedAt: number) => {
    const block = blockAfter(judgeFailure("subscription", { tool: "interactive", event: "StopFailure", error: "rate_limit" }), "orchestrator", failedAt, null);
    fails(ledger, account, block as AccountBlock, "rate_limit", failedAt);
  };

  test("기다릴 때는 까닭과 함께 다시 볼 때를 낸다: 가장 이른 확인 때가 받은 시각에서 나왔을 때만이고, 짐작이면 없다. 시각으로 풀릴 계정이 하나도 없으면 잠김이라고 함께 낸다", () => {
    const lock = (ledger: Ledger, account: string) => fails(ledger, account, { state: "locked" }, "subscription_auth_failed");
    const known = (minutes: number) => (ledger: Ledger, account: string) => limit(ledger, account, NOW + minutes * MINUTE);
    const guess = (ledger: Ledger, account: string) => guessed(ledger, account, NOW);
    const cases: [string, readonly ((ledger: Ledger, account: string) => void)[], number | null, { locked?: true }?][] = [
      ["모두 짐작", [guess, guess, guess], null],
      ["모두 잠김", [lock, lock, lock], null, { locked: true }],
      ["하나만 짐작", [lock, guess, lock], null],
      ["받은 시각 하나", [lock, known(90), lock], NOW + 90 * MINUTE],
      ["받은 시각 가운데 이른 것", [known(90), known(45), known(200)], NOW + 45 * MINUTE],
      ["짐작이 받은 시각보다 이르다", [guess, known(90), lock], null],
      ["받은 시각이 짐작보다 이르다", [guess, known(20), lock], NOW + 20 * MINUTE],
    ];
    for (const [name, blocks, opensAt, locked = {}] of cases) {
      const { ledger, select } = body();
      blocks.forEach((block, i) => block(ledger, ["first", "second", "third"][i]!));
      expect([name, select()]).toEqual([name, { reason: "all_blocked", opensAt, ...locked }]);
    }
    const refused = body();
    limit(refused.ledger, "second", NOW + HOUR);
    const { run } = must(refused.ledger.admitRun(session({ credential: credential("first") })));
    must(refused.ledger.recordAccountFailure({ runId: run.runId, cause: "access_policy", block: { state: "waiting", seat: "orchestrator", since: NOW }, failedAt: NOW, now: NOW }));
    expect(refused.select()).toEqual({ reason: "account_waiting", opensAt: null });
    refused.time.pending = true;
    expect(refused.select()).toEqual({ reason: "failure_unrecorded", opensAt: null });
  });

  test("상한에 걸리면 마지막으로 바뀐 때부터 한 시간 뒤를 낸다. 막힌 계정의 풀리는 시각이나 같은 계정으로 다시 연 때가 아니다", () => {
    const { ledger, time, select } = body([["first", 200], ["third", 100], ["second", 40], ["second", 5]]);
    limit(ledger, "second", NOW + 3 * HOUR);
    expect(select()).toEqual({ reason: "account_switch_capped", opensAt: NOW + 20 * MINUTE });
    time.at = NOW + 20 * MINUTE - 1;
    expect(select()).toEqual({ reason: "account_switch_capped", opensAt: NOW + 20 * MINUTE });
    time.at = NOW + 20 * MINUTE;
    expect(select()).toEqual({ account: "first", method: "subscription" });
  });

  test("마지막 계정이 멀쩡하면 그대로 쓴다. 앞 계정으로는 막힌 적이 없거나, 받은 시각이 지났거나, 새 업무일의 첫 세션일 때만 돌아간다", () => {
    const opened: readonly Opened[] = [["first", 300], ["second", 120]];
    type Front = "clean" | "passed" | "ahead" | "guess";
    const today = NOW - 200 * MINUTE;
    const next = NOW - 119 * MINUTE;
    const cases: [string, Front, number, string][] = [
      ["막힌 적이 없다", "clean", today, "first"],
      ["받은 시각이 지났다", "passed", today, "first"],
      ["받은 시각이 앞날이다", "ahead", today, "second"],
      ["받은 시각이 앞날이면 새 업무일에도 건너뛴다", "ahead", next, "second"],
      ["짐작한 때가 지났다", "guess", today, "second"],
      ["짐작이어도 새 업무일의 첫 세션이다", "guess", next, "first"],
      ["마지막 세션이 업무일의 경계에 열렸다", "guess", NOW - 120 * MINUTE, "second"],
    ];
    for (const [name, front, day, expected] of cases) {
      const { ledger, time, pick } = body(opened);
      if (front === "guess") guessed(ledger, "first", NOW - 125 * MINUTE);
      else if (front !== "clean") fails(ledger, "first", { state: "limited", recheckAt: front === "passed" ? NOW : NOW + 1 }, "usage_limit_reached", NOW - 125 * MINUTE);
      time.day = day;
      expect([name, pick()]).toEqual([name, expected]);
      // 마지막 계정이 막혔으면 때와 상관없이 맨 앞부터 보되, 짐작한 계정보다 막힌 적 없는 계정이 먼저다.
      limit(ledger, "second", NOW + HOUR);
      expect([name, pick()]).toEqual([name, front === "ahead" || front === "guess" ? "third" : "first"]);
    }
  });

  test("마지막 계정이 그 세션을 시작한 뒤 한도에 걸렸으면 확인할 때가 됐어도 그대로 두지 않는다: 막힌 적 없거나 받은 시각이 지난 계정, 짐작한 때가 지난 다른 계정, 방금 실패한 계정의 차례다", () => {
    type Block = "clean" | "passed" | "locked" | number;
    // 끝의 칸은 새 업무일의 첫 세션일 때의 답이다. 없으면 같다.
    const cases: [string, readonly Opened[], readonly [Block, Block, Block], string, string?][] = [
      ["막힌 적 없는 뒤 계정이 짐작한 앞 계정보다 먼저다", [["first", 300], ["second", 120]], [125, 100, "clean"], "third"],
      ["받은 시각이 지난 앞 계정이 먼저다", [["first", 300], ["second", 120]], ["passed", 100, "clean"], "first"],
      ["모두 짐작이면 방금 실패한 계정은 맨 뒤다", [["first", 300], ["second", 120]], ["locked", 100, 90], "third"],
      ["차례의 첫 계정이 방금 실패했어도 맨 뒤다", [["first", 120]], [100, 90, "locked"], "second"],
      ["다른 계정이 모두 막혔으면 방금 실패한 계정이다", [["first", 300], ["second", 120]], ["locked", 100, "locked"], "second"],
      ["시작하기 전의 실패뿐이면 그대로다", [["first", 300], ["second", 120]], [125, 121, "clean"], "second", "first"],
      ["바뀐 지 한 시간이 안 됐으면 방금 실패한 계정으로만 연다", [["first", 300], ["second", 59]], [125, 50, "clean"], "second"],
    ];
    for (const newDay of [false, true]) {
      for (const [name, opened, blocks, expected, onNewDay = expected] of cases) {
        const { ledger, time, pick } = body(opened);
        blocks.forEach((block, i) => {
          const account = ["first", "second", "third"][i]!;
          if (typeof block === "number") guessed(ledger, account, NOW - block * MINUTE);
          else if (block === "locked") fails(ledger, account, { state: "locked" }, "subscription_auth_failed");
          else if (block === "passed") fails(ledger, account, { state: "limited", recheckAt: NOW }, "usage_limit_reached", NOW - 125 * MINUTE);
        });
        time.day = newDay ? NOW - 1 : NOW - 12 * HOUR;
        expect([name, newDay, pick()]).toEqual([name, newDay, newDay ? onNewDay : expected]);
      }
    }
  });

  test("모두 짐작이면 마지막 계정 바로 다음부터 한 바퀴를 본다. 마지막 계정이 차례에 없으면 맨 앞부터다. 새 업무일의 첫 세션도 같다", () => {
    const doc = { ...DOC, accounts: ["first", "second", "third", "fourth"].map((name) => ({ name, enabled: true, methods: ["subscription", "api_key"] })) };
    const cases: [string, readonly string[], readonly string[], string][] = [
      ["차례가 넷이고 바로 다음 계정이 잠겼다", ["first", "second", "third", "fourth"], ["third"], "fourth"],
      ["마지막 계정이 차례에서 빠졌다", ["first", "third", "fourth"], [], "first"],
    ];
    for (const newDay of [false, true]) {
      for (const [name, subscriptions, locked, expected] of cases) {
        const { ledger, time, pick } = body([["first", 300], ["second", 120]], { registry: registryOf({ ...doc, orders: { ...doc.orders, orchestrator: { subscriptions } } }) });
        for (const account of ["first", "second", "third", "fourth"]) {
          if (locked.includes(account)) fails(ledger, account, { state: "locked" }, "subscription_auth_failed");
          else guessed(ledger, account, NOW - 100 * MINUTE);
        }
        time.day = newDay ? NOW - 1 : NOW - 12 * HOUR;
        expect([name, newDay, pick()]).toEqual([name, newDay, expected]);
      }
    }
  });

  test("짐작한 앞 계정만 건너뛴다: 그 사이의 막힌 적 없는 계정으로는 돌아간다. 돌아가는 것도 상한을 받고 관리자가 고른 계정은 받지 않는다", () => {
    const middle = body([["first", 300], ["third", 120]]);
    guessed(middle.ledger, "first", NOW - 125 * MINUTE);
    expect(middle.pick()).toBe("second");
    const recent = body([["first", 300], ["second", 59]]);
    guessed(recent.ledger, "first", NOW - 60 * MINUTE);
    recent.time.day = NOW - 1;
    expect(recent.pick()).toBe("second");
    must(recent.ledger.setAccountPick({ seat: "orchestrator", account: "first", method: "subscription", pickedAt: NOW, until: NOW + HOUR, now: NOW }));
    recent.time.day = NOW - 12 * HOUR;
    expect(recent.pick()).toBe("first");
  });

  test("새 업무일은 하루 교체의 경계다: 04:00 Asia/Seoul 앞에 연 세션 뒤의 첫 세션에서만 앞 계정부터 다시 보고, 꺼져 있다가 늦게 떠도 같다", () => {
    const four = Date.parse("2026-12-28T04:00:00+09:00");
    const cases: [string, string, string][] = [
      ["2026-12-27T20:00:00+09:00", "2026-12-28T03:59:59+09:00", "second"],
      ["2026-12-27T20:00:00+09:00", "2026-12-28T04:00:00+09:00", "first"],
      ["2026-12-27T20:00:00+09:00", "2026-12-30T11:00:00+09:00", "first"],
      ["2026-12-28T04:05:00+09:00", "2026-12-28T23:00:00+09:00", "second"],
    ];
    for (const [last, now, expected] of cases) {
      const [openedAt, at] = [Date.parse(last), Date.parse(now)];
      const { ledger, pick } = body([["first", (NOW - openedAt) / MINUTE + 300], ["second", (NOW - openedAt) / MINUTE]], { clock: { peek: () => ({ state: "ok", at }) }, dayStart: rotationBoundaryAt });
      guessed(ledger, "first", four - 24 * HOUR);
      expect([now, pick()]).toEqual([now, expected]);
    }
  });

  test("자격 값을 보내기 앞의 확인: 그 계정과 방식의 잠금과 읽지 못함만 막는다. 한도와 다른 계정의 잠금은 막지 않는다", () => {
    const { ledger } = body();
    const gate = createSessionCredentialGate(ledger);
    const ref = (account: string, method: AccountMethod = "subscription") => ({ account, method });
    fails(ledger, "first", { state: "locked" }, "subscription_auth_failed");
    limit(ledger, "second", NOW + HOUR);
    expect([gate(ref("first")), gate(ref("first", "api_key")), gate(ref("second")), gate(ref("third"))]).toEqual(["account_locked", null, null, null]);
    must(ledger.releaseAccountLock({ ...ref("first"), now: NOW }));
    expect(gate(ref("first"))).toBeNull();
    expect(createSessionCredentialGate({ peekAccounts: () => ({ known: false, reason: "corrupt" }) as never })(ref("third"))).toBe("account_unread");
  });
});
