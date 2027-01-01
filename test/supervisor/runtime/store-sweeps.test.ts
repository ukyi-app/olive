// 주기 정리(store-sweeps.ts)의 때와 기록. 실제 장부와 실제 파일 보관소를 쓰고, 읽기 실패만 끼워 넣는다. 조립에서 파일이 사라지고 남는
// 것은 boot-store-sweeps.test.ts가 본다.
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CLOCK_LEAP_MAX_MS, CLOCK_SETTLE_MS, createStoreSweeps, ORPHAN_GRACE_MS, START_GAP_MAX_MS, SWEEP_EVERY_MS } from "../../../src/supervisor/runtime/store-sweeps.ts";
import type { ClockReading } from "../../../src/supervisor/runtime/shared-clock.ts";
import { openArtifactStore } from "../../../src/supervisor/scheduler/artifact-store.ts";
import { createFileResultBackend, nodeFilePort } from "../../../src/supervisor/scheduler/result-store-file.ts";
import { type ResultBackend, storeBrief, storeReply, storeResult } from "../../../src/supervisor/scheduler/result-store.ts";
import { beginSession, digest, from, id, must, NOW, open, ready, sendOutput, tempDir, tempPath, worker } from "../../ledger/helpers.ts";

const HOUR = 3_600_000;
const NAMES = ["briefs", "results", "orphans", "replies"];
const bytes = (text: string) => new TextEncoder().encode(text);
const sha = (body: Uint8Array) => createHash("sha256").update(body).digest("hex");

function world() {
  const fault = { ledger: false, keys: false, forget: false };
  // 첫 설치는 하루 앞이다. 여기서 쓰는 글은 모두 이 장부가 생긴 뒤에 보관된 것이다.
  const ledgerClock = { at: NOW - 24 * HOUR };
  const ledger = ready(
    open(tempPath(), {
      clock: () => ledgerClock.at,
      faults: {
        at(point) {
          if ((fault.ledger && point === "read") || (fault.forget && point === "forget_read")) throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" });
        },
      },
    }),
  );
  ledgerClock.at = NOW;
  const dir = tempDir();
  const made = createFileResultBackend({ dir, maxRecordBytes: 32_768 });
  if (made.status !== "ok") throw new Error("보관소");
  const backend: ResultBackend = new Proxy(made.backend, { get: (target, name) => (name === "keys" && fault.keys ? () => ({ status: "unknown" }) : Reflect.get(target, name)) });
  const time: { mono: number; clock: ClockReading } = { mono: 5_000, clock: { state: "ok", at: NOW } };
  const lines: Record<string, unknown>[] = [];
  const sweeps = createStoreSweeps({ ledger, backend, clock: { read: () => time.clock }, monoNow: () => time.mono, log: (event, fields) => void lines.push({ event, ...fields }) });
  return {
    ledger,
    ledgerClock,
    backend: made.backend,
    fault,
    time,
    sweeps,
    files: () => readdirSync(dir).sort(),
    bytes: () => new Map(readdirSync(dir).map((name) => [name, sha(readFileSync(join(dir, name)))])),
    // 한 주기의 정리 넷을 다 돌리고 그사이의 기록을 낸다.
    pass() {
      time.mono += SWEEP_EVERY_MS;
      const from = lines.length;
      for (const _ of NAMES) sweeps.tick();
      return lines.slice(from);
    },
    lines,
  };
}

// 넷이 저마다 하나씩 지울 파일을 둔다: 만료된 질문, 끝난 입력의 결과, 장부에 없는 오래된 결과, 장부에 없는 오래된 답 글.
function dead(w: ReturnType<typeof world>) {
  const closed = id();
  const alive = id();
  for (const requestId of [closed, alive]) must(w.ledger.enqueueInput({ requestId, source: "admin-dm", sourceRef: { ref: `inbox/${requestId}`, expiresAt: NOW + HOUR }, receivedAt: NOW }));
  must(w.ledger.cancelInput(closed, NOW));
  const old = NOW - ORPHAN_GRACE_MS - 1;
  const body = bytes("글");
  const refs = [
    storeBrief(w.backend, { owner: alive, retryKey: "start_worker:x", body, now: old, expiresAt: NOW }),
    storeResult(w.backend, { runId: id(), owner: closed, digest: sha(body), body, now: NOW }),
    storeResult(w.backend, { runId: id(), owner: alive, digest: sha(body), body, now: old }),
    storeReply(w.backend, { outputJobId: id(), inputJobId: alive, digest: sha(body), body, now: old, expiresAt: NOW + HOUR }),
  ].map((answer) => {
    if (answer.status !== "stored") throw new Error(answer.status);
    return answer.ref;
  });
  return refs;
}

test("뜬 뒤 첫 부름부터 한 번에 정리 하나씩 돌고, 넷을 마치면 주기가 찰 때까지 돌지 않는다", () => {
  const w = world();
  dead(w);
  for (const left of [3, 2, 1, 0]) {
    w.sweeps.tick();
    expect(w.files()).toHaveLength(left);
  }
  expect(w.lines.map((line) => [line.sweep, line.outcome, line.deleted])).toEqual(NAMES.map((name) => [name, "ok", 1]));
  dead(w);
  w.time.mono += SWEEP_EVERY_MS - 1;
  for (let i = 0; i < 10; i += 1) w.sweeps.tick();
  expect(w.files()).toHaveLength(4);
  w.time.mono += 1;
  for (let i = 0; i < 10; i += 1) w.sweeps.tick();
  expect(w.files()).toEqual([]);
});

