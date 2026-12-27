// 작업자 도구 잇기 조각(src/supervisor/runtime/worker-tool-wiring.ts): 문맥 채우기와 worker_result의 쥐고 기다리기.
// 처리기(handleToolCall)는 실제이고 장부 읽기와 처리기 포트는 대역이다. 시각과 타이머는 이 시험이 움직인다.
// 실제 장부와 실제 조립 위의 길은 test/e2e/diagnosis-roundtrip.test.ts가 본다.
import { expect, test } from "bun:test";
import type { Result } from "../../../src/contract/v1/index.ts";
import { TOOL_WAIT_MS } from "../../../src/session/tools.ts";
import { type ToolCallFacts } from "../../../src/supervisor/dispatch/tool-calls.ts";
import { pickAssignment, PRE_ASSIGN_FACTS } from "../../../src/supervisor/dispatch/pick.ts";
import type { AssignmentContext } from "../../../src/supervisor/roles/assign.ts";
import { attachedWorkersOf, createWorkerWiring, RESULT_HOLD_MS } from "../../../src/supervisor/runtime/worker-tool-wiring.ts";
import type { ResultView, ToolPorts, WorkRecord } from "../../../src/supervisor/scheduler/tools.ts";
import type { Candidate } from "../../../src/supervisor/transport/connections.ts";
import { digest, id, NOW } from "../../ledger/helpers.ts";

const RESULT: Result = { role: "diagnosis", outcome: "completed", summary: "재시작을 네 번 봤다", items: [], refs: [] };
const DONE: ResultView = { state: "settled", checksPassed: true, valid: true, cleanupPending: false, result: RESULT };

function world() {
  const owner = id();
  const session = { id: "session-1", generation: 3 };
  const work: WorkRecord = { ref: id(), owner, retryKey: `start_worker:${owner}:diagnose`, content: { role: "diagnosis", purpose: "diagnose", sourceRef: `results/${id()}`, inputDigest: "1".repeat(64) }, phase: "running" };
  const state = {
    at: 1_000,
    stopped: false as boolean | "unknown",
    live: session as { id: string; generation: number } | null,
    processing: owner as string | null | "unknown",
    view: { state: "none" } as ResultView,
    reads: 0,
    timers: [] as { at: number; fire: () => void }[],
    timerThrows: false,
  };
  const ports: ToolPorts = {
    config: { purposeBriefMaxChars: 100 },
    policy: { judge: () => "allowed" },
    briefs: { place: () => ({ known: true, value: { sourceRef: work.content.sourceRef, inputDigest: work.content.inputDigest } }), store: () => ({ known: false }) },
    ledger: {
      liveSession: () => ({ known: true, value: state.live }),
      inputPinned: () => ({ known: true, value: true }),
      // 이미 맡긴 같은 부탁: 새 접수를 적지 않고 그 작업을 답하는 길로 start_worker의 ok 답을 본다.
      findByRetryKey: () => ({ known: true, value: work }),
      readOwnedWork: (q) => ({ known: true, value: q.ref === work.ref ? work : null }),
      readResult: () => ((state.reads += 1), { known: true, value: state.view }),
      recordStart: () => ({ known: false }),
      requestCancel: () => ({ known: false }),
    },
  };
  const wiring = createWorkerWiring({
    ledger: {
      readStop: () => (state.stopped === "unknown" ? { known: false } : { known: true, value: { generation: 0, stopped: state.stopped } }),
      queueView: () => (state.processing === "unknown" ? { known: false } : { known: true, value: { inputs: { processedSeq: state.processing === null ? 0 : 5 } } }),
      listInputs: () => ({ known: true, value: [{ seq: 5, requestId: state.processing }] }),
    } as never,
    ports,
    now: () => NOW,
    monoNow: () => state.at,
    programLimitMs: 270_001,
    setTimer: (ms, fire) => {
      if (state.timerThrows) throw new Error("타이머");
      const timer = { at: state.at + ms, fire };
      state.timers.push(timer);
      return () => void state.timers.splice(state.timers.indexOf(timer), 1);
    },
  });
  const facts = (over: Partial<ToolCallFacts> = {}): ToolCallFacts => ({ runId: id(), session, inputJobId: owner, callId: id(), receivedAt: NOW, ...over });
  // 다음 타이머까지 시각을 옮기고 부른다. 걸린 타이머가 없으면 거짓이다.
  const step = async () => {
    const next = state.timers.sort((a, b) => a.at - b.at).shift();
    if (next === undefined) return false;
    state.at = next.at;
    next.fire();
    await Bun.sleep(0);
    return true;
  };
  const ask = (waitedMs = 0, over: Partial<ToolCallFacts> = {}) => {
    const call = { answer: undefined as unknown };
    void wiring.handlers.worker_result(facts(over), { ref: work.ref }, waitedMs, () => true).then((answer) => (call.answer = answer));
    return call;
  };
  return { owner, work, state, wiring, facts, step, ask };
}
const refused = (reason: string) => ({ outcome: "refused", tool: "worker_result", reason, field: null });

