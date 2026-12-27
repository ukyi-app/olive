// 정책 revision이 감독과 다른 작업자 실행기에게 시작 지시가 가지 않는가. 새 부탁의 고르기, 이미 배정된 실행의 시작, 시작의 재전송 셋을 실제
// 조립(boot.ts)·실제 임시 장부·진입점이 쓰는 배정 정책(assign-policy.ts)으로 본다. 연결 표와 틀 쓰기만 시험의 것이고, 나간 지시는 쓴 틀을
// 풀어 센다. 사례마다 정책이 맞는 같은 실행기로는 시작이 나가는 대조를 함께 둔다: 다른 까닭으로 막힌 것을 정책 때문으로 읽지 않게.
import { describe, expect, test } from "bun:test";
import { type Envelope, parsePrincipal, type RunStatus, sealEnvelope } from "../../../src/contract/v1/index.ts";
import type { OccupancyAnswer } from "../../../src/ledger/index.ts";
import type { AssignLoopPorts, TickResult } from "../../../src/supervisor/dispatch/assign-loop.ts";
import { assignmentFrom } from "../../../src/supervisor/runtime/assign-policy.ts";
import { TEST_T1_REQUEST, testAssignPolicy } from "../../../src/supervisor/runtime/test-assign.ts";
import { type Checked, Connections, type Event } from "../../../src/supervisor/transport/connections.ts";
import type { WriteFrameOptions } from "../../../src/supervisor/transport/server.ts";
import { createFrameDecoder } from "../../../src/transport/framing.ts";
import { digest, id, must, worker } from "../../ledger/helpers.ts";
import { executorKey, FILES, WALL, world } from "./boot-world.ts";

const DIAGNOSIS = "executor/diagnosis/0/store-a";
const TARGET = { target: "diagnosis", namespace: "olive-diagnosis", roles: ["diagnosis"] } as const;
const SAME = "policy-1";
const OTHER = "policy-2";
const ACCOUNT = { account: "acct-a", method: "subscription" } as const;
const RESEND_EVERY_MS = 5_000;