for (const [name, breakIt, heal, reason] of [
  ["장부", (w) => void (w.fault.ledger = true), (w) => void (w.fault.ledger = false), "ledger"],
  ["보관소의 목록", (w) => void (w.fault.keys = true), (w) => void (w.fault.keys = false), "store"],
  ["시계", (w) => void (w.time.clock = { state: "regressed" }), (w) => void (w.time.clock = { state: "ok", at: NOW }), "clock"],
] as readonly [string, (w: ReturnType<typeof world>) => void, (w: ReturnType<typeof world>) => void, string][]) {
  test(`${name} 읽기가 실패하는 동안 넷 모두 아무것도 지우지 않고, 되풀이돼도 기록은 한 번이며, 회복되면 같은 장부로 지운다`, () => {
    const w = world();
    const refs = dead(w);
    breakIt(w);
    const failed = NAMES.map((sweep) => ({ event: "store_sweep", sweep, outcome: "unknown", reason, deleted: 0, failed: 0, held: 0, refs: null }));
    expect(w.pass()).toEqual(failed);
    expect(w.pass()).toEqual([]);
    expect(w.pass()).toEqual([]);
    expect(w.files()).toHaveLength(refs.length);
    heal(w);
    expect(w.ledger.health()).toMatchObject({ writable: true });
    expect(w.pass().map((line) => [line.sweep, line.outcome, line.deleted])).toEqual(NAMES.map((sweep) => [sweep, "ok", 1]));
    expect(w.files()).toEqual([]);
    expect(w.pass()).toEqual([]);
  });
}

for (const [at, name] of NAMES.entries()) {
  test(`지금 되는 대화: 다시 뜬 직후의 첫 주기에 ${name} 정리까지 돌아도, 현관이 읽지 않았거나 재전송을 기다리는 답 글은 바이트 그대로다`, () => {
    const w = world();
    // 유예보다 오래된 등록된 답 글(현관의 답이 아직 없다)과, 보관한 직후 끊겨 아직 등록하지 못한 답 글.
    const jobId = id();
    const inputJobId = id();
    const expiresAt = NOW + 100 * HOUR;
    must(w.ledger.applyFrontDoorInput({ sender: "front-door", jobId: inputJobId, requestDigest: digest(inputJobId), stopGeneration: 0, source: "admin", sourceRef: { ref: `source-store/${id()}`, digest: digest("source"), expiresAt }, now: NOW }));
    const body = bytes("답 글");
    const put = (outputJobId: string, now: number) => storeReply(w.backend, { outputJobId, inputJobId, digest: sha(body), body, now, expiresAt }) as { ref: string };
    const { ref } = put(jobId, NOW);
    const epoch = w.ledger.runEpoch() as { value: number };
    must(
      w.ledger.recordFrontDoorOutput({
        recipient: "front-door", jobId, action: "reply_candidate", requestDigest: digest(jobId), candidateDigest: sha(body), stopGeneration: 0, executionGeneration: epoch.value, publication: null, now: NOW,
        selfCandidate: { inputJobId, storedRef: ref, expiresAt, producerKind: "tool", dedupeKey: id() },
      }),
    );
    const later = NOW + ORPHAN_GRACE_MS * 3;
    put(id(), later);
    w.time.clock = { state: "ok", at: later };
    const before = w.bytes();
    expect(before.size).toBe(2);
    for (let i = 0; i <= at; i += 1) w.sweeps.tick();
    expect(w.bytes()).toEqual(before);
    expect(w.lines).toEqual([]);
  });
}

test("유예 안의 고아는 남기고, 지난 뒤에 지운다. 장부에 없는 답 글과 결과가 같다", () => {
  const w = world();
  const owner = id();
  must(w.ledger.enqueueInput({ requestId: owner, source: "admin-dm", sourceRef: { ref: `inbox/${owner}`, expiresAt: NOW + 9 * HOUR }, receivedAt: NOW }));
  const body = bytes("글");
  storeResult(w.backend, { runId: id(), owner, digest: sha(body), body, now: NOW });
  storeReply(w.backend, { outputJobId: id(), inputJobId: owner, digest: sha(body), body, now: NOW, expiresAt: NOW + 9 * HOUR });
  w.time.clock = { state: "ok", at: NOW + ORPHAN_GRACE_MS };
  w.pass();
  expect(w.files()).toHaveLength(2);
  w.time.clock = { state: "ok", at: NOW + ORPHAN_GRACE_MS + 1 };
  w.pass();
  expect(w.files()).toEqual([]);
});

test("사본에서 뜬 장부의 대조가 끝나기 전에는 장부에 없는 결과와 답 글을 고아로 보지 않고, 끝난 뒤에 지운다", () => {
  const w = world();
  dead(w);
  const path = join(tempDir(), "copy.db");
  const snapshot = w.ledger.createSnapshot({ path, maxBytes: 64 * 1024 * 1024 });
  if (!snapshot.ok) throw new Error(snapshot.reason);
  const copy = open(path);
  const time = { mono: 0 };
  const lines: unknown[] = [];
  const sweeps = createStoreSweeps({ ledger: copy, backend: w.backend, clock: { read: () => ({ state: "ok", at: NOW }) }, monoNow: () => time.mono, log: (_, fields) => void lines.push([fields.sweep, fields.reason, fields.deleted]) });
  for (const _ of NAMES) sweeps.tick();
  expect(lines.splice(0)).toEqual([["briefs", null, 1], ["results", null, 1], ["orphans", "snapshot_held", 0], ["replies", "snapshot_held", 0]]);
  expect(w.files()).toHaveLength(2);
  must(copy.confirmSnapshotReconciled({ snapshotId: snapshot.snapshotId, now: NOW + 1 }));
  time.mono = SWEEP_EVERY_MS;
  for (const _ of NAMES) sweeps.tick();
  expect(lines).toEqual([["orphans", null, 1], ["replies", null, 1]]);
  expect(w.files()).toEqual([]);
});

