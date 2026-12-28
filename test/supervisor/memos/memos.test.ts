// 진단 메모의 담기, 읽기, 지우기. 실제 장부와 실제 파일을 쓰고 시계만 당긴다. 조립에 이은 것은 memos-boot.test.ts가 본다.
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Result } from "../../../src/contract/v1/index.ts";
import { failureItem } from "../../../src/diagnosis/failure.ts";
import { LIMITS } from "../../../src/diagnosis/limits.ts";
import { buildResult } from "../../../src/diagnosis/memo.ts";
import type { QueryRecord } from "../../../src/diagnosis/shared.ts";
import { memoOf } from "../../../src/supervisor/memos/content.ts";
import { MEMO_DIR, openMemoFiles } from "../../../src/supervisor/memos/files.ts";
import { createMemoKeeper, createMemoSweep, listMemos, MEMO_HOLD_MAX_MS, MEMO_SWEEP_MAX, type MemoNote } from "../../../src/supervisor/memos/memos.ts";
import { WITHHELD_SUMMARY } from "../../../src/supervisor/scheduler/result-release.ts";
import { createFileResultBackend, nodeFilePort } from "../../../src/supervisor/scheduler/result-store-file.ts";
import { deleteStored, sweepResults } from "../../../src/supervisor/scheduler/result-store.ts";
import { beginSession, id, must, NOW, open, ready, tempDir, tempPath } from "../../ledger/helpers.ts";
import { GITHUB_TOKEN } from "../../secret-scan/plants.ts";
import { ask, DAY, diagnosis, forget, HOUR, memoPath, QUESTION, readKept, result } from "./memo-world.ts";

const EXPIRY = NOW + 30 * DAY;

function world(max?: number) {
  const [path, dir] = [tempPath(), tempDir()];
  const fault = { ledger: "", file: "", calls: false };
  const time = { now: NOW };
  const notes: MemoNote[] = [];
  const log = (_: "memo_keep", note: MemoNote) => void notes.push(note);
  const io = () => Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" });
  const openIt = () => open(path, { clock: () => time.now, faults: { at: (point) => { if (point === fault.ledger) throw io(); } } });
  // 메모 폴더의 그 파일 호출만 실패한다.
  const broken = (call: string, file: string) => { if (fault.file === call && file.includes(MEMO_DIR)) throw Object.assign(new Error("EIO"), { code: "EIO" }); };
  const files = openMemoFiles(dir, (options) =>
    createFileResultBackend({ ...options, files: { ...nodeFilePort, link: (from, to) => (broken("link", to), nodeFilePort.link(from, to)), unlink: (file) => (broken("unlink", file), nodeFilePort.unlink(file)), readdir: (file) => (broken("readdir", file), nodeFilePort.readdir(file)) } }),
  );
  const made = createFileResultBackend({ dir, maxRecordBytes: 32_768 });
  if (made.status !== "ok") throw new Error(made.reason);
  const { backend } = made;
  let ledger = ready(openIt());
  const first = ask(ledger);
  const { sessionId } = beginSession(ledger);
  must(ledger.setProcessedSeq({ sessionId, processedSeq: 1 }));
  const start = () => createMemoKeeper({ ledger, backend, files, clock: { peek: () => ({ state: "ok", at: time.now }) }, callsOpen: () => fault.calls, log, ...(max === undefined ? {} : { max }) });
  let keeper = start();
  const w = {
    dir,
    fault,
    time,
    notes,
    files,
    backend,
    sessionId,
    first,
    get ledger() {
      return ledger;
    },
    get keeper() {
      return keeper;
    },
    // 이어받기 한 번과 기다리는 실행 전부.
    settle: (runId?: string) => {
      if (runId !== undefined) keeper.resultSettled(runId);
      const from = notes.length;
      for (let i = 0; i < 10; i += 1) keeper.tick();
      return notes.slice(from).map(({ outcome, reason }) => (reason === null ? outcome : `${outcome}:${reason}`));
    },
    // 죽었다 다시 뜬다. 메모리의 줄은 사라지고 장부와 파일만 남는다.
    restart() {
      ledger.close();
      Object.assign(fault, { ledger: "", file: "", calls: false });
      ledger = ready(openIt());
      keeper = start();
    },
    sweep: (purge = false) => createMemoSweep({ ledger, files, purge, log })(time.now),
    read: (runId: string, now = time.now) => readKept({ ledger, files }, { runId, now }),
    list: (now = time.now) => listMemos(ledger, now),
    rows: () => {
      const read = ledger.peekMemos({ now: time.now });
      if (!read.known) throw new Error(read.reason);
      return read.value.entries.map(({ runId, open }) => [runId, open]);
    },
    onDisk: () => (existsSync(`${dir}/${MEMO_DIR}`) ? readdirSync(`${dir}/${MEMO_DIR}`).sort() : null),
    // 이 세션의 첫 말로 부탁한 진단. 정리까지 마쳤다.
    done(value: Result = result(), question = QUESTION) {
      const run = diagnosis(ledger, backend, { owner: first.owner, sessionId, question, now: time.now });
      run.report(value);
      run.finish();
      return run;
    },
  };
  return w;
}

