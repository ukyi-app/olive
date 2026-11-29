// 감독 재시작과 실행기 재접속의 경쟁(D-178·D-179). 실제 연결 표(Connections)에 서명한 맞춤 요청·인사·영수증을 넣고, 조립(boot.ts)이 2단계를
// 받아들이기 전에 받은 인사와 영수증을 어떻게 쓰는지 본다. 세계는 boot-world.ts(실제 임시 장부, 손으로 돌리는 시계)다.
// 첫 묶음: 기다리는 동안 끊겼다 다른 상태로 다시 인사한 실행기의 앞 인사(장부 밖 실행)가 작업자 슬롯을 막는다(접수 열림, outside_ledger·
// holds_slot 1인 한 줄). 둘째 묶음: 인사 뒤 같은 연결의 정리 영수증은 그 인사를 낡게 하고, 장부의 대기 실행을 안다고 한 앞 인사는 그 실행
// ID만 막고, 2단계가 읽은 뒤 받아들이기 전에 받은 인사도 장부에 남는다.
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { type RunStatus, sealEnvelope } from "../../../src/contract/v1/index.ts";
import type { SupervisorTiming } from "../../../src/supervisor/runtime/boot.ts";
import { Connections, type Event } from "../../../src/supervisor/transport/connections.ts";
import { digest, must, open, ready, startedWorker, worker } from "../../ledger/helpers.ts";
import { EXECUTOR, executorKey, FILES, FRONT_ROWS, registryDoc, WALL, world } from "./boot-world.ts";

const PEER = { kind: "executor", target: "reader", namespace: "olive-reader", uri: "spiffe://olive.internal/ns/olive-reader/executor/reader" } as const;
// 장부에 없는 실행. 시험이 고른 ID다.
const GHOST: RunStatus = { run_id: "cba41caf-f9a6-4d38-b1e7-5953b22896a0", state: "cleanup_pending", run_generation: 1, last_receipt_id: null };
const BLOCKED = [{ executor_id: EXECUTOR, run_id: GHOST.run_id, run_generation: 1, holds_slot: 1, why: "outside_ledger" }];

// 등록표의 활성 실행기 executors개(instance 0, 1 차례)와 실제 연결 표. 현관 이웃 행은 gate가 풀릴 때 답한다.
function arrange(executors: number, timing: SupervisorTiming) {
  const w = world({ settings: { timing } });
  const keys = Array.from({ length: executors }, () => executorKey());
  w.files.set(FILES.registry, async () => registryDoc(keys.map((key) => ({ publicKeyRaw: key.raw }))));
  let table = Connections.start();
  w.fake.server.table = () => table;
  (w.fake.server as unknown as { recognized: (who: string) => number | null }).recognized = (who) =>
    table.candidates(w.fake.options!.restorer()).find((candidate) => table.get(candidate.connection)?.sync?.principal === who)?.connection ?? null;
  const gate = Promise.withResolvers<typeof FRONT_ROWS>();
  const front: number[] = [];
  const started = w.time.monoNow();
  const at = () => w.time.monoNow() - started;
  w.front.peers = () => {
    front.push(at());
    return gate.promise;
  };
  const options = () => w.fake.options!;
  const ctx = () => ({ now: options().clock(), stop: options().restorer(), registry: options().registry });
  // occupancy 출력을 조립에 넘기기 직전에 부른다(약속 차례를 재는 시험이 그 순간의 조립 상태를 읽는다).
  const trace = { delivered: null as (() => void) | null };
  // 실제 서버처럼 판단의 출력을 조립의 deliver에 넘긴다(send_reply는 실은 것으로 본다).
  const step = (event: Event) => {
    const stepped = table.step(event, ctx(), options().reply);
    table = stepped.table;
    for (const out of stepped.outputs) {
      if (out.kind === "close") throw new Error(`연결이 거절됨: ${JSON.stringify(out)}`);
      if (out.kind === "occupancy") trace.delivered?.();
      if (out.kind !== "send_reply") options().deliver(out);
    }
    return stepped.outputs;
  };
  const say = async (connection: number, who: number, action: "stop_sync_request" | "hello" | "receipt_stopped" | "receipt_cleaned", body: unknown, generation = 0) => {
    const envelope = sealEnvelope(
      { sender: `executor/diagnosis/${who}/store-a`, recipient: "supervisor", action, request_id: randomUUID(), stop_generation: 0, run_generation: generation, issued_at: options().clock(), nonce: randomBytes(16).toString("hex"), body } as never,
      keys[who]!.privateKey,
    );
    const checked = await table.check(connection, envelope, { ...ctx(), runGeneration: options().runGeneration, nonces: options().nonces });
    return step({ kind: "envelope", checked });
  };
  // 새 연결에서 맞춤 요청 → 답을 실음. 인사는 따로 보낸다.
  const begin = async (who: number) => {
    const opened = table.open(PEER, options().clock());
    table = opened.table;
    expect((await say(opened.id, who, "stop_sync_request", { challenge: randomBytes(16).toString("hex") })).map((out) => out.kind)).toEqual(["send_reply"]);
    step({ kind: "reply_sent", connection: opened.id, at: options().clock() });
    return opened.id;
  };
  return {
    w,
    front,
    at,
    say,
    begin,
    trace,
    open: () => gate.resolve(FRONT_ROWS),
    // 새 연결에서 맞춤 요청 → 답을 실음 → 인사. 인사의 출력은 occupancy(full)와 candidate다.
    greet: async (who: number, runs: RunStatus[]) => {
      const id = await begin(who);
      expect((await say(id, who, "hello", { profile_revision: "profile-1", policy_revision: "policy-1", runs, unacked_ids: [] })).map((out) => out.kind)).toEqual(["occupancy", "candidate"]);
      return id;
    },
    close: (connection: number) => void step({ kind: "closed", connection }),
    judged: (n: number) => w.events.find((e) => e.event === "restore_step" && e.fields.step === n)?.fields,
    waits: () => w.events.filter((e) => e.event === "restore_wait").map((e) => e.fields),
  };
}

