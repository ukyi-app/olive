// 구독 계정의 상태 줄(watch.ts)의 칸마다의 판정. 실제 임시 장부에 실제 장부 연산으로 상태를 적고 줄 전체를 본다. 실제 조립을 지나는 길은
// ../runtime/boot-account-watch.test.ts가 본다. 계정 이름과 시각은 이 시험이 지어낸 값이다.
import { expect, test } from "bun:test";
import type { AccountBlock, AccountSeat, Ledger } from "../../../src/ledger/index.ts";
import { logLine } from "../../../src/main/supervisor.ts";
import { type AccountRegistry, accountRegistry } from "../../../src/supervisor/accounts/registry.ts";
import { type AccountWatchPorts, createAccountWatch } from "../../../src/supervisor/accounts/watch.ts";
import { createSharedClock } from "../../../src/supervisor/runtime/shared-clock.ts";
import { digest, id, must, NOW, open, ready, session, tempPath, worker } from "../../ledger/helpers.ts";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

function registryOf(accounts: readonly { name: string; enabled?: boolean; methods?: readonly string[] }[], line = accounts.map(({ name }) => name)): AccountRegistry {
  const doc = {
    schema: "olive-account-registry/v1",
    creditsEnabled: false,
    accounts: accounts.map(({ name, enabled = true, methods = ["subscription"] }) => ({ name, enabled, methods })),
    orders: { orchestrator: { subscriptions: line } },
  };
  const read = accountRegistry(new TextEncoder().encode(JSON.stringify(doc)), null);
  if (!read.ok) throw new Error(read.reason);
  return read.registry;
}
const TWO = registryOf([{ name: "first" }, { name: "second" }]);

