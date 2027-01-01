// 세션 박자(session-loop.ts). 실제 임시 장부에 증거를 공개 쓰기로 적고, 연결 후보·자격 참조·내보내기는 가짜 실행기 연결로 둔다.
// 기대값은 장부의 세션 시작 규칙(ledger.md "세션 시작"), 계약 v1의 session_start·session_stop 본문, 설계 불변 조건(I1·I2·I7·I8)에서 정한다.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { generateKeyPairSync, getRandomValues } from "node:crypto";
import { type Envelope, parsePrincipal, sealEnvelope, verifyEnvelope } from "../../../src/contract/v1/index.ts";
import type { Ledger } from "../../../src/ledger/index.ts";
import { blockAfter } from "../../../src/supervisor/accounts/choose.ts";
import { judgeFailure } from "../../../src/supervisor/accounts/judge.ts";
import type { AccountRegistry } from "../../../src/supervisor/accounts/registry.ts";
import { createSessionSelect } from "../../../src/supervisor/accounts/select.ts";
import type { SendOutcome } from "../../../src/supervisor/dispatch/ports.ts";
import { limits } from "../../../src/contract/v1/index.ts";
import { SESSION_START_TIMING } from "../../../src/session/config.ts";
import {
  rotationBoundaryAt,
  SESSION_ACCEPTED_START_MS,
  SESSION_ACCEPTED_STOP_AFTER_MS,
  SESSION_EXECUTOR_START_WAIT,
  SESSION_START_UNREACHED_MS,
  type SessionLoopPolicy,
  type SessionLoopPorts,
  sessionTick,
} from "../../../src/supervisor/dispatch/session-loop.ts";
import { createServed } from "../../../src/supervisor/learned/served.ts";
import { digest, id, must, NOW, open, ready, ruleCheckInput, SESSION_EXECUTOR, session, takeoverInput, tempPath } from "../../ledger/helpers.ts";

const keys = generateKeyPairSync("ed25519");
const POLICY: SessionLoopPolicy = { executorId: SESSION_EXECUTOR, account: { account: "acct-a", method: "subscription" }, policyRevision: "policy-1", deadlineMs: 600_000 };
const CREDENTIAL = { account: "acct-a", method: "subscription", revision: "cred-3", digest: digest("credential bytes") };

function world(path = tempPath()) {
  let at = NOW;
  let linked = true;
  let outcome: SendOutcome = "sent";
  const sent: Envelope[] = [];
  const ledger: Ledger = ready(open(path, { clock: () => at }));
  const ports: SessionLoopPorts = {
    ledger,
    intake: {
      intakeOpen: () => ledger.intakeOpen(),
      stopGeneration: () => {
        const stop = ledger.readStop();
        return stop.known && stop.value !== null ? stop.value.generation : null;
      },
    },
    connections: {
      candidates: () => ({
        known: true,
        value: linked ? [{ connection: 1, target: "session", principal: parsePrincipal(SESSION_EXECUTOR)!, keyId: "k", hello: { profile_revision: "profile-1", policy_revision: "policy-1" } }] : [],
      }),
    },
    credentials: { reference: async () => ({ known: true, credential: CREDENTIAL }) },
    random: { bytes: (n) => getRandomValues(new Uint8Array(n)) },
    signer: { seal: (input) => sealEnvelope(input, keys.privateKey) },
    sink: {
      send: async (envelope) => {
        if (outcome === "sent") sent.push(envelope);
        return outcome;
      },
    },
    unsettled: () => [],
  };
  return {
    path,
    ledger,
    ports,
    sent,
    tick: () => sessionTick(ports, POLICY, at),
    setTime: (next: number) => void (at = next),
    setLinked: (next: boolean) => void (linked = next),
    setOutcome: (next: SendOutcome) => void (outcome = next),
  };
}

type World = ReturnType<typeof world>;
const sessionRuns = (w: World) => (w.ledger.listRuns() as { value: { runId: string; kind: string; state: string; stopReceiptId: string | null }[] }).value.filter((r) => r.kind === "session");
const stateOf = (w: World, runId: string) => (w.ledger.getRun(runId) as { value: { state: string } }).value.state;

// 실행기의 규칙 확인(재시작 표식·허가)을 장부에 적는다. 영수증 처리기(PR4)가 하는 쓰기와 같다.
// at: 보고의 확인 시각(checkedAt)·보고 ID를 바꿀 때.
function ruleCheck(w: World, marker = digest(`marker:${id()}`), permit = id(), outcome: "rule_present" | "rule_missing" = "rule_present", at: { checkedAt?: number; reportId?: string } = {}) {
  const check = { ...ruleCheckInput(marker, permit, outcome), ...at };
  must(w.ledger.applyRuleCheck(check, { sender: SESSION_EXECUTOR }));
  return { check, marker, permit };
}

// 다음 세대의 인수 영수증과 그 세대의 규칙 확인.
function handover(w: World, previousRunId: string) {
  const previous = w.ledger.getRun(previousRunId) as { value: { runGeneration: number } };
  const marker = digest(`marker:${id()}`);
  const permit = id();
  const takeover = takeoverInput(previousRunId, marker, permit);
  must(w.ledger.applyReceipt(takeover, { sender: SESSION_EXECUTOR, runGeneration: previous.value.runGeneration }));
  return { takeover, ...ruleCheck(w, marker, permit) };
}

// 장부가 다시 낼 수 있는 지시(답을 받지 못한 것)와 그 사유. 장부를 연 채로 파일을 직접 열지 않는다(잠금).
function instructions(w: World) {
  const read = w.ledger.unansweredInstructions();
  if (!read.known) throw new Error("미응답 지시를 읽지 못함");
  return read.value.instructions.map((i) => ({ run_id: i.runId, action: i.action, reason: (i.rebuild as { reason?: string } | null)?.reason ?? null }));
}

test("세션 대상 없음: 정책이 null이면 어떤 포트도 건드리지 않는다", async () => {
  const touched: string[] = [];
  const ports = new Proxy({} as SessionLoopPorts, { get: (_, key) => (touched.push(String(key)), undefined) });
  expect(await sessionTick(ports, null, NOW)).toEqual({ kind: "not_run", reason: "no_session_target" });
  expect(touched).toEqual([]);
});

test("증거 없음·실행기 연결 없음: 접수도 시작도 하지 않는다", async () => {
  const w = world();
  expect(await w.tick()).toEqual({ kind: "held", reason: "rule_check_missing" });
  w.setLinked(false);
  ruleCheck(w);
  expect(await w.tick()).toEqual({ kind: "held", reason: "executor_not_linked" });
  // 가장 늦은 확인이 rule_missing이면 앞의 rule_present로 되돌아가지 않는다(D-51).
  w.setLinked(true);
  ruleCheck(w, digest("m2"), id(), "rule_missing", { checkedAt: NOW + 1 });
  expect(await w.tick()).toEqual({ kind: "held", reason: "rule_check_unproven" });
  expect(sessionRuns(w)).toEqual([]);
  expect(w.sent).toEqual([]);
  expect(instructions(w)).toEqual([]);
});

// 같은 시각의 증거 둘. 장부의 읽기는 시각이 같으면 ID 순이라, ID를 골라 늦은 쪽처럼 보일 줄을 정한다(ID는 무작위라 순서의 근거가 아니다).
const LOW = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const HIGH = (n: number) => `ffffffff-ffff-4fff-bfff-${String(n).padStart(12, "0")}`;

test("첫 세션: 가장 늦은 시각의 규칙 확인이 둘이면 어느 쪽도 쓰지 않고, 더 늦은 확인이 오면 그것으로 시작한다(D-51)", async () => {
  // ID 순으로 rule_present가 뒤에 오는 경우와 앞에 오는 경우, 둘 다 rule_present인 경우.
  const cases: ["rule_present" | "rule_missing", "rule_present" | "rule_missing"][] = [["rule_missing", "rule_present"], ["rule_present", "rule_missing"], ["rule_present", "rule_present"]];
  for (const [low, high] of cases) {
    const w = world();
    ruleCheck(w, digest("m-low"), id(), low, { reportId: LOW(1) });
    ruleCheck(w, digest("m-high"), id(), high, { reportId: HIGH(1) });
    expect(await w.tick()).toEqual({ kind: "held", reason: "rule_check_order_unknown" });
    expect(sessionRuns(w)).toEqual([]);
    expect(w.sent).toEqual([]);
    const later = ruleCheck(w, digest("m-later"), id(), "rule_present", { checkedAt: NOW + 1 });
    expect(await w.tick()).toMatchObject({ kind: "started", start: { kind: "sent", generation: 1 } });
    expect(w.sent[0]!.body).toMatchObject({ generation_marker_digest: digest("m-later"), rule_check_id: later.check.reportId });
  }
});

