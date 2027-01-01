// 배운 문장 시험의 공용 도구: 관리자의 말 셋이 든 대화를 실제 장부에 두고, 문장을 파일과 장부의 차례로 저장한다. 문장은 모두 지어낸 것이다.
import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { join } from "node:path";
import type { LearnedRecordInput, Ledger } from "../../../src/ledger/index.ts";
import type { LearnedFiles } from "../../../src/supervisor/learned/files.ts";
import { beginSession, id, must, NOW, tempDir } from "../../ledger/helpers.ts";
import { ask } from "../memos/memo-world.ts";

// 로그나 장부의 다른 글과 겹치지 않아 어디에 샜는지 찾을 수 있다.
export const SENTENCE = "보라색 창고의 물통은 셋째 선반에 둔다 zq7";

export function talk(ledger: Ledger, at = NOW) {
  const words = [0, 1, 2].map((minute) => ask(ledger, at + minute * 60_000));
  const { sessionId } = beginSession(ledger, { now: at });
  must(ledger.setProcessedSeq({ sessionId, processedSeq: 3 }));
  return { words, sessionId };
}

// 대화의 마지막 말에서 배운 문장 하나.
export function save(ledger: Ledger, files: LearnedFiles, { words, sessionId }: ReturnType<typeof talk>, over: Partial<LearnedRecordInput> = {}, sentence = SENTENCE): string {
  const note: LearnedRecordInput = { noteId: id(), kind: "fact", grade: "said", sessionId, requestId: over.sources?.[0] ?? words[2]!.owner, sources: [words[2]!.owner], replaces: null, replacesDigest: null, replacing: null, now: NOW + 600_000, ...over };
  expect(files.put(note.noteId, new TextEncoder().encode(sentence))).toBe(true);
  expect(ledger.recordLearned(note)).toEqual({ ok: true, outcome: "recorded" });
  return note.noteId;
}

// 표에 남은 줄. 닫힌 줄은 장부의 읽기가 싣지 않고 열린 장부의 파일은 잠겨 있어, 사본을 떠서 읽는다.
export function rowOf(ledger: Ledger, noteId: string) {
  const path = join(tempDir(), "rows.db");
  must(ledger.createSnapshot({ path, maxBytes: 64 * 1024 * 1024 }));
  const db = new Database(path);
  try {
    return db.query("SELECT closed_at AS closedAt, closed_cause AS closedCause, replaces, replaces_digest AS replacesDigest FROM learned_notes WHERE note_id = ?").get(noteId) as {
      closedAt: number | null;
      closedCause: string | null;
      replaces: string | null;
      replacesDigest: string | null;
    } | null;
  } finally {
    db.close();
  }
}
