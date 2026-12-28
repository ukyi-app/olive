// 감독이 1분마다 남기는 계정의 안내 줄(accounts/note.ts)을 실제 조립으로 본다. 바깥의 변환이 이 줄을 글자로 읽으므로 줄 전체를 고정한다. 세계는
// boot-world.ts(실제 임시 장부·실제 조립, 손으로 돌리는 시계)다. 칸마다의 판정은 ../accounts/note.test.ts가 본다.
import { expect, test } from "bun:test";
import { logLine } from "../../../src/main/supervisor.ts";
import type { CredentialRead } from "../../../src/supervisor/accounts/credential-ref.ts";
import { must } from "../../ledger/helpers.ts";
import { world } from "./boot-world.ts";

const CLEAR = "olive supervisor: account_note picked=0 expiring=0 unknown=0";
const PICKED = "olive supervisor: account_note picked=1 expiring=0 unknown=0";
const EXPIRING = "olive supervisor: account_note picked=0 expiring=1 unknown=0";
const UNKNOWN = "olive supervisor: account_note picked=0 expiring=0 unknown=1";

const REGISTRY = "/m/account-registry.json";
const DOC = {
  schema: "olive-account-registry/v1",
  creditsEnabled: false,
  accounts: ["acct-a", "acct-b"].map((name) => ({ name, enabled: true, methods: ["subscription"] })),
  orders: { orchestrator: { subscriptions: ["acct-a", "acct-b"] }, diagnosis: { credits: [], subscriptions: ["acct-a", "acct-b"] } },
};
const BEAT_MS = 1_000;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const issue = (at: number) => {
  const utc = `${new Date(at).toISOString().slice(0, 19)}Z`;
  return `stored issued=${utc} stored=${utc}`;
};

async function boot(accountSwitching: boolean, first: (wall: number) => string | null) {
  const reads: string[] = [];
  const w = world({
    settings: {
      accountRecord: true,
      ...(accountSwitching ? { accountSwitching } : {}),
      accountRegistryFile: REGISTRY,
      credentials: { dir: "/accounts", keys: { subscription: "CLAUDE_CODE_OAUTH_TOKEN" }, maxBytes: 16_384, revisionOf: () => "cred-1" },
      timing: { beatEveryMs: BEAT_MS, beatWaitMs: 5_000, restoreStepWaitMs: 30_000, startupWaitMs: 500, stopWaitMs: 10_000 },
    },
  });
  let content = first(w.wall);
  w.files.set(REGISTRY, async () => new TextEncoder().encode(JSON.stringify(DOC)));
  w.deps = {
    ...w.deps,
    credentialFiles: {
      read: async ({ dir, account, key }): Promise<CredentialRead> => {
        reads.push(`${dir}/${account}/${key}`);
        return content === null ? { kind: "missing" } : { kind: "bytes", bytes: new TextEncoder().encode(content) };
      },
    },
  };
  const result = await w.boot();
  if (!result.ok) throw new Error(`기동하지 못했다: ${result.step} ${result.reason}`);
  const lines = () => w.events.filter((e) => e.event.startsWith("account_note")).map((e) => logLine(e.event, e.fields));
  expect(lines()).toEqual([]);
  for (let i = 0; i < 60 && !w.events.some((e) => e.event === "restore_step" && e.fields.step === 5); i += 1) await w.time.advance(BEAT_MS);
  await w.time.advance(BEAT_MS);
  return {
    w,
    reads,
    lines,
    running: result.running,
    ledger: w.opened!,
    put: (next: string | null) => void (content = next),
    // 다음 1분에 나온 줄.
    async minute() {
      const from = lines().length;
      for (let left = MINUTE; left > 0; left -= BEAT_MS) {
        w.wall += BEAT_MS;
        await w.time.advance(BEAT_MS);
      }
      return lines().slice(from);
    },
  };
}

test("계정 바꾸기를 끈 감독도 복원 직후와 1분마다 한 줄을 낸다: 기록이 없으면 모름, 넣으면 0, 335일이 지나면 만료 임박이고 고른 것은 싣지 않는다", async () => {
  const t = await boot(false, () => null);
  expect(t.lines()).toEqual([UNKNOWN]);
  must(t.ledger.setAccountPick({ seat: "orchestrator", account: "acct-b", method: "subscription", pickedAt: t.w.wall, until: t.w.wall + DAY, now: t.w.wall }));
  t.put(issue(t.w.wall - DAY));
  expect(await t.minute()).toEqual([CLEAR]);
  t.put(issue(t.w.wall - 335 * DAY));
  expect(await t.minute()).toEqual([EXPIRING]);
  expect(new Set(t.reads)).toEqual(new Set(["/accounts/acct-a/TOKEN_ISSUE", "/accounts/acct-b/TOKEN_ISSUE"]));
  expect(await t.running.stop()).toBe(0);
});

test("계정 바꾸기를 켠 감독은 살아 있는 선택을 picked로 낸다", async () => {
  const t = await boot(true, (wall) => issue(wall - DAY));
  expect(t.lines()).toEqual([CLEAR]);
  must(t.ledger.setAccountPick({ seat: "orchestrator", account: "acct-b", method: "subscription", pickedAt: t.w.wall, until: t.w.wall + DAY, now: t.w.wall }));
  expect(await t.minute()).toEqual([PICKED]);
  must(t.ledger.clearAccountPick({ seat: "orchestrator" }));
  expect(await t.minute()).toEqual([CLEAR]);
  expect(await t.running.stop()).toBe(0);
});

test("발급 기록의 자리에 토큰이 들어 있어도 감독이 남긴 어느 기록에도 그 조각이 없다", async () => {
  const body = "Zq7Kp2Wm9Xr4".repeat(3);
  const t = await boot(false, () => `${"sk-ant-"}oat01-${body}`);
  expect(t.lines()).toEqual([UNKNOWN]);
  expect(await t.minute()).toEqual([UNKNOWN]);
  expect(await t.running.stop()).toBe(0);
  const all = JSON.stringify([t.w.events, t.w.trace]);
  for (const piece of ["sk-ant", "oat01", body.slice(0, 6)]) expect([piece, all.includes(piece)]).toEqual([piece, false]);
});
