// 판 22(0022-learned-notes, 배운 문장의 색인)의 표와 함수: 이관, 기한, 수의 상한, 바로잡기, 거둔 말, 되살린 장부의 표식, 실패.
// 파일까지 지우는 흐름은 test/supervisor/learned/sweep.test.ts가 본다.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { copyFileSync } from "node:fs";
import { join } from "node:path";
import { LEARN_PER_INPUT, LEARN_RETENTION_MS, LEARN_WAITING_MAX, type LearnedRecordInput, type Ledger, loadMigrations, openLedger, stateOf } from "../../src/ledger/index.ts";
import { createFileResultBackend } from "../../src/supervisor/scheduler/result-store-file.ts";
import { rowOf } from "../supervisor/learned/learned-world.ts";
import { ask, DAY, diagnosis, forget } from "../supervisor/memos/memo-world.ts";
import { beginSession, clock, digest, id, must, NOW, open, ready, tempDir, tempPath } from "./helpers.ts";

const VERSION = loadMigrations().findIndex((m) => m.name === "0022-learned-notes.sql") + 1;
const BEFORE = () => loadMigrations().slice(0, VERSION - 1);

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

// 한 대화에 관리자의 말 셋. 1분 간격으로 받았고 모두 그 대화에 들어갔다.
function talk(options: Parameters<typeof open>[1] = {}) {
  const path = tempPath();
  const ledger = ready(open(path, options));
  const words = [0, 1, 2].map((minute) => ask(ledger, NOW + minute * 60_000));
  const { sessionId, ...run } = beginSession(ledger);
  must(ledger.setProcessedSeq({ sessionId, processedSeq: 3 }));
  return { path, ledger, words, sessionId, run };
}
type Talk = ReturnType<typeof talk>;
const LATER = NOW + 600_000;
function note({ words, sessionId }: Pick<Talk, "words" | "sessionId">, over: Partial<LearnedRecordInput> = {}): LearnedRecordInput {
  return { noteId: id(), kind: "rule", grade: "said", sessionId, requestId: over.sources?.[0] ?? words[2]!.owner, sources: [words[2]!.owner], replaces: null, replacesDigest: null, replacing: null, now: LATER, ...over };
}
const entries = (ledger: Ledger) => {
  const read = ledger.peekLearned({ now: LATER });
  if (!read.known) throw new Error(read.reason);
  return read.value.entries;
};
const entry = (ledger: Ledger, noteId: string) => entries(ledger).find((each) => each.noteId === noteId)!;
const goneOf = (ledger: Ledger, ...noteIds: string[]) => {
  const read = ledger.peekLearnedGone({ noteIds });
  return read.known ? noteIds.filter((noteId) => read.value.includes(noteId)) : read;
};
const learn = (ledger: Ledger, input: LearnedRecordInput) => (expect(ledger.recordLearned(input)).toEqual({ ok: true, outcome: "recorded" }), input.noteId);
const cancel = (ledger: Ledger, owner: string) => must(ledger.cancelInput(owner, LATER));

test("기한은 배운 때가 아니라 근거가 된 가장 이른 말을 받은 때부터 30일이고, 그 정각부터 지난 것이다", () => {
  expect([LEARN_RETENTION_MS, LEARN_WAITING_MAX, LEARN_PER_INPUT]).toEqual([30 * DAY, 20, 3]);
  const t = talk();
  const noteId = learn(t.ledger, note(t, { sources: [t.words[2]!.owner, t.words[0]!.owner], now: NOW + 5 * DAY }));
  const made = entry(t.ledger, noteId);
  expect([made.saidAt, made.learnedAt, made.expiresAt]).toEqual([NOW, NOW + 5 * DAY, NOW + 30 * DAY]);
  expect([stateOf(made, NOW + 30 * DAY - 1), stateOf(made, NOW + 30 * DAY)]).toEqual(["waiting", "expired"]);
  // 병합된 줄은 기한을 보지 않는다.
  expect(t.ledger.mergeLearned({ noteIds: [noteId, id()], now: NOW + 31 * DAY })).toEqual({ ok: true, merged: [noteId] });
  expect(stateOf(entry(t.ledger, noteId), NOW + 90 * DAY)).toBe("merged");
});