test("결과가 아직이면 답을 쥐고, 나오는 대로 그 결과로 답한다", async () => {
  const w = world();
  const call = w.ask();
  await w.step();
  await w.step();
  expect(call.answer).toBeUndefined();
  w.state.view = DONE;
  await w.step();
  expect(call.answer).toEqual({ outcome: "ok", tool: "worker_result", ref: w.work.ref, result: { outcome: "completed", summary: RESULT.summary, items: [], refs: [] } });
  expect(w.state.timers).toEqual([]);
});

test("약 50초까지 나오지 않으면 result_not_ready로 답한다. 실행기가 도구의 답을 기다리는 60초보다 짧다", async () => {
  const w = world();
  const from = w.state.at;
  const call = w.ask();
  while (call.answer === undefined) expect(await w.step()).toBe(true);
  expect(call.answer).toEqual(refused("result_not_ready"));
  expect(w.state.at - from).toBe(50_000);
  expect(RESULT_HOLD_MS).toBeLessThan(TOOL_WAIT_MS);
});

test("영수증을 기다리느라 쓴 시간을 빼고 쥔다. 다 썼으면 한 번 보고 바로 답한다", async () => {
  const w = world();
  const from = w.state.at;
  const call = w.ask(30_000);
  while (call.answer === undefined) expect(await w.step()).toBe(true);
  expect(w.state.at - from).toBe(20_000);
  const spent = w.ask(50_000);
  await Bun.sleep(0);
  expect(spent.answer).toEqual(refused("result_not_ready"));
});

test("쥐고 있는 동안 정지, 세션 교체, 입력의 끝은 다음 읽기에서, 감독의 끝 차례는 바로 기다림을 끝낸다", async () => {
  const cases: [string, (w: ReturnType<typeof world>) => void, string][] = [
    ["정지", (w) => (w.state.stopped = true), "stopped"],
    ["정지 모름", (w) => (w.state.stopped = "unknown"), "stop_unknown"],
    ["세션 교체", (w) => (w.state.live = { id: "session-2", generation: 1 }), "session_retired"],
    ["세션 없음", (w) => (w.state.live = null), "session_retired"],
    ["입력 취소", (w) => (w.state.view = { ...DONE, valid: false, result: null } as ResultView), "result_expired"],
    ["결과 없이 끝남", (w) => (w.state.view = { ...DONE, checksPassed: false, result: null } as ResultView), "result_check_failed"],
  ];
  for (const [name, change, reason] of cases) {
    const w = world();
    const call = w.ask();
    await w.step();
    change(w);
    const from = w.state.at;
    await w.step();
    expect(call.answer, name).toEqual(refused(reason));
    expect(w.state.at - from, name).toBeLessThanOrEqual(1_000);
  }
  const w = world();
  const call = w.ask();
  await Bun.sleep(0);
  expect(call.answer).toBeUndefined();
  w.wiring.stop();
  await Bun.sleep(0);
  expect(call.answer).toEqual(refused("result_not_ready"));
  expect(w.state.timers).toEqual([]);
  // 끝 차례가 시작된 뒤에는 쥐지 않는다.
  const late = w.ask();
  await Bun.sleep(0);
  expect(late.answer).toEqual(refused("result_not_ready"));
});