// 끝 차례가 장부를 닫은 뒤 비활성 줄까지 전부 읽는다(slotHolds는 holds_slot = 1만 낸다).
function rows(path: string): unknown[] {
  const db = new Database(path, { readonly: true });
  try {
    return db.query("SELECT executor_id, run_id, run_generation, holds_slot, why FROM slot_holds ORDER BY observation").all();
  } finally {
    db.close();
  }
}

describe("2단계 전 인사를 모아 장부 밖 실행의 점유를 막는다(D-178)", () => {
  // 실행기 하나, 1초 주기: +1,200ms 장부 밖 cleanup_pending 인사, +1,600ms 끊김, +2,800ms 같은 주체로 다시 인사. 현관 답 시각만 바꾼다.
  // 2단계가 읽는 표에는 다시 인사한 덜 활동적인 답만 있으므로, 모은 앞 인사가 없으면 여섯 모두 작업자 슬롯이 빈다.
  const OPERATIONS: SupervisorTiming = { beatEveryMs: 1_000, beatWaitMs: 5_000, restoreStepWaitMs: 30_000, startupWaitMs: 10_000, stopWaitMs: 10_000 };
  for (const frontAt of [1_000, 1_450, 2_900]) {
    for (const again of ["빈 full", "not_started"] as const) {
      test(`실행기 하나가 끊겼다 다시 인사(${again}), 현관 답 +${frontAt}ms: 접수 열림, 작업자 슬롯 막힘, 차단 한 줄`, async () => {
        const t = arrange(1, OPERATIONS);
        const booted = await t.w.boot();
        if (!booted.ok) throw new Error("기동하지 못했다");
        await t.w.time.flush();
        expect(t.judged(1)).toBeDefined();
        let first = 0;
        const changes = [
          { at: 1_200, act: async () => void (first = await t.greet(0, [GHOST])) },
          { at: 1_600, act: async () => t.close(first) },
          { at: 2_800, act: async () => void (await t.greet(0, again === "빈 full" ? [] : [{ ...GHOST, state: "not_started" }])) },
          { at: frontAt, act: async () => t.open() },
        ].sort((a, b) => a.at - b.at);
        for (const change of changes) {
          await t.w.time.advance(change.at - t.at());
          await change.act();
          await t.w.time.flush();
        }
        await t.w.time.advance(6_000);
        expect(t.judged(5)).toEqual({ step: 5, intakeMayOpen: true, closedBecause: "" });
        expect(t.w.captured.restorer!.value.intakeOpen()).toBe(true);
        expect(t.w.opened!.slotFree("worker")).toEqual({ known: true, value: false });
        // 현관은 2단계에서 한 번만 묻는다(기다리는 동안 묻지 않는다).
        expect(t.front.length).toBe(1);
        expect(t.front[0]).toBeGreaterThanOrEqual(2_800);
        expect(t.waits()).toEqual([{ step: 2, missing: 1 }]);
        expect(await booted.running.stop()).toBe(0);
        expect(rows(t.w.ledgerPath)).toEqual(BLOCKED);
      });
    }
  }

  // 실행기 둘, 100ms 주기: A가 장부 밖 실행을 인사하고 200ms 뒤 끊긴 다음, A가 덜 활동적인 꼴로 다시 붙고 B가 빈 full로 붙는다.
  // 둘 다 모일 때까지 기다리므로 접수가 열리고, A의 앞 인사가 작업자 슬롯을 막는다.
  const FAST: SupervisorTiming = { beatEveryMs: 100, beatWaitMs: 1_000, restoreStepWaitMs: 30_000, startupWaitMs: 500, stopWaitMs: 10_000 };
  const rejoins: { name: string; first: RunStatus["state"]; again: RunStatus[] }[] = [
    { name: "A cleanup_pending → 끊김 → A·B 빈 full", first: "cleanup_pending", again: [] },
    { name: "A preparing → 끊김 → A not_started, B 빈 full", first: "preparing", again: [{ ...GHOST, state: "not_started" }] },
  ];
  for (const c of rejoins) {
    test(`실행기 둘의 재접속(${c.name}): 모두 기다린 뒤 접수 열림, 작업자 슬롯 막힘, 차단 한 줄`, async () => {
      const t = arrange(2, FAST);
      t.open();
      const booted = await t.w.boot();
      if (!booted.ok) throw new Error("기동하지 못했다");
      await t.w.time.flush();
      expect(t.judged(1)).toBeDefined();
      const first = await t.greet(0, [{ ...GHOST, state: c.first }]);
      await t.w.time.advance(200);
      t.close(first);
      await t.greet(0, c.again);
      await t.greet(1, []);
      await t.w.time.advance(2_000);
      expect(t.judged(5)).toEqual({ step: 5, intakeMayOpen: true, closedBecause: "" });
      expect(t.w.opened!.slotFree("worker")).toEqual({ known: true, value: false });
      expect(t.front.length).toBe(1);
      expect(t.waits()).toEqual([{ step: 2, missing: 1 }]);
      expect(await booted.running.stop()).toBe(0);
      expect(rows(t.w.ledgerPath)).toEqual(BLOCKED);
    });
  }
});