// ---- 무엇을 담는가 ----

test("진단이 만드는 모든 줄 가운데 조회문이 든 줄은 빼고, 못 본 것이 있었다는 사실은 남긴다", () => {
  const query = (over: Partial<QueryRecord> = {}): QueryRecord => ({ family: "logs", target: '{app="결제"}', window: null, outcome: "ok", code: null, next: null, cursor: null, ...over });
  const full = buildResult({
    text: "요약: 끝\n관찰: 하나\n추정: 둘\n못 본 것: 셋\n다음: 넷",
    queries: [query(), query({ outcome: "partial", next: "c1", target: '{app="고객"}' }), query({ family: "metrics", outcome: "failed", code: "no_answer" })],
    stop: "queries",
    complete: true,
    forbidden: [],
    limits: LIMITS,
  } as never);
  expect(full.items.filter(({ text }) => text.includes("app=")).map(({ text }) => text.split(":")[0])).toEqual(["못 본 것", "본 곳"]);
  const made = memoOf(full);
  if ("skip" in made) throw new Error(made.skip);
  expect(JSON.stringify(made.memo)).not.toContain("app=");
  // 뺀 것은 "본 곳" 하나이고 나머지 줄은 차례까지 그대로다.
  expect(made.memo.items.map(({ text }) => text)).toEqual(full.items.map(({ text }) => text).filter((text) => !text.startsWith("본 곳: ")).map((text) => text.replace(/일부만 봤다: .*$/, "일부만 봤다")));
  expect(made.memo.items.some(({ text }) => text === "못 본 것: 조회 1번은 답의 일부만 봤다")).toBe(true);
});

test("모르는 이름표의 줄과 참조는 싣지 않는다", () => {
  const more = result({
    items: [...result().items, { kind: "finding", text: "새 이름표: 무엇" }, { kind: "finding", text: "이름표 없는 글" }],
    refs: [{ kind: "log", ref: "https://example.com/1", digest: null }] as never,
  });
  expect(memoOf(more)).toEqual({ memo: result() });
});

test("실패한 진단과 비밀로 막힌 결과는 담지 않는다", () => {
  const failed = result({ items: [...result().items, failureItem({ cause: "usage_limit_reached", opensAt: null })!] });
  expect(memoOf(failed)).toEqual({ skip: "not_completed" });
  expect(memoOf(result({ outcome: "failed" }))).toEqual({ skip: "not_completed" });
  expect(memoOf(result({ role: "isolated_reader" }))).toEqual({ skip: "not_completed" });
  expect(memoOf(result({ summary: WITHHELD_SUMMARY, items: [] }))).toEqual({ skip: "withheld" });
});

