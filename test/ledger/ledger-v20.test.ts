// 판 20(0020-account-states, 계정 상태)의 표: 이관, 받지 않는 줄, 지울 수 없는 줄, 깨진 줄이 있을 때의 읽기, 이름의 목록.
// 쓰기와 읽기의 뜻은 accounts.test.ts가 본다. 계정 이름, 시각은 이 시험이 지어낸 값이다.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { ACCOUNT_BLOCK_KINDS, ACCOUNT_GRANT_SOURCES, ACCOUNT_SEATS, type AccountBlock, type AccountSeat, type Ledger, loadMigrations, openLedger } from "../../src/ledger/index.ts";
import { type Block, blockAfter, type Seat } from "../../src/supervisor/accounts/choose.ts";
import { type Cause, RULES } from "../../src/supervisor/accounts/judge.ts";
import { AUTH_METHODS } from "../../src/supervisor/roles/policy.ts";
import { clock, digest, id, must, NOW, open, ready, startedWorker, tempPath, worker } from "./helpers.ts";

const FILE = "0020-account-states.sql";
const VERSION = loadMigrations().findIndex((m) => m.name === FILE) + 1;
const BEFORE = () => loadMigrations().slice(0, VERSION - 1);
const THROUGH = () => loadMigrations().slice(0, VERSION);
const TABLES = ["account_grants", "account_picks", "account_refusals", "account_states"] as const;
const TRIGGERS = ["account_refusals_fixed", "account_refusals_permanent", "account_refusals_wait_kept_insert", "account_refusals_wait_kept_update", "account_states_lock_kept_insert", "account_states_lock_kept_update", "account_states_permanent"];
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MIDNIGHT = Date.UTC(2027, 1, 20);

type Value = string | number | null;
type Row = Record<string, Value>;
type Table = (typeof TABLES)[number];

function using<T>(path: string, fn: (db: Database) => T): T {
  const db = new Database(path);
  try {
    db.run("PRAGMA foreign_keys = ON");
    return fn(db);
  } finally {
    db.close();
  }
}
const all = (path: string, sql: string) => using(path, (db) => db.query(sql).all());
const insert = (db: Database, table: Table, row: Row, verb = "INSERT") =>
  db.query(`${verb} INTO ${table} (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`).run(...Object.values(row));

// 실행 하나가 있는 새 장부.
function seeded(): { path: string; runId: string } {
  const path = tempPath();
  const ledger = ready(open(path));
  const { runId } = must(ledger.admitRun(worker())).run;
  ledger.close();
  return { path, runId };
}

