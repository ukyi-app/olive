// 구독 계정의 안내 줄(note.ts)의 칸마다의 판정과, 발급 기록의 자리에 든 글이 새지 않는 것. 실제 임시 장부에 실제 장부 연산으로 선택을 적고 줄 전체를 본다.
// 실제 조립을 지나는 길은 ../runtime/boot-account-note.test.ts가 본다. 계정 이름과 시각과 토큰 꼴의 값은 이 시험이 지어낸 것이다.
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AccountSeat, Ledger } from "../../../src/ledger/index.ts";
import { logLine } from "../../../src/main/supervisor.ts";
import { scanText } from "../../../src/secret-scan/scan.ts";
import { type CredentialFiles, type CredentialRead, nodeCredentialFiles } from "../../../src/supervisor/accounts/credential-ref.ts";
import { type AccountNotePorts, createAccountNote } from "../../../src/supervisor/accounts/note.ts";
import { type AccountRegistry, accountRegistry, fixedRegistry } from "../../../src/supervisor/accounts/registry.ts";
import { createSharedClock } from "../../../src/supervisor/runtime/shared-clock.ts";
import { digest, must, NOW, open, ready, session, tempDir, tempPath } from "../../ledger/helpers.ts";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const line = (picked: 0 | 1, expiring: 0 | 1, unknown: 0 | 1) => `olive supervisor: account_note picked=${picked} expiring=${expiring} unknown=${unknown}`;
const CLEAR = [line(0, 0, 0)];
const UNKNOWN = [line(0, 0, 1)];

// homelab CLI의 표기(초까지의 UTC)다.
const utc = (at: number) => `${new Date(at).toISOString().slice(0, 19)}Z`;
const stored = (issued: number, at = issued) => `stored issued=${utc(issued)} stored=${utc(at)}`;
// 초 아래가 없는 지금.
const AT = Math.ceil(NOW / 1_000) * 1_000 + 400 * DAY;

function registryOf(accounts: readonly { name: string; enabled?: boolean; methods?: readonly string[] }[], line = accounts.map(({ name }) => name)): AccountRegistry {
  const doc = {
    schema: "olive-account-registry/v1",
    creditsEnabled: false,
    accounts: accounts.map(({ name, enabled = true, methods = ["subscription"] }) => ({ name, enabled, methods })),
    orders: { orchestrator: { subscriptions: line }, diagnosis: { credits: [], subscriptions: line }, isolated_reader: { subscriptions: line } },
  };
  const read = accountRegistry(new TextEncoder().encode(JSON.stringify(doc)), null);
  if (!read.ok) throw new Error(read.reason);
  return read.registry;
}
const ONE = fixedRegistry({ account: "first", method: "subscription" });
const TWO = registryOf([{ name: "first" }, { name: "second" }]);

type Slot = string | Uint8Array | CredentialRead | Error | undefined;
function world({ registry = ONE, issues = {}, ...over }: { registry?: AccountRegistry; issues?: Record<string, Slot> } & Partial<AccountNotePorts> = {}) {
  const time = { at: AT, mono: 0 };
  const reads: string[] = [];
  const lent: Uint8Array[] = [];
  const ledger = ready(open(tempPath(), { clock: () => time.at }));
  const shared = createSharedClock({ now: () => time.at });
  const lines: string[] = [];
  const files: CredentialFiles = {
    read: async ({ dir, account, key }) => {
      reads.push(`${dir}/${account}/${key}`);
      const slot = issues[account];
      if (slot === undefined) return { kind: "missing" };
      if (slot instanceof Error) throw slot;
      if (typeof slot === "object" && "kind" in slot) return slot;
      const bytes = typeof slot === "string" ? new TextEncoder().encode(slot) : slot.slice();
      lent.push(bytes);
      return { kind: "bytes", bytes };
    },
  };
  const note = createAccountNote({ ledger, registry, switching: false, files, dir: "/accounts", clock: shared, log: (event, fields) => void lines.push(logLine(event, { ...fields })), ...over });
  // 다음 1분에 나온 줄.
  const round = async (at = time.at) => {
    time.at = at;
    shared.now();
    lines.length = 0;
    note.tick(time.mono);
    await Bun.sleep(0);
    for (let i = 0; i < 100 && over.files !== undefined && lines.length === 0; i += 1) await Bun.sleep(1);
    time.mono += MINUTE;
    return [...lines];
  };
  return { ledger, time, shared, lines, reads, lent, note, round, issues };
}

