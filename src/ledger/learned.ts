// 배운 문장의 색인(판 22)의 꼴과 SQL. 문장의 글은 여기에 닿지 않는다: 글은 결과 폴더의 파일에 있고(src/supervisor/learned/) 장부는 번호, 종류, 근거가
// 된 말, 때만 적는다. 배운 대화의 말을 잊었는지는 세션의 범위를 아는 ledger.ts가 정해 넘긴다.
import type { Database } from "bun:sqlite";
import { LedgerUnavailableError } from "./errors.ts";
import { exact, LedgerInputError, oneOf, SHA256, str, strOrNull, time, UUID } from "./input.ts";

// 기한: 근거가 된 가장 이른 말을 받은 때부터 30일. 이관 0022의 CHECK와 같은 값이고 test/ledger/ledger-v22.test.ts가 대조한다.
export const LEARN_RETENTION_MS = 2_592_000_000;
// 병합을 기다리는 줄의 수.
export const LEARN_WAITING_MAX = 20;
// 말 하나에서 저장하는 수.
export const LEARN_PER_INPUT = 3;
// 근거로 적는 말의 수.
export const LEARN_SOURCES_MAX = 3;
// 바로잡는 대상의 글자(코드 포인트) 수. 이관 0022의 CHECK와 같다.
const TARGET_CHARS = 120;

const LEARN_KINDS = ["fact", "rule", "preference", "cause"] as const;
const LEARN_GRADES = ["said", "arranged"] as const;
const LEARN_CAUSES = ["dropped", "replaced", "withdrawn", "rejected"] as const;
export type LearnKind = (typeof LEARN_KINDS)[number];
export type LearnGrade = (typeof LEARN_GRADES)[number];
export type LearnCause = (typeof LEARN_CAUSES)[number];
export type LearnState = "waiting" | "merged" | "expired" | "closed";

export interface LearnedEntry {
  readonly noteId: string;
  readonly kind: LearnKind;
  readonly grade: LearnGrade;
  readonly sessionId: string;
  readonly saidAt: number;
  readonly learnedAt: number;
  readonly expiresAt: number;
  readonly replaces: string | null;
  readonly replacesDigest: string | null;
  readonly mergedAt: number | null;
  readonly closedAt: number | null;
  readonly closedCause: LearnCause | null;
  // 근거가 된 말의 request_id. 받은 차례의 거꾸로라 첫째가 배운 턴의 말이다.
  readonly sources: readonly string[];
  // 근거가 된 말을 취소했거나 잊었다. arranged면 배운 대화의 말을 하나라도 잊은 것도 든다. 참이면 줄이 아직 열려 있어도 닫힌 것으로 본다.
  readonly withdrawn: boolean;
}

// 기한은 정각부터 지난 것이고, 병합된 줄은 기한을 보지 않는다.
export function stateOf(entry: LearnedEntry, now: number): LearnState {
  if (entry.closedAt !== null || entry.withdrawn) return "closed";
  if (entry.mergedAt !== null) return "merged";
  return now >= entry.expiresAt ? "expired" : "waiting";
}

export interface LearnedRecordInput {
  noteId: string;
  kind: LearnKind;
  grade: LearnGrade;
  sessionId: string;
  // 배운 턴의 말. sources에 들어 있어야 하고 그 가운데 가장 나중에 받은 것이다.
  requestId: string;
  // 하나에서 셋.
  sources: readonly string[];
  // 바로잡는 것: 배운 문장의 번호이거나 지식 글의 경로. 경로면 replacesDigest에 그 글의 SHA-256을 싣는다.
  replaces: string | null;
  replacesDigest: string | null;
  // 이번에 닫을, 병합을 기다리는 줄. 새 줄의 표시는 그 줄의 것을 이어받는다(없었으면 없다).
  replacing: string | null;
  now: number;
}

function target(value: unknown, where: string): string {
  const size = typeof value === "string" && value.isWellFormed() && !value.includes("\0") ? [...value].length : 0;
  if (size < 1 || size > TARGET_CHARS) throw new LedgerInputError(`${where}: 꼴이 맞지 않는다`);
  return value as string;
}

function ids(value: unknown, where: string): string[] {
  if (!Array.isArray(value)) throw new LedgerInputError(`${where}: 배열이 아니다`);
  return (value as unknown[]).map((each) => str(each, UUID, where));
}