// 받아야 하는 줄. 아래의 나쁜 줄은 여기서 한두 칸만 바꾼 것이다.
const good = (runId: string): Record<Table, Row> => ({
  account_states: { account: "first", method: "subscription", state: "limited", cause: "rate_limit", run_id: runId, failed_at: NOW, recheck_at: NOW + 1, last_success_at: null, released_at: null },
  account_refusals: { account: "first", method: "subscription", seat: "diagnosis", cause: "access_policy", run_id: runId, refused_at: NOW, released_at: null },
  account_picks: { seat: "diagnosis", account: "first", method: "subscription", picked_at: NOW, until_at: NOW + 1 },
  account_grants: { account: "first", due_at: MIDNIGHT, precision: "date", source: "console_expiry", confirmed_at: NOW },
});
const NO_STATE = { state: null, cause: null, run_id: null, failed_at: null, recheck_at: null };
const BAD: [Table, string, Row][] = [
  ["account_states", "대문자 계정", { account: "First" }],
  ["account_states", "이메일 꼴의 계정", { account: "a@b.example" }],
  ["account_states", "빈 계정", { account: "" }],
  ["account_states", "33자 계정", { account: "a".repeat(33) }],
  ["account_states", "하이픈으로 시작하는 계정", { account: "-a" }],
  ["account_states", "NUL 뒤에 글이 있는 계정", { account: "first\0 뒤의 글" }],
  ["account_states", "모르는 방식", { method: "oauth" }],
  ["account_states", "상태 없는 줄의 모르는 방식", { ...NO_STATE, method: "oauth" }],
  ["account_states", "모르는 상태", { state: "paused" }],
  ["account_states", "다른 표의 상태", { state: "waiting", cause: "access_policy" }],
  ["account_states", "모르는 까닭", { cause: "quota" }],
  ["account_states", "까닭 없는 한도", { cause: null }],
  ["account_states", "빈 까닭", { method: "api_key", state: "exhausted", cause: "" }],
  ["account_states", "다른 방식의 까닭", { method: "api_key" }],
  ["account_states", "실행 없는 상태", { run_id: null }],
  ["account_states", "본 때 없는 상태", { failed_at: null }],
  ["account_states", "0인 본 때", { failed_at: 0 }],
  ["account_states", "확인 때 없는 한도", { recheck_at: null }],
  ["account_states", "본 때와 같은 확인 때", { recheck_at: NOW }],
  ["account_states", "확인 때가 있는 잠금", { state: "locked", cause: "subscription_auth_failed" }],
  ["account_states", "안전 정수를 넘는 확인 때", { recheck_at: 2 ** 53 }],
  ["account_states", "푼 때가 함께 있는 잠금", { state: "locked", cause: "subscription_auth_failed", recheck_at: null, released_at: NOW }],
  ["account_states", "0인 성공", { last_success_at: 0 }],
  ["account_states", "상태 없는 줄의 0인 해제", { ...NO_STATE, released_at: 0 }],
  ["account_states", "상태 없는 까닭", { ...NO_STATE, cause: "rate_limit" }],
  ["account_states", "상태 없는 실행", { ...NO_STATE, run_id: "run" }],
  ["account_states", "상태 없는 본 때", { ...NO_STATE, failed_at: NOW }],
  ["account_states", "상태 없는 확인 때", { ...NO_STATE, recheck_at: NOW }],
  ["account_refusals", "대문자 계정", { account: "First" }],
  ["account_refusals", "모르는 역할", { seat: "admin" }],
  ["account_refusals", "다른 까닭", { cause: "rate_limit" }],
  ["account_refusals", "다른 방식", { method: "api_key" }],
  ["account_refusals", "0인 거절", { refused_at: 0 }],
  ["account_refusals", "거절보다 이른 해제", { released_at: NOW - 1 }],
  ["account_picks", "모르는 역할", { seat: "admin" }],
  ["account_picks", "대문자 계정", { account: "First" }],
  ["account_picks", "모르는 방식", { method: "oauth" }],
  ["account_picks", "0인 고른 때", { picked_at: 0 }],
  ["account_picks", "고른 때에 끝남", { until_at: NOW }],
  ["account_grants", "자정이 아닌 날짜", { due_at: MIDNIGHT + 1 }],
  ["account_grants", "모르는 정밀도", { precision: "month" }],
  ["account_grants", "모르는 출처", { source: "mail" }],
  ["account_grants", "0인 예정", { due_at: 0 }],
  ["account_grants", "0인 확인한 날", { confirmed_at: 0 }],
];

test("나쁜 줄은 표가 받지 않는다. 끝이나 고른 때가 없는 수동 선택도 같다", () => {
  const { path, runId } = seeded();
  using(path, (db) => {
    for (const table of TABLES) {
      insert(db, table, good(runId)[table]);
      if (table === "account_picks" || table === "account_grants") db.run(`DELETE FROM ${table}`);
    }
    // 앞의 좋은 줄과 키가 겹쳐서가 아니라 값 때문에 막히는지 본다.
    for (const [table, name, change] of BAD) expect(() => insert(db, table, { ...good(runId)[table], account: "other", ...change }), `${table} ${name}`).toThrow("CHECK constraint failed");
    // 읽기는 계정 이름으로 찾으므로 꼴이 틀린 이름의 예정은 읽히지 않는다. 표만 본다.
    expect(() => insert(db, "account_grants", { ...good(runId).account_grants, account: "First" })).toThrow("CHECK constraint failed");
    for (const column of ["until_at", "picked_at"]) expect(() => insert(db, "account_picks", { ...good(runId).account_picks, [column]: null }), column).toThrow("NOT NULL constraint failed");
    for (const table of ["account_states", "account_refusals"] as const) expect(() => insert(db, table, { ...good(runId)[table], account: "other", run_id: id() }), table).toThrow("FOREIGN KEY constraint failed");
  });
});