test("homelab CLI가 적는 기록을 읽는다. 발급에서 335일 바로 앞은 0, 정각과 만료 뒤는 1이다", async () => {
  // CLI(cli/src/core/infisical.ts의 ISSUE_NOTE)의 꼴을 글자 그대로 둔 표본이다.
  const sample = "stored issued=2026-12-28T00:01:02Z stored=2026-12-28T00:03:04Z";
  const issued = Date.UTC(2026, 11, 28, 0, 1, 2);
  const { round, reads } = world({ issues: { first: sample } });
  const due = issued + 335 * DAY;
  const cases: [number, string[]][] = [[Date.UTC(2026, 11, 28, 0, 3, 4), CLEAR], [due - 1, CLEAR], [due, [line(0, 1, 0)]], [issued + 366 * DAY, [line(0, 1, 0)]]];
  for (const [at, expected] of cases) expect([at, await round(at)]).toEqual([at, expected]);
  expect(reads).toEqual(cases.map(() => "/accounts/first/TOKEN_ISSUE"));
});

const good = stored(AT - DAY);
const TOKEN = `${"sk-ant-"}oat01-${"Ab3_".repeat(24)}`;
const strange: [string, Slot][] = [
  ["없음", undefined],
  ["빈 글", ""],
  ["토큰 꼴", TOKEN],
  ["짧은 토큰 꼴", TOKEN.slice(0, 40)],
  ["기록 뒤의 토큰", `${good} ${TOKEN}`],
  ["시각 자리의 토큰", `stored issued=${TOKEN} stored=${utc(AT)}`],
  ["임의의 글", "first 2025-01-02 someone@example.com 335"],
  ["발급을 시작함", `started ${utc(AT - 340 * DAY)}`],
  ["받았지만 넣지 않음", `issued ${utc(AT - 340 * DAY)}`],
  ["토큰이 없었음", `none ${utc(AT - 340 * DAY)}`],
  ["모르는 상태 낱말", good.replace("stored ", "kept ")],
  ["대문자", good.toUpperCase()],
  ["끝의 줄바꿈", `${good}\n`],
  ["가운데 줄바꿈", good.replace(" stored=", "\nstored=")],
  ["앞의 줄", `x\n${good}`],
  ["CRLF", `${good}\r\n`],
  ["앞의 BOM", `\uFEFF${good}`],
  ["아주 긴 글", good.repeat(5_000)],
  ["미래의 발급", stored(AT + 1_000, AT)],
  ["미래의 저장", stored(AT - DAY, AT + 1_000)],
  ["저장보다 늦은 발급", stored(AT - DAY, AT - 2 * DAY)],
  ["없는 날짜", "stored issued=2026-02-30T00:00:00Z stored=2026-03-03T00:00:00Z"],
  ["없는 저장 날짜", "stored issued=2026-02-01T00:00:00Z stored=2026-02-30T00:00:00Z"],
  ["없는 시각", "stored issued=2026-02-01T24:00:00Z stored=2026-02-03T00:00:00Z"],
  ["초 아래", good.replace("Z ", ".000Z ")],
  ["다른 시간대", good.replaceAll("Z", "+09:00")],
  ["UTF-8이 아닌 바이트", new Uint8Array([0xff, 0xfe, 0x00])],
  ["폴더 밖", { kind: "outside_account" }],
  ["파일이 아님", { kind: "not_a_file" }],
  ["너무 큼", { kind: "too_large" }],
  ["읽기 실패", { kind: "failed" }],
  ["던진 읽기", new Error(`EIO /accounts/first ${TOKEN} ${good}`)],
];

