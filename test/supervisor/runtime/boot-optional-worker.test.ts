// 작업자 실행기가 없거나, 늦거나, 끊기거나, 앞 실행을 쥐고 있어도 감독이 대화 접수를 열고 스스로 재시작하지 않는가. 필수로 남는 세션 실행기의
// 기다림과 재시작(99)은 등록표에 작업자 줄이 있어도 같아야 한다. 세계는 boot-world.ts(실제 임시 장부·실제 답 줄, 손으로 돌리는 시계, 가짜
// 서버·현관)이고 연결 표만 시험이 바꾼다. 실제 연결을 지나는 전체 순서는 boot-optional-worker-loopback.test.ts다.
import { describe, expect, test } from "bun:test";
import { parsePrincipal, type RunStatus } from "../../../src/contract/v1/index.ts";
import { type OccupancyAnswer, type PeerContractAnswer, Restorer } from "../../../src/ledger/index.ts";
import type { RunningSupervisor } from "../../../src/supervisor/runtime/boot.ts";
import { digest, from, id, must, open, ready, worker } from "../../ledger/helpers.ts";
import { executorKey, FILES, FRONT_ROWS, installedLedger, registryDoc, SESSION_TARGET, WALL, world } from "./boot-world.ts";

const WAIT_MS = 25_000;
const BEAT_EVERY_MS = 100;
// 시험 등록표는 줄 차례를 인스턴스로 쓴다.
const SESSION = "executor/session/0/store-a";
const DIAGNOSIS = "executor/diagnosis/1/store-a";
const READER = "executor/isolated_reader/2/store-a";
type Slot = "session" | "diagnosis" | "isolated_reader" | "diagnosis_inactive";
const WITH_DIAGNOSIS: Slot[] = ["session", "diagnosis"];
const WITH_BOTH: Slot[] = ["session", "diagnosis", "isolated_reader"];
// 장부에 없는 실행.
const GHOST: RunStatus = { run_id: "cba41caf-f9a6-4d38-b1e7-5953b22896a0", state: "running", run_generation: 1, last_receipt_id: null };