// expected는 감독이 기대하는 정책 revision이다. prior를 주면 멈춘 그 감독의 장부와 시각을 이어받아 다시 뜬다.
async function boot(expected: string = SAME, prior?: { readonly w: { readonly settings: { readonly ledgerPath: string }; readonly wall: number } }) {
  const plan = testAssignPolicy();
  const w = world({
    settings: {
      expectedPolicyRevision: expected,
      registry: { environment: "home", targets: [TARGET] },
      testAssign: true,
      credentials: { dir: "/accounts", keys: { subscription: "CLAUDE_CODE_OAUTH_TOKEN" }, maxBytes: 16_384, revisionOf: () => "cred-1" },
      assign: {
        assignment: assignmentFrom([TARGET], { diagnosis: "profile-1" }, expected).context,
        accounts: [ACCOUNT],
        plans: plan.plans,
        queue: { alertMaxWaitMs: 60_000, requestBudget: plan.requestBudget },
        originOf: () => "admin",
      },
    },
    deps: { credentialFiles: { read: async () => ({ kind: "bytes", bytes: new TextEncoder().encode("test-credential") }) } },
  });
  if (prior !== undefined) {
    w.settings = { ...w.settings, ledgerPath: prior.w.settings.ledgerPath };
    w.wall = prior.w.wall;
  }
  const row = { target: TARGET.target, role: "diagnosis", instance: "0", storage: "store-a", public_key: executorKey().raw, active: true };
  w.files.set(FILES.registry, async () => new TextEncoder().encode(JSON.stringify({ environment: "home", revision: 1, executors: [row] })));
  // 배정 박자에 넘기는 포트와 그 결과에 시험이 끼어드는 자리.
  const hooks = { ports: (ports: AssignLoopPorts): AssignLoopPorts => ports, result: (_result: TickResult): void => {} };
  const ticks = w.deps.make!.ticks!;
  w.deps = {
    ...w.deps,
    make: {
      ...w.deps.make,
      ticks: {
        ...ticks,
        assign: async (ports, policy, now) => {
          const result = await ticks.assign(hooks.ports(ports), policy, now);
          hooks.result(result);
          return result;
        },
      },
    },
  };
  let link: { connection: number; policy: string; runs: RunStatus[] } | null = null;
  let connections = 0;
  const sent: Envelope[] = [];
  const keyId = () => w.fake.options!.registry.keyFor({ kind: "executor", target: TARGET.target, namespace: TARGET.namespace, uri: "" }, DIAGNOSIS)!.keyId;
  const server = w.fake.server as unknown as Record<string, unknown>;
  server.recognized = (who: string) => (link !== null && who === DIAGNOSIS ? link.connection : null);
  // 실제 서버의 차례대로 두 확인을 부르고, 하나라도 막으면 쓰지 않는다.
  server.writeFrame = (_connection: number, _who: string, frame: Uint8Array, options: WriteFrameOptions) => {
    const refusal = options.lastCheck?.() ?? options.finalCheck?.() ?? null;
    if (refusal !== null) return { kind: "not_written", reason: "refused", refusal };
    for (const decoded of createFrameDecoder().push(frame).envelopes) sent.push(decoded.value as Envelope);
    return { kind: "written" };
  };
  server.table = () => {
    const now = link;
    return {
      candidates: () => (now === null ? [] : [{ connection: now.connection, target: TARGET.target, keyId: keyId(), principal: parsePrincipal(DIAGNOSIS), hello: { profile_revision: "profile-1", policy_revision: now.policy } }]),
      occupancy: (): OccupancyAnswer[] => (now === null ? [] : [{ executorId: DIAGNOSIS, coverage: "full", runs: now.runs }]),
      greetedCounts: () => new Map(now === null ? [] : [[DIAGNOSIS, 1]]),
      get: (key: number) => (now !== null && key === now.connection ? { id: key, phase: "greeted", sync: { principal: DIAGNOSIS, generation: 0 }, greeting: { issued_at: w.wall, runs: now.runs } } : undefined),
    };
  };
  const result = await w.boot();
  if (!result.ok) throw new Error(`기동하지 못했다: ${result.step} ${result.reason}`);
  const t = {
    w,
    hooks,
    running: result.running,
    hello(policy: string, runs: RunStatus[] = []) {
      connections += 1;
      link = { connection: connections, policy, runs };
      w.fake.options!.deliver({ kind: "occupancy", connection: connections, answer: { executorId: DIAGNOSIS, coverage: "full", runs }, issuedAt: w.wall });
    },
    drop() {
      const connection = connections;
      link = null;
      w.fake.options!.deliver({ kind: "withdrawn", connection, principal: DIAGNOSIS });
    },
    // 장부 시계와 단조 시계를 함께 옮긴다.
    async pass(ms: number) {
      for (let left = ms; left > 0; left -= 100) {
        w.wall += 100;
        await w.time.advance(100);
      }
    },
    async open() {
      for (let i = 0; i < 30 && t.named("restore_step").every((fields) => fields.step !== 5); i += 1) await t.pass(100);
      expect(t.named("restore_step").at(-1)).toEqual({ step: 5, intakeMayOpen: true, closedBecause: "" });
    },
    named: (event: string) => w.events.filter((e) => e.event === event).map((e) => e.fields),
    starts: () => sent.filter((e) => e.header.action === "task_start"),
    // 감독이 배정할 수 있는 진단 부탁 하나(배정 전 사실 여섯이 모두 확인되는 고정 부탁).
    ask(request: Pick<typeof TEST_T1_REQUEST, "owner" | "dedupeKey"> = TEST_T1_REQUEST): string {
      const ledger = w.opened!;
      const { role, purpose, sourceRef, inputDigest } = TEST_T1_REQUEST;
      const { owner, dedupeKey } = request;
      must(ledger.enqueueInput({ requestId: owner, source: "admin-dm", sourceRef: { ref: sourceRef, expiresAt: w.wall + 3_600_000 }, receivedAt: w.wall }));
      return must(ledger.recordToolRequest({ ref: id(), owner, dedupeKey, role, purpose, sourceRef, inputDigest, sessionId: "session-1", callId: id(), now: w.wall })).request.ref;
    },
    // 가짜 연결 표를 실제 Connections로 바꾼다. 맞춤과 인사는 검증을 통과한 사건으로 넣는다. 접수를 연 뒤에 부른다.
    realTable() {
      let table = Connections.start();
      let current = 0;
      const { privateKey } = executorKey();
      const nonce = () => id().replaceAll("-", "");
      const step = (event: Event) => {
        const next = table.step(event, { now: w.wall, registry: w.fake.options!.registry, stop: w.captured.restorer!.value }, { seal: (input) => sealEnvelope(input, privateKey), requestId: id, nonce });
        table = next.table;
        for (const output of next.outputs) if (output.kind !== "send_reply" && output.kind !== "close") w.fake.options!.deliver(output);
      };
      const verified = (action: "stop_sync_request" | "hello", body: object) =>
        step({
          kind: "envelope",
          checked: { kind: "verified", connection: current, seq: table.get(current)!.seq, at: w.wall, keyId: keyId(), result: { ok: true, action, header: { sender: DIAGNOSIS, request_id: id(), stop_generation: 0, issued_at: w.wall }, body } } as unknown as Checked,
        });
      server.table = () => table;
      server.recognized = (who: string) => (who === DIAGNOSIS && table.get(current)?.phase === "greeted" ? current : null);
      return {
        hello(profile: string) {
          const opened = table.open({ kind: "executor", target: TARGET.target, namespace: TARGET.namespace, uri: "" }, w.wall);
          table = opened.table;
          current = opened.id;
          verified("stop_sync_request", { challenge: nonce() });
          step({ kind: "reply_sent", connection: current, at: w.wall });
          verified("hello", { profile_revision: profile, policy_revision: SAME, runs: [], unacked_ids: [] });
          expect(table.get(current)?.phase).toBe("greeted");
        },
        drop: () => step({ kind: "closed", connection: current }),
      };
    },
    // 부탁을 감독의 고르기 없이 이 실행기에 잇는다. 정책이 맞던 때에 배정된 대기 실행이다.
    assigned(policyRevision: string = SAME, request?: Pick<typeof TEST_T1_REQUEST, "owner" | "dedupeKey">, deadlineMs = 600_000): string {
      const ref = t.ask(request);
      const runId = id();
      must(w.opened!.assignToolRequest({ ref, runId, snapshotDigest: digest("snapshot"), profileRevision: "profile-1", policyRevision, executorId: DIAGNOSIS, credential: { ...ACCOUNT, revision: "cred-1", digest: digest("test-credential") }, deadlineAt: w.wall + deadlineMs, budgetLeft: 1_000, now: w.wall }));
      return runId;
    },
    state(runId: string) {
      const read = w.opened!.getRun(runId);
      return read.known ? read.value?.state : "unreadable";
    },
    async end() {
      expect([t.named("fatal"), w.captured.restorer!.value.intakeOpen()]).toEqual([[], true]);
      expect(await t.running.stop()).toBe(0);
    },
  };
  return t;
}

