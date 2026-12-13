import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { classify } from "../../src/ledger/index.ts";

function thrown(fn: () => unknown): Error {
  try {
    fn();
  } catch (error) {
    if (error instanceof Error) return error;
    throw new Error(`Error가 아닌 값을 던졌다: ${String(error)}`);
  }
  throw new Error("던지지 않았다");
}

// 연결마다 새로 연다: 앞 사례가 닫힌 연결에 남긴 것(캐시된 문 등)이 다음 사례의 꼴을 바꾸지 않게.
function closedDatabase(): { db: Database; cached: ReturnType<Database["query"]> } {
  const db = new Database(":memory:");
  const cached = db.query("SELECT 1 AS x");
  cached.get();
  db.close();
  return { db, cached };
}

// 기대 메시지는 Bun 1.4.4에서 본 값이다. 판이 바뀌어 문구가 달라지면 이 단언이 먼저 실패해 errors.ts의 목록을 고칠 자리를 알린다.
const CASES: [label: string, fn: (c: ReturnType<typeof closedDatabase>) => unknown, message: string][] = [
  ["query", ({ db }) => db.query("SELECT 1"), "Cannot use a closed database"],
  ["prepare", ({ db }) => db.prepare("SELECT 1"), "Cannot use a closed database"],
  ["transaction", ({ db }) => db.transaction(() => 1)(), "Cannot use a closed database"],
  ["run", ({ db }) => db.run("SELECT 1"), "Database has closed"],
  ["exec", ({ db }) => db.exec("SELECT 1"), "Database has closed"],
  ["inTransaction", ({ db }) => db.inTransaction, "Database has closed"],
  ["캐시된 query 문", ({ cached }) => cached.get(), "Database has closed"],
  ["serialize", ({ db }) => db.serialize(), "Can't do this on a closed database"],
  // 닫힘 검사가 경로 확인보다 먼저라 없는 경로로도 닫힘 오류가 난다(확장을 실제로 싣지 않는다).
  ["loadExtension", ({ db }) => db.loadExtension("/nonexistent/olive-ledger-ext"), "Can't do this on a closed database"],
];

// 분류가 기대는 두 조건(정확한 문구, code 없음)을 단언한다. 클래스(RangeError·Error)는 분류에 쓰지 않으므로 보지 않는다.
test.each(CASES)("닫은 bun:sqlite 연결의 %s 오류는 closed다", (_label, fn, message) => {
  const error = thrown(() => fn(closedDatabase()));
  expect([error.message, "code" in error]).toEqual([message, false]);
  expect(classify(error)).toBe("closed");
});

// 문구가 정확히 같아도 SQLite가 낸 오류(code 있음)는 닫힘이 아니다. 트리거의 RAISE로 열린 연결에서 같은 문구를 낸다.
test.each([...new Set(CASES.map(([, , message]) => message))])("열린 연결에서 SQLite가 낸 %p 오류는 code가 있어 db_error다", (message) => {
  const db = new Database(":memory:");
  try {
    db.run("CREATE TABLE t (x)");
    db.run(`CREATE TRIGGER refuse BEFORE INSERT ON t BEGIN SELECT RAISE(ABORT, '${message.replaceAll("'", "''")}'); END`);
    const error = thrown(() => db.run("INSERT INTO t VALUES (1)"));
    expect([error.message, (error as { code?: unknown }).code]).toEqual([message, "SQLITE_CONSTRAINT_TRIGGER"]);
    expect(classify(error)).toBe("db_error");
  } finally {
    db.close();
  }
});

// 닫힘 문구를 품은 다른 문구는 부분 일치로 받지 않는다.
test("열린 연결의 SQL 오류는 메시지에 closed database가 있어도 db_error다", () => {
  const db = new Database(":memory:");
  try {
    const error = thrown(() => db.run('SELECT * FROM "closed database"'));
    expect([(error as { code?: unknown }).code, error.message]).toEqual(["SQLITE_ERROR", "no such table: closed database"]);
    expect(classify(error)).toBe("db_error");
  } finally {
    db.close();
  }
});
