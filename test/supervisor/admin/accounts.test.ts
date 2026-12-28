// 감독 관리 통로의 계정 명령 여섯. 처리기는 실제 임시 장부에 붙이고, 실패는 실제 판정이 남기는 꼴의 상태로 적는다.
// 계정 이름과 시각은 이 시험이 지어낸 값이다.
import { describe, expect, test } from "bun:test";
import { ACCOUNT_BLOCK_KINDS, ACCOUNT_SEATS, type AccountBlock, type AccountMethod, type AccountSeat, type Ledger, loadMigrations } from "../../../src/ledger/index.ts";
import { ACCOUNT, AUTH_METHODS } from "../../../src/ledger/input.ts";
import { type AccountRegistry, accountRegistry } from "../../../src/supervisor/accounts/registry.ts";
import { type AccountNote, type AccountPorts, fitAccounts } from "../../../src/supervisor/admin/accounts.ts";
import { ask as askSocket, type AskOutcome, type ClientHandlers, exitFor, requestOf, USAGE } from "../../../src/supervisor/admin/client.ts";
import { answerLine, createAdminHandlers } from "../../../src/supervisor/admin/commands.ts";
import {
  ACCOUNT_ALIAS,
  ACCOUNT_CAUSES,
  ACCOUNT_FIELDS,
  ACCOUNT_METHODS,
  ACCOUNT_PICK_MINUTES,
  ACCOUNT_SEAT_NAMES,
  ACCOUNT_STATES,
  ACCOUNT_WAIT_CAUSES,
  ACCOUNT_WRITES,
  type AccountRow,
  type Accounts,
  ADMIN_LIMITS,
  type AdminReply,
  encodeReply,
  encodeRequest,
  parseReply,
} from "../../../src/supervisor/admin/protocol.ts";
import type { AdminClockReading, AdminSources } from "../../../src/supervisor/admin/status.ts";
import { createSharedClock } from "../../../src/supervisor/runtime/shared-clock.ts";
import { digest, id, must, NOW, open, ready, session, tempPath, worker } from "../../ledger/helpers.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
type Ref = { account: string; method: AccountMethod };
const FIRST: Ref = { account: "first", method: "subscription" };
const SECOND: Ref = { account: "second", method: "subscription" };
const SECOND_API: Ref = { account: "second", method: "api_key" };

const DOC = {
  schema: "olive-account-registry/v1",
  creditsEnabled: true,
  accounts: [
    { name: "first", enabled: true, methods: ["subscription"] },
    { name: "second", enabled: true, methods: ["subscription", "api_key"] },
    { name: "third", enabled: false, methods: ["subscription"] },
    { name: "spare", enabled: true, methods: ["subscription", "api_key"] },
  ],
  orders: {
    orchestrator: { subscriptions: ["first", "second", "third"] },
    diagnosis: { credits: ["second"], subscriptions: ["first", "second"] },
  },
};
const registryOf = (doc: object = DOC): AccountRegistry => {
  const read = accountRegistry(new TextEncoder().encode(JSON.stringify(doc)), null);
  if (!read.ok) throw new Error(read.reason);
  return read.registry;
};
const without = (name: string) => ({
  ...DOC,
  accounts: DOC.accounts.filter((row) => row.name !== name),
  orders: { orchestrator: { subscriptions: DOC.orders.orchestrator.subscriptions.filter((row) => row !== name) } },
});

const EXPIRES = { kind: "known", at: NOW + 200 * DAY } as const;

interface Over {
  at?: number;
  clock?: () => AdminClockReading;
  floor?: () => number;
  registry?: AccountRegistry;
  gate?: ReturnType<AccountPorts["gate"]> | AccountPorts["gate"];
  restored?: boolean;
  alive?: boolean;
  switches?: AccountPorts["switches"];
  tokenExpiry?: AccountPorts["tokenExpiry"];
  ledger?: Partial<AccountPorts["ledger"]>;
}
function desk(ledger: Ledger, base: Over = {}) {
  const calls: string[] = [];
  const notes: AccountNote[] = [];
  const write =
    <K extends "setAccountPick" | "clearAccountPick" | "releaseAccountLock" | "releaseAccountWait">(key: K) =>
    (...args: Parameters<Ledger[K]>) => {
      calls.push(key);
      return (ledger[key] as (...a: unknown[]) => unknown).apply(ledger, args);
    };
  const send = (argv: string[], over: Over = {}): AdminReply | null => {
    const o = { ...base, ...over };
    const sources: AdminSources = {
      progress: () => ({ restored: o.restored ?? true, alive: o.alive ?? true, granted: true }),
      view: (cap) => {
        const read = ledger.peekStatus(cap, null);
        return read.known ? { known: true, value: { ...read.value, intakeOpen: true } } : read;
      },
      now: o.clock ?? (() => ({ state: "ok", at: o.at ?? NOW })),
    };
    const ports = {
      ledger: { setAccountPick: write("setAccountPick"), clearAccountPick: write("clearAccountPick"), releaseAccountLock: write("releaseAccountLock"), releaseAccountWait: write("releaseAccountWait"), peekAccounts: () => ledger.peekAccounts(), ...o.ledger },
      registry: o.registry ?? registryOf(),
      switches: o.switches ?? (() => false),
      tokenExpiry: o.tokenExpiry ?? (({ method }) => (method === "subscription" ? EXPIRES : null)),
      floor: o.floor ?? (() => o.at ?? NOW),
      gate: typeof o.gate === "function" ? o.gate : () => o.gate ?? "open",
      note: (note: AccountNote) => notes.push(note),
    } as AccountPorts;
    const call = requestOf(argv);
    if (call === null) throw new Error(`사용법: ${argv.join(" ")}`);
    const line = answerLine(encodeRequest(call).slice(0, -1), createAdminHandlers(sources, null, null, ports), 1);
    expect(new TextEncoder().encode(line).length).toBeLessThanOrEqual(ADMIN_LIMITS.replyMaxBytes);
    return parseReply(line.slice(0, -1));
  };
  const list = (over: Over = {}, argv = ["accounts"]): Accounts => {
    const reply = send(argv, over);
    if (reply?.kind !== "accounts") throw new Error(`목록이 아님: ${JSON.stringify(reply)}`);
    return reply.accounts;
  };
  return {
    calls,
    notes,
    send,
    list,
    row: (ref: Ref, over?: Over) => list(over).accounts.find((row) => row.account === ref.account && row.method === ref.method),
    seat: (seat: AccountSeat, over?: Over) => list(over).seats.find((row) => row.seat === seat),
    // 거절이면 사유, 쓰기면 outcome.
    outcome: (argv: string[], over?: Over) => {
      const reply = send(argv, over);
      return reply?.kind === "account_action" ? reply.action.outcome : reply?.kind === "refused" || reply?.kind === "unknown" ? reply.reason : reply;
    },
  };
}