// 제약을 끄고 열린 장부의 연결로 줄을 넣는다.
function withRow(table: Table, change: Row): Ledger {
  let raw: Database | undefined;
  const ledger = ready(open(tempPath(), { faults: { at() {}, onOpen: (db: Database) => (raw = db) } }));
  const db = raw as Database;
  db.run("PRAGMA ignore_check_constraints = ON");
  db.run("PRAGMA foreign_keys = OFF");
  insert(db, table, { ...good(id())[table], ...change });
  db.run("PRAGMA foreign_keys = ON");
  db.run("PRAGMA ignore_check_constraints = OFF");
  return ledger;
}
const readTable = (ledger: Ledger, table: Table) => (table === "account_grants" ? ledger.accountGrant({ account: "first" }) : ledger.accountCandidates({ seat: "orchestrator", registered: [] }));

test("깨진 줄이 하나라도 있으면 읽기 전체가 오류이고, 그 장부는 새 일을 열지 않는다", () => {
  for (const table of TABLES) expect(readTable(withRow(table, {}), table).known, table).toBe(true);
  const unreadable: typeof BAD = [...BAD, ["account_states", "실행 ID가 아닌 값", { run_id: "run" }], ["account_refusals", "실행 ID가 아닌 값", { run_id: "run" }]];
  for (const [table, name, change] of unreadable) {
    const ledger = withRow(table, change);
    expect(readTable(ledger, table), `${table} ${name}`).toEqual({ known: false, reason: "corrupt" });
    expect(ledger.health(), name).toEqual({ writable: false, reason: "corrupt" });
    expect(ledger.admitRun(worker()), name).toEqual({ ok: false, reason: "ledger_unwritable" });
    ledger.close();
  }
});

test("깨진 상태 줄 위에는 새 실패를 적지 않는다", () => {
  let raw: Database | undefined;
  const ledger = ready(open(tempPath(), { faults: { at() {}, onOpen: (db: Database) => (raw = db) } }));
  const { runId } = must(ledger.admitRun(worker({ credential: { account: "first", method: "subscription", revision: "cred-1", digest: digest("cred-1") } }))).run;
  (raw as Database).run("PRAGMA ignore_check_constraints = ON");
  for (const table of ["account_states", "account_refusals"] as const) insert(raw as Database, table, { ...good(runId)[table], cause: "quota" });
  const failure = { runId, failedAt: NOW + 1, now: NOW + 1 };
  expect(ledger.recordAccountFailure({ ...failure, cause: "rate_limit", block: { state: "limited", recheckAt: NOW + 2 } })).toEqual({ ok: false, reason: "ledger_unwritable" });
  expect(ledger.recordAccountFailure({ ...failure, cause: "access_policy", block: { state: "waiting", seat: "diagnosis", since: NOW + 1 } })).toEqual({ ok: false, reason: "ledger_unwritable" });
  // 계정 상태는 곁다리라, 적지 못해도 접수를 닫지 않는다.
  expect(ledger.health()).toEqual({ writable: true });
});