async function boot(slots: Slot[], ledgerPath = installedLedger().path, frontRows: PeerContractAnswer[] = FRONT_ROWS) {
  // 복원기가 2단계에서 받은 이웃 행(부른 차례대로).
  const peerRows: PeerContractAnswer[][] = [];
  const w = world({
    makers: {
      restorer: (ledger, ports, clock, requiredPeers) => {
        const contracts = async () => {
          const rows = await ports.peers.contracts();
          peerRows.push(rows);
          return rows;
        };
        const value = new Restorer(ledger, { ...ports, peers: { contracts } }, clock, { requiredPeers });
        w.captured.restorer = { value, ledger, ports, clock, requiredPeers };
        return value;
      },
    },
    settings: {
      timing: { beatEveryMs: BEAT_EVERY_MS, beatWaitMs: 1_000, restoreStepWaitMs: 30_000, startupWaitMs: 500, stopWaitMs: 10_000 },
      registry: { environment: "home", targets: [{ target: "reader", namespace: "olive-reader", roles: ["diagnosis", "isolated_reader"] }, SESSION_TARGET] },
    },
  });
  w.settings = { ...w.settings, ledgerPath };
  w.front.peers = async () => frontRows;
  w.files.set(FILES.registry, () => Promise.resolve(registryDoc(slots.map((slot) => ({ publicKeyRaw: executorKey().raw, slot: slot === "diagnosis_inactive" ? "diagnosis" : slot, active: slot !== "diagnosis_inactive" })))));
  const links = new Map<number, { who: string; runs: RunStatus[]; policy: string }>();
  const server = w.fake.server as unknown as Record<string, unknown>;
  server.recognized = (who: string) => [...links].find(([, link]) => link.who === who)?.[0] ?? null;
  server.table = () => {
    const snap = [...links];
    return {
      candidates: () => snap.map(([connection, link]) => ({ connection, target: "reader", keyId: "key-1", principal: parsePrincipal(link.who), hello: { profile_revision: "", policy_revision: link.policy } })),
      occupancy: (): OccupancyAnswer[] => snap.map(([, link]) => ({ executorId: link.who, coverage: "full", runs: link.runs.map((run) => ({ ...run })) })),
      greetedCounts: () => {
        const counts = new Map<string, number>();
        for (const [, link] of snap) counts.set(link.who, (counts.get(link.who) ?? 0) + 1);
        return counts;
      },
      get: (key: number) => {
        const link = snap.find(([connection]) => connection === key)?.[1];
        return link && { id: key, phase: "greeted", sync: { principal: link.who, generation: 0 }, greeting: { issued_at: WALL, runs: link.runs } };
      },
    };
  };
  const result = await w.boot();
  if (!result.ok) throw new Error(`기동하지 못했다: ${result.step} ${result.reason}`);
  const running: RunningSupervisor = result.running;
  const end: { code: number | null } = { code: null };
  void running.done.then((code) => {
    end.code = code;
  });
  await w.time.flush();
  const named = (event: string) => w.events.filter((e) => e.event === event).map((e) => e.fields);
  const step = (n: number) => named("restore_step").find((fields) => fields.step === n);
  return {
    w,
    running,
    end,
    named,
    step,
    peerRows,
    // 실제 서버처럼 표를 바꾸고 답 줄에 그 출력을 넘긴다(인사의 full 행, 끊김의 후보 빠짐).
    hello(connection: number, who: string, runs: RunStatus[] = [], policy = "policy-1") {
      links.set(connection, { who, runs, policy });
      w.fake.options!.deliver({ kind: "occupancy", connection, answer: { executorId: who, coverage: "full", runs: runs.map((run) => ({ ...run })) }, issuedAt: WALL });
    },
    drop(connection: number, who: string) {
      links.delete(connection);
      w.fake.options!.deliver({ kind: "withdrawn", connection, principal: who });
    },
    async judged() {
      for (let i = 0; i < 600 && step(5) === undefined; i += 1) await w.time.advance(50);
      return step(5);
    },
    // 새 작업자 실행 하나를 접수해 시작해 본다.
    startAnother() {
      const ledger = w.opened!;
      const run = must(ledger.admitRun(worker({ executorId: DIAGNOSIS }))).run;
      return ledger.startRun({ runId: run.runId, requestId: id(), stopGeneration: 0, now: WALL });
    },
  };
}
type Booted = Awaited<ReturnType<typeof boot>>;

const OPEN = { step: 5, intakeMayOpen: true, closedBecause: "" };

// 접수가 열린 채이고 감독이 끝 차례를 시작하지도, 끝낼 조건을 세우지도 않았다.
function expectConversing(t: Booted) {
  expect(t.step(5)).toEqual(OPEN);
  expect(t.w.captured.restorer!.value.intakeOpen()).toBe(true);
  expect(t.named("restore_rejoin_armed")).toEqual([]);
  expect(t.named("shutdown_called")).toEqual([]);
  expect(t.named("fatal")).toEqual([]);
  expect(t.end.code).toBeNull();
}

// 앞 감독이 시작하고 시작 영수증까지 받은 진단 실행 하나가 남은 장부.
function ledgerWithRunning() {
  const { path } = installedLedger();
  const ledger = ready(open(path));
  const run = must(ledger.admitRun(worker({ executorId: DIAGNOSIS }))).run;
  const requestId = id();
  must(ledger.startRun({ runId: run.runId, requestId, stopGeneration: 0, now: WALL }));
  must(ledger.applyReceipt({ action: "receipt_started", receiptId: id(), runId: run.runId, instructionRequestId: requestId, bodyDigest: digest("started"), now: WALL }, from(run)));
  ledger.close();
  return { path, runId: run.runId };
}