const fail = (ledger: Ledger, ref: Ref, cause: string, block: AccountBlock, failedAt: number, now = failedAt) => {
  const credential = { ...ref, revision: "cred-1", digest: digest("cred-1") };
  const seat = block.state === "waiting" ? block.seat : "diagnosis";
  const runId = must(ledger.admitRun(seat === "orchestrator" ? session({ credential }) : worker({ role: seat, credential }))).run.runId;
  return must(ledger.recordAccountFailure({ runId, cause, block, failedAt, now })).outcome;
};
const lock = (ledger: Ledger, ref: Ref, at = NOW - HOUR, now = at) => fail(ledger, ref, ref.method === "subscription" ? "subscription_auth_failed" : "api_auth_failed", { state: "locked" }, at, now);
const limit = (ledger: Ledger, ref: Ref, until = NOW + 5 * HOUR, at = NOW - HOUR) => fail(ledger, ref, "usage_limit_reached", { state: "limited", recheckAt: until }, at);
const refuse = (ledger: Ledger, ref: Ref, seat: AccountSeat, since = NOW - HOUR, now = since) => fail(ledger, ref, "access_policy", { state: "waiting", seat, since }, since, now);
const fresh = () => ready(open(tempPath()));

describe("말의 꼴", () => {
  test("이름의 목록은 장부의 것과 같다", () => {
    const kinds = ACCOUNT_BLOCK_KINDS.map((kind) => kind.split(":") as [string, string, string]);
    const names = (waiting: boolean, at: 1 | 2) => [...new Set(kinds.filter(([, state]) => (state === "waiting") === waiting).map((kind) => kind[at]))].filter((name) => name !== "").sort();
    expect([...ACCOUNT_CAUSES].sort() as string[]).toEqual(names(false, 2));
    expect([...ACCOUNT_WAIT_CAUSES].sort() as string[]).toEqual(names(true, 2));
    expect(ACCOUNT_STATES.filter((state) => state !== "none").sort() as string[]).toEqual(names(false, 1));
    expect([...ACCOUNT_SEAT_NAMES]).toEqual([...ACCOUNT_SEATS]);
    expect([...ACCOUNT_METHODS]).toEqual([...AUTH_METHODS]);
    expect([ACCOUNT_ALIAS.source, ACCOUNT_ALIAS.flags]).toEqual([ACCOUNT.source, ACCOUNT.flags]);
  });

  test("argv: 칸 수가 다르거나 빈 값이면 사용법이고, 고르기의 시간만 뺄 수 있다", () => {
    for (const [command, fields] of Object.entries(ACCOUNT_FIELDS)) {
      const values = fields.map((field) => `v-${field}`);
      expect(requestOf([command, ...values]), command).toEqual({ command, fields: Object.fromEntries(fields.map((field) => [field, `v-${field}`])) } as never);
      expect(requestOf([command, ...values, "more"]), command).toBeNull();
      expect(requestOf([command, "", ...values.slice(1)]), command).toBeNull();
      if (command !== "account-use") expect(requestOf([command, ...values.slice(1)]), command).toBeNull();
      expect(USAGE.stderr).toContain(command);
    }
    expect(requestOf(["account-use", "first", "subscription", "orchestrator"])).toEqual({ command: "account-use", fields: { account: "first", method: "subscription", seat: "orchestrator" } });
    expect(requestOf(["account-use", "first", "subscription"])).toBeNull();
    expect(requestOf(["accounts", "first"])).toBeNull();
  });

  test("답의 칸이 하나라도 다르면 받지 않는다", () => {
    const ledger = fresh();
    refuse(ledger, FIRST, "orchestrator");
    lock(ledger, SECOND);
    const d = desk(ledger);
    d.send(["account-use", "second", "api_key", "diagnosis"]);
    const line = encodeReply({ kind: "accounts", accounts: d.list() }).slice(0, -1);
    expect(parseReply(line)?.kind).toBe("accounts");
    for (const [from, to] of [
      ['"omitted":0', '"omitted":0,"email":"x"'],
      ['"switching":false', '"switching":null'],
      ['"cause":"subscription_auth_failed"', '"cause":"token expired"'],
      ['"cause":"access_policy"', '"cause":"other"'],
      ['"state":"locked"', '"state":"waiting"'],
      [`"tokenExpiry":${JSON.stringify(EXPIRES)},`, ""],
      ...["{}", '"unknown"', '{"kind":"expired"}', '{"kind":"known"}', '{"kind":"known","at":null}', '{"kind":"known","at":0}', '{"kind":"known","at":1.5}', '{"kind":"known","at":1,"issued":1}', '{"kind":"unknown","at":1}'].map((bad) => [JSON.stringify(EXPIRES), bad] as const),
      ['"idle":"account_waiting"', '"idle":null'],
      [`"until":${NOW + DAY}`, '"until":null'],
      ["olive-accounts/v2", "olive-accounts/v1"],
      ["olive-accounts/v2", "olive-accounts/v3"],
      [`"source":"file"`, `"source":"file","switching":false`],
      [`,"switching":false}`, "}"],
    ] as const) {
      expect(line, from).toContain(from);
      expect(parseReply(line.replace(from, to)), to).toBeNull();
    }
    // 맨 위에 switching이 있고 역할 줄에는 없는 v1의 온전한 답.
    const v1 = line.replaceAll(`,"switching":false`, "").replace(`"source":"file"`, `"source":"file","switching":false`).replace("olive-accounts/v2", "olive-accounts/v1");
    expect(parseReply(v1)).toBeNull();
    const action = { outcome: "picked", account: "first", method: "subscription", seat: "orchestrator", until: NOW, effect: "used", switching: false } as const;
    expect(parseReply(encodeReply({ kind: "account_action", action }).slice(0, -1))).toEqual({ kind: "account_action", action });
    for (const bad of [{ until: null }, { effect: null }, { outcome: "unlocked" }, { outcome: "opened" }]) expect(parseReply(encodeReply({ kind: "account_action", action: { ...action, ...bad } as never }).slice(0, -1)), JSON.stringify(bad)).toBeNull();
  });

  test("진입점: 답이 요청과 맞으면 0과 한 줄, 다르면 적혔는지 모른다", () => {
    const call = requestOf(["account-use", "first", "subscription", "orchestrator", "60"])!;
    const action = { outcome: "picked", account: "first", method: "subscription", seat: "orchestrator", until: NOW, effect: "used", switching: false } as const;
    const exit = (reply: AdminReply, request = call) => exitFor({ kind: "reply", reply }, request);
    expect(exit({ kind: "account_action", action })).toEqual({ code: 0, stdout: `${JSON.stringify({ schema: "olive-account-action/v1", ...action })}\n`, stderr: "" });
    for (const wrong of [{ account: "second" }, { seat: "diagnosis" }, { method: "api_key" }, { outcome: "resumed", until: null, effect: null }] as const) {
      expect(exit({ kind: "account_action", action: { ...action, ...wrong } }).stderr, JSON.stringify(wrong)).toContain("write_unknown:mismatched");
    }
    expect(exit({ kind: "refused", reason: "ledger_refused" }).stderr).toContain("write_unknown:mismatched");
    expect(exit({ kind: "refused", reason: "method_locked" })).toEqual({ code: 1, stdout: "", stderr: "olive admin: 감독이 요청을 거절했다(method_locked)\n" });
    expect(exit({ kind: "unknown", reason: "restore_not_done" }).code).toBe(3);
    const accounts = desk(fresh()).list();
    expect(exit({ kind: "accounts", accounts }, { command: "accounts" }).code).toBe(0);
    expect(exit({ kind: "accounts", accounts }, requestOf(["account-status", "first"])!)).toMatchObject({ code: 1, stdout: "" });
    expect(exit({ kind: "accounts", accounts: { ...accounts, accounts: accounts.accounts.filter((row) => row.account === "first") } }, requestOf(["account-status", "first"])!).code).toBe(0);
  });

  test("쓰기 요청을 다 보낸 뒤 답을 잃으면 적혔는지 모른다. 읽기는 그냥 실패다", async () => {
    const lost = (argv: string[]): Promise<AskOutcome> =>
      askSocket(requestOf(argv)!, {
        connect: async (_path: string, handlers: ClientHandlers) => {
          queueMicrotask(() => queueMicrotask(() => queueMicrotask(() => handlers.close())));
          return { write: (bytes) => bytes.length, end: () => {} };
        },
        monoNow: () => 0,
        setTimer: () => () => {},
      });
    expect(await lost(["account-auto", "orchestrator"])).toEqual({ kind: "unanswered", reason: "closed" });
    expect(await lost(["accounts"])).toEqual({ kind: "failed", reason: "closed" });
  });
});

