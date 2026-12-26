// 조립(boot.ts)이 결과 보관소의 정리를 주기에 거는 자리. 실제 장부 파일과 실제 파일 보관소에 세션 셋의 질문·결과·답 글을 두고, 뜬 감독의
// 시계를 당겨 끝난 입력의 파일만 사라지고 나머지는 바이트 그대로인지 본다. 답 글은 모두 현관이 아직 답하지 않은 출력의 것이다.
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Ledger } from "../../../src/ledger/index.ts";
import { SWEEP_EVERY_MS } from "../../../src/supervisor/runtime/store-sweeps.ts";
import { createFileResultBackend } from "../../../src/supervisor/scheduler/result-store-file.ts";
import { type ResultBackend, storeBrief, storeReply, storeResult } from "../../../src/supervisor/scheduler/result-store.ts";
import { beginSession, digest, from, id, must, NOW, open, ready, tempPath, worker } from "../../ledger/helpers.ts";
import { world as bootWorld } from "./boot-world.ts";

const HOUR = 3_600_000;
const bytes = (text: string) => new TextEncoder().encode(text);
const sha = (body: Uint8Array) => createHash("sha256").update(body).digest("hex");
const KINDS = ["brief", "result", "reply"] as const;

// 입력마다 세션, 만료, 그리고 끝낸 뒤 사라져야 하는 종류. 사라지는 근거: 질문은 같은 세션의 입력 하나라도 잊거나 만료되면(취소는 그 입력만),
// 결과는 부탁한 입력이 끝나거나 같은 세션의 입력 하나라도 잊으면, 답 글은 그 입력을 잊거나 만료되면(취소는 답 글을 지우지 않는다) 지운다.
const INPUTS = {
  forgotten: { session: 0, hours: 100, gone: ["brief", "result", "reply"] },
  besideForgotten: { session: 0, hours: 100, gone: ["brief", "result"] },
  expiring: { session: 1, hours: 2, gone: ["brief", "result", "reply"] },
  besideExpiring: { session: 1, hours: 100, gone: ["brief"] },
  cancelled: { session: 2, hours: 100, gone: ["brief", "result"] },
  live: { session: 2, hours: 100, gone: [] },
} as const;
type Name = keyof typeof INPUTS;
const names = Object.keys(INPUTS) as Name[];

function stored(answer: { status: string; ref?: string }): string {
  if (answer.status !== "stored" || answer.ref === undefined) throw new Error(answer.status);
  return answer.ref;
}

function backendAt(dir: string): ResultBackend {
  const made = createFileResultBackend({ dir, maxRecordBytes: 32_768 });
  if (made.status !== "ok") throw new Error("보관소");
  return made.backend;
}

// 답 글 하나를 보관하고 낸 출력으로 등록한다. 현관의 답은 적지 않는다.
function reply(ledger: Ledger, backend: ResultBackend, inputJobId: string, expiresAt: number): string {
  const jobId = id();
  const body = bytes(`답 글 ${jobId}`);
  const ref = stored(storeReply(backend, { outputJobId: jobId, inputJobId, digest: sha(body), body, now: NOW, expiresAt }));
  const stop = ledger.readStop();
  const epoch = ledger.runEpoch();
  if (!stop.known || stop.value === null || !epoch.known) throw new Error("세대 모름");
  must(
    ledger.recordFrontDoorOutput({
      recipient: "front-door",
      jobId,
      action: "reply_candidate",
      requestDigest: digest(`reply ${jobId}`),
      candidateDigest: sha(body),
      stopGeneration: stop.value.generation,
      executionGeneration: epoch.value,
      publication: null,
      now: NOW,
      selfCandidate: { inputJobId, storedRef: ref, expiresAt, producerKind: "tool", dedupeKey: id() },
    }),
  );
  return ref;
}

