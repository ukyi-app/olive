// 찾기에 내주는 배운 문장(learned/answer.ts)을 실제 장부와 실제 파일로 본다: 무엇을 내주고 무엇을 가리는가, 세션의 판에서 안 병합과 삭제를 언제 적는가, 모르면 멈추는가.
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { LEARN_RETENTION_MS, type Ledger } from "../../../src/ledger/index.ts";
import type { Chosen } from "../../../src/supervisor/knowledge/knowledge.ts";
import { createLearnedSearch, LEARNED_CHARS, MERGED_LABEL, WAITING_LABEL } from "../../../src/supervisor/learned/answer.ts";
import { openLearnedFiles } from "../../../src/supervisor/learned/files.ts";
import { LEARNED_PAGE, type LearnedPorts } from "../../../src/supervisor/learned/types.ts";
import { createFileResultBackend } from "../../../src/supervisor/scheduler/result-store-file.ts";
import { beginSession, digest, id, must, NOW, open, ready, tempDir, tempPath } from "../../ledger/helpers.ts";
import { GITHUB_TOKEN } from "../../secret-scan/plants.ts";
import { commitOf } from "../knowledge/bundle.ts";
import { ask, forget } from "../memos/memo-world.ts";
import { rowOf, save, SENTENCE, talk } from "./learned-world.ts";
import { pageOf } from "./learned-page.ts";

const AT = NOW + 600_000;
const EXPIRED = NOW + 120_000 + LEARN_RETENTION_MS;
const DISK = { path: "runbooks/disk.md", text: "옛 디스크 절차" };
const RUN = id();

// 말 하나에서 저장하는 수에 상한이 있어, 글자 상한을 넘기려면 말이 많아야 한다.
function longTalk(ledger: Ledger, count: number): ReturnType<typeof talk> {
  const words = Array.from({ length: count }, (_, minute) => ask(ledger, NOW + minute * 60_000));
  const { sessionId } = beginSession(ledger, { now: NOW });
  must(ledger.setProcessedSeq({ sessionId, processedSeq: count }));
  return { words, sessionId };
}

