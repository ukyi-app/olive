// 감독 관리 통로의 실행 목록(runs): 답의 칸, 끝난 까닭 다섯, 상한과 잘림, 읽기 실패와 복원 전의 답, 장부의 글이 답에 실리지 않는 것.
// 실행은 실제 임시 장부의 쓰기로 끝까지 옮긴다. ID·시각·이름은 이 시험이 지어낸 값이다. 운영값이 아니다.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ROLES } from "../../../src/contract/v1/index.ts";
import { type AdmitRunInput, type Ledger, openLedger, type RunPeek } from "../../../src/ledger/index.ts";
import { TERMINAL } from "../../../src/ledger/states.ts";
import { exitFor, requestOf, USAGE } from "../../../src/supervisor/admin/client.ts";
import { answerLine, createAdminHandlers } from "../../../src/supervisor/admin/commands.ts";
import { ADMIN_LIMITS, encodeReply, encodeRequest, ENDED_STATES, parseReply, RUN_END_REASONS, RUN_ROLES, type RunLine, type Runs, RUNS_SCHEMA } from "../../../src/supervisor/admin/protocol.ts";
import type { ReleasePorts } from "../../../src/supervisor/admin/release.ts";
import { fitRuns, reasonOf, RUNS_LIMITS } from "../../../src/supervisor/admin/runs.ts";
import type { AdminSources } from "../../../src/supervisor/admin/status.ts";
import { beginSession, digest, id, must, NOW, open, ready, SESSION_EXECUTOR, startedWorker, tempPath, WORKER_EXECUTOR, worker } from "../../ledger/helpers.ts";
import { world } from "../runtime/boot-world.ts";

const POD = "worker-diagnosis-5e6f-a7b8";
const bytes = (text: string) => new TextEncoder().encode(text).length;
type Started = ReturnType<typeof startedWorker>;

function ask(ledger: Ledger, restored = true): string {
  const sources: AdminSources = { progress: () => ({ restored, alive: true, granted: false }), view: (cap) => ledger.peekStatus(cap, null), now: () => ({ state: "ok", at: NOW }) };
  const ports = { ledger: { peekRuns: (limits: Parameters<Ledger["peekRuns"]>[0]) => ledger.peekRuns(limits) }, gate: () => "open", note: () => {} } as unknown as ReleasePorts;
  const line = answerLine('{"command":"runs"}', createAdminHandlers(sources, null, ports));
  expect(line.endsWith("\n")).toBe(true);
  expect(bytes(line)).toBeLessThanOrEqual(ADMIN_LIMITS.replyMaxBytes);
  return line.slice(0, -1);
}

function runsOf(ledger: Ledger): Runs {
  const reply = parseReply(ask(ledger));
  if (reply?.kind !== "runs") throw new Error(`runs가 아님: ${JSON.stringify(reply)}`);
  return reply.runs;
}

function running(ledger: Ledger, over: Partial<AdmitRunInput> = {}): Started {
  const s = startedWorker(ledger, over);
  must(ledger.applyReceipt({ action: "receipt_accepted", receiptId: id(), runId: s.runId, instructionRequestId: s.requestId, instruction: "task_start", bodyDigest: digest("accepted"), now: NOW }, s.from));
  must(ledger.applyReceipt({ action: "receipt_started", receiptId: id(), runId: s.runId, instructionRequestId: s.requestId, bodyDigest: digest("started"), now: NOW }, s.from));
  return s;
}

type Exit = "completed" | "cancelled" | "deadline" | "failed";
const stop = (ledger: Ledger, s: Started, exit: Exit, now: number) =>
  must(ledger.applyReceipt({ action: "receipt_stopped", receiptId: id(), runId: s.runId, exit, bodyDigest: digest(`stopped:${exit}`), now }, s.from));

function clean(ledger: Ledger, s: Started, now: number): void {
  const requestId = id();
  must(ledger.recordFinalizeInstruction({ runId: s.runId, requestId, stopGeneration: 0, now }));
  must(ledger.applyReceipt({ action: "receipt_cleaned", receiptId: id(), runId: s.runId, instructionRequestId: requestId, bodyDigest: digest("cleaned"), now }, s.from));
}