test("상태와 거절의 줄은 지울 수 없고, 잠금은 그 뒤의 푼 때를 적지 않고는 풀리지 않으며, 기다리는 거절의 때는 뒤로 가지 않는다", () => {
  const { path, runId } = seeded();
  const locked = { ...good(runId).account_states, state: "locked", cause: "subscription_auth_failed", recheck_at: null };
  using(path, (db) => {
    insert(db, "account_states", locked);
    insert(db, "account_refusals", good(runId).account_refusals);
    const before = TABLES.map((table) => db.query(`SELECT * FROM ${table}`).all());
    const refused: [string, () => unknown, string][] = [
      ["상태 지우기", () => db.run("DELETE FROM account_states"), "account_state_permanent"],
      ["거절 지우기", () => db.run("DELETE FROM account_refusals"), "account_refusal_permanent"],
      ["거절의 역할 바꾸기", () => db.run("UPDATE account_refusals SET seat = 'code_author'"), "account_refusal_permanent"],
      ["잠금의 계정 바꾸기", () => db.run("UPDATE account_states SET account = 'other'"), "account_lock_kept"],
      ["잠금의 방식 바꾸기", () => db.run("UPDATE account_states SET method = 'api_key', cause = 'api_auth_failed'"), "account_lock_kept"],
      ["잠금을 비우기", () => db.run("UPDATE account_states SET state = NULL, cause = NULL, run_id = NULL, failed_at = NULL"), "account_lock_kept"],
      ["잠금을 한도로", () => db.run("UPDATE account_states SET state = 'limited', cause = 'rate_limit', recheck_at = failed_at + 1"), "account_lock_kept"],
      ["잠금 줄을 갈아 끼우기", () => insert(db, "account_states", { ...good(runId).account_states, ...NO_STATE, last_success_at: NOW }, "INSERT OR REPLACE"), "account_lock_kept"],
      ["본 때보다 이른 해제로 비우기", () => db.run("UPDATE account_states SET state = NULL, cause = NULL, run_id = NULL, failed_at = NULL, released_at = ?", [NOW - 1]), "account_lock_kept"],
      ["본 때보다 이른 해제로 한도로", () => db.run("UPDATE account_states SET state = 'limited', cause = 'rate_limit', recheck_at = failed_at + 1, released_at = 1"), "account_lock_kept"],
      ["본 때보다 이른 해제로 갈아 끼우기", () => insert(db, "account_states", { ...good(runId).account_states, ...NO_STATE, released_at: NOW - 1 }, "INSERT OR REPLACE"), "account_lock_kept"],
      ["거절을 더 이른 해제로 갈아 끼우기", () => insert(db, "account_refusals", { ...good(runId).account_refusals, refused_at: 1, released_at: 1 }, "INSERT OR REPLACE"), "account_refusal_kept"],
      ["거절을 더 이른 거절로 갈아 끼우기", () => insert(db, "account_refusals", { ...good(runId).account_refusals, refused_at: NOW - 1 }, "INSERT OR REPLACE"), "account_refusal_kept"],
      ["거절의 때를 되돌려 풀기", () => db.run("UPDATE account_refusals SET refused_at = 1, released_at = 1"), "account_refusal_kept"],
    ];
    for (const [name, change, message] of refused) expect(change, name).toThrow(message);
    expect(TABLES.map((table) => db.query(`SELECT * FROM ${table}`).all())).toEqual(before);
    // 본 때와 같은 해제는 받는다. 시계가 물러난 뒤의 해제가 그 값을 적는다.
    db.run("UPDATE account_states SET state = NULL, cause = NULL, run_id = NULL, failed_at = NULL, released_at = failed_at");
    db.run("UPDATE account_refusals SET released_at = refused_at");
    // 푼 거절은 더 이른 때의 새 거절을 받는다.
    db.run("UPDATE account_refusals SET refused_at = ?, released_at = NULL", [NOW - 1]);
    expect(db.query("SELECT released_at FROM account_states").all()).toEqual([{ released_at: NOW }]);
    expect(db.query("SELECT refused_at, released_at FROM account_refusals").all()).toEqual([{ refused_at: NOW - 1, released_at: null }]);
  });
});

// ---- 보관 ----

