// 배운 문장의 정리. 거둔 말의 문장과 글이 사라진 문장을 닫고, 더 쓰지 않는 파일을 지운다. 부르는 때는 runtime/store-sweeps.ts가 정한다.
// 차례는 장부 닫기, 파일이다. 사이에서 끊겨도 닫힌 줄은 내주지 않고 다음 정리가 잇는다. 줄은 지우지 않는다: 늦게 병합되거나 세션이 옛 판을 쥐고 있어도 그
// 번호로 가린다.
import type { LearnCause, Ledger } from "../../ledger/index.ts";
import type { LearnedFiles } from "./files.ts";
import { stateOf } from "./types.ts";

// 병합된 배운 글에서 읽은 번호들.
export interface LearnedMerged {
  // 지금 세션의 판에 있는 번호. null이면 모르고, 모르면 병합된 문장의 파일을 남긴다.
  readonly inEdition: () => ReadonlySet<string> | null;
}

export interface LearnedSweepPorts {
  readonly ledger: Pick<Ledger, "peekLearned" | "peekLearnedUnclosed" | "closeLearned">;
  readonly files: LearnedFiles;
  readonly merged: LearnedMerged;
}

export interface LearnedSwept {
  readonly deleted: readonly string[];
  readonly failed: readonly string[];
  // 늘 비었다: 글이 사라진 문장은 남겨 두지 않고 닫는다.
  readonly held: readonly string[];
}

export function createLearnedSweep({ ledger, files, merged }: LearnedSweepPorts): (now: number) => LearnedSwept | "ledger" | "store" {
  return (now) => {
    const closed = (noteIds: readonly string[], cause: LearnCause): boolean => noteIds.length === 0 || ledger.closeLearned({ noteIds, cause, now }).ok;
    const withdrawn = ledger.peekLearnedUnclosed();
    if (!withdrawn.known || !closed(withdrawn.value, "withdrawn")) return "ledger";
    const index = ledger.peekLearned({ now });
    if (!index.known) return "ledger";
    const found = files.list();
    if (found === null) return "store";
    const present = new Set(found);
    const idsIn = (state: "waiting" | "merged"): string[] => index.value.entries.filter((entry) => stateOf(entry, now) === state).map(({ noteId }) => noteId);
    const waiting = idsIn("waiting");
    // 담을 때는 파일이 먼저라, 파일이 없는 줄은 사본에서 되살린 장부가 이미 뺀 문장을 다시 연 것이거나 글을 잃은 것이다. 어느 쪽이든 내줄 글이 없다.
    if (!closed(waiting.filter((noteId) => !present.has(noteId)), "dropped")) return "ledger";

    const edition = merged.inEdition();
    const keep = new Set([...waiting, ...idsIn("merged").filter((noteId) => !(edition?.has(noteId) ?? false))]);
    const deleted: string[] = [];
    const failed: string[] = [];
    // 줄 없는 파일도 여기서 지운다: 기한을 아는 줄이 없어 언제까지 둘지 정할 수 없다.
    for (const noteId of found) if (!keep.has(noteId)) (files.remove(noteId) ? deleted : failed).push(noteId);
    return { deleted, failed, held: [] };
  };
}
