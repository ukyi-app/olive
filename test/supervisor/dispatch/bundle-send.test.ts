// 보관한 변경 묶음을 자체 리뷰 실행기로 보내는 자리. 장부와 서버는 이 모듈이 부르는 면만 흉내 낸 가짜다. 실제 소켓을 지나는 흐름은 test/e2e/review-bundle.test.ts가 본다.
import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { type BundleDeskPorts, type BundleNote, type BundleRead, createBundleDesk } from "../../../src/supervisor/dispatch/bundle-send.ts";
import type { ForwardInput, ReceiptOutcome } from "../../../src/supervisor/dispatch/receipts.ts";
import type { SendEnd, WriteFrameOptions, WriteFrameResult } from "../../../src/supervisor/transport/server.ts";
import { ArtifactAssembler, sha256Hex } from "../../../src/transport/artifact.ts";
import { createArtifactFrameDecoder } from "../../../src/transport/framing.ts";

const PIECE = 32_768;
const EXECUTOR = "executor/pr_review/r1/s1";
const NOW = 1_800_000_000_000;
const body = (length: number) => Uint8Array.from({ length }, (_, i) => (i * 131 + (i >> 8)) & 0xff);
const BYTES = body(PIECE * 2 + 5);
const DIGEST = sha256Hex(BYTES);
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function world(over: { role?: string; read?: () => BundleRead; answers?: WriteFrameResult[]; ends?: SendEnd[]; isPullRun?: BundleDeskPorts["isPullRun"] } = {}) {
  const runId = randomUUID();
  const row = {
    runId, role: over.role ?? "pr_review", kind: "worker", state: "preparing", executorId: EXECUTOR, snapshotDigest: DIGEST, acceptedReceiptId: "r", stopReceiptId: null, cleanedReceiptId: null,
    resultDigest: null, deadlineAt: NOW + 600_000, credential: { account: "acct-a", method: "subscription", revision: "c1", digest: "c".repeat(64) },
  };
  const gate = { generation: 0 as number | null, open: true };
  const frames: Uint8Array[] = [];
  const raw: Uint8Array[] = [];
  const notes: BundleNote[] = [];
  const handed: Uint8Array[] = [];
  const reads: { runId: string; digest: string }[] = [];
  const settles: ((end: SendEnd) => void)[] = [];
  const ports: BundleDeskPorts = {
    server: {
      writeFrame: (_connection: number, _principal: string, frame: Uint8Array, options: WriteFrameOptions): WriteFrameResult => {
        const stop = options.lastCheck();
        if (stop !== null) return { kind: "not_written", reason: "refused", refusal: stop };
        const answer = over.answers?.shift() ?? { kind: "written" };
        if (answer.kind !== "written") return answer;
        raw.push(frame);
        frames.push(new Uint8Array(frame));
        settles.push(options.settled);
        return answer;
      },
    } as never,
    ledger: { getRun: (id: string) => ({ known: true, value: id === runId ? row : null }) } as never,
    gate: { stopGeneration: () => gate.generation, intakeOpen: () => gate.open },
    clock: { now: () => NOW },
    read: (query) => {
      reads.push(query);
      const got = over.read?.() ?? { status: "ok" as const, bytes: new Uint8Array(BYTES) };
      if (got.status === "ok") handed.push(got.bytes);
      return got;
    },
    observe: (note) => notes.push(note),
    isPullRun: over.isPullRun ?? (() => false),
  };
  const receipt: [ForwardInput["forward"], ReceiptOutcome] = [
    { connection: 7, verified: { ok: true, action: "receipt_accepted", header: { action: "receipt_accepted", sender: EXECUTOR }, body: { receipt_id: "r", run_id: runId, instruction: "task_start" } } } as never,
    { outcome: "ack", action: "receipt_accepted", id: "r" } as never,
  ];
  // 실린 조각마다 끝을 알리며 더 실릴 것이 없을 때까지 돌린다.
  const drain = async (end: SendEnd = "flushed") => {
    for (let at = 0; at < settles.length; at++) {
      settles[at]!(end);
      await tick();
    }
  };
  return { runId, row, gate, frames, raw, notes, handed, reads, settles, receipt, drain, desk: createBundleDesk(ports) };
}
const joined = (frames: readonly Uint8Array[]) => {
  const [decoder, assembler] = [createArtifactFrameDecoder(), new ArtifactAssembler()];
  const steps = frames.flatMap((frame) => decoder.push(frame).frames).map((frame) => (frame.kind === "artifact" ? assembler.push(frame.piece) : null));
  const last = steps.at(-1);
  return last?.kind === "done" ? last : null;
};
const zeroed = (list: readonly Uint8Array[]) => list.every((bytes) => bytes.every((byte) => byte === 0));

test("보내기: 앞 조각이 소켓을 떠난 뒤에 다음 조각을 싣고, 같은 바이트가 그 실행 ID로 한 번 간다. 틀과 사본은 0이 된다", async () => {
  const w = world();
  const done = w.desk.onReceipt(...w.receipt);
  await tick();
  expect(w.frames.length).toBe(1);
  await w.desk.onReceipt(...w.receipt);
  await w.drain();
  await done;
  const got = joined(w.frames)!;
  expect([w.frames.length, got.runId, got.digest, Buffer.compare(got.bytes, BYTES)]).toEqual([3, w.runId, DIGEST, 0]);
  expect(w.reads).toEqual([{ runId: w.runId, digest: DIGEST }]);
  expect(w.notes).toEqual([{ kind: "written", connection: 7, runId: w.runId }]);
  expect(zeroed([...w.raw, ...w.handed])).toBe(true);
  await w.desk.onReceipt(...w.receipt);
  expect(w.frames.length).toBe(3);
});