test("표에는 글이나 글의 지문을 둘 칸이 없다", () => {
  const { path, ledger } = talk();
  ledger.close();
  const columns = (table: string) => (all(path, `SELECT name FROM pragma_table_info('${table}')`) as { name: string }[]).map(({ name }) => name);
  expect([columns("learned_notes"), columns("learned_sources")]).toEqual([
    ["note_id", "kind", "grade", "session_id", "said_at", "learned_at", "expires_at", "replaces", "replaces_digest", "merged_at", "closed_at", "closed_cause"],
    ["note_id", "request_id"],
  ]);
});

test("말 하나에서 셋까지고 닫힌 줄도 센다", () => {
  const t = talk();
  const first = learn(t.ledger, note(t, { requestId: t.words[2]!.owner, sources: [t.words[1]!.owner, t.words[2]!.owner] }));
  learn(t.ledger, note(t));
  learn(t.ledger, note(t));
  expect(t.ledger.closeLearned({ noteIds: [first], cause: "dropped", now: LATER })).toEqual({ ok: true, closed: [first] });
  expect(t.ledger.recordLearned(note(t))).toEqual({ ok: true, outcome: "too_many" });
  expect(t.ledger.recordLearned(note(t, { sources: [t.words[1]!.owner] }))).toEqual({ ok: true, outcome: "recorded" });
});

test("병합을 기다리는 줄이 스물이면 더 받지 않고, 바로잡기는 옛 줄의 자리를 쓴다. 가득 차 거절할 때 옛 문장은 그대로다", () => {
  const t = talk();
  const more = Array.from({ length: LEARN_WAITING_MAX + 1 }, (_, n) => ask(t.ledger, NOW + 300_000 + n));
  must(t.ledger.setProcessedSeq({ sessionId: t.sessionId, processedSeq: 3 + more.length }));
  const from = (at: number, over: Partial<LearnedRecordInput> = {}) => note(t, { sources: [more[at]!.owner], ...over });
  const kept = Array.from({ length: LEARN_WAITING_MAX }, (_, n) => learn(t.ledger, from(n)));
  expect(t.ledger.recordLearned(from(20))).toEqual({ ok: true, outcome: "full" });
  const fixed = learn(t.ledger, from(20, { replacing: kept[0]! }));
  expect([rowOf(t.ledger, kept[0]!), stateOf(entry(t.ledger, fixed), LATER)]).toEqual([expect.objectContaining({ closedCause: "replaced" }), "waiting"]);
  expect(t.ledger.recordLearned(from(19))).toEqual({ ok: true, outcome: "full" });
  expect(entries(t.ledger).filter((each) => stateOf(each, LATER) === "waiting").length).toBe(LEARN_WAITING_MAX);
});

test("옛 줄의 표시는 바로잡은 새 줄이 이어받는다. 이미 닫혔거나 병합된 줄을 닫으며 바로잡지는 못하고, 그때 새 줄도 없다", () => {
  const t = talk();
  const mark = { replaces: "runbooks/disk.md", replacesDigest: digest("옛 글") };
  const old = learn(t.ledger, note(t, mark));
  const next = learn(t.ledger, note(t, { replaces: old, replacing: old }));
  expect([rowOf(t.ledger, old), entry(t.ledger, next)]).toMatchObject([{ closedCause: "replaced", replaces: null, replacesDigest: null }, mark]);
  must(t.ledger.mergeLearned({ noteIds: [next], now: LATER }));
  for (const replacing of [old, next, id()]) expect(t.ledger.recordLearned(note(t, { replacing }))).toEqual({ ok: false, reason: "reference_mismatch" });
  expect(entries(t.ledger).map(({ noteId }) => noteId)).toEqual([next]);
});