test("끝까지 적힌 기록이 아니면 모두 모름이고, 그 글과 오류는 어디로도 나가지 않는다", async () => {
  const said: unknown[] = [];
  const { log, error, warn } = console;
  const onRejection = (reason: unknown) => void said.push(reason);
  process.on("unhandledRejection", onRejection);
  console.log = console.error = console.warn = (...args: unknown[]) => void said.push(args);
  try {
    for (const [name, slot] of strange) {
      const { round, lent } = world({ issues: { first: slot } });
      // 줄 전체가 이 글자라 값의 일부, 별칭, 날짜, 수가 실릴 자리가 없다.
      expect([name, await round()]).toEqual([name, ["olive supervisor: account_note picked=0 expiring=0 unknown=1"]]);
      expect([name, lent.every((bytes) => bytes.every((byte) => byte === 0))]).toEqual([name, true]);
    }
  } finally {
    Object.assign(console, { log, error, warn });
    process.off("unhandledRejection", onRejection);
  }
  expect(said).toEqual([]);
});

test("실제 파일을 상한까지만 읽는다: 기록은 읽히고, 더 긴 파일과 없는 파일은 모름이다. 다음 1분은 바뀐 파일을 다시 읽는다", async () => {
  const dir = tempDir();
  mkdirSync(join(dir, "first"));
  const path = join(dir, "first", "TOKEN_ISSUE");
  const limits: number[] = [];
  const files: CredentialFiles = { read: (location, maxBytes) => (limits.push(maxBytes), nodeCredentialFiles.read(location, maxBytes)) };
  const { round } = world({ files, dir });
  expect(await round()).toEqual(UNKNOWN);
  for (const [content, expected] of [[good, CLEAR], [`${good}\n`, UNKNOWN], [TOKEN.repeat(10_000), UNKNOWN], [stored(AT - 340 * DAY), [line(0, 1, 0)]]] as const) {
    writeFileSync(path, content);
    expect(await round()).toEqual([...expected]);
  }
  expect(new Set(limits)).toEqual(new Set([good.length]));
});

test("켜진 구독 계정마다 본다: 하나라도 가까우면 expiring, 하나라도 모르면 unknown이고 둘은 따로다. 꺼진 계정과 API 키는 세지 않는다", async () => {
  const old = stored(AT - 335 * DAY);
  const mixed = registryOf([{ name: "first" }, { name: "off", enabled: false }, { name: "paid", methods: ["api_key"] }], ["first"]);
  const cases: [string, AccountRegistry, Record<string, Slot>, string[]][] = [
    ["둘 다 멀다", TWO, { first: good, second: good }, CLEAR],
    ["둘째가 가깝다", TWO, { first: good, second: old }, [line(0, 1, 0)]],
    ["둘째를 모른다", TWO, { first: good }, UNKNOWN],
    ["하나는 가깝고 하나는 모른다", TWO, { first: old, second: "x" }, [line(0, 1, 1)]],
    ["꺼진 계정과 API 키", mixed, { first: good, off: old }, CLEAR],
    ["계정이 없다", fixedRegistry(null), {}, CLEAR],
  ];
  for (const [name, registry, issues, expected] of cases) {
    const { round } = world({ registry, issues });
    expect([name, await round()]).toEqual([name, expected]);
  }
});

const DAY_PICK = { seat: "orchestrator" as AccountSeat, account: "second", at: AT, until: AT + DAY };
const pick = (ledger: Ledger, over: Partial<typeof DAY_PICK> = {}) => {
  const { seat, account, at, until } = { ...DAY_PICK, ...over };
  must(ledger.setAccountPick({ seat, account, method: "subscription", pickedAt: at, until, now: at }));
};
const BOTH = { registry: TWO, issues: { first: good, second: good }, switching: true };
const PICKED = [line(1, 0, 0)];

