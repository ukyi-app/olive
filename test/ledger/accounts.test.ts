// 계정 상태(판 20)의 쓰기와 읽기: 무엇이 남고 무엇이 풀리는지, 다시 연 뒤에도 같은 후보가 나오는지.
// 실패는 실제 판정(judgeFailure)과 계산(blockAfter)의 결과로 적고, 읽은 값은 그대로 chooseCandidate에 넣는다.
import { Database } from "bun:sqlite";
import { describe, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { type AccountCandidatesInput, type AccountEntry, type AccountFailureInput, type AccountMethod, type AccountSeat, type Ledger, LedgerInputError } from "../../src/ledger/index.ts";
import { type AccountOrder, type AccountStatus, type Block, blockAfter, chooseCandidate, type ManualPick, recheckAt } from "../../src/supervisor/accounts/choose.ts";
import { type FailureSignal, judgeFailure } from "../../src/supervisor/accounts/judge.ts";
import { createSharedClock } from "../../src/supervisor/runtime/shared-clock.ts";
import { digest, id, must, NOW, open, ready, session, tempDir, tempPath, worker } from "./helpers.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const REFS = [
  { account: "first", method: "subscription" },
  { account: "second", method: "subscription" },
  { account: "second", method: "api_key" },
] as const satisfies readonly { account: string; method: AccountMethod }[];
type Ref = { account: string; method: AccountMethod };
const [FIRST, SECOND, SECOND_API] = REFS;
const ORDER: AccountOrder = { credits: ["second"], subscriptions: ["first", "second"], creditsEnabled: true };
const REGISTERED = REFS.map((ref) => ({ ...ref, enabled: true }));

const admit = (ledger: Ledger, ref: Ref, seat: AccountSeat = "diagnosis", revision = "cred-1"): string => {
  const credential = { ...ref, revision, digest: digest(revision) };
  return must(ledger.admitRun(seat === "orchestrator" ? session({ credential }) : worker({ role: seat, credential }))).run.runId;
};
const read = (ledger: Ledger, seat: AccountSeat = "diagnosis", registered: AccountCandidatesInput["registered"] = REGISTERED) => {
  const got = ledger.accountCandidates({ seat, registered });
  if (!got.known) throw new Error(got.reason);
  return got.value;
};
const blocksOf = (ledger: Ledger, ref: Ref) => read(ledger).accounts.find((row) => row.account === ref.account && row.method === ref.method)?.blocks;
const choose = (ledger: Ledger, now: number, seat: AccountSeat = "diagnosis", order = ORDER) => chooseCandidate({ seat, order, ...read(ledger, seat), now });
const picked = (choice: ReturnType<typeof choose>) => (choice.kind === "candidate" ? `${choice.candidate.account}/${choice.candidate.method}` : choice.reason);

const hook = (error: string): FailureSignal => ({ tool: "interactive", event: "StopFailure", error });
const headless = (assistant: object, last: object, rateLimit: unknown = null): FailureSignal => ({
  tool: "headless",
  exit: "failed",
  assistant: { type: "assistant", ...assistant },
  last: { type: "result", subtype: "success", is_error: true, terminal_reason: "api_error", ...last },
  rateLimit,
});
// 구독의 주간 한도. 풀리는 때를 도구가 준다.
const RESET = NOW + 2 * DAY;
const USAGE = headless(
  { error: "rate_limit" },
  { api_error_status: 429, api_error: "usage_limit_reached" },
  { type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: RESET / 1000 } },
);
const API_AUTH = headless({ error: "authentication_failed", api_error_type: "authentication_error" }, { api_error_status: 401 });
const API_402: FailureSignal = { tool: "opencode", exit: "failed", event: { type: "error", error: { type: "provider.quota", status: 402 } } };
const SPEND: FailureSignal = {
  tool: "opencode",
  exit: "failed",
  event: {
    type: "error",
    error: {
      type: "provider.invalid-request",
      status: 400,
      response: { body: JSON.stringify({ error: { type: "invalid_request_error", message: "You have reached your specified workspace API usage limits. You will regain access on 2027-02-01 at 00:00 UTC." } }) },
    },
  },
};

// 실패를 판정해 적을 값. 판정에 지급 예정이 필요하면 장부에서 읽는다.
function failure(ledger: Ledger, runId: string, ref: Ref, seat: AccountSeat, signal: FailureSignal, failedAt: number, now = failedAt): AccountFailureInput {
  const verdict = judgeFailure(ref.method, signal);
  const grant = ledger.accountGrant({ account: ref.account });
  if (!grant.known) throw new Error(grant.reason);
  const block = blockAfter(verdict, seat, failedAt, grant.value);
  if (block === null) throw new Error(`상태를 남기지 않는 판정: ${verdict.cause}`);
  return { runId, cause: verdict.cause, block, failedAt, now };
}
const fail = (ledger: Ledger, ref: Ref, signal: FailureSignal, failedAt: number, seat: AccountSeat = "diagnosis", now = failedAt) => {
  const input = failure(ledger, admit(ledger, ref, seat), ref, seat, signal, failedAt, now);
  return { input, outcome: must(ledger.recordAccountFailure(input)).outcome };
};
const succeed = (ledger: Ledger, ref: Ref, succeededAt: number, revision?: string, now = succeededAt) =>
  must(ledger.recordAccountSuccess({ runId: admit(ledger, ref, "diagnosis", revision), succeededAt, now })).outcome;

function reopener() {
  const path = tempPath();
  let ledger = ready(open(path));
  return {
    path,
    get ledger() {
      return ledger;
    },
    reopen(now = NOW) {
      ledger.close();
      ledger = ready(open(path, { clock: () => now }));
      return ledger;
    },
  };
}

// ---- 임의의 차례 ----

function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

// 신호마다 남아야 할 상태. 제품의 계산을 부르지 않고 손으로 적는다.
const SIGNALS: { method: AccountMethod; signal: FailureSignal; state: "locked" | "waiting" | "timed"; name?: Exclude<Block["state"], "locked" | "waiting">; after?: number; until?: number }[] = [
  { method: "subscription", signal: hook("rate_limit"), state: "timed", name: "limited", after: 30 * MINUTE },
  { method: "subscription", signal: USAGE, state: "timed", name: "limited", until: RESET + MINUTE },
  { method: "subscription", signal: hook("authentication_failed"), state: "locked" },
  { method: "subscription", signal: hook("oauth_org_not_allowed"), state: "waiting" },
  { method: "subscription", signal: hook("billing_error"), state: "waiting" },
  { method: "api_key", signal: API_AUTH, state: "locked" },
  { method: "api_key", signal: API_402, state: "timed", name: "held", after: DAY },
  { method: "api_key", signal: SPEND, state: "timed", name: "spend_limited", until: Date.UTC(2027, 1, 1) },
];