test("자료 만료: 원문을 잊고, 168시간이 지나 nonce를 치우고, 다시 열어도 계정의 네 표는 그대로다", async () => {
  const path = tempPath();
  const ledger = ready(open(path));
  const ref = `source-store/${id()}`;
  const requestId = id();
  must(ledger.enqueueInput({ requestId, source: "admin", sourceRef: { ref, expiresAt: NOW + HOUR }, receivedAt: NOW }));
  const admitted = (account: string, method: string) => must(ledger.admitRun(worker({ inputRequestId: requestId, credential: { account, method, revision: "cred-1", digest: digest("cred-1") } }))).run.runId;
  const [first, second] = [admitted("first", "subscription"), admitted("second", "subscription")];
  must(ledger.recordAccountFailure({ runId: first, cause: "subscription_auth_failed", block: { state: "locked" }, failedAt: NOW, now: NOW }));
  must(ledger.recordAccountFailure({ runId: second, cause: "access_policy", block: { state: "waiting", seat: "diagnosis", since: NOW }, failedAt: NOW, now: NOW }));
  must(ledger.recordAccountSuccess({ runId: second, succeededAt: NOW, now: NOW }));
  must(ledger.setAccountPick({ seat: "diagnosis", account: "first", method: "subscription", pickedAt: NOW, until: NOW + HOUR, now: NOW }));
  must(ledger.setAccountGrant({ account: "second", at: NOW + DAY, precision: "time", source: "console_expiry", confirmedAt: NOW, now: NOW }));
  await ledger.nonceStore().consume("executor/diagnosis/0/store-a", "0".repeat(32), NOW + 1);
  ledger.close();
  const kept = () => TABLES.map((table) => all(path, `SELECT * FROM ${table}`));
  const before = kept();
  expect(before.map((rows) => rows.length)).toEqual([1, 1, 1, 2]);
  const late = NOW + 169 * HOUR;
  const later = ready(open(path, { clock: () => late }));
  must(later.applyFrontDoorForget({ sender: "front-door", jobId: id(), requestDigest: digest("forget"), sourceRef: ref, now: late }));
  await later.nonceStore().consume("executor/diagnosis/0/store-a", "1".repeat(32), late + 1);
  later.close();
  expect(all(path, "SELECT nonce FROM nonces")).toEqual([{ nonce: "1".repeat(32) }]);
  expect(all(path, "SELECT source_forgotten FROM inputs")).toEqual([{ source_forgotten: 1 }]);
  expect(kept()).toEqual(before);
});

// ---- 이름의 목록 ----

test("방식·상태·까닭의 짝은 판정과 계산이 내는 것과 같고, 두 표는 그 짝만 받는다", () => {
  // 장부의 꼴과 계산의 꼴이 갈라지면 여기서 타입이 맞지 않는다.
  const same: [(block: AccountBlock) => Block, (block: Block) => AccountBlock, (seat: AccountSeat) => Seat, (seat: Seat) => AccountSeat] = [(b) => b, (b) => b, (s) => s, (s) => s];
  expect(same).toHaveLength(4);
  const made = (Object.keys(RULES) as Cause[]).flatMap((cause) => {
    const block = blockAfter({ cause, ...RULES[cause], opensAt: null }, "diagnosis", NOW, null);
    return block === null ? [] : [`${RULES[cause].place === "subscription" ? "subscription" : "api_key"}:${block.state}:${cause}`];
  });
  // 소진은 상태만 있고 까닭의 이름이 없다.
  expect([...made, "api_key:exhausted:"].sort()).toEqual([...ACCOUNT_BLOCK_KINDS].sort());

  const { path, runId } = seeded();
  const states = ["locked", "waiting", "limited", "spend_limited", "exhausted", "held"];
  const causes = [null, ...(Object.keys(RULES) as Cause[])];
  using(path, (db) => {
    const accepts = (table: Table, row: Row) => {
      db.run("SAVEPOINT one");
      try {
        insert(db, table, row);
        return true;
      } catch {
        return false;
      } finally {
        db.run("ROLLBACK TO one");
        db.run("RELEASE one");
      }
    };
    const taken: string[] = [];
    for (const method of AUTH_METHODS) for (const cause of causes) {
      for (const state of states) if (accepts("account_states", { ...good(runId).account_states, method, state, cause, recheck_at: state === "locked" ? null : NOW + 1 })) taken.push(`${method}:${state}:${cause ?? ""}`);
      if (accepts("account_refusals", { ...good(runId).account_refusals, method, cause })) taken.push(`${method}:waiting:${cause}`);
    }
    expect(taken.sort()).toEqual([...ACCOUNT_BLOCK_KINDS].sort());
    for (const seat of ACCOUNT_SEATS) for (const table of ["account_refusals", "account_picks"] as const) expect(accepts(table, { ...good(runId)[table], seat }), `${table} ${seat}`).toBe(true);
    for (const source of ACCOUNT_GRANT_SOURCES) expect(accepts("account_grants", { ...good(runId).account_grants, source }), source).toBe(true);
  });
});