describe("목록과 상태", () => {
  test("상태, 까닭, 본 때, 다음 확인, 마지막 성공, 대기, 수동 선택과 그 끝을 싣는다", () => {
    const ledger = fresh();
    const runId = must(ledger.admitRun(worker({ credential: { ...SECOND, revision: "cred-1", digest: digest("cred-1") } }))).run.runId;
    must(ledger.recordAccountSuccess({ runId, succeededAt: NOW - 3 * HOUR, now: NOW - 3 * HOUR }));
    limit(ledger, SECOND);
    lock(ledger, SECOND_API);
    refuse(ledger, FIRST, "orchestrator");
    must(ledger.setAccountPick({ seat: "diagnosis", ...SECOND, pickedAt: NOW - 1, until: NOW + HOUR, now: NOW }));
    const d = desk(ledger);
    const { accounts, seats, ...head } = d.list();
    expect(head).toEqual({ at: NOW, source: "file", creditsEnabled: true, omitted: 0 });
    const clean = { state: "none", cause: null, seenAt: null, recheckAt: null, lastSuccessAt: null, tokenExpiry: EXPIRES, waits: [] };
    expect(accounts).toEqual([
      { ...FIRST, registered: true, enabled: true, ...clean, waits: [{ seat: "orchestrator", cause: "access_policy", since: NOW - HOUR }] },
      { ...SECOND, registered: true, enabled: true, state: "limited", cause: "usage_limit_reached", seenAt: NOW - HOUR, recheckAt: NOW + 5 * HOUR, lastSuccessAt: NOW - 3 * HOUR, tokenExpiry: EXPIRES, waits: [] },
      { ...SECOND_API, registered: true, enabled: true, ...clean, state: "locked", cause: "api_auth_failed", seenAt: NOW - HOUR, tokenExpiry: null },
      { account: "third", method: "subscription", registered: true, enabled: false, ...clean },
      { account: "spare", method: "subscription", registered: true, enabled: true, ...clean },
      { account: "spare", method: "api_key", registered: true, enabled: true, ...clean, tokenExpiry: null },
    ] as AccountRow[]);
    expect(seats).toEqual([
      { seat: "orchestrator", next: null, idle: "account_waiting", manual: "none", pick: null, switching: false },
      { seat: "diagnosis", next: FIRST, idle: null, manual: "blocked", pick: { ...SECOND, pickedAt: NOW - 1, until: NOW + HOUR }, switching: false },
      // 차례가 없는 역할.
      { seat: "isolated_reader", next: null, idle: "no_candidate", manual: "none", pick: null, switching: false },
      { seat: "code_author", next: null, idle: "no_candidate", manual: "none", pick: null, switching: false },
      { seat: "pr_review", next: null, idle: "no_candidate", manual: "none", pick: null, switching: false },
    ]);
    const one = d.list({}, ["account-status", "second"]);
    expect(one.accounts).toEqual(accounts.filter((row) => row.account === "second"));
    expect(one.seats).toEqual(seats);
    expect(d.outcome(["account-status", "nobody"])).toBe("account_unknown");
    expect(d.outcome(["account-status", "No Body"])).toBe("malformed");
    expect(d.calls).toEqual([]);
    expect(d.notes).toEqual([]);
  });

  test("상한을 넘으면 등록됐고 막힌 것이 없는 줄부터 빼고 뺀 수를 싣는다", () => {
    const name = (i: number) => `${"n".repeat(30)}${i}`;
    const row = (i: number, over: Partial<AccountRow> = {}): AccountRow => ({ account: name(i), method: "subscription", registered: true, enabled: true, state: "none", cause: null, seenAt: null, recheckAt: null, lastSuccessAt: NOW, tokenExpiry: EXPIRES, waits: [], ...over });
    const outside = [6, 7, 8].map((i) => row(i, { registered: false, enabled: false }));
    const locked = row(0, { state: "locked", cause: "subscription_auth_failed", seenAt: NOW });
    const waiting = row(1, { waits: [{ seat: "orchestrator", cause: "access_policy", since: NOW }] });
    const quiet = Array.from({ length: 30 }, (_, i) => row(i % 10));
    const full: Accounts = { at: NOW, source: "file", creditsEnabled: false, accounts: [locked, waiting, ...quiet, ...outside], seats: [], omitted: 0 };
    const fitted = fitAccounts(full);
    expect(fitted.accounts).toEqual(expect.arrayContaining([locked, waiting, ...outside]));
    expect(fitted.omitted).toBe(full.accounts.length - fitted.accounts.length);
    expect(fitted.omitted).toBeGreaterThan(0);
    expect(encodeReply({ kind: "accounts", accounts: fitted }).length).toBeLessThanOrEqual(ADMIN_LIMITS.replyMaxBytes);
    // 막힌 것이 없는 등록 밖의 줄은 등록된 줄을 다 뺀 뒤에, 막힌 줄보다 먼저 뺀다.
    const many = fitAccounts({ ...full, accounts: [...Array.from({ length: 12 }, (_, i) => ({ ...locked, account: name(i) })), ...quiet, ...Array.from({ length: 12 }, (_, i) => row(i, { registered: false }))] });
    expect(many.accounts.filter((r) => r.state === "locked").length).toBe(12);
    expect(many.accounts.filter((r) => r.registered && r.state === "none")).toEqual([]);
    // 등록된 계정이 모두 잠기고 기다려도, 역할을 기다리게 하는 등록 밖의 줄은 남는다. 등록 밖의 잠긴 줄은 그보다 먼저, 등록된 줄보다 나중에 뺀다.
    const former = row(9, { registered: false, enabled: false, waits: [{ seat: "diagnosis", cause: "access_policy", since: NOW }] });
    const outsideLocked = Array.from({ length: 20 }, (_, i) => ({ ...locked, account: name(i % 10), registered: false, enabled: false }));
    const busy = Array.from({ length: 16 }, (_, i) => ({ ...locked, account: name(i % 8), waits: waiting.waits }));
    const kept = fitAccounts({ ...full, accounts: [...busy, ...outsideLocked, former] });
    expect(kept.accounts).toContainEqual(former);
    expect(kept.accounts.filter((r) => r.registered)).toEqual([]);
    expect(fitAccounts({ ...full, accounts: [former, ...busy, ...outsideLocked] }).accounts[0]).toEqual(former);
    // 계정 셋이 두 방식을 쓰고 모든 역할이 고른 답은 빼지 않고도 들어간다.
    const seats = ACCOUNT_SEAT_NAMES.map((seat) => ({ seat, next: { account: name(0), method: "subscription" as const }, idle: null, manual: "blocked" as const, pick: { account: name(1), method: "subscription" as const, pickedAt: NOW, until: NOW + 1 }, switching: false }));
    expect(fitAccounts({ ...full, seats, accounts: [locked, waiting, ...quiet.slice(0, 4)] }).omitted).toBe(0);
    // 역할 줄은 빼지 않으므로, 모든 역할이 가장 긴 줄이어도 역할 줄이 다 남고 계정 줄도 들어갈 자리가 있어야 한다.
    const longest = "n".repeat(32);
    expect(longest).toMatch(ACCOUNT_ALIAS);
    const widest = seats.map((seat) => ({ ...seat, next: { ...seat.next, account: longest }, pick: { ...seat.pick, account: longest } }));
    const crowded = fitAccounts({ ...full, seats: widest });
    expect(crowded.seats).toEqual(widest);
    expect(crowded.accounts).toEqual(expect.arrayContaining([locked, waiting]));
    expect(new TextEncoder().encode(encodeReply({ kind: "accounts", accounts: crowded })).length).toBeLessThanOrEqual(ADMIN_LIMITS.replyMaxBytes);
  });

  test("토큰의 만료는 목록과 하나 보기의 줄마다 그대로 싣고, 쓰기는 그 값을 묻지 않는다", () => {
    const d = desk(fresh());
    const known = { kind: "known", at: NOW - DAY } as const;
    const tokenExpiry: AccountPorts["tokenExpiry"] = ({ account, method }) => (method === "api_key" || account === "third" ? null : account === "first" ? known : { kind: "unknown" });
    const shown = (argv?: string[]) => d.list({ tokenExpiry }, argv).accounts.map((row) => [row.account, row.method, row.tokenExpiry]);
    const unknown = { kind: "unknown" } as const;
    const second: ReturnType<typeof shown> = [["second", "subscription", unknown], ["second", "api_key", null]];
    expect(shown()).toEqual([["first", "subscription", known], ...second, ["third", "subscription", null], ["spare", "subscription", unknown], ["spare", "api_key", null]]);
    expect(shown(["account-status", "second"])).toEqual(second);
    const boom: Over = {
      tokenExpiry: () => {
        throw new Error("fixture");
      },
    };
    expect(d.outcome(["accounts"], boom)).toBe("read_threw");
    const action = { ...FIRST, seat: "orchestrator", until: null, effect: null, switching: false } as const;
    for (const [argv, expected] of [
      [["account-use", "first", "subscription", "orchestrator"], { ...action, outcome: "picked", until: NOW + DAY, effect: "used" }],
      [["account-auto", "orchestrator"], { ...action, outcome: "pick_cleared", account: null, method: null }],
      [["account-unlock", "first", "subscription"], { ...action, outcome: "nothing_to_unlock", seat: null }],
      [["account-resume", "first", "orchestrator"], { ...action, outcome: "nothing_to_resume" }],
    ] as const) expect(d.send([...argv], boom), argv[0]).toEqual({ kind: "account_action", action: expected });
  });

  test("역할 줄의 switching은 그 역할의 쓰기가 답하는 값과 같다. 역할이 없는 쓰기는 모두 참일 때만 참이다", () => {
    const ledger = fresh();
    // 계정을 고를 수 없는 역할도 장부에 선택이 남아 있으면 줄이 나온다.
    must(ledger.setAccountPick({ seat: "memory_curator", ...FIRST, pickedAt: NOW, until: NOW + DAY, now: NOW }));
    const d = desk(ledger);
    const off = { orchestrator: false, diagnosis: false, isolated_reader: false, code_author: false, pr_review: false, memory_curator: false };
    const on = { orchestrator: true, diagnosis: true, isolated_reader: true, code_author: true, pr_review: true, memory_curator: true };
    for (const [expected, unlock] of [
      [{ ...off, orchestrator: true }, false],
      [{ ...off, diagnosis: true }, false],
      [{ ...on, pr_review: false }, false],
      [{ ...on, memory_curator: false }, true],
      [on, true],
      [off, false],
    ] as const) {
      const over: Over = { switches: (seat) => expected[seat] };
      for (const argv of [["accounts"], ["account-status", "first"]]) expect(Object.fromEntries(d.list(over, argv).seats.map((row) => [row.seat, row.switching])), argv[0]).toEqual(expected);
      for (const seat of ACCOUNT_SEAT_NAMES) expect(d.send(["account-resume", "first", seat], over), seat).toMatchObject({ action: { seat, switching: expected[seat] } });
      expect(d.send(["account-unlock", "first", "subscription"], over)).toMatchObject({ action: { seat: null, switching: unlock } });
    }
  });
});

