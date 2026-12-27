// 작성과 진단이 작업자 자리 하나를 나눠 쓸 때의 차례: 실제 임시 장부, 실제 질문 보관소, 실제 배정 전 사실, 실제 배정 박자로 여러 박자를 돌린다.
// 가짜는 시계, 붙어 있는 실행기, 자격 참조, 보내기다. 기한과 예산은 종단 시험(test/e2e/author-roundtrip.test.ts)과 같은 숫자다.
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { TARGETS } from "../../../src/author/request.ts";
import { executorName, sealEnvelope } from "../../../src/contract/v1/index.ts";
import type { LedgerRunState, Run } from "../../../src/ledger/index.ts";
import { type AssignLoopLedger, type AssignLoopPolicy, type AssignLoopPorts, assignAndStartTick } from "../../../src/supervisor/dispatch/assign-loop.ts";
import { AUTHOR_PURPOSE, authorFactSource, withAuthor } from "../../../src/supervisor/runtime/author-assign.ts";
import { DIAGNOSIS_PURPOSE, diagnosisFactSource, withDiagnosis } from "../../../src/supervisor/runtime/diagnosis-assign.ts";
import { briefReader } from "../../../src/supervisor/runtime/tools-adapter.ts";
import type { Origin } from "../../../src/supervisor/scheduler/queue.ts";
import { createFileResultBackend } from "../../../src/supervisor/scheduler/result-store-file.ts";
import { storeBrief } from "../../../src/supervisor/scheduler/result-store.ts";
import type { Candidate } from "../../../src/supervisor/transport/connections.ts";
import { digest, from, id, must, NOW, open, ready, tempDir, tempPath } from "../../ledger/helpers.ts";
import { executorKey } from "./boot-world.ts";

const MINUTE = 60_000;
const DIAGNOSIS_MS = 7 * MINUTE;
const AUTHOR_MS = 45 * MINUTE;
const AUTHOR = { assignDeadlineMs: AUTHOR_MS, runTokens: 100_000 };
const SMOKE = TARGETS["homelab-smoke"];
const REQUEST = JSON.stringify({ format: "olive-author-request/v1", repository: SMOKE.repository, base_commit: "c".repeat(40), base_tree: "d".repeat(40), request: "README의 인사말을 고친다" });
type Name = "diagnosis" | "code_author";
// 종료 영수증은 왔지만 정리 영수증이 없어 작업자 자리를 쥔 상태.
const ENDED = ["failed_stopped", "checking", "ready_result", "cleanup_pending"] as const satisfies readonly LedgerRunState[];
type EndedState = (typeof ENDED)[number];
const ROWS = {
  diagnosis: { target: "diagnosis", role: "diagnosis", instance: "0", storage: "store-a", keyId: "key-d", active: true },
  code_author: { target: "author", role: "code_author", instance: "1", storage: "store-b", keyId: "key-a", active: true },
} as const;
const executorOf = (role: Name) => executorName(role, ROWS[role].instance, ROWS[role].storage);
const connection = (role: Name, number: number, profile: string): Candidate => ({
  connection: number,
  target: ROWS[role].target,
  principal: { kind: "worker_executor", role, instance: ROWS[role].instance, storage: ROWS[role].storage },
  keyId: ROWS[role].keyId,
  hello: { profile_revision: profile, policy_revision: "policy-1" },
});
const originOf = (source: string): Origin | undefined => (source === "admin" || source === "alert" ? source : undefined);