function seed(ledgerPath: string, dir: string) {
  const ledger = ready(open(ledgerPath));
  const backend = backendAt(dir);
  // 결과 보고를 적을 실행 하나. 자리와 소유자는 보관소의 머리가 정하므로 보고마다 다른 결과를 가리켜도 된다.
  const run = must(ledger.admitRun(worker())).run;
  const start = id();
  must(ledger.startRun({ runId: run.runId, requestId: start, stopGeneration: 0, now: NOW }));
  must(ledger.applyReceipt({ action: "receipt_accepted", instruction: "task_start", receiptId: id(), runId: run.runId, instructionRequestId: start, bodyDigest: digest("accepted"), now: NOW }, from(run)));
  must(ledger.applyReceipt({ action: "receipt_stopped", receiptId: id(), runId: run.runId, exit: "completed", bodyDigest: digest("stopped"), now: NOW }, from(run)));

  const refs = {} as Record<Name, Record<(typeof KINDS)[number], string>>;
  const jobs = {} as Record<Name, { jobId: string; sourceRef: string }>;
  let previous: ReturnType<typeof beginSession> | undefined;
  names.forEach((name, index) => {
    const { session, hours } = INPUTS[name];
    const jobId = id();
    const sourceRef = `source-store/${id()}`;
    const expiresAt = NOW + hours * HOUR;
    must(ledger.applyFrontDoorInput({ sender: "front-door", jobId, requestDigest: digest(`input ${jobId}`), stopGeneration: 0, source: "admin", sourceRef: { ref: sourceRef, digest: digest(`source ${jobId}`), expiresAt }, now: NOW }));
    if (index === 0 || INPUTS[names[index - 1]!].session !== session) previous = beginSession(ledger, previous === undefined ? {} : { previous });
    must(ledger.setProcessedSeq({ sessionId: previous!.sessionId, processedSeq: index + 1 }));
    const question = bytes(`질문 ${jobId}`);
    const answer = bytes(`결과 ${jobId}`);
    // 머리의 기한은 모두 멀리 둔다. 지워지면 장부가 닫힘을 알려 준 것이다.
    const brief = stored(storeBrief(backend, { owner: jobId, retryKey: `start_worker:${jobId}:read`, body: question, now: NOW, expiresAt: NOW + 100 * HOUR }));
    const result = stored(storeResult(backend, { runId: id(), owner: jobId, digest: sha(answer), body: answer, now: NOW }));
    must(ledger.recordReport({ reportId: id(), action: "report_result", runId: run.runId, bodyDigest: digest(`report ${jobId}`), storedRef: result, resultDigest: sha(answer), signal: null, now: NOW }, from(run)));
    refs[name] = { brief, result, reply: reply(ledger, backend, jobId, expiresAt) };
    jobs[name] = { jobId, sourceRef };
  });
  // 장부에 적히지 못한 채 남은 결과와 답 글. 하나는 유예가 지났고 하나는 방금 것이다.
  const orphan = (now: number) => {
    const body = bytes(`고아 ${id()}`);
    const owner = jobs.live.jobId;
    return [
      stored(storeResult(backend, { runId: id(), owner, digest: sha(body), body, now })),
      stored(storeReply(backend, { outputJobId: id(), inputJobId: owner, digest: sha(body), body, now, expiresAt: NOW + 100 * HOUR })),
    ];
  };
  const orphans = { old: orphan(NOW - 2 * HOUR), fresh: orphan(NOW) };
  ledger.close();
  return { refs, jobs, orphans };
}

const contents = (dir: string) => new Map(readdirSync(dir).map((name) => [`results/${name}`, createHash("sha256").update(readFileSync(join(dir, name))).digest("hex")]));

// 하루 전에 첫 설치를 마친 장부. 여기서 쓰는 글은 모두 이 장부가 생긴 뒤에 보관된 것이다.
function installed(at = NOW - 24 * HOUR): string {
  const path = tempPath();
  open(path, { clock: () => at }).close();
  return path;
}