describe("고르기", () => {
  const use = (ref: Ref, seat: string, ...minutes: string[]) => ["account-use", ref.account, ref.method, seat, ...minutes];

  test("기본 24시간이고 1분부터 7일까지다. 그 밖의 시간과 끝없는 선택은 적지 않는다", () => {
    const ledger = fresh();
    const d = desk(ledger);
    for (const [minutes, length] of [[[], DAY], [["1"], MINUTE], [["360"], 6 * HOUR], [["10080"], 7 * DAY]] as const) {
      expect(d.send(use(SECOND, "orchestrator", ...minutes))).toEqual({
        kind: "account_action",
        action: { outcome: "picked", ...SECOND, seat: "orchestrator", until: NOW + length, effect: "used", switching: false },
      });
      expect(d.seat("orchestrator")).toMatchObject({ next: SECOND, manual: "used", pick: { ...SECOND, pickedAt: NOW, until: NOW + length } });
    }
    expect(ACCOUNT_PICK_MINUTES).toEqual({ standard: 1440, max: 10080 });
    const before = d.seat("orchestrator");
    d.calls.length = 0;
    for (const minutes of ["0", "10081", "999999999"]) expect(d.outcome(use(SECOND, "orchestrator", minutes)), minutes).toBe("duration_out_of_range");
    for (const minutes of ["-1", "1.5", "1e3", "forever", "Infinity", "null", "060", "9999999999"]) expect(d.outcome(use(SECOND, "orchestrator", minutes)), minutes).toBe("malformed");
    expect(d.calls).toEqual([]);
    expect(d.seat("orchestrator")).toEqual(before);
  });

  test("고를 수 없는 계정은 까닭으로 거절하고 장부를 부르지 않는다", () => {
    const ledger = fresh();
    lock(ledger, SECOND);
    lock(ledger, { account: "gone", method: "subscription" });
    refuse(ledger, FIRST, "orchestrator");
    const d = desk(ledger);
    const credits = registryOf({ ...DOC, creditsEnabled: false });
    for (const [argv, reason, over] of [
      [use(SECOND_API, "orchestrator"), "method_not_allowed"],
      [use(SECOND_API, "isolated_reader"), "method_not_allowed"],
      [use(SECOND_API, "pr_review"), "method_not_allowed"],
      [use(FIRST, "memory_curator"), "method_not_allowed"],
      [use({ account: "nobody", method: "subscription" }, "orchestrator"), "account_not_registered"],
      [use({ account: "gone", method: "subscription" }, "orchestrator"), "account_not_registered"],
      [use({ account: "first", method: "api_key" }, "diagnosis"), "account_not_registered"],
      [use({ account: "third", method: "subscription" }, "orchestrator"), "account_disabled"],
      [use(SECOND_API, "diagnosis"), "credits_disabled", { registry: credits }],
      [use({ account: "spare", method: "subscription" }, "orchestrator"), "not_in_order"],
      [use(FIRST, "code_author"), "not_in_order"],
      [use(FIRST, "pr_review"), "not_in_order"],
      [use(SECOND, "orchestrator"), "method_locked"],
      [use(SECOND, "diagnosis"), "method_locked"],
      [use(FIRST, "orchestrator"), "account_waiting"],
      [use(FIRST, "main"), "malformed"],
      [["account-use", "first", "oauth", "orchestrator"], "malformed"],
    ] as [string[], string, Over?][]) {
      expect(d.outcome(argv, over) as string, argv.join(" ")).toBe(reason);
    }
    expect(d.calls).toEqual([]);
    // 한 방식의 잠금은 같은 계정의 다른 방식을 막지 않고, 거절은 다른 역할을 막지 않는다.
    expect(d.outcome(use(SECOND_API, "diagnosis"))).toBe("picked");
    expect(d.outcome(use(FIRST, "diagnosis"))).toBe("picked");
  });

  test("한도에 걸린 계정은 고를 수 있지만 지금은 막혀 있다고 답하고, 한도가 풀리면 그 계정이 다음 후보다", () => {
    const ledger = fresh();
    limit(ledger, SECOND, NOW + 5 * HOUR);
    const d = desk(ledger);
    expect(d.send(use(SECOND, "orchestrator"))).toMatchObject({ action: { outcome: "picked", effect: "blocked" } });
    expect(d.seat("orchestrator")).toMatchObject({ next: FIRST, manual: "blocked" });
    expect(d.seat("orchestrator", { at: NOW + 5 * HOUR })).toMatchObject({ next: SECOND, manual: "used" });
  });

  test("거절당해 기다리는 역할은 그 뒤에 고른 다른 계정으로만 간다", () => {
    const ledger = fresh();
    must(ledger.setAccountPick({ seat: "orchestrator", ...SECOND, pickedAt: NOW - 2 * HOUR, until: NOW + DAY, now: NOW }));
    refuse(ledger, FIRST, "orchestrator");
    const d = desk(ledger);
    expect(d.seat("orchestrator")).toMatchObject({ next: null, idle: "account_waiting", manual: "blocked" });
    expect(d.send(use(SECOND, "orchestrator"))).toMatchObject({ action: { outcome: "picked", effect: "used" } });
    expect(d.seat("orchestrator")).toMatchObject({ next: SECOND, manual: "used" });
  });

  test("다시 띄워도 끝나는 때가 같고, 그때가 지나면 자동 순서다", () => {
    const path = tempPath();
    const first = ready(open(path));
    desk(first).send(use(SECOND, "orchestrator", "60"));
    first.close();
    const d = desk(ready(open(path, { clock: () => NOW + 40 * MINUTE })), { at: NOW + 40 * MINUTE });
    expect(d.seat("orchestrator")).toEqual({ seat: "orchestrator", next: SECOND, idle: null, manual: "used", pick: { ...SECOND, pickedAt: NOW, until: NOW + HOUR }, switching: false });
    expect(d.seat("orchestrator", { at: NOW + HOUR - 1 })?.manual).toBe("used");
    expect(d.seat("orchestrator", { at: NOW + HOUR })).toMatchObject({ next: FIRST, manual: "expired" });
  });

  test("자동으로 되돌리면 그 역할의 선택만 사라지고, 없었으면 그렇게 답한다", () => {
    const ledger = fresh();
    const d = desk(ledger);
    d.send(use(SECOND, "orchestrator"));
    d.send(use(SECOND, "diagnosis"));
    expect(d.send(["account-auto", "orchestrator"])).toEqual({
      kind: "account_action",
      action: { outcome: "pick_cleared", account: null, method: null, seat: "orchestrator", until: null, effect: null, switching: false },
    });
    expect(d.seat("orchestrator")).toMatchObject({ next: FIRST, manual: "none", pick: null });
    expect(d.seat("diagnosis")).toMatchObject({ manual: "used" });
    expect(d.outcome(["account-auto", "orchestrator"])).toBe("nothing_to_clear");
  });
});