export function recordInput(input: LearnedRecordInput): LearnedRecordInput {
  const v = exact(input, ["noteId", "kind", "grade", "sessionId", "requestId", "sources", "replaces", "replacesDigest", "replacing", "now"], "recordLearned");
  const note = {
    noteId: str(v.noteId, UUID, "noteId"),
    kind: oneOf(v.kind, LEARN_KINDS, "kind"),
    grade: oneOf(v.grade, LEARN_GRADES, "grade"),
    sessionId: str(v.sessionId, UUID, "sessionId"),
    requestId: str(v.requestId, UUID, "requestId"),
    sources: ids(v.sources, "sources"),
    replaces: v.replaces === null ? null : target(v.replaces, "replaces"),
    replacesDigest: strOrNull(v.replacesDigest, SHA256, "replacesDigest"),
    replacing: strOrNull(v.replacing, UUID, "replacing"),
    now: time(v.now, "now"),
  };
  // 지문 없는 경로는 어느 글과도 견줄 수 없어 표시가 조용히 걸리지 않는다.
  if ((note.replacesDigest !== null) !== (note.replaces !== null && !UUID.test(note.replaces))) throw new LedgerInputError("replacesDigest: 지식 글의 경로에만, 그때는 반드시 싣는다");
  if (note.grade === "arranged" && (note.replaces !== null || note.replacing !== null)) throw new LedgerInputError("grade: 정리한 말은 다른 글을 바로잡지 못한다");
  if (note.replacing !== null && note.replaces !== null && note.replaces !== note.replacing) throw new LedgerInputError("replaces: 닫을 줄과 다른 것을 함께 바로잡지 못한다");
  return note;
}

export function idsInput(input: { noteIds: readonly string[] }, where: string): string[] {
  return ids(exact(input, ["noteIds"], where).noteIds, "noteIds");
}

export function mergeInput(input: { noteIds: readonly string[]; now: number }): { noteIds: string[]; now: number } {
  const v = exact(input, ["noteIds", "now"], "mergeLearned");
  return { noteIds: ids(v.noteIds, "noteIds"), now: time(v.now, "now") };
}

export function closeInput(input: { noteIds: readonly string[]; cause: LearnCause; now: number }): { noteIds: string[]; cause: LearnCause; now: number } {
  const v = exact(input, ["noteIds", "cause", "now"], "closeLearned");
  return { noteIds: ids(v.noteIds, "noteIds"), cause: oneOf(v.cause, LEARN_CAUSES, "cause"), now: time(v.now, "now") };
}

interface NoteRow {
  note_id: string;
  kind: string;
  grade: string;
  session_id: string;
  said_at: number;
  learned_at: number;
  expires_at: number;
  replaces: string | null;
  replaces_digest: string | null;
  merged_at: number | null;
  closed_at: number | null;
  closed_cause: string | null;
}

function at(value: number, where: string): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new LedgerUnavailableError("corrupt", `learned_notes.${where}: 1 이상의 정수가 아니다`);
  return value;
}
const atOrNull = (value: number | null, where: string): number | null => (value === null ? null : at(value, where));
function known<const T extends string>(value: string, allowed: readonly T[], where: string): T {
  if (!(allowed as readonly string[]).includes(value)) throw new LedgerUnavailableError("corrupt", `learned_notes.${where}: 모르는 값`);
  return value as T;
}

type SessionForgotten = (sessionId: string) => boolean;