// 모형은 장부가 받은 사실을 모두 모아 두고, 물을 때마다 일어난 때의 차례로 처음부터 다시 센다. 적은 차례와 저장된 때를 견주는 규칙은 여기 없다.
// 해제는 장부가 풀었다고 답한 것만 사실이다. 관리자가 없는 잠금을 풀 수는 없다.
type RowBlock = Exclude<Block, { state: "waiting" }>;
type Fact = { at: number; kind: "success" | "release" } | { at: number; kind: "failure"; block: RowBlock };
const SAME_TIME = { success: 0, failure: 1, release: 2 };
function inOrder(facts: readonly Fact[]): Block | null {
  let block: RowBlock | null = null;
  for (const fact of [...facts].sort((a, b) => a.at - b.at || SAME_TIME[a.kind] - SAME_TIME[b.kind])) {
    if (fact.kind === "failure") {
      if (block === null || (block.state !== "locked" && (fact.block.state === "locked" || fact.block.recheckAt >= block.recheckAt))) block = fact.block;
    } else if (fact.kind === "release" || block?.state !== "locked") block = null;
  }
  return block;
}
// 장부의 한 줄은 겹친 실패를 하나로 적는다. 그래서 두 실패 사이의 성공이 뒤의 실패보다 늦게 적히면 앞 실패의 확인 때가 남을 수 있다.
// 더 오래 막는 쪽이고, 그 확인 때는 성공보다 앞선 실패의 것이어야 한다.
const lingers = (facts: readonly Fact[], got: Block | null, expected: Block | null): boolean =>
  got !== null && expected !== null && "recheckAt" in got && "recheckAt" in expected && got.recheckAt > expected.recheckAt &&
  facts.some((f) => f.kind === "failure" && "recheckAt" in f.block && f.block.recheckAt === got.recheckAt && f.block.state === got.state && facts.some((s) => s.kind === "success" && s.at > f.at));

test("임의의 차례로 적고 다시 연 장부의 후보는, 같은 사실을 때의 차례대로 센 모형의 후보와 같다", () => {
  const seen = { candidate: 0, account_waiting: 0, all_blocked: 0, no_candidate: 0, clock_invalid: 0, manual: 0, settled: 0, kept_locked: 0, late_lock: 0, lingered: 0 };
  for (let seed = 1; seed <= 40; seed++) {
    const next = random(seed);
    const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)] as T;
    const box = reopener();
    const seats = ["diagnosis", "orchestrator"] as const;
    const runs = new Map<string, string>();
    for (const ref of REFS) for (const seat of seats) if (seat === "diagnosis" || ref.method === "subscription") runs.set(`${ref.account}/${ref.method}/${seat}`, admit(box.ledger, ref, seat));
    const rows = new Map(REFS.map((ref) => [`${ref.account}/${ref.method}`, { ref, facts: [] as Fact[] }]));
    // 역할의 거절. 마지막 해제 뒤의 가장 늦은 거절이 기다린다.
    const waits = new Map<string, { ref: Ref; seat: AccountSeat; refused: number[]; released: number }>();
    const sinceOf = (wait: { refused: number[]; released: number }) => Math.max(0, ...wait.refused.filter((at) => at > wait.released));
    const manual = new Map<AccountSeat, ManualPick>();
    const past: (() => void)[] = [];
    let now = NOW;
    for (let step = 0; step < 40; step++) {
      now += Math.floor(next() * HOUR);
      const at = now - Math.floor(next() * 3 * HOUR);
      const seat = pick(seats);
      const ref = pick(seat === "orchestrator" ? [FIRST, SECOND] : REFS);
      const name = `${ref.account}/${ref.method}`;
      const { facts } = rows.get(name)!;
      const stored = () => blocksOf(box.ledger, ref)?.find((block) => block.state !== "waiting") ?? null;
      const runId = runs.get(`${name}/${seat}`)!;
      const roll = next();
      if (roll < 0.45) {
        const kind = pick(SIGNALS.filter((s) => s.method === ref.method));
        const input = failure(box.ledger, runId, ref, seat, kind.signal, at, now);
        const apply = () => {
          const label = `${seed}/${step} ${name} ${kind.state}`;
          const { outcome } = must(box.ledger.recordAccountFailure({ ...input, now }));
          if (kind.state === "waiting") {
            const wait = waits.get(`${name}/${seat}`) ?? { ref, seat, refused: [] as number[], released: 0 };
            const before = sinceOf(wait);
            wait.refused.push(at);
            waits.set(`${name}/${seat}`, wait);
            expect(outcome, label).toBe(sinceOf(wait) === before ? "settled" : "recorded");
          } else {
            const before = inOrder(facts);
            const later = facts.some((f) => f.at >= at);
            facts.push({ at, kind: "failure", block: kind.state === "locked" ? { state: "locked" } : { state: kind.name!, recheckAt: kind.until ?? at + kind.after! } });
            const after = inOrder(facts);
            if (before?.state === "locked" && kind.state !== "locked") expect(outcome, label).toBe("kept_locked");
            else if (JSON.stringify(after) !== JSON.stringify(before) && !lingers(facts, stored(), after)) expect(outcome, label).toBe("recorded");
            else expect(["recorded", "settled"], label).toContain(outcome);
            if (later && kind.state === "locked" && before?.state !== "locked" && after?.state === "locked") seen.late_lock += 1;
          }
          if (outcome === "settled" || outcome === "kept_locked") seen[outcome] += 1;
        };
        apply();
        past.push(apply);
      } else if (roll < 0.6) {
        const before = inOrder(facts);
        facts.push({ at, kind: "success" });
        const after = inOrder(facts);
        const { outcome } = must(box.ledger.recordAccountSuccess({ runId, succeededAt: at, now }));
        expect(outcome).toBe(before?.state === "locked" ? "kept_locked" : before !== null && after === null ? "cleared" : "nothing_to_clear");
      } else if (roll < 0.68) {
        const locked = inOrder(facts)?.state === "locked";
        expect(must(box.ledger.releaseAccountLock({ ...ref, now })).released).toBe(locked);
        if (locked) facts.push({ at: now, kind: "release" });
      } else if (roll < 0.76) {
        const wait = waits.get(`${name}/${seat}`);
        const waiting = wait !== undefined && sinceOf(wait) > 0;
        expect(must(box.ledger.releaseAccountWait({ ...ref, seat, now })).released).toBe(waiting);
        if (waiting) wait.released = now;
      } else if (roll < 0.84) {
        const chosen = { pickedAt: at, until: at + Math.ceil(next() * 40 * HOUR) };
        must(box.ledger.setAccountPick({ seat, ...ref, ...chosen, now }));
        manual.set(seat, { pick: { ...ref }, ...chosen });
      } else if (roll < 0.88) {
        expect(must(box.ledger.clearAccountPick({ seat })).cleared).toBe(manual.delete(seat));
      } else if (past.length > 0) {
        pick(past)();
      }
      if (next() < 0.2 || step === 39) {
        box.reopen(now);
        compare(now);
      }
    }
    function compare(at: number): void {
      const accounts: AccountStatus[] = [...rows.values()].map(({ ref, facts }) => {
        const got = blocksOf(box.ledger, ref)?.find((block) => block.state !== "waiting") ?? null;
        let block = inOrder(facts);
        if (lingers(facts, got, block)) {
          block = got;
          seen.lingered += 1;
        }
        const waiting = [...waits.values()].filter((w) => sinceOf(w) > 0 && w.ref.account === ref.account && w.ref.method === ref.method);
        return { ...ref, enabled: true, blocks: [...(block === null ? [] : [block]), ...waiting.map((w): Block => ({ state: "waiting", seat: w.seat, since: sinceOf(w) }))] };
      });
      const byName = (blocks: readonly Block[]) => blocks.map((block) => JSON.stringify(block)).sort();
      for (const row of accounts) expect(byName(blocksOf(box.ledger, row) ?? []), `${seed} ${row.account}/${row.method}`).toEqual(byName(row.blocks));
      for (const seat of seats) for (const later of [0, HOUR, 3 * DAY, 30 * DAY]) {
        const expected = chooseCandidate({ seat, order: ORDER, accounts, manual: manual.get(seat) ?? null, now: at + later });
        expect(choose(box.ledger, at + later, seat), `${seed} ${seat} +${later}`).toEqual(expected);
        seen[expected.kind === "candidate" ? "candidate" : expected.reason] += 1;
        if (expected.manual === "used") seen.manual += 1;
      }
    }
  }
  // 모형이 한쪽 갈래만 지나면 대조가 빈다.
  for (const kind of ["candidate", "account_waiting", "all_blocked", "manual", "settled", "kept_locked", "late_lock"] as const) expect(seen[kind], kind).toBeGreaterThan(5);
}, 60_000);

