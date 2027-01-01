// 현관에 줄 배운 문장 묶음(learned/bundle.ts)을 실제 장부와 실제 파일로 본다: 전부이거나 답 없음인가, 닫고 나서 판정하는가, 지울 번호가 빠지거나 더해지지 않는가.
// 바이트의 기준은 계약의 표본(contracts/fixtures/v2/frontdoor/accept/learned-*.json)이다.
import { expect, test } from "bun:test";
import { join } from "node:path";
import type { LearnedBundle } from "../../../src/contract/v2/index.ts";
import { LEARN_RETENTION_MS, type Ledger } from "../../../src/ledger/index.ts";
import { createLearnedAnswer } from "../../../src/supervisor/learned/bundle.ts";
import { openLearnedFiles } from "../../../src/supervisor/learned/files.ts";
import { createFileResultBackend } from "../../../src/supervisor/scheduler/result-store-file.ts";
import { readText } from "../../files.ts";
import { beginSession, digest, id, must, NOW, open, ready, tempDir, tempPath } from "../../ledger/helpers.ts";
import { rowOf, save, SENTENCE, talk } from "./learned-world.ts";

const SAVED_AT = NOW + 600_000;
const WINDOW = 60_000;
const bytesOf = (text: string) => new TextEncoder().encode(text);
const sorted = (...ids: string[]) => [...ids].sort();

type Over = (ledger: Ledger) => Partial<Pick<Ledger, "peekLearned" | "peekLearnedGone" | "closeLearned">>;