test("정리한 말은 다른 글을 바로잡지 못하고, 지문 없는 경로는 받지 않는다", () => {
  const t = talk();
  const path = { replaces: "runbooks/disk.md", replacesDigest: digest("옛 글") };
  for (const bad of [{ grade: "arranged", ...path }, { grade: "arranged", replacing: id() }, { replaces: path.replaces }, { replaces: id(), replacesDigest: path.replacesDigest }] as Partial<LearnedRecordInput>[])
    expect(() => t.ledger.recordLearned(note(t, bad))).toThrow(/replacesDigest|grade/);
  expect(entries(t.ledger)).toEqual([]);
});

test("PR을 병합 없이 닫은 문장은 표시를 남기고, 나중에 빼거나 거두면 표시까지 비운다. 병합된 것을 본 줄은 닫지 않는다", () => {
  const t = talk();
  const mark = { replaces: "runbooks/disk.md", replacesDigest: digest("옛 글") };
  const [a, b] = [learn(t.ledger, note(t, mark)), learn(t.ledger, note(t))];
  must(t.ledger.mergeLearned({ noteIds: [b!], now: LATER }));
  const reject = () => t.ledger.closeLearned({ noteIds: [a!, b!, id()], cause: "rejected", now: LATER });
  expect([reject(), reject()]).toEqual([{ ok: true, closed: [a!] }, { ok: true, closed: [] }]);
  expect(entry(t.ledger, a!)).toMatchObject({ closedCause: "rejected", ...mark });
  expect(t.ledger.closeLearned({ noteIds: [a!], cause: "dropped", now: LATER + 1 })).toEqual({ ok: true, closed: [a!] });
  expect(rowOf(t.ledger, a!)).toEqual({ closedCause: "dropped", closedAt: LATER, replaces: null, replacesDigest: null });
  expect(reject()).toEqual({ ok: true, closed: [] });
});

test("취소하거나 잊은 말의 문장만 거둔 것이 된다. 정리한 말은 같은 대화의 다른 말을 잊어도 거둔 것이고, 다른 대화의 말은 상관없다", () => {
  const t = talk();
  const [said, both, arranged] = [note(t), note(t, { sources: [t.words[2]!.owner, t.words[1]!.owner] }), note(t, { grade: "arranged" })].map((each) => learn(t.ledger, each));
  const all3 = [said!, both!, arranged!];
  const gone = () => all3.map((noteId) => (goneOf(t.ledger, noteId) as string[]).length === 1);
  const forgotten = () => [said, both, arranged].map((noteId) => t.ledger.peekLearnedForgotten({ noteIds: [noteId!] }));
  const yes = { known: true, value: true } as const;
  const no = { known: true, value: false } as const;
  const other = ask(t.ledger, LATER);
  const next = beginSession(t.ledger, { now: LATER, previous: { runId: t.run.runId, runGeneration: t.run.runGeneration } });
  must(t.ledger.setProcessedSeq({ sessionId: next.sessionId, processedSeq: 4 }));
  forget(t.ledger, other.sourceRef);
  expect([gone(), forgotten()]).toEqual([[false, false, false], [no, no, no]]);
  // 취소는 거둔 것이지만 잊은 것은 아니다.
  cancel(t.ledger, t.words[1]!.owner);
  expect([gone(), forgotten()]).toEqual([[false, true, false], [no, no, no]]);
  forget(t.ledger, t.words[0]!.sourceRef);
  expect([gone(), forgotten()]).toEqual([[false, true, true], [no, no, yes]]);
  expect(t.ledger.peekLearnedCounts({ now: LATER })).toMatchObject({ value: { waiting: 1, merged: 0, saved: 3 } });
  forget(t.ledger, t.words[2]!.sourceRef);
  expect([gone(), forgotten()]).toEqual([[true, true, true], [yes, yes, yes]]);
});