// registered는 등록표에 활성으로 있는 실행기다. 작성은 설정과 활성 등록이 모두 있을 때만 켠다(조립과 같은 조건).
function policyOf(author: boolean, registered: readonly Name[] = ["diagnosis", "code_author"]): AssignLoopPolicy {
  const base = withDiagnosis(
    {
      assignment: {
        allowed: [{ target: "diagnosis", roles: ["diagnosis"] }, { target: "author", roles: ["code_author"] }],
        registrations: registered.map((role) => ROWS[role]),
        expected: { profile_revision: "profile-1", policy_revision: "policy-1" },
      },
      accounts: [{ account: "acct-a", method: "subscription" }],
      plans: [],
      queue: { alertMaxWaitMs: MINUTE, requestBudget: { admin: 0, alert: 0 } },
      originOf,
    },
    { programLimitMs: 5 * MINUTE, assignDeadlineMs: DIAGNOSIS_MS, runTokens: 200_000, outputTokens: 12_000, queryLimit: 60, requestTokens: 200_000, briefProfile: "profile-1" },
  );
  return author ? withAuthor(base, AUTHOR) : base;
}

// 박자 하나가 처음에 장부를 읽는 차례.
const READS = ["listWaitingToolRequests", "queueView", "listRuns", "slotHolds", "listInputs"];

function world() {
  const time = { at: NOW };
  const ledger = ready(open(tempPath(), { clock: () => time.at }));
  const made = createFileResultBackend({ dir: tempDir(), maxRecordBytes: 20_480 });
  if (made.status !== "ok") throw new Error("보관소");
  const read = briefReader(ledger, made.backend);
  const diagnosis = diagnosisFactSource(ledger, read, () => time.at);
  const author = authorFactSource(ledger, read, () => time.at, originOf);
  const signing = executorKey().privateKey;
  // 박자가 부른 장부 연산의 차례와, 박자가 맡기지 않을 실행기.
  const called: string[] = [];
  const withheld: string[] = [];
  // 지금 붙어 있는 실행기.
  const attached = new Set<Name>(["diagnosis", "code_author"]);
  // 그 실행기가 인사한 프로필. 없으면 배정 때의 것이다.
  const profiles = new Map<Name, string>();
  const startIds = new Map<string, string>();
  let override: Partial<AssignLoopLedger> = {};
  const port = (name: keyof AssignLoopLedger) =>
    ((...args: unknown[]) => {
      called.push(name);
      if (name === "startRun") startIds.set((args[0] as { runId: string }).runId, (args[0] as { requestId: string }).requestId);
      return ((override[name] ?? ledger[name].bind(ledger)) as (...given: unknown[]) => unknown)(...args);
    }) as never;
  const ports: AssignLoopPorts = {
    ledger: {
      listWaitingToolRequests: port("listWaitingToolRequests"),
      assignToolRequest: port("assignToolRequest"),
      queueView: port("queueView"),
      listRuns: port("listRuns"),
      slotHolds: port("slotHolds"),
      listInputs: port("listInputs"),
      startRun: port("startRun"),
      markStartDispatch: port("markStartDispatch"),
      recordStopInstruction: port("recordStopInstruction"),
    },
    intake: { intakeOpen: () => ledger.intakeOpen(), stopGeneration: () => 0 },
    connections: { candidates: () => ({ known: true, value: (["diagnosis", "code_author"] as const).filter((role) => attached.has(role)).map((role, i) => connection(role, i + 1, profiles.get(role) ?? "profile-1")) }) },
    withheld: { executors: () => ({ known: true, value: [...withheld] }) },
    facts: { facts: (request) => (request.role === "code_author" ? author : diagnosis).facts(request) },
    credentials: { reference: async () => ({ known: true, credential: { account: "acct-a", method: "subscription", revision: "cred-1", digest: digest("credential") } }) },
    random: { bytes: (length) => crypto.getRandomValues(new Uint8Array(length)) },
    signer: { seal: (input) => sealEnvelope(input, signing) },
    sink: { send: async () => "sent" },
  };
  const input = (source = "admin", expiresAt = NOW + 120 * MINUTE) => {
    const owner = id();
    must(ledger.enqueueInput({ requestId: owner, source, sourceRef: { ref: `inbox/${owner}`, expiresAt }, receivedAt: time.at }));
    return owner;
  };
  // 부탁마다 시각이 1ms씩 는다: 대기 목록은 같은 입력 안에서 적은 시각의 차례다.
  const ask = (role: Name, owner = input()) => {
    time.at += 1;
    const purpose = role === "code_author" ? AUTHOR_PURPOSE : DIAGNOSIS_PURPOSE;
    const retryKey = `start_worker:${owner}:${purpose}`;
    const body = new TextEncoder().encode(role === "code_author" ? REQUEST : "왜 다시 떴나");
    const kept = storeBrief(made.backend, { owner, retryKey, body, now: time.at, expiresAt: NOW + 120 * MINUTE });
    if (kept.status !== "stored") throw new Error(kept.status);
    must(ledger.recordToolRequest({ ref: id(), owner, dedupeKey: retryKey, role, purpose, sourceRef: kept.ref, inputDigest: createHash("sha256").update(body).digest("hex"), sessionId: "session-1", callId: id(), now: time.at }));
    return owner;
  };
  const runs = (): Run[] => {
    const all = ledger.listRuns();
    if (!all.known) throw new Error("실행");
    return all.value;
  };
  const beat = async (policy: AssignLoopPolicy) => {
    called.length = 0;
    const result = await assignAndStartTick(ports, policy, (time.at += 1));
    if (result.kind !== "ran") throw new Error(JSON.stringify(result));
    return result;
  };
  // 그 역할의 도는 실행의 종료를 확인해 at의 상태까지 옮긴다. 자리는 아직 쥔다. 돌려준 함수가 확정과 정리 영수증을 적어 자리를 놓는다.
  const stop = (role: Name, at: EndedState) => {
    const run = runs().find((row) => row.role === role && row.state === "preparing")!;
    const { runId } = run;
    const judge = () => must(ledger.markResult({ runId, resultDigest: digest(`result:${runId}`), now: time.at }));
    must(ledger.applyReceipt({ action: "receipt_accepted", instruction: "task_start", receiptId: id(), runId, instructionRequestId: startIds.get(runId)!, bodyDigest: digest(`accepted:${runId}`), now: time.at }, from(run)));
    must(ledger.applyReceipt({ action: "receipt_stopped", receiptId: id(), runId, exit: at === "failed_stopped" ? "failed" : "completed", bodyDigest: digest(runId), now: time.at }, from(run)));
    if (at === "ready_result" || at === "cleanup_pending") judge();
    if (at === "cleanup_pending") must(ledger.markCleanupPending({ runId, now: time.at }));
    return () => {
      if (at === "checking") judge();
      const finalize = id();
      must(ledger.recordFinalizeInstruction({ runId, requestId: finalize, stopGeneration: 0, now: time.at }));
      must(ledger.applyReceipt({ action: "receipt_cleaned", receiptId: id(), runId, instructionRequestId: finalize, bodyDigest: digest(finalize), now: time.at }, from(run)));
    };
  };
  const finish = (role: Name) => stop(role, "failed_stopped")();
  return {
    ledger, time, called, withheld, attached, profiles, input, ask, beat, stop, finish, runs,
    wrap: (over: Partial<AssignLoopLedger>) => void (override = over),
    states: () => runs().map(({ role, state }) => [role, state]),
    waiting: () => {
      const rows = ledger.listWaitingToolRequests();
      if (!rows.known) throw new Error("대기");
      return rows.value.map(({ role }) => role);
    },
  };
}