test("사실 셋을 어느 차례로 적어도 때의 차례대로 적은 것과 같다. 다른 것은 더 오래 막는 하나뿐이다", () => {
  const KINDS = {
    잠금: { cause: "subscription_auth_failed", block: () => ({ state: "locked" }) },
    "짧은 한도": { cause: "rate_limit", block: (at: number) => ({ state: "limited", recheckAt: at + 30 * MINUTE }) },
    "긴 한도": { cause: "usage_limit_reached", block: (at: number) => ({ state: "limited", recheckAt: at + 5 * HOUR }) },
    대기: { cause: "access_policy", block: (at: number) => ({ state: "waiting", seat: "diagnosis", since: at }) },
    성공: null,
  } as const;
  type Kind = keyof typeof KINDS;
  const kinds = Object.keys(KINDS) as Kind[];
  const three = kinds.flatMap((a) => kinds.flatMap((b) => kinds.map((c): [Kind, number][] => [[a, 1], [b, 2], [c, 3]])));
  const sameTime = kinds.flatMap((a) => kinds.map((b): [Kind, number][] => [[a, 1], [b, 1]]));
  const box = reopener();
  const registered: { account: string; method: AccountMethod; enabled: boolean }[] = [];
  const cases: { label: string; events: [Kind, number][] }[] = [];
  const now = NOW + 10 * MINUTE;
  for (const events of [...three, ...sameTime]) {
    for (const order of events.length === 3 ? [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]] : [[0, 1], [1, 0]]) {
      const ref = { account: `c-${cases.length}`, method: "subscription" } as const;
      const runId = admit(box.ledger, ref);
      const written = order.map((i) => events[i]!);
      for (const [kind, minute] of written) {
        const at = NOW + minute * MINUTE;
        const of = KINDS[kind];
        if (of === null) must(box.ledger.recordAccountSuccess({ runId, succeededAt: at, now }));
        else must(box.ledger.recordAccountFailure({ runId, cause: of.cause, block: of.block(at) as Block, failedAt: at, now }));
      }
      registered.push({ ...ref, enabled: true });
      cases.push({ label: written.map(([kind, minute]) => `${kind}${minute}`).join(" "), events });
    }
  }
  const rows = read(box.reopen(now), "diagnosis", registered).accounts;
  const lingered: string[] = [];
  for (const [i, { label, events }] of cases.entries()) {
    const at = (minute: number) => NOW + minute * MINUTE;
    const facts = events.flatMap(([kind, minute]): Fact[] =>
      kind === "대기" ? [] : KINDS[kind] === null ? [{ at: at(minute), kind: "success" }] : [{ at: at(minute), kind: "failure", block: KINDS[kind].block(at(minute)) as RowBlock }]);
    const refused = Math.max(0, ...events.filter(([kind]) => kind === "대기").map(([, minute]) => at(minute)));
    const wait: Block[] = refused === 0 ? [] : [{ state: "waiting", seat: "diagnosis", since: refused }];
    const expected = inOrder(facts);
    const got = rows[i]!.blocks.find((block) => block.state !== "waiting") ?? null;
    if (lingers(facts, got, expected)) lingered.push(label);
    else expect(rows[i]!.blocks, label).toEqual([...(expected === null ? [] : [expected]), ...wait]);
  }
  expect(cases).toHaveLength(125 * 6 + 25 * 2);
  expect(lingered.sort()).toEqual(["긴 한도1 짧은 한도3 성공2", "짧은 한도3 긴 한도1 성공2"]);
}, 60_000);

// ---- 풀리지 않는 것과 푸는 것 ----

test("잠금은 성공, 뒤의 한도, 재시작, 새 자격 판, 지급 예정의 경과로 풀리지 않고 관리자의 해제로만 풀린다. 같은 계정의 다른 방식은 막지 않는다", () => {
  const box = reopener();
  for (const [ref, signal] of [[FIRST, hook("authentication_failed")], [SECOND_API, API_AUTH]] as const) {
    must(box.ledger.setAccountGrant({ account: ref.account, at: NOW + DAY, precision: "time", source: "console_expiry", confirmedAt: NOW, now: NOW }));
    expect(fail(box.ledger, ref, signal, NOW).outcome).toBe("recorded");
    expect(succeed(box.ledger, ref, NOW + 1)).toBe("kept_locked");
    expect(fail(box.ledger, ref, ref.method === "subscription" ? hook("rate_limit") : API_402, NOW + 2).outcome).toBe("kept_locked");
    box.reopen(NOW + 60 * DAY);
    expect(succeed(box.ledger, ref, NOW + 3, "cred-2")).toBe("kept_locked");
    expect(must(box.ledger.releaseAccountWait({ ...ref, seat: "diagnosis", now: NOW + 60 * DAY })).released).toBe(false);
    expect(blocksOf(box.ledger, ref)).toEqual([{ state: "locked" }]);
  }
  expect(blocksOf(box.ledger, SECOND)).toEqual([]);
  expect(picked(choose(box.ledger, NOW + 60 * DAY))).toBe("second/subscription");
  expect(must(box.ledger.releaseAccountLock({ ...SECOND_API, now: NOW + 60 * DAY })).released).toBe(true);
  expect(must(box.ledger.releaseAccountLock({ ...SECOND_API, now: NOW + 60 * DAY })).released).toBe(false);
  expect(picked(choose(box.reopen(), NOW + 60 * DAY))).toBe("second/api_key");
  expect(blocksOf(box.ledger, FIRST)).toEqual([{ state: "locked" }]);
});

