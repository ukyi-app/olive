// 모델의 실패를 계정 상태로 적는 부품(record.ts). 실제 장부와 실제 결과 읽기를 쓰고, 보관소의 디스크만 메모리로 바꾼다.
// 어떤 실패가 어떤 상태가 되는지의 기대값은 account-judge.md의 표에서 손으로 옮긴 것이다.
import { expect, test } from "bun:test";
import { type Result, resultDigest, type Role, STOP_FAILURE_ERRORS } from "../../../src/contract/v1/index.ts";
import { failureItem } from "../../../src/diagnosis/failure.ts";
import { ACCOUNT_SEATS, type AccountMethod, type Ledger } from "../../../src/ledger/index.ts";
import { type AccountRecordNote, CALLS_MAX, createAccountRecorder, HOLD_MAX_MS, WAITING_MAX } from "../../../src/supervisor/accounts/record.ts";
import type { ClockReading } from "../../../src/supervisor/runtime/shared-clock.ts";
import { type ResultBackend, resultBody, storeResult } from "../../../src/supervisor/scheduler/result-store.ts";
import { digest, from, id, must, NOW, open, ready, session, tempPath, worker } from "../../ledger/helpers.ts";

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

function world(faults: { at?: (point: string) => void } = {}) {
  const ledger = ready(open(tempPath(), { faults: { at: (point) => faults.at?.(point) } }));
  const backend = memoryBackend();
  const time: { clock: ClockReading; callsOpen: boolean } = { clock: { state: "ok", at: LATER }, callsOpen: false };
  const notes: AccountRecordNote[] = [];
  const recorder = createAccountRecorder({ ledger, backend, clock: { peek: () => time.clock }, callsOpen: () => time.callsOpen, log: (_event, fields) => void notes.push(fields) });
  return { ledger, backend, time, notes, recorder };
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

// 결과 보고와 결과 검사가 하는 차례 그대로 확정까지 올린 작업자 실행. storedAt은 결과를 받은 때다.
function settled(w: World, items: Result["items"], over: { role?: Role; claims?: Role; method?: AccountMethod; storedAt?: number; keep?: boolean } = {}): string {
  const { role = "diagnosis", claims = role, method = "subscription", storedAt = NOW, keep = true } = over;
  const owner = id();
  must(w.ledger.enqueueInput({ requestId: owner, source: "admin-dm", sourceRef: { ref: `inbox/${owner}`, expiresAt: NOW + 100 * HOUR }, receivedAt: NOW }));
  const { run } = must(w.ledger.admitRun(worker({ role, executorId: `executor/${role}/0/store-a`, inputRequestId: owner, credential: credential(method) })));
  const { runId } = run;
  const requestId = id();
  must(w.ledger.startRun({ runId, requestId, stopGeneration: 0, now: NOW }));
  must(w.ledger.applyReceipt({ action: "receipt_accepted", receiptId: id(), runId, instructionRequestId: requestId, instruction: "task_start", bodyDigest: digest("accepted"), now: NOW }, from(run)));
  must(w.ledger.applyReceipt({ action: "receipt_stopped", receiptId: id(), runId, exit: "completed", bodyDigest: digest("stopped"), now: NOW }, from(run)));
  const result: Result = { role: claims, outcome: "failed", summary: "모델이 답하지 못했다", items, refs: [] };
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
  const ports = { ledger: { peekAccountRun: thrower, recordAccountFailure: thrower }, backend: memoryBackend(), clock: { peek: () => ({ state: "ok", at: NOW }) as const }, callsOpen: () => false };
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
