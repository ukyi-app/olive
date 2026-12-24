// 앞 감독이 시작한 진단 실행이 장부에 남은 채 감독이 다시 뜬 뒤, 그 실행을 쥔 진단 실행기가 늦게 붙는 전체 순서. 루프백의 실제 상호 TLS
// 서버·실제 연결 표·실제 답 줄·실제 임시 장부로 조립(boot.ts)을 띄우고 현관 포트만 가짜다. 실행기 둘(세션, 진단)은 시험 클라이언트다.
// 기다리는 것은 조립의 기록과 소켓 사건뿐이고 시간을 재서 맞추지 않는다.
import { afterEach, expect, test } from "bun:test";
import type { KeyObject } from "node:crypto";
import { type Envelope, sealEnvelope } from "../../../src/contract/v1/index.ts";
import { openLedger } from "../../../src/ledger/index.ts";
import { bootSupervisor, type LogFields, type SupervisorDeps } from "../../../src/supervisor/runtime/boot.ts";
import { createFileResultBackend } from "../../../src/supervisor/scheduler/result-store-file.ts";
import { startConnectionServer } from "../../../src/supervisor/transport/server.ts";
import { createFrameDecoder, encodeFrame } from "../../../src/transport/framing.ts";
import { createTlsClient } from "../../../src/transport/tls-client.ts";
import { digest, from, grant, id, must, open, worker } from "../../ledger/helpers.ts";
import { type Issued, makePki, SUPERVISOR_DNS, SUPERVISOR_URI } from "../../transport/certs.ts";
import { baseSettings, type Captured, capturingMakers, executorKey, FILES, FRONT_ROWS, installedLedger, loopbackTime, registryDoc, resultDir, SESSION_TARGET, supervisorKeyPem } from "./boot-world.ts";

const SESSION = "executor/session/0/store-a";
const DIAGNOSIS = "executor/diagnosis/1/store-a";
const SESSION_URI = `spiffe://olive.internal/ns/${SESSION_TARGET.namespace}/executor/${SESSION_TARGET.target}`;
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

// 온 사건을 모두 쥐고, from번째 뒤로 맞는 첫 사건을 기다린다.
function queue<T>() {
  const seen: T[] = [];
  const waiting = new Set<() => void>();
  return {
    push(value: T) {
      seen.push(value);
      for (const look of [...waiting]) look();
    },
    next(match: (value: T) => boolean, from = 0): Promise<T> {
      return new Promise<T>((resolve) => {
        const look = () => {
          const found = seen.slice(from).find(match);
          if (found === undefined) return;
          waiting.delete(look);
          resolve(found);
        };
        waiting.add(look);
        look();
      });
    },
    count: () => seen.length,
    all: () => [...seen],
  };
}