// ---- 담기와 읽기 ----

test("확정된 진단의 메모가 남고, 원래 결과와 질문이 지워진 뒤에도 읽힌다. 장부와 기록에는 글이 없다", () => {
  const w = world();
  const run = w.done();
  expect(w.settle(run.runId)).toEqual(["kept"]);
  const memo = { status: "ok" as const, runId: run.runId, askedAt: NOW, keptAt: NOW, expiresAt: EXPIRY, summary: result().summary, items: result().items };
  expect(w.read(run.runId)).toEqual(memo);
  expect(w.list()).toEqual({ status: "ok", memos: [expect.objectContaining({ runId: run.runId, askedAt: NOW, keptAt: NOW, expiresAt: EXPIRY })] });
  w.time.now = NOW + 8 * DAY;
  const swept = sweepResults(w.backend, { now: w.time.now }, { ended: (now) => w.ledger.peekEndedInputs({ now, scope: "result" }) });
  expect(swept).toMatchObject({ status: "ok", deleted: [expect.any(String)] });
  expect(deleteStored(w.backend, run.brief).status).toBe("deleted");
  expect(w.sweep()).toEqual({ deleted: [], failed: [], held: [] });
  expect(w.read(run.runId)).toEqual(memo);
  expect(JSON.stringify([w.notes, w.rows()])).not.toContain("web-0");
});

test("같은 결과가 두 번 오거나 다시 떠도 메모는 하나이고 기한은 늘지 않는다", () => {
  const w = world();
  const run = w.done();
  w.keeper.resultSettled(run.runId);
  expect(w.settle(run.runId)).toEqual(["kept"]);
  const [memo, bytes] = [w.read(run.runId), readFileSync(memoPath(w.dir, run.runId))];
  w.time.now = NOW + DAY;
  expect(w.settle(run.runId)).toEqual([]);
  w.restart();
  expect(w.settle(run.runId)).toEqual([]);
  expect(w.read(run.runId)).toEqual(memo);
  expect(readFileSync(memoPath(w.dir, run.runId))).toEqual(bytes);
});

test("질문과 시각이 겹치거나 질문을 그대로 옮긴 요약과 줄도 바꾸지 않고 담는다. 질문의 파일이 없어도 같다", () => {
  const question = "12-28 05:40 한국 시간에 울린 디스크 경보의 원인을 찾아 줘. 결제 화면이 자꾸 멈춘다고 한다";
  const cases: [question: string, answer: Result][] = [
    // 시각만 겹친다.
    [question, result({ summary: "12-28 05:40 한국 시간에 이미지 캐시가 디스크를 채웠다.", items: [{ kind: "finding", text: "관찰: 12-28 05:40 한국 시간에 사용률이 91%였다." }] })],
    // 질문의 문구 그대로다.
    [question, result({ summary: question, items: [{ kind: "finding", text: `관찰: ${question}` }, { kind: "question", text: "추정: 결제 화면이 자꾸 멈춘다고 한다" }] })],
    // 두세 낱말짜리 문장이 통째로 들어 있다.
    ["web-0 봐줘. 언제 다시 떴어?", result({ items: [{ kind: "finding", text: "관찰: web-0 봐줘 라고 했다." }, { kind: "question", text: "추정: 언제 다시 떴어 라는 물음의 답은 05:40이다." }] })],
  ];
  for (const lost of [false, true]) {
    for (const [asked, answer] of cases) {
      const w = world();
      const run = w.done(answer, asked);
      if (lost) expect(deleteStored(w.backend, run.brief).status).toBe("deleted");
      expect(w.settle(run.runId)).toEqual(["kept"]);
      expect(w.read(run.runId)).toMatchObject({ status: "ok", summary: answer.summary, items: answer.items });
    }
  }
});

