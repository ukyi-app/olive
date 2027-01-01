// 조립(boot.ts)에 이은 배운 문장의 정리. 배우기를 끈 감독이 이미 저장된 문장을 닫고 지우는지, 이 층의 실패가 다른 정리와 잊기를 막지 않는지, 문장의 글이 기록과
// 장부에 새지 않는지를 실제 장부, 실제 파일, 실제 박자로 본다.
import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Ledger } from "../../../src/ledger/index.ts";
import { openLearnedFiles } from "../../../src/supervisor/learned/files.ts";
import { SWEEP_EVERY_MS } from "../../../src/supervisor/runtime/store-sweeps.ts";
import { createFileResultBackend } from "../../../src/supervisor/scheduler/result-store-file.ts";
import { digest, id, must, open, ready } from "../../ledger/helpers.ts";
import { ask, DAY, diagnosis, forget } from "../memos/memo-world.ts";
import { WALL, world } from "../runtime/boot-world.ts";
import { save, SENTENCE, talk } from "./learned-world.ts";

const onDisk = () => world({ deps: { createResultBackend: createFileResultBackend } });
async function booted(tamper: (ledger: Ledger) => Ledger = (ledger) => ledger, w = onDisk()) {
  const { openLedger } = w.deps;
  const fault = { at: "" };
  w.deps = {
    ...w.deps,
    openLedger: (path, options) => {
      const made = openLedger(path, { ...options, faults: { at: (point: string) => { if (point === fault.at) throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" }); } } });
      return made.ok ? { ...made, ledger: tamper(made.ledger) } : made;
    },
  };
  const made = await w.boot();
  if (!made.ok) throw new Error(`기동하지 못했다: ${made.step} ${made.reason}`);
  const beat = () => w.time.advance(w.settings.timing.beatEveryMs);
  for (let i = 0; i < 20 && !w.events.some((e) => e.event === "restore_step" && e.fields.step === 5); i += 1) await beat();
  const { resultDir, ledgerPath } = w.settings;
  const backend = createFileResultBackend({ dir: resultDir, maxRecordBytes: 32_768 });
  if (backend.status !== "ok") throw new Error(backend.reason);
  return {
    w,
    fault,
    ledger: w.opened!,
    backend: backend.backend,
    resultDir,
    ledgerPath,
    files: openLearnedFiles(resultDir, createFileResultBackend),
    async pass(ms = SWEEP_EVERY_MS) {
      w.wall += ms;
      w.time.set(w.time.monoNow() + ms);
      for (let i = 0; i < 12; i += 1) await beat();
    },
    names: (folder: string) => (existsSync(join(resultDir, folder)) ? readdirSync(join(resultDir, folder)).sort() : null),
    sweeps: (name: string) => w.events.filter((e) => e.event === "store_sweep" && e.fields.sweep === name).map((e) => [e.fields.outcome, e.fields.reason, e.fields.deleted]),
    async stop() {
      expect(await made.running.stop()).toBe(0);
      expect(w.events.filter((e) => e.event === "fatal")).toEqual([]);
    },
  };
}

test("배우기를 끈 감독은 문장이 저장된 채로도 기동하고, 취소, 잊기, 30일에 맞춰 지운다. 문장의 글과 지문은 기록과 장부에 없다", async () => {
  const w = onDisk();
  const prior = ready(open(w.settings.ledgerPath));
  const files = openLearnedFiles(w.settings.resultDir, createFileResultBackend);
  const t = talk(prior, WALL);
  const at = (word: number) => ({ sources: [t.words[word]!.owner], now: WALL + 600_000 });
  const [first, second, third] = [0, 1, 2].map((word) => save(prior, files, t, at(word)));
  prior.close();
  let countReads = 0;
  const b = await booted((ledger) => {
    const read = ledger.peekLearnedCounts.bind(ledger);
    ledger.peekLearnedCounts = (query) => { countReads += 1; return read(query); };
    return ledger;
  }, w);
  await b.pass();
  expect(b.names("learned")).toEqual([first!, second!, third!].sort());
  must(b.ledger.cancelInput(t.words[0]!.owner, b.w.wall));
  forget(b.ledger, t.words[1]!.sourceRef, b.w.wall);
  await b.pass();
  expect(b.names("learned")).toEqual([third!]);
  // 셋째 말은 WALL에서 2분 뒤에 받았다.
  await b.pass(WALL + 120_000 + 30 * DAY - 1 - b.w.wall);
  expect(b.names("learned")).toEqual([third!]);
  await b.pass(1);
  await b.pass();
  expect([b.names("learned"), b.sweeps("learned")]).toEqual([[], [["ok", null, 2], ["ok", null, 1]]]);
  await b.stop();
  expect(countReads).toBe(0);
  const logged = JSON.stringify(b.w.events);
  const ledger = readdirSync(dirname(b.ledgerPath)).filter((name) => name.startsWith(basename(b.ledgerPath))).map((name) => readFileSync(join(dirname(b.ledgerPath), name)));
  expect(ledger.length).toBeGreaterThan(0);
  for (const value of [SENTENCE, digest(SENTENCE)]) {
    expect(logged).not.toContain(value);
    expect(ledger.some((bytes) => bytes.includes(value))).toBe(false);
  }
  expect(ledger.some((bytes) => bytes.includes(Buffer.from(digest(SENTENCE), "hex")))).toBe(false);
});

test("저장된 문장이 없는 감독은 폴더도 기록도 만들지 않는다", async () => {
  const b = await booted();
  await b.pass();
  await b.pass();
  expect([b.names("learned"), b.sweeps("learned")]).toEqual([null, []]);
  await b.stop();
});

test("이 층의 장부나 폴더가 고장 나도 다른 정리와 잊기와 접수가 이어지고 감독은 끝나지 않는다. 고쳐지면 밀린 것을 지운다", async () => {
  const cases = [
    { name: "닫기", reason: "ledger", break: (b: Awaited<ReturnType<typeof booted>>) => void (b.fault.at = "learned_close:before_commit"), mend: (b: Awaited<ReturnType<typeof booted>>) => void (b.fault.at = "") },
    { name: "던짐", reason: "failed", break: () => void (throwing.on = true), mend: () => void (throwing.on = false) },
  ];
  const throwing = { on: false };
  const shaky = (ledger: Ledger): Ledger =>
    new Proxy(ledger, {
      get(target, name) {
        if (name === "peekLearned" && throwing.on) throw new Error(SENTENCE);
        const value = Reflect.get(target, name);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  for (const each of cases) {
    const b = await booted(shaky);
    const t = talk(b.ledger, WALL);
    const noteId = save(b.ledger, b.files, t, { now: WALL + 600_000 });
    const run = diagnosis(b.ledger, b.backend, { owner: t.words[2]!.owner, sessionId: t.sessionId, now: WALL });
    run.report();
    each.break(b);
    forget(b.ledger, t.words[2]!.sourceRef, b.w.wall);
    await b.pass();
    await b.pass();
    expect([each.name, b.sweeps("learned"), b.names("learned")]).toEqual([each.name, [["unknown", each.reason, 0]], [noteId]]);
    expect([b.sweeps("briefs"), b.sweeps("results"), b.ledger.health()]).toEqual([[["ok", null, 1]], [["ok", null, 1]], { writable: true }]);
    ask(b.ledger, b.w.wall);
    const inputs = b.ledger.listInputs();
    expect(inputs.known && inputs.value.map(({ seq }) => seq)).toEqual([1, 2, 3, 4]);
    each.mend(b);
    await b.pass();
    expect([each.name, b.names("learned"), b.sweeps("learned").at(-1)]).toEqual([each.name, [], ["ok", null, 1]]);
    await b.stop();
    for (const value of [SENTENCE, digest(SENTENCE)]) expect(JSON.stringify(b.w.events)).not.toContain(value);
  }
});

test("폴더 자리에 파일이 있으면 정리만 모름이고, 줄 없는 파일은 켜는 값과 상관없이 지운다", async () => {
  const b = await booted();
  const orphan = id();
  expect(b.files.put(orphan, new TextEncoder().encode(SENTENCE))).toBe(true);
  await b.pass();
  expect([b.names("learned"), b.sweeps("learned")]).toEqual([[], [["ok", null, 1]]]);
  await b.stop();

  const c = await booted();
  writeFileSync(join(c.resultDir, "learned"), "");
  await c.pass();
  expect([c.sweeps("learned"), c.ledger.health()]).toEqual([[["unknown", "store", 0]], { writable: true }]);
  await c.stop();
});