describe("새 진단 부탁", () => {
  for (const order of ["접수를 열기 전", "접수를 연 뒤"] as const) {
    test(`정책이 다른 진단 실행기가 ${order}에 붙음: 부탁은 배정되지 않고 시작 지시는 0건이며 까닭이 기록에 한 번 남는다. 정책을 맞춰 다시 붙으면 시작한다`, async () => {
      const t = await boot();
      if (order === "접수를 열기 전") t.hello(OTHER);
      await t.open();
      if (order === "접수를 연 뒤") t.hello(OTHER);
      const ref = t.ask();
      await t.pass(10_000);
      expect(t.starts()).toEqual([]);
      expect(t.w.opened!.listRuns()).toEqual({ known: true, value: [] });
      expect(t.named("assign_held")).toEqual([{ ref, reason: "no_executor", holds: "policy_revision_mismatch=1" }]);

      t.drop();
      t.hello(SAME);
      await t.pass(1_000);
      expect(t.starts().map((e) => [e.header.recipient, (e.body as { policy_revision: string }).policy_revision])).toEqual([[DIAGNOSIS, SAME]]);
      await t.end();
    });
  }

  test("진단 실행기가 붙지 않음: 까닭은 어긋남 없는 no_executor다", async () => {
    const t = await boot();
    await t.open();
    const ref = t.ask();
    await t.pass(5_000);
    expect(t.named("assign_held")).toEqual([{ ref, reason: "no_executor", holds: "" }]);
    await t.end();
  });
});

test("이미 배정된 대기 실행: 실행기가 정책이 다른 채 붙어 있으면 시작하지 않고 대기로 남으며 까닭이 한 번 남는다. 정책을 맞춰 다시 붙으면 시작한다", async () => {
  const t = await boot();
  await t.open();
  t.hello(OTHER);
  const runId = t.assigned();
  await t.pass(10_000);
  expect([t.starts().length, t.state(runId)]).toEqual([0, "queued"]);
  expect(t.named("assign_held")).toEqual([{ runId, reason: "policy_mismatch", executor: DIAGNOSIS }]);

  t.drop();
  t.hello(SAME);
  await t.pass(1_000);
  expect(t.starts().map((e) => (e.body as { run_id: string }).run_id)).toEqual([runId]);
  await t.end();
});

