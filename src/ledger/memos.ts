// 진단 메모의 색인(판 21)의 꼴과 SQL. 메모의 글은 여기에 닿지 않는다: 글은 결과 폴더의 파일에 있고(src/supervisor/memos/) 장부는 실행 ID, 지문,
// 때만 적는다. 부탁한 말과 그 세션의 말을 잊었는지는 세션의 범위를 아는 ledger.ts가 정해 넘긴다.
import type { Database } from "bun:sqlite";
import { LedgerUnavailableError } from "./errors.ts";
import { count, exact, LedgerInputError, SHA256, str, time, UUID } from "./input.ts";

// 메모의 기한: 부탁을 받은 때부터 30일. 이관 0021의 CHECK와 같은 값이고 test/ledger/ledger-v21.test.ts가 대조한다.
export const MEMO_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
// 메모 파일 하나의 상한. 같은 시험이 이관 0021의 CHECK, 계약의 결과 상한과 대조한다.
export const MEMO_MAX_BYTES = 16_384;

// 메모를 담지 않는 까닭. kept: 이미 담았다. not_settled: 결과가 확정되지 않았거나 실패로 닫혔다. withdrawn: 부탁을 취소했거나, 그 말이나 같은
// 세션의 말을 잊었다. expired: 부탁한 말의 기한이 지나 원래 결과도 더 읽을 수 없다. snapshot_held: 사본에서 뜬 장부의 대조가 끝나지 않아 그 뒤의
// 잊기를 모른다. 대조가 끝나면 다시 물을 수 있다.
export type MemoBar = "kept" | "not_settled" | "withdrawn" | "expired" | "snapshot_held";

// 메모를 만들 때 보는 그 진단의 사실.
export interface MemoSource {
  readonly owner: string;
  readonly askedAt: number;
  readonly bar: MemoBar | null;
  // 진단 모델이 받은 질문의 자리. 부탁 줄 없이 만든 실행이면 null이다.
  readonly brief: { readonly ref: string; readonly digest: string } | null;
  readonly result: { readonly storedRef: string; readonly resultDigest: string } | null;
}

// 색인 줄 하나. open이 거짓이면(닫힘, 만료 정각부터, 취소, 잊음) 읽을 수 없고 지울 것이다.
export interface MemoEntry {
  readonly runId: string;
  readonly digest: string;
  readonly size: number;
  readonly askedAt: number;
  readonly keptAt: number;
  readonly expiresAt: number;
  readonly open: boolean;
}

export interface MemoRecordInput {
  runId: string;
  memoDigest: string;
  size: number;
  // 색인에 둘 수 있는 줄의 수. 닫혔지만 아직 지우지 못한 줄도 센다.
  max: number;
  now: number;
}

export function recordInput(input: MemoRecordInput): MemoRecordInput {
  const v = exact(input, ["runId", "memoDigest", "size", "max", "now"], "recordMemo");
  const size = count(v.size, "size");
  if (size < 1 || size > MEMO_MAX_BYTES) throw new LedgerInputError(`size: 1~${MEMO_MAX_BYTES} 밖이다`);
  return { runId: str(v.runId, UUID, "runId"), memoDigest: str(v.memoDigest, SHA256, "memoDigest"), size, max: count(v.max, "max"), now: time(v.now, "now") };
}

export function closeInput(input: { runIds: readonly string[]; now: number }): { runIds: string[]; now: number } {
  const v = exact(input, ["runIds", "now"], "closeMemos");
  if (!Array.isArray(v.runIds)) throw new LedgerInputError("runIds: 배열이 아니다");
  return { runIds: (v.runIds as unknown[]).map((each) => str(each, UUID, "runIds")), now: time(v.now, "now") };
}

interface MemoRow {
  run_id: string;
  owner: string;
  memo_digest: string;
  size: number;
  asked_at: number;
  kept_at: number;
  expires_at: number;
  closed_at: number | null;
}

function positive(value: unknown, where: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) throw new LedgerUnavailableError("corrupt", `diagnosis_memos.${where}: 1 이상의 정수가 아니다`);
  return value as number;
}

// 색인 전부. 늦게 부탁한 것부터다.
export function readEntries(db: Database, now: number, withdrawn: () => (owner: string) => boolean): MemoEntry[] {
  const rows = db.query("SELECT m.*, r.input_request_id AS owner FROM diagnosis_memos m JOIN runs r ON r.run_id = m.run_id ORDER BY m.asked_at DESC, m.run_id").all() as MemoRow[];
  const gone = rows.length === 0 ? () => false : withdrawn();
  return rows.map((row) => {
    const expiresAt = positive(row.expires_at, "expires_at");
    return {
      runId: row.run_id,
      digest: row.memo_digest,
      size: positive(row.size, "size"),
      askedAt: positive(row.asked_at, "asked_at"),
      keptAt: positive(row.kept_at, "kept_at"),
      expiresAt,
      open: row.closed_at === null && expiresAt > now && !gone(row.owner),
    };
  });
}

export const countEntries = (db: Database): number => (db.query("SELECT COUNT(*) AS n FROM diagnosis_memos").get() as { n: number }).n;

export const isKept = (db: Database, runId: string): boolean => db.query("SELECT 1 AS x FROM diagnosis_memos WHERE run_id = ?").get(runId) !== null;

export function insertMemo(db: Database, memo: MemoRecordInput, askedAt: number): "recorded" | "full" {
  if (countEntries(db) >= memo.max) return "full";
  db.query("INSERT INTO diagnosis_memos (run_id, memo_digest, size, asked_at, kept_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)").run(memo.runId, memo.memoDigest, memo.size, askedAt, memo.now, askedAt + MEMO_RETENTION_MS);
  return "recorded";
}

export function closeEntries(db: Database, { runIds, now }: { runIds: readonly string[]; now: number }): void {
  for (const runId of runIds) db.query("UPDATE diagnosis_memos SET closed_at = ? WHERE run_id = ? AND closed_at IS NULL").run(now, runId);
}

// 닫힌 줄만 지운다. 열린 줄이면 거짓이다.
export const eraseEntry = (db: Database, runId: string): boolean => db.query("DELETE FROM diagnosis_memos WHERE run_id = ? AND closed_at IS NOT NULL").run(runId).changes === 1;

// 결과가 확정됐는데 메모가 없는 진단. 원래 결과를 읽을 수 있는 부탁의 것만이라 길어도 7일치다.
export function missingRuns(db: Database, now: number): string[] {
  return (
    db
      .query(
        `SELECT r.run_id FROM inputs i JOIN runs r ON r.input_request_id = i.request_id
         WHERE i.source_expires_at > ? AND i.cancelled_at IS NULL AND i.source_forgotten = 0
           AND r.role = 'diagnosis' AND r.result_digest IS NOT NULL AND r.state IN ('ready_result', 'cleanup_pending', 'finalized')
           AND NOT EXISTS (SELECT 1 FROM diagnosis_memos m WHERE m.run_id = r.run_id)
         ORDER BY r.queue_seq`,
      )
      .all(now) as { run_id: string }[]
  ).map((row) => row.run_id);
}