// 결과를 남기고 끝난 실행.
function completed(ledger: Ledger, at: number, over: Partial<AdmitRunInput> = {}, storedRef = `results/${id()}`): string {
  const s = running(ledger, over);
  stop(ledger, s, "completed", at);
  const reportId = id();
  must(ledger.recordReport({ reportId, action: "report_result", runId: s.runId, bodyDigest: digest("report"), storedRef, resultDigest: digest("result"), signal: null, now: at }, s.from));
  must(ledger.markResult({ runId: s.runId, resultDigest: digest("result"), reportId, now: at }));
  clean(ledger, s, at);
  return s.runId;
}

// 결과 없이 끝난 실행. reason을 주면 그 사유의 취소 지시를 먼저 적는다(null은 사유 없는 옛 지시).
function ended(ledger: Ledger, exit: Exit, at: number, reason?: "requested" | "deadline" | null): string {
  const s = running(ledger);
  if (reason !== undefined) must(ledger.recordStopInstruction({ runId: s.runId, requestId: id(), action: "task_cancel", stopGeneration: 0, now: at, ...(reason === null ? {} : { reason }) }));
  stop(ledger, s, exit, at);
  if (exit === "completed") must(ledger.markResult({ runId: s.runId, resultDigest: null, now: at }));
  clean(ledger, s, at);
  return s.runId;
}

const input = (ledger: Ledger, ref = `inbox/${id()}`): string => {
  const requestId = id();
  must(ledger.enqueueInput({ requestId, source: "admin-dm", sourceRef: { ref, expiresAt: NOW + 3_600_000 }, receivedAt: NOW }));
  return requestId;
};
const queued = (ledger: Ledger, over: Partial<AdmitRunInput> = {}): string => must(ledger.admitRun(worker(over))).run.runId;
const closeQueued = (ledger: Ledger, runId: string, now: number) => must(ledger.recordStopInstruction({ runId, requestId: id(), action: "task_cancel", stopGeneration: 0, now, reason: "requested" }));
const reasons = (runs: Runs): Record<string, string | null> => Object.fromEntries(runs.runs.map((run) => [run.runId, run.reason]));

describe("말의 꼴", () => {
  const line = (over: Partial<RunLine> = {}): RunLine => ({ runId: id(), role: "diagnosis", executorId: WORKER_EXECUTOR, state: "running", changedAt: NOW, reason: null, ...over });

  test("종류와 끝난 상태의 이름은 계약의 역할, 장부의 끝난 상태와 같다", () => {
    expect([...RUN_ROLES]).toEqual(["session", ...ROLES]);
    expect<readonly string[]>(ENDED_STATES).toEqual(TERMINAL);
    expect([...RUN_END_REASONS]).toEqual(["completed", "cancelled", "deadline", "failed", "unknown"]);
  });

  test("요청은 칸이 없고, 답은 진입점이 stdout 한 줄로 낸다. 복원 전은 3, 다른 명령의 답은 1이다", () => {
    expect(requestOf(["runs"])).toEqual({ command: "runs" });
    expect(requestOf(["runs", "x"])).toBeNull();
    expect(encodeRequest({ command: "runs" })).toBe('{"command":"runs"}\n');
    expect(USAGE.stderr).toContain(" | runs | ");
    const runs: Runs = { runs: [line(), line({ state: "finalized", reason: "completed" })], truncated: false };
    expect(parseReply(encodeReply({ kind: "runs", runs }).slice(0, -1))).toEqual({ kind: "runs", runs });
    expect(exitFor({ kind: "reply", reply: { kind: "runs", runs } }, "runs")).toEqual({ code: 0, stdout: `${JSON.stringify({ schema: RUNS_SCHEMA, ...runs })}\n`, stderr: "" });
    expect(exitFor({ kind: "reply", reply: { kind: "unknown", reason: "restore_not_done" } }, "runs")).toMatchObject({ code: 3, stdout: "" });
    expect(exitFor({ kind: "reply", reply: { kind: "runs", runs } }, "holds")).toMatchObject({ code: 1, stdout: "" });
    expect(exitFor({ kind: "reply", reply: { kind: "holds", holds: { slotFree: true, runs: [], slotHolds: [], truncated: false } } }, "runs")).toMatchObject({ code: 1, stdout: "" });
  });

  test("칸이 하나라도 더 있거나 이름이 다르면 받지 않는다. 까닭은 끝난 줄에만, 끝난 줄에는 반드시 있다", () => {
    const good = encodeReply({ kind: "runs", runs: { runs: [line()], truncated: false } }).slice(0, -1);
    expect(parseReply(good)).not.toBeNull();
    for (const [from, to] of [
      ['"reason":null', '"reason":null,"note":"x"'],
      ['"truncated":false', '"truncated":false,"text":"x"'],
      ['"role":"diagnosis"', '"role":"someone"'],
      ['"reason":null', '"reason":"failed"'],
      ['"state":"running"', '"state":"finalized"'],
      ['"state":"running"', '"state":"lost"'],
      [`"executorId":"${WORKER_EXECUTOR}"`, '"executorId":"a b"'],
      [`"changedAt":${NOW}`, '"changedAt":0'],
      [RUNS_SCHEMA, "olive-runs/v2"],
    ] as const) {
      expect(good.includes(from), from).toBe(true);
      expect(parseReply(good.replace(from, to)), to).toBeNull();
    }
  });
});