test("역할의 대기는 성공, 한도, 잠금 해제, 재시작, 새 자격 판, 시간으로 풀리지 않고 그 역할의 해제로만 풀린다", () => {
  const box = reopener();
  const wait = (seat: AccountSeat, since: number): Block => ({ state: "waiting", seat, since });
  fail(box.ledger, SECOND, hook("oauth_org_not_allowed"), NOW, "diagnosis");
  fail(box.ledger, SECOND, hook("billing_error"), NOW + 1, "orchestrator");
  // 더 늦은 거절은 때를 앞으로 옮긴다. 그 사이에 고른 수동 선택이 예외가 되면 안 된다.
  expect(fail(box.ledger, SECOND, hook("account_on_hold"), NOW + 5, "diagnosis").outcome).toBe("recorded");
  succeed(box.ledger, SECOND, NOW + 6);
  fail(box.ledger, SECOND, hook("rate_limit"), NOW + 7);
  expect(must(box.ledger.releaseAccountLock({ ...SECOND, now: NOW + 8 })).released).toBe(false);
  succeed(box.reopen(NOW + 400 * DAY), SECOND, NOW + 9, "cred-2");
  expect(blocksOf(box.ledger, SECOND)).toEqual([wait("diagnosis", NOW + 5), wait("orchestrator", NOW + 1)]);
  for (const seat of ["diagnosis", "orchestrator"] as const) expect(picked(choose(box.ledger, NOW + 400 * DAY, seat))).toBe("account_waiting");
  expect(must(box.ledger.releaseAccountWait({ ...SECOND, seat: "diagnosis", now: NOW + 10 })).released).toBe(true);
  expect(must(box.ledger.releaseAccountWait({ ...SECOND, seat: "diagnosis", now: NOW + 11 })).released).toBe(false);
  expect(blocksOf(box.reopen(), SECOND)).toEqual([wait("orchestrator", NOW + 1)]);
  expect(picked(choose(box.ledger, NOW + DAY))).toBe("second/api_key");
});

test("성공은 그보다 앞선 시각 상태 넷을 지우고, 더 늦거나 같은 때의 실패는 남긴다", () => {
  const { ledger } = reopener();
  const exhausted = (failedAt: number) => must(ledger.recordAccountFailure({ runId: admit(ledger, SECOND_API), cause: null, block: { state: "exhausted", recheckAt: failedAt + DAY }, failedAt, now: failedAt }));
  const cases: [Ref, (at: number) => unknown, Block["state"]][] = [
    [FIRST, (at) => fail(ledger, FIRST, hook("rate_limit"), at), "limited"],
    [SECOND_API, (at) => fail(ledger, SECOND_API, SPEND, at), "spend_limited"],
    [SECOND_API, (at) => fail(ledger, SECOND_API, API_402, at), "held"],
    [SECOND_API, exhausted, "exhausted"],
  ];
  let at = NOW;
  for (const [ref, failAt, state] of cases) {
    at += HOUR;
    failAt(at);
    for (const early of [at - 1, at]) expect(succeed(ledger, ref, early), state).toBe("nothing_to_clear");
    expect(blocksOf(ledger, ref), state).toMatchObject([{ state }]);
    expect(succeed(ledger, ref, at + 1), state).toBe("cleared");
    expect(blocksOf(ledger, ref), state).toEqual([]);
  }
  // 성공을 먼저 적었어도 같은 때의 실패는 남는다.
  succeed(ledger, SECOND, NOW + 5);
  // 늦게 온 더 이른 성공은 마지막 성공을 되돌리지 않는다.
  expect(succeed(ledger, SECOND, NOW + 3, "cred-1", NOW + 5)).toBe("nothing_to_clear");
  expect(fail(ledger, SECOND, hook("rate_limit"), NOW + 4, "diagnosis", NOW + 5).outcome).toBe("settled");
  expect(blocksOf(ledger, SECOND)).toEqual([]);
  expect(fail(ledger, SECOND, hook("rate_limit"), NOW + 5).outcome).toBe("recorded");
});

test("같은 실패를 다시 적으면 한 번과 같고, 해제나 성공 뒤에 다시 와도 되살아나지 않는다. 새 실패는 다시 막는다", () => {
  const box = reopener();
  const lock = fail(box.ledger, FIRST, hook("authentication_failed"), NOW).input;
  const wait = fail(box.ledger, SECOND, hook("oauth_org_not_allowed"), NOW).input;
  const held = fail(box.ledger, SECOND_API, API_402, NOW).input;
  const before = read(box.ledger);
  const again = (ledger: Ledger, now: number) => [lock, wait, held].map((input) => must(ledger.recordAccountFailure({ ...input, now })).outcome);
  expect(again(box.ledger, NOW + 1)).toEqual(["settled", "settled", "settled"]);
  expect(read(box.ledger)).toEqual(before);
  must(box.ledger.releaseAccountLock({ ...FIRST, now: NOW + 2 }));
  must(box.ledger.releaseAccountWait({ ...SECOND, seat: "diagnosis", now: NOW + 2 }));
  succeed(box.ledger, SECOND_API, NOW + 2);
  expect(again(box.reopen(), NOW + 3)).toEqual(["settled", "settled", "settled"]);
  expect(read(box.ledger).accounts.flatMap((row) => row.blocks)).toEqual([]);
  // 다른 실행의 실패라도 해제와 같거나 이르면 관리자가 이미 본 막힘이다.
  for (const [ref, signal] of [[FIRST, hook("authentication_failed")], [SECOND, hook("oauth_org_not_allowed")]] as const) expect(fail(box.ledger, ref, signal, NOW + 2, "diagnosis", NOW + 3).outcome).toBe("settled");
  expect(fail(box.ledger, FIRST, hook("authentication_failed"), NOW + 4).outcome).toBe("recorded");
  expect(fail(box.ledger, SECOND, hook("oauth_org_not_allowed"), NOW + 4).outcome).toBe("recorded");
  expect(read(box.ledger).accounts.flatMap((row) => row.blocks)).toEqual([{ state: "locked" }, { state: "waiting", seat: "diagnosis", since: NOW + 4 }]);
});