describe("인사 뒤의 정리 영수증, 장부의 대기 실행, 2단계를 받아들이기 전의 인사(D-179)", () => {
  const FAST: SupervisorTiming = { beatEveryMs: 100, beatWaitMs: 1_000, restoreStepWaitMs: 30_000, startupWaitMs: 500, stopWaitMs: 10_000 };
  const OPERATIONS: SupervisorTiming = { beatEveryMs: 1_000, beatWaitMs: 5_000, restoreStepWaitMs: 30_000, startupWaitMs: 10_000, stopWaitMs: 10_000 };
  const B_EXECUTOR = "executor/diagnosis/1/store-a";
  const kinds = (path: string) => rows(path).map((row) => ({ why: (row as { why: string }).why, holds_slot: (row as { holds_slot: number }).holds_slot }));

  // A가 running으로 인사한 연결을 유지한 채 B가 +120ms에 붙는다. 2단계는 둘이 모인 뒤의 주기(+200ms)에 처음 판정하므로, 그 전에 A가 같은
  // 연결로 보낸 종료 영수증(과 정리 영수증)이 장부를 먼저 옮긴다. 연결 표의 A 인사는 그 영수증보다 낡았으므로 정리를 마친 실행의 슬롯을 다시
  // 막지 않는다.
  for (const cleanAt of ["판정 전", "판정 뒤"] as const) {
    test(`연결을 유지한 A가 인사 뒤 종료 영수증을 보내고 B가 합류, 정리 영수증은 ${cleanAt}: 차단 0, 작업자 슬롯 빔`, async () => {
      const t = arrange(2, FAST);
      const initial = open(t.w.ledgerPath);
      const job = startedWorker(initial);
      const startId = randomUUID();
      must(initial.applyReceipt({ action: "receipt_started", receiptId: startId, instructionRequestId: job.requestId, runId: job.runId, bodyDigest: digest("start"), now: WALL }, job.from));
      initial.close();
      const booted = await t.w.boot();
      if (!booted.ok) throw new Error("기동하지 못했다");
      await t.w.time.flush();
      const a = await t.greet(0, [{ run_id: job.runId, run_generation: job.from.runGeneration, state: "running", last_receipt_id: startId }]);
      await t.w.time.advance(120);
      await t.greet(1, []);
      t.open();
      await t.w.time.flush();
      // 영수증이 2단계보다 먼저 장부에 든다(이 순서가 낡은 인사를 만든다).
      expect(t.judged(2)).toBeUndefined();
      t.w.wall += 150;
      const stopId = randomUUID();
      const stopped = await t.say(a, 0, "receipt_stopped", { receipt_id: stopId, run_id: job.runId, remaining_processes: 0, stopped_at: t.w.wall, exit: "failed" }, job.from.runGeneration);
      expect(stopped.map((out) => out.kind)).toEqual(["forward"]);
      const ledger = t.w.opened!;
      expect(ledger.getRun(job.runId)).toMatchObject({ known: true, value: { stopReceiptId: stopId } });
      const clean = async () => {
        const requestId = randomUUID();
        must(ledger.recordFinalizeInstruction({ runId: job.runId, requestId, stopGeneration: 0, now: t.w.wall }));
        await t.say(a, 0, "receipt_cleaned", { receipt_id: randomUUID(), run_id: job.runId, instruction_request_id: requestId, cleaned_at: t.w.wall }, job.from.runGeneration);
        expect(ledger.getRun(job.runId)).toMatchObject({ known: true, value: { state: "finalized" } });
      };
      if (cleanAt === "판정 전") await clean();
      await t.w.time.advance(1_000);
      expect(t.judged(5)).toEqual({ step: 5, intakeMayOpen: true, closedBecause: "" });
      if (cleanAt === "판정 뒤") await clean();
      // 연결 표에는 A의 running 인사가 그대로 있다.
      expect(t.w.fake.server.table().occupancy(t.w.captured.restorer!.value).find((answer) => answer.executorId === EXECUTOR)!.runs[0]!.state).toBe("running");
      expect(ledger.slotFree("worker")).toEqual({ known: true, value: true });
      expect(await booted.running.stop()).toBe(0);
      expect(rows(t.w.ledgerPath)).toEqual([]);
    });
  }

  test("재시작 전에 확정한 실행의 정리 영수증을 cleanup_pending으로 인사한 같은 연결에서 받는다: 차단 0, 작업자 슬롯 빔", async () => {
    const t = arrange(2, FAST);
    const initial = open(t.w.ledgerPath);
    const job = startedWorker(initial);
    const stopId = randomUUID();
    must(initial.applyReceipt({ action: "receipt_stopped", receiptId: stopId, runId: job.runId, exit: "failed", bodyDigest: digest("stopped"), now: WALL }, job.from));
    const finalize = randomUUID();
    must(initial.recordFinalizeInstruction({ runId: job.runId, requestId: finalize, stopGeneration: 0, now: WALL }));
    initial.close();
    const booted = await t.w.boot();
    if (!booted.ok) throw new Error("기동하지 못했다");
    await t.w.time.flush();
    const a = await t.greet(0, [{ run_id: job.runId, run_generation: job.from.runGeneration, state: "cleanup_pending", last_receipt_id: stopId }]);
    await t.w.time.advance(120);
    await t.greet(1, []);
    t.open();
    await t.w.time.flush();
    expect(t.judged(2)).toBeUndefined();
    t.w.wall += 120;
    const cleaned = await t.say(a, 0, "receipt_cleaned", { receipt_id: randomUUID(), run_id: job.runId, instruction_request_id: finalize, cleaned_at: t.w.wall }, job.from.runGeneration);
    expect(cleaned.map((out) => out.kind)).toEqual(["forward"]);
    const ledger = t.w.opened!;
    expect(ledger.getRun(job.runId)).toMatchObject({ known: true, value: { state: "finalized" } });
    await t.w.time.advance(1_000);
    expect(t.judged(5)).toEqual({ step: 5, intakeMayOpen: true, closedBecause: "" });
    expect(ledger.slotFree("worker")).toEqual({ known: true, value: true });
    expect(await booted.running.stop()).toBe(0);
    expect(rows(t.w.ledgerPath)).toEqual([]);
  });

  // 반대 순서: 장부가 종료 영수증을 받은 뒤 새 연결에서 running을 인사했다. 그 인사는 영수증보다 늦으므로 그대로 판정해 슬롯을 막는다.
  test("먼저 받은 종료 영수증 뒤 새 연결에서 running을 인사: state·holds_slot 1 한 줄", async () => {
    const t = arrange(2, OPERATIONS);
    const setup = open(t.w.ledgerPath);
    const known = startedWorker(setup);
    must(setup.applyReceipt({ action: "receipt_stopped", receiptId: randomUUID(), runId: known.runId, exit: "failed", bodyDigest: digest("stop"), now: WALL }, known.from));
    setup.close();
    const booted = await t.w.boot();
    if (!booted.ok) throw new Error("기동하지 못했다");
    await t.w.time.flush();
    await t.greet(0, [{ ...GHOST, run_id: known.runId, run_generation: known.from.runGeneration, state: "running" }]);
    await t.greet(1, []);
    t.open();
    await t.w.time.advance(6_000);
    expect(t.w.opened!.slotFree("worker")).toEqual({ known: true, value: false });
    expect(await booted.running.stop()).toBe(0);
    expect(kinds(t.w.ledgerPath)).toEqual([{ why: "state", holds_slot: 1 }]);
  });

  // 장부에 대기 실행이 있고, 지정 실행기 A의 첫 인사가 같은 실행 ID·세대를 finalized로 답한 뒤 끊겨 빈 full로 다시 붙는다. 2단계가 읽는
  // 표에는 빈 full만 있지만 모은 앞 인사가 그 실행 ID의 시작을 막는다(작업자 슬롯은 막지 않는다).
  test("장부의 대기 실행을 첫 인사에서 끝났다고 답하고 빈 full로 다시 인사: 그 실행은 run_blocked, state·holds_slot 0 한 줄, 작업자 슬롯 빔", async () => {
    const t = arrange(2, OPERATIONS);
    const setup = ready(open(t.w.ledgerPath));
    const queued = must(setup.admitRun(worker())).run;
    setup.close();
    const booted = await t.w.boot();
    if (!booted.ok) throw new Error("기동하지 못했다");
    await t.w.time.flush();
    const a = await t.greet(0, [{ ...GHOST, run_id: queued.runId, run_generation: queued.runGeneration, state: "finalized" }]);
    await t.w.time.advance(1_200);
    await t.greet(1, []);
    t.open();
    await t.w.time.flush();
    t.close(a);
    await t.greet(0, []);
    await t.w.time.advance(7_000);
    expect(t.judged(5)).toEqual({ step: 5, intakeMayOpen: true, closedBecause: "" });
    const ledger = t.w.opened!;
    const view = ledger.queueView();
    if (!view.known) throw new Error("대기열을 읽지 못했다");
    expect(view.value.runs.find((run) => run.runId === queued.runId)).toMatchObject({ state: "queued", startBar: "run_blocked" });
    expect(ledger.slotFree("worker")).toEqual({ known: true, value: true });
    expect(await booted.running.stop()).toBe(0);
    expect(kinds(t.w.ledgerPath)).toEqual([{ why: "state", holds_slot: 0 }]);
  });

  // A는 처음부터 붙어 있고 B는 기다림(25초)이 끝난 뒤 맞춤만 마친다. 현관 답을 풀고 약속 차례를 turns만큼 넘긴 뒤 B가 장부 밖 finalized
  // 실행을 인사한다. 2단계를 받아들이기 전(observationsSettled 거짓)에 받았으면 그 2단계가 읽은 뒤여도 장부에 관측 한 줄이 남고, 받아들인
  // 뒤면 모으지 않는다(접수가 닫혀 답 줄도 그 인사를 붙든 채다).
  const window: number[] = [];
  for (const turns of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) {
    test(`B의 인사가 현관 답 뒤 약속 ${turns}차례에 도착: 2단계를 받아들이기 전이면 outside_ledger 한 줄`, async () => {
      const t = arrange(2, OPERATIONS);
      const booted = await t.w.boot();
      if (!booted.ok) throw new Error("기동하지 못했다");
      await t.w.time.flush();
      await t.greet(0, []);
      await t.w.time.advance(26_000);
      expect(t.front.length).toBe(1);
      const b = await t.begin(1);
      const ledger = t.w.opened!;
      let listed = false;
      const list = ledger.listRuns.bind(ledger);
      ledger.listRuns = () => {
        listed = true;
        return list();
      };
      let delivered: { listed: boolean; accepted: boolean } | null = null;
      t.trace.delivered = () => {
        delivered = { listed, accepted: t.w.captured.lines!.ports.observationsSettled() };
      };
      t.open();
      for (let i = 0; i < turns; i++) await Promise.resolve();
      await t.say(b, 1, "hello", { profile_revision: "profile-1", policy_revision: "policy-1", runs: [{ ...GHOST, state: "finalized" }], unacked_ids: [] });
      await t.w.time.advance(6_000);
      expect(t.judged(5)).toMatchObject({ step: 5, intakeMayOpen: false });
      expect(await booted.running.stop()).toBe(0);
      const seen = delivered as { listed: boolean; accepted: boolean } | null;
      if (seen === null) throw new Error("B의 인사가 조립에 닿지 않았다");
      if (seen.listed && !seen.accepted) window.push(turns);
      expect(rows(t.w.ledgerPath)).toEqual(seen.accepted ? [] : [{ executor_id: B_EXECUTOR, run_id: GHOST.run_id, run_generation: 1, holds_slot: 0, why: "outside_ledger" }]);
    });
  }
  test("위 순서 가운데 2단계가 장부를 읽은 뒤 받아들이기 전에 도착한 것이 있다(그 창을 지났다)", () => {
    expect(window.length).toBeGreaterThan(0);
  });
});