describe("실제 장부", () => {
  test("답의 칸은 정한 이름뿐이다. 자리를 쥔 것, 대기, 끝난 것의 차례이고 바뀐 시각은 그 상태가 된 장부 시각이다", () => {
    const ledger = ready(open(tempPath()));
    const done = completed(ledger, NOW + 5);
    const now = running(ledger);
    const waiting = queued(ledger, { now: NOW + 7 });
    const answer = JSON.parse(ask(ledger));
    expect(Object.keys(answer)).toEqual(["reply", "runs"]);
    expect(answer.runs).toEqual({
      schema: "olive-runs/v1",
      runs: [
        { runId: now.runId, role: "diagnosis", executorId: WORKER_EXECUTOR, state: "running", changedAt: NOW, reason: null },
        { runId: waiting, role: "diagnosis", executorId: WORKER_EXECUTOR, state: "queued", changedAt: NOW + 7, reason: null },
        { runId: done, role: "diagnosis", executorId: WORKER_EXECUTOR, state: "finalized", changedAt: NOW + 5, reason: "completed" },
      ],
      truncated: false,
    });
  });

  test("끝난 까닭 다섯: 확정된 결과는 완료, 취소와 기한과 실패는 확정 판정과 종료 영수증으로, 정할 수 없으면 모름이다", () => {
    const ledger = ready(open(tempPath()));
    const expected = {
      [completed(ledger, NOW + 1)]: "completed",
      [ended(ledger, "cancelled", NOW + 2, "requested")]: "cancelled",
      // 요청 취소가 적혔으면 결과 없이 정상 종료했어도 취소다(확정 판정과 같다).
      [ended(ledger, "completed", NOW + 3, "requested")]: "cancelled",
      [ended(ledger, "deadline", NOW + 4, "deadline")]: "deadline",
      [ended(ledger, "failed", NOW + 5)]: "failed",
      [ended(ledger, "completed", NOW + 6)]: "failed",
      // 사유 없는 취소 지시가 있으면 요청이었는지 모른다.
      [ended(ledger, "failed", NOW + 7, null)]: "unknown",
    };
    expect(reasons(runsOf(ledger))).toEqual(expected);
  });

  test("시작하지 않고 닫힌 실행: 입력이 취소됐으면 취소, 장부에 까닭이 없으면 모름이다. 관리자가 닫은 실행은 실패, 실행기가 받은 적 없는 실행은 모름이다", () => {
    const ledger = ready(open(tempPath()));
    const cancelled = input(ledger);
    const byInput = queued(ledger, { inputRequestId: cancelled });
    must(ledger.cancelInput(cancelled, NOW + 1));
    closeQueued(ledger, byInput, NOW + 2);
    // 닫힌 뒤에 온 취소는 그 실행이 닫힌 까닭이 아니다.
    const later = input(ledger);
    const closedFirst = queued(ledger, { inputRequestId: later });
    closeQueued(ledger, closedFirst, NOW + 2);
    must(ledger.cancelInput(later, NOW + 3));
    const noInput = queued(ledger);
    closeQueued(ledger, noInput, NOW + 4);
    const operator = running(ledger);
    must(ledger.markLostFor({ executorId: WORKER_EXECUTOR, now: NOW + 5 }));
    must(ledger.closeRunByOperator({ runId: operator.runId, checkedBy: "pod_replaced", podName: POD, podStartedAt: NOW + 60_000, now: NOW + 60_000 }));
    const unreceived = startedWorker(ledger);
    must(ledger.closeUnreceivedRun({ runId: unreceived.runId, runs: [], answeredAt: NOW + 30_000, receivedAt: NOW + 30_001, now: NOW + 60_001 }, { sender: WORKER_EXECUTOR }));
    const runs = runsOf(ledger);
    expect(runs.runs.every((run) => run.state === "not_started")).toBe(true);
    expect(reasons(runs)).toEqual({ [byInput]: "cancelled", [closedFirst]: "unknown", [noInput]: "unknown", [operator.runId]: "failed", [unreceived.runId]: "unknown" });
  });

  test("입력의 취소와 대기 닫기가 같은 밀리초면 어느 쪽을 먼저 적었든 까닭은 모름이고, 1밀리초라도 먼저 취소됐으면 취소다", () => {
    const ledger = ready(open(tempPath()));
    const pair = () => {
      const inputRequestId = input(ledger);
      return { inputRequestId, runId: queued(ledger, { inputRequestId }) };
    };
    const [closedFirst, cancelledFirst, before] = [pair(), pair(), pair()];
    closeQueued(ledger, closedFirst.runId, NOW + 1);
    must(ledger.cancelInput(closedFirst.inputRequestId, NOW + 1));
    must(ledger.cancelInput(cancelledFirst.inputRequestId, NOW + 1));
    closeQueued(ledger, cancelledFirst.runId, NOW + 1);
    must(ledger.cancelInput(before.inputRequestId, NOW));
    closeQueued(ledger, before.runId, NOW + 1);
    expect(reasons(runsOf(ledger))).toEqual({ [closedFirst.runId]: "unknown", [cancelledFirst.runId]: "unknown", [before.runId]: "cancelled" });
  });

  test("세션은 종류가 session이고, 끝나면 까닭은 모름이다", () => {
    const ledger = ready(open(tempPath()));
    const first = beginSession(ledger);
    expect(runsOf(ledger).runs).toEqual([{ runId: first.runId, role: "session", executorId: SESSION_EXECUTOR, state: "preparing", changedAt: NOW, reason: null }]);
    const second = beginSession(ledger, { previous: first, now: NOW + 9 });
    expect(runsOf(ledger).runs.map((run) => [run.runId, run.state, run.reason])).toEqual([
      [second.runId, "preparing", null],
      [first.runId, "finalized", "unknown"],
    ]);
  });

  test("끝난 것은 늦게 끝난 차례로 열까지다. 그보다 오래된 것이 빠져도 잘림이 아니다", () => {
    const ledger = ready(open(tempPath()));
    const all = Array.from({ length: RUNS_LIMITS.ended + 2 }, (_, i) => {
      const runId = queued(ledger);
      // 순번과 끝난 차례를 어긋나게 둔다.
      const at = NOW + 1 + ((i * 5) % (RUNS_LIMITS.ended + 2));
      closeQueued(ledger, runId, at);
      return { runId, at };
    });
    const expected = all.sort((a, b) => b.at - a.at).slice(0, 10);
    const runs = runsOf(ledger);
    expect(runs.runs.map((run) => run.runId)).toEqual(expected.map((run) => run.runId));
    expect(runs.truncated).toBe(false);
  });

  test("답이 상한을 넘으면 끝난 것의 오래된 것부터, 그다음 대기의 오래된 것부터 빼고 잘림이 참이다. 도는 것은 남는다", () => {
    const ledger = ready(open(tempPath()));
    for (let i = 0; i < 4; i += 1) closeQueued(ledger, queued(ledger), NOW + 1 + i);
    const live = running(ledger);
    const waiting: string[] = [];
    const add = (n: number) => {
      for (let i = 0; i < n; i += 1) waiting.push(queued(ledger));
    };
    add(19);
    const some = runsOf(ledger);
    expect(some.truncated).toBe(true);
    expect(some.runs.slice(0, 20).map((run) => run.runId)).toEqual([live.runId, ...waiting.toReversed()]);
    const kept = some.runs.slice(20).map((run) => run.changedAt);
    expect(kept.length).toBeGreaterThan(0);
    expect(kept).toEqual([NOW + 4, NOW + 3, NOW + 2].slice(0, kept.length));
    // 대기가 장부 읽기의 상한을 넘어도 도는 것이 맨 앞에 남고, 대기는 새 것부터 남는다.
    add(RUNS_LIMITS.open);
    const many = runsOf(ledger);
    expect(many.truncated).toBe(true);
    expect(many.runs.map((run) => run.runId)).toEqual([live.runId, ...waiting.toReversed().slice(0, many.runs.length - 1)]);
    expect(many.runs.length).toBeGreaterThan(10);
  });

  test("뺀 수가 최소이고, 장부 읽기가 상한에서 멈춘 것만으로도 잘림이다", () => {
    const lines = Array.from({ length: 30 }, (): RunLine => ({ runId: id(), role: "diagnosis", executorId: WORKER_EXECUTOR, state: "queued", changedAt: NOW, reason: null }));
    const fitted = fitRuns(lines, false);
    expect(fitted.truncated).toBe(true);
    const size = (n: number) => bytes(encodeReply({ kind: "runs", runs: { runs: lines.slice(0, n), truncated: true } }));
    expect(size(fitted.runs.length)).toBeLessThanOrEqual(ADMIN_LIMITS.replyMaxBytes);
    expect(size(fitted.runs.length + 1)).toBeGreaterThan(ADMIN_LIMITS.replyMaxBytes);
    expect(fitRuns(lines.slice(0, 2), false)).toEqual({ runs: lines.slice(0, 2), truncated: false });
    expect(fitRuns([], true)).toEqual({ runs: [], truncated: true });
  });

  test("장부에 심은 부탁·결과·계정의 글과 입력 ID, digest는 답에 0번이다", () => {
    const path = tempPath();
    const ledger = ready(open(path));
    const mark = "leakmark";
    const sourceRef = `${mark}-source/${id()}`;
    const owner = input(ledger, sourceRef);
    must(ledger.recordToolRequest({ ref: id(), owner, dedupeKey: `${mark}-ask`, role: "diagnosis", purpose: `${mark}_purpose`, sourceRef, inputDigest: digest("question"), sessionId: `${mark}-session`, callId: id(), now: NOW }));
    const over = (n: number): Partial<AdmitRunInput> => ({
      inputRequestId: owner,
      dedupeKey: `${mark}-key-${n}`,
      profileRevision: `${mark}-profile`,
      policyRevision: `${mark}-policy`,
      credential: { account: `${mark}-account`, method: "subscription", revision: `${mark}-revision`, digest: digest("credential") },
    });
    completed(ledger, NOW + 1, over(1), `${mark}-result/${id()}`);
    const operator = running(ledger, over(2));
    must(ledger.markLostFor({ executorId: WORKER_EXECUTOR, now: NOW + 2 }));
    must(ledger.closeRunByOperator({ runId: operator.runId, checkedBy: "pod_replaced", podName: `${mark}-pod-1`, podStartedAt: NOW + 60_000, now: NOW + 60_000 }));
    running(ledger, over(3));
    queued(ledger, over(4));
    const answer = ask(ledger);
    expect(runsOf(ledger).runs.length).toBe(4);
    for (const secret of [owner, digest("result"), digest("question"), digest("credential"), digest("input"), digest("snapshot")]) expect(answer).not.toContain(secret);
    expect(answer).not.toContain(mark);
    // 대조군: 심은 글은 장부 파일에 있다.
    const stored = readdirSync(dirname(path)).map((file) => readFileSync(join(dirname(path), file), "latin1")).join("");
    for (const planted of ["-source/", "_purpose", "-key-1", "-account", "-result/", "-pod-1"]) expect(stored, planted).toContain(`${mark}${planted}`);
  });

  test("읽기 실패는 그 조회만 모름(ledger_unreadable)이고 장부를 고장으로 표시하지 않으며 접수 허가를 버리지 않는다. 복원 전에는 장부를 읽지 않는다", () => {
    let armed = false;
    let reads = 0;
    const path = tempPath();
    open(path).close();
    const result = openLedger(path, { clock: () => NOW, mode: "reopen", faults: { at: (point: string) => {
      if (point !== "read") return;
      reads += 1;
      if (armed) throw Object.assign(new Error("disk I/O error LEAKMARK"), { code: "SQLITE_IOERR" });
    } } });
    if (!result.ok) throw new Error(result.reason);
    const ledger = result.ledger;
    try {
      running(ledger);
      expect(ledger.intakeOpen()).toBe(true);
      const before = reads;
      expect(ask(ledger, false)).toBe('{"reply":"unknown","reason":"restore_not_done"}');
      expect(reads).toBe(before);
      armed = true;
      expect(ask(ledger)).toBe('{"reply":"unknown","reason":"ledger_unreadable"}');
      armed = false;
      expect(ledger.health()).toEqual({ writable: true });
      expect(ledger.intakeOpen()).toBe(true);
      expect(runsOf(ledger).runs.length).toBe(1);
      // 대조군: 같은 고장을 고장 표시하는 읽기가 만나면 장부가 고장이 되고, 그 뒤의 조회는 알려진 값을 내지 않는다.
      armed = true;
      expect(ledger.listRuns().known).toBe(false);
      armed = false;
      expect(ledger.health().writable).toBe(false);
      expect(ask(ledger)).toBe('{"reply":"unknown","reason":"ledger_unreadable"}');
    } finally {
      ledger.close();
    }
  });
});

