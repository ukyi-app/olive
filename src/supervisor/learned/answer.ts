// 지난 일 찾기의 범위 knowledge에 배운 문장을 더하는 답과, 세션의 판에서 안 병합과 삭제를 장부에 적는 일. undefined면 찾기의 답은 배운 문장을 모른다. 설명은 learned.md다.
//
// - 문장의 글은 답에만 싣는다. 기록에는 일의 이름만 남긴다.
// - 가릴 줄과 다르게 말한 글을 모르면 아무것도 내주지 않는다(null).
// - 판에 번호가 없다는 것은 그 글을 다 읽었을 때만 안다. 꼴이 틀렸거나 판에 들지 못한 글은 모름이고, 모름으로는 병합도 삭제도 적지 않는다.
import { scanText } from "../../secret-scan/scan.ts";
import type { Chosen, Edition } from "../knowledge/knowledge.ts";
import { sentencesIn, withoutLines } from "./file-lines.ts";
import type { LearnedMerged } from "./sweep.ts";
import { koreanDay, LEARNED_PAGE, type LearnedEntry, type LearnedPorts, pageDigest, type ServeLearned, stateOf } from "./types.ts";
import { countLearned } from "./watch.ts";

// 병합을 아는 것은 세션이 쓰는 판에서뿐이라, 그사이 병합됐을 수 있는 문장을 "아직 병합 전"이라고 적지 않는다.
export const WAITING_LABEL = "관리자가 말함, 이 대화를 시작할 때 병합 전";
export const MERGED_LABEL = "관리자가 병합함";
export const DISPUTED_LABEL = "관리자가 다르게 말함(근거로 쓰지 않음)";
// 따로 싣는 문장의 글자를 모두 더한 상한.
export const LEARNED_CHARS = 3_000;

export interface FoundLearned {
  readonly label: typeof WAITING_LABEL | typeof MERGED_LABEL;
  readonly note_id: string;
  readonly said_on: string;
  readonly kind: "fact" | "rule";
  readonly replaces: string | null;
  readonly sentence: string;
}
export interface Marked {
  readonly target: string;
  readonly by: string;
  readonly said_on: string;
}
export interface LearnedView {
  readonly learned: readonly FoundLearned[];
  // 자리가 없거나 읽지 못해 싣지 못한 문장의 수.
  readonly notShown: number;
  // 이 판에 걸린 표시 전부. 대상마다 가장 새것 하나이고 새것부터다. 대상은 글의 경로이거나, 가린 문장의 번호다.
  readonly marked: readonly Marked[];
  // 판의 글에서 쓰지 않기로 한 줄을 뺀 것. disputed는 관리자가 다르게 말한 글이다. 배운 글의 꼴이 틀렸으면 그 글이 통째로 없다.
  readonly files: readonly { readonly path: string; readonly text: string; readonly disputed: boolean }[];
}
export interface LearnedSearch {
  // null이면 장부를 읽지 못했거나 사본의 대조를 기다린다(held). 부르는 쪽은 답 전체를 모름으로 한다: 가릴 것을 모르는 채 내주면 안 된다.
  // nowAt은 그 찾기의 시계다. 시각을 읽지 못해도 null이다. 낱말에 맞지 않아 답에 실리지 않을 배운 글의 줄도 그 실행에 내준 것으로 적는다. 부른 뒤 답까지 쉬지 않는다.
  view(chosen: Chosen, runId: string, nowAt: () => number | null): LearnedView | null;
}

export interface LearnedAnswers {
  readonly search: LearnedSearch;
  readonly merged: LearnedMerged;
  readonly stop: () => void;
}

export const charsOf = ({ sentence, replaces }: Pick<FoundLearned, "sentence" | "replaces">): number => [...sentence].length + [...(replaces ?? "")].length;

const usable = (kind: LearnedEntry["kind"]): kind is FoundLearned["kind"] => kind === "fact" || kind === "rule";