test("비밀은 가린 뒤에 담는다", () => {
  const w = world();
  const run = w.done(result({ summary: `토큰은 ${GITHUB_TOKEN} 이다` }));
  expect(w.settle(run.runId)).toEqual(["kept"]);
  const bytes = readFileSync(memoPath(w.dir, run.runId), "utf8");
  expect(bytes).toContain("[masked:");
  expect(bytes).not.toContain(GITHUB_TOKEN);
});

test("부탁한 말이나 같은 세션의 앞말의 원문 기한이 지난 진단은 뒤늦게 담지 않는다. 기한은 정각부터다", () => {
  const EXPIRED = NOW + 7 * DAY;
  for (const [asked, at, want] of [["first", EXPIRED - 1, "kept"], ["first", EXPIRED, "skipped:expired"], ["later", EXPIRED - 1, "kept"], ["later", EXPIRED, "skipped:expired"]] as const) {
    const w = world();
    const later = ask(w.ledger, NOW + DAY);
    must(w.ledger.setProcessedSeq({ sessionId: w.sessionId, processedSeq: 2 }));
    const run = diagnosis(w.ledger, w.backend, { owner: (asked === "first" ? w.first : later).owner, sessionId: w.sessionId, now: NOW + DAY });
    run.report();
    w.time.now = at;
    expect([asked, at, w.settle(run.runId)]).toEqual([asked, at, [want]]);
    expect(w.onDisk()).toEqual(want === "kept" ? [run.runId] : null);
  }
});

test("본체에 넣지 않은 것으로 기억된 앞말의 원문 기한도 본다. 그 기한이 지나면 같은 세션의 진단을 담지 않는다", () => {
  const EXPIRED = NOW + HOUR;
  for (const [at, want] of [[EXPIRED - 1, "kept"], [EXPIRED, "skipped:expired"]] as const) {
    const w = world();
    const passed = ask(w.ledger, NOW, EXPIRED);
    must(w.ledger.cancelInput(passed.owner, NOW));
    const { owner } = ask(w.ledger);
    must(w.ledger.setProcessedSeq({ sessionId: w.sessionId, processedSeq: 3, unsettled: [3] }));
    // 넣지 않은 말을 빼고 읽으면 부탁한 말(owner)은 끝나지 않았다. 끝난 것으로 나오면 아래 단언은 그 말을 세는지 가르지 못한다.
    expect(w.ledger.peekEndedInputs({ now: EXPIRED, scope: "session" })).toEqual({ known: true, value: [passed.owner] });
    const run = diagnosis(w.ledger, w.backend, { owner, sessionId: w.sessionId });
    run.report();
    w.time.now = at;
    expect([at, w.settle(run.runId)]).toEqual([at, [want]]);
    expect(w.onDisk()).toEqual(want === "kept" ? [run.runId] : null);
  }
});

test("만료는 부탁받은 때부터 30일 정각이다. 늦게 끝난 진단도 같다", () => {
  const w = world();
  w.time.now = NOW + 6 * DAY;
  const run = w.done();
  expect(w.settle(run.runId)).toEqual(["kept"]);
  expect(w.read(run.runId, EXPIRY - 1)).toMatchObject({ status: "ok", keptAt: NOW + 6 * DAY, expiresAt: EXPIRY });
  expect([w.read(run.runId, EXPIRY), w.list(EXPIRY)]).toEqual([{ status: "absent" }, { status: "ok", memos: [] }]);
  w.time.now = EXPIRY - 1;
  expect(w.sweep()).toMatchObject({ deleted: [] });
  expect(w.onDisk()).toEqual([run.runId]);
  w.time.now = EXPIRY;
  expect(w.sweep()).toEqual({ deleted: [run.runId], failed: [], held: [] });
  expect([w.onDisk(), w.rows()]).toEqual([[], []]);
});

// ---- 잊기 ----

