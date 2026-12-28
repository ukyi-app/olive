// 모델의 실패를 계정 상태로 적는 부품(record.ts). 실제 장부와 실제 결과 읽기를 쓰고, 보관소의 디스크만 메모리로 바꾼다.
// 어떤 실패가 어떤 상태가 되는지의 기대값은 account-judge.md의 표에서 손으로 옮긴 것이다.
import { expect, test } from "bun:test";
import { type Result, resultDigest, type Role, STOP_FAILURE_ERRORS } from "../../../src/contract/v1/index.ts";
import { failureItem } from "../../../src/diagnosis/failure.ts";
import { ACCOUNT_SEATS, type AccountMethod, type Ledger } from "../../../src/ledger/index.ts";
import { fixedRegistry } from "../../../src/supervisor/accounts/registry.ts";
import { nextAccount } from "../../../src/supervisor/accounts/select.ts";
import { type AccountRecordNote, CALLS_MAX, createAccountRecorder, HELD_MAX, HOLD_MAX_MS, UNREAD_MAX_MS, WAITING_MAX } from "../../../src/supervisor/accounts/record.ts";
import type { ClockReading } from "../../../src/supervisor/runtime/shared-clock.ts";
import type { ToolCallFacts } from "../../../src/supervisor/dispatch/tool-calls.ts";
import { RESUMABLE_ERRORS } from "../../../src/session/turn-report.ts";
import { createStoreSweeps } from "../../../src/supervisor/runtime/store-sweeps.ts";
import { createFileResultBackend } from "../../../src/supervisor/scheduler/result-store-file.ts";
import { type ResultBackend, resultBody, storeResult } from "../../../src/supervisor/scheduler/result-store.ts";
import { digest, from, id, must, NOW, open, ready, session, tempDir, tempPath, worker } from "../../ledger/helpers.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const LATER = NOW + 5 * MINUTE;
const ACCOUNT = "acct-a";
const credential = (method: AccountMethod = "subscription") => ({ account: ACCOUNT, method, revision: "cred-1", digest: digest("cred-1") });
const failing = (cause: Parameters<typeof failureItem>[0]["cause"], opensAt: number | null = null): Result["items"] => [failureItem({ cause, opensAt })!];

function memoryBackend(): ResultBackend {
  const records = new Map<string, Uint8Array>();
  return {
    putNew: (key: string, bytes: Uint8Array) => (records.has(key) ? { status: "exists" } : (records.set(key, bytes), { status: "stored" })),
    read: (key: string) => (records.has(key) ? { status: "ok", bytes: records.get(key)! } : { status: "absent" }),
  } as unknown as ResultBackend;
}

// switching은 적힌 상태로 배정의 계정을 고르는 감독이다. path를 주면 앞의 감독이 쓰던 장부를 잇는다.
function world(faults: { at?: (point: string) => void } = {}, backend = memoryBackend(), { switching = false, path = tempPath() } = {}) {
  // ledger는 장부의 시계다. 시작 지시의 때가 된다.
  // due는 도구 호출이 끝난 뒤에도 답 글을 다시 내야 하는 실행이다.
  const time: { clock: ClockReading; callsOpen: boolean; due: string | null; ledger: number; mono: number } = { clock: { state: "ok", at: LATER }, callsOpen: false, due: null, ledger: NOW, mono: 5_000 };
  // 장부를 읽은 수와 계정 줄을 커밋하려 한 수.
  const used = { reads: 0, writes: 0 };
  const at = (point: string) => {
    if (point === "read") used.reads += 1;
    if (point.startsWith("account_")) used.writes += 1;
    faults.at?.(point);
  };
  const ledger = ready(open(path, { clock: () => time.ledger, faults: { at } }));
  const notes: AccountRecordNote[] = [];
  const overdue: { runId: string; waitedMs: number }[] = [];
  const recorder = createAccountRecorder({ ledger, backend, clock: { peek: () => time.clock }, monoNow: () => time.mono, onOverdue: (note) => void overdue.push(note), callsOpen: () => time.callsOpen, repliesDue: (runId) => time.callsOpen || time.due === runId, switching, log: (_event, fields) => void notes.push(fields) });
  return { ledger, backend, time, notes, overdue, recorder, used };
}
type World = ReturnType<typeof world>;

const view = (ledger: Ledger) => {
  const read = ledger.peekAccounts();
  if (!read.known) throw new Error(read.reason);
  return read.value;
};
const states = (ledger: Ledger) => view(ledger).states.map(({ account, method, block, cause, failedAt }) => ({ account, method, block, cause, failedAt }));
const refusals = (ledger: Ledger) => view(ledger).refusals.map(({ account, cause, block }) => ({ account, cause, block }));

const sessionRun = (ledger: Ledger, method: AccountMethod = "subscription") => must(ledger.admitRun(session({ credential: credential(method) }))).run.runId;

function said(w: World, receivedAt: number): string {
  const requestId = id();
  must(w.ledger.enqueueInput({ requestId, source: "admin-dm", sourceRef: { ref: `inbox/${requestId}`, expiresAt: NOW + 100 * HOUR }, receivedAt }));
  return requestId;
}

// 결과 보고와 결과 검사가 하는 차례 그대로 확정까지 올린 작업자 실행. storedAt은 결과를 받은 때다. receive는 받는 자리가 판정을 넘긴 것이다.
function settled(w: World, items: Result["items"], over: { role?: Role; claims?: Role; method?: AccountMethod; startedAt?: number; storedAt?: number; keep?: boolean; receive?: boolean; owner?: string } = {}): string {
  const { role = "diagnosis", claims = role, method = "subscription", startedAt = NOW, storedAt = startedAt, keep = true, receive = false, owner = said(w, NOW) } = over;
  const { run } = must(w.ledger.admitRun(worker({ role, executorId: `executor/${role}/0/store-a`, inputRequestId: owner, credential: credential(method), now: startedAt, deadlineAt: startedAt + HOUR })));
  const { runId } = run;
  const requestId = id();
  w.time.ledger = startedAt;
  must(w.ledger.startRun({ runId, requestId, stopGeneration: 0, now: startedAt }));
  must(w.ledger.applyReceipt({ action: "receipt_accepted", receiptId: id(), runId, instructionRequestId: requestId, instruction: "task_start", bodyDigest: digest("accepted"), now: NOW }, from(run)));
  must(w.ledger.applyReceipt({ action: "receipt_stopped", receiptId: id(), runId, exit: "completed", bodyDigest: digest("stopped"), now: NOW }, from(run)));
  const result: Result = { role: claims, outcome: "failed", summary: "모델이 답하지 못했다", items, refs: [] };
  if (receive) w.recorder.resultStored(runId, resultDigest(result), result);
  const stored = storeResult(keep ? w.backend : memoryBackend(), { runId, owner, digest: resultDigest(result), body: resultBody(result), now: storedAt });
  if (stored.status !== "stored") throw new Error(stored.status);
  const reportId = id();
  must(w.ledger.recordReport({ reportId, action: "report_result", runId, bodyDigest: digest("report"), storedRef: stored.ref, resultDigest: resultDigest(result), signal: null, now: storedAt }, from(run)));
  must(w.ledger.markResult({ runId, resultDigest: resultDigest(result), reportId, now: storedAt }));
  return runId;
}

test("확정된 진단의 한도는 결과를 받은 때의 실패로 적히고, 되풀이해도 줄이 같다", () => {
  const w = world();
  const runId = settled(w, failing("usage_limit_reached", NOW + 3 * HOUR));
  w.recorder.resultSettled(runId);
  expect([w.notes, states(w.ledger)]).toEqual([[], []]);
  w.recorder.tick();
  const row = { account: ACCOUNT, method: "subscription", block: { state: "limited", recheckAt: NOW + 3 * HOUR + MINUTE }, cause: "usage_limit_reached", failedAt: NOW };
  expect(states(w.ledger)).toEqual([row] as never);
  expect(w.notes).toEqual([{ runId, source: "result", outcome: "recorded", cause: "usage_limit_reached", reason: null }]);
  w.time.clock = { state: "ok", at: LATER + HOUR };
  w.recorder.resultSettled(runId);
  w.recorder.tick();
  expect(states(w.ledger)).toEqual([row] as never);
  expect(w.notes.at(-1)!.outcome).toBe("settled");
});