describe("작업자 실행기가 없어도 대화 접수를 연다", () => {
  for (const c of [
    { name: "진단", slots: WITH_DIAGNOSIS },
    { name: "진단과 읽기", slots: WITH_BOTH },
  ]) {
    test(`작업자가 끝내 붙지 않음(${c.name}): 세션 실행기만 기다려 열고, 1분이 지나도 재시작하지 않는다`, async () => {
      const t = await boot(c.slots);
      expect(t.w.captured.restorer!.requiredPeers).toEqual(["front-door", "observation-relay", SESSION]);
      await t.w.time.advance(3_000);
      // 세션 실행기 하나일 때의 기다림 그대로다.
      expect(t.named("restore_wait")).toEqual([{ step: 2, missing: 1 }]);
      expect(t.step(2)).toBeUndefined();
      t.hello(1, SESSION);
      await t.judged();
      expect(t.named("restore_wait_end")).toMatchObject([{ outcome: "gathered", missing: 0 }]);
      await t.w.time.advance(60_000);
      expectConversing(t);
      expect(await t.running.stop()).toBe(0);
    });
  }

  test("작업자가 늦게 붙음: 인사가 장부에 반영되고 접수는 열린 채이며 새 진단을 시작할 수 있다", async () => {
    const t = await boot(WITH_BOTH);
    t.hello(1, SESSION);
    await t.judged();
    await t.w.time.advance(5_000);
    const before = t.named("hello").length;
    t.hello(2, DIAGNOSIS);
    t.hello(3, READER);
    await t.w.time.advance(5_000);
    expect(t.named("hello").slice(before)).toEqual([{ outcome: "applied" }, { outcome: "applied" }]);
    expectConversing(t);
    expect(t.startAnother()).toMatchObject({ ok: true });
    expect(await t.running.stop()).toBe(0);
  });

  test("작업자가 붙었다 끊김: 세션을 기다리는 동안이든 접수를 연 뒤든 접수는 열리고 재시작하지 않는다", async () => {
    const t = await boot(WITH_DIAGNOSIS);
    t.hello(2, DIAGNOSIS);
    await t.w.time.advance(1_000);
    t.drop(2, DIAGNOSIS);
    await t.w.time.advance(1_000);
    expect(t.step(2)).toBeUndefined();
    t.hello(1, SESSION);
    await t.judged();
    t.hello(3, DIAGNOSIS);
    await t.w.time.advance(2_000);
    t.drop(3, DIAGNOSIS);
    await t.w.time.advance(60_000);
    t.hello(4, DIAGNOSIS);
    await t.w.time.advance(2_000);
    expectConversing(t);
    expect(await t.running.stop()).toBe(0);
  });

  test("장부에 도는 진단 실행이 있음: 작업자가 없어도, 그 실행을 쥐고 붙어도, 모른다는 듯 빈 목록으로 붙어도 접수는 열리고 새 시작은 slot_busy다", async () => {
    const prior = ledgerWithRunning();
    const t = await boot(WITH_DIAGNOSIS, prior.path);
    t.hello(1, SESSION);
    await t.judged();
    expect(t.startAnother()).toEqual({ ok: false, reason: "slot_busy" });
    t.hello(2, DIAGNOSIS, [{ run_id: prior.runId, state: "running", run_generation: 1, last_receipt_id: null }]);
    await t.w.time.advance(2_000);
    expect(t.startAnother()).toEqual({ ok: false, reason: "slot_busy" });
    t.drop(2, DIAGNOSIS);
    t.hello(3, DIAGNOSIS);
    await t.w.time.advance(60_000);
    expect(t.startAnother()).toEqual({ ok: false, reason: "slot_busy" });
    expect(t.w.opened!.getRun(prior.runId)).toMatchObject({ known: true, value: { state: "unknown_running" } });
    expectConversing(t);
    expect(await t.running.stop()).toBe(0);
  });

  test("장부 밖 실행을 쥔 작업자가 복원 2단계 전에 붙음: 접수는 열리고 작업자 자리만 막힌다", async () => {
    const t = await boot(WITH_DIAGNOSIS);
    t.hello(2, DIAGNOSIS, [GHOST]);
    t.hello(1, SESSION);
    await t.judged();
    await t.w.time.advance(2_000);
    expectConversing(t);
    expect(t.w.opened!.slotHolds()).toMatchObject({ known: true, value: [{ executorId: DIAGNOSIS, runId: GHOST.run_id, kind: "worker", holdsSlot: true, why: "outside_ledger" }] });
    expect(t.startAnother()).toEqual({ ok: false, reason: "slot_busy" });
    expect(t.w.opened!.slotFree("session")).toEqual({ known: true, value: true });
    expect(await t.running.stop()).toBe(0);
  });

  test("장부 밖 실행을 쥔 작업자가 접수를 연 뒤에 붙음: 접수는 열린 채이고 재시작하지 않는다", async () => {
    const t = await boot(WITH_DIAGNOSIS);
    t.hello(1, SESSION);
    await t.judged();
    t.hello(2, DIAGNOSIS, [GHOST]);
    await t.w.time.advance(5_000);
    expect(t.named("hello").at(-1)).toEqual({ outcome: "applied" });
    expectConversing(t);
    expect(await t.running.stop()).toBe(0);
  });

  test("등록표에 작업자 줄만 있음: 기다리지 않고 열고, 둘이 차례로 늦게 붙어도 재시작하지 않는다", async () => {
    const t = await boot(["diagnosis", "isolated_reader"]);
    await t.w.time.advance(BEAT_EVERY_MS * 10);
    expect(t.step(5)).toEqual(OPEN);
    expect(t.named("restore_wait")).toEqual([]);
    t.hello(1, "executor/diagnosis/0/store-a");
    await t.w.time.advance(2_000);
    t.hello(2, "executor/isolated_reader/1/store-a");
    await t.w.time.advance(2_000);
    expectConversing(t);
    expect(await t.running.stop()).toBe(0);
  });
});

