// 현관이 묻는 배운 문장 묶음의 답(src/contract/v2.md "배운 문장 조회").
// 묶음은 기다리는 문장 전부이거나 답 없음이다. 함정: 하나라도 빼고 답하면 현관은 빠진 문장을 닫힌 것으로 읽어 PR에서 지운다. 그래서 장부, 파일, 시계 가운데 하나라도
// 모르거나 상한을 넘으면 null이다.
// 문장의 글은 돌려주는 조각에만 있다. 기록에는 결과의 이름과 수만 적고, 잡은 오류는 글에 문장이 섞였을 수 있어 옮기지 않는다.
import { type LearnedBundle, type LearnedFetch, type LearnedNote, limits } from "../../contract/v2/index.ts";
import type { Ledger } from "../../ledger/index.ts";
import { LEARN_SENTENCE_CHARS, type LearnedEntry, type LearnedPiece, type LearnedPorts, stateOf } from "./types.ts";

// 묻기의 상한. 감독 프로세스 전체에서 센다: 연결마다 세면 다시 붙을 때마다 새로 찬다.
export const LEARNED_FETCH_WINDOW_MS = 60_000;
export const LEARNED_FETCH_MAX_PER_WINDOW = 16;

// rejected는 관리자가 병합하지 않고 닫은 문장의 번호, ask는 현관이 지워야 하는지 묻는 번호다. null이면 답하지 않는다.
export type AnswerLearned = (asked: LearnedFetch) => LearnedPiece | null;

export type LearnedAnswerPorts = Pick<LearnedPorts, "files" | "clock" | "monoNow" | "log"> & { readonly ledger: Pick<Ledger, "peekLearned" | "peekLearnedGone" | "closeLearned"> };

type Answered = { readonly outcome: "answered"; readonly piece: LearnedPiece; readonly closed: number; readonly notes: number; readonly erase: number } | { readonly outcome: "held"; readonly piece: LearnedPiece };
type Unanswered = { readonly outcome: "limited" | "clock" | "ledger" | "file" | "too_large" | "failed" };

// 현관은 꼴이 어긋난 문장이 하나라도 있으면 묶음을 통째로 버린다. 줄 나눔 글자(U+2028, U+2029)도 한 줄이 아니다.
const NOT_ONE_LINE = /[\p{Cc}\p{Zl}\p{Zp}]/u;

export function createLearnedAnswer({ ledger, files, clock, monoNow, log }: LearnedAnswerPorts): AnswerLearned {
  // 창 안에서 받은 묻기의 때(오름차순).
  const asks: number[] = [];
  const admitted = (): boolean => {
    const at = monoNow();
    while (asks.length > 0 && asks[0]! <= at - LEARNED_FETCH_WINDOW_MS) asks.shift();
    if (asks.length >= LEARNED_FETCH_MAX_PER_WINDOW) return false;
    asks.push(at);
    return true;
  };

  // null이면 그 파일이 없거나, 읽지 못했거나, 문장의 꼴이 아니다.
  const sentenceOf = (noteId: string): string | null => {
    const read = files.read(noteId);
    if (read.status !== "ok") return null;
    try {
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(read.bytes);
      return text !== "" && [...text].length <= LEARN_SENTENCE_CHARS && !NOT_ONE_LINE.test(text) ? text : null;
    } catch {
      return null;
    }
  };

  const noteOf = (entry: LearnedEntry): LearnedNote | null => {
    const sentence = sentenceOf(entry.noteId);
    if (sentence === null) return null;
    // 칸의 차례가 곧 묶음의 바이트다.
    return {
      note_id: entry.noteId,
      // 장부의 request_id는 현관이 input_submit에 실은 job_id 그대로다(applyFrontDoorInput). 첫째가 배운 턴의 말이라 차례를 바꾸지 않는다.
      input_job_ids: [...entry.sources],
      said_at: entry.saidAt,
      expires_at: entry.expiresAt,
      kind: entry.kind,
      grade: entry.grade,
      replaces: entry.replaces,
      sentence,
    };
  };

  const answer = ({ rejected, ask }: LearnedFetch): Answered | Unanswered => {
    if (!admitted()) return { outcome: "limited" };
    const time = clock.peek();
    if (time.state !== "ok") return { outcome: "clock" };
    const now = time.at;
    // 대조를 기다리는 장부에는 아무것도 적지 않는다. 그래서 닫기보다 먼저 본다.
    const before = ledger.peekLearned({ now });
    if (!before.known) return { outcome: "ledger" };
    if (before.value.held) return { outcome: "held", piece: { state: "unavailable", reason: "held" } };
    const closing = rejected.length === 0 ? null : ledger.closeLearned({ noteIds: rejected, cause: "rejected", now });
    if (closing !== null && !closing.ok) return { outcome: "ledger" };

    // 닫은 것이 notes에서 빠져야 현관이 그 번호를 그만 보내므로 닫은 뒤에 다시 읽는다.
    const gone = ledger.peekLearnedGone({ noteIds: ask });
    const index = ledger.peekLearned({ now });
    if (!gone.known || !index.known) return { outcome: "ledger" };
    const waiting = index.value.entries.filter((entry) => stateOf(entry, now) === "waiting").sort((a, b) => a.saidAt - b.saidAt || (a.noteId < b.noteId ? -1 : 1));
    if (waiting.length > limits.LEARNED_NOTES_MAX) return { outcome: "too_large" };
    const notes: LearnedNote[] = [];
    for (const entry of waiting) {
      const note = noteOf(entry);
      if (note === null) return { outcome: "file" };
      notes.push(note);
    }
    const bundle: LearnedBundle = { v: 1, ledger: index.value.ledger, notes, erase: [...gone.value].sort() };
    const bytes = new TextEncoder().encode(JSON.stringify(bundle));
    if (bytes.length > limits.LEARNED_MAX_BYTES) return { outcome: "too_large" };
    const piece: LearnedPiece = { state: "chunk", bundle_digest: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"), chunk_b64url: Buffer.from(bytes).toString("base64url") };
    return { outcome: "answered", piece, closed: closing?.closed.length ?? 0, notes: notes.length, erase: bundle.erase.length };
  };

  return (asked) => {
    let result: Answered | Unanswered;
    try {
      result = answer(asked);
    } catch {
      result = { outcome: "failed" };
    }
    log("learned_bundle", result.outcome === "answered" ? { outcome: result.outcome, closed: result.closed, notes: result.notes, erase: result.erase } : { outcome: result.outcome });
    return "piece" in result ? result.piece : null;
  };
}