// 줄은 지우지 않아 세월만큼 쌓인다. 읽을 때마다 필요한 줄만 고른다.
function readEntries(db: Database, sessionForgotten: SessionForgotten, where: string, ...args: (string | number)[]): LearnedEntry[] {
  const words = new Map<string, { id: string; gone: boolean }[]>();
  for (const row of db
    .query(
      `SELECT s.note_id, s.request_id, (i.cancelled_at IS NOT NULL OR i.source_forgotten <> 0) AS gone FROM learned_sources s JOIN inputs i ON i.request_id = s.request_id
        WHERE s.note_id IN (SELECT note_id FROM learned_notes WHERE ${where}) ORDER BY i.seq DESC`,
    )
    .all(...args) as { note_id: string; request_id: string; gone: number }[])
    words.set(row.note_id, [...(words.get(row.note_id) ?? []), { id: row.request_id, gone: row.gone !== 0 }]);
  return (db.query(`SELECT * FROM learned_notes WHERE ${where} ORDER BY learned_at DESC, note_id`).all(...args) as NoteRow[]).map((row) => {
    const sources = words.get(row.note_id);
    // 근거가 없는 줄은 잊었는지 물을 데가 없다. 열린 것으로 읽지 않는다.
    if (sources === undefined) throw new LedgerUnavailableError("corrupt", "learned_notes: 근거가 된 말이 없는 줄");
    const grade = known(row.grade, LEARN_GRADES, "grade");
    return {
      noteId: row.note_id,
      kind: known(row.kind, LEARN_KINDS, "kind"),
      grade,
      sessionId: row.session_id,
      saidAt: at(row.said_at, "said_at"),
      learnedAt: at(row.learned_at, "learned_at"),
      expiresAt: at(row.expires_at, "expires_at"),
      replaces: row.replaces,
      replacesDigest: row.replaces_digest,
      mergedAt: atOrNull(row.merged_at, "merged_at"),
      closedAt: atOrNull(row.closed_at, "closed_at"),
      closedCause: row.closed_cause === null ? null : known(row.closed_cause, LEARN_CAUSES, "closed_cause"),
      sources: sources.map(({ id }) => id),
      withdrawn: sources.some(({ gone }) => gone) || (grade === "arranged" && sessionForgotten(row.session_id)),
    };
  });
}

const GIVEN = "note_id IN (SELECT value FROM json_each(?))";

// 쓸 수 있는 줄(waiting, merged)과 표시가 남은 줄. 나중에 배운 것부터다.
export const usableEntries = (db: Database, sessionForgotten: SessionForgotten, now: number): LearnedEntry[] =>
  readEntries(db, sessionForgotten, "(closed_at IS NULL AND (merged_at IS NOT NULL OR expires_at > ?)) OR replaces IS NOT NULL", now).filter((entry) => !entry.withdrawn || entry.replaces !== null);

// waiting과 merged는 지금 쓰는 줄의 수이고, 나머지는 닫힌 줄까지 센다.
// 함정: 병합을 기다리던 문장을 바로잡은 것은 새 줄의 표시가 아니라 replaced로 닫힌 옛 줄에 남는다. 그래서 둘을 함께 센다. 지문이 없는 표시의 대상은 배운 문장이다.
export function countEntries(db: Database, sessionForgotten: SessionForgotten, now: number) {
  const states = usableEntries(db, sessionForgotten, now).map((entry) => stateOf(entry, now));
  const ever = db.query(
    `SELECT COUNT(*) AS saved, COUNT(*) FILTER (WHERE closed_cause = 'replaced' OR replaces IS NOT NULL) AS corrected,
        COUNT(*) FILTER (WHERE closed_cause = 'replaced' OR (replaces IS NOT NULL AND replaces_digest IS NULL)) AS recorrected,
        COUNT(*) FILTER (WHERE closed_cause = 'dropped') AS dropped, COUNT(merged_at) AS mergedEver FROM learned_notes`,
  );
  return { waiting: states.filter((state) => state === "waiting").length, merged: states.filter((state) => state === "merged").length, ...(ever.get() as Record<"saved" | "corrected" | "recorrected" | "dropped" | "mergedEver", number>) };
}

const idsOf = (entries: readonly LearnedEntry[]): string[] => entries.map(({ noteId }) => noteId).sort();

// 거둔 말의 문장인데 아직 그렇게 닫지 않은 줄. rejected로 닫힌 줄도 든다: 표시가 남아 있어, 거둔 말이 다른 글을 계속 가린다.
export const unclosedEntries = (db: Database, sessionForgotten: SessionForgotten): string[] =>
  idsOf(readEntries(db, sessionForgotten, "closed_at IS NULL OR closed_cause = 'rejected'").filter((entry) => entry.withdrawn));

// 준 번호 가운데 쓰면 안 되는 것. rejected는 아니다: 병합 없이 닫았어도 main에 있으면 관리자가 병합한 것이다.
export const goneEntries = (db: Database, sessionForgotten: SessionForgotten, noteIds: readonly string[]): string[] =>
  idsOf(readEntries(db, sessionForgotten, GIVEN, JSON.stringify(noteIds)).filter((entry) => entry.withdrawn || (entry.closedCause !== null && entry.closedCause !== "rejected")));

