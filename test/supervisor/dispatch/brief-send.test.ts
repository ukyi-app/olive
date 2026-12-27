// 저장한 질문을 시작 앞에서 읽어 쥐고 접수 영수증에 보내는 자리. 실제 임시 장부, 실제 파일 보관소, 실제 배정 박자로 본다.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash, generateKeyPairSync, getRandomValues, randomUUID } from "node:crypto";
import { readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sealEnvelope } from "../../../src/contract/v1/index.ts";
import { assignedRequestRef, type Ledger } from "../../../src/ledger/index.ts";
import { type AssignLoopPolicy, type AssignLoopPorts, assignAndStartTick } from "../../../src/supervisor/dispatch/assign-loop.ts";
import { BRIEF_RETRY_MS, type BriefDeskPorts, type BriefNote, createBriefDesk, isBriefRef } from "../../../src/supervisor/dispatch/brief-send.ts";
import type { ForwardInput, ReceiptOutcome } from "../../../src/supervisor/dispatch/receipts.ts";
import { createFileResultBackend } from "../../../src/supervisor/scheduler/result-store-file.ts";
import { briefReader } from "../../../src/supervisor/runtime/tools-adapter.ts";
import { briefPlace, type ResultBackend, storeBrief } from "../../../src/supervisor/scheduler/result-store.ts";
import type { WriteFrameOptions, WriteFrameResult } from "../../../src/supervisor/transport/server.ts";
import { createSessionFrameDecoder } from "../../../src/transport/framing.ts";
import { id, must, NOW, open, ready, tempDir, tempPath } from "../../ledger/helpers.ts";

const EXECUTOR = "executor/isolated_reader/r1/s1";
const MARK = "QUESTION-MARK-7f3a";
const utf8 = (text: string) => new TextEncoder().encode(text);
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const keys = generateKeyPairSync("ed25519");
const POLICY: AssignLoopPolicy = {
  assignment: { allowed: [{ target: "reader", roles: ["isolated_reader"] }], registrations: [{ target: "reader", role: "isolated_reader", instance: "r1", storage: "s1", keyId: "key-r1", active: true }], expected: { profile_revision: "prof-1", policy_revision: "pol-1" } },
  accounts: [{ account: "acct-a", method: "api_key" }],
  plans: [],
  queue: { alertMaxWaitMs: 60_000, requestBudget: { admin: 1_000_000, alert: 1_000_000 } },
  originOf: () => "admin",
};