test("닫힌 번호와 거둔 말의 번호는 줄이 남아 가릴 것으로 답한다. 내주는 목록에는 쓸 수 있는 줄과 표시가 남은 줄만 있다", () => {
  const t = talk();
  const mark = { replaces: "runbooks/disk.md", replacesDigest: digest("옛 글") };
  const on = (word: number, over: Partial<LearnedRecordInput> = {}) => learn(t.ledger, note(t, { sources: [t.words[word]!.owner], ...over }));
  const close = (cause: "dropped" | "rejected", ...noteIds: string[]) => must(t.ledger.closeLearned({ noteIds, cause, now: LATER }));
  const [waiting, merged, dropped] = [on(0), on(0), on(0)];
  const [rejected, disputed, cancelled] = [on(1), on(1, mark), on(2)];
  const next = on(2, { replacing: cancelled });
  must(t.ledger.mergeLearned({ noteIds: [merged, dropped], now: LATER }));
  close("rejected", rejected, disputed);
  const everyone = [waiting, merged, dropped, rejected, disputed, cancelled, next];
  const listed = () => entries(t.ledger).map(({ noteId }) => noteId).sort();
  expect([goneOf(t.ledger, ...everyone, id()), listed()]).toEqual([[cancelled], [waiting, merged, dropped, disputed, next].sort()]);
  // 관리자가 main에서 지운 병합된 줄. 옛 PR이나 옛 판에서 그 번호가 다시 보여도 열리지 않는다.
  close("dropped", dropped);
  expect([t.ledger.mergeLearned({ noteIds: [dropped], now: LATER + 1 }), goneOf(t.ledger, ...everyone)]).toEqual([{ ok: true, merged: [] }, [dropped, cancelled]]);
  cancel(t.ledger, t.words[2]!.owner);
  expect([goneOf(t.ledger, ...everyone), listed(), t.ledger.peekLearnedUnclosed()]).toEqual([[dropped, cancelled, next], [waiting, merged, disputed].sort(), { known: true, value: [next] }]);
  // 기한이 지난 줄은 가리지 않는다: 늦은 병합이 이긴다.
  const late = t.ledger.peekLearned({ now: NOW + 40 * DAY });
  expect([late.known && late.value.entries.map(({ noteId }) => noteId).sort(), goneOf(t.ledger, waiting)]).toEqual([[merged, disputed].sort(), []]);
});

test("수는 지금 쓰는 줄과 지금까지의 일을 따로 센다. 거둔 말과 기한이 지난 줄은 쓰는 줄이 아니고, 닫힌 줄도 저장, 바로잡음, 병합에는 남는다", () => {
  const t = talk();
  const on = (word: number, over: Partial<LearnedRecordInput> = {}) => learn(t.ledger, note(t, { sources: [t.words[word]!.owner], ...over }));
  const counts = (now = LATER) => {
    const read = t.ledger.peekLearnedCounts({ now });
    if (!read.known) throw new Error(read.reason);
    return read.value;
  };
  expect(counts()).toEqual({ waiting: 0, merged: 0, saved: 0, corrected: 0, recorrected: 0, dropped: 0, mergedEver: 0 });
  // 첫째 말의 셋 가운데 하나는 병합되고, 하나는 그것을 바로잡는다.
  const [, merged] = [on(0), on(0)];
  const onMerged = on(0, { replaces: merged });
  // 둘째 말은 나중에 거둔다. 그 말의 하나는 병합됐다.
  const [, cancelled] = [on(1), on(1)];
  // 셋째 말: 병합됐다가 main에서 지운 것, 지식 글을 바로잡은 것, 그것을 병합 전에 다시 바로잡은 것.
  const gone = on(2);
  const old = on(2, { replaces: "runbooks/disk.md", replacesDigest: digest("옛 글") });
  const next = on(2, { replacing: old });
  must(t.ledger.mergeLearned({ noteIds: [merged, cancelled, gone], now: LATER }));
  must(t.ledger.closeLearned({ noteIds: [gone], cause: "dropped", now: LATER }));
  const ever = { saved: 8, corrected: 3, recorrected: 2, dropped: 1, mergedEver: 3 };
  expect(counts()).toEqual({ waiting: 4, merged: 2, ...ever });
  cancel(t.ledger, t.words[1]!.owner);
  expect(counts()).toEqual({ waiting: 3, merged: 1, ...ever });
  // 첫째 말의 기한 정각.
  expect(counts(NOW + 30 * DAY)).toEqual({ waiting: 1, merged: 1, ...ever });
  // 표시를 비우면 그 흔적만큼 줄고, 기다리던 문장을 바로잡은 것은 옛 줄에 남는다.
  must(t.ledger.unmarkLearned({ noteId: onMerged }));
  must(t.ledger.closeLearned({ noteIds: [next], cause: "dropped", now: LATER }));
  expect(counts()).toEqual({ waiting: 2, merged: 1, ...ever, corrected: 1, recorrected: 1, dropped: 2 });
});