// 만료까지 100시간 남은 입력의 등록된 답 글, 결과, 질문. 정상 시계에서는 아무 정리도 지우지 않는다.
function living(w: ReturnType<typeof world>) {
  const owner = id();
  const jobId = id();
  const expiresAt = NOW + 100 * HOUR;
  must(w.ledger.applyFrontDoorInput({ sender: "front-door", jobId: owner, requestDigest: digest(owner), stopGeneration: 0, source: "admin", sourceRef: { ref: `source-store/${id()}`, digest: digest("source"), expiresAt }, now: NOW }));
  const body = bytes("살아 있는 글");
  const reply = storeReply(w.backend, { outputJobId: jobId, inputJobId: owner, digest: sha(body), body, now: NOW, expiresAt }) as { ref: string };
  const epoch = w.ledger.runEpoch() as { value: number };
  must(
    w.ledger.recordFrontDoorOutput({
      recipient: "front-door", jobId, action: "reply_candidate", requestDigest: digest(jobId), candidateDigest: sha(body), stopGeneration: 0, executionGeneration: epoch.value, publication: null, now: NOW,
      selfCandidate: { inputJobId: owner, storedRef: reply.ref, expiresAt, producerKind: "tool", dedupeKey: id() },
    }),
  );
  storeBrief(w.backend, { owner, retryKey: "start_worker:y", body, now: NOW, expiresAt });
  storeResult(w.backend, { runId: id(), owner, digest: sha(body), body, now: NOW });
}

// 만료까지 100시간 남은 입력이 지금 세션에서 부탁해 실행기에 배정된 진단(시작 전)과, 그 질문의 자리.
function assignedDiagnosis(w: ReturnType<typeof world>, prepare: () => void = () => {}) {
  const owner = id();
  must(w.ledger.applyFrontDoorInput({ sender: "front-door", jobId: owner, requestDigest: digest(owner), stopGeneration: 0, source: "admin", sourceRef: { ref: `source-store/${id()}`, digest: digest("source"), expiresAt: NOW + 100 * HOUR }, now: NOW }));
  const { sessionId } = beginSession(w.ledger);
  must(w.ledger.setProcessedSeq({ sessionId, processedSeq: 1 }));
  const body = bytes("왜 다시 떴는지 찾는다");
  const dedupeKey = `start_worker:${owner}:diagnose`;
  const brief = storeBrief(w.backend, { owner, retryKey: dedupeKey, body, now: NOW, expiresAt: NOW + 100 * HOUR }) as { ref: string };
  const { ref } = must(w.ledger.recordToolRequest({ ref: id(), owner, dedupeKey, role: "diagnosis", purpose: "diagnose", sourceRef: brief.ref, inputDigest: sha(body), sessionId, callId: id(), now: NOW })).request;
  prepare();
  const { profileRevision, policyRevision, executorId, credential, budgetLeft } = worker();
  const { run } = must(w.ledger.assignToolRequest({ ref, runId: id(), snapshotDigest: digest("snapshot"), profileRevision, policyRevision, executorId, credential, deadlineAt: NOW + 50 * HOUR, budgetLeft, now: NOW }));
  return { owner, run, brief: brief.ref.slice("results/".length) };
}

test("진단이 배정을 기다리고, 돌고, 결과를 보고해 확정을 기다리는 동안 정리 넷이 돌아도 그 질문과 결과는 바이트 그대로다", () => {
  const w = world();
  // 단계마다 고아의 유예보다 오래 지나게 해, 유예가 아니라 장부의 근거로 남는 것을 본다.
  const untouched = (count: number) => {
    const before = w.bytes();
    expect(before.size).toBe(count);
    expect(steady(w, ORPHAN_GRACE_MS + SWEEP_EVERY_MS)).toEqual([]);
    expect(w.bytes()).toEqual(before);
  };
  const { owner, run } = assignedDiagnosis(w, () => untouched(1));
  untouched(1);
  const start = id();
  must(w.ledger.startRun({ runId: run.runId, requestId: start, stopGeneration: 0, now: NOW }));
  const receipt = { runId: run.runId, instructionRequestId: start, now: NOW };
  must(w.ledger.applyReceipt({ ...receipt, action: "receipt_accepted", instruction: "task_start", receiptId: id(), bodyDigest: digest("accepted") }, from(run)));
  must(w.ledger.applyReceipt({ ...receipt, action: "receipt_started", receiptId: id(), bodyDigest: digest("started") }, from(run)));
  expect(w.ledger.getRun(run.runId)).toMatchObject({ value: { state: "running" } });
  untouched(1);
  const answer = bytes("메모");
  const result = storeResult(w.backend, { runId: run.runId, owner, digest: sha(answer), body: answer, now: NOW }) as { ref: string };
  must(w.ledger.recordReport({ reportId: id(), action: "report_result", runId: run.runId, bodyDigest: digest("report"), storedRef: result.ref, resultDigest: sha(answer), signal: null, now: NOW }, from(run)));
  untouched(2);
});