test("세션 실행기가 빠져 닫힌 감독은 작업자가 붙어도 끝나지 않고, 세션 실행기가 돌아올 때 99로 끝난다", async () => {
  const t = await boot(WITH_DIAGNOSIS);
  t.hello(2, DIAGNOSIS);
  await t.w.time.advance(WAIT_MS - 1_000);
  // 붙은 작업자는 세션 실행기의 기다림을 끝내지 않는다.
  expect(t.step(2)).toBeUndefined();
  expect(await t.judged()).toEqual({ step: 5, intakeMayOpen: false, closedBecause: "peer_unconfirmed,occupancy_unconfirmed" });
  expect(t.named("restore_rejoin_armed")).toEqual([{ missing: 1 }]);
  t.drop(2, DIAGNOSIS);
  t.hello(3, DIAGNOSIS);
  await t.w.time.advance(5_000);
  expect(t.end.code).toBeNull();
  t.hello(1, SESSION);
  await t.w.time.advance(2_000);
  expect(t.named("shutdown_called").map((fields) => fields.reason)).toEqual(["restore_peers_rejoined"]);
  expect(t.end.code).toBe(99);
});

describe("정책 revision이 감독과 다른 실행기", () => {
  // 감독의 기대는 baseSettings의 policy-1이다.
  const OTHER = "policy-2";

  test("작업자가 접수를 열기 전에 붙어 있음: 접수가 열리고 열린 채이며, 어긋난 작업자의 이름이 기록에 남는다", async () => {
    const t = await boot(WITH_BOTH);
    t.hello(2, DIAGNOSIS, [], OTHER);
    t.hello(3, READER);
    t.hello(1, SESSION);
    await t.judged();
    await t.w.time.advance(60_000);
    expectConversing(t);
    expect(t.named("worker_executors")).toEqual([{ missing: "", policyMismatch: DIAGNOSIS }]);
    expect(await t.running.stop()).toBe(0);
  });

  test("작업자가 접수를 연 뒤에 붙음: 접수는 열린 채이며, 붙은 때와 정책을 맞춰 다시 붙은 때가 기록에 남는다", async () => {
    const t = await boot(WITH_DIAGNOSIS);
    t.hello(1, SESSION);
    await t.judged();
    await t.w.time.advance(1_000);
    t.hello(2, DIAGNOSIS, [], OTHER);
    await t.w.time.advance(60_000);
    expectConversing(t);
    t.drop(2, DIAGNOSIS);
    t.hello(3, DIAGNOSIS);
    await t.w.time.advance(1_000);
    expectConversing(t);
    expect(t.named("worker_executors")).toEqual([
      { missing: DIAGNOSIS, policyMismatch: "" },
      { missing: "", policyMismatch: DIAGNOSIS },
      { missing: "", policyMismatch: "" },
    ]);
    expect(await t.running.stop()).toBe(0);
  });

  test("세션 실행기가 접수를 열기 전에 붙어 있음: policy_mismatch로 닫힌 채 돌고 스스로 재시작하지 않는다", async () => {
    const t = await boot(WITH_DIAGNOSIS);
    t.hello(2, DIAGNOSIS);
    t.hello(1, SESSION, [], OTHER);
    expect(await t.judged()).toEqual({ step: 5, intakeMayOpen: false, closedBecause: "policy_mismatch" });
    await t.w.time.advance(60_000);
    expect(t.w.captured.restorer!.value.intakeOpen()).toBe(false);
    expect(t.named("restore_rejoin_armed")).toEqual([]);
    expect(t.end.code).toBeNull();
    expect(await t.running.stop()).toBe(0);
  });

  test("현관의 행이 어긋남: 작업자가 맞아도 policy_mismatch로 닫힌다", async () => {
    const t = await boot(WITH_DIAGNOSIS, undefined, FRONT_ROWS.map((row) => (row.peer === "front-door" ? { ...row, policy: "mismatch" } : row)));
    t.hello(2, DIAGNOSIS);
    t.hello(1, SESSION);
    expect(await t.judged()).toEqual({ step: 5, intakeMayOpen: false, closedBecause: "policy_mismatch" });
    expect(await t.running.stop()).toBe(0);
  });
});