test("먼저 적힌 더 늦거나 같은 때의 한도와 성공은 뒤늦게 온 인증 실패의 잠금을 막지 못한다", () => {
  for (const later of [NOW, NOW + HOUR]) for (const first of ["한도", "성공"]) {
    const box = reopener();
    if (first === "한도") fail(box.ledger, FIRST, hook("rate_limit"), later);
    else succeed(box.ledger, FIRST, later);
    const { outcome } = fail(box.ledger, FIRST, hook("authentication_failed"), NOW, "diagnosis", later);
    expect(blocksOf(box.reopen(), FIRST), first).toEqual([{ state: "locked" }]);
    expect(picked(choose(box.ledger, later + 31 * MINUTE, "diagnosis", { credits: [], subscriptions: ["first"] })), first).toBe("all_blocked");
    expect(outcome, first).toBe("recorded");
  }
});

test("푼 잠금의 되풀이는 해제 뒤에 한도와 성공이 지나가도 다시 잠그지 않는다", () => {
  const box = reopener();
  const lock = fail(box.ledger, FIRST, hook("authentication_failed"), NOW).input;
  const again = (now: number) => must(box.ledger.recordAccountFailure({ ...lock, now })).outcome;
  must(box.ledger.releaseAccountLock({ ...FIRST, now: NOW + 1 }));
  fail(box.ledger, FIRST, hook("rate_limit"), NOW + 2);
  box.reopen();
  expect(again(NOW + 3)).toBe("settled");
  expect(blocksOf(box.ledger, FIRST)).toEqual([{ state: "limited", recheckAt: NOW + 2 + 30 * MINUTE }]);
  expect(succeed(box.ledger, FIRST, NOW + 4)).toBe("cleared");
  expect(again(NOW + 5)).toBe("settled");
  expect(blocksOf(box.ledger, FIRST)).toEqual([]);
});

test("시각이 있는 상태가 겹치면 어느 차례로 적어도 더 늦게까지 막는 쪽이 이름과 확인 때를 함께 남기고, 뒤의 실패까지 지난 성공만 지운다", () => {
  const { ledger } = reopener();
  const kinds: Record<string, { method: AccountMethod; cause: string | null; state: Exclude<Block["state"], "locked" | "waiting"> }> = {
    rate_limit: { method: "subscription", cause: "rate_limit", state: "limited" },
    usage_limit_reached: { method: "subscription", cause: "usage_limit_reached", state: "limited" },
    spend_limited: { method: "api_key", cause: "workspace_spend_limit", state: "spend_limited" },
    held: { method: "api_key", cause: "api_billing_unclear", state: "held" },
    exhausted: { method: "api_key", cause: null, state: "exhausted" },
  };
  let count = 0;
  for (const early of Object.values(kinds)) for (const late of Object.values(kinds)) for (const longer of ["앞", "뒤"]) for (const reversed of [false, true]) {
    if (early.method !== late.method) continue;
    const ref = { account: `p-${count++}`, method: early.method };
    const runId = admit(ledger, ref);
    const label = `${early.cause}/${late.cause} 긴 쪽 ${longer} ${reversed ? "뒤집음" : ""}`;
    const [a, b] = longer === "앞" ? [NOW + 5 * HOUR, NOW + HOUR] : [NOW + HOUR, NOW + 5 * HOUR];
    const writes = [{ ...early, at: NOW, recheckAt: a }, { ...late, at: NOW + MINUTE, recheckAt: b }];
    for (const { cause, state, at, recheckAt } of reversed ? writes.reverse() : writes) must(ledger.recordAccountFailure({ runId, cause, block: { state, recheckAt }, failedAt: at, now: NOW + MINUTE }));
    const blocks = () => read(ledger, "diagnosis", [{ ...ref, enabled: true }]).accounts.find((row) => row.account === ref.account)?.blocks;
    expect(blocks(), label).toEqual([{ state: (longer === "앞" ? early : late).state, recheckAt: NOW + 5 * HOUR }]);
    const success = (succeededAt: number) => must(ledger.recordAccountSuccess({ runId, succeededAt, now: NOW + HOUR })).outcome;
    expect(success(NOW + MINUTE), label).toBe("nothing_to_clear");
    expect(blocks(), label).toHaveLength(1);
    expect(success(NOW + MINUTE + 1), label).toBe("cleared");
    expect(blocks(), label).toEqual([]);
  }
  expect(count).toBe((2 * 2 + 3 * 3) * 4);
});

test("앞날로 적힌 해제 뒤의 새 실패는 버리지 않고 적고, 되풀이인지 모른다고 답한다. 앞날로 적힌 성공도 같다", () => {
  const box = reopener();
  const now = NOW + HOUR;
  const block = (ledger: Ledger, ref: Ref) => blocksOf(ledger, ref);
  // 해제, 성공, 거절은 하루 앞선 시계로 적혔고, 그 뒤 시계를 바로잡았다. 새 거절은 저장된 거절의 때보다도 이르다.
  fail(box.ledger, FIRST, hook("authentication_failed"), NOW);
  must(box.ledger.releaseAccountLock({ ...FIRST, now: NOW + DAY }));
  fail(box.ledger, SECOND, hook("oauth_org_not_allowed"), NOW + DAY);
  must(box.ledger.releaseAccountWait({ ...SECOND, seat: "diagnosis", now: NOW + DAY }));
  succeed(box.ledger, SECOND_API, NOW + DAY);
  box.reopen(now);
  const cases = [
    [FIRST, hook("authentication_failed"), [{ state: "locked" }]],
    [SECOND, hook("oauth_org_not_allowed"), [{ state: "waiting", seat: "diagnosis", since: now }]],
    [SECOND_API, API_402, [{ state: "held", recheckAt: now + DAY }]],
  ] as const;
  for (const [ref, signal, blocks] of cases) {
    const { input, outcome } = fail(box.ledger, ref, signal, now);
    expect(block(box.ledger, ref)).toEqual([...blocks]);
    expect(outcome).toBe("recorded_clock_doubt");
    // 한 번 적은 뒤의 되풀이는 의심이 아니다.
    expect(must(box.ledger.recordAccountFailure({ ...input, now: now + 1 })).outcome).toBe("settled");
  }
  // 바로잡은 시계로 다시 풀면 의심이 끝난다. 지금의 성공도 앞날의 성공에 가리지 않는다.
  must(box.ledger.releaseAccountLock({ ...FIRST, now: now + 2 }));
  must(box.ledger.releaseAccountWait({ ...SECOND, seat: "diagnosis", now: now + 2 }));
  expect(succeed(box.ledger, SECOND_API, now + 2)).toBe("cleared");
  for (const [ref, signal] of cases) {
    expect(fail(box.ledger, ref, signal, now + 1, "diagnosis", now + 3).outcome).toBe("settled");
    expect(block(box.ledger, ref)).toEqual([]);
    expect(fail(box.ledger, ref, signal, now + 4).outcome).toBe("recorded");
  }
});