test("교체: 가장 늦은 시각의 인수가 둘이거나, 그 표식의 가장 늦은 규칙 확인이 둘이면 시작하지 않는다", async () => {
  const w = world();
  ruleCheck(w);
  await w.tick();
  const first = sessionRuns(w)[0]!.runId;
  must(w.ledger.recordStopInstruction({ runId: first, requestId: id(), action: "session_stop", stopGeneration: 0, now: NOW, reason: "daily_rotation" }));
  const generation = (w.ledger.getRun(first) as { value: { runGeneration: number } }).value.runGeneration;
  const takeover = (receiptId: string, marker: string, takenOverAt = NOW) =>
    must(w.ledger.applyReceipt({ ...takeoverInput(first, marker, id()), receiptId, takenOverAt }, { sender: SESSION_EXECUTOR, runGeneration: generation }));
  // 같은 시각의 인수 둘: 각 표식에 rule_present가 있어도 어느 세대가 늦은지 모른다.
  takeover(LOW(2), digest("tk-low"));
  takeover(HIGH(2), digest("tk-high"));
  ruleCheck(w, digest("tk-low"), id(), "rule_present", { checkedAt: NOW + 1 });
  ruleCheck(w, digest("tk-high"), id(), "rule_present", { checkedAt: NOW + 1 });
  expect(await w.tick()).toEqual({ kind: "held", reason: "takeover_order_unknown" });
  // 더 늦은 인수의 표식에 같은 시각의 확인 둘(ID 순으로 rule_present가 뒤): 늦은 rule_missing을 가릴 수 있으니 쓰지 않는다.
  takeover(LOW(3), digest("tk-later"), NOW + 1);
  ruleCheck(w, digest("tk-later"), id(), "rule_missing", { checkedAt: NOW + 2, reportId: LOW(4) });
  ruleCheck(w, digest("tk-later"), id(), "rule_present", { checkedAt: NOW + 2, reportId: HIGH(4) });
  expect(await w.tick()).toEqual({ kind: "held", reason: "rule_check_order_unknown" });
  expect(stateOf(w, first)).toBe("stopping");
  expect(sessionRuns(w)).toHaveLength(1);
  expect(w.sent).toHaveLength(1);
  // 그 표식의 더 늦은 확인이 오면 그 인수와 확인으로 교체한다.
  const later = ruleCheck(w, digest("tk-later"), id(), "rule_present", { checkedAt: NOW + 3 });
  expect(await w.tick()).toMatchObject({ kind: "started", start: { kind: "sent", generation: 2 } });
  expect(w.sent.at(-1)!.body).toMatchObject({ takeover_receipt_id: LOW(3), rule_check_id: later.check.reportId, generation_marker_digest: digest("tk-later") });
});

test("첫 세션: 규칙 확인으로 세션 실행을 접수·시작하고 장부의 답으로 만든 session_start 하나를 표식 없이 낸다", async () => {
  const w = world();
  const { check, marker } = ruleCheck(w);
  const result = await w.tick();
  expect(result).toMatchObject({ kind: "started", start: { kind: "sent", generation: 1 } });
  const runs = sessionRuns(w);
  expect(runs.map((r) => r.state)).toEqual(["preparing"]);
  const live = w.ledger.liveSession() as { value: { runId: string; generation: number } };
  expect(live.value).toMatchObject({ runId: runs[0]!.runId, generation: 1 });
  expect(w.sent.map((e) => [e.header.action, e.header.recipient])).toEqual([["session_start", SESSION_EXECUTOR]]);
  expect(w.sent[0]!.body).toMatchObject({ run_id: runs[0]!.runId, generation_marker_digest: marker, takeover_receipt_id: null, rule_check_id: check.reportId, handoff_digest: null, credential: CREDENTIAL });
  // 살아 있는 세션이 있으면 다음 박자는 아무것도 하지 않는다.
  expect(await w.tick()).toEqual({ kind: "idle", reason: "session_live", runId: runs[0]!.runId });
  expect(w.sent).toHaveLength(1);
  expect(sessionRuns(w)).toHaveLength(1);
  // 송신 표식은 task_start에만 있다(세션은 D-90 밖).
  w.ledger.close();
  const raw = new Database(w.path);
  expect((raw.query("SELECT COUNT(*) AS n FROM start_dispatches").get() as { n: number }).n).toBe(0);
  raw.close();
});

test("교체: 정지 → 인수·규칙 확인 → 같은 커밋에서 앞 실행을 끝내고 다음 세션을 연다", async () => {
  const w = world();
  ruleCheck(w);
  await w.tick();
  const first = sessionRuns(w)[0]!.runId;
  must(w.ledger.recordStopInstruction({ runId: first, requestId: id(), action: "session_stop", stopGeneration: 0, now: NOW, reason: "daily_rotation" }));
  // 인수가 오기 전에는 기다린다.
  expect(await w.tick()).toEqual({ kind: "held", reason: "takeover_missing" });
  const h = handover(w, first);
  const result = await w.tick();
  expect(result).toMatchObject({ kind: "started", start: { kind: "sent", generation: 2 } });
  const next = sessionRuns(w).find((r) => r.runId !== first)!;
  expect(sessionRuns(w).map((r) => [r.runId, r.state, r.stopReceiptId])).toEqual([
    [first, "finalized", h.takeover.receiptId],
    [next.runId, "preparing", null],
  ]);
  expect(w.sent.at(-1)!.body).toMatchObject({ run_id: next.runId, takeover_receipt_id: h.takeover.receiptId, rule_check_id: h.check.reportId, generation_marker_digest: h.marker });
});

test("교체: 인수의 새 표식을 실은 규칙 확인이 없으면 옛 세대의 확인으로 시작하지 않는다", async () => {
  const w = world();
  ruleCheck(w);
  await w.tick();
  const first = sessionRuns(w)[0]!.runId;
  must(w.ledger.recordStopInstruction({ runId: first, requestId: id(), action: "session_stop", stopGeneration: 0, now: NOW, reason: "daily_rotation" }));
  const previous = w.ledger.getRun(first) as { value: { runGeneration: number } };
  must(w.ledger.applyReceipt(takeoverInput(first, digest("new-marker"), id()), { sender: SESSION_EXECUTOR, runGeneration: previous.value.runGeneration }));
  expect(await w.tick()).toEqual({ kind: "held", reason: "rule_check_missing" });
  expect(stateOf(w, first)).toBe("stopping");
  expect(sessionRuns(w)).toHaveLength(1);
});

// 같은 파드 안의 교체가 이어지는 경우. 세션 실행기는 인수하는 세대마다 그 세대의 표식을 실은 rule_present 하나를 인수와 함께 낸다
// (세션 실행기 쪽 계약, handover가 그 쌍을 적는다). 그 가정에서 감독의 교체 경로가 둘째·셋째 교체까지 막히지 않음을 본다.
test("교체가 이어져도 인수마다 새 표식의 규칙 확인으로 둘째·셋째 세션을 연다", async () => {
  const w = world();
  ruleCheck(w);
  expect(await w.tick()).toMatchObject({ kind: "started", start: { kind: "sent", generation: 1 } });
  let previous = sessionRuns(w)[0]!.runId;
  for (const generation of [2, 3]) {
    must(w.ledger.recordStopInstruction({ runId: previous, requestId: id(), action: "session_stop", stopGeneration: 0, now: NOW, reason: "daily_rotation" }));
    expect(await w.tick()).toEqual({ kind: "held", reason: "takeover_missing" });
    const h = handover(w, previous);
    expect(await w.tick()).toMatchObject({ kind: "started", start: { kind: "sent", generation } });
    const next = sessionRuns(w).find((r) => r.state === "preparing")!;
    expect([stateOf(w, previous), next.runId === previous]).toEqual(["finalized", false]);
    expect(w.sent.at(-1)!.body).toMatchObject({ run_id: next.runId, takeover_receipt_id: h.takeover.receiptId, rule_check_id: h.check.reportId, generation_marker_digest: h.marker });
    previous = next.runId;
  }
  expect(sessionRuns(w).map((r) => r.state)).toEqual(["finalized", "finalized", "preparing"]);
});

test("닿지 않은 시작: 시한 전에는 기다리고, 지나면 session_stop(session_broken)을 한 번 적어 다음 세대의 인수로 풀린다", async () => {
  const w = world();
  ruleCheck(w);
  w.setOutcome("no_connection");
  expect(await w.tick()).toMatchObject({ kind: "started", start: { kind: "recorded_not_sent", reason: "no_connection" } });
  const first = sessionRuns(w)[0]!.runId;
  w.setTime(NOW + SESSION_START_UNREACHED_MS - 1);
  expect(await w.tick()).toEqual({ kind: "idle", reason: "session_live", runId: first });
  w.setTime(NOW + SESSION_START_UNREACHED_MS);
  w.setOutcome("sent");
  expect(await w.tick()).toMatchObject({ kind: "stopped", stops: [{ runId: first, outcome: "stop_sent" }] });
  expect(stateOf(w, first)).toBe("stopping");
  expect(w.sent.map((e) => [e.header.action, (e.body as { reason?: string }).reason])).toEqual([["session_stop", "session_broken"]]);
  // 다음 박자는 정지를 다시 적지 않는다.
  expect(await w.tick()).toEqual({ kind: "held", reason: "takeover_missing" });
  expect(instructions(w).filter((i) => i.action === "session_stop")).toEqual([{ run_id: first, action: "session_stop", reason: "session_broken" }]);
  handover(w, first);
  expect(await w.tick()).toMatchObject({ kind: "started", start: { kind: "sent", generation: 2 } });
  expect(stateOf(w, first)).toBe("finalized");
});