async function booted(paths?: { ledgerPath: string; resultDir: string }, wall = NOW, front: { absent: boolean } = { absent: false }, prepare: (w: ReturnType<typeof bootWorld>) => void = () => {}) {
  const fault = { ledger: false, keys: false };
  const reads: string[] = [];
  const w = bootWorld({
    settings: paths ?? { ledgerPath: installed() },
    deps: {
      createResultBackend: (options) => {
        const made = createFileResultBackend(options);
        if (made.status !== "ok") return made;
        return { status: "ok", backend: new Proxy(made.backend, { get: (target, name) => (name === "keys" && fault.keys ? () => ({ status: "unknown" }) : Reflect.get(target, name)) }) };
      },
    },
  });
  const { ledgerPath, resultDir } = w.settings;
  const seeded = paths === undefined ? seed(ledgerPath, resultDir) : null;
  const before = contents(resultDir);
  w.wall = wall;
  const peers = w.front.peers;
  w.front.peers = () => (front.absent ? Promise.reject(new Error("front_door_absent")) : peers());
  prepare(w);
  const result = await w.boot();
  if (!result.ok) throw new Error(`기동하지 못했다: ${result.step} ${result.reason}`);
  await w.time.flush();
  const beat = () => w.time.advance(w.settings.timing.beatEveryMs);
  for (let i = 0; i < 20 && !w.events.some((e) => e.event === "restore_step" && e.fields.step === 5); i += 1) await beat();
  const ledger = w.opened!;
  // 정리의 장부 읽기만 실패하게 한다. 감독의 다른 읽기까지 실패하면 장부 고장으로 감독이 끝나 이 길을 볼 수 없다.
  for (const name of ["peekEndedInputs", "peekReportedResults", "peekReplyRetention"] as const) {
    const real = ledger[name].bind(ledger) as (input: never) => never;
    Object.defineProperty(ledger, name, { value: (input: never) => (reads.push(name), fault.ledger ? { known: false, reason: "io" } : real(input)) });
  }
  return {
    w,
    running: result.running,
    ledger,
    fault,
    reads,
    seeded,
    before,
    paths: { ledgerPath, resultDir },
    files: () => contents(resultDir),
    sweeps: () => w.events.filter((e) => e.event === "store_sweep").map((e) => e.fields),
    // 벽시계와 단조 시계를 함께 옮겨 정리 넷이 모두 도는 만큼 박자를 돌린다. 박자마다 check를 부른다.
    async pass(ms = SWEEP_EVERY_MS, check: () => void = () => {}) {
      w.wall += ms;
      w.time.set(w.time.monoNow() + ms);
      for (let i = 0; i < 6; i += 1) {
        await beat();
        check();
      }
    },
    async stop() {
      expect(await result.running.stop()).toBe(0);
      expect(w.events.filter((e) => e.event === "fatal")).toEqual([]);
    },
  };
}

test("만료·잊음·취소 뒤 끝난 입력의 파일만 사라지고, 끝나지 않은 입력의 질문·결과·답 글은 정리마다, 다시 뜬 직후에도 바이트 그대로다", async () => {
  const b = await booted();
  const { refs, jobs, orphans } = b.seeded!;
  const expected = new Map(b.before);
  const settled = () => expect(b.files()).toEqual(expected);
  const drop = (...gone: string[]) => gone.forEach((ref) => expect(expected.delete(ref)).toBe(true));
  const dropInputs = (...ended: Name[]) => drop(...ended.flatMap((name) => INPUTS[name].gone.map((kind) => refs[name][kind])));

  // 뜬 뒤 첫 주기: 유예가 지난 고아 둘만 사라진다. 입력의 파일 열여덟은 정리 하나가 끝날 때마다 그대로다.
  const kept = names.flatMap((name) => KINDS.map((kind) => refs[name][kind]));
  await b.pass(0, () => expect(kept.map((ref) => b.files().get(ref))).toEqual(kept.map((ref) => b.before.get(ref))));
  drop(...orphans.old);
  settled();

  must(b.ledger.applyFrontDoorForget({ sender: "front-door", jobId: id(), requestDigest: digest("forget"), sourceRef: jobs.forgotten.sourceRef, now: NOW }));
  must(b.ledger.cancelInput(jobs.cancelled.jobId, NOW));
  // 박자들이 옮기는 시간을 넉넉히 뺀 때까지는 주기가 차지 않는다.
  await b.pass(SWEEP_EVERY_MS - 5_000);
  settled();
  await b.pass(5_000);
  dropInputs("forgotten", "besideForgotten", "cancelled");
  settled();

  // 만료 정각을 지난다. 방금 고아였던 둘도 유예가 지났다.
  await b.pass(2 * HOUR);
  dropInputs("expiring", "besideExpiring");
  drop(...orphans.fresh);
  settled();
  await b.stop();

  const again = await booted(b.paths, NOW + 3 * HOUR);
  await again.pass(0, () => expect(again.files()).toEqual(expected));
  await again.pass(SWEEP_EVERY_MS, () => expect(again.files()).toEqual(expected));
  const open = again.ledger.frontDoorReplyRetention();
  expect(open.known && open.value.filter((row) => !row.closed).map((row) => row.ref).sort()).toEqual([refs.besideForgotten.reply, refs.besideExpiring.reply, refs.cancelled.reply, refs.live.reply].sort());
  expect(again.sweeps()).toEqual([]);
  await again.stop();
});