describe("다른 실행기가 장부의 대기 실행을 안다고 한 앞 인사(D-180)", () => {
  const OPERATIONS: SupervisorTiming = { beatEveryMs: 1_000, beatWaitMs: 5_000, restoreStepWaitMs: 30_000, startupWaitMs: 10_000, stopWaitMs: 10_000 };
  // 지정 실행기가 아닌 B의 첫 인사가 장부의 대기 실행을 finalized로 답한 뒤 끊겨 빈 full로 다시 붙는다. 2단계가 읽는 표에는 빈 full만 있지만
  // 모은 앞 인사가 그 실행 ID의 시작을 막는다(작업자 슬롯은 막지 않는다).
  test("지정 실행기가 아닌 B가 첫 인사에서 대기 실행을 끝났다고 답하고 빈 full로 다시 인사: 그 실행은 run_blocked, B의 state·holds_slot 0 한 줄", async () => {
    const t = arrange(2, OPERATIONS);
    const setup = ready(open(t.w.ledgerPath));
    const queued = must(setup.admitRun(worker())).run;
    setup.close();
    const booted = await t.w.boot();
    if (!booted.ok) throw new Error("기동하지 못했다");
    await t.w.time.flush();
    await t.greet(0, []);
    await t.w.time.advance(1_200);
    const b = await t.greet(1, [{ ...GHOST, run_id: queued.runId, run_generation: queued.runGeneration, state: "finalized" }]);
    t.open();
    await t.w.time.flush();
    t.close(b);
    await t.greet(1, []);
    await t.w.time.advance(7_000);
    expect(t.judged(5)).toEqual({ step: 5, intakeMayOpen: true, closedBecause: "" });
    const ledger = t.w.opened!;
    const view = ledger.queueView();
    if (!view.known) throw new Error("대기열을 읽지 못했다");
    expect(view.value.runs.find((run) => run.runId === queued.runId)).toMatchObject({ state: "queued", startBar: "run_blocked" });
    expect(ledger.slotFree("worker")).toEqual({ known: true, value: true });
    expect(await booted.running.stop()).toBe(0);
    expect(rows(t.w.ledgerPath)).toEqual([{ executor_id: "executor/diagnosis/1/store-a", run_id: queued.runId, run_generation: queued.runGeneration, holds_slot: 0, why: "state" }]);
  });
});