test("접수 영수증이 있는 시작은 시한이 지나도 정지하지 않는다(닿은 시작)", async () => {
  const w = world();
  ruleCheck(w);
  await w.tick();
  const run = sessionRuns(w)[0]!;
  const read = w.ledger.unansweredInstructions();
  if (!read.known) throw new Error("미응답 지시를 읽지 못함");
  const requestId = read.value.instructions.find((i) => i.runId === run.runId && i.action === "session_start")!.requestId;
  const generation = (w.ledger.getRun(run.runId) as { value: { runGeneration: number } }).value.runGeneration;
  must(w.ledger.applyReceipt({ action: "receipt_accepted", instruction: "session_start", receiptId: id(), runId: run.runId, instructionRequestId: requestId, bodyDigest: digest("acc"), now: NOW }, { sender: SESSION_EXECUTOR, runGeneration: generation }));
  w.setTime(NOW + SESSION_START_UNREACHED_MS + 60_000);
  expect(await w.tick()).toEqual({ kind: "idle", reason: "session_live", runId: run.runId });
});

test("unknown_running: session_stop이 없으면 적고, 있으면 다시 적지 않는다", async () => {
  const w = world();
  ruleCheck(w);
  await w.tick();
  const first = sessionRuns(w)[0]!.runId;
  must(w.ledger.markLost(NOW));
  expect(stateOf(w, first)).toBe("unknown_running");
  expect(await w.tick()).toMatchObject({ kind: "stopped", stops: [{ runId: first, outcome: "stop_sent" }] });
  expect(stateOf(w, first)).toBe("stopping");
  // 정지 뒤 다시 끊겨 unknown_running이 돼도 정지는 하나다.
  must(w.ledger.markLost(NOW));
  expect(stateOf(w, first)).toBe("unknown_running");
  expect(await w.tick()).toEqual({ kind: "held", reason: "takeover_missing" });
  expect(instructions(w).filter((i) => i.action === "session_stop")).toHaveLength(1);
});

test("감독 재시작 뒤 이어가기: 남은 대기 세션 실행을 다시 쓰고, 살아 있는 세션에는 새로 접수·시작하지 않는다", async () => {
  const path = tempPath();
  const before = world(path);
  // 접수 뒤 시작 전에 끊긴 감독: 대기 세션 실행 하나가 남았다.
  const queued = must(before.ledger.admitRun(session({ executorId: SESSION_EXECUTOR }))).run;
  ruleCheck(before);
  before.ledger.close();
  const after = world(path);
  expect(await after.tick()).toMatchObject({ kind: "started", start: { kind: "sent", runId: queued.runId } });
  expect(sessionRuns(after).map((r) => [r.runId, r.state])).toEqual([[queued.runId, "preparing"]]);
  after.ledger.close();
  const again = world(path);
  expect(await again.tick()).toEqual({ kind: "idle", reason: "session_live", runId: queued.runId });
  expect(again.sent).toEqual([]);
  expect(sessionRuns(again)).toHaveLength(1);
});

test("시작할 수 없게 된 대기 세션 실행(기한 지남)은 지시 없이 닫고 다음 박자에 새로 접수한다", async () => {
  const w = world();
  const stale = must(w.ledger.admitRun(session({ executorId: SESSION_EXECUTOR, deadlineAt: NOW + 1_000 }))).run;
  ruleCheck(w);
  w.setTime(NOW + 2_000);
  expect(await w.tick()).toEqual({ kind: "started", start: { kind: "start_refused", runId: stale.runId, reason: "deadline_passed", next: "close_queued", closed: true } });
  expect(stateOf(w, stale.runId)).toBe("not_started");
  expect(instructions(w)).toEqual([]);
  expect(await w.tick()).toMatchObject({ kind: "started", start: { kind: "sent" } });
});

test("같은 실행기의 대기 세션 실행이 둘이면 시작하지 않는다", async () => {
  const w = world();
  must(w.ledger.admitRun(session({ executorId: SESSION_EXECUTOR })));
  must(w.ledger.admitRun(session({ executorId: SESSION_EXECUTOR })));
  ruleCheck(w);
  expect(await w.tick()).toEqual({ kind: "held", reason: "queued_ambiguous" });
  expect(instructions(w)).toEqual([]);
});

// ---- 하루 교체와 깨짐 보고(D-52) ----
// 기대 시각은 달력에서 정한다: 교체 기본값은 매일 04:00 Asia/Seoul(+09:00, 서머타임 없음)이고 진행 중인 턴에 최대 5분이다
// (supervisor.md §6·§11). NOW는 2027-01-15 08:00 UTC = 17:00 KST이고, 그 뒤 첫 경계는 2027-01-16 04:00 KST = 2027-01-15 19:00 UTC다.
const BOUNDARY = Date.UTC(2027, 0, 15, 19, 0, 0);
const WAIT = 5 * 60_000;
const DAY = 24 * 60 * 60_000;

// 세션 실행기가 낼 접수·시작 영수증을 적어 그 세션 실행을 running으로 올린다.
function makeRunning(w: World, runId: string, at: number) {
  const read = w.ledger.unansweredInstructions();
  if (!read.known) throw new Error("미응답 지시를 읽지 못함");
  const requestId = read.value.instructions.find((i) => i.runId === runId && i.action === "session_start")!.requestId;
  const sender = { sender: SESSION_EXECUTOR, runGeneration: (w.ledger.getRun(runId) as { value: { runGeneration: number } }).value.runGeneration };
  must(w.ledger.applyReceipt({ action: "receipt_accepted", instruction: "session_start", receiptId: id(), runId, instructionRequestId: requestId, bodyDigest: digest(`acc:${runId}`), now: at }, sender));
  must(w.ledger.applyReceipt({ action: "receipt_started", receiptId: id(), runId, instructionRequestId: requestId, bodyDigest: digest(`started:${runId}`), now: at }, sender));
  expect(stateOf(w, runId)).toBe("running");
}

// 세션 실행기의 깨짐 보고를 영수증 처리기(receipts.ts)와 같은 쓰기로 적는다.
function brokenReport(w: World, runId: string, at = NOW) {
  const reportId = id();
  const runGeneration = (w.ledger.getRun(runId) as { value: { runGeneration: number } }).value.runGeneration;
  const signal = { kind: "session_broken" as const, cause: "main_exited" as const, markerDigest: digest(`marker:${runId}`), observedAt: at };
  must(w.ledger.recordReport({ reportId, action: "report_session_broken", runId, bodyDigest: digest(`broken:${reportId}`), storedRef: null, resultDigest: null, signal, now: at }, { sender: SESSION_EXECUTOR, runGeneration }));
  return reportId;
}

const pendingBroken = (w: World) => (w.ledger.pendingReports() as { value: { reportId: string; action: string }[] }).value.filter((r) => r.action === "report_session_broken").map((r) => r.reportId);
const stopReasons = (w: World) => w.sent.filter((e) => e.header.action === "session_stop").map((e) => [(e.body as { run_id: string }).run_id, (e.body as { reason: string }).reason]);

async function runningSession(w: World, at = NOW) {
  ruleCheck(w);
  expect(await w.tick()).toMatchObject({ kind: "started", start: { kind: "sent" } });
  const runId = sessionRuns(w)[0]!.runId;
  makeRunning(w, runId, at);
  return runId;
}

test("교체 경계: 04:00 Asia/Seoul을 UTC 차이로 계산하고 서버의 로컬 시간대(TZ)와 무관하다", () => {
  expect(new Date(NOW).toISOString()).toBe("2027-01-15T08:00:00.000Z");
  const saved = process.env.TZ;
  try {
    for (const tz of ["UTC", "America/Los_Angeles", "Asia/Seoul", "Pacific/Kiritimati"]) {
      process.env.TZ = tz;
      expect([rotationBoundaryAt(NOW), rotationBoundaryAt(BOUNDARY - 1), rotationBoundaryAt(BOUNDARY), rotationBoundaryAt(BOUNDARY + DAY - 1)]).toEqual([
        BOUNDARY - DAY,
        BOUNDARY - DAY,
        BOUNDARY,
        BOUNDARY,
      ]);
    }
  } finally {
    if (saved === undefined) delete process.env.TZ;
    else process.env.TZ = saved;
  }
});

test("하루 교체: 경계 전에 시작한 running 세션은 경계 + 5분에 session_stop(daily_rotation) 하나를 적고, 새 세션은 같은 날 다시 교체하지 않는다", async () => {
  const w = world();
  const first = await runningSession(w);
  for (const at of [BOUNDARY - 1, BOUNDARY, BOUNDARY + WAIT - 1]) {
    w.setTime(at);
    expect(await w.tick()).toEqual({ kind: "idle", reason: "session_live", runId: first });
  }
  expect(stopReasons(w)).toEqual([]);
  w.setTime(BOUNDARY + WAIT);
  expect(await w.tick()).toMatchObject({ kind: "stopped", stops: [{ cause: "daily_rotation", runId: first, outcome: "stop_sent" }], settles: [] });
  expect(stopReasons(w)).toEqual([[first, "daily_rotation"]]);
  expect(await w.tick()).toEqual({ kind: "held", reason: "takeover_missing" });
  expect(instructions(w).filter((i) => i.action === "session_stop")).toEqual([{ run_id: first, action: "session_stop", reason: "daily_rotation" }]);
  // 다음 세대: 경계 뒤에 시작한 세션은 그날 밤까지 교체하지 않고 다음 경계 + 5분에 교체한다.
  handover(w, first);
  expect(await w.tick()).toMatchObject({ kind: "started", start: { kind: "sent", generation: 2 } });
  const second = sessionRuns(w).find((r) => r.state === "preparing")!.runId;
  makeRunning(w, second, BOUNDARY + WAIT);
  for (const at of [BOUNDARY + WAIT, BOUNDARY + 12 * 60 * 60_000, BOUNDARY + DAY + WAIT - 1]) {
    w.setTime(at);
    expect(await w.tick()).toEqual({ kind: "idle", reason: "session_live", runId: second });
  }
  w.setTime(BOUNDARY + DAY + WAIT);
  expect(await w.tick()).toMatchObject({ kind: "stopped", stops: [{ cause: "daily_rotation", runId: second, outcome: "stop_sent" }] });
  expect(stopReasons(w)).toEqual([
    [first, "daily_rotation"],
    [second, "daily_rotation"],
  ]);
});