test("부탁한 말이나 같은 세션의 말을 잊거나 부탁을 취소하면 바로 읽히지 않고 다음 정리에 사라진다. 다른 세션의 말은 상관없다", () => {
  for (const [name, gone] of [["그 말을 잊음", true], ["같은 세션의 말을 잊음", true], ["취소", true], ["다른 세션의 말을 잊음", false], ["같은 세션의 다른 말을 취소", false]] as const) {
    const w = world();
    const beside = ask(w.ledger);
    must(w.ledger.setProcessedSeq({ sessionId: w.sessionId, processedSeq: 2 }));
    const run = w.done();
    expect(w.settle(run.runId), name).toEqual(["kept"]);
    if (name === "그 말을 잊음") forget(w.ledger, w.first.sourceRef);
    else if (name === "같은 세션의 말을 잊음") forget(w.ledger, beside.sourceRef);
    else if (name === "취소") must(w.ledger.cancelInput(w.first.owner, NOW));
    else if (name === "같은 세션의 다른 말을 취소") must(w.ledger.cancelInput(beside.owner, NOW));
    else {
      const session = w.ledger.listRuns();
      if (!session.known) throw new Error("장부");
      const previous = session.value.find(({ kind }) => kind === "session")!;
      const other = ask(w.ledger);
      const next = beginSession(w.ledger, { previous });
      must(w.ledger.setProcessedSeq({ sessionId: next.sessionId, processedSeq: 3 }));
      forget(w.ledger, other.sourceRef);
    }
    expect(w.read(run.runId).status, name).toBe(gone ? "absent" : "ok");
    expect(w.sweep(), name).toEqual({ deleted: gone ? [run.runId] : [], failed: [], held: [] });
    expect([w.onDisk(), w.rows()], name).toEqual(gone ? [[], []] : [[run.runId], [[run.runId, true]]]);
  }
});

test("잊거나 취소한 뒤에 늦게 온 결과는 메모를 만들지 못한다. 다시 떠도 같다", () => {
  for (const how of ["forget", "beside", "cancel"] as const) {
    const w = world();
    const beside = ask(w.ledger);
    must(w.ledger.setProcessedSeq({ sessionId: w.sessionId, processedSeq: 2 }));
    const run = diagnosis(w.ledger, w.backend, { owner: w.first.owner, sessionId: w.sessionId });
    if (how === "cancel") must(w.ledger.cancelInput(w.first.owner, NOW));
    else forget(w.ledger, how === "forget" ? w.first.sourceRef : beside.sourceRef);
    run.report();
    expect(w.settle(run.runId), how).toEqual(["skipped:withdrawn"]);
    w.restart();
    w.settle();
    expect([w.onDisk(), w.rows()], how).toEqual([null, []]);
  }
});

test("파일을 쓴 뒤 색인에 적기 전에 잊은 것도 마지막 문이 막고, 남은 파일은 읽히지 않고 지워진다", () => {
  const w = world();
  const run = w.done();
  const put = w.files.put.bind(w.files);
  const files = { list: w.files.list, put: (runId: string, bytes: Uint8Array) => (forget(w.ledger, w.first.sourceRef), put(runId, bytes)) };
  const notes: MemoNote[] = [];
  const keeper = createMemoKeeper({ ledger: w.ledger, backend: w.backend, files, clock: { peek: () => ({ state: "ok", at: NOW }) }, callsOpen: () => false, log: (_, note) => void notes.push(note) });
  for (let i = 0; i < 3; i += 1) keeper.tick();
  expect(notes).toEqual([{ runId: run.runId, outcome: "skipped", reason: "withdrawn" }]);
  expect([w.onDisk(), w.read(run.runId)]).toEqual([[run.runId], { status: "absent" }]);
  expect(w.sweep()).toEqual({ deleted: [run.runId], failed: [], held: [] });
  expect(w.onDisk()).toEqual([]);
});