describe("함께 맡긴 작성과 진단: 뒤의 부탁은 앞의 실행이 자리를 놓을 때까지 배정하지 않아 기한이 흐르지 않는다", () => {
  test("작성이 먼저: 작성이 10분 걸려도 진단은 그 뒤에 배정돼 제 기한 7분을 모두 갖고 시작한다", async () => {
    const w = world();
    const on = policyOf(true);
    w.ask("diagnosis", w.ask("code_author"));
    await w.beat(on);
    const first = [w.states(), w.waiting()];
    await w.beat(on);
    w.time.at += 10 * MINUTE;
    w.finish("code_author");
    await w.beat(on);
    const assignedAt = w.time.at;
    await w.beat(on);
    expect([first, w.states()]).toEqual([[[["code_author", "queued"]], ["diagnosis"]], [["code_author", "finalized"], ["diagnosis", "preparing"]]]);
    expect(w.runs()[1]!.deadlineAt - assignedAt).toBe(DIAGNOSIS_MS);
  });

  test("진단이 먼저: 진단이 6분 걸려도 작성은 그 뒤에 배정돼 제 기한 45분을 모두 갖고 시작한다", async () => {
    const w = world();
    const on = policyOf(true);
    w.ask("code_author", w.ask("diagnosis"));
    await w.beat(on);
    await w.beat(on);
    w.time.at += 6 * MINUTE;
    w.finish("diagnosis");
    await w.beat(on);
    const assignedAt = w.time.at;
    await w.beat(on);
    expect(w.states()).toEqual([["diagnosis", "finalized"], ["code_author", "preparing"]]);
    expect(w.runs()[1]!.deadlineAt - assignedAt).toBe(AUTHOR_MS);
  });

  for (const [ahead, behind, deadline] of [["code_author", "diagnosis", DIAGNOSIS_MS], ["diagnosis", "code_author", AUTHOR_MS]] as const) {
    for (const state of ENDED) {
      test(`${ahead} 실행이 끝났지만 정리 전(${state})이면 ${behind} 부탁은 기다리고, 정리 뒤에 배정돼 제 기한을 모두 갖고 시작한다`, async () => {
        const w = world();
        const on = policyOf(true);
        w.ask(behind, w.ask(ahead));
        await w.beat(on);
        await w.beat(on);
        const clean = w.stop(ahead, state);
        await w.beat(on);
        // 정리가 뒤 부탁의 기한보다 늦다.
        w.time.at += deadline + MINUTE;
        await w.beat(on);
        expect([w.states(), w.waiting()]).toEqual([[[ahead, state]], [behind]]);
        clean();
        await w.beat(on);
        const assignedAt = w.time.at;
        await w.beat(on);
        expect(w.states()).toEqual([[ahead, "finalized"], [behind, "preparing"]]);
        expect(w.runs()[1]!.deadlineAt - assignedAt).toBe(deadline);
      });
    }
  }

  test("앞의 작성이 끝을 확인하지 못한 채 자리를 쥐면 뒤의 진단은 배정되지 않고 기다리다, 거두면 닫히고 입력이 만료되면 자리가 비어도 배정되지 않는다", async () => {
    for (const end of ["거둠", "만료"] as const) {
      const w = world();
      const on = policyOf(true);
      w.ask("code_author");
      await w.beat(on);
      await w.beat(on);
      const owner = w.ask("diagnosis", w.input("admin", NOW + 60 * MINUTE));
      must(w.ledger.markLost(w.time.at));
      w.time.at += 30 * MINUTE;
      const picks = async () => (await w.beat(on)).requests.map((row) => (row.outcome === "skipped" ? row.pick : row.outcome));
      expect([end, await picks(), w.states()]).toEqual([end, [{ kind: "refused", reason: "prior_run_end_unconfirmed" }], [["code_author", "unknown_running"]]]);
      if (end === "거둠") {
        const waiting = w.ledger.listWaitingToolRequests();
        if (!waiting.known) throw new Error("대기");
        expect(w.ledger.cancelToolRequest({ owner, ref: waiting.value[0]!.ref, sessionId: "session-1", callId: id(), now: w.time.at })).toEqual({ ok: true, phase: "not_started" });
        expect(w.waiting()).toEqual([]);
        continue;
      }
      w.time.at += 30 * MINUTE;
      must(w.ledger.closeRunByOperator({ runId: w.runs()[0]!.runId, checkedBy: "pod_replaced", podName: "worker-0", podStartedAt: w.time.at - MINUTE, now: w.time.at }));
      expect([await picks(), w.states(), w.waiting()]).toEqual([[{ kind: "refused", reason: "input_expired" }], [["code_author", "not_started"]], ["diagnosis"]]);
    }
  });

  test("진단끼리는 기다리게 하지 않는다: 함께 배정하고, 앞의 진단이 정리 전이어도 배정한다", async () => {
    const w = world();
    const on = policyOf(true);
    w.ask("diagnosis");
    w.ask("diagnosis");
    await w.beat(on);
    expect(w.states()).toEqual([["diagnosis", "queued"], ["diagnosis", "queued"]]);
    await w.beat(on);
    w.stop("diagnosis", "failed_stopped");
    w.ask("diagnosis");
    await w.beat(on);
    expect(w.states()).toEqual([["diagnosis", "failed_stopped"], ["diagnosis", "queued"], ["diagnosis", "queued"]]);
  });

  test("앞 진단의 정리마다 새 경보의 진단이 들어와도 먼저 기다린 작성이 다음에 시작한다. 맡길 수 없는 작성과 끈 감독의 작성은 진단을 막지 않는다", async () => {
    const cases = [
      { name: "맡길 수 있음", on: true, withheld: false, held: ["code_author", "diagnosis"], order: ["diagnosis", "code_author", "diagnosis", "diagnosis"] },
      { name: "맡기지 않을 실행기", on: true, withheld: true, held: ["code_author", "diagnosis"], order: ["diagnosis", "diagnosis", "diagnosis", "diagnosis"] },
      { name: "끈 감독", on: false, withheld: false, held: ["code_author"], order: ["diagnosis", "diagnosis", "diagnosis", "diagnosis"] },
    ];
    for (const { name, on, withheld, held, order } of cases) {
      const w = world();
      const policy = policyOf(on);
      const running = () => w.runs().find((run) => run.state === "preparing")?.role as Name;
      if (withheld) w.withheld.push(executorOf("code_author"));
      w.ask("code_author", w.ask("diagnosis"));
      await w.beat(policy);
      await w.beat(policy);
      const started = [running()];
      const waiting: string[][] = [];
      for (let round = 0; round < 3; round += 1) {
        const clean = w.stop(running(), "ready_result");
        w.ask("diagnosis", w.input("alert"));
        await w.beat(policy);
        waiting.push(w.waiting());
        clean();
        await w.beat(policy);
        await w.beat(policy);
        started.push(running());
      }
      expect([name, waiting[0], started] as unknown[]).toEqual([name, held, order]);
    }
  });

  test("경보의 진단이 앞서 대기하면 뒤의 관리자 작성도 배정하지 않는다: 시작 차례는 관리자가 먼저라 함께 대기하면 작성이 앞지른다", async () => {
    const w = world();
    const on = policyOf(true);
    w.ask("diagnosis", w.input("alert"));
    w.ask("code_author");
    await w.beat(on);
    await w.beat(on);
    expect([w.states(), w.waiting()]).toEqual([[["diagnosis", "preparing"]], ["code_author"]]);
  });

  test("시작할 수 없는 작성 대기 줄은 앞 실행으로 치지 않는다: 입력이 취소됨, 기한이 지남", async () => {
    const stuck: [string, (w: ReturnType<typeof world>, owner: string) => void][] = [
      ["취소", (w, owner) => void must(w.ledger.cancelInput(owner, w.time.at))],
      ["기한", (w) => void (w.time.at += AUTHOR_MS)],
    ];
    for (const [name, stop] of stuck) {
      const w = world();
      const on = policyOf(true);
      const owner = w.ask("code_author");
      await w.beat(on);
      // 실행기를 맡기지 않는 동안 줄은 대기로 남고, 시작할 수 있는 동안은 진단도 기다린다.
      w.withheld.push(executorOf("code_author"));
      w.ask("diagnosis");
      await w.beat(on);
      expect([name, w.states(), w.waiting()]).toEqual([name, [["code_author", "queued"]], ["diagnosis"]]);
      stop(w, owner);
      await w.beat(on);
      expect([name, w.states()]).toEqual([name, [["code_author", "queued"], ["diagnosis", "queued"]]]);
    }
  });

  test("배정 직전의 다시 읽기가 모름이면 배정하지 않는다", async () => {
    const w = world();
    w.ask("diagnosis");
    let reads = 0;
    w.wrap({ queueView: () => ((reads += 1) === 1 ? w.ledger.queueView() : ({ known: false } as never)) });
    const { requests } = await w.beat(policyOf(true));
    expect(requests.map((row) => (row.outcome === "skipped" ? row.pick : row.outcome))).toEqual([{ kind: "held", reason: "evidence_missing", missing: ["prior_run_end_unconfirmed"] }]);
    expect(w.states()).toEqual([]);
  });
});