test("하루 교체: 감독이 경계 동안 꺼져 있었어도 다시 뜬 감독이 장부에서 같은 판단을 하고, 정지를 적은 뒤의 재시작은 다시 적지 않는다", async () => {
  const path = tempPath();
  const before = world(path);
  const first = await runningSession(before);
  before.ledger.close();
  const after = world(path);
  after.setTime(BOUNDARY + 3 * 60 * 60_000);
  expect(await after.tick()).toMatchObject({ kind: "stopped", stops: [{ cause: "daily_rotation", runId: first, outcome: "stop_sent" }] });
  after.ledger.close();
  const again = world(path);
  again.setTime(BOUNDARY + 3 * 60 * 60_000 + 1);
  expect(await again.tick()).toEqual({ kind: "held", reason: "takeover_missing" });
  expect(again.sent).toEqual([]);
  expect(instructions(again).filter((i) => i.action === "session_stop")).toEqual([{ run_id: first, action: "session_stop", reason: "daily_rotation" }]);
});

// ---- 넣은 말의 잊음 ----
// 본체의 대화 기록은 넣은 말의 사본이다. 잊은 말과 만료가 닥친 말은 도는 턴을 기다리지 않고 세션째 버린다(supervisor.md §6의 1).
const HOUR = 60 * 60_000;
// 입력 하나를 받는다. 받은 차례가 순번(1부터)이다.
function received(w: World, expiresAt: number) {
  const requestId = id();
  const ref = `inbox/${requestId}`;
  must(w.ledger.enqueueInput({ requestId, source: "admin-dm", sourceRef: { ref, expiresAt }, receivedAt: NOW }));
  return { requestId, ref };
}
function forget(w: World, sourceRef: string, now: number) {
  const jobId = id();
  must(w.ledger.applyFrontDoorForget({ sender: "front-door", jobId, requestDigest: digest(`forget ${jobId}`), sourceRef, now }));
}
// 지금 세션이 그 순번까지 넣었다(inserted 영수증을 반영한 쓰기와 같다).
function insertedUpTo(w: World, seq: number) {
  const live = w.ledger.liveSession();
  if (!live.known || live.value === null) throw new Error("지금 세션이 없다");
  must(w.ledger.setProcessedSeq({ sessionId: live.value.sessionId, processedSeq: seq }));
}
const stoppedBy = async (w: World) => {
  const result = await w.tick();
  return result.kind === "stopped" ? result.stops.map((stop) => [stop.cause, stop.runId, stop.outcome]) : result;
};
// 정지한 세션의 다음 세션을 at에 시작해 running으로 올린다.
async function nextSession(w: World, previous: string, at: number) {
  w.setTime(at);
  handover(w, previous);
  expect(await w.tick()).toMatchObject({ kind: "started", start: { kind: "sent" } });
  const runId = sessionRuns(w).find((r) => r.state === "preparing")!.runId;
  makeRunning(w, runId, at);
  return runId;
}
async function idleAt(w: World, runId: string, times: readonly number[]) {
  for (const at of times) {
    w.setTime(at);
    expect(await w.tick(), new Date(at).toISOString()).toEqual({ kind: "idle", reason: "session_live", runId });
  }
}

test("잊음: 넣은 말 하나를 잊으면 바로 다음 박자에 정지하고, 새 세션은 그 말로 다시 정지하지 않는다. 취소만으로는 바뀌지 않는다", async () => {
  const w = world();
  const first = await runningSession(w);
  const said = [received(w, NOW + 168 * HOUR), received(w, NOW + 168 * HOUR)];
  insertedUpTo(w, 2);
  must(w.ledger.cancelInput(said[1]!.requestId, NOW));
  await idleAt(w, first, [NOW + 1]);
  forget(w, said[0]!.ref, NOW + 1);
  expect(await stoppedBy(w)).toEqual([["input_forgotten", first, "stop_sent"]]);
  // 굳은 계약 v1의 사유로 나간다.
  expect(stopReasons(w)).toEqual([[first, "daily_rotation"]]);
  expect(await w.tick()).toEqual({ kind: "held", reason: "takeover_missing" });
  const second = await nextSession(w, first, NOW + 2);
  received(w, NOW + 168 * HOUR);
  insertedUpTo(w, 3);
  // 다음 하루 교체까지 그대로다.
  await idleAt(w, second, [NOW + 2, NOW + 60_000, BOUNDARY + WAIT - 1]);
  w.setTime(BOUNDARY + WAIT);
  expect(await stoppedBy(w)).toEqual([["daily_rotation", second, "stop_sent"]]);
});

test("잊음: 앞 대화의 말에서 배운 문장을 받아 간 세션은 그 말을 잊으면 다음 박자에 한 번 바뀐다. 그 말을 취소하거나, 받아 간 적이 없으면 그대로다", async () => {
  for (const [name, serves, forgets] of [["받고 잊음", true, true], ["받고 취소", true, false], ["받지 않고 잊음", false, true]] as const) {
    const w = world();
    const served = createServed(w.ledger);
    Object.assign(w.ports, { served: served.forgotten });
    const first = await runningSession(w);
    const word = { requestId: id(), ref: `inbox/${id()}` };
    must(w.ledger.enqueueInput({ requestId: word.requestId, source: "admin", sourceRef: { ref: word.ref, expiresAt: NOW + 168 * HOUR }, receivedAt: NOW }));
    insertedUpTo(w, 1);
    const live = w.ledger.liveSession();
    if (!live.known || live.value === null) throw new Error("지금 세션이 없다");
    const noteId = id();
    expect(w.ledger.recordLearned({ noteId, kind: "fact", grade: "said", sessionId: live.value.sessionId, requestId: word.requestId, sources: [word.requestId], replaces: null, replacesDigest: null, replacing: null, now: NOW })).toEqual({ ok: true, outcome: "recorded" });
    w.setTime(BOUNDARY + WAIT);
    expect(await stoppedBy(w), name).toEqual([["daily_rotation", first, "stop_sent"]]);
    const second = await nextSession(w, first, BOUNDARY + WAIT);
    if (serves) served.serve(second, [noteId]);
    await idleAt(w, second, [BOUNDARY + HOUR]);
    if (forgets) forget(w, word.ref, BOUNDARY + HOUR);
    else must(w.ledger.cancelInput(word.requestId, BOUNDARY + HOUR));
    if (!serves || !forgets) {
      await idleAt(w, second, [BOUNDARY + HOUR, BOUNDARY + 2 * HOUR]);
      continue;
    }
    expect(await stoppedBy(w), name).toEqual([["input_forgotten", second, "stop_sent"]]);
    await idleAt(w, await nextSession(w, second, BOUNDARY + 2 * HOUR), [BOUNDARY + 2 * HOUR, BOUNDARY + 3 * HOUR]);
  }
});

test("잊음: 넣지 않은 대기 말을 잊으면 뒤의 말을 넣으며 지나갈 때 한 번만 바뀐다. 잇달아 잊은 말 둘도, 그사이 세션이 먼저 바뀌어도 헛교체는 한 번이다", async () => {
  for (const [name, swappedFirst] of [["그대로", false], ["앞말도 잊어 먼저 바뀜", true]] as const) {
    const w = world();
    let live = await runningSession(w);
    const first = received(w, NOW + 168 * HOUR);
    const waiting = [received(w, NOW + 168 * HOUR), received(w, NOW + 168 * HOUR)];
    received(w, NOW + 168 * HOUR);
    insertedUpTo(w, 1);
    for (const one of waiting) forget(w, one.ref, NOW);
    await idleAt(w, live, [NOW + 1, NOW + HOUR]);
    if (swappedFirst) {
      forget(w, first.ref, NOW + HOUR);
      expect(await stoppedBy(w), name).toEqual([["input_forgotten", live, "stop_sent"]]);
      live = await nextSession(w, live, NOW + HOUR);
      await idleAt(w, live, [NOW + HOUR]);
    }
    insertedUpTo(w, 4);
    expect(await stoppedBy(w), name).toEqual([["input_forgotten", live, "stop_sent"]]);
    const after = await nextSession(w, live, NOW + 2 * HOUR);
    received(w, NOW + 168 * HOUR);
    insertedUpTo(w, 5);
    await idleAt(w, after, [NOW + 2 * HOUR, NOW + 3 * HOUR]);
  }
});

test("만료는 교체의 까닭이 아니다: 넣은 말의 만료가 닥치거나 지나도 하루 교체까지 그대로다", async () => {
  const w = world();
  const first = await runningSession(w);
  const expiry = NOW + HOUR;
  for (const at of [NOW + 168 * HOUR, expiry, NOW + 30_000]) received(w, at);
  insertedUpTo(w, 3);
  await idleAt(w, first, [NOW + 1_000, NOW + 30_000, expiry - 60_000, expiry - 1, expiry, expiry + 60_000, BOUNDARY + WAIT - 1]);
  w.setTime(BOUNDARY + WAIT);
  expect(await stoppedBy(w)).toEqual([["daily_rotation", first, "stop_sent"]]);
});