function world({ ledger: given, over = () => ({}) }: { ledger?: Ledger; over?: Over } = {}) {
  const state = { now: SAVED_AT, clock: true, mono: 1, fail: "", reads: new Map<string, Uint8Array | null>() };
  const ledger = given ?? ready(open(tempPath(), { faults: { at: (point: string) => { if (point === state.fail) throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" }); } } }));
  const files = openLearnedFiles(tempDir(), createFileResultBackend);
  const logs: [string, unknown][] = [];
  // 장부, 파일, 덮어쓸 읽기를 고른 부품. 시계와 기록은 함께 쓴다.
  const answerOf = (of: Ledger) =>
    createLearnedAnswer({
      ledger: { peekLearned: (q) => of.peekLearned(q), peekLearnedGone: (q) => of.peekLearnedGone(q), closeLearned: (q) => of.closeLearned(q), ...over(of) },
      files: {
        ...files,
        read: (noteId) => {
          const bytes = state.reads.get(noteId);
          return bytes === undefined ? files.read(noteId) : bytes === null ? { status: "unknown" } : { status: "ok", bytes };
        },
      },
      clock: { peek: () => (state.clock ? { state: "ok", at: state.now } : { state: "unavailable" }) },
      monoNow: () => state.mono,
      log: (event, fields) => void logs.push([event, fields]),
    });
  const answer = answerOf(ledger);
  return { state, ledger, files, logs, answerOf, answer, ask: (rejected: string[], ask: string[], by = answer) => read(by({ rejected, ask })) };
}

// 조각을 푼다. 지문이 바이트와 맞는지도 본다.
function read(piece: ReturnType<ReturnType<typeof createLearnedAnswer>>): { text: string; bundle: LearnedBundle } | "held" | null {
  if (piece === null) return null;
  if (piece.state === "unavailable") return piece.reason;
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.from(piece.chunk_b64url, "base64url"));
  expect(piece.bundle_digest).toBe(digest(text));
  return { text, bundle: JSON.parse(text) as LearnedBundle };
}
const seenIn = (answer: ReturnType<typeof read>) => (answer === null || answer === "held" ? answer : { notes: answer.bundle.notes.map((note) => note.note_id), erase: answer.bundle.erase });

const fixtureBody = async (name: string) => (JSON.parse(await readText(`contracts/fixtures/v2/frontdoor/accept/${name}.json`)) as { message: { body: unknown } }).message.body;
const fixtureText = async (name: string) => Buffer.from(((await fixtureBody(name)) as { piece: { chunk_b64url: string } }).piece.chunk_b64url, "base64url").toString("utf8");

test("계약의 표본과 바이트까지 같다: 문장 둘과 지울 번호 하나, 그리고 빈 묶음", async () => {
  const sample = JSON.parse(await fixtureText("learned-chunk")) as LearnedBundle;
  // 표식은 장부의 것이라 표본의 값을 준다.
  const over: Over = (ledger) => ({
    peekLearned(query) {
      const index = ledger.peekLearned(query);
      return index.known ? { known: true, value: { ...index.value, ledger: sample.ledger } } : index;
    },
  });
  const [fact, rule] = sample.notes as [LearnedBundle["notes"][number], LearnedBundle["notes"][number]];
  const ledger = ready(open(tempPath(), { clock: () => fact.said_at }));
  const w = world({ ledger, over });
  const say = (jobId: string, at: number) =>
    must(ledger.applyFrontDoorInput({ sender: "front-door", jobId, requestDigest: digest(jobId), stopGeneration: 0, source: "admin", sourceRef: { ref: `source-store/${jobId}`, digest: digest("source"), expiresAt: at + 86_400_000 }, now: at }));
  say(fact.input_job_ids[0]!, fact.said_at);
  // 배운 턴의 말(첫째)은 가장 이른 말(said_at)보다 나중에 받았다.
  say(rule.input_job_ids[1]!, rule.said_at);
  say(rule.input_job_ids[0]!, rule.said_at + 60_000);
  const { sessionId } = beginSession(ledger, { now: fact.said_at });
  must(ledger.setProcessedSeq({ sessionId, processedSeq: 3 }));
  const t = { words: [fact.input_job_ids[0]!, ...rule.input_job_ids].map((owner) => ({ owner, sourceRef: `source-store/${owner}` })) as ReturnType<typeof talk>["words"], sessionId };
  const now = rule.said_at + 120_000;
  const keep = (note: typeof fact, sentence = note.sentence) =>
    save(ledger, w.files, t, { noteId: note.note_id, kind: note.kind, grade: note.grade, requestId: note.input_job_ids[0]!, sources: note.input_job_ids, replaces: note.replaces, replacesDigest: note.replaces === null ? null : digest("옛 글"), now }, sentence);
  // 배운 차례는 묶음의 차례와 거꾸로다.
  keep(rule);
  keep(fact);
  keep({ ...fact, note_id: sample.erase[0]! });
  must(ledger.closeLearned({ noteIds: sample.erase, cause: "dropped", now }));
  w.state.now = now;
  const asked = (await fixtureBody("learned-fetch")) as { rejected: string[]; ask: string[] };
  expect((w.ask(asked.rejected, asked.ask) as { text: string }).text).toBe(await fixtureText("learned-chunk"));

  const empty = world({ over });
  expect((empty.ask([], []) as { text: string }).text).toBe(await fixtureText("learned-chunk-empty"));
});

test("묶음의 표식은 장부의 것이고, 근거는 배운 턴의 말부터 거꾸로 적은 현관의 작업 ID 그대로다", () => {
  const w = world();
  const t = talk(w.ledger);
  const [first, second, third] = t.words.map((word) => word.owner) as [string, string, string];
  save(w.ledger, w.files, t, { requestId: third, sources: [first, third, second] });
  const { bundle } = w.ask([], []) as { bundle: LearnedBundle };
  const index = w.ledger.peekLearned({ now: SAVED_AT });
  expect(index.known && index.value.ledger).toBe(bundle.ledger);
  expect(bundle.notes[0]).toMatchObject({ input_job_ids: [third, second, first], said_at: NOW, expires_at: NOW + LEARN_RETENTION_MS, sentence: SENTENCE });
});

test("문장 하나라도 읽지 못하거나, 없거나, 꼴이 틀리면 나머지가 있어도 답하지 않는다. 다시 읽히면 둘 다 답한다", () => {
  const w = world();
  const t = talk(w.ledger);
  // 먼저 읽는 것과 나중에 읽는 것을 번호로 정한다. 어느 쪽이 깨져도 답하지 않아야 한다.
  const [kept, hurt] = sorted(save(w.ledger, w.files, t), save(w.ledger, w.files, t)) as [string, string];
  const both = { notes: [kept, hurt], erase: [] };
  expect(seenIn(w.ask([], []))).toEqual(both);
  w.state.reads.set(kept, null);
  expect(w.ask([], [])).toBeNull();
  w.state.reads.clear();
  for (const bytes of [null, bytesOf(""), bytesOf("가".repeat(201)), bytesOf("두\n줄"), bytesOf("두\u2028줄"), bytesOf("널\0"), Uint8Array.of(0xff, 0x61)]) {
    w.state.reads.set(hurt, bytes);
    expect([bytes, w.ask([], [])]).toEqual([bytes, null]);
  }
  w.state.reads.set(hurt, bytesOf("\u{1D11E}".repeat(200)));
  expect(seenIn(w.ask([], []))).toEqual(both);
  w.state.reads.clear();
  expect(w.files.remove(hurt)).toBe(true);
  expect(w.ask([], [])).toBeNull();
});

test("장부나 시계를 읽지 못하면 답하지 않고, 장부는 고장으로 표시되지 않는다", () => {
  const w = world();
  const noteId = save(w.ledger, w.files, talk(w.ledger));
  w.state.fail = "read";
  expect(w.ask([], [noteId])).toBeNull();
  w.state.fail = "";
  w.state.clock = false;
  expect(w.ask([noteId], [])).toBeNull();
  w.state.clock = true;
  expect([seenIn(w.ask([], [])), w.ledger.health()]).toEqual([{ notes: [noteId], erase: [] }, { writable: true }]);
});

test("닫은 뒤 지울 번호나 남은 문장을 읽지 못하면 답하지 않는다", () => {
  const unread = { known: false, reason: "io" } as const;
  for (const fault of ["gone", "index"]) {
    let closed = false;
    const w = world({
      over: (ledger) => ({
        closeLearned(input) {
          const result = ledger.closeLearned(input);
          closed = result.ok;
          return result;
        },
        peekLearnedGone: (q) => (closed && fault === "gone" ? unread : ledger.peekLearnedGone(q)),
        peekLearned: (q) => (closed && fault === "index" ? unread : ledger.peekLearned(q)),
      }),
    });
    const t = talk(w.ledger);
    const [kept, rejected] = [save(w.ledger, w.files, t), save(w.ledger, w.files, t)];
    expect(w.ask([rejected], [kept])).toBeNull();
    expect(rowOf(w.ledger, rejected)!.closedCause).toBe("rejected");
  }
});

test("사본의 대조를 기다리는 장부는 held로 답하고 rejected도 닫지 않는다. 대조가 끝난 뒤에 닫는다", () => {
  const w = world();
  const t = talk(w.ledger);
  const [kept, rejected] = [save(w.ledger, w.files, t), save(w.ledger, w.files, t)];
  const copy = join(tempDir(), "copy.db");
  const { snapshotId } = must(w.ledger.createSnapshot({ path: copy, maxBytes: 64 * 1024 * 1024 }));
  const restored = open(copy);
  const answer = w.answerOf(restored);
  expect(w.ask([rejected], [kept], answer)).toBe("held");
  must(restored.confirmSnapshotReconciled({ snapshotId, now: SAVED_AT }));
  expect(seenIn(w.ask([], [], answer))).toEqual({ notes: sorted(kept, rejected), erase: [] });
  expect(seenIn(w.ask([rejected], [], answer))).toEqual({ notes: [kept], erase: [] });
});

test("rejected는 몇 번을 받아도, 모르는 번호나 이미 닫힌 번호가 섞여도 같은 답이다. 병합된 줄은 닫히지 않는다", () => {
  const w = world();
  const t = talk(w.ledger);
  const at = (word: number) => ({ sources: [t.words[word]!.owner] });
  const [kept, rejected, merged, dropped] = [save(w.ledger, w.files, t), save(w.ledger, w.files, t), save(w.ledger, w.files, t, at(0)), save(w.ledger, w.files, t, at(1))];
  must(w.ledger.mergeLearned({ noteIds: [merged], now: SAVED_AT }));
  must(w.ledger.closeLearned({ noteIds: [dropped], cause: "dropped", now: SAVED_AT }));
  const asked = sorted(rejected, merged, dropped, id());
  const first = w.ask(asked, asked) as { text: string };
  expect(seenIn(first as never)).toEqual({ notes: [kept], erase: [dropped] });
  w.state.now += 1_000;
  expect((w.ask(asked, asked) as { text: string }).text).toBe(first.text);
  expect([rejected, merged, dropped].map((noteId) => rowOf(w.ledger, noteId)!.closedCause)).toEqual(["rejected", null, "dropped"]);
  expect(rowOf(w.ledger, rejected)!.closedAt).toBe(SAVED_AT);
});

test("rejected를 닫지 못하면 답하지 않는다. 다음 묻기에서 닫고 답한다", () => {
  const w = world();
  const rejected = save(w.ledger, w.files, talk(w.ledger));
  w.state.fail = "learned_close:before_commit";
  expect([w.ask([rejected], []), rowOf(w.ledger, rejected)!.closedAt]).toEqual([null, null]);
  w.state.fail = "";
  expect([seenIn(w.ask([rejected], [])), rowOf(w.ledger, rejected)!.closedCause, w.ledger.health()]).toEqual([{ notes: [], erase: [] }, "rejected", { writable: true }]);
});

test("rejected를 먼저 닫고 그 뒤에 ask를 판정한다", () => {
  const calls: string[] = [];
  const w = world({
    over: (ledger) => ({
      closeLearned: (input) => (calls.push("close"), ledger.closeLearned(input)),
      peekLearnedGone: (query) => (calls.push("gone"), ledger.peekLearnedGone(query)),
    }),
  });
  const noteId = save(w.ledger, w.files, talk(w.ledger));
  expect(seenIn(w.ask([noteId], [noteId]))).toEqual({ notes: [], erase: [] });
  expect(calls).toEqual(["close", "gone"]);
});

test("erase는 물은 번호 가운데 뺀 것, 바로잡힌 것, 거둔 말의 것 전부다. 기한이 지났거나 rejected와 겹쳐도 들고, 묻지 않은 번호와 그 밖의 번호는 없다", () => {
  const w = world();
  const t = talk(w.ledger);
  const at = (word: number) => ({ sources: [t.words[word]!.owner] });
  const keep = (word: number, over = {}) => save(w.ledger, w.files, t, { ...at(word), ...over });
  const [onlyExpired, onlyRejected] = [keep(0), keep(0)];
  const [withdrawn, both, unasked] = [keep(1), keep(1), keep(1)];
  const [dropped, replaced] = [keep(2), keep(2)];
  const waiting = keep(2, { replacing: replaced });
  must(w.ledger.closeLearned({ noteIds: [dropped], cause: "dropped", now: SAVED_AT }));
  must(w.ledger.closeLearned({ noteIds: [onlyRejected], cause: "rejected", now: SAVED_AT }));
  must(w.ledger.cancelInput(t.words[1]!.owner, SAVED_AT));
  const asked = sorted(onlyExpired, onlyRejected, withdrawn, both, dropped, replaced, waiting, id());
  const expected = { notes: [waiting], erase: sorted(withdrawn, both, dropped, replaced) };
  // 첫째와 둘째 말은 기한이 지났고 셋째 말은 1분 남았다.
  w.state.now = NOW + 60_000 + LEARN_RETENTION_MS;
  expect(seenIn(w.ask(sorted(both, unasked), asked))).toEqual(expected);
  expect(seenIn(w.ask([], asked))).toEqual(expected);
  // 정각에는 기다리는 문장도 빠진다. 기한만 지난 것이라 지울 것은 아니다.
  w.state.now += 60_000;
  expect(seenIn(w.ask([], asked))).toEqual({ ...expected, notes: [] });
});

test("상한을 넘으면 잘라 답하지 않는다: 문장 21개, 32,768바이트를 넘는 묶음", () => {
  const wide = "\u{1D11E}";
  const extra = { count: 0, at: 0 };
  const noteId = (at: number) => `00000000-0000-4000-8000-${at.toString(16).padStart(12, "0")}`;
  const w = world({
    over: (ledger) => ({
      peekLearned(query) {
        const index = ledger.peekLearned(query);
        if (!index.known) return index;
        const entries = Array.from({ length: extra.count }, (_, at) => ({
          noteId: noteId(at + 1),
          kind: "preference" as const,
          grade: "said" as const,
          sessionId: id(),
          saidAt: extra.at,
          learnedAt: extra.at,
          expiresAt: extra.at + LEARN_RETENTION_MS,
          replaces: `skills/${wide.repeat(110)}.md`,
          replacesDigest: digest("옛 글"),
          mergedAt: null,
          closedAt: null,
          closedCause: null,
          sources: [id(), id(), id()],
          withdrawn: false,
        }));
        return { known: true, value: { ...index.value, entries } };
      },
      peekLearnedGone: ({ noteIds }) => ({ known: true, value: [...noteIds] }),
    }),
  });
  for (let at = 1; at <= 21; at += 1) w.state.reads.set(noteId(at), bytesOf(wide.repeat(200)));
  const asked = Array.from({ length: 40 }, (_, at) => noteId(0x100 + at));
  Object.assign(extra, { count: 20, at: NOW });
  const full = w.ask([], asked) as { text: string; bundle: LearnedBundle };
  expect([full.bundle.notes.length, Buffer.byteLength(full.text)]).toEqual([20, 32_663]);
  // 16자리 시각이면 같은 20개가 32,783바이트다.
  extra.at = 1_000_000_000_000_000;
  expect(seenIn(w.ask([], asked))).toBeNull();
  Object.assign(extra, { count: 21, at: NOW });
  expect(seenIn(w.ask([], []))).toBeNull();
});

test("60초에 16번까지 답하고, 넘은 묻기는 rejected도 닫지 않는다. 답하지 못한 묻기도 센다", () => {
  const w = world();
  const noteId = save(w.ledger, w.files, talk(w.ledger));
  w.state.clock = false;
  expect(w.ask([], [])).toBeNull();
  w.state.clock = true;
  for (let n = 2; n <= 16; n += 1) expect([n, seenIn(w.ask([], []))]).toEqual([n, { notes: [noteId], erase: [] }]);
  expect([w.ask([noteId], []), rowOf(w.ledger, noteId)!.closedAt]).toEqual([null, null]);
  w.state.mono += WINDOW - 1;
  expect(w.ask([], [])).toBeNull();
  w.state.mono += 1;
  expect(seenIn(w.ask([noteId], []))).toEqual({ notes: [], erase: [] });
});

test("기록에는 결과의 이름과 수만 있다. 장부가 문장을 글로 던져도 답하지 않을 뿐이다", () => {
  const throwing = { on: false };
  const w = world({
    over: (ledger) => ({
      peekLearned(query) {
        if (throwing.on) throw new Error(SENTENCE);
        return ledger.peekLearned(query);
      },
    }),
  });
  const t = talk(w.ledger);
  const [dropped, rejected] = [save(w.ledger, w.files, t), save(w.ledger, w.files, t), save(w.ledger, w.files, t)];
  must(w.ledger.closeLearned({ noteIds: [dropped], cause: "dropped", now: SAVED_AT }));
  expect(w.ask([rejected], [dropped])).not.toBeNull();
  throwing.on = true;
  expect(w.ask([], [])).toBeNull();
  expect(w.logs).toEqual([
    ["learned_bundle", { outcome: "answered", closed: 1, notes: 1, erase: 1 }],
    ["learned_bundle", { outcome: "failed" }],
  ]);
});