describe("풀기", () => {
  test("구독 잠금만 푼다. 같은 계정의 API 잠금, 한도, 역할의 대기, 비상 정지는 그대로다", () => {
    const ledger = fresh();
    lock(ledger, SECOND);
    lock(ledger, SECOND_API);
    refuse(ledger, SECOND, "diagnosis");
    limit(ledger, FIRST);
    must(ledger.applyStop({ generation: 1, stopped: true, now: NOW }));
    const stop = ledger.readStop();
    const d = desk(ledger);
    expect(d.outcome(["account-unlock", "second", "api_key"])).toBe("unlock_subscription_only");
    expect(d.outcome(["account-unlock", "first", "subscription"])).toBe("nothing_to_unlock");
    expect(d.row(FIRST)).toMatchObject({ state: "limited", recheckAt: NOW + 5 * HOUR });
    expect(d.send(["account-unlock", "second", "subscription"])).toEqual({
      kind: "account_action",
      action: { outcome: "unlocked", ...SECOND, seat: null, until: null, effect: null, switching: false },
    });
    expect(d.row(SECOND)).toMatchObject({ state: "none", waits: [{ seat: "diagnosis" }] });
    expect(d.row(SECOND_API)).toMatchObject({ state: "locked" });
    expect(d.outcome(["account-unlock", "second", "subscription"])).toBe("nothing_to_unlock");
    expect(d.outcome(["account-unlock", "nobody", "subscription"])).toBe("account_unknown");
    expect(ledger.readStop()).toEqual(stop);
  });

  test("대기는 account-resume으로 그 역할만 풀고 잠금은 풀지 않는다", () => {
    const ledger = fresh();
    refuse(ledger, FIRST, "orchestrator");
    refuse(ledger, FIRST, "diagnosis");
    lock(ledger, FIRST);
    const d = desk(ledger);
    expect(d.outcome(["account-unlock", "first", "subscription"])).toBe("unlocked");
    expect(d.row(FIRST)?.waits.length).toBe(2);
    lock(ledger, FIRST, NOW + 1);
    expect(d.send(["account-resume", "first", "orchestrator"])).toMatchObject({ action: { outcome: "resumed", ...FIRST, seat: "orchestrator" } });
    expect(d.row(FIRST)).toMatchObject({ state: "locked", waits: [{ seat: "diagnosis" }] });
    expect(d.outcome(["account-resume", "first", "orchestrator"])).toBe("nothing_to_resume");
    expect(d.outcome(["account-resume", "nobody", "orchestrator"])).toBe("account_unknown");
  });
});