test("작업자 결과는 같은 세션의 어느 말이든 잊으면 다음 정리에 사라지고, 다른 말의 만료나 취소로는 사라지지 않는다. 다른 세션의 결과는 남는다", () => {
  const w = world();
  const input = (hours: number) => {
    const owner = id();
    const ref = `source-store/${id()}`;
    must(w.ledger.applyFrontDoorInput({ sender: "front-door", jobId: owner, requestDigest: digest(owner), stopGeneration: 0, source: "admin", sourceRef: { ref, digest: digest("source"), expiresAt: NOW + hours * HOUR }, now: NOW }));
    return { owner, ref };
  };
  const [forgotten, expiring, cancelled, asked, elsewhere] = [input(100), input(0.5), input(100), input(100), input(100)];
  const first = beginSession(w.ledger);
  must(w.ledger.setProcessedSeq({ sessionId: first.sessionId, processedSeq: 4 }));
  const second = beginSession(w.ledger, { previous: first });
  must(w.ledger.setProcessedSeq({ sessionId: second.sessionId, processedSeq: 5 }));
  const body = bytes("메모");
  const [mine, other] = [asked, elsewhere].map(({ owner }) => {
    const stored = storeResult(w.backend, { runId: id(), owner, digest: sha(body), body, now: NOW });
    if (stored.status !== "stored") throw new Error(stored.status);
    return stored.ref.slice("results/".length);
  });
  must(w.ledger.cancelInput(cancelled.owner, NOW));
  // 결과를 장부에 적지 않았으므로 만료는 지나되 고아의 유예(ORPHAN_GRACE_MS) 안에 머문다.
  expect(steady(w, HOUR / 2)).toEqual([]);
  expect(w.ledger.inputSource({ requestId: expiring.owner, now: NOW + HOUR / 2 })).toMatchObject({ value: { ended: true } });
  expect(w.files()).toEqual([mine!, other!].sort());
  must(w.ledger.applyFrontDoorForget({ sender: "front-door", jobId: id(), requestDigest: digest("forget"), sourceRef: forgotten.ref, now: NOW }));
  expect(steady(w, SWEEP_EVERY_MS)).toMatchObject([{ sweep: "results", outcome: "ok", deleted: 1 }]);
  expect(w.files()).toEqual([other!]);
});

test("시작하지 않고 닫힌 진단(옛 정책의 대기 실행)의 질문은 닫힌 때가 아니라 부탁한 입력이 만료된 뒤의 정리가 지운다", () => {
  const w = world();
  const { run, brief } = assignedDiagnosis(w);
  // 배정 박자가 옛 정책의 대기 실행을 닫는 쓰기(assign-loop.ts의 closeStale)다.
  must(w.ledger.recordStopInstruction({ runId: run.runId, requestId: id(), action: "task_cancel", stopGeneration: 0, now: NOW }));
  expect(w.ledger.getRun(run.runId)).toMatchObject({ value: { state: "not_started" } });
  expect(w.pass()).toEqual([]);
  expect(steady(w, 99 * HOUR)).toEqual([]);
  expect(w.files()).toEqual([brief]);
  expect(steady(w, HOUR)).toMatchObject([{ sweep: "briefs", deleted: 1 }]);
  expect(w.files()).toEqual([]);
});

const unsettled = NAMES.map((sweep) => ({ event: "store_sweep", sweep, outcome: "unknown", reason: "clock_unsettled", deleted: 0, failed: 0, held: 0, refs: null }));
// 장부도 같은 시계를 쓴다.
function wall(w: ReturnType<typeof world>, at: number) {
  w.time.clock = { state: "ok", at };
  w.ledgerClock.at = at;
}
// 벽시계와 단조 시계를 함께 ms만큼 옮기고 한 주기를 돈다. pass가 스스로 옮기는 단조 시계만큼은 벽시계도 옮긴다.
function steady(w: ReturnType<typeof world>, ms: number) {
  if (w.time.clock.state !== "ok") throw new Error("시계");
  wall(w, w.time.clock.at + ms);
  w.time.mono += ms - SWEEP_EVERY_MS;
  return w.pass();
}

test("벽시계만 앞으로 크게 뛰면 다음 주기에도 지우지 않고, 확인 시간 동안 고르게 간 뒤에만 지운다. 그사이 또 뛰면 처음부터 다시 센다", () => {
  const w = world();
  living(w);
  expect(w.pass()).toEqual([]);
  const before = w.bytes();
  expect(before.size).toBe(3);
  wall(w, NOW + 200 * HOUR);
  expect(w.pass()).toEqual(unsettled);
  expect(steady(w, SWEEP_EVERY_MS)).toEqual([]);
  expect(steady(w, CLOCK_SETTLE_MS - 3 * SWEEP_EVERY_MS)).toEqual([]);
  // 확인 시간이 차기 한 주기 전에 다시 뛴다(아래 pass가 한 주기를 옮긴다).
  wall(w, NOW + 400 * HOUR);
  w.pass();
  expect(steady(w, CLOCK_SETTLE_MS - 1)).toEqual([]);
  expect(w.bytes()).toEqual(before);
  expect(steady(w, SWEEP_EVERY_MS).map((line) => [line.sweep, line.outcome])).toEqual(NAMES.map((sweep) => [sweep, "ok"]));
  expect(w.files()).toEqual([]);
});