test("배정된 뒤 실행기가 끊김: 시작을 적지 않고 대기로 두어, 감독이 다시 떠도 작업자 자리가 비어 있고 다시 붙으면 같은 실행이 시작한다", async () => {
  const before = await boot();
  await before.open();
  before.hello(SAME);
  let runId = "";
  // 배정한 박자와 시작하는 박자 사이에 끊긴다.
  before.hooks.result = (result) => {
    const made = result.kind === "ran" ? result.requests.find((request) => request.outcome === "assigned") : undefined;
    if (made?.outcome !== "assigned") return;
    runId = made.runId;
    before.drop();
  };
  before.ask();
  await before.pass(1_000);
  const cut = [before.state(runId), before.named("assign_held")];
  await before.end();

  const after = await boot(SAME, before);
  await after.open();
  // 앞 감독이 적은 시작이 있었다면 그 지시의 시한이 지나고도 남는다.
  await after.pass(60_000);
  const restarted = [after.state(runId), after.w.opened!.slotFree("worker"), after.starts().length];
  after.hello(SAME);
  await after.pass(1_000);
  const back = [after.state(runId), after.starts().map((e) => (e.body as { run_id: string }).run_id)];
  expect({ cut, restarted, back }).toEqual({
    cut: ["queued", [{ runId, reason: "not_attached", executor: DIAGNOSIS }]],
    restarted: ["queued", { known: true, value: true }, 0],
    back: ["preparing", [runId]],
  });
  await after.end();
});

test("실제 연결 표: 기한까지 송신 여유가 모자랄 때 다시 붙으면 시작을 적지 않아 자리가 비고, 기한 뒤에 뒤의 진단이 시작한다", async () => {
  const t = await boot();
  await t.open();
  const link = t.realTable();
  link.hello("profile-1");
  link.drop();
  const late = t.assigned(SAME, undefined, 20_000);
  const next = t.assigned(SAME, { owner: id(), dedupeKey: "start:next" });
  await t.pass(15_000);
  link.hello("profile-1");
  await t.pass(1_000);
  expect([t.state(late), t.w.opened!.slotFree("worker"), t.starts().length]).toEqual(["queued", { known: true, value: true }, 0]);
  expect(t.named("assign_held")).toEqual(["not_attached", "deadline_too_close"].map((reason) => ({ runId: late, reason, executor: DIAGNOSIS })));
  await t.pass(5_000);
  expect([t.state(late), t.starts().map((e) => (e.body as { run_id: string }).run_id)]).toEqual(["queued", [next]]);
  await t.end();
});

test("실제 연결 표: 다른 프로필로 다시 붙으면 시작을 적지 않고, 맞는 프로필로 돌아오면 같은 실행 하나가 시작한다", async () => {
  const t = await boot();
  await t.open();
  const link = t.realTable();
  const runId = t.assigned();
  link.hello("profile-2");
  await t.pass(5_000);
  expect([t.state(runId), t.starts().length, t.named("assign_held")]).toEqual(["queued", 0, [{ runId, reason: "profile_mismatch", executor: DIAGNOSIS }]]);
  link.drop();
  link.hello("profile-1");
  await t.pass(1_000);
  expect(t.starts().map((e) => (e.body as { run_id: string }).run_id)).toEqual([runId]);
  await t.end();
});

test("실제 연결 표: 표 안의 정지 세대 읽기만 실패하면 붙은 실행기가 없다는 답이 아니라 모름이다", async () => {
  const t = await boot();
  let source: AssignLoopPorts["connections"] | null = null;
  t.hooks.ports = (ports) => {
    source = ports.connections;
    return ports;
  };
  await t.open();
  t.realTable().hello("profile-1");
  await t.pass(1_000);
  const restorer = t.w.captured.restorer!.value;
  const read = () => source!.candidates();
  expect(read()).toMatchObject({ known: true, value: [{ connection: 1 }] });
  // 장부는 한 번 읽지 못하면 다시 열 때까지 세대를 내지 않는다: 첫 읽기만 성공한다.
  let reads = 0;
  restorer.stopGeneration = () => ((reads += 1) === 1 ? 0 : null);
  const answer = read();
  Reflect.deleteProperty(restorer, "stopGeneration");
  expect(answer).toEqual({ known: false });
  await t.end();
});