test("넣은 말을 잊었는지 읽지 못한 박자는 잊은 말이 없는 세션과 같다: 하루 교체의 때면 그 박자에 정지한다. 잊은 말이 있으면 읽히는 박자에 정지한다", async () => {
  const answers: [string, () => unknown][] = [
    ["읽기 실패", () => ({ known: false, reason: "io" })],
    ["던짐", () => { throw new Error("장부"); }],
    ["세션 줄 없음", () => ({ known: true, value: null })],
    ["잊음 칸이 꼴 밖", () => ({ known: true, value: { expiresAt: null, forgotten: 1 } })],
  ];
  for (const [name, broken] of answers)
    for (const readable of [true, false]) {
      const w = world();
      const first = await runningSession(w);
      const said = received(w, NOW + 168 * HOUR);
      insertedUpTo(w, 1);
      forget(w, said.ref, NOW);
      const real = w.ledger.sessionSource;
      w.ledger.sessionSource = broken as never;
      await idleAt(w, first, [NOW + 1_000, BOUNDARY + WAIT - 1]);
      if (readable) w.ledger.sessionSource = real;
      else w.setTime(BOUNDARY + WAIT);
      expect(await stoppedBy(w), name).toEqual([[readable ? "input_forgotten" : "daily_rotation", first, "stop_sent"]]);
    }
});

test("깨짐 보고: running 세션에 session_stop(session_broken)을 적고 그 뒤에 보고를 마친다. 감독 재시작 뒤에도 장부의 반영 전 보고로 같은 일을 한다", async () => {
  const path = tempPath();
  const before = world(path);
  const first = await runningSession(before);
  const reportId = brokenReport(before, first);
  before.ledger.close();
  const w = world(path);
  expect(pendingBroken(w)).toEqual([reportId]);
  expect(await w.tick()).toMatchObject({ kind: "stopped", stops: [{ cause: "broken_report", runId: first, outcome: "stop_sent" }], settles: [{ reportId, outcome: "settled" }] });
  expect(stopReasons(w)).toEqual([[first, "session_broken"]]);
  expect(pendingBroken(w)).toEqual([]);
  expect(await w.tick()).toEqual({ kind: "held", reason: "takeover_missing" });
  expect(instructions(w).filter((i) => i.action === "session_stop")).toHaveLength(1);
});

test("깨짐 보고: 접수됐지만 시작되지 않은 preparing 세션도 정지한다", async () => {
  const w = world();
  ruleCheck(w);
  await w.tick();
  const run = sessionRuns(w)[0]!.runId;
  const read = w.ledger.unansweredInstructions();
  if (!read.known) throw new Error("미응답 지시를 읽지 못함");
  const requestId = read.value.instructions.find((i) => i.runId === run && i.action === "session_start")!.requestId;
  const generation = (w.ledger.getRun(run) as { value: { runGeneration: number } }).value.runGeneration;
  must(w.ledger.applyReceipt({ action: "receipt_accepted", instruction: "session_start", receiptId: id(), runId: run, instructionRequestId: requestId, bodyDigest: digest("acc"), now: NOW }, { sender: SESSION_EXECUTOR, runGeneration: generation }));
  expect(await w.tick()).toEqual({ kind: "idle", reason: "session_live", runId: run });
  const reportId = brokenReport(w, run);
  expect(await w.tick()).toMatchObject({ kind: "stopped", stops: [{ cause: "broken_report", runId: run, outcome: "stop_sent" }], settles: [{ reportId, outcome: "settled" }] });
  expect(stateOf(w, run)).toBe("stopping");
});

test("깨짐 보고: 이미 정지가 적힌 세션의 보고는 정지를 더 적지 않고 마치기만 한다", async () => {
  const w = world();
  const first = await runningSession(w);
  w.setTime(BOUNDARY + WAIT);
  expect(await w.tick()).toMatchObject({ kind: "stopped", stops: [{ cause: "daily_rotation" }] });
  const reportId = brokenReport(w, first, BOUNDARY + WAIT);
  expect(await w.tick()).toEqual({ kind: "reports_settled", settles: [{ reportId, outcome: "settled" }] });
  expect(pendingBroken(w)).toEqual([]);
  expect(stopReasons(w)).toEqual([[first, "daily_rotation"]]);
  expect(await w.tick()).toEqual({ kind: "held", reason: "takeover_missing" });
});

test("깨짐 보고: 정지를 적지 못하면 보고를 마치지 않고 남겨 다음 박자가 다시 정지한다", async () => {
  const w = world();
  const first = await runningSession(w);
  const reportId = brokenReport(w, first);
  // 난수를 못 얻으면 정지를 적지 못한다(stop_failed).
  const random = w.ports.random;
  (w.ports as { random: unknown }).random = { bytes: () => { throw new Error("난수 없음"); } };
  expect(await w.tick()).toEqual({ kind: "stopped", stops: [{ cause: "broken_report", runId: first, outcome: "stop_failed", failure: "random_unavailable" }], settles: [] });
  expect(pendingBroken(w)).toEqual([reportId]);
  (w.ports as { random: unknown }).random = random;
  expect(await w.tick()).toMatchObject({ kind: "stopped", stops: [{ cause: "broken_report", outcome: "stop_sent" }], settles: [{ reportId, outcome: "settled" }] });
});

// 접수됐지만 시작되지 않은 세션 실행의 시한. 기대 시각은 세션 실행기의 상한(src/session/config.ts SESSION_START_TIMING)과 계약의
// 전달 상한, 봉투 시한(session_start 발행 + 수명 + 시계 차이 안에서만 접수된다)에서 정한다.
const startRequestOf = (w: World, runId: string) => {
  const read = w.ledger.unansweredInstructions();
  if (!read.known) throw new Error("미응답 지시를 읽지 못함");
  return read.value.instructions.find((i) => i.runId === runId && i.action === "session_start")!.requestId;
};
const senderOf = (w: World, runId: string) => ({ sender: SESSION_EXECUTOR, runGeneration: (w.ledger.getRun(runId) as { value: { runGeneration: number } }).value.runGeneration });

// NOW에 session_start를 내고, 실행기의 접수 영수증을 장부가 at에 받은 세션 실행. 시작 지시의 요청 ID도 돌려준다(접수 뒤에는 미응답 목록에서 빠진다).
async function acceptedSession(w: World, at: number) {
  ruleCheck(w);
  expect(await w.tick()).toMatchObject({ kind: "started", start: { kind: "sent" } });
  const runId = sessionRuns(w)[0]!.runId;
  const requestId = startRequestOf(w, runId);
  must(w.ledger.applyReceipt({ action: "receipt_accepted", instruction: "session_start", receiptId: id(), runId, instructionRequestId: requestId, bodyDigest: digest(`acc:${runId}`), now: at }, senderOf(w, runId)));
  return { runId, requestId };
}

const started = (w: World, runId: string, requestId: string, at: number) =>
  w.ledger.applyReceipt({ action: "receipt_started", receiptId: id(), runId, instructionRequestId: requestId, bodyDigest: digest(`started:${runId}`), now: at }, senderOf(w, runId));

test("접수 뒤 시한: 세션 실행기의 상한 사본이 원본과 같고, 접수부터의 시한은 30초 + 120초 + 전달 10초 + 여유 20초 = 180초다", () => {
  expect(SESSION_EXECUTOR_START_WAIT).toEqual(SESSION_START_TIMING);
  expect(SESSION_ACCEPTED_START_MS).toBe(SESSION_START_TIMING.credentialWaitMs + SESSION_START_TIMING.bodyStartWaitMs + limits.DELIVERY_MAX_MS + 20_000);
  expect(SESSION_ACCEPTED_START_MS).toBe(180_000);
  // 발행 시각에서 재는 때는 가장 늦은 접수(봉투 시한 30초 + 시계 차이 1초)에서도 180초 뒤다.
  expect(SESSION_START_UNREACHED_MS).toBe(limits.MESSAGE_TTL_MS + limits.CLOCK_SKEW_MS);
  expect(SESSION_ACCEPTED_STOP_AFTER_MS).toBe(31_000 + 180_000);
});

test("접수 뒤 시한: 가장 늦게 접수한 세션도 접수 + 180초 전에는 기다리고, 그때 session_stop(session_broken) 하나를 적는다", async () => {
  const w = world();
  const acceptedAt = NOW + SESSION_START_UNREACHED_MS;
  const { runId } = await acceptedSession(w, acceptedAt);
  w.setTime(acceptedAt + 180_000 - 1);
  expect(await w.tick()).toEqual({ kind: "idle", reason: "session_live", runId });
  w.setTime(acceptedAt + 180_000);
  expect(await w.tick()).toMatchObject({ kind: "stopped", stops: [{ cause: "accepted_not_started", runId, outcome: "stop_sent" }], settles: [] });
  expect(stateOf(w, runId)).toBe("stopping");
  expect(stopReasons(w)).toEqual([[runId, "session_broken"]]);
  expect(w.ledger.liveSession()).toEqual({ known: true, value: null });
  // 한 실행에 정지는 하나다.
  w.setTime(acceptedAt + 180_000 + 60_000);
  expect(await w.tick()).toEqual({ kind: "held", reason: "takeover_missing" });
  expect(instructions(w).filter((i) => i.action === "session_stop")).toEqual([{ run_id: runId, action: "session_stop", reason: "session_broken" }]);
});