test("앞 실행을 쥔 진단 실행기가 감독보다 늦게 붙음: 접수는 이미 열려 있고, 인사가 장부에 반영되고, 새 진단은 정리 영수증이 올 때까지 slot_busy이며, 감독은 재시작하지 않는다", async () => {
  const time = loopbackTime();
  const pki = makePki();
  const keys = { session: executorKey(), diagnosis: executorKey() };
  const { path } = installedLedger();

  // 앞 감독: 진단 실행 하나를 시작하고 시작 영수증까지 받은 뒤 끝났다.
  const at = time.wall();
  const before = open(path, { clock: time.wall });
  must(before.applyStop({ generation: 0, stopped: false, now: at }));
  expect(grant(before)).toBe(true);
  const prior = must(before.admitRun(worker({ executorId: DIAGNOSIS, now: at, deadlineAt: at + 600_000 }))).run;
  const startId = id();
  must(before.startRun({ runId: prior.runId, requestId: startId, stopGeneration: 0, now: at }));
  must(before.applyReceipt({ action: "receipt_started", receiptId: id(), runId: prior.runId, instructionRequestId: startId, bodyDigest: digest("started"), now: at }, from(prior)));
  before.close();

  const leaf = pki.supervisor();
  const text = (value: string) => new TextEncoder().encode(value);
  const files = new Map<string, Uint8Array>([
    [FILES.certificate, text(leaf.pem)],
    [FILES.privateKey, text(leaf.keyPem)],
    [FILES.trustBundle, text(pki.ca.pem)],
    [FILES.signingKey, text(supervisorKeyPem())],
    [FILES.registry, registryDoc([{ publicKeyRaw: keys.session.raw, slot: "session" }, { publicKeyRaw: keys.diagnosis.raw }])],
  ]);
  const log = queue<{ event: string; fields: LogFields }>();
  const captured: Captured = { pumps: 0, delivers: 0 };
  const deps: SupervisorDeps = {
    readFile: async (file) => {
      const bytes = files.get(file);
      if (bytes === undefined) throw new Error("ENOENT");
      return bytes;
    },
    openLedger,
    createResultBackend: createFileResultBackend,
    startServer: startConnectionServer,
    credentialFiles: { read: async () => ({ kind: "missing" }) as never },
    frontDoor: {
      stopAuthority: { latestStop: async () => null },
      publications: { lookup: () => Promise.reject(new Error("front_door_absent")) },
      peers: { contracts: async () => FRONT_ROWS },
    },
    wallNow: time.wall,
    monoNow: time.mono,
    setTimer: time.setTimer,
    random: time.random,
    log: (event, fields = {}) => log.push({ event, fields }),
    make: capturingMakers(captured, []),
  };
  const settings = baseSettings(path, resultDir(), {
    timing: { beatEveryMs: 20, beatWaitMs: 5_000, restoreStepWaitMs: 10_000, startupWaitMs: 10_000, stopWaitMs: 10_000 },
    registry: { environment: "home", targets: [{ target: "reader", namespace: "olive-reader", roles: ["diagnosis"] }, SESSION_TARGET] },
  });
  const booted = await bootSupervisor(settings, deps, new AbortController().signal);
  if (!booted.ok) throw new Error(`기동하지 못했다: ${booted.step} ${booted.reason}`);
  const running = booted.running;
  cleanup.push(() => running.stop());
  const port = (await log.next((e) => e.event === "boot_step" && e.fields.step === "server")).fields.port as number;
  await log.next((e) => e.event === "restore_step" && e.fields.step === 1);

  async function connect(principal: string, own: Issued, key: KeyObject, runs: unknown[]) {
    const client = createTlsClient({ address: "127.0.0.1", port, supervisorDnsName: SUPERVISOR_DNS, supervisorUri: SUPERVISOR_URI, material: { certificatePem: own.pem, privateKeyPem: own.keyPem, trustBundlePem: pki.ca.pem }, now: time.wall });
    cleanup.push(() => client.close());
    const socket = (await client.connect()).socket;
    socket.on("error", () => {});
    const decoder = createFrameDecoder();
    const envelopes = queue<Envelope>();
    socket.on("data", (chunk: Buffer) => {
      for (const decoded of decoder.push(new Uint8Array(chunk)).envelopes) envelopes.push(decoded.value as Envelope);
    });
    const put = (action: string, runGeneration: number, body: unknown) => {
      const nonce = Buffer.from(time.random.bytes(16)).toString("hex");
      const envelope = sealEnvelope({ sender: principal, recipient: "supervisor", action, request_id: id(), stop_generation: 0, run_generation: runGeneration, issued_at: time.wall(), nonce, body } as never, key);
      const encoded = encodeFrame(text(JSON.stringify(envelope)));
      if (!encoded.ok) throw new Error(encoded.reason);
      socket.write(encoded.frame);
    };
    put("stop_sync_request", 0, { challenge: Buffer.from(time.random.bytes(16)).toString("hex") });
    await envelopes.next((e) => e.header.action === "stop_sync_reply");
    put("hello", 0, { profile_revision: "profile-1", policy_revision: "policy-1", runs, unacked_ids: [] });
    return { envelopes, put };
  }

  // 1. 진단 실행기 없이 세션 실행기만 붙어 접수가 열린다. 앞 실행은 자리를 쥔 채다.
  await connect(SESSION, pki.executor({ uris: [SESSION_URI] }), keys.session.privateKey, []);
  const step5 = await log.next((e) => e.event === "restore_step" && e.fields.step === 5);
  expect(step5.fields).toEqual({ step: 5, intakeMayOpen: true, closedBecause: "" });
  const ledger = captured.restorer!.ledger;
  const state = () => {
    const read = ledger.getRun(prior.runId);
    return read.known ? read.value?.state : "unreadable";
  };
  const now = time.wall();
  const next = must(ledger.admitRun(worker({ executorId: DIAGNOSIS, now, deadlineAt: now + 600_000 }))).run;
  const startNext = () => ledger.startRun({ runId: next.runId, requestId: id(), stopGeneration: 0, now: time.wall() });
  expect(state()).toBe("unknown_running");
  expect(startNext()).toEqual({ ok: false, reason: "slot_busy" });
  expect(ledger.hasRunSighting(prior.runId)).toEqual({ known: true, value: false });
  // 세션 실행기의 인사가 반영된 뒤부터 센다: 아래 hello 기록은 진단 실행기의 것이다.
  await log.next((e) => e.event === "hello" && e.fields.outcome === "applied");

  // 2. 진단 실행기가 앞 실행을 쥔 채 늦게 붙는다. 인사가 인사 처리기를 지나 장부의 관측으로 남고, 자리는 그대로 막혀 있다.
  const mark = log.count();
  const diagnosis = await connect(DIAGNOSIS, pki.executor(), keys.diagnosis.privateKey, [{ run_id: prior.runId, state: "running", run_generation: prior.runGeneration, last_receipt_id: null }]);
  expect((await log.next((e) => e.event === "hello", mark)).fields).toEqual({ outcome: "applied" });
  expect(ledger.hasRunSighting(prior.runId)).toEqual({ known: true, value: true });
  expect(startNext()).toEqual({ ok: false, reason: "slot_busy" });

  // 3. 종료 확인 영수증만으로는 풀리지 않는다. 감독이 확정을 내고, 그 정리 영수증이 온 뒤에 풀린다.
  diagnosis.put("receipt_stopped", prior.runGeneration, { receipt_id: id(), run_id: prior.runId, remaining_processes: 0, exit: "failed", stopped_at: time.wall() });
  const finalize = await diagnosis.envelopes.next((e) => e.header.action === "result_finalize");
  expect(state()).toBe("failed_stopped");
  expect(startNext()).toEqual({ ok: false, reason: "slot_busy" });
  const cleaned = id();
  diagnosis.put("receipt_cleaned", prior.runGeneration, { receipt_id: cleaned, run_id: prior.runId, instruction_request_id: finalize.header.request_id, cleaned_at: time.wall() });
  await diagnosis.envelopes.next((e) => e.header.action === "ack" && JSON.stringify(e.body).includes(cleaned));
  expect(state()).toBe("finalized");
  expect(startNext()).toMatchObject({ ok: true });

  // 4. 그동안 접수는 열린 채였고 감독은 끝 차례를 시작하지 않았다.
  expect(captured.restorer!.value.intakeOpen()).toBe(true);
  expect(log.all().filter((e) => ["restore_rejoin_armed", "shutdown_called", "fatal"].includes(e.event))).toEqual([]);
  expect(await running.stop()).toBe(0);
}, 30_000);
