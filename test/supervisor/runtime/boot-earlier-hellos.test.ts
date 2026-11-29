// 감독 재시작과 실행기 재접속의 경쟁(D-178·D-179). 실제 연결 표(Connections)에 서명한 맞춤 요청·인사·영수증을 넣고, 조립(boot.ts)이 2단계를
// 받아들이기 전에 받은 인사와 영수증을 어떻게 쓰는지 본다. 세계는 boot-world.ts(실제 임시 장부, 손으로 돌리는 시계)다.
// 첫 묶음: 기다리는 동안 끊겼다 다른 상태로 다시 인사한 실행기의 앞 인사(장부 밖 실행)가 작업자 슬롯을 막는다(접수 열림, outside_ledger·
// holds_slot 1인 한 줄). 둘째 묶음: 인사 뒤 같은 연결의 정리 영수증은 그 인사를 낡게 하고, 장부의 대기 실행을 안다고 한 앞 인사는 그 실행
// ID만 막고, 2단계가 읽은 뒤 받아들이기 전에 받은 인사도 장부에 남는다. 마지막 묶음(D-181): ID 막기가 기존 슬롯 차단의 종류를 바꾸지 않고,
// 점유를 읽은 뒤 장부를 읽기 전의 영수증과 인사에 없는 실행의 영수증 여럿에도 정리 증거를 잃지 않고, 2단계를 받아들인 직후 멈춰 다시 떠도
// 받아들이기 전에 받은 인사가 장부에 남는다.
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { type RunStatus, sealEnvelope } from "../../../src/contract/v1/index.ts";
import type { SupervisorTiming } from "../../../src/supervisor/runtime/boot.ts";
import { Connections, type Event } from "../../../src/supervisor/transport/connections.ts";
import { digest, id, must, NOW, open, ready, session, startedWorker, worker } from "../../ledger/helpers.ts";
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
  // occupancy·forward 출력을 조립에 넘기기 직전에 부른다(약속 차례를 재는 시험이 그 순간의 조립 상태를 읽는다).
  const trace = { delivered: null as (() => void) | null, forwarded: null as (() => void) | null };
  // 실제 서버처럼 판단의 출력을 조립의 deliver에 넘긴다(send_reply는 실은 것으로 본다).
  const step = (event: Event) => {
    const stepped = table.step(event, ctx(), options().reply);
    table = stepped.table;
    for (const out of stepped.outputs) {
      if (out.kind === "close") throw new Error(`연결이 거절됨: ${JSON.stringify(out)}`);
      if (out.kind === "occupancy") trace.delivered?.();
      if (out.kind === "forward") trace.forwarded?.();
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
  const TURNS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  const lateHello = async (turns: number) => {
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
    return { seen, held: rows(t.w.ledgerPath) };
  };
  for (const turns of TURNS) {
    test(`B의 인사가 현관 답 뒤 약속 ${turns}차례에 도착: 2단계를 받아들이기 전이면 outside_ledger 한 줄`, async () => {
      const { seen, held } = await lateHello(turns);
      expect(held).toEqual(seen.accepted ? [] : [{ executor_id: B_EXECUTOR, run_id: GHOST.run_id, run_generation: 1, holds_slot: 0, why: "outside_ledger" }]);
    });
  }
  // 위 순서를 이 시험이 다시 돌려 센다: 다른 시험의 결과를 읽지 않으므로 실행 순서·골라 돌리기와 무관하다.
  test("위 순서 가운데 2단계가 장부를 읽은 뒤 받아들이기 전에 도착한 것이 있다(그 창을 지났다)", async () => {
    const window: number[] = [];
    for (const turns of TURNS) {
      const { seen } = await lateHello(turns);
      if (seen.listed && !seen.accepted) window.push(turns);
    }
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

describe("기존 슬롯 차단·영수증 읽기 경계·영수증 자리·2단계 수락 경계(D-181)", () => {
  const FAST: SupervisorTiming = { beatEveryMs: 100, beatWaitMs: 1_000, restoreStepWaitMs: 30_000, startupWaitMs: 1_000, stopWaitMs: 1_000 };
  const OPERATIONS: SupervisorTiming = { beatEveryMs: 1_000, beatWaitMs: 5_000, restoreStepWaitMs: 30_000, startupWaitMs: 10_000, stopWaitMs: 10_000 };
  const boot = async (t: ReturnType<typeof arrange>) => {
    const booted = await t.w.boot();
    if (!booted.ok) throw new Error("기동하지 못했다");
    await t.w.time.flush();
    return booted.running;
  };
  // 같은 장부로 다시 기동한다.
  const again = (path: string, timing: SupervisorTiming) => {
    const t = arrange(2, timing);
    t.w.settings = { ...t.w.settings, ledgerPath: path };
    return t;
  };
  const free = (t: ReturnType<typeof arrange>, kind: "worker" | "session") => t.w.opened!.slotFree(kind);
  const startBar = (t: ReturnType<typeof arrange>, runId: string) => {
    const view = t.w.opened!.queueView();
    if (!view.known) throw new Error("대기열을 읽지 못했다");
    return view.value.runs.find((run) => run.runId === runId)?.startBar;
  };
  const kindRows = (path: string) => {
    const db = new Database(path, { readonly: true });
    try {
      return db.query("SELECT executor_id, kind, holds_slot, why FROM slot_holds ORDER BY observation").all();
    } finally {
      db.close();
    }
  };

  // 앞 기동: 작업자 실행기 A가 장부의 대기 세션 실행을 running으로 인사해 작업자 슬롯을 막는다(A는 그 실행의 지정 실행기가 아니다).
  // 다음 기동: A가 같은 ID·세대를 finalized로 인사한 뒤 빈 full로 다시 붙는다. 그 인사를 2단계가 읽기 전(앞 인사를 모음)과, 2단계가 읽은 뒤
  // 받아들이기 전(마지막 몫) 두 순서다. 둘 다 ID 막기를 더해도 작업자 슬롯 차단은 그대로이고 세션 슬롯은 빈다.
  for (const when of ["2단계가 읽기 전", "2단계가 읽은 뒤"] as const) {
    test(`앞 기동이 작업자 슬롯을 막은 대기 세션 ID를 다음 기동의 인사가 finalized로 답함(${when}): 작업자 슬롯 막힘, 세션 슬롯 빔`, async () => {
      const first = arrange(2, FAST);
      const path = first.w.ledgerPath;
      const setup = ready(open(path));
      const queued = must(setup.admitRun(session())).run;
      setup.close();
      first.open();
      const one = await boot(first);
      const active: RunStatus = { ...GHOST, run_id: queued.runId, run_generation: queued.runGeneration, state: "running" };
      await first.greet(0, [active]);
      await first.greet(1, []);
      await first.w.time.advance(1_000);
      expect([first.judged(5)?.intakeMayOpen, free(first, "worker"), free(first, "session")]).toEqual([true, { known: true, value: false }, { known: true, value: true }]);
      expect(await one.stop()).toBe(0);
      expect(kindRows(path)).toEqual([{ executor_id: EXECUTOR, kind: "worker", holds_slot: 1, why: "executor" }]);
      const t = again(path, FAST);
      const two = await boot(t);
      await t.greet(1, []);
      if (when === "2단계가 읽기 전") {
        t.close(await t.greet(0, [{ ...active, state: "finalized" }]));
        await t.greet(0, []);
        t.open();
      } else {
        const a = await t.greet(0, []);
        await t.w.time.advance(100);
        t.close(a);
        const replacement = await t.begin(0);
        t.open();
        await Promise.resolve();
        await t.say(replacement, 0, "hello", { profile_revision: "profile-1", policy_revision: "policy-1", runs: [{ ...active, state: "finalized" }], unacked_ids: [] });
      }
      await t.w.time.advance(1_000);
      expect([free(t, "worker"), free(t, "session")]).toEqual([{ known: true, value: false }, { known: true, value: true }]);
      expect(startBar(t, queued.runId)).toBe("run_blocked");
      // 2단계가 읽은 뒤 붙은 순서는 이웃 확인에서 빠져 접수가 닫힌다(대조군). 읽기 전 순서는 열려 다른 작업자의 시작이 slot_busy다.
      if (when === "2단계가 읽기 전") {
        expect(t.judged(5)).toEqual({ step: 5, intakeMayOpen: true, closedBecause: "" });
        const job = must(t.w.opened!.admitRun(worker())).run;
        expect(t.w.opened!.startRun({ runId: job.runId, requestId: id(), stopGeneration: 0, now: NOW })).toMatchObject({ ok: false, reason: "slot_busy" });
      } else expect(t.judged(5)).toMatchObject({ step: 5, intakeMayOpen: false });
      expect(await two.stop()).toBe(0);
      expect(kindRows(path)).toEqual([{ executor_id: EXECUTOR, kind: "worker", holds_slot: 1, why: "state" }]);
    });
  }

  // 기동 전에 종료 확인(과 정리 확정 지시)이 있는 실행을 A가 cleanup_pending(또는 running)으로 인사하고, B가 +120ms에 합류한다. 2단계를
  // 부르는 주기(+200ms)와 A가 같은 연결로 보내는 정리(종료) 영수증을 약속 차례 shift만큼 앞뒤로 옮긴다. shift 1은 점유를 읽은 뒤 장부를 읽기
  // 전에 영수증이 장부를 옮기는 순서다. 어느 순서든 연결 표의 A 인사는 그 영수증보다 낡았으므로 정리를 마친 실행의 슬롯을 막지 않는다.
  const receiptRace = async (shift: number, kind: "cleaned" | "stopped") => {
    const t = arrange(2, FAST);
    const initial = open(t.w.ledgerPath);
    const job = startedWorker(initial);
    const startId = id();
    must(initial.applyReceipt({ action: "receipt_started", receiptId: startId, runId: job.runId, instructionRequestId: job.requestId, bodyDigest: digest("start"), now: NOW }, job.from));
    const stopId = id();
    const finalize = id();
    if (kind === "cleaned") {
      must(initial.applyReceipt({ action: "receipt_stopped", receiptId: stopId, runId: job.runId, exit: "failed", bodyDigest: digest("stop"), now: NOW }, job.from));
      must(initial.recordFinalizeInstruction({ runId: job.runId, requestId: finalize, stopGeneration: 0, now: NOW }));
    }
    initial.close();
    const running = await boot(t);
    const hello: RunStatus = kind === "cleaned"
      ? { run_id: job.runId, run_generation: job.from.runGeneration, state: "cleanup_pending", last_receipt_id: stopId }
      : { run_id: job.runId, run_generation: job.from.runGeneration, state: "running", last_receipt_id: startId };
    const a = await t.greet(0, [hello]);
    const events: string[] = [];
    const occupancy = t.w.captured.restorer!.ports.occupancy;
    const original = occupancy.occupancy.bind(occupancy);
    occupancy.occupancy = () => {
      const out = original();
      events.push("occupancy");
      return out;
    };
    const ledger = t.w.opened!;
    const list = ledger.listRuns.bind(ledger);
    ledger.listRuns = () => {
      events.push("list");
      return list();
    };
    await t.w.time.advance(120);
    await t.greet(1, []);
    t.open();
    await t.w.time.flush();
    t.trace.forwarded = () => events.push("receipt");
    const receipt = () =>
      kind === "cleaned"
        ? t.say(a, 0, "receipt_cleaned", { receipt_id: id(), run_id: job.runId, instruction_request_id: finalize, cleaned_at: NOW }, job.from.runGeneration)
        : t.say(a, 0, "receipt_stopped", { receipt_id: id(), run_id: job.runId, remaining_processes: 0, stopped_at: NOW, exit: "failed" }, job.from.runGeneration);
    const tick = () => t.w.time.advance(80);
    const firstAct = shift < 0 ? receipt() : tick();
    for (let i = 0; i < Math.abs(shift); i++) await Promise.resolve();
    const secondAct = shift < 0 ? tick() : receipt();
    await Promise.all([firstAct, secondAct]);
    t.trace.forwarded = null;
    const order = events.slice();
    expect(ledger.getRun(job.runId)).toMatchObject({ value: { state: kind === "cleaned" ? "finalized" : "failed_stopped" } });
    await t.w.time.advance(1_000);
    if (kind === "stopped") {
      const requestId = id();
      must(ledger.recordFinalizeInstruction({ runId: job.runId, requestId, stopGeneration: 0, now: NOW }));
      await t.say(a, 0, "receipt_cleaned", { receipt_id: id(), run_id: job.runId, instruction_request_id: requestId, cleaned_at: NOW }, job.from.runGeneration);
      expect(ledger.getRun(job.runId)).toMatchObject({ value: { state: "finalized" } });
    }
    const slot = ledger.slotFree("worker");
    const step5 = t.judged(5);
    const end = await running.stop();
    return { order, slot, step5, end, held: rows(t.w.ledgerPath) };
  };
  for (const shift of [-4, -3, -2, -1, 0, 1, 2, 3, 4, 5, 6, 7, 8]) {
    test(`같은 연결의 정리 영수증과 2단계 주기를 약속 ${shift}차례 옮김: 차단 0, 작업자 슬롯 빔`, async () => {
      const out = await receiptRace(shift, "cleaned");
      if (shift === 1) expect(out.order).toEqual(["occupancy", "receipt", "list"]);
      expect([out.step5, out.slot, out.held, out.end]).toEqual([{ step: 5, intakeMayOpen: true, closedBecause: "" }, { known: true, value: true }, [], 0]);
    });
  }
  for (const shift of [0, 1, 2]) {
    test(`같은 연결의 종료 영수증과 2단계 주기를 약속 ${shift}차례 옮김: 충돌·차단 0, 뒤의 정리로 작업자 슬롯 빔`, async () => {
      const out = await receiptRace(shift, "stopped");
      if (shift === 1) expect(out.order).toEqual(["occupancy", "receipt", "list"]);
      expect([out.step5, out.slot, out.held, out.end]).toEqual([{ step: 5, intakeMayOpen: true, closedBecause: "" }, { known: true, value: true }, [], 0]);
    });
  }

  // 반대 순서의 대조: 같은 기동 안에서 A의 running 인사 뒤 같은 연결로 종료 영수증을 받은 다음, A가 새 연결로 다시 running을 인사한다.
  // 새 연결의 인사는 그 영수증보다 늦으므로 그대로 판정해 슬롯을 막는다(옛 연결의 영수증을 새 연결의 인사에 쓰지 않는다).
  test("같은 기동에서 종료 영수증을 받은 연결을 닫고 새 연결로 running을 인사: state·holds_slot 1 한 줄, 작업자 슬롯 막힘", async () => {
    const t = arrange(2, FAST);
    const initial = open(t.w.ledgerPath);
    const job = startedWorker(initial);
    const startId = id();
    must(initial.applyReceipt({ action: "receipt_started", receiptId: startId, runId: job.runId, instructionRequestId: job.requestId, bodyDigest: digest("start"), now: NOW }, job.from));
    initial.close();
    const running = await boot(t);
    const hello: RunStatus = { run_id: job.runId, run_generation: job.from.runGeneration, state: "running", last_receipt_id: startId };
    const a = await t.greet(0, [hello]);
    const stopped = await t.say(a, 0, "receipt_stopped", { receipt_id: id(), run_id: job.runId, remaining_processes: 0, stopped_at: NOW, exit: "failed" }, job.from.runGeneration);
    expect(stopped.map((out) => out.kind)).toEqual(["forward"]);
    t.close(a);
    await t.greet(0, [hello]);
    await t.greet(1, []);
    t.open();
    await t.w.time.advance(1_000);
    expect(t.judged(5)).toEqual({ step: 5, intakeMayOpen: true, closedBecause: "" });
    expect(free(t, "worker")).toEqual({ known: true, value: false });
    expect(await running.stop()).toBe(0);
    expect(rows(t.w.ledgerPath)).toEqual([{ executor_id: EXECUTOR, run_id: job.runId, run_generation: job.from.runGeneration, holds_slot: 1, why: "state" }]);
  });

  // 인사에 실린 실행은 하나다. 장부가 D-90으로 닫은 다른 작업 count개의 늦은 종료 영수증을 A의 같은 연결로 받은 뒤, 인사에 실린 작업의
  // 정상 정리 영수증을 받는다. 인사와 무관한 영수증이 몇 건이든 그 인사의 정리 증거를 밀어내지 않는다.
  for (const count of [63, 64, 65]) {
    test(`인사에 없는 닫힌 작업의 늦은 종료 영수증 ${count}건 뒤 인사에 실린 작업의 정리 영수증: 차단 0, 작업자 슬롯 빔`, async () => {
      const t = arrange(2, FAST);
      const initial = open(t.w.ledgerPath);
      const previous: string[] = [];
      for (let i = 0; i < count; i++) {
        const prior = startedWorker(initial);
        must(initial.closeUnreceivedRun({ runId: prior.runId, runs: [], answeredAt: NOW + 30_000, receivedAt: NOW + 30_001, now: NOW + 30_002 }, { sender: prior.from.sender }));
        previous.push(prior.runId);
      }
      const job = startedWorker(initial);
      const stopId = id();
      must(initial.applyReceipt({ action: "receipt_stopped", receiptId: stopId, runId: job.runId, exit: "failed", bodyDigest: digest("stop"), now: NOW }, job.from));
      const finalize = id();
      must(initial.recordFinalizeInstruction({ runId: job.runId, requestId: finalize, stopGeneration: 0, now: NOW }));
      initial.close();
      t.w.wall = NOW + 31_000;
      const running = await boot(t);
      const a = await t.greet(0, [{ run_id: job.runId, run_generation: job.from.runGeneration, state: "cleanup_pending", last_receipt_id: stopId }]);
      await t.w.time.advance(120);
      await t.greet(1, []);
      t.open();
      await t.w.time.flush();
      expect(t.judged(2)).toBeUndefined();
      for (const run_id of previous) {
        const sent = await t.say(a, 0, "receipt_stopped", { receipt_id: id(), run_id, remaining_processes: 0, stopped_at: t.w.wall, exit: "cancelled" }, job.from.runGeneration);
        expect(sent.map((out) => out.kind)).toEqual(["forward"]);
      }
      const cleaned = id();
      await t.say(a, 0, "receipt_cleaned", { receipt_id: cleaned, run_id: job.runId, instruction_request_id: finalize, cleaned_at: t.w.wall }, job.from.runGeneration);
      const ledger = t.w.opened!;
      expect(ledger.getRun(job.runId)).toMatchObject({ value: { state: "finalized", cleanedReceiptId: cleaned } });
      await t.w.time.advance(1_000);
      expect(t.judged(5)).toEqual({ step: 5, intakeMayOpen: true, closedBecause: "" });
      expect(ledger.slotFree("worker")).toEqual({ known: true, value: true });
      expect(await running.stop()).toBe(0);
      expect(rows(t.w.ledgerPath)).toEqual([]);
    });
  }

  // A는 처음부터 붙어 있고 B는 기다림(25초)이 끝난 뒤 맞춤만 마친다. 현관 답을 풀고 약속 차례를 turns만큼 넘긴 뒤 B가 인사한다(장부 밖
  // running, 또는 장부의 대기 실행을 finalized로). 2단계를 받아들이고 3단계 전에 정상 정지한 뒤 같은 장부로 다시 기동해 두 실행기가 빈 full로
  // 인사한다. 1~3차례는 2단계가 장부를 읽은 뒤 받아들이기 전에 도착한다. 받아들이기 전에 받은 인사면 다음 기동이 그 차단을 그대로 본다.
  const DELIVERY = [
    { listed: false, accepted: false },
    { listed: true, accepted: false },
    { listed: true, accepted: false },
    { listed: true, accepted: false },
    { listed: true, accepted: true },
  ];
  const acceptThenRestart = async (turns: number, queued: boolean) => {
    const t = arrange(2, OPERATIONS);
    const path = t.w.ledgerPath;
    let runId = GHOST.run_id;
    if (queued) {
      const setup = ready(open(path));
      runId = must(setup.admitRun(worker({ runId: GHOST.run_id }))).run.runId;
      setup.close();
    }
    const running = await boot(t);
    await t.greet(0, []);
    await t.w.time.advance(26_000);
    const b = await t.begin(1);
    const ledger = t.w.opened!;
    let listed = false;
    let delivery: { listed: boolean; accepted: boolean } | null = null;
    const list = ledger.listRuns.bind(ledger);
    ledger.listRuns = () => {
      listed = true;
      return list();
    };
    t.trace.delivered = () => {
      delivery = { listed, accepted: t.w.captured.lines!.ports.observationsSettled() };
    };
    t.open();
    for (let i = 0; i < turns; i++) await Promise.resolve();
    await t.say(b, 1, "hello", { profile_revision: "profile-1", policy_revision: "policy-1", runs: [{ ...GHOST, state: queued ? "finalized" : "running" }], unacked_ids: [] });
    await t.w.time.flush();
    expect(t.judged(2)).toBeDefined();
    expect(t.judged(3)).toBeUndefined();
    expect(await running.stop()).toBe(0);
    const next = again(path, OPERATIONS);
    next.open();
    const restarted = await boot(next);
    await next.greet(0, []);
    await next.greet(1, []);
    await next.w.time.advance(7_000);
    expect(next.judged(5)).toEqual({ step: 5, intakeMayOpen: true, closedBecause: "" });
    const seen = delivery as { listed: boolean; accepted: boolean } | null;
    if (seen === null) throw new Error("B의 인사가 조립에 닿지 않았다");
    const out = { delivery: seen, slot: free(next, "worker"), bar: startBar(next, runId), started: queued ? next.w.opened!.startRun({ runId, requestId: id(), stopGeneration: 0, now: NOW }) : null };
    expect(await restarted.stop()).toBe(0);
    return out;
  };
  for (const turns of [0, 1, 2, 3, 4]) {
    test(`2단계 수락 직후 정지·재기동, B의 장부 밖 running이 현관 답 뒤 약속 ${turns}차례: 받아들이기 전이면 다음 기동의 작업자 슬롯 막힘`, async () => {
      const out = await acceptThenRestart(turns, false);
      expect(out.delivery).toEqual(DELIVERY[turns]!);
      expect(out.slot).toEqual({ known: true, value: out.delivery.accepted });
    });
    test(`2단계 수락 직후 정지·재기동, B가 대기 실행을 finalized로 인사한 때가 현관 답 뒤 약속 ${turns}차례: 받아들이기 전이면 그 ID는 run_blocked`, async () => {
      const out = await acceptThenRestart(turns, true);
      expect(out.delivery).toEqual(DELIVERY[turns]!);
      if (out.delivery.accepted) expect([out.bar, out.started?.ok]).toEqual([null, true]);
      else expect([out.bar, out.started]).toEqual(["run_blocked", { ok: false, reason: "run_blocked" }]);
    });
  }
});