export function createLearnedSearch({ ledger, files, log, serve }: LearnedPorts & { readonly serve: ServeLearned | undefined }): LearnedAnswers | undefined {
  // 내준 것을 적을 데가 없으면 내주지 않는다: 잊은 말의 문장을 받아 간 세션을 바꿀 수 없다.
  if (serve === undefined) return undefined;

  const seen = new WeakSet<Edition>();
  // 가장 나중에 처음 본 판과, 그 판의 병합과 삭제를 아직 다 적지 못했는가. 함정: 앞 판으로 적으면 그 뒤에 병합된 문장을 지워진 것으로 닫는다.
  let newest: Edition | null = null;
  let unsettled = false;
  // 마지막으로 답한 판에 있는 번호. null이면 모른다.
  let inEdition: ReadonlySet<string> | null = null;

  // 둘 다 적었으면 참이다. 하나가 실패해도 다른 하나는 적는다.
  function settle(present: readonly string[], removed: readonly string[], now: number): boolean {
    const merged = present.length === 0 ? null : ledger.mergeLearned({ noteIds: present, now });
    const dropped = removed.length === 0 ? null : ledger.closeLearned({ noteIds: removed, cause: "dropped", now });
    if (merged?.ok === true) countLearned(log, ...merged.merged.map(() => "merged" as const));
    if (dropped?.ok === true) countLearned(log, ...dropped.closed.map(() => "dropped" as const));
    return merged?.ok !== false && dropped?.ok !== false;
  }

  // 파일의 문장. null은 싣지 못하는 것이다: 읽지 못했거나, 파일이 없거나, 담은 뒤에 더해진 비밀 규칙에 걸렸다.
  function sentenceOf(noteId: string): string | null {
    const read = files.read(noteId);
    if (read.status !== "ok") return null;
    try {
      const sentence = new TextDecoder("utf-8", { fatal: true }).decode(read.bytes);
      return scanText(sentence).verdict === "clean" ? sentence : null;
    } catch {
      return null;
    }
  }

  function view({ edition, stale }: Chosen, runId: string, nowAt: () => number | null): LearnedView | null {
    const now = nowAt();
    if (now === null) return null;
    const index = ledger.peekLearned({ now });
    if (!index.known || index.value.held) return null;

    const page = edition.files.find(({ path }) => path === LEARNED_PAGE);
    const sentences = page === undefined ? null : sentencesIn(page.text);
    const unlisted = page === undefined && !edition.leftOut.some(({ path }) => path === LEARNED_PAGE);
    const present: ReadonlySet<string> | null = sentences !== null ? new Set(sentences.keys()) : unlisted ? new Set() : null;
    inEdition = present;
    if (!seen.has(edition)) {
      seen.add(edition);
      newest = edition;
      unsettled = stale === null && sentences !== null;
      if (page !== undefined && sentences === null) log("learned_page", { result: "malformed" });
    }
    // 병합됐던 줄이 새 판에 없으면 관리자가 지운 것이다. 장부에 닫지 못했어도 여기서 뺀다: 빼지 않으면 지운 문장이 "병합함"으로 나온다.
    const settling = unsettled && edition === newest;
    const removed = new Set(settling ? index.value.entries.filter((entry) => stateOf(entry, now) === "merged" && !present!.has(entry.noteId)).map(({ noteId }) => noteId) : []);
    if (settling && stale === null) unsettled = !settle([...present!], [...removed], now);

    const gone = ledger.peekLearnedGone({ noteIds: [...(present ?? [])] });
    if (!gone.known) return null;
    const entries = index.value.entries.filter(({ noteId, withdrawn }) => !withdrawn && !removed.has(noteId)).toSorted((a, b) => b.saidAt - a.saidAt);

    // 글이 main에서 바뀌면 지문이 어긋나 표시가 걸리지 않는다. 문장의 표시는 그 문장이 판에 있거나 따로 실릴 수 있는 동안 걸린다.
    const merged = new Set(entries.filter((entry) => stateOf(entry, now) === "merged").map(({ noteId }) => noteId));
    const applies = ({ replaces, replacesDigest }: LearnedEntry): boolean => {
      if (replacesDigest === null) return present?.has(replaces!) === true || merged.has(replaces!);
      const file = edition.files.find(({ path }) => path === replaces);
      return file !== undefined && pageDigest(file.text) === replacesDigest;
    };
    const marks = new Map<string, Marked>();
    for (const entry of entries) {
      if (entry.replaces === null || marks.has(entry.replaces) || !applies(entry)) continue;
      marks.set(entry.replaces, { target: entry.replaces, by: entry.noteId, said_on: koreanDay(entry.saidAt) });
    }

    const picked: { readonly entry: LearnedEntry; readonly note: FoundLearned }[] = [];
    const skipped: LearnedEntry[] = [];
    let left = LEARNED_CHARS;
    for (const entry of entries) {
      const { noteId, kind, grade, saidAt, replaces } = entry;
      const isMerged = merged.has(noteId);
      // 판에 있는 줄은 배운 글로 나간다. 배운 글이 없거나 읽지 못하는 판이면 병합된 문장은 관리자가 지웠을 수 있어 싣지 않는다. 장부에서 닫지는 않아 글이 돌아오면 다시 나간다.
      if (!usable(kind) || marks.has(noteId) || present?.has(noteId) === true || (isMerged && sentences === null)) continue;
      // 정리한 말은 병합이 곧 관리자의 확인이라 그 전에는 내주지 않는다.
      if (!isMerged && (grade !== "said" || stateOf(entry, now) !== "waiting")) continue;
      const sentence = sentenceOf(noteId);
      const size = charsOf({ sentence: sentence ?? "", replaces });
      if (sentence === null || size > left) {
        skipped.push(entry);
        continue;
      }
      left -= size;
      picked.push({ entry, note: { label: isMerged ? MERGED_LABEL : WAITING_LABEL, note_id: noteId, said_on: koreanDay(saidAt), kind, replaces, sentence } });
    }
    // 장부와 파일을 읽는 동안에도 시간은 흐른다. 그사이 기한이 지난 문장은 못 본 것이 아니라 없는 것이라, 싣지 못한 것도 여기서 센다.
    const end = nowAt();
    if (end === null) return null;
    const open = (entry: LearnedEntry): boolean => merged.has(entry.noteId) || stateOf(entry, end) === "waiting";
    const learned = picked.filter(({ entry }) => open(entry)).map(({ note }) => note);

    const hidden = new Set([...gone.value, ...marks.keys()]);
    serve!(runId, [...learned.map(({ note_id }) => note_id), ...[...(present ?? [])].filter((noteId) => !hidden.has(noteId))]);
    return {
      learned,
      notShown: skipped.filter(open).length,
      marked: [...marks.values()],
      files: edition.files.flatMap(({ path, text }) => (path !== LEARNED_PAGE ? [{ path, text, disputed: marks.has(path) }] : sentences === null ? [] : [{ path, text: withoutLines(text, hidden), disputed: false }])),
    };
  }

  return { search: { view }, merged: { inEdition: () => inEdition }, stop: () => undefined };
}