test("상태 줄에는 까닭, 낸 실행, 본 때, 마지막 성공 때가 함께 남고, 마지막 성공 때는 뒤의 실패와 해제에도 남는다", () => {
  const { path, runId } = seeded();
  const step = (write: (ledger: Ledger) => { ok: boolean }) => {
    const ledger = open(path);
    must(write(ledger));
    ledger.close();
    return all(path, "SELECT * FROM account_states");
  };
  const row = { account: "acct-a", method: "subscription", ...NO_STATE, last_success_at: NOW, released_at: null };
  const lock = (failedAt: number, now = failedAt) => (l: Ledger) => l.recordAccountFailure({ runId, cause: "subscription_auth_failed", block: { state: "locked" }, failedAt, now });
  expect(step((l) => l.recordAccountSuccess({ runId, succeededAt: NOW, now: NOW }))).toEqual([row]);
  expect(step(lock(NOW + 1))).toEqual([{ ...row, state: "locked", cause: "subscription_auth_failed", run_id: runId, failed_at: NOW + 1 }]);
  expect(step((l) => l.releaseAccountLock({ account: "acct-a", method: "subscription", now: NOW + 5 }))).toEqual([{ ...row, released_at: NOW + 5 }]);
  // 해제보다 이른 성공이 뒤늦게 와도 푼 때는 남아, 되풀이된 실패를 막는다.
  expect(step((l) => l.recordAccountSuccess({ runId, succeededAt: NOW + 1, now: NOW + 6 }))).toEqual([{ ...row, last_success_at: NOW + 1, released_at: NOW + 5 }]);
  expect(step(lock(NOW + 1, NOW + 6))).toEqual([{ ...row, last_success_at: NOW + 1, released_at: NOW + 5 }]);
});

test("겹친 한도의 줄은 더 늦게까지 막는 실패의 까닭과 실행, 가장 늦은 실패의 때를 적고, 앞선 해제의 때도 남긴다", () => {
  const { path, runId } = seeded();
  const ledger = ready(open(path));
  const other = must(ledger.admitRun(worker())).run.runId;
  must(ledger.recordAccountFailure({ runId, cause: "subscription_auth_failed", block: { state: "locked" }, failedAt: NOW, now: NOW }));
  must(ledger.releaseAccountLock({ account: "acct-a", method: "subscription", now: NOW + 1 }));
  must(ledger.recordAccountFailure({ runId, cause: "usage_limit_reached", block: { state: "limited", recheckAt: NOW + 5 * HOUR }, failedAt: NOW + 2, now: NOW + 2 }));
  must(ledger.recordAccountFailure({ runId: other, cause: "rate_limit", block: { state: "limited", recheckAt: NOW + HOUR }, failedAt: NOW + 3, now: NOW + 3 }));
  ledger.close();
  const row = { account: "acct-a", method: "subscription", state: "limited", cause: "usage_limit_reached", run_id: runId, failed_at: NOW + 3, recheck_at: NOW + 5 * HOUR, last_success_at: null, released_at: NOW + 1 };
  expect(all(path, "SELECT * FROM account_states")).toEqual([row]);
});

test("칸은 이것뿐이다. 자격 값, 이메일, 조직 ID, 오류 원문, 잔액의 칸은 없다", () => {
  const { path } = seeded();
  const columns = (table: Table) => (all(path, `SELECT name FROM pragma_table_info('${table}')`) as { name: string }[]).map((c) => c.name);
  expect(Object.fromEntries(TABLES.map((table) => [table, columns(table)]))).toEqual({
    account_grants: ["account", "due_at", "precision", "source", "confirmed_at"],
    account_picks: ["seat", "account", "method", "picked_at", "until_at"],
    account_refusals: ["account", "method", "seat", "cause", "run_id", "refused_at", "released_at"],
    account_states: ["account", "method", "state", "cause", "run_id", "failed_at", "recheck_at", "last_success_at", "released_at"],
  });
});

// ---- 이관 ----