function world(over: Partial<BriefDeskPorts> = {}) {
  const path = tempPath();
  let at = NOW;
  const ledger: Ledger = ready(open(path, { clock: () => at }));
  const dir = tempDir();
  const made = createFileResultBackend({ dir, maxRecordBytes: 32_768 });
  if (made.status !== "ok") throw new Error("backend");
  const backend = made.backend;
  const fault = { reads: false };
  const results: ResultBackend = new Proxy(backend, {
    get(target, key, receiver) {
      if (fault.reads && (key === "read" || key === "readRange")) return () => ({ status: "unknown" });
      const value: unknown = Reflect.get(target, key, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const frames: Uint8Array[] = [];
  let answer: WriteFrameResult = { kind: "written" } as WriteFrameResult;
  const notes: BriefNote[] = [];
  // 실행마다 나간 시작 지시의 요청 ID.
  const sent = new Map<string, string>();
  const desk = createBriefDesk({
    server: {
      writeFrame: (_connection: number, _principal: string, frame: Uint8Array, options: WriteFrameOptions) => {
        const stop = options.lastCheck();
        if (stop !== null) return { kind: "not_written", reason: "refused", refusal: stop };
        if (answer.kind === "written") frames.push(new Uint8Array(frame));
        options.settled("flushed" as never);
        return answer;
      },
    } as never,
    ledger,
    gate: { stopGeneration: () => 0, intakeOpen: () => true },
    clock: { now: () => at },
    read: briefReader(ledger, results),
    observe: (note) => notes.push(note),
    ...over,
  });
  const ports: AssignLoopPorts = {
    ledger,
    intake: { intakeOpen: () => ledger.intakeOpen(), stopGeneration: () => 0 },
    connections: { candidates: () => ({ known: true, value: [{ connection: 1, target: "reader", principal: { kind: "worker_executor", role: "isolated_reader", instance: "r1", storage: "s1" }, keyId: "key-r1", hello: POLICY.assignment.expected }] }) },
    withheld: { executors: () => ({ known: true, value: [] }) },
    facts: { facts: () => ({}) },
    credentials: { reference: async () => ({ known: false }) as never },
    random: { bytes: (n) => getRandomValues(new Uint8Array(n)) },
    signer: { seal: (input) => sealEnvelope(input, keys.privateKey) },
    sink: { send: async (envelope) => (sent.set((envelope.body as { run_id: string }).run_id, envelope.header.request_id), "sent") },
    briefs: desk,
  };
  // 질문을 저장하고 부탁을 적어 실행기에 이은 대기 실행 하나. body가 null이면 질문이 없는 부탁(시험 작업의 참조 꼴)이다.
  function queued(body: Uint8Array | null) {
    const owner = id();
    const source = "inbox/" + id();
    const expiresAt = NOW + 3_600_000;
    must(ledger.enqueueInput({ requestId: owner, source: "admin-dm", sourceRef: { ref: source, expiresAt }, receivedAt: NOW }));
    const retryKey = "start_worker:" + owner + ":read";
    let sourceRef = "test-front-door/" + id();
    let digest = "a".repeat(64);
    if (body !== null) {
      const stored = storeBrief(backend, { owner, retryKey, body, now: NOW, expiresAt });
      if (stored.status !== "stored") throw new Error(stored.status);
      sourceRef = stored.ref;
      digest = stored.digest;
    }
    const request = must(ledger.recordToolRequest({ ref: id(), owner, dedupeKey: retryKey, role: "isolated_reader", purpose: "read", sourceRef, inputDigest: digest, sessionId: "session-1", callId: id(), now: NOW })).request;
    const runId = id();
    must(ledger.assignToolRequest({ ref: request.ref, runId, snapshotDigest: "b".repeat(64), profileRevision: "prof-1", policyRevision: "pol-1", executorId: EXECUTOR, credential: { account: "acct-a", method: "api_key", revision: "cred-1", digest: "c".repeat(64) }, deadlineAt: NOW + 600_000, budgetLeft: 5_000, now: NOW }));
    return { runId, sourceRef, file: join(dir, sourceRef.slice("results/".length)), requestRef: request.ref };
  }
  const run = (runId: string) => {
    const read = ledger.getRun(runId);
    if (!read.known || read.value === null) throw new Error("run");
    return read.value;
  };
  return {
    ledger, desk, ports, dir, path, fault, frames, notes, sent, queued, run,
    // 실행기로 갈 지시로 장부에 적힌 종류. 열린 장부가 파일을 잠그므로 먼저 닫는다(그 뒤로 이 세계의 장부는 쓰지 않는다).
    instructions(): string[] {
      ledger.close();
      const db = new Database(path, { readonly: true });
      try {
        return (db.query("SELECT action FROM instructions").all() as { action: string }[]).map((row) => row.action);
      } finally {
        db.close();
      }
    },
    move: (ms: number) => void (at += ms),
    writes: (next: WriteFrameResult) => void (answer = next),
    async tick() {
      const result = await assignAndStartTick(ports, POLICY, at);
      if (result.kind !== "ran") throw new Error(JSON.stringify(result));
      return result.starts;
    },
    // 그 실행의 시작 지시에 대한 접수 영수증을 장부에 적고, 감독의 답 줄이 넘기는 꼴로 만든다.
    accept(runId: string): [ForwardInput["forward"], ReceiptOutcome] {
      const row = run(runId);
      const receiptId = randomUUID();
      const instruction = sent.get(runId)!;
      must(ledger.applyReceipt({ action: "receipt_accepted", receiptId, runId, instructionRequestId: instruction, instruction: "task_start", bodyDigest: "a".repeat(64), now: at }, { sender: EXECUTOR, runGeneration: row.runGeneration }));
      return [
        { connection: 7, verified: { ok: true, action: "receipt_accepted", header: { action: "receipt_accepted", sender: EXECUTOR }, body: { receipt_id: receiptId, run_id: runId, instruction: "task_start" } } } as never,
        { outcome: "ack", action: "receipt_accepted", id: receiptId } as never,
      ];
    },
  };
}
const decode = (frame: Uint8Array) => {
  const step = createSessionFrameDecoder({ credential: false }).push(frame);
  const [only] = step.frames;
  if (step.rejected !== null || step.frames.length !== 1 || only?.kind !== "value") throw new Error("값 틀 하나가 아니다");
  return only.value;
};

test("질문 보내기: 시작 앞에서 읽은 사본이 접수 영수증의 연결로 한 번 나가고, 다시 온 영수증에는 나가지 않는다", async () => {
  const w = world();
  const body = new Uint8Array([0xef, 0xbb, 0xbf, ...utf8("\n\n원인을 찾는다 🧭\n")]);
  const { runId, file } = w.queued(body);
  expect((await w.tick()).map((s) => s.outcome)).toEqual(["sent"]);
  expect(w.run(runId).state).toBe("preparing");
  // 시작을 적은 뒤 저장한 질문이 사라져도 읽어 둔 사본을 보낸다.
  unlinkSync(file);
  expect(w.frames).toEqual([]);
  const receipt = w.accept(runId);
  w.desk.onReceipt(...receipt);
  w.desk.onReceipt(...receipt);
  expect(w.frames.length).toBe(1);
  const got = decode(w.frames[0]!);
  expect({ id: got.id, digest: got.digest, value: got.value }).toEqual({ id: runId, digest: sha(body), value: body });
  expect(w.run(runId).inputDigest).toBe(sha(body));
});

test("질문 보내기: 넘긴 바이트가 0이면 사본을 남겨 다음 영수증에 보내고, 넘겼는지 모르면 다시 보내지 않는다", async () => {
  for (const [first, count] of [["not_written", 1], ["unknown", 0]] as const) {
    const w = world();
    const { runId } = w.queued(utf8("질문"));
    await w.tick();
    const receipt = w.accept(runId);
    w.writes((first === "not_written" ? { kind: "not_written", reason: "not_recognized" } : { kind: "unknown" }) as never);
    w.desk.onReceipt(...receipt);
    w.writes({ kind: "written" } as never);
    w.desk.onReceipt(...receipt);
    expect([first, w.frames.length]).toEqual([first, count]);
  }
});

test("질문 보내기 직전의 확인: 접수가 닫혔거나 정지 세대를 모르면 보내지 않고 사본을 남겨, 다시 열린 뒤 한 번 보낸다", async () => {
  for (const [reason, shut] of [["intake_closed", { open: false, generation: 0 }], ["stop_generation_unknown", { open: true, generation: null }]] as const) {
    let gate: { open: boolean; generation: number | null } = { open: true, generation: 0 };
    const w = world({ gate: { stopGeneration: () => gate.generation, intakeOpen: () => gate.open } });
    const { runId } = w.queued(utf8("질문"));
    await w.tick();
    const receipt = w.accept(runId);
    gate = shut;
    w.desk.onReceipt(...receipt);
    expect([reason, w.frames.length, w.notes]).toEqual([reason, 0, [{ kind: "not_written", connection: 7, runId, reason }]] as never);
    gate = { open: true, generation: 0 };
    w.desk.onReceipt(...receipt);
    w.desk.onReceipt(...receipt);
    expect([reason, w.frames.length]).toEqual([reason, 1]);
  }
});

test("질문 보내기 직전의 확인: 실행의 기한이 지났거나 취소됐으면 보내지 않는다", async () => {
  const late = world();
  const one = late.queued(utf8("질문"));
  await late.tick();
  const lateReceipt = late.accept(one.runId);
  // queued()가 준 실행 기한의 정각.
  late.move(600_000);
  late.desk.onReceipt(...lateReceipt);
  expect(late.frames).toEqual([]);

  const gone = world();
  const two = gone.queued(utf8("질문"));
  await gone.tick();
  const goneReceipt = gone.accept(two.runId);
  must(gone.ledger.recordStopInstruction({ runId: two.runId, requestId: id(), action: "task_cancel", stopGeneration: 0, now: NOW }));
  gone.desk.onReceipt(...goneReceipt);
  expect(gone.frames).toEqual([]);
});

test("읽지 못한 질문(없음·바뀜): 시작을 적지 않고 대기 실행을 닫는다. 자리가 풀리고 다음 실행이 시작한다", async () => {
  const damage: [string, (file: string) => void][] = [
    ["absent", (file) => unlinkSync(file)],
    [
      "corrupt",
      (file) => {
        const bytes = readFileSync(file);
        bytes[bytes.length - 1]! ^= 1;
        writeFileSync(file, bytes);
      },
    ],
  ];
  for (const [reason, damageIt] of damage) {
    const w = world();
    const { runId, file } = w.queued(utf8("원인을 찾는다 " + MARK));
    damageIt(file);
    const starts = await w.tick();
    expect(starts).toEqual([{ runId, outcome: "brief_unusable", reason, closed: true }] as never);
    expect([w.sent.size, w.run(runId).state]).toEqual([0, "not_started"]);
    expect(w.notes).toEqual([{ kind: "closed", runId, reason }] as never);
    const next = w.queued(utf8("다음 질문"));
    expect((await w.tick()).map((s) => [s.runId, s.outcome])).toEqual([[next.runId, "sent"]]);
    // 닫은 실행에는 취소 지시도 시작 지시도 적히지 않았다.
    expect(w.instructions()).toEqual(["task_start"]);
  }
});

test("지금 읽을 수 없는 질문: 시작하지 않고 대기로 두었다가, 다시 읽히면 시작하고 기한을 넘기면 닫는다", async () => {
  const back = world();
  const one = back.queued(utf8("질문"));
  back.fault.reads = true;
  expect(await back.tick()).toEqual([{ runId: one.runId, outcome: "brief_unread" }]);
  expect(back.run(one.runId).state).toBe("queued");
  back.move(BRIEF_RETRY_MS - 1);
  expect((await back.tick()).map((s) => s.outcome)).toEqual(["brief_unread"]);
  back.fault.reads = false;
  expect((await back.tick()).map((s) => s.outcome)).toEqual(["sent"]);

  const gone = world();
  const two = gone.queued(utf8("질문"));
  gone.fault.reads = true;
  await gone.tick();
  gone.move(BRIEF_RETRY_MS);
  expect(await gone.tick()).toEqual([{ runId: two.runId, outcome: "brief_unusable", reason: "unknown", closed: true }]);
  expect(gone.run(two.runId).state).toBe("not_started");
});

test("기한이 지난 질문은 다시 읽어도 같은 실패다: 한 번에 닫고 기다리지 않는다", () => {
  for (const status of ["expired", "absent", "corrupt", "invalid"] as const) {
    const w = world({ read: () => ({ status }) });
    const { runId } = w.queued(utf8("질문"));
    expect(w.desk.prepare({ runId, requestId: id(), stopGeneration: 0, now: NOW, beatValid: () => true })).toEqual({ kind: "unusable", reason: status, closed: true });
    expect(w.run(runId).state).toBe("not_started");
  }
});

test("박자의 시각이 입력의 만료 정각이면 저장한 질문이 있어도 읽지 못해 시작하지 않는다", () => {
  const w = world();
  const { runId } = w.queued(utf8("질문"));
  const ask = (now: number) => w.desk.prepare({ runId, requestId: id(), stopGeneration: 0, now, beatValid: () => true });
  expect(ask(NOW + 3_600_000 - 1)).toEqual({ kind: "ready" });
  expect(ask(NOW + 3_600_000)).toEqual({ kind: "unusable", reason: "expired", closed: true });
});

test("질문이 없는 부탁(시험 작업의 참조): 보관소를 읽지 않고 그대로 시작하며 값 틀이 나가지 않는다", async () => {
  const w = world();
  const { runId } = w.queued(null);
  w.fault.reads = true;
  expect((await w.tick()).map((s) => [s.runId, s.outcome])).toEqual([[runId, "sent"]]);
  w.desk.onReceipt(...w.accept(runId));
  expect([w.frames, w.notes]).toEqual([[], []]);
});

test("감독이 다시 떠 사본이 없으면 보내지 않고 not_held를 남긴다. 다시 읽어 보내지 않는다", async () => {
  const w = world();
  const { runId } = w.queued(utf8("질문"));
  await w.tick();
  const notes: BriefNote[] = [];
  let written = 0;
  let reads = 0;
  const fresh = createBriefDesk({
    server: { writeFrame: () => ((written += 1), { kind: "written" }) } as never,
    ledger: w.ledger,
    gate: { stopGeneration: () => 0, intakeOpen: () => true },
    clock: { now: () => NOW },
    read: () => ((reads += 1), { status: "unknown" }),
    observe: (note) => notes.push(note),
  });
  fresh.onReceipt(...w.accept(runId));
  expect([written, reads, notes]).toEqual([0, 0, [{ kind: "not_held", connection: 7, runId }]] as never);
});

test("다른 상태의 실행은 닫지 않는다: 시작한 실행의 부탁 줄을 읽지 못해도 취소 지시가 생기지 않는다", async () => {
  const w = world();
  const { runId } = w.queued(utf8("질문"));
  await w.tick();
  let stops = 0;
  const desk = createBriefDesk({
    server: {} as never,
    ledger: {
      getRun: (run) => w.ledger.getRun(run),
      readToolRequest: () => ({ known: false, reason: "io" }) as never,
      recordStopInstruction: () => ((stops += 1), { ok: true }) as never,
    },
    gate: { stopGeneration: () => 0, intakeOpen: () => true },
    clock: { now: () => NOW },
    read: () => ({ status: "unknown" }),
    retryMs: 0,
  });
  expect(desk.prepare({ runId, requestId: id(), stopGeneration: 0, now: NOW, beatValid: () => true })).toEqual({ kind: "unread" });
  expect(stops).toBe(0);
});

test("박자가 끝났으면 닫기를 장부에 적지 않는다", () => {
  const w = world();
  const { runId, file } = w.queued(utf8("질문"));
  unlinkSync(file);
  expect(w.desk.prepare({ runId, requestId: id(), stopGeneration: 0, now: NOW, beatValid: () => false })).toEqual({ kind: "beat_closed" });
  expect(w.run(runId).state).toBe("queued");
});

test("질문의 글은 장부 파일과 기록에 없다", async () => {
  const w = world();
  const { runId } = w.queued(utf8("원인을 찾는다 " + MARK));
  await w.tick();
  w.desk.onReceipt(...w.accept(runId));
  expect(new TextDecoder().decode(w.frames[0]!).includes(MARK)).toBe(true);
  const folder = join(w.path, "..");
  const files = readdirSync(folder).filter((name) => name.startsWith("ledger.db"));
  expect(files.length).toBeGreaterThan(0);
  expect(files.filter((name) => readFileSync(join(folder, name)).includes(MARK))).toEqual([]);
  expect(JSON.stringify([w.notes, [...w.sent]]).includes(MARK)).toBe(false);
});

test("참조와 중복 키의 꼴은 만드는 쪽과 같다", () => {
  expect(isBriefRef(briefPlace({ owner: id(), retryKey: "start_worker:x", body: utf8("질문") })!.ref)).toBe(true);
  expect(isBriefRef("test-front-door/" + id())).toBe(false);
  const w = world();
  const { runId, requestRef } = w.queued(null);
  expect(assignedRequestRef(w.run(runId).dedupeKey as string)).toBe(requestRef);
  expect(assignedRequestRef("start_worker:" + id())).toBeNull();
});