describe("작성을 끈 감독이 되살린 작성 대기 줄", () => {
  // 켠 감독이 배정만 하고 시작을 적기 전에 멈춘 장부.
  const assigned = async (role: Name = "code_author") => {
    const w = world();
    w.ask(role);
    await w.beat(policyOf(true));
    expect(w.states()).toEqual([[role, "queued"]]);
    return w;
  };

  test("설정을 껐거나 지정된 실행기의 활성 등록이 빠졌으면 시작을 적지 않고 닫고, 진단은 배정되고 시작한다", async () => {
    for (const [name, off] of [["설정", policyOf(false)], ["등록", policyOf(true, ["diagnosis"])]] as const) {
      const w = await assigned();
      const { runId } = w.runs()[0]!;
      w.ask("diagnosis");
      const { starts } = await w.beat(off);
      expect([name, starts]).toEqual([name, [{ runId, outcome: "author_off", closed: true }]]);
      expect(w.called).not.toContain("startRun");
      await w.beat(off);
      expect([name, w.states()]).toEqual([name, [["code_author", "not_started"], ["diagnosis", "preparing"]]]);
    }
  });

  test("예산이 진단만의 한도를 넘어 시작 후보가 되지 못하는 줄도 닫는다", async () => {
    const w = world();
    w.ask("code_author");
    const on = policyOf(true);
    await w.beat({ ...on, plans: on.plans.map((plan) => (plan.role === "code_author" ? { ...plan, budgetLeft: 250_000 } : plan)) });
    await w.beat(policyOf(false));
    expect(w.states()).toEqual([["code_author", "not_started"]]);
  });

  test("켜진 감독은 닫지 않고 시작하고, 이미 시작을 적은 작성은 꺼도 그대로 둔다", async () => {
    const w = await assigned();
    await w.beat(policyOf(true));
    expect(w.states()).toEqual([["code_author", "preparing"]]);
    await w.beat(policyOf(false));
    expect(w.states()).toEqual([["code_author", "preparing"]]);
  });

  test("끄기 전에 시작한 작성이 끝났지만 정리 전이면 진단은 기다리고, 장부를 더 읽지 않는다", async () => {
    for (const state of ENDED) {
      const w = await assigned();
      await w.beat(policyOf(true));
      const clean = w.stop("code_author", state);
      w.ask("diagnosis");
      await w.beat(policyOf(false));
      expect([w.states(), w.waiting(), w.called]).toEqual([[["code_author", state]], ["diagnosis"], READS]);
      clean();
      await w.beat(policyOf(false));
      await w.beat(policyOf(false));
      expect(w.states()).toEqual([["code_author", "finalized"], ["diagnosis", "preparing"]]);
    }
  });

  test("닫기를 적지 못하면 시작하지 않고 다음 박자가 다시 닫는다", async () => {
    const w = await assigned();
    w.wrap({ recordStopInstruction: () => ({ ok: false, reason: "ledger_unwritable" }) as never });
    expect((await w.beat(policyOf(false))).starts).toMatchObject([{ outcome: "author_off", closed: false }]);
    expect(w.states()).toEqual([["code_author", "queued"]]);
    w.wrap({});
    await w.beat(policyOf(false));
    expect(w.states()).toEqual([["code_author", "not_started"]]);
  });

  test("진단의 대기 줄은 실행기의 등록이 빠져도 붙어 있으면 시작을 적는다", async () => {
    const w = await assigned("diagnosis");
    await w.beat(policyOf(false, []));
    expect(w.states()).toEqual([["diagnosis", "preparing"]]);
  });
});