test("picked는 살아 있는 선택이다: 끝나는 정각에 0이고, 지우면 0이다. 고른 계정이 막혀 있어도 1이다", async () => {
  const { ledger, round } = world(BOTH);
  expect(await round()).toEqual(CLEAR);
  pick(ledger);
  expect([await round(), await round(AT + DAY - 1), await round(AT + DAY)]).toEqual([PICKED, PICKED, CLEAR]);

  const cleared = world(BOTH);
  pick(cleared.ledger);
  expect(await cleared.round()).toEqual(PICKED);
  must(cleared.ledger.clearAccountPick({ seat: "orchestrator" }));
  expect(await cleared.round()).toEqual(CLEAR);

  const blocked = world(BOTH);
  pick(blocked.ledger);
  const { run } = must(blocked.ledger.admitRun(session({ credential: { account: "second", method: "subscription", revision: "cred-1", digest: digest("cred-1") } })));
  must(blocked.ledger.recordAccountFailure({ runId: run.runId, cause: "usage_limit_reached", block: { state: "limited", recheckAt: AT + 30 * MINUTE }, failedAt: AT, now: AT }));
  expect(await blocked.round()).toEqual(PICKED);
});

test("picked는 계정이 실제로 바뀌는 역할의, 받아들인 선택만 센다. 계정 바꾸기가 꺼졌으면 장부를 읽지 않고 0이다", async () => {
  const cases: [string, Parameters<typeof pick>[1], Partial<typeof BOTH>, string[]][] = [
    ["진단", { seat: "diagnosis" }, {}, PICKED],
    ["중계의 자격으로 도는 격리 읽기", { seat: "isolated_reader" }, {}, CLEAR],
    ["차례에 없는 계정", {}, { registry: registryOf([{ name: "first" }, { name: "second" }], ["first"]) }, CLEAR],
    ["꺼진 감독", {}, { switching: false }, CLEAR],
  ];
  for (const [name, picked, over, expected] of cases) {
    const { ledger, round } = world({ ...BOTH, ...over });
    pick(ledger, picked);
    expect([name, await round()]).toEqual([name, expected]);
  }
  let peeks = 0;
  const off = world({ ledger: { peekAccounts: () => (peeks += 1, { known: false, reason: "io" }) }, issues: { first: good } });
  expect([await off.round(), peeks]).toEqual([CLEAR, 0]);
});

test("장부를 읽지 못한 1분은 줄이 없고, 읽히면 다음 1분에 다시 낸다. 확정한 시각이 없어도 줄이 없다", async () => {
  let broken = true;
  const { round } = world({ ...BOTH, ledger: { peekAccounts: () => (broken ? { known: false, reason: "io" } : { known: true, value: { states: [], refusals: [], picks: [] } }) } });
  expect(await round()).toEqual([]);
  broken = false;
  expect(await round()).toEqual(CLEAR);
  const early = world({ issues: { first: good } });
  early.note.tick(0);
  await Bun.sleep(0);
  expect(early.lines).toEqual([]);
});

test("선택은 파일을 기다린 뒤의 시각으로 보고, 끝나지 않은 읽기에 다른 읽기를 겹치지 않는다", async () => {
  const waiting: ((read: CredentialRead) => void)[] = [];
  const { ledger, time, shared, lines, note } = world({ ...BOTH, registry: ONE, files: { read: () => new Promise((resolve) => void waiting.push(resolve)) } });
  pick(ledger, { account: "first" });
  shared.now();
  for (; time.mono <= 3 * MINUTE; time.mono += MINUTE) note.tick(time.mono);
  expect([waiting.length, lines]).toEqual([1, []]);
  time.at = AT + DAY;
  shared.now();
  waiting[0]!({ kind: "bytes", bytes: new TextEncoder().encode(good) });
  await Bun.sleep(0);
  expect(lines).toEqual(CLEAR);
  note.tick(time.mono);
  expect(waiting.length).toBe(2);
});

