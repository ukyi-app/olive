// 주기 정리(store-sweeps.ts)의 때와 기록. 실제 장부와 실제 파일 보관소를 쓰고, 읽기 실패만 끼워 넣는다. 조립에서 파일이 사라지고 남는
// 것은 boot-store-sweeps.test.ts가 본다.
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createStoreSweeps, ORPHAN_GRACE_MS, SWEEP_EVERY_MS } from "../../../src/supervisor/runtime/store-sweeps.ts";
import type { ClockReading } from "../../../src/supervisor/runtime/shared-clock.ts";
import { createFileResultBackend } from "../../../src/supervisor/scheduler/result-store-file.ts";
import { type ResultBackend, storeBrief, storeReply, storeResult } from "../../../src/supervisor/scheduler/result-store.ts";
import { digest, id, must, NOW, open, ready, tempDir, tempPath } from "../../ledger/helpers.ts";

const HOUR = 3_600_000;
const NAMES = ["briefs", "results", "orphans", "replies"];
const bytes = (text: string) => new TextEncoder().encode(text);
const sha = (body: Uint8Array) => createHash("sha256").update(body).digest("hex");

function world() {
  const fault = { ledger: false, keys: false };
  const ledger = ready(
    open(tempPath(), {
      faults: {
        at(point) {
          if (fault.ledger && point === "read") throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" });
        },
      },
    }),
  );
  const dir = tempDir();
  const made = createFileResultBackend({ dir, maxRecordBytes: 32_768 });
  if (made.status !== "ok") throw new Error("보관소");
  const backend: ResultBackend = new Proxy(made.backend, { get: (target, name) => (name === "keys" && fault.keys ? () => ({ status: "unknown" }) : Reflect.get(target, name)) });
  const time: { mono: number; clock: ClockReading } = { mono: 5_000, clock: { state: "ok", at: NOW } };
  const lines: Record<string, unknown>[] = [];
  const sweeps = createStoreSweeps({ ledger, backend, clock: { read: () => time.clock }, monoNow: () => time.mono, log: (event, fields) => void lines.push({ event, ...fields }) });
  return {
    ledger,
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