test("여유 안의 앞섬은 뛴 것이 아니고, 여유보다 작은 앞섬이 쌓여 넘으면 뛴 것이다", () => {
  const w = world();
  w.pass();
  dead(w);
  wall(w, NOW + SWEEP_EVERY_MS + CLOCK_LEAP_MAX_MS);
  expect(w.pass().map((line) => [line.sweep, line.outcome, line.deleted])).toEqual(NAMES.map((sweep) => [sweep, "ok", 1]));
  dead(w);
  wall(w, NOW + 2 * SWEEP_EVERY_MS + CLOCK_LEAP_MAX_MS + 1);
  expect(w.pass()).toEqual(unsettled);
  expect(w.files()).toHaveLength(4);
});

for (const [name, seen, held] of [
  ["여유 안이면 첫 주기에 지운다", (l) => must(l.enqueueInput({ requestId: id(), source: "admin-dm", sourceRef: { ref: `inbox/${id()}`, expiresAt: NOW + 9 * HOUR }, receivedAt: NOW - START_GAP_MAX_MS })), false],
  ["여유보다 크면 확인 시간이 지난 뒤에 지운다", (l) => must(l.enqueueInput({ requestId: id(), source: "admin-dm", sourceRef: { ref: `inbox/${id()}`, expiresAt: NOW + 9 * HOUR }, receivedAt: NOW - START_GAP_MAX_MS - 1 })), true],
  ["입력이 오래됐어도 실행기의 연락이 방금이면 첫 주기에 지운다", (l) => {
    must(l.enqueueInput({ requestId: id(), source: "admin-dm", sourceRef: { ref: `inbox/${id()}`, expiresAt: NOW + 9 * HOUR }, receivedAt: NOW - 9 * HOUR }));
    void l.nonceStore().consume("executor/session/0/store-s", "ab".repeat(16), NOW - 1_000);
  }, false],
] as readonly [string, (ledger: ReturnType<typeof world>["ledger"]) => void, boolean][]) {
  test(`뜬 직후의 벽시계가 장부에 적힌 마지막 시각보다 앞선 것이 ${name}`, () => {
    const w = world();
    seen(w.ledger);
    const body = bytes("글");
    storeResult(w.backend, { runId: id(), owner: id(), digest: sha(body), body, now: NOW - ORPHAN_GRACE_MS - 1 });
    const time = { mono: 7_000, wall: NOW };
    const reasons: unknown[] = [];
    const sweeps = createStoreSweeps({ ledger: w.ledger, backend: w.backend, clock: { read: () => ({ state: "ok", at: time.wall }) }, monoNow: () => time.mono, log: (_, fields) => void reasons.push(fields.reason) });
    const pass = (ms: number) => {
      time.mono += ms;
      time.wall += ms;
      for (const _ of NAMES) sweeps.tick();
      return w.files().length;
    };
    // 만든 뒤 첫 주기까지 기다린 시간은 앞선 것으로 세지 않는다.
    expect(pass(3 * HOUR)).toBe(held ? 1 : 0);
    expect(reasons).toEqual(held ? NAMES.map(() => "clock_unsettled") : [null]);
    expect(pass(CLOCK_SETTLE_MS - 1)).toBe(held ? 1 : 0);
    expect(pass(SWEEP_EVERY_MS)).toBe(0);
  });
}

test("장부의 마지막 시각을 읽지 못한 채 뜨면 확인 시간만큼 늦춰 지운다", () => {
  const w = world();
  dead(w);
  w.fault.ledger = true;
  const time = { ms: 0 };
  const sweeps = createStoreSweeps({ ledger: w.ledger, backend: w.backend, clock: { read: () => ({ state: "ok", at: NOW + time.ms }) }, monoNow: () => time.ms, log: () => {} });
  w.fault.ledger = false;
  for (const _ of NAMES) sweeps.tick();
  expect(w.files()).toHaveLength(4);
  time.ms = CLOCK_SETTLE_MS;
  for (const _ of NAMES) sweeps.tick();
  expect(w.files()).toEqual([]);
});

test("장부가 생기기 전에 보관된 결과와 답 글은 유예가 지나도 지우지 않고 held로 알린다. 답 글은 머리의 기한이 지나면 지운다", () => {
  const w = world();
  const installedAt = NOW - 24 * HOUR;
  const body = bytes("앞 장부의 글");
  const store = (now: number) => [
    storeResult(w.backend, { runId: id(), owner: id(), digest: sha(body), body, now }),
    storeReply(w.backend, { outputJobId: id(), inputJobId: id(), digest: sha(body), body, now, expiresAt: NOW + HOUR }),
  ].map((answer) => (answer as { ref: string }).ref.slice("results/".length));
  const [result, reply] = store(installedAt - 1);
  store(installedAt);
  const lines = w.pass();
  expect(w.files()).toEqual([result!, reply!].sort());
  expect(lines).toEqual([
    { event: "store_sweep", sweep: "orphans", outcome: "ok", reason: null, deleted: 1, failed: 0, held: 1, refs: `results/${result}` },
    { event: "store_sweep", sweep: "replies", outcome: "ok", reason: null, deleted: 1, failed: 0, held: 1, refs: `results/${reply}` },
  ]);
  expect(w.pass()).toEqual([]);
  expect(steady(w, HOUR)).toMatchObject([{ sweep: "replies", deleted: 1, held: 0 }]);
  expect(w.files()).toEqual([result!]);
});