test("작성을 켠 적 없는 감독은 대기한 진단 둘을 한 박자에 배정하고, 장부를 부르는 차례에 더하는 것이 없다", async () => {
  const w = world();
  w.ask("diagnosis");
  w.ask("diagnosis");
  await w.beat(policyOf(false));
  expect(w.called).toEqual([...READS, "assignToolRequest", "assignToolRequest"]);
  await w.beat(policyOf(false));
  expect(w.called).toEqual([...READS, "startRun", "markStartDispatch"]);
  expect(w.states()).toEqual([["diagnosis", "preparing"], ["diagnosis", "queued"]]);
});

describe("배정된 뒤 지정 실행기가 끊긴 대기 줄", () => {
  const cut = async (role: Name, behind: Name) => {
    const w = world();
    const owner = w.ask(role);
    await w.beat(policyOf(true));
    const { runId, deadlineAt } = w.runs()[0]!;
    w.attached.delete(role);
    w.ask(behind);
    const { starts } = await w.beat(policyOf(true));
    expect(w.called.filter((name) => name === "startRun" || name === "markStartDispatch")).toEqual([]);
    return { w, owner, runId, deadlineAt, starts };
  };

  test("진단: 시작을 적지 않고 대기로 두고, 다시 붙으면 같은 실행이 시작한다", async () => {
    const { w, runId, starts } = await cut("diagnosis", "code_author");
    expect(starts).toEqual([{ runId, outcome: "withheld", reason: "not_attached", executorId: executorOf("diagnosis") }]);
    expect([w.states(), w.waiting()]).toEqual([[["diagnosis", "queued"]], ["code_author"]]);
    w.attached.add("diagnosis");
    expect((await w.beat(policyOf(true))).starts).toMatchObject([{ runId, outcome: "sent" }]);
    expect([w.states(), w.waiting()]).toEqual([[["diagnosis", "preparing"]], ["code_author"]]);
  });

  test("진단: 끝내 붙지 않으면 제 기한까지만 뒤의 작성을 붙들고, 기한이 지난 줄은 다시 붙어도 시작하지 않는다", async () => {
    const { w, deadlineAt } = await cut("diagnosis", "code_author");
    w.time.at = deadlineAt - 2;
    await w.beat(policyOf(true));
    expect([w.states(), w.waiting()]).toEqual([[["diagnosis", "queued"]], ["code_author"]]);
    w.attached.add("diagnosis");
    await w.beat(policyOf(true));
    await w.beat(policyOf(true));
    expect([w.states(), w.waiting()]).toEqual([[["diagnosis", "queued"], ["code_author", "preparing"]], []]);
  });

  test("작성: 시작을 적지 않고 닫고, 뒤의 진단이 그 박자에 배정돼 다음 박자에 제 기한을 모두 갖고 시작한다", async () => {
    const { w, runId, starts } = await cut("code_author", "diagnosis");
    const assignedAt = w.time.at;
    expect(starts).toEqual([{ runId, outcome: "executor_absent", closed: true }]);
    expect([w.states(), w.waiting()]).toEqual([[["code_author", "not_started"], ["diagnosis", "queued"]], []]);
    expect(w.runs()[1]!.deadlineAt - assignedAt).toBe(DIAGNOSIS_MS);
    await w.beat(policyOf(true));
    expect(w.states()).toEqual([["code_author", "not_started"], ["diagnosis", "preparing"]]);
  });

  test("작성: 닫힌 뒤 다시 붙고 같은 부탁을 다시 불러도 새 실행이 생기지 않는다", async () => {
    const { w, owner } = await cut("code_author", "diagnosis");
    w.attached.add("code_author");
    w.ask("code_author", owner);
    await w.beat(policyOf(true));
    expect([w.states(), w.waiting()]).toEqual([[["code_author", "not_started"], ["diagnosis", "preparing"]], []]);
  });
});