describe("등록에서 빠진 계정", () => {
  test("잠금과 대기는 풀리지 않고 등록 밖으로 보이며, 같은 이름으로 다시 등록해도 처음 본 때의 잠금이 그대로 보인다", () => {
    const ledger = fresh();
    lock(ledger, FIRST);
    refuse(ledger, FIRST, "orchestrator");
    const d = desk(ledger);
    const before = d.row(FIRST)!;
    const removed = { registry: registryOf(without("first")) };
    expect(d.row(FIRST, removed)).toEqual({ ...before, registered: false, enabled: false });
    // 계정이 사라졌다고 거절당한 역할이 다음 계정으로 가지 않는다.
    expect(d.seat("orchestrator", removed)).toMatchObject({ next: null, idle: "account_waiting" });
    expect(d.list(removed, ["account-status", "first"]).accounts).toEqual([{ ...before, registered: false, enabled: false }]);
    expect(d.row(FIRST)).toEqual(before);
    expect(d.outcome(["account-use", "first", "subscription", "diagnosis"])).toBe("method_locked");
    // 등록 밖이어도 풀 수 있고, 푼 뒤에도 장부에 남은 계정이라 목록에서 사라지지 않는다.
    expect(d.outcome(["account-unlock", "first", "subscription"], removed)).toBe("unlocked");
    expect(d.outcome(["account-resume", "first", "orchestrator"], removed)).toBe("resumed");
    expect(d.row(FIRST, removed)).toMatchObject({ registered: false, state: "none", waits: [] });
    expect(d.seat("orchestrator", removed)).toMatchObject({ next: SECOND });
  });

  test("등록된 계정이 모두 잠겨 답이 상한을 넘어도 역할을 기다리게 한 등록 밖 계정의 이름은 목록에 남는다", () => {
    const names = ["first", ...Array.from({ length: 7 }, (_, i) => `${"a".repeat(31)}${i}`)];
    const registry = registryOf({ ...DOC, accounts: names.map((name) => ({ name, enabled: true, methods: ["subscription", "api_key"] })), orders: { orchestrator: { subscriptions: names }, diagnosis: { credits: [], subscriptions: names } } });
    const ledger = fresh();
    for (const account of names) for (const method of ["subscription", "api_key"] as const) lock(ledger, { account, method });
    const former: Ref = { account: "former", method: "subscription" };
    refuse(ledger, former, "diagnosis");
    const seen = desk(ledger, { registry }).list();
    expect(seen.omitted).toBeGreaterThan(0);
    expect(seen.seats.find((row) => row.seat === "diagnosis")).toMatchObject({ next: null, idle: "account_waiting" });
    expect(seen.accounts.find((row) => row.account === "former")).toMatchObject({ registered: false, waits: [{ seat: "diagnosis", cause: "access_policy" }] });
  });

  test("선택만 남은 등록 밖 계정도 보이고 그 선택은 쓰이지 않는다. 방식 하나만 빠져도 그 방식의 줄이 등록 밖이다", () => {
    const ledger = fresh();
    const d = desk(ledger);
    d.send(["account-use", "second", "subscription", "orchestrator"]);
    lock(ledger, SECOND_API);
    const removed = { registry: registryOf(without("second")) };
    expect(d.row(SECOND, removed)).toMatchObject({ registered: false, state: "none" });
    expect(d.seat("orchestrator", removed)).toMatchObject({ next: FIRST, manual: "refused", pick: { account: "second" } });
    // 거절 하나만 남긴 계정은 푼 뒤에도 보인다.
    const gone: Ref = { account: "gone", method: "subscription" };
    refuse(ledger, gone, "diagnosis");
    expect(d.outcome(["account-resume", "gone", "diagnosis"])).toBe("resumed");
    expect(d.row(gone)).toMatchObject({ registered: false, state: "none", waits: [] });
    const subscriptionOnly = { ...DOC, accounts: DOC.accounts.map((row) => (row.name === "second" ? { ...row, methods: ["subscription"] } : row)), orders: { orchestrator: DOC.orders.orchestrator } };
    expect(d.row(SECOND_API, { registry: registryOf(subscriptionOnly) })).toMatchObject({ registered: false, state: "locked" });
    expect(d.row(SECOND, { registry: registryOf(subscriptionOnly) })).toMatchObject({ registered: true });
  });
});