test("접수 뒤 시한의 근거는 session_start 발행 시각(instructions.issued_at)이다: 일찍 받은 접수 영수증도 같은 때에 정지한다", async () => {
  const w = world();
  const { runId } = await acceptedSession(w, NOW + 1);
  w.setTime(NOW + SESSION_ACCEPTED_STOP_AFTER_MS - 1);
  expect(await w.tick()).toEqual({ kind: "idle", reason: "session_live", runId });
  w.setTime(NOW + SESSION_ACCEPTED_STOP_AFTER_MS);
  expect(await w.tick()).toMatchObject({ kind: "stopped", stops: [{ cause: "accepted_not_started", runId, outcome: "stop_sent" }] });
});

test("접수 뒤 시한: 감독이 다시 떠도 장부에서 같은 때를 계산하고, 정지를 적은 뒤의 재시작은 다시 적지 않는다", async () => {
  const path = tempPath();
  const before = world(path);
  const { runId } = await acceptedSession(before, NOW + 1_000);
  before.ledger.close();
  const after = world(path);
  after.setTime(NOW + SESSION_ACCEPTED_STOP_AFTER_MS - 1);
  expect(await after.tick()).toEqual({ kind: "idle", reason: "session_live", runId });
  after.ledger.close();
  const again = world(path);
  again.setTime(NOW + SESSION_ACCEPTED_STOP_AFTER_MS);
  expect(await again.tick()).toMatchObject({ kind: "stopped", stops: [{ cause: "accepted_not_started", runId, outcome: "stop_sent" }] });
  again.ledger.close();
  const later = world(path);
  later.setTime(NOW + SESSION_ACCEPTED_STOP_AFTER_MS + 60 * 60_000);
  expect(await later.tick()).toEqual({ kind: "held", reason: "takeover_missing" });
  expect(later.sent).toEqual([]);
  expect(instructions(later).filter((i) => i.action === "session_stop")).toEqual([{ run_id: runId, action: "session_stop", reason: "session_broken" }]);
});

test("접수 뒤 시한: 시한 전에 시작 영수증이 오면 running이 되어 정지하지 않는다", async () => {
  const w = world();
  const { runId, requestId } = await acceptedSession(w, NOW + 1_000);
  must(started(w, runId, requestId, NOW + SESSION_ACCEPTED_STOP_AFTER_MS - 1));
  w.setTime(NOW + SESSION_ACCEPTED_STOP_AFTER_MS);
  expect(await w.tick()).toEqual({ kind: "idle", reason: "session_live", runId });
  expect(stateOf(w, runId)).toBe("running");
  expect(stopReasons(w)).toEqual([]);
});

test("접수 뒤 시한: 정지를 적은 뒤 늦게 온 시작 영수증은 받아 적기만 하고 stopping을 되돌리지 않으며, 다음 세대의 인수로 풀린다", async () => {
  const w = world();
  const { runId, requestId } = await acceptedSession(w, NOW + 1_000);
  w.setTime(NOW + SESSION_ACCEPTED_STOP_AFTER_MS);
  expect(await w.tick()).toMatchObject({ kind: "stopped", stops: [{ cause: "accepted_not_started", runId, outcome: "stop_sent" }] });
  w.setTime(NOW + SESSION_ACCEPTED_STOP_AFTER_MS + 1);
  expect(started(w, runId, requestId, NOW + SESSION_ACCEPTED_STOP_AFTER_MS + 1)).toMatchObject({ ok: true });
  const run = (w.ledger.getRun(runId) as { value: { state: string; startedReceiptId: string | null } }).value;
  expect([run.state, run.startedReceiptId !== null]).toEqual(["stopping", true]);
  expect(w.ledger.liveSession()).toEqual({ known: true, value: null });
  expect(await w.tick()).toEqual({ kind: "held", reason: "takeover_missing" });
  expect(stopReasons(w)).toEqual([[runId, "session_broken"]]);
  handover(w, runId);
  expect(await w.tick()).toMatchObject({ kind: "started", start: { kind: "sent", generation: 2 } });
  expect(stateOf(w, runId)).toBe("finalized");
});

test("비상 정지 뒤 풀기: running 세션이 있을 때 건 정지도 풀리고, 다시 뜬 감독이 옛 세대의 세션을 정지·인수로 닫고 새 실행 세대의 세션을 연다", async () => {
  const path = tempPath();
  const frontDoor = <E extends { stopGeneration: number }>(action: string, extra: E, now: number) => {
    const jobId = id();
    return { sender: "front-door", jobId, requestDigest: digest(`${action} ${jobId}`), ...extra, now };
  };
  const live = world(path);
  const { runId: first, requestId } = await acceptedSession(live, NOW);
  must(started(live, first, requestId, NOW));
  expect(stateOf(live, first)).toBe("running");
  must(live.ledger.applyFrontDoorStopPrepare(frontDoor("stop_prepare", { stopGeneration: 1 }, NOW + 1)));
  must(live.ledger.applyFrontDoorStopCommit(frontDoor("stop_commit", { stopGeneration: 1 }, NOW + 2)));
  expect(await live.tick()).toEqual({ kind: "not_run", reason: "intake_closed" });
  live.ledger.close();

  // 정지 중에 감독이 다시 뜬다: 복원 3단계가 종료 확인 없는 세션을 unknown_running으로 옮기고, 정지라 접수는 열리지 않는다(world의 ready가 허가를 시도한다).
  const stopped = world(path);
  must(stopped.ledger.markLost(NOW + 3));
  expect(stateOf(stopped, first)).toBe("unknown_running");
  expect(stopped.ledger.intakeOpen()).toBe(false);
  const prepared = must(stopped.ledger.applyFrontDoorReleasePrepare(frontDoor("release_prepare", { stopGeneration: 1 }, NOW + 4)));
  expect(prepared.job).toMatchObject({ outcome: "prepared", executionGeneration: 2 });
  const committed = must(stopped.ledger.applyFrontDoorReleaseCommit(frontDoor("release_commit", { stopGeneration: 1, executionGeneration: 2 }, NOW + 5)));
  expect(committed.job.outcome).toBe("released");
  stopped.ledger.close();

  // 풀기 확정 뒤 다시 뜬 감독(100): 정지가 아니라 접수가 열린다.
  const after = world(path);
  after.setTime(NOW + 10);
  expect(after.ledger.intakeOpen()).toBe(true);
  expect(after.ledger.runEpoch()).toEqual({ known: true, value: 2 });
  // 박자가 옛 세션에 session_stop(unknown_running)을 적어 보낸다. 머리의 실행 세대는 옛 실행의 세대 1이고, 그 실행을 세대 1로 아는
  // 세션 실행기의 검증(정지 세대 1)을 지난다.
  expect(await after.tick()).toMatchObject({ kind: "stopped", stops: [{ cause: "unknown_running", runId: first, outcome: "stop_sent" }] });
  expect(stateOf(after, first)).toBe("stopping");
  const stop = after.sent.at(-1)!;
  expect([stop.header.action, stop.header.recipient, stop.header.run_generation, stop.header.stop_generation]).toEqual(["session_stop", SESSION_EXECUTOR, 1, 1]);
  const verified = await verifyEnvelope(stop, {
    now: NOW + 10,
    expectedRecipient: SESSION_EXECUTOR,
    publicKeyFor: (sender) => (sender === "supervisor" ? keys.publicKey : undefined),
    stopGeneration: 1,
    runGeneration: (runId) => (runId === first ? 1 : undefined),
    nonces: { consume: async () => true },
  });
  expect(verified).toMatchObject({ ok: true, action: "session_stop" });
  // 다음 세대가 옛 실행의 세대로 인수 영수증을 내고(src/session/generation.ts) 그 세대의 규칙 확인과 함께 오면 새 세션이 시작한다.
  expect(await after.tick()).toEqual({ kind: "held", reason: "takeover_missing" });
  const h = handover(after, first);
  expect(await after.tick()).toMatchObject({ kind: "started", start: { kind: "sent", generation: 2 } });
  const next = sessionRuns(after).find((r) => r.runId !== first)!;
  expect(sessionRuns(after).map((r) => [r.runId, r.state, r.stopReceiptId])).toEqual([
    [first, "finalized", h.takeover.receiptId],
    [next.runId, "preparing", null],
  ]);
  expect(after.ledger.getRun(next.runId)).toMatchObject({ known: true, value: { runGeneration: 2 } });
  expect(after.ledger.liveSession()).toMatchObject({ known: true, value: { runId: next.runId, generation: 2 } });
  expect(after.sent.at(-1)!.header).toMatchObject({ action: "session_start", run_generation: 2, stop_generation: 1 });
});

test("접수 뒤 시한: 세션 대상이 없으면(정책 null) 시한이 지난 실행이 있어도 아무것도 적지 않는다", async () => {
  const w = world();
  const { runId } = await acceptedSession(w, NOW + 1_000);
  const late = NOW + SESSION_ACCEPTED_STOP_AFTER_MS + 60_000;
  w.setTime(late);
  expect(await sessionTick(w.ports, null, late)).toEqual({ kind: "not_run", reason: "no_session_target" });
  expect(stateOf(w, runId)).toBe("preparing");
  expect(instructions(w).filter((i) => i.action === "session_stop")).toEqual([]);
  expect(w.sent.filter((e) => e.header.action === "session_stop")).toEqual([]);
});

