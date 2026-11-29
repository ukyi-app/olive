// 감독 재시작과 실행기 재접속의 경쟁(D-178). 실제 연결 표(Connections)에 서명한 맞춤 요청·인사를 넣고, 조립(boot.ts)이 2단계 전에
// 받은 인사를 모아 2단계가 장부 밖 실행의 점유 관측으로 적는지 본다. 세계는 boot-world.ts(실제 임시 장부, 손으로 돌리는 시계)다.
// 사건 순서는 PR #89 리뷰 4(실행기 하나, 현관 답 시각 셋 × 다시 인사한 꼴 둘)와 리뷰 3(실행기 둘, A 끊김·B 늦음)의 것이다.
// 기대는 모두 "접수 열림, 작업자 슬롯 막힘, slot_holds에 outside_ledger·holds_slot 1인 한 줄"이다.
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { type RunStatus, sealEnvelope } from "../../../src/contract/v1/index.ts";
import type { SupervisorTiming } from "../../../src/supervisor/runtime/boot.ts";
import { Connections, type Event } from "../../../src/supervisor/transport/connections.ts";
import { EXECUTOR, executorKey, FILES, FRONT_ROWS, registryDoc, world } from "./boot-world.ts";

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
  // 실제 서버처럼 판단의 출력을 조립의 deliver에 넘긴다(send_reply는 실은 것으로 본다).
  const step = (event: Event) => {
    const stepped = table.step(event, ctx(), options().reply);
    table = stepped.table;
    for (const out of stepped.outputs) {
      if (out.kind === "close") throw new Error(`연결이 거절됨: ${JSON.stringify(out)}`);
      if (out.kind !== "send_reply") options().deliver(out);
    }
    return stepped.outputs;
  };
  const say = async (connection: number, who: number, action: "stop_sync_request" | "hello", body: unknown) => {
    const envelope = sealEnvelope(
      { sender: `executor/diagnosis/${who}/store-a`, recipient: "supervisor", action, request_id: randomUUID(), stop_generation: 0, run_generation: 0, issued_at: options().clock(), nonce: randomBytes(16).toString("hex"), body } as never,
      keys[who]!.privateKey,
    );
    const checked = await table.check(connection, envelope, { ...ctx(), runGeneration: options().runGeneration, nonces: options().nonces });
    return step({ kind: "envelope", checked });
  };
  return {
    w,
    front,
    at,
    open: () => gate.resolve(FRONT_ROWS),
    // 새 연결에서 맞춤 요청 → 답을 실음 → 인사. 인사의 출력은 occupancy(full)와 candidate다.
    greet: async (who: number, runs: RunStatus[]) => {
      const opened = table.open(PEER, options().clock());
      table = opened.table;
      expect((await say(opened.id, who, "stop_sync_request", { challenge: randomBytes(16).toString("hex") })).map((out) => out.kind)).toEqual(["send_reply"]);
      step({ kind: "reply_sent", connection: opened.id, at: options().clock() });
      expect((await say(opened.id, who, "hello", { profile_revision: "profile-1", policy_revision: "policy-1", runs, unacked_ids: [] })).map((out) => out.kind)).toEqual(["occupancy", "candidate"]);
      return opened.id;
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
  // 리뷰 4: 1초 주기, +1,200ms 장부 밖 cleanup_pending 인사, +1,600ms 끊김, +2,800ms 같은 주체로 다시 인사. 현관 답 시각만 바꾼다.
  // 모으지 않으면 2단계가 읽는 표에는 다시 인사한 덜 활동적인 답만 있어 여섯 모두 작업자 슬롯이 빈다.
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

  // 리뷰 3: 실행기 둘, 100ms 주기. A가 장부 밖 실행을 인사하고 200ms 뒤 끊긴 다음, A가 덜 활동적인 꼴로 다시 붙고 B가 빈 full로 붙는다.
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