test("바로잡혀 이미 닫힌 줄이 섞여도 같은 부름의 다른 줄은 닫힌다", () => {
  const t = talk();
  const old = learn(t.ledger, note(t));
  const next = learn(t.ledger, note(t, { replacing: old }));
  const other = learn(t.ledger, note(t));
  for (const cause of ["withdrawn", "dropped"] as const) expect(t.ledger.closeLearned({ noteIds: [old, next, other], cause, now: LATER })).toEqual({ ok: true, closed: cause === "withdrawn" ? [next, other].sort() : [] });
  expect([old, next, other].map((noteId) => rowOf(t.ledger, noteId)?.closedCause)).toEqual(["replaced", "withdrawn", "withdrawn"]);
});

test("근거는 하나에서 셋이고 모두 그 대화의 관리자 말이며 지금 말이 그 가운데 가장 나중이어야 한다. 부르는 쪽의 차례와 상관없이 첫째가 지금 말로 읽힌다", () => {
  const t = talk();
  const [first, second, third] = t.words.map(({ owner }) => owner) as [string, string, string];
  const waiting = ask(t.ledger, LATER).owner;
  const withdrawn = { ok: true, outcome: "withdrawn" } as const;
  for (const bad of [
    { requestId: third, sources: [] },
    { requestId: third, sources: [second] },
    { requestId: second, sources: [third, second] },
    { requestId: third, sources: [third, third] },
    { requestId: third, sources: [third, id()] },
    // 아직 그 대화에 들어가지 않은 말.
    { requestId: waiting, sources: [waiting, third] },
    { sessionId: id() },
  ]) expect([bad, t.ledger.recordLearned(note(t, bad))]).toEqual([bad, withdrawn]);
  const noteId = learn(t.ledger, note(t, { requestId: third, sources: [first, third, second] }));
  expect(entry(t.ledger, noteId).sources).toEqual([third, second, first]);
  must(t.ledger.setProcessedSeq({ sessionId: t.sessionId, processedSeq: 4 }));
  expect(t.ledger.recordLearned(note(t, { requestId: waiting, sources: [waiting, third, second, first] }))).toEqual(withdrawn);
  const next = beginSession(t.ledger, { now: LATER, previous: { runId: t.run.runId, runGeneration: t.run.runGeneration } });
  expect(t.ledger.recordLearned(note(t, { sessionId: next.sessionId }))).toEqual(withdrawn);
});

test("거둔 말은 근거로 적지 못한다: 원문을 읽는 사이에 온 취소와 잊기", () => {
  const t = talk();
  cancel(t.ledger, t.words[1]!.owner);
  forget(t.ledger, t.words[0]!.sourceRef);
  const withdrawn = { ok: true, outcome: "withdrawn" } as const;
  expect(t.ledger.recordLearned(note(t, { sources: [t.words[2]!.owner, t.words[1]!.owner] }))).toEqual(withdrawn);
  expect(t.ledger.recordLearned(note(t, { sources: [t.words[0]!.owner] }))).toEqual(withdrawn);
  expect(t.ledger.recordLearned(note(t, { grade: "arranged" }))).toEqual(withdrawn);
  expect(t.ledger.recordLearned(note(t))).toEqual({ ok: true, outcome: "recorded" });
});

