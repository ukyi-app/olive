// 조립(boot.ts)에 이은 진단 메모. 실제 장부, 실제 파일, 실제 박자로 끈 감독이 앞과 같은지, 켠 감독이 담고 지우는지, 끄거나 지우기로 띄운 감독이 남은
// 메모를 어떻게 하는지 본다.
import { expect, test } from "bun:test";
import { constants, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Ledger } from "../../../src/ledger/index.ts";
import { SWEEP_EVERY_MS } from "../../../src/supervisor/runtime/store-sweeps.ts";
import { openMemoFiles } from "../../../src/supervisor/memos/files.ts";
import { MEMO_SWEEP_MAX } from "../../../src/supervisor/memos/memos.ts";
import { createFileResultBackend, nodeFilePort } from "../../../src/supervisor/scheduler/result-store-file.ts";
import { beginSession, must } from "../../ledger/helpers.ts";
import { WALL, world } from "../runtime/boot-world.ts";
import { ask, DAY, diagnosis, forget, HOUR, readKept, result } from "./memo-world.ts";

type Mode = "on" | "purge" | undefined;
async function booted(memoKeep: Mode, paths?: { ledgerPath: string; resultDir: string }, wall = WALL, fail: string | null = null, tamper: (ledger: Ledger) => void = () => {}) {
  const w = world({ settings: { ...paths, ...(memoKeep === undefined ? {} : { memoKeep }) }, deps: { createResultBackend: createFileResultBackend } });
  w.wall = wall;
  const { openLedger, wallNow } = w.deps;
  let wallReads = 0;
  w.deps = {
    ...w.deps,
    wallNow: () => ((wallReads += 1), wallNow()),
    openLedger: (path, options) => {
      const made = openLedger(path, { ...options, faults: { at: (point: string) => { if (point === fail) throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" }); } } });
      if (made.ok) tamper(made.ledger);
      return made;
    },
  };
  const made = await w.boot();
  if (!made.ok) throw new Error(`기동하지 못했다: ${made.step} ${made.reason}`);
  const beat = () => w.time.advance(w.settings.timing.beatEveryMs);
  for (let i = 0; i < 20 && !w.events.some((e) => e.event === "restore_step" && e.fields.step === 5); i += 1) await beat();
  const ledger = w.opened!;
  const { ledgerPath, resultDir } = w.settings;
  const opened = createFileResultBackend({ dir: resultDir, maxRecordBytes: 32_768 });
  if (opened.status !== "ok") throw new Error(opened.reason);
  return {
    w,
    ledger,
    paths: { ledgerPath, resultDir },
    backend: opened.backend,
    running: made.running,
    beats: async (n = 12) => {
      for (let i = 0; i < n; i += 1) await beat();
    },
    // 벽시계와 단조 시계를 함께 옮기고 정리가 한 바퀴 돌 만큼 박자를 돌린다.
    async pass(ms = SWEEP_EVERY_MS) {
      w.wall += ms;
      w.time.set(w.time.monoNow() + ms);
      for (let i = 0; i < 12; i += 1) await beat();
    },
    wallReads: () => wallReads,
    memos: () => (existsSync(join(resultDir, "memos")) ? readdirSync(join(resultDir, "memos")) : null),
    notes: (name: string) => w.events.filter((e) => e.event === name).map((e) => e.fields),
    read: (runId: string) => readKept({ ledger, files: openMemoFiles(resultDir, createFileResultBackend) }, { runId, now: w.wall }),
    async stop() {
      expect(await made.running.stop()).toBe(0);
      expect(w.events.filter((e) => e.event === "fatal")).toEqual([]);
    },
  };
}
type Booted = Awaited<ReturnType<typeof booted>>;

// 뜬 감독에 말 하나와 그 진단의 결과 보고를 넣는다. 판정은 감독의 박자가 한다.
function reported(b: Booted) {
  const source = ask(b.ledger, WALL);
  const { sessionId } = beginSession(b.ledger, { now: WALL });
  must(b.ledger.setProcessedSeq({ sessionId, processedSeq: 1 }));
  const run = diagnosis(b.ledger, b.backend, { owner: source.owner, sessionId, now: WALL });
  run.report(result(), WALL, false);
  return { ...run, sourceRef: source.sourceRef };
}
const stateOf = (b: Booted, runId: string) => {
  const run = b.ledger.getRun(runId);
  return run.known && run.value !== null ? run.value.state : null;
};

test("끈 감독은 메모의 폴더도 줄도 기록도 만들지 않고, 켠 감독과 다른 것은 메모 하나와 기록 한 줄뿐이다", async () => {
  const seen = [];
  for (const mode of [undefined, "on"] as const) {
    const b = await booted(mode);
    const run = reported(b);
    await b.beats();
    seen.push({ state: stateOf(b, run.runId), names: b.w.names().filter((name) => name !== "memo_keep"), floor: b.w.captured.shared!.floor(), health: b.ledger.health(), files: readdirSync(b.paths.resultDir).filter((name) => name !== "memos").length });
    expect([mode, b.memos(), b.notes("memo_keep"), b.ledger.peekMemoCount()]).toEqual(
      mode === "on" ? [mode, [run.runId], [{ runId: run.runId, outcome: "kept", reason: null }], { known: true, value: 1 }] : [mode, null, [], { known: true, value: 0 }],
    );
    expect(b.notes("store_sweep")).toEqual([]);
    await b.stop();
  }
  expect(seen[0]!.state).toBe("ready_result");
  expect(seen[1]).toEqual(seen[0]!);
});

test("담지 못해도 결과는 확정되고 감독은 끝나지 않는다", async () => {
  const b = await booted("on", undefined, WALL, "memo_record:before_commit");
  const run = reported(b);
  await b.beats();
  expect([stateOf(b, run.runId), b.ledger.health(), b.notes("memo_keep")]).toEqual(["ready_result", { writable: true }, [{ runId: run.runId, outcome: "failed", reason: "ledger_unwritable" }]]);
  // 색인에 없는 파일은 다음 정리가 지운다.
  await b.pass();
  expect(b.memos()).toEqual([]);
  await b.stop();
});

test("끈 뒤에도 담긴 메모는 30일 정각에 사라지고 잊으면 바로 사라진다. 새로 담지는 않는다", async () => {
  for (const how of ["expire", "forget"] as const) {
    const on = await booted("on");
    const run = reported(on);
    await on.beats();
    expect(on.read(run.runId).status).toBe("ok");
    await on.stop();

    const off = await booted(undefined, on.paths, WALL + HOUR / 2);
    await off.pass();
    expect([how, off.read(run.runId).status, off.memos()]).toEqual([how, "ok", [run.runId]]);
    if (how === "forget") {
      forget(off.ledger, run.sourceRef, off.w.wall);
      expect(off.read(run.runId)).toEqual({ status: "absent" });
      await off.pass();
    } else {
      await off.pass(WALL + 30 * DAY - 1 - off.w.wall);
      expect([off.read(run.runId).status, off.memos()]).toEqual(["ok", [run.runId]]);
      await off.pass(1);
      expect(off.read(run.runId)).toEqual({ status: "absent" });
      await off.pass();
    }
    expect([how, off.memos(), off.ledger.peekMemoCount()]).toEqual([how, [], { known: true, value: 0 }]);
    expect(off.notes("store_sweep").filter(({ sweep }) => sweep === "memos")).toEqual([{ sweep: "memos", outcome: "ok", reason: null, deleted: 1, failed: 0, held: 0, refs: null }]);
    expect(off.notes("memo_keep")).toEqual([]);
    await off.stop();
  }
});

test("지우기로 띄우면 기한 전의 메모까지 모두 지우고 한 번 알리며, 새로 확정된 진단은 담지 않는다", async () => {
  const on = await booted("on");
  const run = reported(on);
  await on.beats();
  await on.stop();

  const purge = await booted("purge", on.paths, WALL + HOUR / 2);
  await purge.pass();
  expect([purge.memos(), purge.ledger.peekMemoCount(), purge.read(run.runId)]).toEqual([[], { known: true, value: 0 }, { status: "absent" }]);
  await purge.pass();
  expect(purge.notes("memo_keep")).toEqual([{ runId: null, outcome: "purged", reason: null }]);
  await purge.stop();

  const off = await booted(undefined, on.paths, WALL + HOUR / 2 + 200_000);
  await off.pass();
  expect([off.memos(), off.notes("memo_keep")]).toEqual([[], []]);
  await off.stop();
});

test("담기 전에 끝난 감독의 진단은 다음에 켠 감독이 이어서 담는다", async () => {
  const off = await booted(undefined);
  const run = reported(off);
  await off.beats();
  await off.stop();
  const on = await booted("on", off.paths, WALL + HOUR / 2);
  await on.beats();
  expect([on.notes("memo_keep"), on.memos()]).toEqual([[{ runId: run.runId, outcome: "kept", reason: null }], [run.runId]]);
  expect(on.read(run.runId)).toMatchObject({ status: "ok", askedAt: WALL, expiresAt: WALL + 30 * DAY });
  await on.stop();
});

test("끈 감독이 남은 메모가 있는지 한 번 읽지 못해도, 없음을 확인한 뒤에는 시계를 읽는 횟수와 기록이 처음부터 없던 감독과 같다", async () => {
  const seen = [];
  for (const failures of [0, 1]) {
    let left = failures;
    const b = await booted(undefined, undefined, WALL, null, (ledger) => {
      const count = ledger.peekMemoCount.bind(ledger);
      ledger.peekMemoCount = () => (left-- > 0 ? { known: false, reason: "io" } : count());
    });
    await b.pass();
    await b.pass();
    const from = b.wallReads();
    await b.pass();
    const reads = b.wallReads() - from;
    // 벽시계만 6분 더 간다. 남은 차례가 있으면 그 이름으로도 기록이 남는다.
    b.w.wall += 360_000;
    await b.pass();
    seen.push({ reads, sweeps: b.notes("store_sweep").map(({ sweep, reason }) => [sweep, reason]) });
    await b.stop();
  }
  expect(seen[0]!.sweeps).toEqual(["briefs", "results", "orphans", "replies"].map((sweep) => [sweep, "clock_unsettled"]));
  expect(seen[1]).toEqual(seen[0]!);
});

test("메모가 볼륨을 채워 쓰기 시험이 실패해도 지우기로 띄우면 메모부터 지우고 뜬다. 다른 모드는 앞과 같이 94이고 메모를 지우지 않는다", async () => {
  const on = await booted("on");
  const run = reported(on);
  await on.beats();
  await on.stop();
  const memo = join(on.paths.resultDir, "memos", run.runId);
  const files = { ...nodeFilePort, open: (path: string, flags: number, mode?: number) => {
    if ((flags & constants.O_CREAT) !== 0 && existsSync(memo)) throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
    return nodeFilePort.open(path, flags, mode);
  } };
  for (const memoKeep of [undefined, "on", "purge"] as const) {
    const w = world({ settings: { ...on.paths, ...(memoKeep === undefined ? {} : { memoKeep }) }, deps: { createResultBackend: (options) => createFileResultBackend({ ...options, files }) } });
    w.wall = WALL + HOUR / 2;
    const made = await w.boot();
    expect([memoKeep, existsSync(memo)]).toEqual([memoKeep, memoKeep !== "purge"]);
    if (made.ok) {
      expect(w.events.filter(({ event }) => event === "memo_keep").map(({ fields }) => fields.outcome)).toEqual(["purged"]);
      expect(await made.running.stop()).toBe(0);
    } else expect([memoKeep, made.code, made.reason]).toEqual([memoKeep, 94, "result_dir:unwritable"]);
    expect(made.ok).toBe(memoKeep === "purge");
  }
});

test("지우기로 뜰 때 첫 묶음을 하나도 지우지 못해도 나머지를 해 보고, 자리가 나면 멈춘다. 모두 지울 수 없으면 하나마다 한 번만 해 보고 94다", async () => {
  const names = (head: string, count: number) => Array.from({ length: count }, (_, at) => `${head.repeat(8)}-0000-4000-8000-${String(at).padStart(12, "0")}`);
  // 자리를 비우는 것은 둘째 묶음의 첫 메모다. 그 뒤의 것은 뜨는 데 필요하지 않다.
  for (const [stubborn, loose] of [[names("0", MEMO_SWEEP_MAX), names("f", MEMO_SWEEP_MAX + 3)], [names("0", MEMO_SWEEP_MAX + 3), []]] as const) {
    const tried: string[] = [];
    const full = { until: "" };
    const files = {
      ...nodeFilePort,
      open: (path: string, flags: number, mode?: number) => {
        if ((flags & constants.O_CREAT) !== 0 && existsSync(full.until)) throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
        return nodeFilePort.open(path, flags, mode);
      },
      unlink: (path: string) => {
        const name = basename(path);
        if ([...stubborn, ...loose].includes(name)) tried.push(name);
        if (stubborn.includes(name)) throw Object.assign(new Error("EIO"), { code: "EIO" });
        nodeFilePort.unlink(path);
      },
    };
    const w = world({ settings: { memoKeep: "purge" }, deps: { createResultBackend: (options) => createFileResultBackend({ ...options, files }) } });
    const memos = join(w.settings.resultDir, "memos");
    mkdirSync(memos, { recursive: true });
    for (const name of [...stubborn, ...loose]) writeFileSync(join(memos, name), "글");
    full.until = join(memos, loose[0] ?? stubborn[0]!);
    const made = await w.boot();
    expect(made.ok ? "떴다" : [made.code, made.reason]).toEqual(loose.length > 0 ? "떴다" : [94, "result_dir:unwritable"]);
    expect(tried).toEqual([...stubborn, ...loose.slice(0, MEMO_SWEEP_MAX)]);
    expect(readdirSync(memos).sort()).toEqual([...stubborn, ...loose.slice(MEMO_SWEEP_MAX)]);
    if (made.ok) expect(await made.running.stop()).toBe(0);
  }
});