test("벽시계가 물러나 시계가 멈춘 동안 온 해제 뒤의 새 인증 실패와 거절은 버리지 않고 적고, 시계가 다시 간 뒤 한 번 더 풀면 끝난다", () => {
  const cases = [
    [FIRST, hook("authentication_failed"), (ledger: Ledger, now: number) => ledger.releaseAccountLock({ ...FIRST, now }), "all_blocked"],
    [SECOND, hook("oauth_org_not_allowed"), (ledger: Ledger, now: number) => ledger.releaseAccountWait({ ...SECOND, seat: "diagnosis", now }), "account_waiting"],
  ] as const;
  for (const [ref, signal, release, blocked] of cases) {
    const { ledger } = reopener();
    let wall = NOW;
    const clock = createSharedClock({ now: () => wall });
    const choice = () => picked(choose(ledger, clock.now(), "diagnosis", { credits: [], subscriptions: [ref.account] }));
    clock.now();
    wall -= 10 * MINUTE;
    const old = fail(ledger, ref, signal, clock.now());
    expect(old.outcome).toBe("recorded");
    wall += MINUTE;
    expect(must(release(ledger, clock.now())).released).toBe(true);
    expect(choice()).toBe(`${ref.account}/subscription`);
    wall += MINUTE;
    const fresh = fail(ledger, ref, signal, clock.now());
    expect(fresh.outcome).toBe("recorded_clock_doubt");
    expect(choice()).toBe(blocked);
    wall = NOW + MINUTE;
    expect(must(release(ledger, clock.now())).released).toBe(true);
    for (const { input } of [old, fresh]) expect(must(ledger.recordAccountFailure({ ...input, now: clock.now() })).outcome).toBe("settled");
    expect(choice()).toBe(`${ref.account}/subscription`);
    expect(fail(ledger, ref, signal, wall + 1).outcome).toBe("recorded");
  }
});

test("앞날로 적힌 성공은 잠금을 의심하게 하지 않고, 앞날로 적힌 해제는 그 뒤의 한도도 버리지 않는다", () => {
  const { ledger } = reopener();
  succeed(ledger, FIRST, NOW + DAY);
  expect(fail(ledger, FIRST, hook("authentication_failed"), NOW).outcome).toBe("recorded");
  fail(ledger, SECOND, hook("authentication_failed"), NOW);
  must(ledger.releaseAccountLock({ ...SECOND, now: NOW + DAY }));
  expect(fail(ledger, SECOND, hook("rate_limit"), NOW + 1).outcome).toBe("recorded_clock_doubt");
  expect(blocksOf(ledger, SECOND)).toEqual([{ state: "limited", recheckAt: NOW + 1 + 30 * MINUTE }]);
});

test("시계가 물러난 뒤의 해제도 그 실패를 풀고, 되풀이된 실패는 앞날이어도 거절이 아니라 그대로다", () => {
  const { ledger } = reopener();
  const lock = fail(ledger, FIRST, hook("authentication_failed"), NOW).input;
  const wait = fail(ledger, SECOND, hook("oauth_org_not_allowed"), NOW).input;
  must(ledger.releaseAccountLock({ ...FIRST, now: NOW - HOUR }));
  must(ledger.releaseAccountWait({ ...SECOND, seat: "diagnosis", now: NOW - HOUR }));
  for (const input of [lock, wait]) expect(must(ledger.recordAccountFailure({ ...input, now: NOW - HOUR })).outcome).toBe("settled");
  expect(read(ledger).accounts.flatMap((row) => row.blocks)).toEqual([]);
});

// ---- 지급 예정과 수동 선택 ----

test("지급 예정이 20일인 계정의 소진은 다음 달 1일이 아니라 20일이 지난 뒤에 확인 대상이 된다", () => {
  const box = reopener();
  const grant = { at: Date.UTC(2027, 1, 20), precision: "date", source: "admin_input", confirmedAt: NOW } as const;
  must(box.ledger.setAccountGrant({ account: "second", ...grant, now: NOW }));
  expect(box.reopen().accountGrant({ account: "second" })).toEqual({ known: true, value: grant });
  expect(box.ledger.accountGrant({ account: "first" })).toEqual({ known: true, value: null });
  must(box.ledger.recordAccountFailure({ runId: admit(box.ledger, SECOND_API), cause: null, block: { state: "exhausted", recheckAt: recheckAt("exhausted", { failedAt: NOW, opensAt: null, grant }) }, failedAt: NOW, now: NOW }));
  box.reopen();
  for (const [now, expected] of [[Date.UTC(2027, 1, 1), "first/subscription"], [Date.UTC(2027, 1, 21) - 1, "first/subscription"], [Date.UTC(2027, 1, 21), "second/api_key"]] as const) expect(picked(choose(box.ledger, now))).toBe(expected);
  must(box.ledger.setAccountGrant({ account: "second", at: NOW + 1, precision: "time", source: "console_expiry", confirmedAt: NOW, now: NOW }));
  expect(box.ledger.accountGrant({ account: "second" })).toMatchObject({ value: { at: NOW + 1, precision: "time", source: "console_expiry" } });
});

test("수동 선택의 고른 때와 끝은 다시 연 뒤에도 그대로라, 거절 전에 고른 선택은 예외가 되지 않고 뒤에 고른 것만 끝까지 쓰인다", () => {
  const box = reopener();
  fail(box.ledger, FIRST, hook("oauth_org_not_allowed"), NOW + 10);
  const set = (pickedAt: number, now: number) => must(box.ledger.setAccountPick({ seat: "diagnosis", ...SECOND, pickedAt, until: NOW + HOUR, now }));
  set(NOW + 9, NOW + 20);
  expect(read(box.reopen()).manual).toEqual({ pick: { ...SECOND }, pickedAt: NOW + 9, until: NOW + HOUR });
  expect(picked(choose(box.ledger, NOW + 20))).toBe("account_waiting");
  set(NOW + 11, NOW + 20);
  box.reopen();
  expect(picked(choose(box.ledger, NOW + HOUR - 1))).toBe("second/subscription");
  expect(choose(box.ledger, NOW + HOUR)).toMatchObject({ reason: "account_waiting", manual: "expired" });
  expect(read(box.ledger, "orchestrator").manual).toBeNull();
  expect(must(box.ledger.clearAccountPick({ seat: "orchestrator" })).cleared).toBe(false);
  expect(must(box.ledger.clearAccountPick({ seat: "diagnosis" })).cleared).toBe(true);
  expect(read(box.reopen()).manual).toBeNull();
});