test("잊었는지를 읽지 못하면 담지 않고, 읽어 주지도 지우지도 않으며, 장부를 고장으로 표시하지 않는다", () => {
  const w = world();
  const kept = w.done();
  w.settle(kept.runId);
  const late = w.done();
  for (const point of ["memo_forget_read", "read"]) {
    w.fault.ledger = point;
    expect(w.settle(late.runId), point).toEqual(["failed:ledger_unread"]);
    expect([w.read(kept.runId), w.list(), w.sweep()], point).toEqual([{ status: "unknown" }, { status: "unknown" }, "ledger"]);
    w.fault.ledger = "";
    expect(w.ledger.health(), point).toEqual({ writable: true });
    expect(w.onDisk(), point).toEqual([kept.runId]);
  }
});

test("세션의 기한만 읽지 못해도 담지 않는다. 파일도 색인의 줄도 없고, 다시 떠서 읽으면 담는다", () => {
  const w = world();
  const run = w.done();
  w.ledger.peekEndedInputs = () => ({ known: false, reason: "io" });
  expect(w.settle(run.runId)).toEqual(["failed:ledger_unread"]);
  expect([w.onDisk(), w.rows()]).toEqual([null, []]);
  w.restart();
  expect(w.settle()).toEqual(["kept"]);
});

// ---- 중간에 죽음 ----

test("담는 도중에 죽으면 읽히지 않고, 다시 뜬 감독이 한 번 담는다", () => {
  for (const at of ["link", "memo_record:before_commit"] as const) {
    const w = world();
    const run = w.done();
    if (at === "link") w.fault.file = at;
    else w.fault.ledger = at;
    expect(w.settle(run.runId), at).toEqual([at === "link" ? "failed:store" : "failed:ledger_unwritable"]);
    expect([w.read(run.runId), w.ledger.health()], at).toEqual([{ status: "absent" }, { writable: true }]);
    w.restart();
    expect(w.settle(), at).toEqual(["kept"]);
    expect([w.read(run.runId).status, w.onDisk()], at).toEqual(["ok", [run.runId]]);
  }
});

test("색인에 적히지 못하고 남은 파일과 쓰다 끊긴 임시 파일은 정리가 지우고, 바이트가 다른 앞의 파일은 새로 쓴다", () => {
  const w = world();
  const [stray, partial] = [id(), id()];
  mkdirSync(`${w.dir}/${MEMO_DIR}`);
  writeFileSync(memoPath(w.dir, stray), "줄 없는 글");
  writeFileSync(memoPath(w.dir, `.${partial}.partial`), "쓰다");
  const swept = w.sweep();
  expect(typeof swept === "object" && [...swept.deleted].sort()).toEqual([stray, partial].sort());
  expect(w.onDisk()).toEqual([]);
  const run = w.done();
  writeFileSync(memoPath(w.dir, run.runId), "앞 규칙으로 만든 글");
  expect(w.settle(run.runId)).toEqual(["kept"]);
  expect(w.read(run.runId)).toMatchObject({ status: "ok", summary: result().summary });
});

test("지우는 도중에 죽어도 읽히지 않고, 다시 뜬 뒤의 정리가 끝까지 지운다", () => {
  for (const at of ["memo_close:before_commit", "readdir", "unlink", "memo_erase:before_commit"] as const) {
    const w = world();
    const run = w.done();
    w.settle(run.runId);
    // 만료 전에 지우기로 한 메모다. 닫힌 줄 말고는 읽히지 않을 까닭이 없다.
    if (at.startsWith("memo")) w.fault.ledger = at;
    else w.fault.file = at;
    const swept = w.sweep(true);
    expect(swept, at).toEqual(at === "memo_close:before_commit" ? "ledger" : at === "readdir" ? "store" : { deleted: [], failed: [run.runId], held: [] });
    // 파일이 남은 동안 줄도 남는다. 줄이 먼저 사라지면 지우다 만 것을 색인으로 알 수 없다.
    expect([w.onDisk(), w.rows().length], at).toEqual([at === "memo_erase:before_commit" ? [] : [run.runId], 1]);
    w.restart();
    expect(w.read(run.runId).status, at).toBe(at === "memo_close:before_commit" ? "ok" : "absent");
    if (at === "memo_close:before_commit") forget(w.ledger, w.first.sourceRef);
    expect(w.sweep(), at).toEqual({ deleted: [run.runId], failed: [], held: [] });
    expect([w.onDisk(), w.rows()], at).toEqual([[], []]);
  }
});