test("시작 앞의 읽기: 지문과 길이만 내고 바이트를 쥐지 않는다. 없거나, 모르거나, 다른 바이트거나, 상한 밖이면 쓸 수 없다", () => {
  const w = world();
  expect(w.desk.claim({ runId: w.runId, digest: DIGEST })).toEqual({ kind: "ready", claim: { digest: DIGEST, length: BYTES.length } });
  expect(zeroed(w.handed)).toBe(true);
  const huge = body(1_048_577);
  const cases: [() => BundleRead, string, string][] = [
    [() => ({ status: "missing" }), DIGEST, "missing"],
    [() => ({ status: "unknown" }), DIGEST, "unknown"],
    [() => { throw new Error("EIO"); }, DIGEST, "unknown"],
    [() => ({ status: "ok", bytes: body(3) }), DIGEST, "mismatch"],
    [() => ({ status: "ok", bytes: huge }), sha256Hex(huge), "mismatch"],
    [() => ({ status: "ok", bytes: new Uint8Array(0) }), sha256Hex(new Uint8Array(0)), "mismatch"],
  ];
  for (const [read, digest, reason] of cases) {
    const bad = world({ read });
    expect(bad.desk.claim({ runId: bad.runId, digest })).toEqual({ kind: "unusable", reason: reason as never });
  }
});

test("보내지 않는 때: 다른 역할, 접수가 닫힘, 정지 세대를 모름, 읽지 못함. 넘긴 바이트가 0이면 다음 영수증에 보낸다", async () => {
  for (const role of ["diagnosis", "code_author"]) {
    const other = world({ role });
    await other.desk.onReceipt(...other.receipt);
    expect([role, other.frames.length, other.reads.length, other.notes]).toEqual([role, 0, 0, []]);
  }
  // 공개 PR 리뷰는 역할이 같지만 볼 묶음이 없다: 보관소를 읽지도, 빠졌다고 적지도 않는다. 자체 리뷰는 그대로 보낸다.
  const pull = world({ isPullRun: () => true });
  void pull.desk.onReceipt(...pull.receipt);
  await tick();
  expect([pull.frames.length, pull.reads.length, pull.notes]).toEqual([0, 0, []]);
  const self = world({ isPullRun: () => false });
  const sending = self.desk.onReceipt(...self.receipt);
  await self.drain();
  await sending;
  expect(self.reads.length).toBe(1);
  for (const [shut, reason] of [[{ open: false }, "intake_closed"], [{ generation: null }, "stop_generation_unknown"]] as const) {
    const w = world();
    const before = { ...w.gate };
    Object.assign(w.gate, shut);
    await w.desk.onReceipt(...w.receipt);
    expect([w.frames.length, w.notes]).toEqual([0, [{ kind: "not_written", connection: 7, runId: w.runId, reason }]]);
    Object.assign(w.gate, before);
    const done = w.desk.onReceipt(...w.receipt);
    await tick();
    await w.drain();
    await done;
    expect(joined(w.frames)).not.toBeNull();
  }
  let reads = 0;
  const flaky = world({ read: () => (reads++ === 0 ? { status: "unknown" } : { status: "ok", bytes: new Uint8Array(BYTES) }), answers: [{ kind: "not_written", reason: "not_recognized" } as WriteFrameResult] });
  await flaky.desk.onReceipt(...flaky.receipt);
  await flaky.desk.onReceipt(...flaky.receipt);
  expect(flaky.notes.map((note) => [note.kind, "reason" in note ? note.reason : null])).toEqual([["unread", "unknown"], ["not_written", "not_recognized"]]);
  const done = flaky.desk.onReceipt(...flaky.receipt);
  await tick();
  await flaky.drain();
  await done;
  expect(joined(flaky.frames)).not.toBeNull();
});

test("보내는 도중: 연결이 닫히거나, 정지 세대가 바뀌거나, 넘겼는지 모르면 거기서 멈추고 다시 보내지 않는다", async () => {
  const written: WriteFrameResult = { kind: "written" };
  const cases: [string, (w: ReturnType<typeof world>) => Promise<void>, WriteFrameResult[]][] = [
    ["closed", (w) => w.drain("closed"), []],
    ["stop_generation_changed", async (w) => ((w.gate.generation = 1), w.drain()), []],
    ["write_unknown", (w) => w.drain(), [written, { kind: "unknown" }]],
  ];
  for (const [reason, act, answers] of cases) {
    const w = world({ answers });
    const done = w.desk.onReceipt(...w.receipt);
    await tick();
    await act(w);
    await done;
    expect([w.frames.length, w.notes]).toEqual([1, [{ kind: "cut", connection: 7, runId: w.runId, reason }]]);
    expect(zeroed([...w.raw, ...w.handed])).toBe(true);
    await w.desk.onReceipt(...w.receipt);
    expect(w.frames.length).toBe(1);
  }
});
