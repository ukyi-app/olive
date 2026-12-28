// 계정 바꾸기를 켠 감독이 1분마다 남기는 구독 계정의 상태 줄(accounts/watch.ts). 바깥의 경보가 이 줄을 글자로 읽으므로 줄 전체를 고정한다. 세계는
// boot-world.ts(실제 임시 장부·실제 조립, 손으로 돌리는 시계)다. 칸마다의 판정은 ../accounts/watch.test.ts가 본다.
import { expect, test } from "bun:test";
import type { AccountBlock, Ledger } from "../../../src/ledger/index.ts";
import { logLine } from "../../../src/main/supervisor.ts";
import { scanText } from "../../../src/secret-scan/scan.ts";
import { digest, must, session } from "../../ledger/helpers.ts";
import { world } from "./boot-world.ts";

const WORK = "olive supervisor: account_watch account=acct-a locked=0 moved=0 refused_main=0 refused_diagnosis=0";
const WORK_MOVED = "olive supervisor: account_watch account=acct-a locked=0 moved=1 refused_main=0 refused_diagnosis=0";
const SPARE = "olive supervisor: account_watch account=acct-b locked=0 moved=0 refused_main=0 refused_diagnosis=0";
const SPARE_LOCKED = "olive supervisor: account_watch account=acct-b locked=1 moved=0 refused_main=0 refused_diagnosis=0";
const GONE_REFUSED = "olive supervisor: account_watch account=acct-old locked=0 moved=0 refused_main=1 refused_diagnosis=0";
const OPEN = "olive supervisor: account_watch_main blocked=0";
const BLOCKED = "olive supervisor: account_watch_main blocked=1";
const NORMAL = [WORK, SPARE, OPEN];

const REGISTRY = "/m/account-registry.json";
const DOC = {
  schema: "olive-account-registry/v1",
  creditsEnabled: false,
  accounts: ["acct-a", "acct-b"].map((name) => ({ name, enabled: true, methods: ["subscription"] })),
  orders: { orchestrator: { subscriptions: ["acct-a", "acct-b"] }, diagnosis: { credits: [], subscriptions: ["acct-a", "acct-b"] } },
};
const BEAT_MS = 1_000;
const MINUTE = 60_000;