// ---- 상한과 때 ----

test("수의 상한에 닿으면 새것을 담지 않고 있던 것은 그대로이며, 기록 한 줄이 남는다", () => {
  const w = world(1);
  const [first, second] = [w.done(), w.done()];
  const wrote: string[] = [];
  const put = w.files.put;
  w.files.put = (runId, bytes) => (wrote.push(runId), put(runId, bytes));
  expect(w.settle()).toEqual(["kept", "skipped:full"]);
  // 넘친 것은 파일부터 쓰지 않는다. 썼다가 지우면 꽉 찬 볼륨의 마지막 자리를 그동안 차지한다.
  expect(wrote).toEqual([first.runId]);
  expect(w.sweep()).toEqual({ deleted: [], failed: [], held: [] });
  expect([w.onDisk(), w.rows()]).toEqual([[first.runId], [[first.runId, true]]]);
  expect(w.settle(second.runId)).toEqual(["skipped:full"]);
});

test("색인에 적지 못하는 일이 되풀이되고 다시 떠도 디스크의 파일은 상한을 넘지 않는다", () => {
  const w = world(2);
  const runs = [w.done(), w.done(), w.done()].map(({ runId }) => runId);
  for (let i = 0; i < 2; i += 1) {
    w.fault.ledger = "memo_record:before_commit";
    expect(w.settle()).toEqual(["failed:ledger_unwritable", "failed:ledger_unwritable", "skipped:full"]);
    expect([w.onDisk(), w.rows()]).toEqual([runs.slice(0, 2).sort(), []]);
    w.restart();
  }
  // 남은 파일은 그 실행의 자리라 상한에 닿아도 다시 담긴다.
  expect(w.settle()).toEqual(["kept", "kept", "skipped:full"]);
});

test("담긴 수를 색인이나 폴더에서 읽지 못하면 쓰지 않는다", () => {
  const w = world();
  const kept = w.done();
  expect(w.settle(kept.runId)).toEqual(["kept"]);
  const late = w.done();
  w.fault.file = "readdir";
  expect(w.settle(late.runId)).toEqual(["failed:store"]);
  w.fault.file = "";
  w.ledger.peekMemoCount = () => ({ known: false, reason: "io" });
  expect(w.settle(late.runId)).toEqual(["failed:ledger_unread"]);
  expect(w.onDisk()).toEqual([kept.runId]);
});

test("사본에서 뜬 장부는 대조가 끝날 때까지 파일을 쓰지 않고 기다렸다가, 그사이 잊은 것을 빼고 담는다", () => {
  for (const forgotten of [false, true]) {
    const w = world();
    const run = w.done();
    const copy = join(tempDir(), "copy.db");
    must(w.ledger.createSnapshot({ path: copy, maxBytes: 64 * 1024 * 1024 }));
    const ledger = open(copy, { mode: "reopen" });
    const notes: MemoNote[] = [];
    const keeper = createMemoKeeper({ ledger, backend: w.backend, files: w.files, clock: { peek: () => ({ state: "ok", at: NOW }) }, callsOpen: () => false, log: (_, note) => void notes.push(note) });
    for (let i = 0; i < 5; i += 1) keeper.tick();
    expect([notes, w.onDisk()]).toEqual([[], null]);
    const origin = ledger.snapshotOrigin();
    if (!origin.known || origin.value === null) throw new Error("사본의 기록");
    if (forgotten) forget(ledger, w.first.sourceRef);
    must(ledger.confirmSnapshotReconciled({ snapshotId: origin.value.snapshotId, now: NOW }));
    for (let i = 0; i < 5; i += 1) keeper.tick();
    expect([notes, w.onDisk()]).toEqual(forgotten ? [[{ runId: run.runId, outcome: "skipped", reason: "withdrawn" }], null] : [[{ runId: run.runId, outcome: "kept", reason: null }], [run.runId]]);
    ledger.close();
  }
});