test("장부나 보관소를 읽지 못하는 동안 아무것도 지우지 않고 감독도 끝나지 않으며, 회복된 뒤 같은 감독이 지운다", async () => {
  for (const [kind, reason] of [["ledger", "ledger"], ["keys", "store"]] as const) {
    const b = await booted();
    const { refs, orphans } = b.seeded!;
    await b.pass(0);
    const before = b.files();
    b.fault[kind] = true;
    const from = b.sweeps().length;
    // 모든 입력과 질문의 머리 기한이 지났다.
    for (let i = 0; i < 3; i += 1) await b.pass(101 * HOUR, () => expect(b.files()).toEqual(before));
    expect(b.sweeps().slice(from).map((line) => [line.sweep, line.outcome, line.reason]), kind).toEqual(["briefs", "results", "orphans", "replies"].map((sweep) => [sweep, "unknown", reason]));
    b.fault[kind] = false;
    await b.pass();
    expect([...b.files().keys()], kind).toEqual([]);
    expect(before.size).toBe(names.length * KINDS.length + orphans.fresh.length);
    expect(before.has(refs.live.reply)).toBe(true);
    await b.stop();
  }
});

test("벽시계만 200시간 앞으로 뛰면 만료 전 글이 하나도 지워지지 않고, 시계가 돌아온 뒤 다시 띄워도 답 글이 모두 열려 있다", async () => {
  const b = await booted();
  await b.pass(0);
  const before = b.files();
  b.w.wall += 199 * HOUR;
  // 뛴 뒤 30분 동안 고르게 간다. 그 안에 시계가 고쳐진다.
  for (let i = 0; i < 30; i += 1) await b.pass(60_000, () => expect(b.files()).toEqual(before));
  expect(b.sweeps().slice(-4).map((line) => [line.sweep, line.outcome, line.reason])).toEqual(["briefs", "results", "orphans", "replies"].map((sweep) => [sweep, "unknown", "clock_unsettled"]));
  await b.stop();

  const again = await booted(b.paths, NOW + HOUR / 2);
  await again.pass(0, () => expect(again.files()).toEqual(before));
  const retention = again.ledger.frontDoorReplyRetention();
  expect(retention.known && retention.value.map((row) => row.closed)).toEqual(names.map(() => false));
  await again.stop();
});

test("이미 틀린 시계로 뜨면 서버가 선 직후 실행기의 연락이 그 시계로 적혀도 첫 주기에 만료 전 글을 지우지 않는다", async () => {
  const wrong = NOW + 200 * HOUR;
  const b = await booted(undefined, wrong, undefined, (w) => {
    const { startServer } = w.deps;
    w.deps = {
      ...w.deps,
      startServer: async (options) => {
        const started = await startServer(options);
        void w.opened!.nonceStore().consume("executor/session/0/store-s", "ef".repeat(16), wrong + 30_000);
        return started;
      },
    };
  });
  await b.pass(0, () => expect(b.files()).toEqual(b.before));
  expect(b.sweeps().map((line) => line.reason)).toEqual(Array(4).fill("clock_unsettled"));
  await b.stop();
});

