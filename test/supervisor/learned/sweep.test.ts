// 배운 문장의 정리(learned/sweep.ts)를 실제 장부와 실제 파일로 본다: 무엇을 언제 닫고 지우는가, 끊긴 자리를 다음 정리가 잇는가, 모르면 남기는가, 번호가 남는가.
import { expect, test } from "bun:test";
import { existsSync, readdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { LEARN_RETENTION_MS, type Ledger } from "../../../src/ledger/index.ts";
import { openLearnedFiles } from "../../../src/supervisor/learned/files.ts";
import { createLearnedSweep } from "../../../src/supervisor/learned/sweep.ts";
import { createFileResultBackend } from "../../../src/supervisor/scheduler/result-store-file.ts";
import { digest, id, must, NOW, open, ready, tempDir, tempPath } from "../../ledger/helpers.ts";
import { forget } from "../memos/memo-world.ts";
import { rowOf, save, SENTENCE, talk } from "./learned-world.ts";

const SAVED_AT = NOW + 600_000;
// 대화의 마지막 말은 NOW에서 2분 뒤에 받았다.
const EXPIRY = NOW + 120_000 + LEARN_RETENTION_MS;
const NOTHING = { deleted: [], failed: [], held: [] };

function world() {
  const dir = tempDir();
  const state = { fail: "", unremovable: "", unreadable: "", edition: null as readonly string[] | null };
  const ledger = ready(open(tempPath(), { faults: { at: (point: string) => { if (point === state.fail) throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" }); } } }));
  const files = openLearnedFiles(dir, createFileResultBackend);
  const sweepOf = (of: Ledger) =>
    createLearnedSweep({
      ledger: of,
      files: { ...files, remove: (noteId) => noteId !== state.unremovable && files.remove(noteId), read: (noteId) => (noteId === state.unreadable ? { status: "unknown" } : files.read(noteId)) },
      merged: { inEdition: () => (state.edition === null ? null : new Set(state.edition)) },
    });
  const t = talk(ledger);
  return {
    dir,
    state,
    ledger,
    files,
    sweep: sweepOf(ledger),
    sweepOf,
    talk: t,
    save: (over?: Parameters<typeof save>[3]) => save(ledger, files, t, over),
    names: () => readdirSync(join(dir, "learned")).sort(),
    row: (noteId: string) => rowOf(ledger, noteId),
    // 가려야 한다고 답하는 번호.
    gone: (...noteIds: string[]) => {
      const read = ledger.peekLearnedGone({ noteIds });
      return read.known ? noteIds.filter((noteId) => read.value.includes(noteId)) : null;
    },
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
    expect(w.gone(gone!, rejected!, kept!)).toEqual([gone!, rejected!]);
    expect([how, w.sweep(SAVED_AT + 1), w.names()]).toEqual([how, { ...NOTHING, deleted: [gone!] }, [kept!]]);
    // 거둔 말의 표시가 남으면 그 말이 다른 글을 계속 가린다.
    for (const noteId of [gone!, rejected!]) expect(w.row(noteId)).toMatchObject({ closedCause: "withdrawn", replaces: null, replacesDigest: null });
    expect(new TextDecoder().decode((w.files.read(kept!) as { bytes: Uint8Array }).bytes)).toBe(SENTENCE);
    expect([w.sweep(SAVED_AT + 2), w.row(kept!)!.closedAt]).toEqual([NOTHING, null]);
  }
});

test("파일은 기한의 1밀리초 전까지 있고 정각의 정리에서 사라진다. 표시는 남는다", () => {
  const w = world();
  const mark = { replaces: "runbooks/disk.md", replacesDigest: digest("옛 글") };
  const noteId = w.save({ ...mark, now: NOW + 86_400_000 });
  expect([w.sweep(EXPIRY - 1), w.names()]).toEqual([NOTHING, [noteId]]);
  expect([w.sweep(EXPIRY), w.names(), w.row(noteId)]).toEqual([{ ...NOTHING, deleted: [noteId] }, [], expect.objectContaining(mark)]);
});

test("차례의 어느 사이에서 끊겨도 다음 정리가 끝낸다", () => {
  const w = world();
  const gone = w.save();
  must(w.ledger.cancelInput(w.talk.words[2]!.owner, SAVED_AT));
  // 장부에 닫지 못하면 파일을 지우지 않는다. 그동안에도 그 번호는 가릴 것이다.
  w.state.fail = "learned_close:before_commit";
  expect([w.sweep(SAVED_AT), w.names(), w.row(gone)!.closedAt, w.gone(gone)]).toEqual(["ledger", [gone], null, [gone]]);
  // 닫은 뒤 파일을 지우지 못한다.
  w.state.fail = "";
  w.state.unremovable = gone;
  expect([w.sweep(SAVED_AT), w.names(), w.row(gone)!.closedCause]).toEqual([{ ...NOTHING, failed: [gone] }, [gone], "withdrawn"]);
  w.state.unremovable = "";
  expect([w.sweep(SAVED_AT), w.names(), w.ledger.health()]).toEqual([{ ...NOTHING, deleted: [gone] }, [], { writable: true }]);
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

test("결과 볼륨이나 그 파일을 읽지 못하면 기다리는 문장을 닫지 않는다. 읽히는데 그 파일만 없으면, 임시 이름이 남았어도 닫고 표시를 비운다", () => {
  const w = world();
  const [kept, lost] = [w.save(), w.save({ replaces: "runbooks/disk.md", replacesDigest: digest("옛 글") })];
  const away = `${w.dir}-away`;
  renameSync(w.dir, away);
  expect([w.sweep(SAVED_AT), w.row(kept!)!.closedAt, w.row(lost!)!.closedAt]).toEqual(["store", null, null]);
  renameSync(away, w.dir);
  expect([w.sweep(SAVED_AT), w.gone(kept!, lost!)]).toEqual([NOTHING, []]);
  w.state.unreadable = lost!;
  expect([w.sweep(SAVED_AT), w.gone(lost!)]).toEqual([NOTHING, []]);
  w.state.unreadable = "";
  renameSync(join(w.dir, "learned", lost!), join(w.dir, "learned", `.${lost!}.partial`));
  w.state.fail = "learned_close:before_commit";
  expect([w.sweep(SAVED_AT), w.gone(lost!)]).toEqual(["ledger", []]);
  w.state.fail = "";
  expect([w.sweep(SAVED_AT), w.names(), w.gone(kept!, lost!)]).toEqual([{ ...NOTHING, deleted: [lost!] }, [kept!], [lost!]]);
  expect(w.row(lost!)).toEqual({ closedAt: SAVED_AT, closedCause: "dropped", replaces: null, replacesDigest: null });
});

test("사본에서 되살린 장부는 대조가 끝날 때까지 파일이 없는 문장을 닫지 않는다. 그동안 병합으로 적은 문장은 살고 나머지는 대조 뒤에 닫힌다", () => {
  const w = world();
  const [merged, dropped, kept] = [w.save(), w.save(), w.save()];
  const copy = join(tempDir(), "copy.db");
  const { snapshotId } = must(w.ledger.createSnapshot({ path: copy, maxBytes: 64 * 1024 * 1024 }));
  for (const noteId of [merged!, dropped!]) expect(w.files.remove(noteId)).toBe(true);
  const restored = open(copy);
  const sweep = w.sweepOf(restored);
  const gone = () => restored.peekLearnedGone({ noteIds: [merged!, dropped!, kept!] });
  expect([sweep(SAVED_AT), gone(), w.names()]).toEqual([NOTHING, { known: true, value: [] }, [kept!]]);
  expect(restored.mergeLearned({ noteIds: [merged!], now: SAVED_AT })).toEqual({ ok: true, merged: [merged!] });
  must(restored.confirmSnapshotReconciled({ snapshotId, now: SAVED_AT }));
  expect([sweep(SAVED_AT), gone(), w.names()]).toEqual([NOTHING, { known: true, value: [dropped!] }, [kept!]]);
});

test("파일이 사라진 뒤에도 번호는 남아, 오래 뒤에 병합되거나 옛 판에서 다시 보여도 가릴 것으로 답한다", () => {
  const w = world();
  const [dropped, forgotten] = [w.save(), w.save({ sources: [w.talk.words[1]!.owner] })];
  must(w.ledger.closeLearned({ noteIds: [dropped!], cause: "dropped", now: SAVED_AT }));
  forget(w.ledger, w.talk.words[1]!.sourceRef, SAVED_AT);
  w.sweep(SAVED_AT);
  const later = SAVED_AT + 3 * LEARN_RETENTION_MS;
  expect([w.names(), w.sweep(later), w.sweep(later + 1)]).toEqual([[], NOTHING, NOTHING]);
  expect([w.ledger.mergeLearned({ noteIds: [dropped!, forgotten!], now: later }), w.gone(dropped!, forgotten!)]).toEqual([{ ok: true, merged: [] }, [dropped!, forgotten!]]);
});

test("병합된 문장의 파일은 기한이 지나도 지금 세션의 판에 들 때까지 두고, 관리자가 main에서 지워 닫으면 지운다. 파일이 없어도 병합된 줄은 닫지 않는다", () => {
  const w = world();
  const [shown, dropped] = [w.save(), w.save()];
  must(w.ledger.mergeLearned({ noteIds: [shown!, dropped!], now: SAVED_AT }));
  expect([w.sweep(EXPIRY * 2), w.names()]).toEqual([NOTHING, sorted(shown!, dropped!)]);
  w.state.edition = [shown!];
  expect([w.sweep(SAVED_AT), w.names()]).toEqual([{ ...NOTHING, deleted: [shown!] }, [dropped!]]);
  must(w.ledger.closeLearned({ noteIds: [dropped!], cause: "dropped", now: SAVED_AT }));
  expect([w.sweep(SAVED_AT), w.names(), w.gone(shown!, dropped!)]).toEqual([{ ...NOTHING, deleted: [dropped!] }, [], [dropped!]]);
});