test("결과 묶음의 정리는 보관소를 넘겼을 때만 다섯째로 돌고, 시계를 모르면 부르지 않으며 센 것을 기록한다", () => {
  const w = world();
  const asked: number[] = [];
  const lines: Record<string, unknown>[] = [];
  const time: { clock: ClockReading } = { clock: { state: "regressed" } };
  const sweep = (now: number) => (asked.push(now), { deleted: ["a", "b"], failed: ["c"], held: [] });
  let mono = 5_000;
  const sweeps = createStoreSweeps({ ledger: w.ledger, backend: w.backend, artifacts: { sweep, runsOf: () => [] }, clock: { read: () => time.clock }, monoNow: () => mono, log: (event, fields) => void lines.push({ event, ...fields }) });
  for (let i = 0; i < 10; i += 1) sweeps.tick();
  expect(asked).toEqual([]);
  expect(lines.filter((line) => line.sweep === "artifacts")).toMatchObject([{ outcome: "unknown", reason: "clock", deleted: 0 }]);
  time.clock = { state: "ok", at: NOW };
  mono += SWEEP_EVERY_MS;
  for (let i = 0; i < 10; i += 1) sweeps.tick();
  expect(asked).toEqual([NOW]);
  expect(lines.filter((line) => line.sweep === "artifacts").at(-1)).toMatchObject({ outcome: "ok", deleted: 2, failed: 1, held: 0 });
  expect(w.pass().some((line) => line.sweep === "artifacts")).toBe(false);
});

test("취소하거나 잊거나 만료된 입력의 결과 묶음은 다음 주기에 사라지고, 살아 있는 입력의 것은 남는다. 끝난 입력을 모르면 지우지 않는다", () => {
  const w = world();
  const dir = tempDir();
  const made = openArtifactStore(dir, createFileResultBackend);
  if (!made.ok) throw new Error(made.reason);
  const lines: Record<string, unknown>[] = [];
  let mono = 5_000;
  let now = NOW;
  const sweeps = createStoreSweeps({ ledger: w.ledger, backend: w.backend, artifacts: made.store, clock: { read: () => ({ state: "ok", at: now }) }, monoNow: () => mono, log: (event, fields) => void lines.push({ event, ...fields }) });
  const pass = () => {
    for (let i = 0; i < 5; i += 1) sweeps.tick();
    mono += SWEEP_EVERY_MS;
    now += SWEEP_EVERY_MS;
    return readdirSync(join(dir, "artifacts")).sort();
  };
  const body = bytes("묶음");
  const put = (hours: number) => {
    const owner = id();
    const runId = id();
    const sourceRef = { ref: `source-store/${id()}`, digest: digest("source"), expiresAt: NOW + hours * HOUR };
    must(w.ledger.applyFrontDoorInput({ sender: "front-door", jobId: owner, requestDigest: digest(owner), stopGeneration: 0, source: "admin", sourceRef, now: NOW }));
    // 네 실행이 같은 바이트를 냈다.
    expect(made.store.keep({ runId, digest: sha(body), bytes: body }, owner, NOW)).toBeNull();
    return { owner, runId, sourceRef };
  };
  const cancelled = put(24);
  const forgotten = put(24);
  const expiring = put(1);
  const alive = put(24);
  const all = [cancelled, forgotten, expiring, alive].map((one) => one.runId).sort();
  expect(pass()).toEqual(all);
  must(w.ledger.cancelInput(cancelled.owner, NOW));
  must(w.ledger.applyFrontDoorForget({ sender: "front-door", jobId: id(), requestDigest: digest("forget"), sourceRef: forgotten.sourceRef.ref, now: NOW }));
  w.fault.ledger = true;
  expect(pass()).toEqual(all);
  expect(lines.filter((line) => line.sweep === "artifacts")).toMatchObject([{ outcome: "unknown", reason: "ledger", deleted: 0 }]);
  w.fault.ledger = false;
  expect(pass()).toEqual([expiring.runId, alive.runId].sort());
  now = NOW + HOUR;
  mono += HOUR;
  expect(pass()).toEqual([alive.runId]);
});

