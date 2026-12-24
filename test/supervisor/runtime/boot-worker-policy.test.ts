// 정책 revision이 감독과 다른 작업자 실행기에게 시작 지시가 가지 않는가. 새 부탁의 고르기, 이미 배정된 실행의 시작, 시작의 재전송 셋을 실제
// 조립(boot.ts)·실제 임시 장부·진입점이 쓰는 배정 정책(assign-policy.ts)으로 본다. 연결 표와 틀 쓰기만 시험의 것이고, 나간 지시는 쓴 틀을
// 풀어 센다. 사례마다 정책이 맞는 같은 실행기로는 시작이 나가는 대조를 함께 둔다: 다른 까닭으로 막힌 것을 정책 때문으로 읽지 않게.
import { describe, expect, test } from "bun:test";
import { type Envelope, parsePrincipal, type RunStatus } from "../../../src/contract/v1/index.ts";
import type { OccupancyAnswer } from "../../../src/ledger/index.ts";
import { assignmentFrom } from "../../../src/supervisor/runtime/assign-policy.ts";
import { TEST_T1_REQUEST, testAssignPolicy } from "../../../src/supervisor/runtime/test-assign.ts";
import type { WriteFrameOptions } from "../../../src/supervisor/transport/server.ts";
import { createFrameDecoder } from "../../../src/transport/framing.ts";
import { digest, id, must } from "../../ledger/helpers.ts";
import { executorKey, FILES, WALL, world } from "./boot-world.ts";

const DIAGNOSIS = "executor/diagnosis/0/store-a";
const TARGET = { target: "diagnosis", namespace: "olive-diagnosis", roles: ["diagnosis"] } as const;
const SAME = "policy-1";
const OTHER = "policy-2";
const ACCOUNT = { account: "acct-a", method: "subscription" } as const;
const RESEND_EVERY_MS = 5_000;

async function boot() {
  const plan = testAssignPolicy();
  const w = world({
    settings: {
      registry: { environment: "home", targets: [TARGET] },
      testAssign: true,
      credentials: { dir: "/accounts", keys: { subscription: "CLAUDE_CODE_OAUTH_TOKEN" }, maxBytes: 16_384, revisionOf: () => "cred-1" },
      assign: {
        assignment: assignmentFrom([TARGET], { diagnosis: "profile-1" }, SAME).context,
        accounts: [ACCOUNT],
        plans: plan.plans,
        queue: { alertMaxWaitMs: 60_000, requestBudget: plan.requestBudget },
        originOf: () => "admin",
      },
    },
    deps: { credentialFiles: { read: async () => ({ kind: "bytes", bytes: new TextEncoder().encode("test-credential") }) } },
  });
  const row = { target: TARGET.target, role: "diagnosis", instance: "0", storage: "store-a", public_key: executorKey().raw, active: true };
  w.files.set(FILES.registry, async () => new TextEncoder().encode(JSON.stringify({ environment: "home", revision: 1, executors: [row] })));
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
    ask(): string {
      const ledger = w.opened!;
      const { owner, dedupeKey, role, purpose, sourceRef, inputDigest } = TEST_T1_REQUEST;
      must(ledger.enqueueInput({ requestId: owner, source: "admin-dm", sourceRef: { ref: sourceRef, expiresAt: w.wall + 3_600_000 }, receivedAt: w.wall }));
      return must(ledger.recordToolRequest({ ref: id(), owner, dedupeKey, role, purpose, sourceRef, inputDigest, sessionId: "session-1", callId: id(), now: w.wall })).request.ref;
    },
    // 부탁을 감독의 고르기 없이 이 실행기에 잇는다. 정책이 맞던 때에 배정된 대기 실행이다.
    assigned(): string {
      const ref = t.ask();
      const runId = id();
      must(w.opened!.assignToolRequest({ ref, runId, snapshotDigest: digest("snapshot"), profileRevision: "profile-1", policyRevision: SAME, executorId: DIAGNOSIS, credential: { ...ACCOUNT, revision: "cred-1", digest: digest("test-credential") }, deadlineAt: w.wall + 600_000, budgetLeft: 1_000, now: w.wall }));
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