test("정리 한 번에 지우는 수는 정해져 있고, 지울 수 없는 것이 그 몫을 다 써도 나머지는 다음 정리에 지워진다", () => {
  const w = world();
  const name = (head: string, at: number) => `${head.repeat(8)}-0000-4000-8000-${String(at).padStart(12, "0")}`;
  const strays = Array.from({ length: MEMO_SWEEP_MAX + 3 }, (_, at) => name("f", at));
  // 폴더는 이 모듈이 만든 것이 아니라 지우지 않는다. 이름의 차례로는 맨 앞이다.
  const stuck = Array.from({ length: MEMO_SWEEP_MAX }, (_, at) => name("0", at));
  mkdirSync(`${w.dir}/${MEMO_DIR}`);
  for (const each of strays) writeFileSync(memoPath(w.dir, each), "글");
  for (const each of stuck) mkdirSync(memoPath(w.dir, each));
  const sweep = createMemoSweep({ ledger: w.ledger, files: w.files, purge: true, log: (_, note) => void w.notes.push(note) });
  expect(sweep(NOW)).toEqual({ deleted: [], failed: stuck, held: [] });
  expect(sweep(NOW)).toEqual({ deleted: strays.slice(0, MEMO_SWEEP_MAX), failed: [], held: [] });
  expect(sweep(NOW)).toMatchObject({ deleted: strays.slice(MEMO_SWEEP_MAX), failed: stuck.slice(0, MEMO_SWEEP_MAX - 3) });
  // 남은 것이 있는 동안 다 지웠다고 알리지 않는다.
  expect(w.notes).toEqual([]);
  for (const each of stuck) rmdirSync(memoPath(w.dir, each));
  expect(sweep(NOW)).toEqual({ deleted: [], failed: [], held: [] });
  expect(w.notes).toEqual([{ runId: null, outcome: "purged", reason: null }]);
});

test("도구 호출이 열려 있으면 상한까지 미루고, 다른 역할이나 결과 없는 실행은 메모가 없다", () => {
  const w = world();
  const run = w.done();
  const waiting = diagnosis(w.ledger, w.backend, { owner: w.first.owner, sessionId: w.sessionId });
  expect(w.settle(waiting.runId)).toEqual(["skipped:not_settled", "kept"]);
  waiting.report();
  w.fault.calls = true;
  expect(w.settle(waiting.runId)).toEqual([]);
  w.time.now += MEMO_HOLD_MAX_MS - 1;
  expect(w.settle()).toEqual([]);
  w.time.now += 1;
  expect(w.settle()).toEqual(["kept"]);
  expect(w.settle(id())).toEqual([]);
  expect(w.onDisk()).toEqual([run.runId, waiting.runId].sort());
});

test("파일이 바뀌었으면 내주지 않고, 사라졌으면 없음이며 정리가 알린다", () => {
  const w = world();
  const [changed, lost] = [w.done(), w.done()];
  w.settle();
  writeFileSync(memoPath(w.dir, changed.runId), readFileSync(memoPath(w.dir, changed.runId), "utf8").replace("web-0", "web-1"));
  expect(w.files.remove(lost.runId)).toBe(true);
  expect([w.read(changed.runId), w.read(lost.runId)]).toEqual([{ status: "corrupt" }, { status: "absent" }]);
  expect(w.sweep()).toEqual({ deleted: [], failed: [], held: [lost.runId] });
});