test("본체의 턴: 훅의 이름마다 정한 상태만 남고, 계정 탓이 아니거나 모르는 이름은 상태를 바꾸지 않는다", () => {
  const limited = { state: "limited", recheckAt: NOW + 30 * MINUTE };
  const waits = { state: "waiting", seat: "orchestrator", since: NOW };
  const expected: Record<(typeof STOP_FAILURE_ERRORS)[number], [cause: string, block: object | null]> = {
    rate_limit: ["rate_limit", limited],
    authentication_failed: ["subscription_auth_failed", { state: "locked" }],
    oauth_org_not_allowed: ["access_policy", waits],
    account_on_hold: ["access_policy", waits],
    billing_error: ["subscription_billing", waits],
    overloaded: ["service_error", null],
    server_error: ["service_error", null],
    invalid_request: ["request_error", null],
    model_not_found: ["request_error", null],
    max_output_tokens: ["request_error", null],
    cloud_credential_error: ["unrecognized", null],
    unknown: ["unrecognized", null],
  };
  for (const error of STOP_FAILURE_ERRORS) {
    const w = world();
    const runId = sessionRun(w.ledger);
    w.recorder.turnFailed({ runId, callId: id(), error, receivedAt: NOW });
    w.recorder.tick();
    const [cause, block] = expected[error];
    expect([error, w.notes]).toEqual([error, [{ runId, source: "turn", outcome: block === null ? "no_state" : "recorded", cause, reason: null }] as never]);
    expect([error, [...states(w.ledger), ...refusals(w.ledger)].map((row) => row.block)]).toEqual([error, (block === null ? [] : [block]) as never]);
  }
});

test("같은 호출이 다시 오면 받은 때가 달라도 하나로 보고, 다른 호출은 새 실패다", () => {
  const w = world();
  const runId = sessionRun(w.ledger);
  const callId = id();
  const turn = { runId, callId, error: "rate_limit", receivedAt: NOW } as const;
  w.recorder.turnFailed(turn);
  w.recorder.turnFailed({ ...turn, receivedAt: NOW + 1 });
  for (let i = 0; i < 3; i += 1) w.recorder.tick();
  w.recorder.turnFailed({ ...turn, receivedAt: NOW + 2 });
  w.recorder.tick();
  expect([w.notes.length, states(w.ledger).map((row) => row.failedAt)]).toEqual([1, [NOW]]);
  w.recorder.turnFailed({ ...turn, callId: id(), receivedAt: NOW + 3 });
  w.recorder.tick();
  expect([w.notes.length, states(w.ledger).map((row) => row.failedAt)]).toEqual([2, [NOW + 3]]);
});

test("자격이 account인 역할의 실행만 적는다. 나머지 역할은 결과가 진단이라고 주장해도 기록도 상태도 없다", () => {
  for (const seat of ACCOUNT_SEATS) {
    if (seat === "orchestrator") continue;
    const w = world();
    w.recorder.resultSettled(settled(w, failing("subscription_auth_failed"), { role: seat, claims: "diagnosis" }));
    w.recorder.tick();
    expect([seat, states(w.ledger).length, w.notes.length]).toEqual([seat, ...(seat === "diagnosis" ? [1, 1] : [0, 0])] as never);
  }
});

test("실패 항목이 없거나 정한 꼴이 아닌 결과는 기록도 상태도 남기지 않고, 계정 탓이 아닌 까닭은 상태 없이 이름만 남긴다", () => {
  const lock = failing("subscription_auth_failed")[0]!;
  for (const items of [[], [{ kind: "finding", text: lock.text }], [{ kind: "risk", text: `관찰: ${lock.text}` }], [{ kind: "risk", text: "모델 실패: brand_new -" }], [lock, lock]] as Result["items"][]) {
    const w = world();
    w.recorder.resultSettled(settled(w, items));
    w.recorder.tick();
    expect([items, w.notes, states(w.ledger)]).toEqual([items, [], []]);
  }
  const w = world();
  const runId = settled(w, failing("unclear_429"));
  w.recorder.resultSettled(runId);
  w.recorder.tick();
  expect([w.notes, states(w.ledger)]).toEqual([[{ runId, source: "result", outcome: "no_state", cause: "unclear_429", reason: null }], []]);
});

test("방식이 맞지 않는 실행에는 적지 않는다: 구독의 까닭을 실은 API 키 진단, API 키로 돈 세션", () => {
  const w = world();
  const diagnosis = settled(w, failing("subscription_auth_failed"), { method: "api_key" });
  const body = sessionRun(w.ledger, "api_key");
  w.recorder.resultSettled(diagnosis);
  w.recorder.turnFailed({ runId: body, callId: id(), error: "authentication_failed", receivedAt: NOW });
  w.recorder.tick();
  w.recorder.tick();
  expect(w.notes.map(({ runId, outcome, reason }) => [runId, outcome, reason])).toEqual([[diagnosis, "failed", "reference_mismatch"], [body, "no_state", null]]);
  expect(states(w.ledger)).toEqual([]);
});