describe("시계", () => {
  test("시계가 물러난 동안에도 앞날로 적힌 잠금과 대기를 풀고, 되풀이된 옛 실패는 다시 잠그지 않는다", () => {
    const ledger = fresh();
    lock(ledger, FIRST, NOW + HOUR);
    refuse(ledger, FIRST, "orchestrator", NOW + HOUR);
    const d = desk(ledger);
    expect(d.outcome(["account-unlock", "first", "subscription"])).toBe("unlocked");
    expect(d.outcome(["account-resume", "first", "orchestrator"])).toBe("resumed");
    expect(d.seat("orchestrator")).toMatchObject({ next: FIRST });
    expect(lock(ledger, FIRST, NOW + HOUR, NOW + 2 * HOUR)).toBe("settled");
  });

  test("거절이 지금과 같거나 앞날이면 넘지 못할 선택을 적지 않는다. 시계가 그때를 지나면 고를 수 있다", () => {
    const ledger = fresh();
    let wall = NOW + HOUR;
    const shared = createSharedClock({ now: () => wall });
    shared.now();
    refuse(ledger, FIRST, "orchestrator", NOW + HOUR);
    const d = desk(ledger, { clock: shared.peek, floor: shared.floor });
    const use = ["account-use", "second", "subscription", "orchestrator"];
    // 공유 시계는 물러난 벽시계를 따라가지 않고 같은 때에 멈춘다.
    wall = NOW;
    expect(d.outcome(use)).toBe("clock_behind");
    // 다시 띄운 감독의 시계는 물러난 값에서 시작한다.
    const again = createSharedClock({ now: () => wall });
    again.now();
    expect(d.outcome(use, { clock: again.peek, floor: again.floor })).toBe("clock_behind");
    expect(d.calls).toEqual([]);
    expect(d.seat("orchestrator")?.pick).toBeNull();
    // 벽시계가 지나도 하한이 거절의 때와 같은 동안은 아직이다. 다음 박자가 읽으면 고를 수 있다.
    wall = NOW + HOUR + 1;
    expect(d.outcome(use)).toBe("clock_behind");
    expect(d.calls).toEqual([]);
    shared.read();
    expect(d.send(use)).toMatchObject({ action: { outcome: "picked", effect: "used", until: NOW + HOUR + 1 + DAY } });
  });

  test("고른 뒤 시계가 물러난 채 적힌 거절은 그 선택이 넘지 못한다", () => {
    const ledger = fresh();
    let wall = NOW;
    const shared = createSharedClock({ now: () => wall });
    shared.now();
    const d = desk(ledger, { clock: shared.peek, floor: shared.floor });
    wall = NOW + 200;
    expect(d.send(["account-use", "second", "subscription", "diagnosis"])).toMatchObject({ action: { outcome: "picked", effect: "used" } });
    wall = NOW + 100;
    refuse(ledger, FIRST, "diagnosis", shared.now());
    wall = NOW + 201;
    expect(d.seat("diagnosis")).toMatchObject({ next: null, idle: "account_waiting", manual: "blocked", pick: { ...SECOND, pickedAt: NOW, until: NOW + DAY } });
    // 거절을 알고 다시 고르면 넘는다.
    shared.read();
    expect(d.send(["account-use", "second", "subscription", "diagnosis"])).toMatchObject({ action: { outcome: "picked", effect: "used" } });
  });

  // 벽시계가 200ms 튄 순간에 명령 하나를 부른 뒤의 하한과, 100ms로 돌아온 뒤 순서기가 읽을 시계의 답.
  const jumped = (ledger: Ledger, argv: string[], over: Over = {}) => {
    let wall = NOW;
    const shared = createSharedClock({ now: () => wall });
    shared.now();
    const d = desk(ledger, { clock: shared.peek, floor: shared.floor, ...over });
    wall = NOW + 200;
    const outcome = d.outcome(argv);
    const floor = shared.floor();
    wall = NOW + 100;
    return { outcome, floor, clock: shared.read().state, calls: d.calls };
  };

  test("어느 계정 명령도 하한을 올리지 않는다: 받아들인 고르기, 거절된 고르기, 조회, 나머지 쓰기 뒤에 감독의 시계 판정이 그대로다", () => {
    const still = { floor: NOW, clock: "ok" };
    const ledger = fresh();
    lock(ledger, FIRST);
    refuse(ledger, SECOND, "orchestrator");
    refuse(ledger, FIRST, "diagnosis", NOW + HOUR);
    const use = (account: string, method: string, seat: string, ...minutes: string[]) => ["account-use", account, method, seat, ...minutes];
    for (const [argv, outcome, over] of [
      [use("second", "subscription", "orchestrator", "0"), "duration_out_of_range"],
      [use("second", "api_key", "orchestrator"), "method_not_allowed"],
      [use("nobody", "subscription", "orchestrator"), "account_not_registered"],
      [use("third", "subscription", "orchestrator"), "account_disabled"],
      [use("second", "api_key", "diagnosis"), "credits_disabled", { registry: registryOf({ ...DOC, creditsEnabled: false }) }],
      [use("spare", "subscription", "orchestrator"), "not_in_order"],
      [use("first", "subscription", "orchestrator"), "method_locked"],
      [use("second", "subscription", "orchestrator"), "account_waiting"],
      [use("second", "subscription", "diagnosis"), "clock_behind"],
      [use("second", "subscription", "diagnosis"), "ledger_unreadable", { ledger: { peekAccounts: () => ({ known: false, reason: "closed" }) } }],
    ] as [string[], string, Over?][]) {
      expect(jumped(ledger, argv, over), outcome).toEqual({ outcome, ...still, calls: [] } as never);
    }
    const good = use("second", "subscription", "diagnosis");
    for (const [gate, outcome] of [["late", "late"], ["closed", "not_alive"], ["restore_not_done", "restore_not_done"]] as const) {
      expect(jumped(fresh(), good, { gate }), gate).toEqual({ outcome, ...still, calls: [] } as never);
    }
    for (const argv of [["accounts"], ["account-status", "first"], ["account-auto", "orchestrator"], ["account-unlock", "first", "subscription"], ["account-resume", "second", "orchestrator"]]) {
      expect(jumped(ledger, argv), argv[0]).toMatchObject(still);
    }
    expect(jumped(fresh(), good)).toEqual({ outcome: "picked", ...still, calls: ["setAccountPick"] } as never);
  });

  test("벽시계가 거절의 때를 지나 있어도 하한이 지나지 않았으면 적지 않는다", () => {
    const ledger = fresh();
    refuse(ledger, FIRST, "diagnosis", NOW + 150);
    const d = desk(ledger, { at: NOW + 200, floor: () => NOW + 100 });
    expect(d.outcome(["account-use", "second", "subscription", "diagnosis"])).toBe("clock_behind");
    expect(d.calls).toEqual([]);
  });

  test("고른 때를 읽는 사이 기한이 지나면 적지 않는다", () => {
    let late = false;
    const d = desk(fresh(), { gate: () => (late ? "late" : "open"), floor: () => ((late = true), NOW) });
    expect(d.outcome(["account-use", "second", "subscription", "diagnosis"])).toBe("late");
    expect(d.calls).toEqual([]);
  });

  test("아직 하한이 없으면 적지 않는다. 선택 기간은 하한부터 센다", () => {
    let wall = NOW;
    const shared = createSharedClock({ now: () => wall });
    const d = desk(fresh(), { clock: shared.peek, floor: shared.floor });
    const use = ["account-use", "second", "subscription", "diagnosis", "1"];
    expect(d.outcome(use)).toBe("clock_unavailable");
    expect([d.calls, shared.floor()]).toEqual([[], 0]);
    shared.read();
    wall = NOW + 500;
    expect(d.send(use)).toMatchObject({ action: { outcome: "picked", until: NOW + MINUTE } });
    expect(d.seat("diagnosis")?.pick).toEqual({ ...SECOND, pickedAt: NOW, until: NOW + MINUTE });
  });

  test("시각을 읽지 못하면 아무것도 적지 않고 모름이다", () => {
    const d = desk(fresh(), { clock: () => ({ state: "unavailable" }) });
    for (const argv of [["accounts"], ["account-use", "second", "subscription", "orchestrator"], ["account-auto", "orchestrator"], ["account-unlock", "first", "subscription"]]) expect(d.outcome(argv), argv[0]).toBe("clock_unavailable");
    expect(d.calls).toEqual([]);
  });
});