test("근거로 삼을 말은 같은 대화의 지금 말과 바로 앞 관리자 말 둘까지다. 경보, 취소, 잊음, 만료와 다른 대화의 말은 빠진다", () => {
  const t = talk();
  const words = (requestId: string, over: { sessionId?: string; now?: number } = {}) => t.ledger.peekLearnWords({ sessionId: t.sessionId, requestId, now: LATER, ...over });
  const of = (...at: number[]) => ({ known: true as const, value: at.map((n) => ({ requestId: t.words[n]!.owner, receivedAt: NOW + n * 60_000 })) });
  const none = { known: true, value: null } as const;
  expect([words(t.words[2]!.owner), words(t.words[1]!.owner)]).toEqual([of(2, 1, 0), of(1, 0)]);
  const jobId = id();
  must(t.ledger.applyFrontDoorInput({ sender: "front-door", jobId, requestDigest: digest(jobId), stopGeneration: 0, source: "alert", sourceRef: { ref: `source-store/${id()}`, digest: digest("source"), expiresAt: LATER + DAY }, now: LATER }));
  const fourth = ask(t.ledger, LATER);
  // 아직 그 대화에 들어갔다는 영수증이 없는 말은 지금 말이 될 수 없다.
  expect(words(fourth.owner)).toEqual(none);
  must(t.ledger.setProcessedSeq({ sessionId: t.sessionId, processedSeq: 5 }));
  cancel(t.ledger, t.words[1]!.owner);
  expect(words(fourth.owner)).toEqual({ known: true, value: [{ requestId: fourth.owner, receivedAt: LATER }, ...of(2, 0).value] });
  forget(t.ledger, t.words[2]!.sourceRef);
  for (const gone of [jobId, t.words[1]!.owner, t.words[2]!.owner, id()]) expect(words(gone)).toEqual(none);
  expect([words(fourth.owner, { sessionId: id() }), words(t.words[0]!.owner, { now: NOW + 7 * DAY })]).toEqual([none, none]);
  const next = beginSession(t.ledger, { now: LATER, previous: { runId: t.run.runId, runGeneration: t.run.runGeneration } });
  const fifth = ask(t.ledger, LATER);
  must(t.ledger.setProcessedSeq({ sessionId: next.sessionId, processedSeq: 6 }));
  expect(words(fifth.owner, { sessionId: next.sessionId })).toEqual({ known: true, value: [{ requestId: fifth.owner, receivedAt: LATER }] });
});