test("읽지도 적지도 못하면 까닭 이름 한 줄만 남기고 던지지 않으며, 장부의 건강과 다음 신호는 그대로다", () => {
  const cases: readonly (readonly [string, string, (w: World, arm: (point: string) => void) => string])[] = [
    ["장부 쓰기", "ledger_unwritable", (w, arm) => (arm("account_failure:before_commit"), settled(w, failing("rate_limit")))],
    ["장부 읽기", "ledger_unread", (w, arm) => {
      const runId = settled(w, failing("rate_limit"));
      arm("read");
      return runId;
    }],
    ["없는 실행", "unknown_run", () => id()],
    ["보관소에 없는 결과", "result_absent", (w) => settled(w, failing("rate_limit"), { keep: false })],
  ];
  for (const [name, reason, prepare] of cases) {
    let armed: string | null = null;
    const w = world({ at: (point) => { if (point === armed) throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" }); } });
    const next = sessionRun(w.ledger);
    const runId = prepare(w, (point) => (armed = point));
    w.recorder.resultSettled(runId);
    w.recorder.tick();
    expect([name, w.notes.map((note) => [note.runId, note.outcome, note.reason])]).toEqual([name, [[runId, "failed", reason]]]);
    expect([name, w.ledger.health()]).toEqual([name, { writable: true }]);
    armed = null;
    w.recorder.turnFailed({ runId: next, callId: id(), error: "authentication_failed", receivedAt: NOW });
    w.recorder.tick();
    expect([name, w.notes.at(-1)!.outcome, states(w.ledger).map((row) => row.block)]).toEqual([name, "recorded", [{ state: "locked" }]]);
  }
});

test("장부나 기록이 던져도 tick은 던지지 않는다", () => {
  const thrower = () => {
    throw new Error("원문이 든 오류");
  };
  const notes: AccountRecordNote[] = [];
  const ports = { ledger: { peekAccountRun: thrower, peekAccounts: thrower, peekInputReceivedAt: thrower, accountReleases: thrower, recordAccountFailure: thrower, recordAccountSuccess: thrower }, backend: memoryBackend(), clock: { peek: () => ({ state: "ok", at: NOW }) as const }, monoNow: () => 0, onOverdue: thrower, callsOpen: () => false, repliesDue: () => false, switching: false };
  const runId = id();
  for (const log of [(_event: string, fields: AccountRecordNote) => void notes.push(fields), thrower]) {
    const recorder = createAccountRecorder({ ...ports, log });
    recorder.resultSettled(runId);
    recorder.tick();
  }
  expect(notes).toEqual([{ runId, source: "result", outcome: "failed", cause: null, reason: "threw" }]);
});

test("시계를 읽지 못하는 동안은 신호를 쥐고 있다가 읽히면 받은 때로 적는다. 앞날의 받은 때는 지금으로 적는다", () => {
  const w = world();
  const runId = sessionRun(w.ledger);
  w.time.clock = { state: "unavailable" };
  w.recorder.turnFailed({ runId, callId: id(), error: "rate_limit", receivedAt: NOW });
  w.recorder.tick();
  expect([w.notes, states(w.ledger)]).toEqual([[], []]);
  w.time.clock = { state: "ok", at: LATER };
  w.recorder.tick();
  expect(states(w.ledger).map((row) => row.failedAt)).toEqual([NOW]);
  w.recorder.turnFailed({ runId, callId: id(), error: "rate_limit", receivedAt: LATER + HOUR });
  w.recorder.tick();
  expect([w.notes.at(-1)!.outcome, states(w.ledger).map((row) => row.failedAt)]).toEqual(["recorded", [LATER]]);
});

test("끝나지 않은 도구 호출이 있으면 신호를 쥐고, 끝나면 다음 tick이 받은 때로 적는다", () => {
  const w = world();
  const runId = sessionRun(w.ledger);
  w.time.callsOpen = true;
  w.recorder.turnFailed({ runId, callId: id(), error: "rate_limit", receivedAt: NOW });
  for (let i = 0; i < 3; i += 1) w.recorder.tick();
  expect([w.notes, states(w.ledger)]).toEqual([[], []]);
  w.time.callsOpen = false;
  w.recorder.tick();
  expect([w.notes.map((note) => note.outcome), states(w.ledger).map((row) => row.failedAt)]).toEqual([["recorded"], [NOW]]);
});

test("도구 호출이 끝없이 이어져도 신호마다 처음 미룬 때부터 5분이면 한 주기에 하나씩 적고, 그 뒤에 온 신호는 다시 미룬다", () => {
  expect(HOLD_MAX_MS).toBe(5 * MINUTE);
  const w = world();
  const runs = Array.from({ length: 3 }, () => id());
  const tickAt = (at: number) => {
    w.time.clock = { state: "ok", at };
    w.recorder.tick();
    return w.notes.map((note) => note.runId);
  };
  w.time.callsOpen = true;
  w.recorder.resultSettled(runs[0]!);
  w.recorder.resultSettled(runs[1]!);
  expect(tickAt(LATER)).toEqual([]);
  expect(tickAt(LATER + 5 * MINUTE - 1)).toEqual([]);
  w.recorder.resultSettled(runs[2]!);
  expect(tickAt(LATER + 5 * MINUTE)).toEqual([runs[0]!]);
  expect(tickAt(LATER + 5 * MINUTE + 1)).toEqual([runs[0]!, runs[1]!]);
  expect(tickAt(LATER + 5 * MINUTE + 2)).toEqual([runs[0]!, runs[1]!]);
  expect(tickAt(LATER + 10 * MINUTE + 1)).toEqual([runs[0]!, runs[1]!]);
  expect(tickAt(LATER + 10 * MINUTE + 2)).toEqual(runs);
});

test("줄이 차면 새 신호를 버리고 한 줄씩 남기며, 한 번에 하나씩만 적는다. 오래된 호출은 잊는다", () => {
  const w = world();
  const runs = Array.from({ length: WAITING_MAX + 1 }, () => id());
  for (const runId of runs) w.recorder.resultSettled(runId);
  expect(w.notes).toEqual([{ runId: runs.at(-1)!, source: "result", outcome: "dropped", cause: null, reason: "too_many" }]);
  w.recorder.tick();
  expect(w.notes.slice(1).map((note) => note.runId)).toEqual([runs[0]!]);
  for (let i = 0; i < WAITING_MAX * 2; i += 1) w.recorder.tick();
  expect(w.notes).toHaveLength(WAITING_MAX + 1);

  const runId = sessionRun(w.ledger);
  const callIds = Array.from({ length: CALLS_MAX + 1 }, () => id());
  const again = (callId: string) => {
    const before = w.notes.length;
    w.recorder.turnFailed({ runId, callId, error: "unknown", receivedAt: NOW });
    w.recorder.tick();
    return w.notes.length - before;
  };
  for (const callId of callIds) expect(again(callId)).toBe(1);
  expect([again(callIds[1]!), again(callIds[0]!)]).toEqual([0, 1]);
});

const MEMO: Result["items"] = [{ kind: "finding", text: "관찰: 파드 하나가 다시 떴다" }];
const LIMITED = { state: "limited", recheckAt: NOW + 30 * MINUTE };
const limit = (w: World, failedAt = NOW) => must(w.ledger.recordAccountFailure({ runId: sessionRun(w.ledger), cause: "rate_limit", block: { state: "limited", recheckAt: NOW + 30 * MINUTE }, failedAt, now: failedAt }));
const blocks = (w: World) => states(w.ledger).map((row) => row.block);
// 본체의 모델이 그 말의 턴에서 도구를 불렀다.
async function called(w: World, runId: string, inputJobId: string | null, tool = "start_worker") {
  const handlers = w.recorder.watchModel({ [tool]: async () => ({ outcome: "ok" }) });
  await handlers[tool]!({ runId, inputJobId, session: { id: id(), generation: 1 }, callId: id(), receivedAt: LATER } satisfies ToolCallFacts, {}, 0, () => true);
}
// 계정에 적는 일이 쓴 장부의 읽기와 쓰기.
function spent(w: World, act: () => void) {
  const before = { ...w.used };
  act();
  return [w.used.reads - before.reads, w.used.writes - before.writes];
}

for (const receive of [true, false]) test(`한도 뒤에 시작한 진단이 끝까지 답하면 한도가 목록에서 사라지고, 한도와 같은 때나 그 앞에 시작한 진단의 늦은 결과는 지우지 못한다(${receive ? "받을 때 쥔 판정" : "결과 파일"})`, () => {
  for (const [startedAt, cleared] of [[NOW + 1, true], [NOW, false], [NOW - 1, false]] as const) {
    const w = world();
    limit(w);
    const runId = settled(w, MEMO, { startedAt, storedAt: NOW + 2 * MINUTE, receive, keep: !receive });
    w.recorder.resultSettled(runId);
    const [, writes] = spent(w, () => w.recorder.tick());
    expect([startedAt, blocks(w), writes]).toEqual([startedAt, [cleared ? null : LIMITED], cleared ? 1 : 0] as never);
    expect(w.notes).toEqual(cleared ? [{ runId, source: "result", outcome: "cleared", cause: null, reason: null }] : []);
  }
});

test("모델이 답했다는 근거가 없는 진단, 자기 계정으로 돌지 않는 역할, 다른 방식의 성공은 한도를 지우지 않는다", () => {
  const stopped: Result["items"][number] = { kind: "risk", text: "멈춘 까닭: 모델이 답하지 않았다." };
  const cases: readonly [Result["items"], Parameters<typeof settled>[2]?][] = [[[]], [[{ kind: "risk", text: "못 본 것: 로그" }]], [[...MEMO, stopped]], [MEMO, { role: "isolated_reader", claims: "diagnosis" }], [MEMO, { method: "api_key" }]];
  for (const [items, over] of cases) for (const receive of [true, false]) {
    const w = world();
    limit(w);
    w.recorder.resultSettled(settled(w, items, { startedAt: NOW + 1, receive, ...over }));
    expect([items, over, spent(w, () => w.recorder.tick())[1], blocks(w), w.notes]).toEqual([items, over, 0, [LIMITED], []] as never);
  }
});

test("본체: 한도 뒤에 받은 말의 턴에서 모델이 도구를 부르면 지우고, 한도와 같은 때나 그 앞에 받은 말, 지금보다 뒤에 받은 말, 모르는 말, 말 없는 호출은 지우지 못한다", async () => {
  for (const [name, receivedAt, cleared] of [["뒤", NOW + 1, true], ["같은 때", NOW, false], ["앞", NOW - 1, false], ["지금보다 뒤", LATER + 1, false], ["모르는 말", "unknown", false], ["말 없음", null, false]] as const) {
    const w = world();
    limit(w);
    const runId = sessionRun(w.ledger);
    await called(w, runId, typeof receivedAt === "number" ? said(w, receivedAt) : receivedAt === null ? null : id());
    const [, writes] = spent(w, () => w.recorder.tick());
    expect([name, blocks(w), writes]).toEqual([name, [cleared ? null : LIMITED], cleared ? 1 : 0] as never);
    expect(w.notes).toEqual(cleared ? [{ runId, source: "turn", outcome: "cleared", cause: null, reason: null }] : []);
  }
});

test("도구의 처리기를 싸도 받는 인자와 답이 그대로다", async () => {
  const w = world();
  const seen: unknown[] = [];
  const connected = () => true;
  const facts = { runId: id(), inputJobId: null, session: { id: id(), generation: 1 }, callId: id(), receivedAt: NOW };
  const answer = { outcome: "ok" };
  const wrapped = w.recorder.watchModel({ one: async (...given) => (seen.push(given), answer), two: async () => { throw new Error("처리기의 실패"); } });
  expect(Object.keys(wrapped)).toEqual(["one", "two"]);
  expect(await wrapped.one!(facts, { a: 1 }, 7, connected)).toBe(answer);
  expect(seen).toEqual([[facts, { a: 1 }, 7, connected]]);
  await expect(wrapped.two!(facts, {}, 0, connected)).rejects.toThrow("처리기의 실패");
});

test("관리자만 푸는 잠금과 역할의 대기는 성공이 와도 그대로이고 장부에 쓰지 않는다. 대기와 함께 걸린 한도만 지운다", async () => {
  for (const [error, block] of [["authentication_failed", { state: "locked" }], ["oauth_org_not_allowed", { state: "waiting", seat: "orchestrator", since: NOW }]] as const) for (const limited of [false, true]) {
    const w = world();
    if (limited) limit(w, NOW - 1);
    const runId = sessionRun(w.ledger);
    w.recorder.turnFailed({ runId, callId: id(), error, receivedAt: NOW });
    w.recorder.tick();
    await called(w, runId, said(w, NOW + 1));
    w.recorder.resultSettled(settled(w, MEMO, { startedAt: NOW + 1, receive: true }));
    const writes = spent(w, () => { w.recorder.tick(); w.recorder.tick(); })[1];
    const left = [...states(w.ledger), ...refusals(w.ledger)].map((row) => row.block).filter((each) => each !== null);
    expect([error, limited, left, writes]).toEqual([error, limited, [block], error === "oauth_org_not_allowed" && limited ? 1 : 0] as never);
  }
});

test("막힌 계정이 없으면 성공마다 장부를 한 번 읽을 뿐 쓰지 않고 기록도 없다", async () => {
  const w = world();
  const runId = sessionRun(w.ledger);
  for (let i = 0; i < 20; i += 1) {
    await called(w, runId, said(w, NOW + i));
    expect(spent(w, () => w.recorder.tick())).toEqual([1, 0]);
  }
  w.recorder.resultSettled(settled(w, MEMO, { startedAt: NOW + 1, receive: true }));
  expect(spent(w, () => w.recorder.tick())).toEqual([1, 0]);
  expect([w.notes, states(w.ledger)]).toEqual([[], []]);
});

test("한 세션의 성공은 줄에서 한 자리만 쓰고 뒤에 받은 말의 것이 남으며, 끝나지 않은 도구 호출이 있으면 실패처럼 미룬다", async () => {
  const w = world();
  limit(w);
  const runId = sessionRun(w.ledger);
  w.time.callsOpen = true;
  await called(w, runId, said(w, NOW - 1));
  await called(w, runId, said(w, NOW + 1));
  for (let i = 0; i < 3; i += 1) w.recorder.tick();
  expect([w.notes, blocks(w)]).toEqual([[], [LIMITED]] as never);
  w.time.callsOpen = false;
  w.recorder.tick();
  expect([w.notes.map((note) => note.outcome), blocks(w)]).toEqual([["cleared"], [null]]);
  expect(spent(w, () => w.recorder.tick())).toEqual([0, 0]);
});

test("성공이 줄에 먼저 서 있어도 그 앞의 실패를 먼저 적어, 이미 풀린 한도가 남지 않는다", async () => {
  const w = world();
  const runId = sessionRun(w.ledger);
  await called(w, runId, said(w, NOW + 1));
  w.recorder.turnFailed({ runId, callId: id(), error: "rate_limit", receivedAt: NOW });
  w.recorder.tick();
  expect(blocks(w)).toEqual([LIMITED] as never);
  w.recorder.tick();
  expect([blocks(w), w.notes.map((note) => note.outcome)]).toEqual([[null], ["recorded", "cleared"]]);
});

test("줄이 성공으로 차 있으면 실패가 성공 하나를 밀어내고, 실패로 차 있으면 새 성공을 버린다", async () => {
  const full = async (w: World) => { for (let i = 0; i < WAITING_MAX; i += 1) await called(w, id(), id()); };
  const w = world();
  await full(w);
  const runId = sessionRun(w.ledger);
  w.recorder.turnFailed({ runId, callId: id(), error: "rate_limit", receivedAt: NOW });
  expect(w.notes.map(({ source, outcome, reason }) => [source, outcome, reason])).toEqual([["turn", "dropped", "too_many"]]);
  expect(w.notes[0]!.runId).not.toBe(runId);
  w.recorder.tick();
  expect([w.notes.at(-1)!.outcome, blocks(w)]).toEqual(["recorded", [LIMITED]] as never);

  const f = world();
  const failures = Array.from({ length: WAITING_MAX }, () => id());
  for (const callId of failures) f.recorder.turnFailed({ runId: id(), callId, error: "rate_limit", receivedAt: NOW });
  const late = id();
  await called(f, late, id());
  expect(f.notes).toEqual([{ runId: late, source: "turn", outcome: "dropped", cause: null, reason: "too_many" }]);
});

test("적기를 미룬 사이에 원문 잊기가 결과 파일을 지워도, 받을 때 쥔 판정으로 실패가 적힌다", () => {
  const made = createFileResultBackend({ dir: tempDir(), maxRecordBytes: 32_768 });
  if (made.status !== "ok") throw new Error("보관소");
  for (const receive of [true, false]) {
    const w = world({}, made.backend);
    const [owner, ref] = [id(), `source-store/${id()}`];
    must(w.ledger.applyFrontDoorInput({ sender: "front-door", jobId: owner, requestDigest: digest(owner), stopGeneration: 0, source: "admin", sourceRef: { ref, digest: digest("source"), expiresAt: NOW + 100 * HOUR }, now: NOW }));
    const runId = settled(w, failing("usage_limit_reached"), { owner, receive });
    w.time.callsOpen = true;
    w.recorder.resultSettled(runId);
    w.recorder.tick();
    must(w.ledger.applyFrontDoorForget({ sender: "front-door", jobId: id(), requestDigest: digest("forget"), sourceRef: ref, now: NOW }));
    const sweeps = createStoreSweeps({ ledger: w.ledger, backend: made.backend, clock: { read: () => ({ state: "ok", at: LATER }) }, monoNow: () => 5_000, log: () => {} });
    for (let i = 0; i < 4; i += 1) sweeps.tick();
    const run = w.ledger.settledResult(runId);
    if (!run.known || run.value === null) throw new Error("확정된 결과");
    expect(made.backend.has(run.value.storedRef.replace("results/", "result/")).status).toBe("absent");
    w.time.callsOpen = false;
    w.recorder.tick();
    // 쥔 판정이 없으면(감독이 다시 떴다) 파일을 읽지 못한 까닭만 남는다.
    expect(w.notes).toEqual([{ runId, source: "result", outcome: receive ? "recorded" : "failed", cause: receive ? "usage_limit_reached" : null, reason: receive ? null : "result_absent" }]);
    expect(blocks(w)).toEqual((receive ? [LIMITED] : []) as never);
  }
});

test("쥔 판정의 지문이 확정된 결과와 다르면 결과 파일을 읽고, 쥔 수가 차면 성공부터 잊는다", () => {
  const w = world();
  const runId = settled(w, failing("rate_limit"));
  w.recorder.resultStored(runId, digest("다른 결과"), { role: "diagnosis", outcome: "completed", summary: "끝", items: failing("subscription_auth_failed"), refs: [] });
  w.recorder.resultSettled(runId);
  w.recorder.tick();
  expect(w.notes.map((note) => note.cause)).toEqual(["rate_limit"]);

  const f = world();
  const memo = (items: Result["items"]): Result => ({ role: "diagnosis", outcome: "completed", summary: "끝", items, refs: [] });
  const failed = settled(f, failing("rate_limit"), { keep: false, receive: true });
  for (let i = 0; i < HELD_MAX * 2; i += 1) f.recorder.resultStored(id(), digest(`${i}`), memo(MEMO));
  f.recorder.resultSettled(failed);
  f.recorder.tick();
  expect(f.notes.map((note) => [note.outcome, note.cause])).toEqual([["recorded", "rate_limit"]]);
});

test("성공을 적거나 읽다가 장부가 실패해도 까닭 한 줄만 남고 장부의 건강과 다음 신호는 그대로다", async () => {
  for (const [point, reason] of [["account_success:before_commit", "ledger_unwritable"], ["read", "ledger_unread"]] as const) {
    let armed = false;
    const w = world({ at: (at) => { if (armed && at === point) throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" }); } });
    limit(w);
    const runId = sessionRun(w.ledger);
    const input = said(w, NOW + 1);
    await called(w, runId, input);
    armed = true;
    w.recorder.tick();
    armed = false;
    expect(w.notes).toEqual([{ runId, source: "turn", outcome: "failed", cause: null, reason }]);
    expect([w.ledger.health(), blocks(w)]).toEqual([{ writable: true }, [LIMITED]] as never);
    await called(w, runId, input);
    w.recorder.tick();
    expect(blocks(w)).toEqual([null]);
  }
});

test("배정이 묻는 기다림: 확정된 실패만 기다리고, 기다리게 한 실패는 도구 호출이 끝나지 않아도 다음 차례에 적는다. 성공은 기다리지 않는다", () => {
  const w = world();
  w.time.callsOpen = true;
  expect(w.recorder.awaitFailures()).toBe(false);
  // 결과를 받았고 확정은 됐지만 박자의 끝(resultSettled)은 아직이다.
  const runId = settled(w, failing("usage_limit_reached", NOW + 3 * HOUR), { receive: true });
  expect(w.recorder.awaitFailures()).toBe(true);
  w.recorder.resultSettled(runId);
  w.recorder.tick();
  expect([w.notes.map((note) => note.outcome), w.recorder.awaitFailures()]).toEqual([["recorded"], false]);

  // 묻지 않았으면 앞과 같이 미룬다.
  w.recorder.turnFailed({ runId: sessionRun(w.ledger), callId: id(), error: "rate_limit", receivedAt: NOW });
  w.recorder.tick();
  expect(w.notes).toHaveLength(1);
  expect(w.recorder.awaitFailures()).toBe(true);
  w.recorder.tick();
  expect([w.notes.length, w.recorder.awaitFailures()]).toEqual([2, false]);
});

test("받았지만 확정되지 않은 실패는 배정을 기다리게 하지 않는다", () => {
  const w = world();
  const { run } = must(w.ledger.admitRun(worker({ credential: credential() })));
  const result: Result = { role: "diagnosis", outcome: "failed", summary: "모델이 답하지 못했다", items: failing("usage_limit_reached"), refs: [] };
  w.recorder.resultStored(run.runId, resultDigest(result), result);
  expect(w.recorder.awaitFailures()).toBe(false);
});

const sqliteFault = (armed: { point: string | null }, code = "SQLITE_IOERR") => ({ at: (point: string) => { if (point === armed.point) throw Object.assign(new Error("disk I/O error"), { code }); } });
// 켜고 끌 수 있는 읽기 고장. 실제 보관소의 입출력 오류가 내는 답이다.
function flaky(fault: { on: boolean }): ResultBackend {
  const inner = memoryBackend();
  return { ...inner, read: (key: string) => (fault.on ? { status: "unknown" } : inner.read(key)) } as unknown as ResultBackend;
}

test("배정을 정하는 감독은 잠깐 적지 못한 실패를 쥐고 적힐 때까지 배정을 기다리게 한다. 기록은 한 줄이고 실패의 때는 처음 그대로다", () => {
  for (const [name, reason] of [["account_failure:before_commit", "ledger_unwritable"], ["read", "ledger_unread"], ["file", "result_unknown"]] as const) {
    const armed: { point: string | null } = { point: null };
    const disk = { on: false };
    const w = world(sqliteFault(armed), flaky(disk), { switching: true });
    const runId = settled(w, failing("access_policy"), { receive: name !== "file" });
    w.recorder.resultSettled(runId);
    armed.point = name;
    disk.on = name === "file";
    for (let i = 0; i < 3; i += 1) {
      w.recorder.tick();
      expect([name, w.recorder.awaitFailures()]).toEqual([name, true]);
    }
    const cause = name === "account_failure:before_commit" ? "access_policy" : null;
    expect([name, w.notes]).toEqual([name, [{ runId, source: "result", outcome: "retrying", cause, reason }]]);
    armed.point = null;
    disk.on = false;
    w.time.clock = { state: "ok", at: LATER + 1 };
    w.recorder.tick();
    expect([name, refusals(w.ledger).map((row) => row.block), w.recorder.awaitFailures(), w.notes.length]).toEqual([name, [{ state: "waiting", seat: "diagnosis", since: NOW }], false, 2]);
  }
});

test("다시 적는 실패의 때는 첫 시도의 때를 넘지 않아, 그사이 관리자가 푼 잠금을 다시 걸지 않는다", () => {
  for (const point of ["account_failure:before_commit", "read"]) {
    const armed: { point: string | null } = { point: null };
    const w = world(sqliteFault(armed), memoryBackend(), { switching: true });
    // 받은 때가 앞날로 읽혀 지금으로 낮춰 적는 실패다.
    w.recorder.resultSettled(settled(w, failing("subscription_auth_failed"), { storedAt: LATER + HOUR, receive: true }));
    armed.point = point;
    w.recorder.tick();
    armed.point = null;
    must(w.ledger.recordAccountFailure({ runId: sessionRun(w.ledger), cause: "subscription_auth_failed", block: { state: "locked" }, failedAt: LATER, now: LATER }));
    must(w.ledger.releaseAccountLock({ account: ACCOUNT, method: "subscription", now: LATER + 1 }));
    w.time.clock = { state: "ok", at: LATER + 2 };
    w.recorder.tick();
    expect([point, w.notes.at(-1)!.outcome, states(w.ledger).map((row) => row.block), w.recorder.awaitFailures()]).toEqual([point, "settled", [null], false]);
  }
});

test("다시 해도 적히지 않는 실패는 한 번에 버려 배정을 멈추지 않는다. 읽지 못하는 결과 파일은 5분까지만 다시 읽고, 그동안 다른 실패를 막지 않는다", () => {
  const cases: readonly (readonly [string, (w: World) => string])[] = [
    ["unknown_run", () => id()],
    ["reference_mismatch", (w) => settled(w, failing("subscription_auth_failed"), { method: "api_key", receive: true })],
    ["result_absent", (w) => settled(w, failing("rate_limit"), { keep: false })],
  ];
  for (const [reason, prepare] of cases) {
    const w = world({}, memoryBackend(), { switching: true });
    w.recorder.resultSettled(prepare(w));
    w.recorder.tick();
    expect([w.notes.map((note) => [note.outcome, note.reason]), w.recorder.awaitFailures()]).toEqual([[["failed", reason]], false]);
  }
  // 깨진 줄은 확정을 기다리는 판정을 볼 때에도 배정을 붙잡지 않는다.
  const armed: { point: string | null } = { point: null };
  const broken = world(sqliteFault(armed, "SQLITE_CORRUPT"), memoryBackend(), { switching: true });
  settled(broken, failing("rate_limit"), { receive: true });
  armed.point = "read";
  broken.recorder.awaitFailures();
  broken.recorder.tick();
  expect([broken.notes.map((note) => [note.outcome, note.reason]), broken.recorder.awaitFailures()]).toEqual([[["failed", "ledger_unread"]], false]);

  const disk = { on: false };
  const w = world({}, flaky(disk), { switching: true });
  const [lost, other] = [settled(w, failing("rate_limit")), sessionRun(w.ledger)];
  disk.on = true;
  w.recorder.resultSettled(lost);
  w.recorder.turnFailed({ runId: other, callId: id(), error: "rate_limit", receivedAt: NOW });
  w.recorder.tick();
  w.recorder.tick();
  expect(w.notes.map((note) => [note.runId, note.outcome])).toEqual([[lost, "retrying"], [other, "recorded"]]);
  w.time.clock = { state: "ok", at: LATER + HOLD_MAX_MS - 1 };
  w.recorder.tick();
  expect(w.recorder.awaitFailures()).toBe(true);
  w.time.clock = { state: "ok", at: LATER + HOLD_MAX_MS };
  w.recorder.tick();
  expect([w.notes.slice(2).map((note) => [note.runId, note.outcome, note.reason]), w.recorder.awaitFailures()]).toEqual([[[lost, "failed", "result_unknown"]], false]);
});

// 앞의 감독이 남긴 줄 하나. 막은 것을 풀었거나(released), 아직 막고 있다.
function earlier(path: string, cause: "access_policy" | "subscription_auth_failed", at: number, released: number | null): void {
  const ledger = ready(open(path, { clock: () => at }));
  const { runId } = must(ledger.admitRun(worker({ credential: credential() }))).run;
  must(ledger.recordAccountFailure({ runId, cause, block: cause === "access_policy" ? { state: "waiting", seat: "diagnosis", since: at } : { state: "locked" }, failedAt: at, now: at }));
  if (released !== null) freed(ledger, cause, released);
  ledger.close();
}
const freed = (ledger: Ledger, cause: "access_policy" | "subscription_auth_failed", now: number) =>
  expect(must(cause === "access_policy" ? ledger.releaseAccountWait({ account: ACCOUNT, method: "subscription", seat: "diagnosis", now }) : ledger.releaseAccountLock({ account: ACCOUNT, method: "subscription", now })).released).toBe(true);
const active = (w: World) => [...states(w.ledger).filter((row) => row.block !== null).map((row) => row.cause), ...view(w.ledger).refusals.filter((row) => row.releasedAt === null).map((row) => row.cause)];
const FIRST_TRIES = ["account_failure:before_commit", "read", "file"] as const;
// 첫 시도를 그 까닭으로 실패시키고, between 뒤에 at의 시계로 다시 적는다.
function retried(fault: (typeof FIRST_TRIES)[number], path: string, cause: Parameters<typeof failing>[0], { storedAt = LATER, at, between = () => {} }: { storedAt?: number; at: number; between?: (w: World) => void }): World {
  const armed: { point: string | null } = { point: null };
  const disk = { on: false };
  const w = world(sqliteFault(armed), flaky(disk), { switching: true, path });
  w.recorder.resultSettled(settled(w, failing(cause), { storedAt, receive: fault !== "file" }));
  armed.point = fault;
  disk.on = fault === "file";
  w.recorder.tick();
  expect([fault, w.notes.map((note) => note.outcome)]).toEqual([fault, ["retrying"]]);
  armed.point = null;
  disk.on = false;
  between(w);
  w.time.clock = { state: "ok", at };
  w.recorder.tick();
  return w;
}

test("다시 적는 사이에 시계가 옛 해제나 성공의 때를 지나도, 처음에 앞날로 읽힌 그 줄은 새 실패를 버리게 하지 못한다", () => {
  for (const fault of FIRST_TRIES) for (const cause of ["access_policy", "subscription_auth_failed"] as const) {
    // 앞 감독의 시계가 앞서 있었다. 해제가 첫 시도와 같은 때면 멈춘 시계의 되풀이와 가르지 못하는 것이다.
    for (const released of [LATER + 2, LATER]) {
      const path = tempPath();
      earlier(path, cause, NOW, released);
      const w = retried(fault, path, cause, { at: LATER + 3 });
      expect([fault, cause, released - LATER, w.notes.at(-1)!.outcome, active(w)]).toEqual([fault, cause, released - LATER, "recorded_clock_doubt", [cause]]);
    }
    // 첫 시도 때 이미 지난 해제는 그대로 믿는다.
    const path = tempPath();
    earlier(path, cause, NOW, LATER - 1);
    const w = retried(fault, path, cause, { storedAt: LATER - 2, at: LATER + 3 });
    expect([fault, cause, w.notes.at(-1)!.outcome, active(w)]).toEqual([fault, cause, "settled", []]);
  }
  for (const fault of FIRST_TRIES) {
    const path = tempPath();
    const before = ready(open(path, { clock: () => LATER + 2 }));
    must(before.recordAccountSuccess({ runId: must(before.admitRun(worker({ credential: credential() }))).run.runId, succeededAt: LATER + 2, now: LATER + 2 }));
    before.close();
    const w = retried(fault, path, "rate_limit", { at: LATER + 3 });
    expect([fault, w.notes.at(-1)!.outcome, active(w)]).toEqual([fault, "recorded_clock_doubt", ["rate_limit"]]);
  }
});

test("다시 적는 사이에 관리자가 푼 것은 푼 때가 앞날로 찍혀도 다시 걸지 않는다. 첫 시도보다 먼저 푼 것은 새 실패를 막지 못한다", () => {
  for (const fault of FIRST_TRIES) for (const cause of ["access_policy", "subscription_auth_failed"] as const) {
    // 앞 감독이 앞선 시계로 적은 막힘은 지금 풀어도 푼 때가 그 막힘의 때다.
    for (const at of [LATER + 3, LATER + HOUR + 1]) {
      const path = tempPath();
      earlier(path, cause, LATER + HOUR, null);
      const w = retried(fault, path, cause, { at, between: (w) => freed(w.ledger, cause, LATER + 1) });
      expect([fault, cause, w.notes.at(-1)!.outcome, active(w), w.recorder.awaitFailures()]).toEqual([fault, cause, "settled", [], false]);
    }
    const path = tempPath();
    earlier(path, cause, LATER + HOUR, null);
    const again = ready(open(path));
    freed(again, cause, LATER - 1);
    again.close();
    const w = retried(fault, path, cause, { at: LATER + HOUR + 1 });
    expect([fault, cause, w.notes.at(-1)!.outcome, active(w)]).toEqual([fault, cause, "recorded_clock_doubt", [cause]]);
  }
});

test("이번 감독에서 첫 시도보다 먼저 푼 것과 뒤에 푼 것을 차례로 가른다", () => {
  for (const late of [false, true]) {
    const armed: { point: string | null } = { point: null };
    const path = tempPath();
    earlier(path, "access_policy", LATER + HOUR, null);
    const w = world(sqliteFault(armed), memoryBackend(), { switching: true, path });
    freed(w.ledger, "access_policy", LATER - 1);
    w.recorder.resultSettled(settled(w, failing("access_policy"), { storedAt: LATER, receive: true }));
    armed.point = "account_failure:before_commit";
    w.recorder.tick();
    armed.point = null;
    if (late) {
      // 다른 실행의 거절이 먼저 적혔고 관리자가 그것을 풀었다.
      const { runId } = must(w.ledger.admitRun(worker({ credential: credential() }))).run;
      must(w.ledger.recordAccountFailure({ runId, cause: "access_policy", block: { state: "waiting", seat: "diagnosis", since: LATER }, failedAt: LATER, now: LATER }));
      freed(w.ledger, "access_policy", LATER);
    }
    w.time.clock = { state: "ok", at: LATER + HOUR + 1 };
    w.recorder.tick();
    expect([late, w.notes.at(-1)!.outcome, active(w)]).toEqual([late, ...(late ? ["settled", []] : ["recorded_clock_doubt", ["access_policy"]])] as never);
  }
});

test("다시 적는 사이에 관리자가 새로 고른 것은 거절 뒤의 고르기로 남고, 앞 감독의 고르기는 처음 받은 거절의 때로 낮춘다", () => {
  const pick = (ledger: Ledger, at: number) => must(ledger.setAccountPick({ seat: "diagnosis", account: "acct-b", method: "subscription", pickedAt: at, until: at + HOUR, now: at }));
  for (const fault of FIRST_TRIES) for (const anew of [true, false]) {
    const path = tempPath();
    const before = ready(open(path));
    pick(before, LATER + 2);
    before.close();
    const w = retried(fault, path, "access_policy", { at: LATER + 3, between: (w) => void (anew && pick(w.ledger, LATER + 1)) });
    expect([fault, anew, view(w.ledger).picks[0]!.manual.pickedAt - LATER, active(w)]).toEqual([fault, anew, anew ? 1 : 0, ["access_policy"]]);
  }
});

test("이미 푼 진단의 같은 보고는 시계가 해제의 때보다 물러나 있어도 대기를 되살리지 않고 새 선택을 낮추지 않는다. 다른 실행의 거절은 그대로 적는다", () => {
  const SECOND = 1_000;
  const registry = { ...fixedRegistry(null), registered: [ACCOUNT, "acct-b"].map((account) => ({ account, method: "subscription" as const, enabled: true })), orders: { diagnosis: { credits: [], subscriptions: [ACCOUNT, "acct-b"] } } };
  for (const fault of [null, ...FIRST_TRIES]) for (const same of [true, false]) {
    const [path, inner] = [tempPath(), memoryBackend()];
    const first = world({}, inner, { switching: true, path });
    // 다른 실행은 시작하지 않은 것으로 둔다: 결과까지 낸 실행은 정리될 때까지 자리를 쥐어 뒤의 진단이 시작하지 못한다.
    const runId = same ? settled(first, failing("access_policy"), { storedAt: LATER }) : must(first.ledger.admitRun(worker({ credential: credential() }))).run.runId;
    if (same) {
      first.recorder.resultSettled(runId);
      first.recorder.tick();
    } else must(first.ledger.recordAccountFailure({ runId, cause: "access_policy", block: { state: "waiting", seat: "diagnosis", since: LATER }, failedAt: LATER, now: LATER }));
    expect(active(first)).toEqual(["access_policy"]);
    freed(first.ledger, "access_policy", LATER + 20 * SECOND);
    const pickedAt = LATER + 25 * SECOND;
    must(first.ledger.setAccountPick({ seat: "diagnosis", account: "acct-b", method: "subscription", pickedAt, until: pickedAt + HOUR, now: pickedAt }));
    first.ledger.close();

    const armed: { point: string | null } = { point: null };
    const disk = { on: false };
    const backend = { ...inner, read: (key: string) => (disk.on ? { status: "unknown" } : inner.read(key)) } as unknown as ResultBackend;
    const w = world(sqliteFault(armed), backend, { switching: true, path });
    w.time.clock = { state: "ok", at: LATER + 19 * SECOND };
    w.recorder.resultSettled(same ? runId : settled(w, failing("access_policy"), { storedAt: LATER }));
    armed.point = fault;
    disk.on = fault === "file";
    w.recorder.tick();
    armed.point = null;
    disk.on = false;
    w.time.clock = { state: "ok", at: LATER + 26 * SECOND };
    w.recorder.tick();
    const last = w.notes.at(-1)!.outcome;
    const manual = view(w.ledger).picks[0]!.manual.pickedAt;
    expect([fault, same, last, active(w), manual]).toEqual([fault, same, ...(same ? ["settled", [], pickedAt] : ["recorded_clock_doubt", ["access_policy"], LATER])] as never);
    expect([fault, same, w.notes.length]).toEqual([fault, same, fault === null ? 1 : 2]);
    const { choice } = nextAccount(registry, view(w.ledger), "diagnosis", LATER + 26 * SECOND);
    expect([fault, same, choice.kind === "candidate" ? choice.candidate.account : choice.reason]).toEqual([fault, same, same ? "acct-b" : "account_waiting"]);
  }
});

test("받은 때가 앞날이라 낮춰 적은 결과가 시계가 지난 뒤 또 와도 같은 실패다: 그사이의 해제와 선택, 적힌 때가 그대로다", () => {
  const replayed = (cause: Parameters<typeof failing>[0], between: (w: World) => void) => {
    const w = world({}, memoryBackend(), { switching: true });
    const runId = settled(w, failing(cause), { storedAt: LATER + HOUR });
    w.recorder.resultSettled(runId);
    w.recorder.tick();
    between(w);
    const before = view(w.ledger);
    w.time.clock = { state: "ok", at: LATER + 2 * HOUR };
    w.recorder.resultSettled(runId);
    w.recorder.tick();
    expect([cause, w.notes.map((note) => note.outcome)]).toEqual([cause, ["recorded", "settled"]]);
    expect(view(w.ledger)).toEqual(before);
  };
  replayed("access_policy", (w) => freed(w.ledger, "access_policy", LATER + 1));
  replayed("access_policy", (w) => must(w.ledger.setAccountPick({ seat: "diagnosis", account: "acct-b", method: "subscription", pickedAt: LATER + 1, until: LATER + 9 * HOUR, now: LATER + 1 })));
  replayed("subscription_auth_failed", () => {});
  replayed("rate_limit", () => {});
});

test("한 세션의 여러 턴은 저마다 새 실패다: 관리자가 푼 뒤의 거절은 같은 실행이어도 다시 막는다", () => {
  const w = world({}, memoryBackend(), { switching: true });
  const runId = sessionRun(w.ledger);
  const refusedAt = (receivedAt: number) => {
    w.recorder.turnFailed({ runId, callId: id(), error: "oauth_org_not_allowed", receivedAt });
    w.recorder.tick();
  };
  refusedAt(NOW);
  must(w.ledger.releaseAccountWait({ account: ACCOUNT, method: "subscription", seat: "orchestrator", now: NOW + 1 }));
  refusedAt(NOW + 2);
  expect([w.notes.map((note) => note.outcome), active(w)]).toEqual([["recorded", "recorded"], ["access_policy"]]);
});

test("파일에서 읽은 실패는 쓰기를 다시 하는 사이에 원문 잊기가 파일을 지워도 적힌다. 파일을 읽지 못하는 사이에 같은 보고가 또 와도 그 판정으로 적힌다", () => {
  const made = createFileResultBackend({ dir: tempDir(), maxRecordBytes: 32_768 });
  if (made.status !== "ok") throw new Error("보관소");
  const armed: { point: string | null } = { point: "account_failure:before_commit" };
  const w = world(sqliteFault(armed), made.backend, { switching: true });
  const [owner, ref] = [id(), `source-store/${id()}`];
  must(w.ledger.applyFrontDoorInput({ sender: "front-door", jobId: owner, requestDigest: digest(owner), stopGeneration: 0, source: "admin", sourceRef: { ref, digest: digest("source"), expiresAt: NOW + 100 * HOUR }, now: NOW }));
  const runId = settled(w, failing("access_policy"), { owner });
  w.recorder.resultSettled(runId);
  w.recorder.tick();
  must(w.ledger.applyFrontDoorForget({ sender: "front-door", jobId: id(), requestDigest: digest("forget"), sourceRef: ref, now: NOW }));
  const sweeps = createStoreSweeps({ ledger: w.ledger, backend: made.backend, clock: { read: () => ({ state: "ok", at: LATER }) }, monoNow: () => 5_000, log: () => {} });
  for (let i = 0; i < 4; i += 1) sweeps.tick();
  expect(made.backend.keys("result/")).toEqual({ status: "ok", keys: [] });
  armed.point = null;
  w.recorder.tick();
  expect([w.notes.map((note) => [note.outcome, note.reason]), active(w)]).toEqual([[["retrying", "ledger_unwritable"], ["recorded", null]], ["access_policy"]]);

  const disk = { on: true };
  const again = world({}, flaky(disk), { switching: true });
  disk.on = false;
  const other = settled(again, failing("access_policy"));
  disk.on = true;
  again.recorder.resultSettled(other);
  again.recorder.tick();
  const result: Result = { role: "diagnosis", outcome: "failed", summary: "모델이 답하지 못했다", items: failing("access_policy"), refs: [] };
  again.recorder.resultStored(other, resultDigest(result), result);
  expect(again.recorder.awaitFailures()).toBe(true);
  again.recorder.tick();
  expect([again.notes.map((note) => note.outcome), active(again)]).toEqual([["retrying", "recorded"], ["access_policy"]]);
});

test("결과 파일을 다시 읽는 5분은 파일을 처음 읽지 못한 때부터 센다. 그 앞에 장부가 오래 막혀 있던 시간은 세지 않는다", () => {
  const armed: { point: string | null } = { point: null };
  const disk = { on: false };
  const w = world(sqliteFault(armed), flaky(disk), { switching: true });
  w.recorder.resultSettled(settled(w, failing("access_policy")));
  const tickAt = (at: number) => {
    w.time.clock = { state: "ok", at };
    w.recorder.tick();
  };
  armed.point = "read";
  tickAt(LATER);
  armed.point = null;
  disk.on = true;
  tickAt(LATER + HOUR);
  tickAt(LATER + HOUR + UNREAD_MAX_MS - 1);
  expect(w.recorder.awaitFailures()).toBe(true);
  disk.on = false;
  tickAt(LATER + HOUR + UNREAD_MAX_MS);
  expect([w.notes.map((note) => note.outcome), active(w)]).toEqual([["retrying", "recorded"], ["access_policy"]]);
});

// 본체의 턴이 정책으로 거절당했다.
const refusedTurn = (w: World, receivedAt: number, runId = sessionRun(w.ledger)) => (w.recorder.turnFailed({ runId, callId: id(), error: "oauth_org_not_allowed", receivedAt }), runId);
const pickB = (ledger: Ledger, at: number) => must(ledger.setAccountPick({ seat: "orchestrator", account: "acct-b", method: "subscription", pickedAt: at, until: at + HOUR, now: at }));
const pickedAt = (w: World) => view(w.ledger).picks[0]!.manual.pickedAt;

test("다시 뜨기 전에 고른 계정은 때가 거절보다 늦게 찍혔어도 그 거절을 넘지 못한다. 이번 감독이 거절 뒤에 받은 고르기만 넘는다", () => {
  const picked = LATER + MINUTE;
  const registry = { ...fixedRegistry(null), registered: [ACCOUNT, "acct-b"].map((account) => ({ account, method: "subscription" as const, enabled: true })), orders: { orchestrator: { credits: [], subscriptions: [ACCOUNT, "acct-b"] } } };
  const next = (w: World, at: number) => {
    const { choice } = nextAccount(registry, view(w.ledger), "orchestrator", at);
    return choice.kind === "candidate" ? choice.candidate.account : choice.reason;
  };
  // recordedAt이 고른 때를 지난 것은 적기가 늦어진 것이다.
  for (const [switching, recordedAt] of [[true, LATER], [true, picked + 1], [false, LATER]] as const) {
    const path = tempPath();
    const before = ready(open(path));
    pickB(before, picked);
    before.close();
    const w = world({}, memoryBackend(), { switching, path });
    refusedTurn(w, LATER);
    w.time.clock = { state: "ok", at: recordedAt };
    w.recorder.tick();
    expect([switching, recordedAt, pickedAt(w), next(w, picked + 1)]).toEqual([switching, recordedAt, ...(switching ? [LATER, "account_waiting"] : [picked, "acct-b"])] as never);
    if (!switching) continue;
    // 받은 뒤 적기 전에 고른 것도 거절 뒤의 고르기다.
    refusedTurn(w, picked + 2);
    pickB(w.ledger, picked + 3);
    w.time.clock = { state: "ok", at: picked + 4 };
    w.recorder.tick();
    expect([refusals(w.ledger).map((row) => row.block.since), next(w, picked + 4)]).toEqual([[picked + 2], "acct-b"]);
  }
});

test("다시 뜬 뒤 같은 거절을 되풀이해 적어도 그 거절 뒤에 고른 계정은 그대로고, 앞의 거절보다 이르게 읽힌 새 거절은 그 계정도 막는다", () => {
  const path = tempPath();
  const first = world({}, memoryBackend(), { switching: true, path });
  const runId = refusedTurn(first, LATER);
  first.recorder.tick();
  pickB(first.ledger, LATER + 1);
  first.ledger.close();
  const w = world({}, first.backend, { switching: true, path });
  refusedTurn(w, LATER, runId);
  w.recorder.tick();
  expect([w.notes.at(-1)!.outcome, pickedAt(w)]).toEqual(["settled", LATER + 1]);
  refusedTurn(w, NOW + MINUTE);
  w.recorder.tick();
  expect([w.notes.at(-1)!.outcome, pickedAt(w)]).toEqual(["settled", NOW + MINUTE]);
});

// ---- 자기 실패로 계정이 막힌 본체 세션 ----

// 이름마다 실패 하나를 적은 본체 세션과, 적기 앞뒤의 답.
function blockedBy(error: (typeof STOP_FAILURE_ERRORS)[number], options: Parameters<typeof world>[2] = { switching: true }) {
  const w = world({}, memoryBackend(), options);
  const runId = sessionRun(w.ledger);
  w.recorder.turnFailed({ runId, callId: id(), error, receivedAt: NOW });
  const before = w.recorder.sessionBlocked?.(runId, LATER);
  w.recorder.tick();
  return { w, runId, before, after: w.recorder.sessionBlocked?.(runId, LATER) };
}

test("본체 세션을 끝내도 되는 때: 계정을 막고 세션을 닫는 이름을 적은 뒤뿐이다. 이어 쓰는 이름, 계정 탓이 아닌 이름, 고정 계정으로 도는 감독에서는 끝내지 않는다", () => {
  const ends = ["account_on_hold", "authentication_failed", "billing_error", "oauth_org_not_allowed", "rate_limit"];
  const seen = STOP_FAILURE_ERRORS.map((error) => [error, blockedBy(error)] as const);
  expect(seen.filter(([, { before }]) => before)).toEqual([]);
  expect(seen.filter(([, { after }]) => after).map(([error]) => error).sort()).toEqual(ends as never);
  expect(STOP_FAILURE_ERRORS.filter((error) => blockedBy(error, {}).after)).toEqual([]);
  expect([{}, { switching: true }].map((options) => "sessionBlocked" in world({}, memoryBackend(), options).recorder)).toEqual([false, true]);
});

test("본체 세션을 끝내도 되는 때: 계정을 막는 이름이어도 세션 실행기가 같은 세션에 다음 말을 넣는 이름이면 끝내지 않는다", () => {
  // 지금 표에는 둘 다인 이름이 없다. 표가 바뀐 세션 실행기를 흉내 내 잠깐 더한다.
  const table = RESUMABLE_ERRORS as string[];
  table.push("rate_limit");
  try {
    const { w, runId, after } = blockedBy("rate_limit");
    expect([w.notes.at(-1)!.outcome, after]).toEqual(["recorded", false]);
    expect(states(w.ledger).map((row) => row.block?.state)).toEqual(["limited"]);
    expect(w.recorder.sessionBlocked?.(runId, LATER)).toBe(false);
  } finally {
    table.pop();
  }
});

test("본체 세션을 끝내도 되는 때: 같은 계정을 막은 진단의 한도나 다른 본체 실행의 실패로는 끝내지 않는다", () => {
  const w = world({}, memoryBackend(), { switching: true });
  const [mine, other] = [sessionRun(w.ledger), sessionRun(w.ledger)];
  const diagnosis = settled(w, failing("usage_limit_reached", NOW + 3 * HOUR));
  w.recorder.resultSettled(diagnosis);
  w.recorder.tick();
  w.recorder.turnFailed({ runId: other, callId: id(), error: "rate_limit", receivedAt: LATER });
  w.recorder.tick();
  expect(w.notes.map((note) => [note.runId, note.outcome])).toEqual([[diagnosis, "recorded"], [other, "recorded"]]);
  expect([other, mine, diagnosis].map((runId) => w.recorder.sessionBlocked?.(runId, LATER))).toEqual([true, false, false]);
});

test("본체 세션을 끝내도 되는 때: 끝나지 않은 도구 호출이 있으면 기다리고, 끝나면 참이다", () => {
  const { w, runId } = blockedBy("rate_limit");
  w.time.callsOpen = true;
  expect(w.recorder.sessionBlocked?.(runId, LATER)).toBe(false);
  w.time.callsOpen = false;
  expect(w.recorder.sessionBlocked?.(runId, LATER)).toBe(true);
});

test("본체 세션을 끝내도 되는 때: 그 실행의 답 글을 다시 내야 하면 적기는 미루지 않고 끝내기만 기다린다. 다른 실행의 답 글은 기다리지 않는다", () => {
  const w = world({}, memoryBackend(), { switching: true });
  const runId = sessionRun(w.ledger);
  w.time.due = runId;
  w.recorder.turnFailed({ runId, callId: id(), error: "rate_limit", receivedAt: NOW });
  w.recorder.tick();
  expect([w.notes.at(-1)!.outcome, w.recorder.sessionBlocked?.(runId, LATER)]).toEqual(["recorded", false]);
  w.time.due = id();
  expect(w.recorder.sessionBlocked?.(runId, LATER)).toBe(true);
});

for (const [what, hold] of [
  ["다시 내야 하는 답 글", (w: World, runId: string) => void (w.time.due = runId)],
  ["끝나지 않는 도구 호출", (w: World) => void (w.time.callsOpen = true)],
] as const) test(`본체 세션을 끝내도 되는 때: ${what}이 끝내 남아 있으면 적은 때부터 10분에 끝내고, 벽시계가 튀거나 같은 실행이 또 실패해도 그때는 그대로다`, () => {
  const { w, runId } = blockedBy("rate_limit");
  const from = w.time.mono;
  const at = (ms: number, now = LATER) => ((w.time.mono = from + ms), w.recorder.sessionBlocked?.(runId, now));
  hold(w, runId);
  w.time.clock = { state: "ok", at: LATER + HOUR };
  expect([at(0), at(0, LATER + HOUR), at(5 * MINUTE)]).toEqual([false, false, false]);
  w.time.callsOpen = false;
  w.recorder.turnFailed({ runId, callId: id(), error: "rate_limit", receivedAt: LATER });
  w.recorder.tick();
  expect(w.notes).toHaveLength(2);
  hold(w, runId);
  expect([at(10 * MINUTE - 1), w.overdue]).toEqual([false, []]);
  // 정지가 적히지 못하면 다음 박자가 다시 묻는다. 기록은 한 줄이다.
  expect([at(10 * MINUTE), at(10 * MINUTE + 1_000), w.overdue]).toEqual([true, true, [{ runId, waitedMs: 10 * MINUTE }]]);
});

test("본체 세션을 끝내도 되는 때: 다음 실행은 앞 실행이 기다린 시간을 이어받지 않고, 상한 전에 글이 나가면 넘긴 기록이 없다", () => {
  const { w, runId: ended } = blockedBy("rate_limit");
  w.time.due = ended;
  w.time.mono += 9 * MINUTE;
  expect(w.recorder.sessionBlocked?.(ended, LATER)).toBe(false);
  const running = sessionRun(w.ledger);
  w.recorder.turnFailed({ runId: running, callId: id(), error: "rate_limit", receivedAt: LATER });
  w.recorder.tick();
  w.time.due = running;
  w.time.mono += 9 * MINUTE;
  expect(w.recorder.sessionBlocked?.(running, LATER)).toBe(false);
  w.time.due = null;
  expect([w.recorder.sessionBlocked?.(running, LATER), w.overdue]).toEqual([true, []]);
});

test("본체 세션을 끝내도 되는 때: 다음 세션을 물으면 앞 실행은 잊고, 늦게 적힌 앞 실행의 실패는 지금 실행의 기억을 밀어내지 않는다", () => {
  const { w, runId: ended } = blockedBy("rate_limit");
  const running = sessionRun(w.ledger);
  const ask = (runId: string) => w.recorder.sessionBlocked?.(runId, LATER);
  expect([ask(ended), ask(running), ask(ended)]).toEqual([true, false, false]);
  for (const runId of [running, ended]) {
    w.recorder.turnFailed({ runId, callId: id(), error: "rate_limit", receivedAt: LATER });
    w.recorder.tick();
  }
  expect([ask(running), ask(ended)]).toEqual([true, false]);
});

test("본체 세션을 끝내도 되는 때: 적지 못한 실패로는 끝내지 않고 적힌 뒤에 끝낸다. 버린 실패로는 끝내지 않는다", () => {
  const armed: { point: string | null } = { point: "account_failure:before_commit" };
  const w = world(sqliteFault(armed), memoryBackend(), { switching: true });
  const [runId, unknown] = [sessionRun(w.ledger), id()];
  w.recorder.turnFailed({ runId, callId: id(), error: "rate_limit", receivedAt: NOW });
  w.recorder.tick();
  expect([w.notes.at(-1)!.outcome, w.recorder.sessionBlocked?.(runId, LATER)]).toEqual(["retrying", false]);
  armed.point = null;
  w.recorder.tick();
  expect([w.notes.at(-1)!.outcome, w.recorder.sessionBlocked?.(runId, LATER)]).toEqual(["recorded", true]);
  w.recorder.turnFailed({ runId: unknown, callId: id(), error: "rate_limit", receivedAt: NOW });
  w.recorder.tick();
  expect([w.notes.at(-1)!.outcome, w.recorder.sessionBlocked?.(unknown, LATER)]).toEqual(["failed", false]);
});

test("본체 세션을 끝내도 되는 때: 적은 뒤 관리자가 풀었거나, 적기 전에 이미 풀린 실패여도 세션은 닫혀 있으므로 끝낸다", () => {
  const after = blockedBy("authentication_failed");
  must(after.w.ledger.releaseAccountLock({ account: ACCOUNT, method: "subscription", now: LATER }));
  expect([states(after.w.ledger).map((row) => row.block), after.w.recorder.sessionBlocked?.(after.runId, LATER)]).toEqual([[null], true]);

  const w = world({}, memoryBackend(), { switching: true });
  const runId = sessionRun(w.ledger);
  must(w.ledger.recordAccountFailure({ runId, cause: "subscription_auth_failed", block: { state: "locked" }, failedAt: NOW, now: NOW }));
  must(w.ledger.releaseAccountLock({ account: ACCOUNT, method: "subscription", now: NOW + 2 }));
  w.recorder.turnFailed({ runId, callId: id(), error: "authentication_failed", receivedAt: NOW + 1 });
  w.recorder.tick();
  expect([w.notes.at(-1)!.outcome, states(w.ledger).map((row) => row.block), w.recorder.sessionBlocked?.(runId, LATER)]).toEqual(["settled", [null], true]);
});