test("오래 멈췄다 깬 감독은 시계가 두 시간 고르게 가면 만료된 글을 모두 지운다", async () => {
  const b = await booted();
  await b.pass(0);
  b.w.wall += 199 * HOUR;
  await b.pass();
  expect(b.files().size).toBeGreaterThan(0);
  await b.pass(2 * HOUR);
  expect([...b.files().keys()]).toEqual([]);
  await b.stop();
});

test("새로 만든 장부로 앞 장부의 보관소를 열면 결과와 답 글을 지우지 않고 held로 알리며, 원래 장부로 되돌리면 답 글의 파일이 그대로다", async () => {
  const b = await booted();
  await b.pass(0);
  await b.stop();
  const before = b.files();
  // 유예는 지났고, 가장 이른 만료(두 시간)는 아직이다.
  const fresh = await booted({ ledgerPath: installed(NOW + 60_000), resultDir: b.paths.resultDir }, NOW + 1.5 * HOUR);
  await fresh.pass(0);
  await fresh.pass();
  expect(fresh.files()).toEqual(before);
  // 끝나지 않은 입력 여섯의 결과와 답 글에 유예가 남은 고아 하나씩이다.
  expect(fresh.sweeps().map((line) => [line.sweep, line.outcome, line.deleted, line.held])).toEqual([["orphans", "ok", 0, 7], ["replies", "ok", 0, 7]]);
  await fresh.stop();

  const again = await booted(b.paths, NOW + HOUR / 2);
  await again.pass(0);
  const { refs } = b.seeded!;
  expect(names.map((name) => again.files().get(refs[name].reply))).toEqual(names.map((name) => b.before.get(refs[name].reply)));
  await again.stop();
});

test("같은 주기의 앞일이 끝 차례를 시작하면 정리를 시작하지 않는다", async () => {
  const stop = { armed: false, asked: 0, now: () => {} };
  const testInput = () => {
    if (stop.armed) {
      stop.asked += 1;
      stop.now();
    }
    throw new Error("입력 없음");
  };
  const b = await booted(undefined, NOW, undefined, (w) => {
    w.deps = { ...w.deps, frontDoor: { ...w.deps.frontDoor, testInput } as never };
  });
  stop.now = () => void b.running.stop();
  await b.pass();
  await b.pass(SWEEP_EVERY_MS - 5_000);
  const [reads, files] = [b.reads.length, b.files()];
  expect(reads).toBeGreaterThan(0);
  stop.armed = true;
  await b.pass(5_000);
  expect(stop.asked).toBe(1);
  expect(b.reads).toHaveLength(reads);
  expect(b.files()).toEqual(files);
  await b.stop();
});

test("복원을 마치기 전에는 아무것도 지우지 않고 장부의 정리 목록을 읽지 않으며, 마친 뒤 시계를 확인하고 정리한다", async () => {
  const front = { absent: true };
  const b = await booted(undefined, NOW + 101 * HOUR, front);
  await b.pass(SWEEP_EVERY_MS, () => expect(b.files()).toEqual(b.before));
  expect([b.reads, b.sweeps()]).toEqual([[], []]);
  front.absent = false;
  for (let i = 0; i < 3; i += 1) await b.pass(0);
  // 장부에 적힌 마지막 시각보다 101시간 뒤에 떴다. 오래 꺼져 있던 것인지 시계가 틀린 것인지 몰라 바로 지우지 않는다.
  expect(b.files()).toEqual(b.before);
  expect(b.sweeps()).toMatchObject([{ reason: "clock_unsettled" }, { reason: "clock_unsettled" }, { reason: "clock_unsettled" }, { reason: "clock_unsettled" }]);
  await b.pass(2 * HOUR);
  expect([...b.files().keys()]).toEqual([]);
  await b.stop();
});