async function boot(accountSwitching: boolean) {
  const faults = { armed: false };
  let inAccounts = false;
  const w = world({
    settings: {
      accountRecord: true,
      ...(accountSwitching ? { accountSwitching } : {}),
      accountRegistryFile: REGISTRY,
      credentials: { dir: "/accounts", keys: { subscription: "CLAUDE_CODE_OAUTH_TOKEN" }, maxBytes: 16_384, revisionOf: () => "cred-1" },
      timing: { beatEveryMs: BEAT_MS, beatWaitMs: 5_000, restoreStepWaitMs: 30_000, startupWaitMs: 500, stopWaitMs: 10_000 },
    },
  });
  w.files.set(REGISTRY, async () => new TextEncoder().encode(JSON.stringify(DOC)));
  let peeks = 0;
  const plain = w.deps.openLedger;
  w.deps = {
    ...w.deps,
    openLedger: (path, options) => {
      const result = plain(path, { ...options, faults: { at: (point: string) => { if (faults.armed && inAccounts && point === "read") throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" }); } } });
      if (!result.ok) return result;
      const peek = result.ledger.peekAccounts.bind(result.ledger);
      result.ledger.peekAccounts = () => {
        peeks += 1;
        inAccounts = true;
        try {
          return peek();
        } finally {
          inAccounts = false;
        }
      };
      return result;
    },
  };
  const result = await w.boot();
  if (!result.ok) throw new Error(`기동하지 못했다: ${result.step} ${result.reason}`);
  const { running } = result;
  const lines = () => w.events.filter((e) => e.event.startsWith("account_watch")).map((e) => logLine(e.event, e.fields));
  const pass = async (ms: number) => {
    for (let left = ms; left > 0; left -= BEAT_MS) {
      w.wall += BEAT_MS;
      await w.time.advance(BEAT_MS);
    }
  };
  expect(lines()).toEqual([]);
  for (let i = 0; i < 60 && !w.events.some((e) => e.event === "restore_step" && e.fields.step === 5); i += 1) await w.time.advance(BEAT_MS);
  await w.time.advance(BEAT_MS);
  return {
    w,
    faults,
    running,
    lines,
    pass,
    ledger: w.opened!,
    peeks: () => peeks,
    // 다음 1분에 나온 줄.
    async minute() {
      const from = lines().length;
      await pass(MINUTE);
      return lines().slice(from);
    },
  };
}
function fails(ledger: Ledger, account: string, block: AccountBlock, cause: string, at: number): string {
  const { run } = must(ledger.admitRun(session({ credential: { account, method: "subscription", revision: "cred-1", digest: digest("cred-1") } })));
  must(ledger.recordAccountFailure({ runId: run.runId, cause, block, failedAt: at, now: at }));
  return run.runId;
}

test("복원 직후와 그 뒤 1분마다 줄 전체를 낸다: 정상, 넘어감, 모두 막힘, 성공과 해제 뒤, 등록 밖 계정의 거절", async () => {
  const t = await boot(true);
  expect(t.lines()).toEqual(NORMAL);
  expect(await t.minute()).toEqual(NORMAL);
  const limited = fails(t.ledger, "acct-a", { state: "limited", recheckAt: t.w.wall + 30 * MINUTE }, "usage_limit_reached", t.w.wall);
  expect(await t.minute()).toEqual([WORK_MOVED, SPARE, OPEN]);
  fails(t.ledger, "acct-b", { state: "locked" }, "subscription_auth_failed", t.w.wall);
  expect(await t.minute()).toEqual([WORK_MOVED, SPARE_LOCKED, BLOCKED]);
  must(t.ledger.recordAccountSuccess({ runId: limited, succeededAt: t.w.wall, now: t.w.wall }));
  must(t.ledger.releaseAccountLock({ account: "acct-b", method: "subscription", now: t.w.wall }));
  expect(await t.minute()).toEqual(NORMAL);
  fails(t.ledger, "acct-old", { state: "waiting", seat: "orchestrator", since: t.w.wall }, "access_policy", t.w.wall);
  expect(await t.minute()).toEqual([WORK, SPARE, GONE_REFUSED, OPEN]);
  expect(await t.running.stop()).toBe(0);
});

test("끈 감독은 막힌 계정이 장부에 있어도 줄이 없고 계정 표를 읽지 않는다", async () => {
  const t = await boot(false);
  fails(t.ledger, "acct-a", { state: "locked" }, "subscription_auth_failed", t.w.wall);
  await t.pass(3 * MINUTE);
  expect([t.lines(), t.peeks()]).toEqual([[], 0]);
  expect(await t.running.stop()).toBe(0);
});

test("계정 표를 읽지 못한 1분은 줄이 없고 감독과 장부는 그대로다. 읽히면 다음 줄부터 다시 낸다", async () => {
  const t = await boot(true);
  t.faults.armed = true;
  const before = t.peeks();
  expect(await t.minute()).toEqual([]);
  expect([t.peeks() > before, t.ledger.health(), t.running.admin.progress().alive]).toEqual([true, { writable: true }, true]);
  t.faults.armed = false;
  expect(await t.minute()).toEqual(NORMAL);
  expect(await t.running.stop()).toBe(0);
});

test("비밀 검사가 줄을 글자 그대로 둔다", () => {
  for (const line of [WORK, WORK_MOVED, SPARE_LOCKED, GONE_REFUSED, OPEN, BLOCKED]) expect(scanText(line)).toEqual({ verdict: "clean", text: line });
});
