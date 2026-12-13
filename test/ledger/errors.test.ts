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
const CASES: [label: string, fn: (c: ReturnType<typeof closedDatabase>) => unknown, type: string, message: string][] = [
  ["query", ({ db }) => db.query("SELECT 1"), "RangeError", "Cannot use a closed database"],
  ["prepare", ({ db }) => db.prepare("SELECT 1"), "RangeError", "Cannot use a closed database"],
  ["transaction", ({ db }) => db.transaction(() => 1)(), "RangeError", "Cannot use a closed database"],
  ["run", ({ db }) => db.run("SELECT 1"), "Error", "Database has closed"],
  ["exec", ({ db }) => db.exec("SELECT 1"), "Error", "Database has closed"],
  ["inTransaction", ({ db }) => db.inTransaction, "Error", "Database has closed"],
  ["캐시된 query 문", ({ cached }) => cached.get(), "Error", "Database has closed"],
  ["serialize", ({ db }) => db.serialize(), "Error", "Can't do this on a closed database"],
];

test.each(CASES)("닫은 bun:sqlite 연결의 %s 오류는 closed다", (_label, fn, type, message) => {
  const error = thrown(() => fn(closedDatabase()));
  expect([error.constructor.name, error.message]).toEqual([type, message]);
  expect(classify(error)).toBe("closed");
});

// 메시지에 "closed database"가 들어가도 SQLite가 낸 오류(code 있음)는 닫힘이 아니다.
test("열린 연결의 SQL 오류는 메시지에 closed database가 있어도 db_error다", () => {
  const db = new Database(":memory:");
  try {
    const error = thrown(() => db.run('SELECT * FROM "closed database"'));
    expect([error.name, (error as { code?: unknown }).code, error.message]).toEqual(["SQLiteError", "SQLITE_ERROR", "no such table: closed database"]);
    expect(classify(error)).toBe("db_error");
  } finally {
    db.close();
  }
});