test("확정 전인 게시 후보의 묶음은 입력이 만료돼도 남고 확정되거나 보관 기한이 되면 사라진다. 취소하거나 잊은 입력의 것은 남기지 않는다", () => {
  const w = world();
  const dir = tempDir();
  const made = openArtifactStore(dir, createFileResultBackend);
  if (!made.ok) throw new Error(made.reason);
  const lines: Record<string, unknown>[] = [];
  const time = { mono: 5_000, now: NOW };
  const seen = { publications: 0, unread: false };
  const ledger = new Proxy(w.ledger, {
    get(target, name) {
      const value = Reflect.get(target, name, target);
      if (typeof value !== "function") return value;
      if (name !== "publications") return value.bind(target);
      return () => ((seen.publications += 1), seen.unread ? { known: false, reason: "io_error" } : target.publications());
    },
  });
  const sweeps = createStoreSweeps({ ledger, backend: w.backend, artifacts: made.store, clock: { read: () => ({ state: "ok", at: time.now }) }, monoNow: () => time.mono, log: (event, fields) => void lines.push({ event, ...fields }) });
  const pass = (at: number) => {
    time.mono += Math.max(SWEEP_EVERY_MS, at - time.now);
    time.now = at;
    for (let i = 0; i < 5; i += 1) sweeps.tick();
    return readdirSync(join(dir, "artifacts")).sort();
  };
  const body = bytes("묶음");
  const put = (issued: boolean) => {
    const owner = id();
    const sourceRef = { ref: `source-store/${id()}`, digest: digest("source"), expiresAt: NOW + HOUR };
    must(w.ledger.applyFrontDoorInput({ sender: "front-door", jobId: owner, requestDigest: digest(owner), stopGeneration: 0, source: "admin", sourceRef, now: NOW }));
    const { runId } = must(w.ledger.admitRun(worker({ inputRequestId: owner }))).run;
    expect(made.store.keep({ runId, digest: sha(body), bytes: body }, owner, NOW)).toBeNull();
    const jobId = issued ? sendOutput(w.ledger, "publication_candidate", { candidateDigest: sha(body), runId }).job.jobId : "";
    return { owner, runId, sourceRef, jobId };
  };
  const [cancelled, forgotten, waiting, answered, never] = [put(true), put(true), put(true), put(true), put(false)];
  must(w.ledger.cancelInput(cancelled.owner, NOW));
  must(w.ledger.applyFrontDoorForget({ sender: "front-door", jobId: id(), requestDigest: digest("forget"), sourceRef: forgotten.sourceRef.ref, now: NOW }));
  expect(pass(NOW + SWEEP_EVERY_MS)).toEqual([waiting.runId, answered.runId, never.runId].sort());
  // 만료된 입력의 묶음이 없는 동안에는 게시 줄을 읽지 않는다.
  expect(seen.publications).toBe(0);

  seen.unread = true;
  expect(pass(NOW + HOUR)).toHaveLength(3);
  expect(lines.at(-1)).toMatchObject({ sweep: "artifacts", outcome: "unknown", reason: "ledger", deleted: 0 });
  seen.unread = false;
  expect(pass(NOW + HOUR + SWEEP_EVERY_MS)).toEqual([waiting.runId, answered.runId].sort());
  must(w.ledger.settleFrontDoorPublication({ recipient: "front-door", jobId: answered.jobId, outcome: "posted", prNumber: 17, now: NOW }));
  expect(pass(NOW + HOUR + 2 * SWEEP_EVERY_MS)).toEqual([waiting.runId]);
  expect(pass(NOW + 168 * HOUR - 1)).toEqual([waiting.runId]);
  expect(pass(NOW + 168 * HOUR + SWEEP_EVERY_MS)).toEqual([]);
});

test("결과 묶음은 같은 세션의 다른 말을 잊으면 현관이 받아 가는 중이어도 다음 정리에 사라진다. 잊음을 읽지 못하면 그 묶음만 남아 다음을 기다리고, 다른 말의 만료나 다른 세션의 잊음으로는 사라지지 않는다", () => {
  const w = world();
  const dir = tempDir();
  const made = openArtifactStore(dir, createFileResultBackend);
  if (!made.ok) throw new Error(made.reason);
  const time = { mono: 5_000, now: NOW };
  const sweeps = createStoreSweeps({ ledger: w.ledger, backend: w.backend, artifacts: made.store, clock: { read: () => ({ state: "ok", at: time.now }) }, monoNow: () => time.mono, log: () => {} });
  const pass = (ms = SWEEP_EVERY_MS) => {
    time.mono += ms;
    time.now += ms;
    for (let i = 0; i < 5; i += 1) sweeps.tick();
    return readdirSync(join(dir, "artifacts")).sort();
  };
  const body = bytes("묶음");
  const say = (hours: number) => {
    const owner = id();
    const sourceRef = { ref: `source-store/${id()}`, digest: digest("source"), expiresAt: NOW + hours * HOUR };
    must(w.ledger.applyFrontDoorInput({ sender: "front-door", jobId: owner, requestDigest: digest(owner), stopGeneration: 0, source: "admin", sourceRef, now: NOW }));
    return { owner, ref: sourceRef.ref };
  };
  const put = (hours: number) => {
    const { owner } = say(hours);
    const { runId } = must(w.ledger.admitRun(worker({ inputRequestId: owner }))).run;
    expect(made.store.keep({ runId, digest: sha(body), bytes: body }, owner, NOW)).toBeNull();
    return { owner, runId, jobId: sendOutput(w.ledger, "publication_candidate", { candidateDigest: sha(body), runId }).job.jobId };
  };
  // 앞 세션: 잊을 말, 확정 전인 것, 만료만 되고 확정 전인 것, 이미 올라간 것. 뒤 세션: 확정 전인 것, 취소할 것.
  const said = say(100);
  const [waiting, lapsed, posted] = [put(100), put(1), put(100)];
  const first = beginSession(w.ledger);
  must(w.ledger.setProcessedSeq({ sessionId: first.sessionId, processedSeq: 4 }));
  const [elsewhere, cancelled] = [put(100), put(100)];
  const second = beginSession(w.ledger, { previous: first });
  must(w.ledger.setProcessedSeq({ sessionId: second.sessionId, processedSeq: 6 }));
  must(w.ledger.settleFrontDoorPublication({ recipient: "front-door", jobId: posted.jobId, outcome: "posted", prNumber: 17, now: NOW }));
  const names = (...kept: { runId: string }[]) => kept.map(({ runId }) => runId).sort();
  expect(pass(HOUR)).toEqual(names(waiting, lapsed, posted, elsewhere, cancelled));

  const rows = w.ledger.publications();
  must(w.ledger.applyFrontDoorForget({ sender: "front-door", jobId: id(), requestDigest: digest("forget"), sourceRef: said.ref, now: NOW }));
  must(w.ledger.cancelInput(cancelled.owner, NOW));
  w.fault.forget = true;
  expect(pass()).toEqual(names(waiting, lapsed, posted, elsewhere));
  w.fault.forget = false;
  expect(pass()).toEqual(names(elsewhere));
  expect(w.ledger.publications()).toEqual(rows);
  expect(w.ledger.health()).toEqual({ writable: true });
});