// ---- 계정을 고르는 감독 ----

const PICKED = (account: string) => ({ account, method: "subscription" }) as const;
// 고르는 함수를 넘긴 박자. answers의 답을 차례로 주고 마지막 답을 되풀이한다. asked는 부른 수, reads는 자격 참조를 물은 계정이다.
function choosing(w: World, ...answers: ReturnType<NonNullable<SessionLoopPolicy["selectAccount"]>>[]) {
  return choosingWith(w, {}, ...answers);
}
function choosingWith(w: World, over: Partial<SessionLoopPorts>, ...answers: ReturnType<NonNullable<SessionLoopPolicy["selectAccount"]>>[]) {
  const seen = { asked: 0, reads: [] as string[], unknown: false };
  const ports: SessionLoopPorts = {
    ...w.ports,
    credentials: { reference: async ({ account, method }) => (seen.reads.push(account), seen.unknown ? { known: false } : { known: true, credential: { account, method, revision: `rev-${account}`, digest: digest(account) } }) },
    ...over,
  };
  const selectAccount = () => answers[Math.min(seen.asked++, answers.length - 1)]!;
  return { seen, tick: () => sessionTick(ports, { ...POLICY, selectAccount }, NOW) };
}
const REF = (account: string) => ({ account, method: "subscription", revision: `rev-${account}`, digest: digest(account) });
const accounts = (w: World) => (w.ledger.listRuns() as { value: { state: string; credential: { account: string } }[] }).value.map((r) => [r.credential.account, r.state]);

test("계정 고르기: 고른 계정으로 접수하고 시작한다. 연결과 증거보다 먼저 묻고, 자격 참조를 읽은 박자만 한 번 더 묻고, 정지와 도는 세션에서 끝난 박자는 묻지 않는다", async () => {
  const w = world();
  const c = choosing(w, PICKED("acct-b"), PICKED("acct-b"), PICKED("acct-b"), PICKED("acct-b"), PICKED("acct-c"));
  expect(await c.tick()).toEqual({ kind: "held", reason: "rule_check_missing" });
  w.setLinked(false);
  ruleCheck(w);
  expect(await c.tick()).toEqual({ kind: "held", reason: "executor_not_linked" });
  expect(c.seen).toMatchObject({ asked: 2, reads: [] });
  w.setLinked(true);
  expect(await c.tick()).toMatchObject({ kind: "started", start: { kind: "sent" } });
  expect(c.seen).toMatchObject({ asked: 4, reads: ["acct-b"] });
  expect(accounts(w)).toEqual([["acct-b", "preparing"]]);
  expect(w.sent.map((e) => (e.body as { credential: unknown }).credential)).toEqual([{ account: "acct-b", method: "subscription", revision: "rev-acct-b", digest: digest("acct-b") }]);
  // 도는 세션은 고른 계정이 바뀌어도 그대로다.
  expect(await c.tick()).toMatchObject({ kind: "idle" });
  must(w.ledger.recordStopInstruction({ runId: sessionRuns(w)[0]!.runId, requestId: id(), action: "session_stop", stopGeneration: 0, now: NOW, reason: "daily_rotation" }));
  expect(c.seen.asked).toBe(4);
  expect(await c.tick()).toEqual({ kind: "held", reason: "takeover_missing" });
  expect(c.seen.asked).toBe(5);
});

test("계정 고르기: 실행기가 끊겼거나 증거가 없어도 고를 계정이 없으면 그 까닭을 낸다. 고르지 않는 감독은 연결의 까닭 그대로다", async () => {
  const w = world();
  const held = { reason: "all_blocked", opensAt: NOW + 1 } as const;
  const c = choosing(w, held);
  expect(await c.tick()).toEqual({ kind: "held", reason: "all_blocked" });
  w.setLinked(false);
  expect(await c.tick()).toEqual({ kind: "held", reason: "all_blocked" });
  expect(await w.tick()).toEqual({ kind: "held", reason: "executor_not_linked" });
});

test("계정 고르기: 기다릴 까닭이면 고르기의 답 그대로를 blocked에 한 번 넘기고, 그 자리가 던져도 박자의 답은 같다. 계정을 골랐거나 박자가 닫혔거나 고르지 않는 감독이면 부르지 않는다", async () => {
  const held = { reason: "all_blocked", opensAt: null, locked: true } as const;
  const w = world();
  const given: unknown[] = [];
  const blocked = (hold: unknown) => {
    given.push(hold);
    throw new Error("안내를 내지 못했다");
  };
  const c = choosingWith(w, { blocked }, held, PICKED("acct-a"));
  expect(await c.tick()).toEqual({ kind: "held", reason: "all_blocked" });
  expect(given).toEqual([held]);
  await c.tick();
  expect(await choosingWith(w, { blocked, beatValid: () => false }, held).tick()).toEqual({ kind: "held", reason: "all_blocked" });
  await sessionTick({ ...w.ports, blocked }, POLICY, NOW);
  expect(given).toHaveLength(1);
});

test("계정 고르기: 기다릴 까닭이면 접수도 시작도 하지 않고 그 까닭을 낸다. 대기 실행도 그대로 두고, 고를 수 있게 되면 시작한다", async () => {
  for (const reason of ["all_blocked", "failure_unrecorded", "account_switch_capped"] as const) {
    const w = world();
    ruleCheck(w);
    const c = choosing(w, { reason, opensAt: null }, { reason, opensAt: null }, PICKED("acct-a"));
    expect(await c.tick()).toEqual({ kind: "held", reason });
    expect(accounts(w)).toEqual([]);
    must(w.ledger.admitRun(session({ credential: REF("acct-a") })));
    expect(await c.tick()).toEqual({ kind: "held", reason });
    expect([accounts(w), w.sent, c.seen.reads]).toEqual([[["acct-a", "queued"]], [], []]);
    expect(await c.tick()).toMatchObject({ kind: "started", start: { kind: "sent" } });
    expect(accounts(w)).toEqual([["acct-a", "preparing"]]);
  }
});

test("계정 고르기: 대기 실행의 계정이나 방식이 고른 것과 다르면 지시 없이 닫고, 다음 박자가 고른 계정으로 새로 접수한다", async () => {
  for (const credential of [{ ...CREDENTIAL, account: "acct-b" }, { ...CREDENTIAL, method: "api_key" }]) {
    const w = world();
    ruleCheck(w);
    const queued = must(w.ledger.admitRun(session({ credential }))).run.runId;
    const c = choosing(w, PICKED("acct-a"));
    expect(await c.tick()).toEqual({ kind: "stopped", stops: [{ cause: "queued_unstartable", runId: queued, outcome: "queued_closed" }], settles: [] });
    expect([accounts(w), w.sent, c.seen.reads]).toEqual([[[credential.account, "not_started"]], [], []]);
    expect(await c.tick()).toMatchObject({ kind: "started", start: { kind: "sent" } });
    expect(accounts(w)).toEqual([[credential.account, "not_started"], ["acct-a", "preparing"]]);
  }
});

test("계정 고르기: 대기 실행의 판이나 지문이 지금 값과 다르면 닫고 지금 값으로 새로 접수한다. 지금 값을 모르면 그대로 두고 기다린다", async () => {
  for (const old of [{ ...REF("acct-a"), revision: "rev-old" }, { ...REF("acct-a"), digest: digest("old") }]) {
    const w = world();
    ruleCheck(w);
    const queued = must(w.ledger.admitRun(session({ credential: old }))).run.runId;
    const c = choosing(w, PICKED("acct-a"));
    c.seen.unknown = true;
    expect(await c.tick()).toEqual({ kind: "held", reason: "credential_unknown" });
    expect(accounts(w)).toEqual([["acct-a", "queued"]]);
    c.seen.unknown = false;
    expect(await c.tick()).toEqual({ kind: "stopped", stops: [{ cause: "queued_unstartable", runId: queued, outcome: "queued_closed" }], settles: [] });
    expect(await c.tick()).toMatchObject({ kind: "started", start: { kind: "sent" } });
    expect(w.sent.map((e) => (e.body as { credential: unknown }).credential)).toEqual([REF("acct-a")]);
  }
});

const MINUTE = 60_000;
// 실제 고르기를 이은 박자. 계정 셋이 모두 켜져 있고 차례는 names다. gate.reading을 넣으면 자격 참조를 읽는 동안 부른다.
const names = ["acct-a", "acct-b", "acct-c"];
function rotating(w: World) {
  const registry = { source: "file", creditsEnabled: false, registered: names.map((account) => ({ account, method: "subscription", enabled: true })), orders: { orchestrator: { credits: [], subscriptions: names } } } as unknown as AccountRegistry;
  let at = NOW;
  const gate = { valid: true, pending: false, reading: async (): Promise<void> => {} };
  const selectAccount = createSessionSelect({ ledger: w.ledger, registry, clock: { peek: () => ({ state: "ok", at }) }, failurePending: () => gate.pending, dayStart: () => NOW - 1 });
  const ports: SessionLoopPorts = { ...w.ports, credentials: { reference: async ({ account }) => (await gate.reading(), { known: true, credential: REF(account) }) }, beatValid: () => gate.valid };
  // 지금 세션의 턴이 그 까닭으로 실패하고, 그 세션을 끝낸 다음 세대가 인수했다.
  const fails = (error: "authentication_failed" | "rate_limit") => {
    const { runId } = sessionRuns(w).at(-1)!;
    const verdict = judgeFailure("subscription", { tool: "interactive", event: "StopFailure", error });
    must(w.ledger.recordAccountFailure({ runId, cause: error === "rate_limit" ? error : "subscription_auth_failed", block: blockAfter(verdict, "orchestrator", at, null)!, failedAt: at, now: at }));
    must(w.ledger.recordStopInstruction({ runId, requestId: id(), action: "session_stop", stopGeneration: 0, now: at, reason: "session_broken" }));
    handover(w, runId);
  };
  // 접수한 직후 박자가 닫혀 시작하지 못한 실행을 남긴다.
  const admitsOnly = async () => {
    const { admitRun } = w.ledger;
    w.ledger.admitRun = (input) => { gate.valid = false; return admitRun.call(w.ledger, input); };
    await tick();
    w.ledger.admitRun = admitRun;
    gate.valid = true;
  };
  const tick = () => sessionTick(ports, { ...POLICY, deadlineMs: 24 * 60 * MINUTE, selectAccount }, at);
  const minute = (n: number) => w.setTime((at = NOW + n * MINUTE));
  return { gate, tick, minute, fails, admitsOnly };
}
const SENT = { kind: "started", start: { kind: "sent" } };