test("1분에 한 번만 읽고, 무엇이 던져도 밖으로 던지지 않는다", async () => {
  const { time, reads, note, shared } = world({ issues: { first: good } });
  shared.now();
  for (; time.mono < 3 * MINUTE; time.mono += 1_000) {
    note.tick(time.mono);
    await Bun.sleep(0);
  }
  expect(reads.length).toBe(3);
  const boom = () => {
    throw new Error("fixture");
  };
  const said: unknown[] = [];
  const onRejection = (reason: unknown) => void said.push(reason);
  process.on("unhandledRejection", onRejection);
  for (const over of [{ ledger: { peekAccounts: boom } }, { clock: { floor: boom } }, { log: boom }, { files: { read: boom } }] satisfies Partial<AccountNotePorts>[]) {
    const w = world({ ...BOTH, ...over });
    w.shared.now();
    expect(() => w.note.tick(0)).not.toThrow();
    await Bun.sleep(1);
  }
  process.off("unhandledRejection", onRejection);
  expect(said).toEqual([]);
});

const SUB = { account: "first", method: "subscription" } as const;
const LIFE = 365 * DAY;
const known = (issued: number) => ({ kind: "known", at: issued + LIFE }) as const;
const NOT_KNOWN = { kind: "unknown" } as const;

test("만료 시각은 발급한 때에서 365일 뒤다. 읽기 전에는 모름이고, 기록이 사라지거나 틀리면 다음 읽기에서 모름으로 돌아간다", async () => {
  const { note, round, issues, reads } = world({ issues: { first: good } });
  expect([note.expiryOf(SUB), reads]).toEqual([NOT_KNOWN, []]);
  await round();
  expect(note.expiryOf(SUB)).toEqual(known(AT - DAY));
  for (const [name, slot] of strange) {
    issues.first = good;
    await round();
    expect([name, note.expiryOf(SUB)]).toEqual([name, known(AT - DAY)]);
    issues.first = slot;
    await round();
    expect([name, note.expiryOf(SUB)]).toEqual([name, NOT_KNOWN]);
  }
  // 이미 끊긴 토큰도 그때를 그대로 낸다.
  issues.first = stored(AT - 400 * DAY);
  await round();
  expect(note.expiryOf(SUB)).toEqual(known(AT - 400 * DAY));
  const before = reads.length;
  note.expiryOf(SUB);
  expect(reads.length).toBe(before);
});

test("줄을 내지 못한 1분에도 만료 시각은 그 읽기의 것이다: 장부를 읽지 못해도 새 값이고, 확정한 시각이 없으면 모름이다", async () => {
  const w = world({ ...BOTH, issues: { first: good, second: good }, ledger: { peekAccounts: () => ({ known: false, reason: "io" }) } });
  expect(await w.round()).toEqual([]);
  expect(w.note.expiryOf(SUB)).toEqual(known(AT - DAY));
  w.issues.first = undefined;
  expect(await w.round()).toEqual([]);
  expect([w.note.expiryOf(SUB), w.note.expiryOf({ ...SUB, account: "second" })]).toEqual([NOT_KNOWN, known(AT - DAY)]);
  let floor = AT;
  const clock = world({ issues: { first: good }, clock: { floor: () => floor } });
  await clock.round();
  expect(clock.note.expiryOf(SUB)).toEqual(known(AT - DAY));
  floor = 0;
  await clock.round();
  expect(clock.note.expiryOf(SUB)).toEqual(NOT_KNOWN);
});

test("만료를 셀 대상은 등록된 켜진 구독 계정뿐이다. 나머지는 기록이 있어도 null이다", async () => {
  const mixed = registryOf([{ name: "first", methods: ["subscription", "api_key"] }, { name: "off", enabled: false }, { name: "paid", methods: ["api_key"] }], ["first"]);
  const { note, round } = world({ registry: mixed, issues: { first: good, off: good, paid: good, gone: good } });
  const rows = [SUB, { ...SUB, method: "api_key" }, { ...SUB, account: "off" }, { ...SUB, account: "paid" }, { account: "paid", method: "api_key" }, { ...SUB, account: "gone" }] as const;
  expect(rows.map(note.expiryOf)).toEqual([NOT_KNOWN, null, null, null, null, null]);
  await round();
  expect(rows.map(note.expiryOf)).toEqual([known(AT - DAY), null, null, null, null, null]);
});

test("비밀 검사가 줄을 글자 그대로 둔다", () => {
  for (const text of [line(0, 0, 0), line(1, 1, 1)]) expect(scanText(text)).toEqual({ verdict: "clean", text });
});