test("이미 배정된 대기 실행의 정책이 감독의 지금 기대와 다름: 맞는 실행기가 붙어도 옛 정책의 시작을 내지 않고 not_started로 닫아 자리를 놓는다", async () => {
  const t = await boot(OTHER);
  await t.open();
  const runId = t.assigned();
  t.hello(OTHER);
  await t.pass(RESEND_EVERY_MS * 2);
  expect([t.starts().length, t.state(runId)]).toEqual([0, "not_started"]);
  expect(t.named("assign_held")).toEqual([{ runId, reason: "policy_stale", closed: true }]);

  // 같은 실행기로 지금 정책의 새 실행은 시작한다: 닫힌 실행이 자리를 쥐고 있지 않다.
  const next = t.assigned(OTHER, { owner: id(), dedupeKey: "start:next" });
  await t.pass(1_000);
  expect(t.starts().map((e) => (e.body as { run_id: string }).run_id)).toEqual([next]);
  await t.end();
});

test("접수가 닫힌 채여도 리뷰를 맡기지 않는 감독은 대기 리뷰를 닫고, 그 사실을 assign_held 한 줄로 남긴다", async () => {
  const t = await boot();
  t.hooks.ports = (ports) => ({ ...ports, intake: { stopGeneration: () => ports.intake.stopGeneration(), intakeOpen: () => false } });
  await t.open();
  const { runId } = must(t.w.opened!.admitRun(worker({ role: "pr_review", executorId: "executor/pr_review/3/store-r", now: t.w.wall, deadlineAt: t.w.wall + 600_000 }))).run;
  await t.pass(1_000);
  expect([t.state(runId), t.starts()]).toEqual(["not_started", []]);
  expect(t.named("assign_held")).toEqual([{ runId, reason: "review_off", closed: true }]);
  await t.end();
});

test("박자가 중간에 멈춰도 같은 까닭을 다시 적지 않는다: 접수가 닫혀 멈춘 박자를 사이에 끼운 뒤에도 assign_held는 한 줄이다", async () => {
  const t = await boot();
  const halted: string[] = [];
  let stopAtFirstRequest = false;
  t.hooks.ports = (ports) => {
    if (!stopAtFirstRequest) return ports;
    // 박자의 읽기는 열린 접수를 보고, 부탁 앞의 다시 보기에서 닫힌 것을 본다.
    let reads = 0;
    return { ...ports, intake: { stopGeneration: () => ports.intake.stopGeneration(), intakeOpen: () => (reads += 1) === 1 } };
  };
  t.hooks.result = (result) => {
    if (result.kind === "ran" && result.halted !== null) halted.push(result.halted);
  };
  await t.open();
  t.hello(OTHER);
  const ref = t.ask();
  await t.pass(1_000);
  stopAtFirstRequest = true;
  await t.pass(300);
  stopAtFirstRequest = false;
  await t.pass(1_000);
  expect(halted.length).toBeGreaterThan(0);
  expect(t.named("assign_held")).toEqual([{ ref, reason: "no_executor", holds: "policy_revision_mismatch=1" }]);
  await t.end();
});

test("시작의 재전송: 시작을 낸 뒤 실행기가 다른 정책으로 다시 붙으면 다시 보내지 않고, 같은 정책으로 다시 붙으면 다시 보낸다. 막힌 시작은 자리를 쥔 채 남지 않는다", async () => {
  for (const [policy, resent] of [
    [OTHER, false],
    [SAME, true],
  ] as const) {
    const t = await boot();
    await t.open();
    t.hello(SAME);
    const runId = t.assigned();
    await t.pass(500);
    expect(t.starts()).toHaveLength(1);
    t.drop();
    t.hello(policy);
    await t.pass(RESEND_EVERY_MS * 2);
    expect([policy, t.starts().length > 1]).toEqual([policy, resent]);
    // 막힌 시도는 재전송 박자마다 되풀이되지만 기록은 그 지시에 한 줄이다.
    expect([policy, t.named("sink").filter((fields) => fields.reason === "withheld")]).toEqual([policy, resent ? [] : [{ kind: "not_sent", action: "task_start", reason: "withheld" }]]);
    if (policy === OTHER) {
      // 시작의 시한이 지난 뒤 받은 적 없다고 다시 인사하면, 정책이 여전히 달라도 닫혀 자리를 놓는다.
      await t.pass(60_000);
      t.drop();
      t.hello(policy);
      await t.pass(10_000);
      expect([t.state(runId), t.starts().length]).toEqual(["not_started", 1]);
    }
    await t.end();
  }
});