test("지금 처리 중인 입력의 호출만 받는다. 입력 없이 부르거나 다른 입력이면 장부의 작업을 읽지 않고 거절한다", async () => {
  const w = world();
  for (const over of [{ inputJobId: null }, { inputJobId: id() }]) {
    expect(await w.wiring.handlers.worker_status(w.facts(over), { ref: w.work.ref }, 0, () => true)).toEqual({ outcome: "refused", tool: "worker_status", reason: "not_own_input", field: null });
  }
  w.state.processing = null;
  expect(await w.wiring.handlers.worker_status(w.facts(), { ref: w.work.ref }, 0, () => true)).toEqual({ outcome: "refused", tool: "worker_status", reason: "not_own_input", field: null });
  w.state.processing = "unknown";
  expect(await w.wiring.handlers.worker_status(w.facts(), { ref: w.work.ref }, 0, () => true)).toEqual({ outcome: "unknown", tool: "worker_status" });
  w.state.processing = w.owner;
  expect(await w.wiring.handlers.worker_status(w.facts(), { ref: w.work.ref }, 0, () => true)).toEqual({ outcome: "ok", tool: "worker_status", ref: w.work.ref, phase: "running" });
});

test("타이머를 걸지 못하면 쥐지 않고 그때의 답을 낸다", async () => {
  const w = world();
  w.state.timerThrows = true;
  const call = w.ask();
  await Bun.sleep(0);
  expect(call.answer).toEqual(refused("result_not_ready"));
  expect(w.state.reads).toBe(1);
});

test("start_worker의 ok 답에는 프로그램의 상한을 분으로 올려 싣는다", async () => {
  const w = world();
  const args = { role: "diagnosis", task: { purpose: "diagnose", brief: "왜 재시작하는지" } };
  expect(await w.wiring.handlers.start_worker(w.facts(), args, 0, () => true)).toEqual({ outcome: "ok", tool: "start_worker", ref: w.work.ref, phase: "running", usualMinutes: 5 });
});

test("붙어 있는 작업자: matched는 배정의 고르기가 그 연결들에서 실행기를 고를 때뿐이고, 아니면 없음과 정책과 프로필을 가른다", () => {
  const assignment: AssignmentContext = {
    allowed: [{ target: "diagnosis", roles: ["diagnosis"] }],
    registrations: ["1", "2"].map((instance) => ({ target: "diagnosis", role: "diagnosis", instance, storage: "s1", keyId: `key-${instance}`, active: true })),
    expected: { profile_revision: "profile-2", policy_revision: "policy-1" },
  };
  const worker = (instance: "1" | "2", profile: string, policy: string): Candidate => ({
    connection: Number(instance),
    target: "diagnosis",
    principal: { kind: "worker_executor", role: "diagnosis", instance, storage: "s1" },
    keyId: `key-${instance}`,
    hello: { profile_revision: profile, policy_revision: policy },
  });
  const other: Candidate = { ...worker("1", "profile-2", "policy-1"), principal: { kind: "worker_executor", role: "code_author", instance: "1", storage: "s1" } };
  const right = worker("1", "profile-2", "policy-1");
  const cases: [string, Candidate[], string][] = [
    ["아무도 없음", [], "none_attached"],
    ["다른 역할뿐", [other], "none_attached"],
    ["맞음", [right], "matched"],
    ["하나는 맞고 하나는 프로필이 다름", [right, worker("2", "profile-1", "policy-1")], "matched"],
    ["하나는 맞고 하나는 정책이 다름", [right, worker("2", "profile-2", "policy-0")], "matched"],
    ["프로필만 다름", [worker("1", "profile-1", "policy-1")], "profile_mismatch"],
    ["하나는 프로필, 하나는 정책이 다름", [worker("1", "profile-1", "policy-1"), worker("2", "profile-2", "policy-0")], "profile_mismatch"],
    ["정책만 다름", [worker("1", "profile-2", "policy-0")], "policy_mismatch"],
    ["둘 다 다름", [worker("1", "profile-1", "policy-0")], "policy_mismatch"],
  ];
  for (const [name, connections, expected] of cases) {
    const attached = attachedWorkersOf(connections, "diagnosis", assignment);
    expect(attached, name).toBe(expected as typeof attached);
    const picked = pickAssignment({
      request: { ref: id(), role: "diagnosis", inputDigest: digest("brief"), input: { cancelled: false, expiresAt: NOW + 3_600_000 } },
      connections,
      assignment,
      accounts: [{ account: "acct-a", method: "subscription" }],
      credential: { account: "acct-a", method: "subscription", revision: "cred-1", digest: digest("credential") },
      plans: [{ role: "diagnosis", snapshotDigest: digest("snapshot"), budgetLeft: 1_000, runDurationMs: 420_000 }],
      facts: Object.fromEntries(PRE_ASSIGN_FACTS.map((fact) => [fact, false])),
      intakeOpen: true,
      now: NOW,
    });
    expect([name, picked.kind === "assign"]).toEqual([name, attached === "matched"]);
  }
});