describe("배정된 대기 줄의 시작을 실을 수 없는 때", () => {
  // 배정만 된 실행 하나와 뒤의 부탁 하나. 박자는 시각을 1ms 옮긴 뒤 돈다.
  const queued = async (role: Name, behind: Name) => {
    const w = world();
    w.ask(role);
    await w.beat(policyOf(true));
    w.ask(behind);
    const { runId, deadlineAt } = w.runs()[0]!;
    const beatAt = (left: number) => {
      w.time.at = deadlineAt - left - 1;
      return w.beat(policyOf(true));
    };
    return { w, runId, beatAt };
  };
  const wrote = (w: ReturnType<typeof world>) => w.called.includes("markStartDispatch") || w.runs().some((run) => run.state === "preparing");

  test("진단: 기한까지 11,000ms면 시작하고, 10,999ms면 시작을 적지 않고 대기로 두며 기한 뒤에 뒤의 작성이 배정돼 시작한다", async () => {
    const enough = await queued("diagnosis", "code_author");
    expect((await enough.beatAt(11_000)).starts).toMatchObject([{ runId: enough.runId, outcome: "sent" }]);

    const { w, runId, beatAt } = await queued("diagnosis", "code_author");
    expect((await beatAt(10_999)).starts).toEqual([{ runId, outcome: "withheld", reason: "deadline_too_close", executorId: executorOf("diagnosis") }]);
    expect([wrote(w), w.states(), w.waiting()]).toEqual([false, [["diagnosis", "queued"]], ["code_author"]]);
    await beatAt(0);
    await w.beat(policyOf(true));
    expect(w.states()).toEqual([["diagnosis", "queued"], ["code_author", "preparing"]]);
  });

  test("진단: 박자의 시각으로는 여유가 있어도 시작을 적는 장부의 시각으로 모자라면 적지 않는다", async () => {
    const { w, runId, beatAt } = await queued("diagnosis", "code_author");
    w.wrap({
      startRun: (input) => {
        w.time.at += 1;
        return w.ledger.startRun(input);
      },
    });
    expect((await beatAt(11_000)).starts).toMatchObject([{ runId, outcome: "withheld", reason: "deadline_too_close" }]);
    expect(wrote(w)).toBe(false);
  });

  test("진단: 다른 프로필로 다시 붙으면 시작을 적지 않고, 맞는 프로필로 돌아오면 같은 실행 하나가 시작한다", async () => {
    const { w, runId } = await queued("diagnosis", "code_author");
    w.profiles.set("diagnosis", "profile-2");
    expect((await w.beat(policyOf(true))).starts).toEqual([{ runId, outcome: "withheld", reason: "profile_mismatch", executorId: executorOf("diagnosis") }]);
    expect([wrote(w), w.states()]).toEqual([false, [["diagnosis", "queued"]]]);
    w.profiles.delete("diagnosis");
    expect((await w.beat(policyOf(true))).starts).toMatchObject([{ runId, outcome: "sent" }]);
    expect([w.states(), w.waiting()]).toEqual([[["diagnosis", "preparing"]], ["code_author"]]);
  });

  test("작성: 송신 여유가 모자라거나 다른 프로필로 다시 붙으면 시작을 적지 않고 닫고, 뒤의 진단이 그 박자에 배정돼 다음 박자에 시작한다", async () => {
    for (const outcome of ["deadline_too_close", "profile_mismatch"] as const) {
      const { w, runId, beatAt } = await queued("code_author", "diagnosis");
      if (outcome === "profile_mismatch") w.profiles.set("code_author", "profile-2");
      const { starts } = await beatAt(outcome === "deadline_too_close" ? 10_999 : 20 * MINUTE);
      expect(starts).toEqual([{ runId, outcome, closed: true }]);
      expect([outcome, wrote(w), w.states()]).toEqual([outcome, false, [["code_author", "not_started"], ["diagnosis", "queued"]]]);
      await w.beat(policyOf(true));
      expect(w.states()).toEqual([["code_author", "not_started"], ["diagnosis", "preparing"]]);
    }
  });
});