export const savedFrom = (db: Database, requestId: string): number => (db.query("SELECT COUNT(*) AS n FROM learned_sources WHERE request_id = ?").get(requestId) as { n: number }).n;

export function insertNote(db: Database, note: LearnedRecordInput, saidAt: number, mark: Pick<LearnedEntry, "replaces" | "replacesDigest">): void {
  db.query("INSERT INTO learned_notes (note_id, kind, grade, session_id, said_at, learned_at, expires_at, replaces, replaces_digest) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
    note.noteId,
    note.kind,
    note.grade,
    note.sessionId,
    saidAt,
    note.now,
    saidAt + LEARN_RETENTION_MS,
    mark.replaces,
    mark.replacesDigest,
  );
  for (const requestId of note.sources) db.query("INSERT INTO learned_sources (note_id, request_id) VALUES (?, ?)").run(note.noteId, requestId);
}

const changed = (db: Database, sql: string, noteIds: readonly string[], ...rest: (string | number)[]): string[] =>
  (db.query(`${sql} RETURNING note_id`).all(...rest, JSON.stringify(noteIds)) as { note_id: string }[]).map((row) => row.note_id).sort();

// 이번에 바뀐 줄만 낸다. 모르는 번호와 이미 닫힌 줄은 지나친다. 함정: 표의 트리거는 닫힌 까닭을 바꾸는 줄 하나에서 문장 전체를 멈추므로, 지나칠 줄을 WHERE에서 빼야
// 같은 부름의 다른 줄이 닫힌다.
// - rejected: 이미 병합된 것을 본 줄은 닫지 않는다. 표시는 둔다: 함께 없애면 틀렸다고 한 글이 말없이 되살아난다.
// - dropped, withdrawn: 표시도 비운다. 먼저 rejected로 닫힌 줄이면 까닭만 바꾼다. 바꾸지 않으면 나중에 병합됐을 때 main에서 지울 것으로 세지 않는다.
export function closeEntries(db: Database, { noteIds, cause, now }: { noteIds: readonly string[]; cause: LearnCause; now: number }): string[] {
  if (cause === "rejected") return changed(db, `UPDATE learned_notes SET closed_at = ?, closed_cause = 'rejected' WHERE closed_at IS NULL AND merged_at IS NULL AND ${GIVEN}`, noteIds, now);
  if (cause === "replaced") return changed(db, `UPDATE learned_notes SET closed_at = ?, closed_cause = 'replaced' WHERE closed_at IS NULL AND ${GIVEN}`, noteIds, now);
  return changed(
    db,
    `UPDATE learned_notes SET closed_at = COALESCE(closed_at, ?), closed_cause = ?, replaces = NULL, replaces_digest = NULL WHERE (closed_at IS NULL OR closed_cause = 'rejected') AND ${GIVEN}`,
    noteIds,
    now,
    cause,
  );
}

export const clearMark = (db: Database, noteId: string): boolean => db.query("UPDATE learned_notes SET replaces = NULL, replaces_digest = NULL WHERE note_id = ? AND replaces IS NOT NULL").run(noteId).changes === 1;

export const mergeEntries = (db: Database, { noteIds, now }: { noteIds: readonly string[]; now: number }): string[] =>
  changed(db, `UPDATE learned_notes SET merged_at = ? WHERE closed_at IS NULL AND merged_at IS NULL AND ${GIVEN}`, noteIds, now);

// 근거가 된 말을 잊은 문장이 있는가. 취소는 세지 않는다.
export function anyForgotten(db: Database, noteIds: readonly string[], sessionForgotten: (sessionId: string) => boolean): boolean {
  const given = JSON.stringify(noteIds);
  if (db.query(`SELECT 1 AS x FROM learned_sources s JOIN inputs i ON i.request_id = s.request_id WHERE i.source_forgotten <> 0 AND s.${GIVEN} LIMIT 1`).get(given) !== null) return true;
  return (db.query(`SELECT DISTINCT session_id FROM learned_notes WHERE grade = 'arranged' AND ${GIVEN}`).all(given) as { session_id: string }[]).some((row) => sessionForgotten(row.session_id));
}