test("정한 이름 밖의 역할은 싣지 않고 모름(out_of_range)이다. 요청에 칸이 있으면 장부를 읽지 않고 거절한다", () => {
  const run: RunPeek = { runId: id(), kind: "worker", role: "LEAKMARK", executorId: WORKER_EXECUTOR, state: "queued", changedAt: NOW, hasResult: false, closedByOperator: false, cancelledInQueue: false, outcomeFacts: null };
  let reads = 0;
  const sources = { progress: () => ({ restored: true, alive: true, granted: false }) } as unknown as AdminSources;
  const ports = { ledger: { peekRuns: () => ((reads += 1), { known: true, value: { open: [run], ended: [], more: false } }) } } as unknown as ReleasePorts;
  const handlers = createAdminHandlers(sources, null, ports);
  expect(answerLine('{"command":"runs","runId":"x"}', handlers)).toBe('{"reply":"refused","reason":"malformed"}\n');
  expect(reads).toBe(0);
  expect(answerLine('{"command":"runs"}', handlers)).toBe('{"reply":"unknown","reason":"out_of_range"}\n');
  expect(answerLine('{"command":"runs"}', createAdminHandlers(sources))).toBe('{"reply":"refused","reason":"disabled"}\n');
  expect(reasonOf(run)).toBeNull();
});

test("실제 감독 조립: 5단계 전에는 restore_not_done이고, 뒤에는 도구 포트 없이 목록을 낸다", async () => {
  const w = world();
  const result = await w.boot();
  if (!result.ok) throw new Error(`기동하지 못했다: ${result.step} ${result.reason}`);
  const { running: supervisor } = result;
  const askRunning = () => answerLine('{"command":"runs"}', createAdminHandlers(supervisor.admin, supervisor.testJob, supervisor.release));
  const steps = () => w.events.filter((e) => e.event === "restore_step").map((e) => e.fields.step);
  const until = async (step: number) => {
    for (let i = 0; i < 20 && !steps().includes(step); i += 1) await w.time.advance(w.settings.timing.beatEveryMs);
    expect(steps()).toContain(step);
  };
  await until(4);
  expect(askRunning()).toBe('{"reply":"unknown","reason":"restore_not_done"}\n');
  await until(5);
  expect(askRunning()).toBe('{"reply":"runs","runs":{"schema":"olive-runs/v1","runs":[],"truncated":false}}\n');
  await supervisor.stop();
});