test("이관: 앞 판 장부를 올리면 기존 줄과 정의는 그대로이고 새 표는 비어 있다. 앞 판의 코드로는 다시 열지 못한다(too_new)", () => {
  const path = tempPath();
  const old = open(path, { migrations: BEFORE() });
  startedWorker(old);
  // 표가 없는 장부의 읽기는 빈 상태가 아니라 오류다.
  expect(old.accountCandidates({ seat: "diagnosis", registered: [] })).toEqual({ known: false, reason: "db_error" });
  old.close();
  const objects = () => new Map((all(path, "SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL") as { name: string; sql: string }[]).map((o) => [o.name, o.sql]));
  const previous = objects();
  const tables = (all(path, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'ledger_migrations' ORDER BY name") as { name: string }[]).map((t) => t.name);
  const kept = () => tables.map((table) => all(path, `SELECT * FROM ${table} ORDER BY 1`));
  const before = kept();
  const upgraded = openLedger(path, { clock, mode: "reopen", migrations: THROUGH() });
  expect(upgraded).toMatchObject({ ok: true, migrated: { from: VERSION - 1, to: VERSION } });
  if (upgraded.ok) upgraded.ledger.close();
  const current = objects();
  expect([...previous].filter(([name, sql]) => current.get(name) !== sql)).toEqual([]);
  expect([...current.keys()].filter((name) => !previous.has(name)).sort()).toEqual([...TABLES, ...TRIGGERS].sort());
  expect(kept()).toEqual(before);
  for (const table of TABLES) expect(all(path, `SELECT * FROM ${table}`), table).toEqual([]);
  expect(all(path, "PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }]);
  expect(openLedger(path, { clock, mode: "reopen", migrations: BEFORE() })).toMatchObject({ ok: false, reason: "too_new" });
});

test("이관: 커밋 전에 끊기면 앞 판 그대로이고, 다시 열면 한 번 적용한다", () => {
  const path = tempPath();
  open(path, { migrations: BEFORE() }).close();
  const schema = () => all(path, "SELECT type, name, sql FROM sqlite_master ORDER BY type, name");
  const before = schema();
  const faults = {
    at(point: string) {
      if (point === `migration:${VERSION}`) throw new Error("주입한 실패");
    },
  };
  expect(openLedger(path, { clock, mode: "reopen", migrations: THROUGH(), faults })).toMatchObject({ ok: false, reason: "migration_failed" });
  expect(schema()).toEqual(before);
  const again = openLedger(path, { clock, mode: "reopen", migrations: THROUGH() });
  expect(again).toMatchObject({ ok: true, migrated: { from: VERSION - 1, to: VERSION } });
  if (again.ok) again.ledger.close();
});

test("한 트랜잭션: 커밋 전에 끊긴 쓰기는 하나도 남지 않는다", () => {
  const { path, runId } = seeded();
  const points = ["account_failure", "account_success", "account_release", "account_pick", "account_grant"];
  const broken = () => open(path, { faults: { at: (point) => { if (points.some((name) => point === `${name}:before_commit`)) throw new Error("주입한 실패"); } } });
  const setup = ready(open(path));
  must(setup.recordAccountFailure({ runId, cause: "subscription_auth_failed", block: { state: "locked" }, failedAt: NOW, now: NOW }));
  setup.close();
  const kept = () => TABLES.map((table) => all(path, `SELECT * FROM ${table}`));
  const before = kept();
  const writes: ((ledger: Ledger) => { ok: boolean })[] = [
    (l) => l.recordAccountFailure({ runId, cause: "access_policy", block: { state: "waiting", seat: "diagnosis", since: NOW + 1 }, failedAt: NOW + 1, now: NOW + 1 }),
    (l) => l.recordAccountSuccess({ runId, succeededAt: NOW + 1, now: NOW + 1 }),
    (l) => l.releaseAccountLock({ account: "acct-a", method: "subscription", now: NOW + 1 }),
    (l) => l.setAccountPick({ seat: "diagnosis", account: "first", method: "subscription", pickedAt: NOW, until: NOW + 1, now: NOW }),
    (l) => l.setAccountGrant({ account: "first", at: NOW, precision: "time", source: "console_expiry", confirmedAt: NOW, now: NOW }),
  ];
  for (const [i, write] of writes.entries()) {
    const ledger = broken();
    expect(write(ledger).ok, String(i)).toBe(false);
    ledger.close();
    expect(kept(), String(i)).toEqual(before);
  }
});