function world(words = 3) {
  const dir = tempDir();
  const state = { fail: "", now: AT };
  const ledger = ready(open(tempPath(), { faults: { at: (point: string) => { if (point === state.fail) throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" }); } } }));
  const files = openLearnedFiles(dir, createFileResultBackend);
  const [served, logs]: [(readonly [string, readonly string[]])[], unknown[]] = [[], []];
  const make = (of: Pick<Ledger, "peekLearned" | "peekLearnedGone" | "mergeLearned" | "closeLearned"> = ledger) =>
    createLearnedSearch({ ledger: of, files, log: (event: string, fields: unknown) => void logs.push([event, fields]), serve: (runId: string, noteIds: readonly string[]) => void served.push([runId, noteIds]) } as unknown as LearnedPorts & { serve: () => void })!;
  const t = words === 3 ? talk(ledger) : longTalk(ledger, words);
  const answers = make();
  // 세션이 고른 판 하나. 같은 판은 같은 객체다.
  const edition = (lines: readonly (readonly [string, string])[] | string | null, { stale = null as Chosen["stale"], leftOut = [] as Chosen["edition"]["leftOut"] } = {}): Chosen => ({
    edition: { commit: commitOf(id()), files: [DISK, ...(lines === null ? [] : [{ path: LEARNED_PAGE, text: typeof lines === "string" ? lines : pageOf(...lines) }])], leftOut },
    stale,
  });
  const view = (chosen: Chosen, by = answers, nowAt: () => number | null = () => state.now) => by.search.view(chosen, RUN, nowAt);
  // 그 문장의 파일을 읽는 사이에 from에서 to로 바뀌는 시계. 장부를 읽을 때까지는 늘 from이다.
  const read = files.read.bind(files);
  const passing = (during: string, from: number, to: number | null) => {
    let now: number | null = from;
    files.read = (noteId) => {
      const got = read(noteId);
      if (noteId === during) now = to;
      return got;
    };
    return () => now;
  };
  return { passing, dir, state, ledger, files, served, logs, make, answers, edition, view, talk: t, save: (over?: Parameters<typeof save>[3], sentence?: string) => save(ledger, files, t, over, sentence), row: (noteId: string) => rowOf(ledger, noteId) };
}
const ids = (view: { learned: readonly { note_id: string }[] } | null) => view!.learned.map(({ note_id }) => note_id).sort();
const pageIn = (view: { files: readonly { path: string; text: string }[] } | null) => view!.files.find(({ path }) => path === LEARNED_PAGE)?.text;

test("병합 전에는 관리자가 직접 한 말 가운데 사실과 규칙만 내주고, 병합된 뒤에는 등급을 보지 않는다. 일하는 방식과 추론은 따로 싣지 않는다", () => {
  const w = world();
  const saved = (["fact", "rule", "preference", "cause"] as const).flatMap((kind, k) => (["said", "arranged"] as const).map((grade, n) => ({ kind, grade, noteId: w.save({ kind, grade, sources: [w.talk.words[(k + n) % 3]!.owner] }, `${kind} ${grade}`) })));
  const view = w.view(w.edition(null))!;
  expect(view.learned.map(({ sentence }) => sentence).sort()).toEqual(["fact said", "rule said"]);
  expect(view.learned.find(({ kind }) => kind === "fact")).toEqual({ label: WAITING_LABEL, note_id: saved[0]!.noteId, said_on: "2027-01-15", kind: "fact", replaces: null, sentence: "fact said" });
  expect([view.notShown, view.marked, JSON.stringify(view).includes("arranged")]).toEqual([0, [], false]);
  // 다른 세션의 새 판에서 모두 병합된 것을 본다. 앞 판을 쥔 세션은 그 문장을 판에서 볼 수 없다.
  const old = w.edition([]);
  w.view(old);
  expect(w.view(w.edition(saved.map(({ noteId, kind }) => [noteId, kind] as const)))!.learned).toEqual([]);
  expect(w.view(old)!.learned.map(({ label, sentence }) => [label, sentence]).sort()).toEqual(["fact arranged", "fact said", "rule arranged", "rule said"].map((sentence) => [MERGED_LABEL, sentence]));
});

test("취소하거나, 잊거나, 빼거나, 기한이 지난 문장은 내주지 않고, 병합된 글에 남은 그 줄과 표시도 없다", () => {
  const w = world();
  const mark = { replaces: DISK.path, replacesDigest: digest(DISK.text) };
  const [cancelled, forgotten, dropped, kept] = [w.save({ ...mark, sources: [w.talk.words[0]!.owner] }, "거둔 말"), w.save({ ...mark, sources: [w.talk.words[1]!.owner] }, "잊은 말"), w.save(mark, "뺀 말"), w.save({}, "남은 말")];
  const page = w.edition([[cancelled, "거둔 말"], [forgotten, "잊은 말"], [dropped, "뺀 말"], [id(), "장부가 모르는 말"]]);
  expect([w.view(w.edition(null))!.files[0]!.disputed, ids(w.view(w.edition(null)))]).toEqual([true, [cancelled, forgotten, dropped, kept].sort()]);
  must(w.ledger.cancelInput(w.talk.words[0]!.owner, AT));
  forget(w.ledger, w.talk.words[1]!.sourceRef, AT);
  must(w.ledger.closeLearned({ noteIds: [dropped], cause: "dropped", now: AT }));
  const view = w.view(page)!;
  expect([ids(view), view.marked, view.files[0]!.disputed, pageIn(view)!.match(/^- \S+ 말|^- 장부가 모르는 말/gm)]).toEqual([[kept], [], false, ["- 장부가 모르는 말"]]);
  for (const gone of ["거둔 말", "잊은 말", "뺀 말", cancelled, forgotten, dropped]) expect(JSON.stringify(view), gone).not.toContain(gone);
  w.state.now = EXPIRED;
  expect(w.view(page)!.learned).toEqual([]);
});

test("다르게 말한 글은 그 글의 지문이 같은 동안만 표시하고, 바로잡은 문장의 기한이 지나거나 PR이 닫혀도 표시는 남는다. 대상마다 가장 새것 하나다", () => {
  const w = world();
  const mark = { replaces: DISK.path, replacesDigest: digest(DISK.text) };
  const [older, newer] = [w.save({ ...mark, sources: [w.talk.words[0]!.owner] }), w.save({ ...mark, sources: [w.talk.words[2]!.owner] })];
  w.save({ replaces: "runbooks/gone.md", replacesDigest: digest("없는 글") });
  const seen = (chosen = w.edition(null)) => [w.view(chosen)!.marked, w.view(chosen)!.files[0]!.disputed];
  const shown = (by: string) => [[{ target: DISK.path, by, said_on: "2027-01-15" }], true];
  expect(seen()).toEqual(shown(newer));
  // 표시가 남은 문장은 거절되거나 기한이 지나도 장부의 색인에 남는다. 정리가 파일을 지운 뒤에도 못 본 것으로 세지 않는다.
  const corrected = () => {
    const view = w.view(w.edition(null))!;
    return [ids(view).filter((noteId) => noteId === older || noteId === newer), view.notShown];
  };
  expect(corrected()).toEqual([[older, newer].sort(), 0]);
  w.state.now = EXPIRED;
  expect(corrected()).toEqual([[], 0]);
  w.state.now = AT;
  must(w.ledger.closeLearned({ noteIds: [older, newer], cause: "rejected", now: AT }));
  expect(corrected()).toEqual([[], 0]);
  for (const noteId of [older, newer]) expect(w.files.remove(noteId)).toBe(true);
  expect(corrected()).toEqual([[], 0]);
  w.state.now = EXPIRED;
  expect([seen(), corrected()]).toEqual([shown(newer), [[], 0]]);
  const fixed = w.edition(null);
  expect(seen({ ...fixed, edition: { ...fixed.edition, files: [{ ...DISK, text: "고친 디스크 절차" }] } })).toEqual([[], false]);
  must(w.ledger.unmarkLearned({ noteId: newer }));
  expect(seen()).toEqual(shown(older));
});

test("바로잡은 배운 문장은 병합된 글의 줄에서도, 판에 없는 병합된 문장에서도 빠지고 표시의 대상이 된다. 표시를 거두면 돌아온다", () => {
  const w = world();
  const wrong = w.save({ sources: [w.talk.words[0]!.owner] }, "틀린 문장");
  const without = w.edition([]);
  w.view(without);
  const page = w.edition([[wrong, "틀린 문장"]]);
  w.view(page);
  const right = w.save({ replaces: wrong }, "바로잡은 문장");
  for (const chosen of [page, without]) {
    const view = w.view(chosen)!;
    expect([ids(view), view.marked.map(({ target, by }) => [target, by]), JSON.stringify(view).includes("틀린 문장")]).toEqual([[right], [[wrong, right]], false]);
  }
  must(w.ledger.unmarkLearned({ noteId: right }));
  expect([pageIn(w.view(page))!.includes("틀린 문장"), ids(w.view(without))]).toEqual([true, [wrong, right].sort()]);
});

test("새 판에서 병합된 것을 안 뒤에도 앞 판을 쥔 세션은 그 문장을 병합된 것으로 계속 쓴다: 기한이 지나도 남고 옛 글은 그대로 가려지며, 닫히지 않는다", () => {
  const w = world();
  const noteId = w.save({ replaces: DISK.path, replacesDigest: digest(DISK.text) });
  const old = w.edition([]);
  expect(w.view(old)!.learned.map(({ label }) => label)).toEqual([WAITING_LABEL]);
  w.view(w.edition([[noteId, SENTENCE]]));
  for (const now of [AT, EXPIRED]) {
    w.state.now = now;
    const view = w.view(old)!;
    expect([view.learned.map(({ label, note_id }) => [label, note_id]), view.files[0]!.disputed, w.row(noteId)!.closedAt]).toEqual([[[MERGED_LABEL, noteId]], true, null]);
  }
});

test("병합됐던 문장이 새 판에 없으면 닫고 그 답부터 내주지 않는다. 글이 통째로 없거나, 꼴이 틀렸거나, 앞 판이면 닫지도 병합으로 적지도 않는다", () => {
  const w = world();
  const [gone, waiting] = [w.save({ replaces: DISK.path, replacesDigest: digest(DISK.text) }, "지운 문장"), w.save({}, "새 문장")];
  w.view(w.edition([[gone, "지운 문장"]]));
  const unsure = [
    w.edition(null),
    w.edition(null, { leftOut: [{ path: LEARNED_PAGE, reason: "withheld" }] }),
    w.edition(`${pageOf([waiting, "새 문장"])}- 손으로 더한 줄\n`),
    w.edition([[waiting, "새 문장"]], { stale: "timeout" }),
  ];
  for (const chosen of unsure) {
    // 세 번째까지는 배운 글을 읽지 못한 판이라 병합된 문장이 나가지 않는다. 마지막은 읽은 앞 판이라 그대로 나간다.
    expect(ids(w.view(chosen)!).includes(gone)).toBe(chosen === unsure[3]);
    expect([w.row(gone)!.closedAt, w.ledger.peekLearned({ now: AT })]).toMatchObject([null, { value: { entries: expect.arrayContaining([expect.objectContaining({ noteId: waiting, mergedAt: null })]) } }]);
  }
  const view = w.view(w.edition([]))!;
  expect([ids(view), view.files[0]!.disputed, w.row(gone)]).toEqual([[waiting], false, { closedAt: AT, closedCause: "dropped", replaces: null, replacesDigest: null }]);
  expect(w.logs).toEqual([["learned_count", { event: "merged" }], ["learned_page", { result: "malformed" }], ["learned_count", { event: "dropped" }]]);
});

test("머리 뒤의 여분 빈 줄은 삭제의 근거가 아니다", () => {
  const w = world();
  const gone = w.save();
  w.view(w.edition([[gone, SENTENCE]]));
  expect(pageIn(w.view(w.edition(`${pageOf()}\n`)))).toBeUndefined();
  expect(w.row(gone)!.closedAt).toBeNull();
});

test("읽는 사이에 기한이 지난 문장은 답에도 내준 것에도 없고 못 본 것으로도 세지 않는다. 표시와 병합된 문장은 남는다. 끝의 시각을 읽지 못하면 모름이다", () => {
  const w = world();
  const [merged, waiting] = [w.save({}, "병합된 문장"), w.save({ replaces: DISK.path, replacesDigest: digest(DISK.text) })];
  const old = w.edition([]);
  w.view(old);
  w.view(w.edition([[merged, "병합된 문장"]]));
  const passing = (to: number | null) => w.passing(waiting, EXPIRED - 1, to);
  w.served.length = 0;
  expect(ids(w.view(old, w.answers, passing(EXPIRED - 1)))).toEqual([merged, waiting].sort());
  const view = w.view(old, w.answers, passing(EXPIRED))!;
  expect([ids(view), view.notShown, view.marked.map(({ by }) => by), view.files[0]!.disputed]).toEqual([[merged], 0, [waiting], true]);
  expect(w.view(old, w.answers, passing(null))).toBeNull();
  expect(w.served.map(([, noteIds]) => [...noteIds].sort())).toEqual([[merged, waiting].sort(), [merged]]);
});

test("자리가 없어 싣지 못한 문장도 읽는 사이에 기한이 지나면 못 본 것으로 세지 않는다", () => {
  const w = world(6);
  const oldest = w.save({ sources: [w.talk.words[0]!.owner] }, "옛".repeat(200));
  for (let n = 0; n < LEARNED_CHARS / 200; n += 1) w.save({ sources: [w.talk.words[1 + Math.floor(n / 3)]!.owner] }, "새".repeat(200));
  const due = NOW + LEARN_RETENTION_MS;
  const seen = (to: number) => {
    const view = w.view(w.edition(null), w.answers, w.passing(oldest, due - 1, to))!;
    return [view.learned.length, ids(view).includes(oldest), view.notShown];
  };
  expect([seen(due - 1), seen(due)]).toEqual([[15, false, 1], [15, false, 0]]);
});

test("꼴이 틀린 글은 통째로 빼고, 거기 있을 수 있는 병합된 문장을 따로 싣지 않는다. 기다리는 문장은 그대로 나간다", () => {
  const w = world();
  const [merged, waiting] = [w.save({}, "병합된 문장"), w.save({}, "기다리는 문장")];
  w.view(w.edition([[merged, "병합된 문장"]]));
  const view = w.view(w.edition(`${pageOf([merged, "병합된 문장"])}- 손으로 더한 줄\n`))!;
  expect([ids(view), view.files.map(({ path }) => path), w.answers.merged.inEdition()]).toEqual([[waiting], [DISK.path], null]);
  w.view(w.edition([[merged, "병합된 문장"]]));
  expect(w.answers.merged.inEdition()).toEqual(new Set([merged]));
  w.view(w.edition(null));
  expect(w.answers.merged.inEdition()).toEqual(new Set());
});

test("장부를 읽지 못하거나 사본의 대조를 기다리면 모름이고, 장부에 적지도 내준 것을 적지도 않는다", () => {
  const w = world();
  const noteId = w.save();
  const page = w.edition([[noteId, SENTENCE]]);
  for (const broken of [
    { peekLearned: () => ({ known: false }) },
    { peekLearned: (query: { now: number }) => { const read = w.ledger.peekLearned(query); return read.known ? { ...read, value: { ...read.value, held: true } } : read; } },
  ] as Partial<Ledger>[]) {
    const calls: string[] = [];
    const ledger = { peekLearned: broken.peekLearned!, peekLearnedGone: w.ledger.peekLearnedGone.bind(w.ledger), mergeLearned: () => (calls.push("merge"), { ok: true, merged: [] }), closeLearned: () => (calls.push("close"), { ok: true, closed: [] }) } as unknown as Ledger;
    expect([w.view(page, w.make(ledger)), calls]).toEqual([null, []]);
  }
  const blind = { peekLearned: w.ledger.peekLearned.bind(w.ledger), peekLearnedGone: () => ({ known: false }), mergeLearned: w.ledger.mergeLearned.bind(w.ledger), closeLearned: w.ledger.closeLearned.bind(w.ledger) } as unknown as Ledger;
  expect([w.view(page, w.make(blind)), w.served]).toEqual([null, []]);
});

test("병합과 삭제를 장부에 적지 못해도 답은 나가고 지운 문장과 그 표시는 빠진다. 같은 판의 다음 물음에서 다시 적고, 그사이 앞 판으로는 적지 않는다", () => {
  const w = world();
  const [gone, fresh] = [w.save({ replaces: DISK.path, replacesDigest: digest(DISK.text) }, "지운 문장"), w.save({}, "새 문장")];
  const old = w.edition([[gone, "지운 문장"]]);
  w.view(old);
  const next = w.edition([[fresh, "새 문장"]]);
  w.state.fail = "learned_merge:before_commit";
  const merging = w.view(next)!;
  expect([ids(merging), merging.files[0]!.disputed, pageIn(merging)!.includes("새 문장")]).toEqual([[], false, true]);
  w.state.fail = "learned_close:before_commit";
  expect([ids(w.view(next)), w.row(gone)!.closedCause]).toEqual([[], "dropped"]);
  w.state.fail = "";
  const [late] = [w.save({}, "늦은 문장")];
  const last = w.edition([[fresh, "새 문장"], [late, "늦은 문장"]]);
  w.view(last);
  const emptied = w.edition([]);
  w.state.fail = "learned_close:before_commit";
  expect([ids(w.view(emptied)), w.row(fresh)!.closedAt, w.row(late)!.closedAt]).toEqual([[], null, null]);
  w.state.fail = "";
  w.view(old);
  expect([w.row(fresh)!.closedAt, w.row(late)!.closedAt]).toEqual([null, null]);
  w.view(emptied);
  expect([w.row(fresh)!.closedCause, w.row(late)!.closedCause]).toEqual(["dropped", "dropped"]);
});

test("새것부터 글자 상한까지만 싣고 넘친 것, 읽지 못한 것, 나중에 비밀로 보게 된 것은 수로 남긴다", () => {
  const w = world(6);
  // 여섯 말에서 셋씩, 모두 200자다. 가장 새것 하나에는 표시가 있고 그 대상의 글자도 센다.
  const saved = Array.from({ length: 18 }, (_, n) => {
    const word = 5 - Math.floor(n / 3);
    return w.save({ sources: [w.talk.words[word]!.owner], now: AT + n, ...(n === 0 ? { replaces: DISK.path, replacesDigest: digest(DISK.text) } : {}) }, `말${word} `.padEnd(200, "가"));
  });
  const fits = Math.floor((LEARNED_CHARS - DISK.path.length) / 200);
  const seen = () => {
    const view = w.view(w.edition(null))!;
    return [view.learned.map(({ sentence }) => sentence.slice(0, 2)).join(" "), view.learned.length, view.notShown];
  };
  expect([fits, seen()]).toEqual([14, ["말5 말5 말5 말4 말4 말4 말3 말3 말3 말2 말2 말2 말1 말1", 14, 4]]);
  // 첫째의 파일이 사라지고 둘째의 글에 비밀이 들었다. 그 자리는 다음 문장의 것이다.
  expect(w.files.remove(saved[0]!)).toBe(true);
  writeFileSync(join(w.dir, "learned", saved[1]!), `열쇠는 ${GITHUB_TOKEN} 이다`);
  expect(seen()).toEqual(["말5 말4 말4 말4 말3 말3 말3 말2 말2 말2 말1 말1 말1 말0 말0", 15, 3]);
  expect(JSON.stringify([w.view(w.edition(null)), w.logs])).not.toContain(GITHUB_TOKEN);
});

test("내준 번호를 모두 적는다: 따로 실은 문장과, 병합된 글에 남은 줄이다. 가린 줄과 싣지 못한 문장은 적지 않는다", () => {
  const w = world();
  const [inPage, waiting, hidden, arranged] = [w.save({}, "글에 있는 문장"), w.save({ sources: [w.talk.words[1]!.owner] }, "기다리는 문장"), w.save({ sources: [w.talk.words[0]!.owner] }, "가린 문장"), w.save({ grade: "arranged", sources: [w.talk.words[1]!.owner] }, "정리한 문장")];
  must(w.ledger.closeLearned({ noteIds: [hidden], cause: "dropped", now: AT }));
  const stranger = id();
  w.view(w.edition([[inPage, "글에 있는 문장"], [hidden, "가린 문장"], [stranger, "장부가 모르는 문장"]]));
  expect(w.served.map(([run, noteIds]) => [run, [...noteIds].sort()])).toEqual([[RUN, [inPage, waiting, stranger].sort()]]);
  expect(arranged).not.toBe(waiting);
});

test("내준 것을 적을 데가 없는 감독은 배운 문장을 내주지 않고, 기록에는 문장도 번호도 없다", () => {
  const w = world();
  expect(createLearnedSearch({ serve: undefined } as LearnedPorts & { serve: undefined })).toBeUndefined();
  const noteId = w.save();
  w.view(w.edition([[noteId, SENTENCE]]));
  w.view(w.edition([]));
  w.view(w.edition(`${pageOf([noteId, SENTENCE])}x\n`));
  expect(w.logs.length).toBe(3);
  for (const word of [SENTENCE, noteId, LEARNED_PAGE]) expect(JSON.stringify(w.logs)).not.toContain(word);
});