test("이 층의 읽기와 쓰기가 실패해도 장부는 고장으로 표시되지 않고 다른 쓰기가 이어진다", () => {
  let fail = "";
  const t = talk({ faults: { at: (point: string) => { if (point === fail) throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" }); } } });
  const noteId = learn(t.ledger, note(t));
  const refused = { ok: false, reason: "ledger_unwritable" } as const;
  for (const [point, call] of [
    ["learned_record", () => t.ledger.recordLearned(note(t))],
    ["learned_close", () => t.ledger.closeLearned({ noteIds: [noteId], cause: "withdrawn", now: LATER })],
    ["learned_unmark", () => t.ledger.unmarkLearned({ noteId })],
    ["learned_merge", () => t.ledger.mergeLearned({ noteIds: [noteId], now: LATER })],
  ] as const) {
    fail = `${point}:before_commit`;
    expect([point, call(), t.ledger.health()]).toEqual([point, refused, { writable: true }]);
  }
  fail = "read";
  for (const read of [t.ledger.peekLearned({ now: LATER }), t.ledger.peekLearnWords({ sessionId: t.sessionId, requestId: t.words[2]!.owner, now: LATER }), t.ledger.peekLearnedForgotten({ noteIds: [noteId] }), t.ledger.peekLearnedGone({ noteIds: [noteId] }), t.ledger.peekLearnedUnclosed(), t.ledger.peekLearnedCounts({ now: LATER })]) expect(read).toEqual({ known: false, reason: "io" });
  fail = "";
  expect([t.ledger.health(), entries(t.ledger).map((each) => [each.noteId, stateOf(each, LATER)])]).toEqual([{ writable: true }, [[noteId, "waiting"]]]);
  ask(t.ledger, LATER);
  const inputs = t.ledger.listInputs();
  expect(inputs.known && inputs.value.map(({ seq }) => seq)).toEqual([1, 2, 3, 4]);
});

test("장부의 표식은 다시 열어도 같고, 사본에서 되살린 장부와 새 장부에서는 다르다. 대조가 끝나기 전에는 저장하지 않는다", () => {
  const t = talk();
  const noteId = learn(t.ledger, note(t));
  const markOf = (ledger: Ledger) => {
    const read = ledger.peekLearned({ now: LATER });
    return read.known ? [read.value.ledger, read.value.held] : [];
  };
  const [mark, held] = markOf(t.ledger);
  expect([mark, held]).toEqual([expect.stringMatching(/^[0-9a-f]{64}$/), false]);
  const copy = join(tempDir(), "copy.db");
  const made = must(t.ledger.createSnapshot({ path: copy, maxBytes: 64 * 1024 * 1024 }));
  expect(markOf(t.ledger)).toEqual([mark, false]);
  t.ledger.close();
  const again = open(t.path);
  expect(markOf(again)).toEqual([mark, false]);
  const restored = open(copy);
  const [other, waiting] = markOf(restored);
  expect([other === mark, waiting, entries(restored).map((each) => each.noteId)]).toEqual([false, true, [noteId]]);
  expect(restored.recordLearned(note(t))).toEqual({ ok: false, reason: "snapshot_hold" });
  // 같은 사본을 한 번 더 되살린다. 첫째가 그 뒤에 배운 문장을 둘째가 모르므로 표식이 갈려야 한다.
  restored.close();
  const twice = join(tempDir(), "again.db");
  copyFileSync(copy, twice);
  const marks = [[copy, LATER], [twice, LATER + DAY]].map(([path, now]) => {
    const each = open(path as string);
    must(each.confirmSnapshotReconciled({ snapshotId: made.snapshotId, now: now as number }));
    const [name, hold] = markOf(each);
    expect(hold).toBe(false);
    each.close();
    expect(markOf(open(path as string))).toEqual([name, false]);
    return name;
  });
  expect(new Set([mark, other, ...marks, markOf(talk().ledger)[0]]).size).toBe(5);
});

test("표가 막는 것: 취소했거나 잊은 말의 근거, 늘어난 기한, 다시 열기, 더 약한 까닭으로 바꾸기", () => {
  const t = talk();
  const [live, closed] = [learn(t.ledger, note(t)), learn(t.ledger, note(t))];
  must(t.ledger.closeLearned({ noteIds: [closed!], cause: "withdrawn", now: LATER }));
  cancel(t.ledger, t.words[0]!.owner);
  forget(t.ledger, t.words[1]!.sourceRef);
  t.ledger.close();
  using(t.path, (db) => {
    db.run("DROP TRIGGER learned_sources_fixed");
    for (const word of [t.words[0]!, t.words[1]!]) expect(() => db.query("INSERT INTO learned_sources VALUES (?, ?)").run(live!, word.owner)).toThrow("learned_note_unproven");
    for (const set of ["said_at = said_at + 1, expires_at = expires_at + 1", "session_id = 'x'", "grade = 'arranged'", "replaces = 'INDEX.md'"]) expect(() => db.query(`UPDATE learned_notes SET ${set} WHERE note_id = ?`).run(live!), set).toThrow("learned_note_fixed");
    for (const set of ["closed_at = NULL, closed_cause = NULL", "closed_cause = 'rejected'"]) expect(() => db.query(`UPDATE learned_notes SET ${set} WHERE note_id = ?`).run(closed!), set).toThrow("learned_note_fixed");
    expect(() => db.query("UPDATE learned_notes SET expires_at = expires_at + 1 WHERE note_id = ?").run(live!)).toThrow();
  });
});

test("이관: 커밋 전에 끊기면 앞 판 그대로라 앞 판의 코드로도 열린다. 다시 올리면 기존 줄과 정의는 그대로이고 새 표는 비어 있다. 그 뒤 앞 판의 코드로는 다시 열지 못한다(too_new)", () => {
  const t = talk({ migrations: BEFORE() });
  // 표가 없는 장부는 배운 문장이 없는 장부로 읽히고, 새로 저장하지 않는다.
  expect([entries(t.ledger), t.ledger.recordLearned(note(t)), t.ledger.closeLearned({ noteIds: [id()], cause: "dropped", now: LATER }), t.ledger.health()]).toEqual([[], { ok: false, reason: "invariant_violation" }, { ok: true, closed: [] }, { writable: true }]);
  // 옛 표를 빈 것끼리 견주지 않게 메모까지 있는 장부를 올린다.
  const store = createFileResultBackend({ dir: tempDir(), maxRecordBytes: 32_768 });
  if (store.status !== "ok") throw new Error(store.reason);
  const run = diagnosis(t.ledger, store.backend, { ...t.words[2]!, sessionId: t.sessionId, now: LATER });
  run.report();
  run.finish();
  expect(t.ledger.recordMemo({ runId: run.runId, memoDigest: digest("memo"), size: 4, max: 1, now: LATER })).toEqual({ ok: true, outcome: "recorded" });
  t.ledger.close();
  const tables = (all(t.path, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'ledger_migrations' ORDER BY name") as { name: string }[]).map(({ name }) => name);
  const rows = () => tables.map((table) => all(t.path, `SELECT * FROM ${table} ORDER BY 1`));
  const objects = () => new Map((all(t.path, "SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL") as { name: string; sql: string }[]).map((each) => [each.name, each.sql]));
  const [before, previous] = [rows(), objects()];
  // 뒤의 판이 더하는 표가 아래 목록에 섞이지 않게 이 판까지만 올린다.
  const migrations = loadMigrations().slice(0, VERSION);
  const faults = { at: (point: string) => { if (point === `migration:${VERSION}`) throw new Error("주입한 실패"); } };
  expect(openLedger(t.path, { clock, mode: "reopen", migrations, faults })).toMatchObject({ ok: false, reason: "migration_failed" });
  expect([objects(), rows()]).toEqual([previous, before]);
  open(t.path, { migrations: BEFORE() }).close();
  const upgraded = openLedger(t.path, { clock, mode: "reopen", migrations });
  expect(upgraded).toMatchObject({ ok: true, migrated: { from: VERSION - 1, to: VERSION } });
  if (upgraded.ok) upgraded.ledger.close();
  const current = objects();
  expect([rows(), [...previous].filter(([name, sql]) => current.get(name) !== sql), all(t.path, "SELECT * FROM learned_notes"), all(t.path, "SELECT * FROM learned_sources")]).toEqual([before, [], [], []]);
  expect([...current.keys()].filter((name) => !previous.has(name)).sort()).toEqual(
    ["learned_notes", "learned_notes_born_open", "learned_notes_expiry", "learned_notes_fixed", "learned_sources", "learned_sources_born_live", "learned_sources_fixed", "learned_sources_request"],
  );
  expect([all(t.path, "PRAGMA integrity_check"), all(t.path, "PRAGMA foreign_key_check")]).toEqual([[{ integrity_check: "ok" }], []]);
  expect(openLedger(t.path, { clock, mode: "reopen", migrations: BEFORE() })).toMatchObject({ ok: false, reason: "too_new" });
});