describe("장부와 문", () => {
  const ALL = [["accounts"], ["account-status", "first"], ["account-use", "second", "subscription", "orchestrator"], ["account-auto", "orchestrator"], ["account-unlock", "first", "subscription"], ["account-resume", "first", "orchestrator"]];

  test("계정 표가 없는 옛 장부에서는 모두 읽지 못함이고 장부를 고장 내지 않는다", () => {
    const old = () => ready(open(tempPath(), { migrations: loadMigrations().filter((migration) => migration.version < 20) }));
    const ledger = old();
    const d = desk(ledger);
    for (const argv of ALL) expect(d.outcome(argv), argv[0]).toBe("ledger_unreadable");
    expect(d.calls).toEqual([]);
    expect(ledger.health()).toEqual({ writable: true });
    // 대조군: 읽기를 거치지 않고 쓰면 장부 전체가 고장이 된다.
    const broken = old();
    broken.clearAccountPick({ seat: "orchestrator" });
    expect(broken.health().writable).toBe(false);
  });

  test("복원 전, 끝 차례, 기한 뒤에는 쓰지 않는다. 포트가 없으면 disabled다", () => {
    const ledger = fresh();
    lock(ledger, FIRST);
    refuse(ledger, FIRST, "orchestrator");
    const d = desk(ledger);
    for (const argv of ALL) expect(d.outcome(argv, { restored: false }), argv[0]).toBe("restore_not_done");
    for (const argv of ALL.slice(2)) {
      expect(d.outcome(argv, { alive: false }), argv[0]).toBe("not_alive");
      expect(d.outcome(argv, { gate: "closed" }), argv[0]).toBe("not_alive");
      expect(d.outcome(argv, { gate: "late" }), argv[0]).toBe("late");
      expect(d.outcome(argv, { gate: "restore_not_done" }), argv[0]).toBe("restore_not_done");
    }
    expect(d.calls).toEqual([]);
    const handlers = createAdminHandlers({} as AdminSources);
    for (const argv of ALL) expect(parseReply(answerLine(encodeRequest(requestOf(argv)!).slice(0, -1), handlers, 1).slice(0, -1)), argv[0]).toEqual({ kind: "refused", reason: "disabled" });
  });

  test("장부의 거절은 이름을 싣고, 알 수 없는 답이나 던짐은 적혔는지 모른다", () => {
    const ledger = fresh();
    lock(ledger, FIRST);
    refuse(ledger, FIRST, "orchestrator");
    const d = desk(ledger);
    const answers = (written: () => unknown) => ({ ledger: { setAccountPick: written, clearAccountPick: written, releaseAccountLock: written, releaseAccountWait: written } as never });
    for (const argv of ALL.slice(2)) {
      expect(d.send(argv, answers(() => ({ ok: false, reason: "ledger_unwritable" }))), argv[0]).toEqual({ kind: "refused", reason: "ledger_refused", refusal: "ledger_unwritable" });
      for (const odd of [undefined, {}, { ok: false, reason: "made_up" }, ...(argv[0] === "account-use" ? [] : [{ ok: true }])]) expect(d.outcome(argv, answers(() => odd)), `${argv[0]} ${JSON.stringify(odd)}`).toBe("write_unknown");
      expect(d.outcome(argv, answers(() => { throw new Error("x"); })), argv[0]).toBe("write_unknown");
    }
  });

  test("칸이 많거나 문자열이 아니면 장부를 읽기 전에 거절한다", () => {
    const d = desk(fresh());
    const handlers = createAdminHandlers({} as AdminSources, null, null, { note: () => {} } as unknown as AccountPorts);
    for (const request of [
      { command: "accounts", all: true },
      { command: "account-status" },
      { command: "account-status", account: 1 },
      { command: "account-use", account: "first", method: "subscription", seat: "orchestrator", minutes: 60 },
      { command: "account-use", account: "first", method: "subscription", seat: "orchestrator", until: "1" },
      { command: "account-resume", account: "first", seat: "orchestrator", method: "subscription" },
    ]) {
      expect(parseReply(answerLine(JSON.stringify(request), handlers, 1).slice(0, -1)), JSON.stringify(request)).toEqual({ kind: "refused", reason: "malformed" });
    }
    expect(d.calls).toEqual([]);
  });

  test("기록은 쓰기마다 한 줄이고 등록에도 장부에도 없는 이름은 옮기지 않는다", () => {
    const d = desk(fresh());
    d.send(["account-use", "second", "subscription", "orchestrator"]);
    d.send(["account-unlock", "pasted-secret", "subscription"]);
    d.send(["account-use", "pasted-secret", "subscription", "orchestrator"]);
    d.send(["account-status", "second"]);
    expect(d.notes).toEqual([
      { command: "account-use", account: "second", seat: "orchestrator", result: "picked", reason: null },
      { command: "account-unlock", account: null, seat: null, result: "refused", reason: "account_unknown" },
      { command: "account-use", account: null, seat: "orchestrator", result: "refused", reason: "account_not_registered" },
    ]);
    expect(ACCOUNT_WRITES.length).toBe(4);
  });
});