test("만료만 된 입력이 없으면 읽지 못한 묶음이 있어도 게시 줄을 읽지 않고, 취소된 입력의 묶음을 지운다", () => {
  const w = world();
  const dir = tempDir();
  let broken = "";
  const files = {
    ...nodeFilePort,
    open: (path: string, flags: number, mode?: number) => {
      if (broken !== "" && path.includes(broken)) throw Object.assign(new Error("EIO"), { code: "EIO" });
      return nodeFilePort.open(path, flags, mode as number);
    },
  };
  const made = openArtifactStore(dir, (options) => createFileResultBackend({ ...options, files }));
  if (!made.ok) throw new Error(made.reason);
  const lines: Record<string, unknown>[] = [];
  const ledger = new Proxy(w.ledger, {
    get(target, name) {
      const value = Reflect.get(target, name, target);
      if (name === "publications") return () => ({ known: false, reason: "io_error" });
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const sweeps = createStoreSweeps({ ledger, backend: w.backend, artifacts: made.store, clock: { read: () => ({ state: "ok", at: NOW }) }, monoNow: () => 5_000, log: (event, fields) => void lines.push({ event, ...fields }) });
  const body = bytes("묶음");
  const put = () => {
    const owner = id();
    const runId = id();
    const sourceRef = { ref: `source-store/${id()}`, digest: digest("source"), expiresAt: NOW + HOUR };
    must(w.ledger.applyFrontDoorInput({ sender: "front-door", jobId: owner, requestDigest: digest(owner), stopGeneration: 0, source: "admin", sourceRef, now: NOW }));
    expect(made.store.keep({ runId, digest: sha(body), bytes: body }, owner, NOW)).toBeNull();
    return { owner, runId };
  };
  const [cancelled, unread] = [put(), put()];
  must(w.ledger.cancelInput(cancelled.owner, NOW));
  broken = unread.runId;
  expect(made.store.read(unread.runId, sha(body))).toEqual({ status: "unknown" });
  for (let i = 0; i < 5; i += 1) sweeps.tick();
  expect(readdirSync(join(dir, "artifacts"))).toEqual([unread.runId]);
  expect(lines.at(-1)).toMatchObject({ sweep: "artifacts", outcome: "ok", deleted: 1, held: 1 });
});

test("끝난 정리는 시계를 읽기 전에 빠져, 부른 차례와 시계 읽기와 기록이 그 정리가 없는 것과 같다. 끝나지 않은 동안에는 계속 돈다. 지우지 못한 배운 문장의 번호는 기록에 싣지 않는다", () => {
  type Extra = { run: () => { deleted: string[]; failed: string[]; held: string[] }; finished: () => boolean };
  const drive = (memos?: Extra, learned?: Extra) => {
    const seen: string[] = [];
    const time = { mono: 5_000, wall: NOW };
    const made = createFileResultBackend({ dir: tempDir(), maxRecordBytes: 32_768 });
    if (made.status !== "ok") throw new Error("보관소");
    const ledger = new Proxy(ready(open(tempPath())), { get: (target, name) => { const value = Reflect.get(target, name); return typeof value === "function" ? (seen.push(String(name)), value.bind(target)) : value; } });
    const sweeps = createStoreSweeps({ ledger, backend: made.backend, ...(memos === undefined ? {} : { memos }), ...(learned === undefined ? {} : { learned }), clock: { read: () => (seen.push("clock"), { state: "ok", at: time.wall }) }, monoNow: () => (seen.push("mono"), time.mono), log: (_, fields) => void seen.push(JSON.stringify(fields)) });
    const round = () => {
      time.mono += SWEEP_EVERY_MS;
      time.wall += SWEEP_EVERY_MS;
      const from = seen.length;
      for (let i = 0; i < 12; i += 1) sweeps.tick();
      return seen.slice(from);
    };
    return { round, leap: () => void (time.wall += CLOCK_LEAP_MAX_MS * 2) };
  };
  const rounds = (d: ReturnType<typeof drive>) => [d.round(), d.round(), (d.leap(), d.round()), d.round()];
  const none = rounds(drive());
  expect(none[0]!.filter((each) => each === "clock")).toHaveLength(NAMES.length);
  const over: Extra = { run: () => { throw new Error("부르지 않는다"); }, finished: () => true };
  for (const ended of [[over], [undefined, over], [over, over]] as const) expect(rounds(drive(...ended))).toEqual(none);

  const state = { ran: 0, done: false };
  const late = drive({ run: () => ((state.ran += 1), { deleted: [], failed: [], held: [] }), finished: () => { if (state.ran === 1) throw new Error("모름"); return state.done; } });
  expect([late.round(), late.round(), late.round()].map((each) => each.filter((name) => name === "clock").length)).toEqual([5, 5, 5]);
  state.done = true;
  late.round();
  expect([state.ran, late.round()]).toEqual([3, none[1]!]);

  const stuck = () => ({ deleted: [], failed: ["번호"], held: [] });
  const [memos, learned] = [drive({ run: stuck, finished: () => false }), drive(undefined, { run: stuck, finished: () => false })].map((each) => each.round().filter((name) => name.includes('"failed":1')).map((name) => JSON.parse(name)));
  expect([memos, learned]).toEqual([[expect.objectContaining({ sweep: "memos", refs: "번호" })], [{ sweep: "learned", outcome: "ok", reason: null, deleted: 0, failed: 1, held: 0, refs: null }]]);
});