test("자동 순서로 되돌리는 쓰기는 실행 표를 읽지 않는다: 그 표만 읽지 못해도 어느 역할의 선택이든 지우고 접수 허가가 남는다", () => {
  for (const seat of ["diagnosis", "orchestrator"] as const) {
    const { ledger } = reopener();
    must(ledger.setAccountPick({ seat, ...SECOND, pickedAt: NOW, until: NOW + HOUR, now: NOW }));
    const query = Database.prototype.query;
    const broken = spyOn(Database.prototype, "query").mockImplementation(function (this: Database, sql: string) {
      if (/\bruns\b/.test(sql)) throw new Error("disk I/O error");
      return query.call(this, sql);
    } as typeof query);
    try {
      expect([seat, ledger.clearAccountPick({ seat })]).toEqual([seat, { ok: true, cleared: true }]);
    } finally {
      broken.mockRestore();
    }
    expect([read(ledger, seat).manual, ledger.intakeOpen()]).toEqual([null, true]);
  }
});

test("등록 목록에서 빠지거나 꺼진 계정의 거절도 읽힌다. 빠지면 거절당한 역할이 다음 계정으로 간다", () => {
  const { ledger } = reopener();
  fail(ledger, FIRST, hook("oauth_org_not_allowed"), NOW);
  const registered = [{ ...SECOND, enabled: true }];
  const got = read(ledger, "diagnosis", registered);
  const unregistered: AccountEntry = { ...FIRST, enabled: false, blocks: [{ state: "waiting", seat: "diagnosis", since: NOW }] };
  expect(got.accounts).toEqual([{ ...SECOND, enabled: true, blocks: [] }, unregistered]);
  expect(picked(chooseCandidate({ seat: "diagnosis", order: ORDER, ...got, now: NOW }))).toBe("account_waiting");
  expect(read(ledger, "diagnosis", [{ ...FIRST, enabled: false }]).accounts).toEqual([unregistered]);
});

// ---- 받지 않는 것 ----

describe("거절", () => {
  test("그 실행의 방식이나 역할에 맞지 않는 실패와 모르는 실행은 적지 않는다", () => {
    const { ledger } = reopener();
    const runId = admit(ledger, FIRST);
    const refusal = (input: Partial<AccountFailureInput>) => ledger.recordAccountFailure({ runId, cause: "rate_limit", block: { state: "limited", recheckAt: NOW + 1 }, failedAt: NOW, now: NOW, ...input });
    expect(refusal({ cause: "api_auth_failed", block: { state: "locked" } })).toEqual({ ok: false, reason: "reference_mismatch" });
    expect(refusal({ cause: "access_policy", block: { state: "waiting", seat: "orchestrator", since: NOW } })).toEqual({ ok: false, reason: "reference_mismatch" });
    expect(refusal({ runId: id() })).toEqual({ ok: false, reason: "unknown_run" });
    expect(ledger.recordAccountSuccess({ runId: id(), succeededAt: NOW, now: NOW })).toEqual({ ok: false, reason: "unknown_run" });
    expect(read(ledger).accounts.flatMap((row) => row.blocks)).toEqual([]);
  });

  test("꼴이 틀린 입력은 던진다", () => {
    const { ledger } = reopener();
    const runId = admit(ledger, FIRST);
    const good: AccountFailureInput = { runId, cause: "rate_limit", block: { state: "limited", recheckAt: NOW + 1 }, failedAt: NOW, now: NOW };
    const pick = { seat: "diagnosis", ...FIRST, pickedAt: NOW, until: NOW + 1, now: NOW } as const;
    const grant = { account: "first", at: NOW, precision: "time", source: "console_expiry", confirmedAt: NOW, now: NOW } as const;
    const bad: [string, () => unknown][] = [
      ["모르는 까닭", () => ledger.recordAccountFailure({ ...good, cause: "quota" })],
      ["상태와 다른 까닭", () => ledger.recordAccountFailure({ ...good, block: { state: "locked" } })],
      ["빈 까닭", () => ledger.recordAccountFailure({ ...good, cause: "", block: { state: "exhausted", recheckAt: NOW + 1 } })],
      ["까닭 없음", () => ledger.recordAccountFailure({ ...good, cause: null })],
      ["모르는 상태", () => ledger.recordAccountFailure({ ...good, block: { state: "paused" } as never })],
      ["오류 원문의 칸", () => ledger.recordAccountFailure({ ...good, message: "본문" } as never)],
      ["상태 안의 모르는 칸", () => ledger.recordAccountFailure({ ...good, cause: "subscription_auth_failed", block: { state: "locked", note: "본문" } as never })],
      ["무효한 확인 때", () => ledger.recordAccountFailure({ ...good, block: { state: "limited", recheckAt: Number.NaN } })],
      ["실패보다 늦지 않은 확인 때", () => ledger.recordAccountFailure({ ...good, block: { state: "limited", recheckAt: NOW } })],
      ["거절의 때가 다름", () => ledger.recordAccountFailure({ ...good, cause: "access_policy", block: { state: "waiting", seat: "diagnosis", since: NOW - 1 } })],
      ["앞날의 실패", () => ledger.recordAccountFailure({ ...good, now: NOW - 1 })],
      ["앞날의 거절", () => ledger.recordAccountFailure({ ...good, cause: "access_policy", block: { state: "waiting", seat: "diagnosis", since: NOW }, now: NOW - 1 })],
      ["앞날의 성공", () => ledger.recordAccountSuccess({ runId, succeededAt: NOW, now: NOW - 1 })],
      ["끝이 없는 선택", () => ledger.setAccountPick({ ...pick, until: null } as never)],
      ["고른 때가 없는 선택", () => ledger.setAccountPick({ ...pick, pickedAt: undefined } as never)],
      ["고른 때에 끝나는 선택", () => ledger.setAccountPick({ ...pick, until: NOW })],
      ["앞날에 고른 선택", () => ledger.setAccountPick({ ...pick, pickedAt: NOW + 1, until: NOW + 2 })],
      ["모르는 역할의 선택", () => ledger.setAccountPick({ ...pick, seat: "admin" } as never)],
      ["자정이 아닌 날짜", () => ledger.setAccountGrant({ ...grant, precision: "date" })],
      ["모르는 출처", () => ledger.setAccountGrant({ ...grant, source: "mail" } as never)],
      ["앞날에 확인한 예정", () => ledger.setAccountGrant({ ...grant, confirmedAt: NOW + 1 })],
      ["이메일 꼴의 계정", () => ledger.setAccountGrant({ ...grant, account: "a@b.example" })],
      ["두 번 등록된 계정", () => ledger.accountCandidates({ seat: "diagnosis", registered: [...REGISTERED, { ...FIRST, enabled: false }] })],
      ["모르는 방식의 해제", () => ledger.releaseAccountLock({ account: "first", method: "oauth" as never, now: NOW })],
      ["모르는 역할의 해제", () => ledger.releaseAccountWait({ ...FIRST, seat: "admin" as never, now: NOW })],
    ];
    for (const [name, call] of bad) expect(call, name).toThrow(LedgerInputError);
    expect(read(ledger)).toEqual({ accounts: REGISTERED.map((entry) => ({ ...entry, blocks: [] })), manual: null });
  });
});