test("붙어 있는 작업자의 이웃 행은 2단계에 전달된다: 판은 싣고 정책 칸은 없다. 세션 실행기의 행에는 정책 대조가 실린다", async () => {
  const t = await boot(WITH_DIAGNOSIS);
  t.hello(2, DIAGNOSIS);
  t.hello(1, SESSION);
  await t.judged();
  expect(t.peerRows).toHaveLength(1);
  expect(t.peerRows[0]!.filter((row) => row.peer.startsWith("executor/"))).toEqual([
    { peer: DIAGNOSIS, contract: "olive-control/v1" },
    { peer: SESSION, contract: "olive-control/v1", policy: "match" },
  ]);
  expect(await t.running.stop()).toBe(0);
});

describe("붙지 않은 작업자의 기록", () => {
  test("5단계 뒤 한 번, 그 뒤에는 붙거나 끊겨 바뀔 때만 붙지 않은 활성 작업자의 이름을 적는다", async () => {
    const t = await boot(WITH_BOTH);
    await t.w.time.advance(3_000);
    // 다시 뜬 감독에 실행기가 다시 붙는 중이다.
    expect(t.named("worker_executors")).toEqual([]);
    t.hello(1, SESSION);
    await t.judged();
    await t.w.time.advance(60_000);
    const both = { missing: `${DIAGNOSIS},${READER}`, policyMismatch: "" };
    expect(t.named("worker_executors")).toEqual([both]);
    t.hello(2, DIAGNOSIS);
    await t.w.time.advance(60_000);
    expect(t.named("worker_executors")).toEqual([both, { missing: READER, policyMismatch: "" }]);
    t.drop(2, DIAGNOSIS);
    await t.w.time.advance(60_000);
    expect(t.named("worker_executors")).toEqual([both, { missing: READER, policyMismatch: "" }, both]);
    expect(await t.running.stop()).toBe(0);
  });

  test("등록표에 활성 작업자가 없으면(세션 줄만, 또는 작업자 줄이 비활성) 한 줄도 적지 않는다", async () => {
    for (const slots of [["session"], ["session", "diagnosis_inactive"]] satisfies Slot[][]) {
      const t = await boot(slots);
      t.hello(1, SESSION);
      await t.judged();
      await t.w.time.advance(5_000);
      expect(t.named("worker_executors")).toEqual([]);
      expect(await t.running.stop()).toBe(0);
    }
  });
});