function world(registry = TWO, over: Partial<AccountWatchPorts> = {}) {
  const time = { at: NOW, mono: 0, reads: 0 };
  const faults = { armed: false };
  const ledger = ready(open(tempPath(), { clock: () => time.at, faults: { at: (point) => { if (faults.armed && point === "read") throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" }); } } }));
  const shared = createSharedClock({ now: () => (time.reads += 1, time.at) });
  const lines: string[] = [];
  const watch = createAccountWatch({ ledger, registry, clock: shared, monoNow: () => time.mono, log: (event: string, fields: object) => void lines.push(logLine(event, { ...fields })), ...over });
  // 박자가 그 시각을 읽은 뒤의 다음 바퀴. 이번 바퀴의 줄만 낸다.
  const round = (at = time.at) => {
    time.at = at;
    shared.now();
    lines.length = 0;
    watch.tick();
    time.mono += MINUTE;
    return [...lines];
  };
  return { ledger, time, faults, shared, lines, watch, round };
}
function fails(ledger: Ledger, account: string, block: AccountBlock, cause: string, seat: AccountSeat = "orchestrator"): string {
  const credential = { account, method: "subscription" as const, revision: "cred-1", digest: digest("cred-1") };
  const { run } = must(ledger.admitRun(seat === "orchestrator" ? session({ credential }) : worker({ credential })));
  must(ledger.recordAccountFailure({ runId: run.runId, cause, block, failedAt: NOW, now: NOW }));
  return run.runId;
}
const limit = (ledger: Ledger, account: string, recheckAt: number) => fails(ledger, account, { state: "limited", recheckAt }, "usage_limit_reached");
const lock = (ledger: Ledger, account: string) => fails(ledger, account, { state: "locked" }, "subscription_auth_failed");

const line = (account: string, on: readonly ("locked" | "moved" | "refused_main" | "refused_diagnosis")[] = []) =>
  `olive supervisor: account_watch account=${account} ${["locked", "moved", "refused_main", "refused_diagnosis"].map((name) => `${name}=${(on as readonly string[]).includes(name) ? 1 : 0}`).join(" ")}`;
const main = (blocked: 0 | 1) => `olive supervisor: account_watch_main blocked=${blocked}`;
const CLEAR = [line("first"), line("second"), main(0)];

test("moved는 확인할 때가 지나도 24시간은 1이고 그 정각에 0이다. 성공이 적히면 바로 0이다", () => {
  const { ledger, round } = world();
  const moved = [line("first", ["moved"]), line("second"), main(0)];
  expect(round()).toEqual(CLEAR);
  const recheckAt = NOW + 30 * MINUTE;
  limit(ledger, "first", recheckAt);
  for (const at of [NOW, recheckAt - 1, recheckAt, recheckAt + DAY - 1]) expect([at, round(at)]).toEqual([at, moved]);
  expect(round(recheckAt + DAY)).toEqual(CLEAR);

  const again = world();
  const run = limit(again.ledger, "first", recheckAt);
  expect(again.round(recheckAt)).toEqual(moved);
  must(again.ledger.recordAccountSuccess({ runId: run, succeededAt: recheckAt, now: recheckAt }));
  expect(again.round()).toEqual(CLEAR);
});

test("moved는 본체 차례의 맨 앞 켜진 계정의 한도이고 켜진 다른 후보가 있을 때만이다", () => {
  const off = (name: string) => ({ name, enabled: false });
  const cases: [string, AccountRegistry, string, boolean][] = [
    ["뒤 계정의 한도", TWO, "second", false],
    ["앞 계정이 꺼졌으면 다음 계정이 맨 앞이다", registryOf([off("first"), { name: "second" }, { name: "third" }]), "second", true],
    ["꺼진 앞 계정의 한도", registryOf([off("first"), { name: "second" }, { name: "third" }]), "first", false],
    ["다른 후보가 꺼졌다", registryOf([{ name: "first" }, off("second")]), "first", false],
    ["다른 후보가 차례에 없다", registryOf([{ name: "first" }, { name: "second" }], ["first"]), "first", false],
  ];
  for (const [name, registry, account, expected] of cases) {
    const { ledger, round } = world(registry);
    limit(ledger, account, NOW + MINUTE);
    expect([name, round().includes(line(account, ["moved"]))]).toEqual([name, expected]);
  }
});

test("잠금은 locked이고 moved가 아니다. 풀면 그 계정의 줄은 남고 0이다", () => {
  const { ledger, round } = world();
  lock(ledger, "first");
  expect(round()).toEqual([line("first", ["locked"]), line("second"), main(0)]);
  must(ledger.releaseAccountLock({ account: "first", method: "subscription", now: NOW }));
  expect(round()).toEqual(CLEAR);
});

test("거절은 역할마다 따로다. 등록 밖 계정의 거절도 싣고, 푼 뒤에도 그 계정의 줄을 0으로 낸다", () => {
  const { ledger, round } = world();
  const refuse = (account: string, seat: AccountSeat) => fails(ledger, account, { state: "waiting", seat, since: NOW }, "access_policy", seat);
  refuse("second", "diagnosis");
  refuse("gone", "orchestrator");
  // 거절로 기다리는 것은 모두 막힘이 아니다.
  expect(round()).toEqual([line("first"), line("second", ["refused_diagnosis"]), line("gone", ["refused_main"]), main(0)]);
  must(ledger.releaseAccountWait({ account: "gone", method: "subscription", seat: "orchestrator", now: NOW }));
  expect(round()).toEqual([line("first"), line("second", ["refused_diagnosis"]), line("gone"), main(0)]);
});

test("blocked는 본체의 후보가 모두 막힌 동안만 1이고 확인할 때가 되면 바로 0이다", () => {
  const { ledger, round } = world();
  limit(ledger, "first", NOW + 30 * MINUTE);
  lock(ledger, "second");
  const both = [line("first", ["moved"]), line("second", ["locked"])];
  expect(round(NOW + 30 * MINUTE - 1)).toEqual([...both, main(1)]);
  expect(round(NOW + 30 * MINUTE)).toEqual([...both, main(0)]);
});

test("구독이 아닌 방식만 등록한 계정과, 이름의 꼴이 다른 줄은 내지 않는다", () => {
  const { round } = world(registryOf([{ name: "first" }, { name: "second" }, { name: "paid", methods: ["api_key"] }], ["first", "second"]));
  expect(round()).toEqual(CLEAR);
  const row = (account: string) => ({ account, method: "subscription" as const, block: { state: "locked" as const }, cause: null, failedAt: NOW, lastSuccessAt: null });
  const odd = world(TWO, { ledger: { peekAccounts: () => ({ known: true, value: { states: ["someone@example.com", "first\nx", "gone"].map(row), refusals: [], picks: [] } }) } });
  expect(odd.round()).toEqual([line("first"), line("second"), line("gone", ["locked"]), main(0)]);
});

test("비밀로 보이는 이름은 별칭의 꼴에 맞아도 싣지 않고 hidden 한 줄로 합친다: 등록한 것도, 장부에만 남은 것도, 앞에 글자가 붙은 것도", () => {
  const token = (letter: string) => `glpat-${letter.repeat(20)}`;
  // 검사기는 sk- 뒤에 긴 소문자가 이어지는 정상 별칭도 비밀로 본다. 그 계정이 잠긴 것은 보여야 한다.
  const team = "sk-claude-primary-01";
  const { ledger, round } = world(registryOf([{ name: team }, { name: "second" }, { name: token("a"), enabled: false }, { name: `acct${token("b")}`, enabled: false }], [team, "second"]));
  fails(ledger, `x${token("c")}`, { state: "waiting", seat: "diagnosis", since: NOW }, "access_policy", "diagnosis");
  expect(round()).toEqual([line("hidden", ["refused_diagnosis"]), line("second"), main(0)]);
  must(ledger.releaseAccountWait({ account: `x${token("c")}`, method: "subscription", seat: "diagnosis", now: NOW }));
  expect(round()).toEqual([line("hidden"), line("second"), main(0)]);
  lock(ledger, team);
  expect(round()).toEqual([line("hidden", ["locked"]), line("second"), main(0)]);
  limit(ledger, "second", NOW + 30 * MINUTE);
  expect(round()).toEqual([line("hidden", ["locked"]), line("second"), main(1)]);
});

test("맨 앞 계정의 이름이 비밀로 보여도 넘어간 것은 hidden 줄에 보인다", () => {
  const { ledger, round } = world(registryOf([{ name: "sk-claude-primary-01" }, { name: "second" }]));
  limit(ledger, "sk-claude-primary-01", NOW + 30 * MINUTE);
  expect(round()).toEqual([line("hidden", ["moved"]), line("second"), main(0)]);
});

test("장부를 읽지 못한 바퀴는 줄이 없고 장부는 고장이 아니다. 읽히면 다음 바퀴에 다시 낸다", () => {
  const { ledger, faults, round } = world();
  faults.armed = true;
  expect(round()).toEqual([]);
  expect(ledger.health()).toEqual({ writable: true });
  faults.armed = false;
  expect(round()).toEqual(CLEAR);
});

test("시계는 이미 확정한 하한만 본다: 원천을 읽지 않고, 하한이 없으면 건너뛰며, 원천이 튀어도 하한과 판정이 그대로다", () => {
  const { ledger, time, shared, lines, watch } = world();
  watch.tick();
  expect([lines, time.reads]).toEqual([[], 0]);
  limit(ledger, "first", NOW + MINUTE);
  shared.now();
  time.at = NOW + 2 * DAY;
  time.mono += MINUTE;
  watch.tick();
  expect([lines, time.reads, shared.floor()]).toEqual([[line("first", ["moved"]), line("second"), main(0)], 1, NOW]);
});

test("1분에 한 번만 읽고, 무엇이 던져도 밖으로 던지지 않는다", () => {
  let reads = 0;
  const { time, watch, shared } = world(TWO, { ledger: { peekAccounts: () => (reads += 1, { known: false, reason: "io" }) } });
  shared.now();
  for (time.mono = 0; time.mono < 3 * MINUTE; time.mono += 1_000) watch.tick();
  expect(reads).toBe(3);
  const boom = () => {
    throw new Error("fixture");
  };
  for (const over of [{ ledger: { peekAccounts: boom } }, { clock: { floor: boom } }, { monoNow: boom }, { log: boom }] satisfies Partial<AccountWatchPorts>[]) {
    const w = world(TWO, over);
    w.shared.now();
    expect(() => w.watch.tick()).not.toThrow();
    expect(w.lines).toEqual([]);
  }
});