test("장부가 한 번 실패하면 막는 쪽(실패)만 적고, 여는 쪽(성공, 해제, 선택, 지급 예정)은 적지 않는다", () => {
  let broken = false;
  const ledger = ready(open(tempPath(), { faults: { at: (point) => { if (broken && point === "read") throw new Error("주입한 실패"); } } }));
  const input = failure(ledger, admit(ledger, FIRST), FIRST, "diagnosis", hook("authentication_failed"), NOW);
  const runId = admit(ledger, SECOND);
  broken = true;
  expect(ledger.accountCandidates({ seat: "diagnosis", registered: REGISTERED })).toEqual({ known: false, reason: "db_error" });
  broken = false;
  expect(ledger.recordAccountFailure(input)).toEqual({ ok: true, outcome: "recorded" });
  const closed = { ok: false, reason: "ledger_unwritable" } as const;
  expect(ledger.recordAccountSuccess({ runId, succeededAt: NOW, now: NOW })).toEqual(closed);
  expect(ledger.releaseAccountLock({ ...FIRST, now: NOW })).toEqual(closed);
  expect(ledger.releaseAccountWait({ ...FIRST, seat: "diagnosis", now: NOW })).toEqual(closed);
  expect(ledger.setAccountPick({ seat: "diagnosis", ...FIRST, pickedAt: NOW, until: NOW + 1, now: NOW })).toEqual(closed);
  expect(ledger.clearAccountPick({ seat: "diagnosis" })).toEqual(closed);
  expect(ledger.setAccountGrant({ account: "first", at: NOW, precision: "time", source: "console_expiry", confirmedAt: NOW, now: NOW })).toEqual(closed);
});

test("실패를 적다가 난 DB 오류는 장부를 고장으로 표시하지 않고 접수 허가도 남으며, 되돌린 뒤의 쓰기가 그대로 커밋된다", () => {
  let broken = false;
  const path = tempPath();
  const ledger = ready(open(path, { faults: { at: (point) => { if (broken && point === "account_failure:before_commit") throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" }); } } }));
  const input = failure(ledger, admit(ledger, FIRST), FIRST, "diagnosis", hook("authentication_failed"), NOW);
  broken = true;
  expect(ledger.recordAccountFailure(input)).toEqual({ ok: false, reason: "ledger_unwritable" });
  expect(ledger.health()).toEqual({ writable: true });
  expect(blocksOf(ledger, FIRST)).toEqual([]);
  // 새 실행의 접수는 허가가 있어야 한다.
  const later = admit(ledger, SECOND);
  broken = false;
  expect(ledger.recordAccountFailure(input)).toEqual({ ok: true, outcome: "recorded" });
  ledger.close();
  const again = open(path);
  expect(again.getRun(later)).toMatchObject({ known: true, value: { runId: later } });
  expect(blocksOf(again, FIRST)).toEqual([{ state: "locked" }]);
});

test("성공을 적다가 난 DB 오류도 장부를 고장으로 표시하지 않는다. 이미 고장 난 장부에는 실패만 적히고 성공은 거절된다", () => {
  let failing = "";
  const ledger = ready(open(tempPath(), { faults: { at: (point) => { if (point === failing) throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" }); } } }));
  const runId = admit(ledger, FIRST);
  const success = { runId, succeededAt: NOW + 1, now: NOW + 1 };
  const limited = failure(ledger, runId, FIRST, "diagnosis", hook("rate_limit"), NOW);
  must(ledger.recordAccountFailure(limited));
  failing = "account_success:before_commit";
  expect(ledger.recordAccountSuccess(success)).toEqual({ ok: false, reason: "ledger_unwritable" });
  expect(ledger.health()).toEqual({ writable: true });
  expect(blocksOf(ledger, FIRST)).toHaveLength(1);
  failing = "read";
  expect(ledger.getRun(runId).known).toBe(false);
  failing = "";
  expect(ledger.health().writable).toBe(false);
  expect(ledger.recordAccountSuccess(success)).toEqual({ ok: false, reason: "ledger_unwritable" });
  expect(ledger.recordAccountFailure({ ...limited, failedAt: NOW + 1, now: NOW + 1 })).toMatchObject({ ok: true });
});

test("되돌리지 못한 트랜잭션이 남으면 실패를 적는 쓰기도 장부를 고장으로 표시한다", () => {
  let raw: Database | undefined;
  let stuck = false;
  const ledger = ready(open(tempPath(), { faults: { onOpen: (db: Database) => (raw = db), at: (point) => {
    if (!stuck || point !== "account_failure:before_commit") return;
    // 되돌린 뒤에도 트랜잭션 안인 연결의 대역.
    Object.defineProperty(raw, "inTransaction", { get: () => true });
    throw new Error("주입한 실패");
  } } }));
  const input = failure(ledger, admit(ledger, FIRST), FIRST, "diagnosis", hook("authentication_failed"), NOW);
  stuck = true;
  expect(ledger.recordAccountFailure(input)).toEqual({ ok: false, reason: "ledger_unwritable" });
  expect(ledger.health()).toEqual({ writable: false, reason: "db_error" });
});

test("사본으로 연 장부에도 잠금, 대기, 수동 선택, 지급 예정이 그대로 있다", () => {
  const copy = join(tempDir(), "copy.db");
  const { ledger } = reopener();
  fail(ledger, FIRST, hook("authentication_failed"), NOW);
  fail(ledger, SECOND, hook("oauth_org_not_allowed"), NOW);
  must(ledger.setAccountPick({ seat: "diagnosis", ...SECOND_API, pickedAt: NOW, until: NOW + 1, now: NOW }));
  must(ledger.setAccountGrant({ account: "second", at: NOW, precision: "time", source: "console_expiry", confirmedAt: NOW, now: NOW }));
  must(ledger.createSnapshot({ path: copy, maxBytes: 10_000_000 }));
  const restored = open(copy);
  expect(read(restored)).toEqual(read(ledger));
  expect(restored.accountGrant({ account: "second" })).toEqual(ledger.accountGrant({ account: "second" }));
});
