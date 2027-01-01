// 배운 문장의 정리. 거둔 말의 문장을 닫고, 더 쓰지 않는 파일을 지우고, 다 쓴 줄을 지운다. 부르는 때는 runtime/store-sweeps.ts가 정한다.
// 차례는 장부 닫기, 파일, 줄이다. 어느 사이에서 끊겨도 닫힌 줄은 내주지 않고 다음 정리가 잇는다. 줄을 먼저 지우면 남은 파일이 언제 닫혔는지 아는 데가 없다.
import type { Ledger } from "../../ledger/index.ts";
import type { LearnedFiles } from "./files.ts";
import { LEARN_RETENTION_MS, type LearnedEntry, stateOf } from "./types.ts";

// 병합된 배운 글에서 읽은 번호들. 둘 다 null이면 모른다는 뜻이고, 모르면 지우지 않는다.
export interface LearnedMerged {
  // 지금 main에 있는 번호. 이번에 새로 읽었고 그 판에 배운 글의 파일이 들어 있을 때만 안다: 빠진 것과 지운 것을 가를 수 없다.
  readonly onMain: () => ReadonlySet<string> | null;
  // 지금 세션의 판에 있는 번호.
  readonly inEdition: () => ReadonlySet<string> | null;
}

export interface LearnedSweepPorts {
  readonly ledger: Pick<Ledger, "peekLearned" | "closeLearned" | "eraseLearned">;
  readonly files: LearnedFiles;
  readonly merged: LearnedMerged;
}

export interface LearnedSwept {
  readonly deleted: readonly string[];
  readonly failed: readonly string[];
  // 병합을 기다리는데 파일이 없는 문장.
  readonly held: readonly string[];
}

export function createLearnedSweep({ ledger, files, merged }: LearnedSweepPorts): (now: number) => LearnedSwept | "ledger" | "store" {
  return (now) => {
    const index = ledger.peekLearned({ now });
    if (!index.known) return "ledger";
    const { entries } = index.value;
    // rejected로 닫힌 줄도 다시 닫는다: 표시가 남아 있어, 거둔 말이 다른 글을 계속 가린다.
    const due = entries.filter((entry) => entry.withdrawn && (entry.closedAt === null || entry.closedCause === "rejected")).map(({ noteId }) => noteId);
    if (due.length > 0 && !ledger.closeLearned({ noteIds: due, cause: "withdrawn", now }).ok) return "ledger";
    const found = files.list();
    if (found === null) return "store";
    const main = merged.onMain();
    const edition = merged.inEdition();

    const needsFile = (entry: LearnedEntry): boolean => {
      const state = stateOf(entry, now);
      if (state !== "merged") return state === "waiting";
      return !(edition?.has(entry.noteId) ?? false) && (main?.has(entry.noteId) ?? true);
    };
    const spent = (entry: LearnedEntry): boolean => {
      if (main === null || main.has(entry.noteId) || entry.replaces !== null) return false;
      const state = stateOf(entry, now);
      // 병합된 줄이 main에 없으면 관리자가 지운 것이다.
      if (state === "merged") return true;
      // 거둔 말의 줄은 방금 닫았다.
      return state !== "waiting" && now >= (entry.closedAt ?? (entry.withdrawn ? now : entry.expiresAt)) + LEARN_RETENTION_MS;
    };

    const keep = new Set(entries.filter(needsFile).map(({ noteId }) => noteId));
    const deleted = new Set<string>();
    const failed = new Set<string>();
    // 줄 없는 파일도 여기서 지운다: 기한을 아는 줄이 없어 언제까지 둘지 정할 수 없다.
    for (const noteId of found) if (!keep.has(noteId)) (files.remove(noteId) ? deleted : failed).add(noteId);
    const gone = entries.filter((entry) => spent(entry) && !failed.has(entry.noteId)).map(({ noteId }) => noteId);
    if (gone.length > 0) {
      const erased = ledger.eraseLearned({ noteIds: gone }).ok;
      for (const noteId of gone) {
        if (!erased) deleted.delete(noteId);
        (erased ? deleted : failed).add(noteId);
      }
    }
    const present = new Set(found);
    return { deleted: [...deleted], failed: [...failed], held: entries.filter(({ noteId, mergedAt }) => mergedAt === null && keep.has(noteId) && !present.has(noteId)).map(({ noteId }) => noteId) };
  };
}
