// 배운 문장의 정리(learned/sweep.ts)를 실제 장부와 실제 파일로 본다: 무엇을 언제 지우는가, 끊긴 자리를 다음 정리가 잇는가, 모르면 남기는가.
import { expect, test } from "bun:test";
import { existsSync, readdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { LEARN_RETENTION_MS } from "../../../src/ledger/index.ts";
import { openLearnedFiles } from "../../../src/supervisor/learned/files.ts";
import { createLearnedSweep } from "../../../src/supervisor/learned/sweep.ts";
import { createFileResultBackend } from "../../../src/supervisor/scheduler/result-store-file.ts";
import { digest, id, must, NOW, open, ready, tempDir, tempPath } from "../../ledger/helpers.ts";
import { forget } from "../memos/memo-world.ts";
import { save, SENTENCE, talk } from "./learned-world.ts";

const SAVED_AT = NOW + 600_000;
// 대화의 마지막 말은 NOW에서 2분 뒤에 받았다.
const EXPIRY = NOW + 120_000 + LEARN_RETENTION_MS;
const NOTHING = { deleted: [], failed: [], held: [] };

function world() {
  const dir = tempDir();
  const state = { fail: "", unremovable: "", main: null as readonly string[] | null, edition: null as readonly string[] | null };
  const ledger = ready(open(tempPath(), { faults: { at: (point: string) => { if (point === state.fail) throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" }); } } }));
  const files = openLearnedFiles(dir, createFileResultBackend);
  const setOf = (ids: readonly string[] | null) => (ids === null ? null : new Set(ids));
  const sweep = createLearnedSweep({
    ledger,
    files: { ...files, remove: (noteId) => noteId !== state.unremovable && files.remove(noteId) },
    merged: { onMain: () => setOf(state.main), inEdition: () => setOf(state.edition) },
  });
  const t = talk(ledger);
  const entries = () => {
    const read = ledger.peekLearned({ now: SAVED_AT });
    if (!read.known) throw new Error(read.reason);
    return read.value.entries;
  };
  return {
    dir,
    state,
    ledger,
    files,
    sweep,
    talk: t,
    save: (over?: Parameters<typeof save>[3]) => save(ledger, files, t, over),
    names: () => readdirSync(join(dir, "learned")).sort(),
    rows: () => entries().map(({ noteId }) => noteId).sort(),
    entry: (noteId: string) => entries().find((each) => each.noteId === noteId),
  };
}
const sorted = (...ids: string[]) => [...ids].sort();

test("배운 문장이 없으면 폴더도 만들지 않고, 지우는 것도 실패도 없다", () => {
  const w = world();
  expect([w.sweep(SAVED_AT), w.sweep(EXPIRY * 2), existsSync(join(w.dir, "learned"))]).toEqual([NOTHING, NOTHING, false]);
});

test("취소하거나 잊은 말에서 배운 문장은 바로 닫힌 것이고 다음 정리에서 파일이 사라진다. 다른 말에서 배운 문장은 그대로다", () => {
  for (const how of ["cancel", "forget"] as const) {
    const w = world();
    const mark = { replaces: "runbooks/disk.md", replacesDigest: digest("옛 글") };
    const [gone, rejected, kept] = [w.save(mark), w.save(mark), w.save({ sources: [w.talk.words[1]!.owner] })];
    must(w.ledger.closeLearned({ noteIds: [rejected!], cause: "rejected", now: SAVED_AT }));
    expect(w.sweep(SAVED_AT)).toEqual({ ...NOTHING, deleted: [rejected!] });
    if (how === "cancel") must(w.ledger.cancelInput(w.talk.words[2]!.owner, SAVED_AT));
    else forget(w.ledger, w.talk.words[2]!.sourceRef, SAVED_AT);
    expect([w.entry(gone!)!.withdrawn, w.entry(kept!)!.withdrawn]).toEqual([true, false]);
    expect([how, w.sweep(SAVED_AT + 1), w.names()]).toEqual([how, { ...NOTHING, deleted: [gone!] }, [kept!]]);
    // 거둔 말의 표시가 남으면 그 말이 다른 글을 계속 가린다.
    for (const noteId of [gone!, rejected!]) expect(w.entry(noteId)).toMatchObject({ closedCause: "withdrawn", replaces: null, replacesDigest: null });
    expect(new TextDecoder().decode((w.files.read(kept!) as { bytes: Uint8Array }).bytes)).toBe(SENTENCE);
    expect([w.sweep(SAVED_AT + 2), w.entry(kept!)!.closedAt]).toEqual([NOTHING, null]);
  }
});

test("파일은 기한의 1밀리초 전까지 있고 정각의 정리에서 사라진다. 표시는 남는다", () => {
  const w = world();
  const mark = { replaces: "runbooks/disk.md", replacesDigest: digest("옛 글") };
  const noteId = w.save({ ...mark, now: NOW + 86_400_000 });
  expect([w.sweep(EXPIRY - 1), w.names()]).toEqual([NOTHING, [noteId]]);
  expect([w.sweep(EXPIRY), w.names(), w.entry(noteId)]).toEqual([{ ...NOTHING, deleted: [noteId] }, [], expect.objectContaining(mark)]);
});

test("차례의 어느 사이에서 끊겨도 다음 정리가 끝낸다", () => {
  const w = world();
  const [gone, old] = [w.save(), w.save({ sources: [w.talk.words[1]!.owner] })];
  must(w.ledger.closeLearned({ noteIds: [old!], cause: "dropped", now: SAVED_AT }));
  must(w.ledger.cancelInput(w.talk.words[2]!.owner, SAVED_AT));
  const at = SAVED_AT + LEARN_RETENTION_MS;
  w.state.main = [];
  // 장부에 닫지 못하면 파일을 지우지 않는다.
  w.state.fail = "learned_close:before_commit";
  expect([w.sweep(at), w.names(), w.entry(gone!)!.closedAt]).toEqual(["ledger", sorted(gone!, old!), null]);
  // 닫은 뒤 파일을 지우지 못하면 줄이 남는다.
  w.state.fail = "";
  w.state.unremovable = old!;
  expect([w.sweep(at), w.names(), w.rows()]).toEqual([{ ...NOTHING, deleted: [gone!], failed: [old!] }, [old!], sorted(gone!, old!)]);
  // 파일을 지운 뒤 줄을 지우지 못한다.
  w.state.unremovable = "";
  w.state.fail = "learned_erase:before_commit";
  expect([w.sweep(at), w.names(), w.rows()]).toEqual([{ ...NOTHING, failed: [old!] }, [], sorted(gone!, old!)]);
  w.state.fail = "";
  expect([w.sweep(at), w.rows(), w.ledger.health()]).toEqual([{ ...NOTHING, deleted: [old!] }, [gone!], { writable: true }]);
});

test("파일만 쓰고 끊긴 문장은 지운다. 장부를 읽지 못하면 줄 없는 파일인지 모르므로 지우지 않는다", () => {
  const w = world();
  const kept = w.save();
  const orphan = id();
  expect(w.files.put(orphan, new TextEncoder().encode(SENTENCE))).toBe(true);
  w.state.fail = "read";
  expect([w.sweep(SAVED_AT), w.names()]).toEqual(["ledger", sorted(kept, orphan)]);
  w.state.fail = "";
  expect([w.sweep(SAVED_AT), w.names()]).toEqual([{ ...NOTHING, deleted: [orphan] }, [kept]]);
});

test("결과 볼륨을 읽지 못하면 지울 때가 된 줄도 남기고, 다시 읽히면 이어서 지운다", () => {
  const w = world();
  const noteId = w.save();
  must(w.ledger.closeLearned({ noteIds: [noteId], cause: "dropped", now: SAVED_AT }));
  w.state.main = [];
  const away = `${w.dir}-away`;
  renameSync(w.dir, away);
  expect([w.sweep(EXPIRY * 2), w.rows()]).toEqual(["store", [noteId]]);
  renameSync(away, w.dir);
  expect([w.sweep(EXPIRY * 2), w.names(), w.rows()]).toEqual([{ ...NOTHING, deleted: [noteId] }, [], []]);
});

test("글 없는 번호는 닫힌 때부터 30일, main에 있는 동안, 표시가 남은 동안 둔다. main을 모르면 지우지 않는다", () => {
  const w = world();
  const mark = { replaces: "runbooks/disk.md", replacesDigest: digest("옛 글") };
  const [plain, marked] = [w.save(), w.save(mark)];
  must(w.ledger.closeLearned({ noteIds: [plain!], cause: "dropped", now: SAVED_AT }));
  const due = SAVED_AT + LEARN_RETENTION_MS;
  w.state.main = [];
  w.sweep(due - 1);
  expect(w.rows()).toEqual(sorted(plain!, marked!));
  for (const main of [null, [plain!]]) {
    w.state.main = main;
    expect([w.sweep(due * 2), w.rows()]).toEqual([NOTHING, sorted(plain!, marked!)]);
  }
  w.state.main = [];
  expect([w.sweep(due), w.rows()]).toEqual([{ ...NOTHING, deleted: [plain!] }, [marked!]]);
  must(w.ledger.unmarkLearned({ noteId: marked! }));
  expect([w.sweep(due * 2), w.rows()]).toEqual([{ ...NOTHING, deleted: [marked!] }, []]);
});

test("병합된 문장의 파일은 기한이 지나도 지금 세션의 판에 들 때까지 두고, 관리자가 main에서 지우면 줄까지 지운다", () => {
  const w = world();
  const [shown, dropped] = [w.save(), w.save()];
  must(w.ledger.mergeLearned({ noteIds: [shown!, dropped!], now: SAVED_AT }));
  expect([w.sweep(EXPIRY * 2), w.names()]).toEqual([NOTHING, sorted(shown!, dropped!)]);
  w.state.edition = [shown!];
  w.state.main = [shown!, dropped!];
  expect([w.sweep(SAVED_AT), w.names(), w.rows()]).toEqual([{ ...NOTHING, deleted: [shown!] }, [dropped!], sorted(shown!, dropped!)]);
  w.state.main = [shown!];
  expect([w.sweep(SAVED_AT), w.names(), w.rows()]).toEqual([{ ...NOTHING, deleted: [dropped!] }, [], [shown!]]);
});

test("기다리는 문장의 파일이 사라졌으면 사람이 볼 것으로 남긴다", () => {
  const w = world();
  const noteId = w.save();
  expect(w.files.remove(noteId)).toBe(true);
  expect([w.sweep(SAVED_AT), w.rows()]).toEqual([{ ...NOTHING, held: [noteId] }, [noteId]]);
});