test("계정 고르기: 접수한 뒤 61분을 줄 서 있다가 시작한 세션도 시작한 때부터 한 시간은 저절로 또 바꾸지 않는다", async () => {
  const w = world();
  const { tick, minute, fails, admitsOnly } = rotating(w);
  ruleCheck(w);
  expect(await tick()).toMatchObject(SENT);
  minute(1);
  fails("authentication_failed");
  await admitsOnly();
  expect(accounts(w).at(-1)).toEqual(["acct-b", "queued"]);
  minute(62);
  expect(await tick()).toMatchObject(SENT);
  minute(63);
  fails("authentication_failed");
  expect(await tick()).toEqual({ kind: "held", reason: "account_switch_capped" });
  minute(62 + 60 - 1 / MINUTE);
  expect(await tick()).toEqual({ kind: "held", reason: "account_switch_capped" });
  minute(62 + 60);
  expect(await tick()).toMatchObject(SENT);
  expect(accounts(w).map(([account]) => account)).toEqual(names);
});

test("계정 고르기: 여는 세션마다 풀리는 시각을 모르는 한도에 걸리면 막힌 적 없는 계정으로 넘어가고, 모두 걸린 뒤에는 방금 실패한 계정의 다음부터 차례로 돌아 셋째에도 차례가 온다", async () => {
  const w = world();
  const { tick, minute, fails } = rotating(w);
  ruleCheck(w);
  // 세션 실행기의 새로 열기 간격(session/failed-turns.ts)에 인수 1분을 더한 때다.
  const opens = [[0, "acct-a"], [12, "acct-b"], [44, "acct-b"], [106, "acct-c"], [168, "acct-a"], [230, "acct-b"], [292, "acct-c"]] as const;
  for (const [n, account] of opens) {
    minute(n);
    expect([n, await tick()]).toMatchObject([n, SENT]);
    expect([n, accounts(w).at(-1)]).toEqual([n, [account, "preparing"]]);
    minute(n + 1);
    fails("rate_limit");
  }
});

test("계정 고르기: 자격 참조를 읽는 사이 고를 계정이 바뀌면 그 박자는 접수도 시작도 하지 않고, 다음 박자가 바뀐 계정으로 연다", async () => {
  for (const queued of [true, false]) {
    const w = world();
    const { gate, tick, minute, fails, admitsOnly } = rotating(w);
    ruleCheck(w);
    expect(await tick()).toMatchObject(SENT);
    minute(1);
    fails("authentication_failed");
    if (queued) await admitsOnly();
    const [before, sent] = [accounts(w), w.sent.length];
    let release = (): void => {};
    gate.reading = () => new Promise((resolve) => (release = resolve));
    const during = async (change: () => void) => {
      const beat = tick();
      change();
      release();
      return beat;
    };
    expect(await during(() => void (gate.pending = true))).toEqual({ kind: "held", reason: "failure_unrecorded" });
    gate.pending = false;
    expect(await during(() => must(w.ledger.setAccountPick({ seat: "orchestrator", ...PICKED("acct-c"), pickedAt: NOW, until: NOW + 60 * MINUTE, now: NOW })))).toEqual({ kind: "held", reason: "account_changed" });
    expect([queued, accounts(w), w.sent.length]).toEqual([queued, before, sent]);
    gate.reading = async () => {};
    if (queued) expect(await tick()).toMatchObject({ kind: "stopped", stops: [{ cause: "queued_unstartable", outcome: "queued_closed" }] });
    expect(await tick()).toMatchObject(SENT);
    expect(accounts(w).at(-1)).toEqual(["acct-c", "preparing"]);
  }
});

test("계정 고르기: 고른 계정의 자격을 모르면 기다리고, 고정 계정이나 다른 계정의 자격을 묻지 않는다", async () => {
  const w = world();
  ruleCheck(w);
  const c = choosing(w, PICKED("acct-b"));
  c.seen.unknown = true;
  expect(await c.tick()).toEqual({ kind: "held", reason: "credential_unknown" });
  expect([accounts(w), c.seen.reads]).toEqual([[], ["acct-b"]]);
});

test("계정을 고르지 않는 감독: 접수의 입력은 고정 계정이고, 대기 실행의 계정이 달라도 그대로 시작한다", async () => {
  const w = world();
  const { admitRun } = w.ledger;
  const inputs: unknown[] = [];
  w.ledger.admitRun = (input) => (inputs.push(input), admitRun.call(w.ledger, input));
  ruleCheck(w);
  await w.tick();
  expect(inputs).toEqual([
    { kind: "session", runId: expect.any(String), dedupeKey: null, inputRequestId: null, role: null, snapshotDigest: null, inputDigest: null, profileRevision: "profile-1", policyRevision: "policy-1", executorId: SESSION_EXECUTOR, credential: CREDENTIAL, deadlineAt: NOW + 600_000, budgetLeft: 0, now: NOW },
  ]);
  const other = world();
  ruleCheck(other);
  must(other.ledger.admitRun(session({ credential: { ...CREDENTIAL, account: "acct-b" } })));
  expect(await other.tick()).toMatchObject({ kind: "started", start: { kind: "sent" } });
  expect(accounts(other)).toEqual([["acct-b", "preparing"]]);
});

// ---- 자기 실패로 계정이 막힌 세션 ----

test("계정 막힘: 도는 세션에 session_stop(account_switch) 하나를 적고, 다음 박자에 고르기의 답을 blocked에 넘긴다. 인수가 오면 고른 계정으로 새 세션을 연다", async () => {
  const w = world();
  const first = await runningSession(w);
  const asked: unknown[] = [];
  const holds: unknown[] = [];
  let blocked = false;
  const over = { accountBlocked: (...given: unknown[]) => (asked.push(given), blocked), blocked: (hold: unknown) => void holds.push(hold) };
  const held = { reason: "all_blocked", opensAt: null } as const;
  const c = choosingWith(w, over, held, PICKED("acct-b"));
  expect(await c.tick()).toEqual({ kind: "idle", reason: "session_live", runId: first });
  expect(asked).toEqual([[first, NOW]]);
  blocked = true;
  expect(await c.tick()).toMatchObject({ kind: "stopped", stops: [{ cause: "account_blocked", runId: first, outcome: "stop_sent" }], settles: [] });
  expect(holds).toEqual([]);
  expect(await c.tick()).toEqual({ kind: "held", reason: "all_blocked" });
  expect(holds).toEqual([held]);
  handover(w, first);
  expect(await c.tick()).toMatchObject({ kind: "started", start: { kind: "sent", generation: 2 } });
  expect(accounts(w)).toEqual([["acct-a", "finalized"], ["acct-b", "preparing"]]);
  expect(stopReasons(w)).toEqual([[first, "account_switch"]]);
  // 시작하고 있는 세션에는 묻지 않는다.
  const before = asked.length;
  expect(await c.tick()).toMatchObject({ kind: "idle", reason: "session_live" });
  expect(asked).toHaveLength(before);
});

test("계정 막힘: 하루 교체, 잊음, 깨짐 보고와 겹치면 그 까닭의 정지 하나만 적히고, 다시 뜬 감독도 더 적지 않는다", async () => {
  for (const cause of ["daily_rotation", "input_forgotten", "broken_report"] as const) {
    const path = tempPath();
    const w = world(path);
    const first = await runningSession(w);
    const ticking = (on: World) => sessionTick({ ...on.ports, accountBlocked: () => true }, POLICY, BOUNDARY + WAIT);
    if (cause === "input_forgotten") {
      const said = received(w, NOW + 168 * HOUR);
      insertedUpTo(w, 1);
      forget(w, said.ref, NOW);
    }
    if (cause === "broken_report") brokenReport(w, first);
    w.setTime(BOUNDARY + WAIT);
    expect(await ticking(w)).toMatchObject({ kind: "stopped", stops: [{ cause, runId: first, outcome: "stop_sent" }] });
    w.ledger.close();
    const again = world(path);
    again.setTime(BOUNDARY + WAIT);
    expect(await ticking(again), cause).toEqual({ kind: "held", reason: "takeover_missing" });
    expect(instructions(again).filter((i) => i.action === "session_stop"), cause).toHaveLength(1);
    expect(again.sent).toEqual([]);
  }
});
