// 결과의 받음 확인과 실행기의 본문 지우기의 차례를 두 쪽을 이어 본다: 결과가 장부에 커밋된 뒤에만 ack가 만들어지고,
// 실행기는 그 ack를 받은 뒤에만 본문을 지운다. 실제 장부 파일, 실제 결과 보관소, 실제 실행기 저장소를 쓴다.
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { copyFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { type Envelope, type Verified, verifyEnvelope } from "../../../src/contract/v1/index.ts";
import type { Ledger } from "../../../src/ledger/index.ts";
import { handleForward, type ReceiptOutcome } from "../../../src/supervisor/dispatch/receipts.ts";
import { createFileResultBackend, nodeFilePort } from "../../../src/supervisor/scheduler/result-store-file.ts";
import { executorKeys, fromSupervisor, onDiskEvents, pause, rig, type Rig, start } from "../../executor/support.ts";
import { id, must, NOW, open, ready, startedWorker, tempDir, tempPath } from "../../ledger/helpers.ts";

const rigs: Rig[] = [];
afterEach(async () => {
  for (const r of rigs.splice(0)) {
    await r.cleanup.terminate();
    await Promise.race([r.worker.idle(), pause(1_000)]);
  }
});

async function verified(envelope: Envelope): Promise<Verified> {
  const result = await verifyEnvelope(envelope, {
    now: envelope.header.issued_at,
    expectedRecipient: "supervisor",
    publicKeyFor: () => executorKeys.publicKey,
    stopGeneration: 0,
    runGeneration: () => 1,
    nonces: { consume: () => true },
  });
  if (!result.ok) throw new Error(`검증 실패: ${result.reason}`);
  return result;
}

// 장부가 그 실행기에 맡긴 실행 하나를 실행기가 끝까지 돌려 보고를 냈다.
async function reportedRun() {
  const path = tempPath();
  const ledger = open(path);
  ready(ledger);
  const r = await rig();
  rigs.push(r);
  const owner = id();
  must(ledger.enqueueInput({ requestId: owner, source: "test", sourceRef: { ref: `inputs/${id()}`, expiresAt: NOW + 600_000 }, receivedAt: NOW }));
  const { runId } = startedWorker(ledger, { inputRequestId: owner, executorId: r.worker.name });
  await start(r, { runId });
  await r.worker.idle();
  const made = createFileResultBackend({ dir: tempDir(), maxRecordBytes: 32 * 1024, files: nodeFilePort });
  if (made.status !== "ok") throw new Error(made.status);
  const envelope = r.transport.of("report_result")[0]!;
  const report = await verified(envelope);
  // 지금 감독이 꺼졌다면 남을 장부에서 센다. 장부는 파일을 혼자 잠그므로 본체와 WAL의 사본을 연다. 커밋되지 않은 줄은 여기 보이지 않는다.
  const committed = () => {
    const copy = join(tempDir(), "copy.db");
    for (const suffix of ["", "-wal"]) if (existsSync(path + suffix)) copyFileSync(path + suffix, copy + suffix);
    const other = new Database(copy);
    try {
      return (other.query("SELECT count(*) AS n FROM deliveries WHERE id = ?").get(envelope.body.report_id) as { n: number }).n;
    } finally {
      other.close();
    }
  };
  const handle = (port: Ledger, onAck: () => void = () => {}): ReceiptOutcome =>
    handleForward(
      { forward: { verified: report, connection: 1 }, now: r.clock.now(), stopGeneration: 0, pendingQueries: [], links: { current: () => true }, backlog: [] },
      { ledger: port, results: { backend: made.backend, ledger: port }, random: { bytes: (n) => (onAck(), new Uint8Array(n).fill(7)) } },
    );
  // 감독이 낸 결과를 실행기에 닿게 한다. ack가 없으면 아무것도 보내지 않는다.
  const deliver = async (outcome: ReceiptOutcome) => {
    if (outcome.outcome !== "ack") return;
    await r.connection.receive(fromSupervisor(r.clock, r.worker.name, "ack", { ids: [...(outcome.ack.body as { ids: string[] }).ids] }, { stop_generation: 0 }));
  };
  const bodyKept = () => "result" in onDiskEvents(r.dir, runId).find((e) => e.action === "report_result")!.body;
  return { r, runId, ledger, committed, handle, deliver, bodyKept };
}

test("ack는 결과가 장부 파일에 커밋된 뒤에만 만들어지고, 그 ack가 닿은 뒤에만 실행기의 본문이 없다", async () => {
  const run = await reportedRun();
  expect(run.committed()).toBe(0);
  const seen: { committed: number; kept: boolean }[] = [];
  const outcome = run.handle(run.ledger, () => seen.push({ committed: run.committed(), kept: run.bodyKept() }));
  expect(outcome.outcome).toBe("ack");
  // 초안을 만드는 순간 이미 커밋된 줄이 있고, 실행기의 본문은 아직 있다.
  expect(seen).toEqual([{ committed: 1, kept: true }]);
  expect(run.bodyKept()).toBe(true);
  await run.deliver(outcome);
  expect(run.bodyKept()).toBe(false);
  // 앞의 ack가 유실된 것과 같은 재전송도 다시 ack하고, 지운 기록은 그대로다.
  await run.deliver(run.handle(run.ledger));
  expect(run.bodyKept()).toBe(false);
});

test("장부가 결과를 적지 못하면 ack가 없고 실행기의 본문이 남는다", async () => {
  const run = await reportedRun();
  const refusing = new Proxy(run.ledger, {
    get(target, key) {
      if (key === "recordReport") {
        return () => {
          throw new Error("disk");
        };
      }
      const value = Reflect.get(target, key, target) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
  const outcome = run.handle(refusing);
  expect(outcome.outcome).toBe("ledger_failed");
  await run.deliver(outcome);
  expect(run.committed()).toBe(0);
  expect(run.bodyKept()).toBe(true);
});
