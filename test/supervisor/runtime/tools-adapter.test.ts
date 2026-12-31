// 도구 어댑터(src/supervisor/runtime/tools-adapter.ts). 실제 임시 장부(공개 함수로만)와 실제 처리기(handleToolCall)·실제 취소 어댑터로 돈다.
// 장부가 던지거나 꼴이 틀린 줄을 주는 칸만 장부의 같은 함수를 감싼 대역으로 만든다(실제 장부는 손상 없이 그런 답을 내지 않는다).
// 장부 포트를 보는 시험은 세션·질문 저장·입력 고정을 대역(opened)으로 둔다. liveSession을 장부로 지나는 길은 "지금 세션" 묶음이 실제
// 장부의 세션 시작(startSession)으로, 질문을 저장하고 대조하는 길은 "질문" 묶음이 실제 파일 보관소로 본다.
import { expect, spyOn, test } from "bun:test";
import { generateKeyPairSync, getRandomValues } from "node:crypto";
import { existsSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildBundle, readBundle } from "../../../src/author/bundle.ts";
import { COMMANDS } from "../../../src/author/commands.ts";
import { gitBlobSha, gitTreeSha } from "../../../src/author/git-object.ts";
import { HOMELAB_SMOKE, requestText } from "../../../src/author/request.ts";
import { resultOf } from "../../../src/author/result.ts";
import { canonicalJson, type Envelope, type Result, resultDigest, sealEnvelope } from "../../../src/contract/v1/index.ts";
import { type Ledger, REFUSALS } from "../../../src/ledger/index.ts";
import { RESTORE_KEY } from "../../../src/ledger/ledger.ts";
import type { CancelDelivery } from "../../../src/supervisor/dispatch/cancel.ts";
import type { ReplySessionPort } from "../../../src/supervisor/frontdoor/reply-tool.ts";
import { briefReader, CLOSED_PORTS, createToolPorts, LINKED_PORTS, liveSessionPort, type ToolAdapterDeps, type ToolLedger } from "../../../src/supervisor/runtime/tools-adapter.ts";
import { createFileResultBackend } from "../../../src/supervisor/scheduler/result-store-file.ts";
import { deleteStored, readBrief, readStored, type ResultBackend, resultBody, storeBrief, storeResult, sweepBriefs, sweepResults, sweepStored } from "../../../src/supervisor/scheduler/result-store.ts";
import { handleToolCall, type ToolAnswer, type ToolCallContext, type ToolLedgerPort, type ToolPorts } from "../../../src/supervisor/scheduler/tools.ts";
import { artifactRef, sha256Hex } from "../../../src/transport/artifact.ts";
import { readText } from "../../files.ts";
import { digest, id, must, NOW, open, ready, ruleCheckInput, SESSION_EXECUTOR, session, tempDir, tempPath, worker } from "../../ledger/helpers.ts";
import * as plants from "../../secret-scan/plants.ts";

// ID·digest·키는 이 시험이 고른 값이다. 운영값이 아니다.
const A = "aaaaaaaa-0000-4000-8000-000000000001";
const B = "bbbbbbbb-0000-4000-8000-000000000002";
const STRANGER = "cccccccc-0000-4000-8000-000000000003";
const SRC_A = "inbox/aaaaaaaa-1111-4000-8000-000000000001";
const SRC_B = "inbox/bbbbbbbb-1111-4000-8000-000000000002";
const SRC_OTHER = "inbox/dddddddd-1111-4000-8000-000000000004";
const D1 = digest("input one");
const SESSION = { id: "session-1", generation: 1 };
const MISSING = "eeeeeeee-0000-4000-8000-00000000000e";
const keys = generateKeyPairSync("ed25519");
const NAMES = ["liveSession", "findToolRequest", "readToolRequest", "recordToolRequest", "cancelToolRequest", "unansweredInstructions", "inputSource", "toolRequestResult", "peekForgottenBesideStrict"] as const;
type Name = (typeof NAMES)[number];
type Fn = (...args: never[]) => unknown;

const keyOf = (owner: string) => `start_worker:${owner}:diagnose`;

interface World {
  ledger: Ledger;
  ports: ToolPorts;
  // 장부 함수를 부른 차례(이름).
  calls: Name[];
  // 이름마다 대역. 비어 있으면 실제 장부의 함수다.
  over: Partial<Record<Name, Fn>>;
  events: CancelDelivery[];
  sent: Envelope[];
  // 질문이 놓이는 실제 폴더와, 메서드마다 끼울 수 있는 대역.
  dir: string;
  results: ResultBackend;
  store: Partial<ResultBackend>;
  // 다음 난수 읽기들. 다 쓰면 실제 난수다.
  bytes: Uint8Array[];
}

// prepare: 장부를 연 뒤 할 일. 기본은 복원을 다 거친 장부에 소유자 둘(A, B)을 접수한다. options는 장부 열기의 선택(결함 주입 등)이다.
function world(prepare: (ledger: Ledger) => void = withOwners, options: Parameters<typeof open>[1] = {}, artifacts?: ToolAdapterDeps["artifacts"], changeNotes?: boolean): World {
  const ledger = open(tempPath(), options);
  prepare(ledger);
  const calls: Name[] = [];
  const over: Partial<Record<Name, Fn>> = {};
  const events: CancelDelivery[] = [];
  const sent: Envelope[] = [];
  const bytes: Uint8Array[] = [];
  const spy = Object.fromEntries(
    NAMES.map((name) => [
      name,
      (...args: never[]) => {
        calls.push(name);
        const fn = (over[name] ?? (ledger[name] as Fn).bind(ledger)) as Fn;
        return fn(...args);
      },
    ]),
  ) as unknown as ToolLedger;
  const dir = tempDir();
  const made = createFileResultBackend({ dir, maxRecordBytes: 20_480 });
  if (made.status !== "ok") throw new Error("보관소");
  const store: Partial<ResultBackend> = {};
  const results = new Proxy(made.backend, { get: (target, name) => Reflect.get(store, name) ?? Reflect.get(target, name) });
  const deps: ToolAdapterDeps = {
    ledger: spy,
    results,
    policy: { judge: (role, purpose) => (role === "diagnosis" && purpose === "diagnose" ? "allowed" : "purpose_not_allowed") },
    config: { purposeBriefMaxChars: 200 },
    random: { bytes: (length) => bytes.shift() ?? getRandomValues(new Uint8Array(length)) },
    ...(artifacts === undefined ? {} : { artifacts }),
    ...(changeNotes === undefined ? {} : { changeNotes }),
    cancel: {
      links: { mayIssue: () => ({ ok: true }) },
      clock: { now: () => NOW },
      signer: { seal: (input) => sealEnvelope(input, keys.privateKey) },
      sink: {
        send: async (envelope) => {
          sent.push(envelope);
          return "sent";
        },
      },
      observe: (event) => {
        events.push(event);
      },
    },
  };
  return { ledger, ports: createToolPorts(deps), calls, over, events, sent, dir, results: made.backend, store, bytes };
}

function withOwners(ledger: Ledger): void {
  ready(ledger);
  must(ledger.enqueueInput({ requestId: A, source: "admin-dm", sourceRef: { ref: SRC_A, expiresAt: NOW + 3_600_000 }, receivedAt: NOW }));
  must(ledger.enqueueInput({ requestId: B, source: "admin-dm", sourceRef: { ref: SRC_B, expiresAt: NOW + 3_600_000 }, receivedAt: NOW }));
}

// 세션을 SESSION으로 두고 질문을 저장된 것으로 친 처리기 포트. 질문의 자리는 startArgs가 질문 글에 적은 원본 참조다.
// 나머지 포트는 공장의 것 그대로다.
function opened(ports: ToolPorts, over: Partial<ToolLedgerPort> = {}): ToolPorts {
  const place = (q: { brief: string }) => ({ sourceRef: q.brief, inputDigest: D1 });
  return {
    ...ports,
    briefs: { place: (q) => ({ known: true, value: place(q) }), store: (q) => ({ known: true, value: { ok: true, ...place(q) } }) },
    ledger: {
      ...ports.ledger,
      liveSession: () => ({ known: true, value: SESSION }),
      inputPinned: () => ({ known: true, value: true }),
      ...over,
    },
  };
}

function ctx(owner: string, over: Partial<ToolCallContext> = {}): ToolCallContext {
  return { session: SESSION, requestId: owner, callId: id(), now: NOW, stop: { known: true, stopped: false }, ...over };
}

const startArgs = (sourceRef: string) => ({ role: "diagnosis", task: { purpose: "diagnose", brief: sourceRef } });
const refArgs = (ref: string) => ({ ref });
const unknown = (tool: string): ToolAnswer => ({ outcome: "unknown", tool });
const refused = (tool: string, reason: string, ref?: string): ToolAnswer => ({ outcome: "refused", tool, reason: reason as never, field: null, ...(ref === undefined ? {} : { ref }) });

// 장부에 적힌 것: 대기 부탁, 실행 줄, 답 없는 지시를 공개 읽기로 한 번에 본다. 같으면 이 사이에 아무것도 적히지 않았다.
function written(ledger: Ledger): string {
  return JSON.stringify([ledger.listWaitingToolRequests(), ledger.listRuns(), ledger.unansweredInstructions()]);
}

// 소유자의 대기 부탁 하나를 장부에 바로 적는다(처리기를 거치지 않는다).
function waiting(ledger: Ledger, owner: string, dedupeKey = keyOf(owner), role: Result["role"] = "diagnosis"): string {
  const sourceRef = owner === A ? SRC_A : SRC_B;
  return must(
    ledger.recordToolRequest({
      ref: id(),
      owner,
      dedupeKey,
      role,
      purpose: role === "code_author" ? "change" : role === "pr_review" ? "review" : "diagnose",
      sourceRef,
      inputDigest: D1,
      sessionId: SESSION.id,
      callId: id(),
      now: NOW,
    }),
  ).request.ref;
}

// 부탁을 실행 줄에 잇고, start면 시작 지시까지 적는다(preparing). 아니면 시작 전(queued)이다.
// 배정에 넣는 값(부탁의 참조 제외).
function assignment() {
  const { snapshotDigest, profileRevision, policyRevision, executorId, credential, deadlineAt, budgetLeft } = worker();
  return { runId: id(), snapshotDigest: snapshotDigest as string, profileRevision, policyRevision, executorId, credential, deadlineAt, budgetLeft, now: NOW };
}

function running(ledger: Ledger, owner: string, start = true): { ref: string; runId: string } {
  const ref = waiting(ledger, owner, `start_worker:${owner}:run-${id()}`);
  const run = must(ledger.assignToolRequest({ ref, ...assignment() })).run;
  if (start) must(ledger.startRun({ runId: run.runId, requestId: id(), stopGeneration: 0, now: NOW }));
  return { ref, runId: run.runId };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

// 장부 줄(ToolRequest) 꼴의 대역 값.
const row = (over: Record<string, unknown> = {}) => ({
  ref: MISSING,
  owner: A,
  dedupeKey: keyOf(A),
  role: "diagnosis",
  purpose: "diagnose",
  sourceRef: SRC_A,
  inputDigest: D1,
  phase: "waiting_assignment",
  ...over,
});

// ---- 포트의 나눔 ----

test("이은 포트: 처리기의 장부 포트 일곱을 닫은 것과 이은 것으로 빠짐없이 나누고, 지금은 닫은 것이 없다", () => {
  const w = world();
  expect([...CLOSED_PORTS]).toEqual([]);
  expect([...CLOSED_PORTS, ...LINKED_PORTS].map(String).sort()).toEqual(Object.keys(w.ports.ledger).sort());
  expect(Object.keys(w.ports.ledger)).toHaveLength(7);
  expect(w.calls).toEqual([]);
});

// ---- 결과 읽기(readResult) ----

// 원문이 168시간 남은 입력 둘. 기본 접수(withOwners)는 1시간이다.
function longOwners(ledger: Ledger): void {
  ready(ledger);
  for (const [requestId, ref] of [[A, SRC_A], [B, SRC_B]] as const) {
    must(ledger.enqueueInput({ requestId, source: "admin-dm", sourceRef: { ref, expiresAt: NOW + 168 * HOUR }, receivedAt: NOW }));
  }
}

const RESULT: Result = {
  role: "diagnosis",
  outcome: "completed",
  summary: "이미지 태그가 잘못돼 기동에 실패한다",
  items: [{ kind: "finding", text: "이미지를 받지 못했다는 사건이 세 번 있다" }],
  refs: [{ kind: "path", ref: "apps/sample/deployment.yaml", digest: null }],
};
const PUBLIC = { outcome: RESULT.outcome, summary: RESULT.summary, items: RESULT.items, refs: RESULT.refs };

// 부탁을 배정해 종료 확인(checking)까지 올린다.
function stoppedRun(w: World, owner: string, role: Result["role"] = "diagnosis") {
  const ref = waiting(w.ledger, owner, `start_worker:${owner}:done-${id()}`, role);
  const run = must(w.ledger.assignToolRequest({ ref, ...assignment(), executorId: `executor/${role}/0/store-a` })).run;
  const { runId } = run;
  const requestId = id();
  const from = { sender: run.executorId, runGeneration: run.runGeneration };
  must(w.ledger.startRun({ runId, requestId, stopGeneration: 0, now: NOW }));
  must(w.ledger.applyReceipt({ action: "receipt_accepted", receiptId: id(), runId, instructionRequestId: requestId, instruction: "task_start", bodyDigest: digest("accepted"), now: NOW }, from));
  must(w.ledger.applyReceipt({ action: "receipt_stopped", receiptId: id(), runId, exit: "completed", bodyDigest: digest("stopped"), now: NOW }, from));
  return { ref, runId, from };
}
// 결과 보고 처리기와 결과 검사, 수명 박자가 하는 차례 그대로: 보관소에 두고, 장부에 적고, 판정하고, 확정과 정리로 자리를 비운다(finalized).
// clean이 거짓이면 판정(ready_result)에서 멈춘다. 그 실행이 작업자 자리를 쥐고 있어 다음 작업은 시작하지 못한다.
function finished(w: World, owner: string, result: Result = RESULT, clean = true) {
  const { ref, runId, from } = stoppedRun(w, owner, result.role);
  const stored = storeResult(w.results, { runId, owner, digest: resultDigest(result), body: resultBody(result), now: NOW });
  if (stored.status !== "stored") throw new Error(stored.status);
  const reportId = id();
  must(w.ledger.recordReport({ reportId, action: "report_result", runId, bodyDigest: digest("report"), storedRef: stored.ref, resultDigest: resultDigest(result), signal: null, now: NOW }, from));
  must(w.ledger.markResult({ runId, resultDigest: resultDigest(result), reportId, now: NOW }));
  if (clean) {
    const requestId = id();
    must(w.ledger.recordFinalizeInstruction({ runId, requestId, stopGeneration: 0, now: NOW }));
    must(w.ledger.applyReceipt({ action: "receipt_cleaned", receiptId: id(), runId, instructionRequestId: requestId, bodyDigest: digest("cleaned"), now: NOW }, from));
  }
  return { ref, runId, storedRef: stored.ref };
}
const askResult = (w: World, ref: string, owner = A, now = NOW) => handleToolCall("worker_result", refArgs(ref), ctx(owner, { now }), opened(w.ports));
const given = (ref: string, result: object = PUBLIC) => ({ outcome: "ok", tool: "worker_result", ref, result }) as unknown as ToolAnswer;

test("결과: 부탁한 입력은 확정한 결과를 받는다. 남의 부탁은 결과가 있어도 없는 부탁과 같은 답이고 보관소에 닿지 않는다", () => {
  const w = world(longOwners);
  const mine = finished(w, A);
  const others = finished(w, B, { ...RESULT, summary: "남의 결과" });
  expect(askResult(w, mine.ref)).toEqual(given(mine.ref));
  let touched = 0;
  w.store.read = (key) => {
    touched += 1;
    return w.results.read(key);
  };
  expect(askResult(w, others.ref)).toEqual(refused("worker_result", "not_found"));
  expect(askResult(w, MISSING)).toEqual(refused("worker_result", "not_found"));
  // 처리기의 앞 대조 없이 포트를 바로 불러도 남의 것과 없는 것이 갈리지 않는다.
  const direct = (ref: string) => w.ports.ledger.readResult(ref, { owner: A, now: NOW });
  expect(direct(others.ref)).toEqual({ known: false });
  expect(direct(MISSING)).toEqual({ known: false });
  expect(touched).toBe(0);
});

test("결과: 진단이 실은 모델 실패의 항목은 보관소에는 남고 본체에 주는 결과에서는 빠진다. 작성 접수를 켠 감독도 같다", () => {
  const failure = { kind: "risk", text: "모델 실패: usage_limit_reached 1900000000000" } as const;
  const [first] = RESULT.items;
  const last = { kind: "risk", text: "한계: 저장소 선언과는 대조하지 않았다." } as const;
  for (const artifacts of [undefined, { read: () => { throw new Error("진단의 결과에서 묶음을 읽지 않는다"); } }]) {
    const w = world(longOwners, {}, artifacts);
    const reported: Result = { ...RESULT, items: [first!, failure, last] };
    const { ref, storedRef } = finished(w, A, reported);
    expect(askResult(w, ref)).toEqual(given(ref, { ...PUBLIC, items: [first, last] }));
    const kept = readStored({ backend: w.results, gate: { readable: () => ({ known: true, value: true }) } }, { ref: storedRef, owner: A, digest: resultDigest(reported) });
    expect(kept.status === "ok" && new TextDecoder().decode(kept.bytes)).toContain(failure.text);
  }
});

test("작성과 자체 리뷰를 끈 감독도 본체 도구의 결과를 읽을 때 사용량을 뺀다", () => {
  for (const role of ["code_author", "pr_review"] as const) {
    const w = world(longOwners);
    const items = [{ kind: "finding" as const, text: "stage: output" }];
    const reported = { role, outcome: "failed" as const, summary: "실패", items: [...items, { kind: "finding" as const, text: "역할 사용량: 123 1 4" }], refs: [] };
    const { ref } = finished(w, A, reported);
    const read = w.ports.ledger.readResult(ref, { owner: A, now: NOW });
    expect(read).toMatchObject({ known: true, value: { state: "settled", result: { ...reported, items } } });
    expect(JSON.stringify(read)).not.toContain("역할 사용량:");
  }
});

test("결과: 끝나지 않은 작업은 result_not_ready, 결과 없이 끝난 작업은 result_check_failed, 정리 대기는 result_cleanup_pending이다", () => {
  const w = world(longOwners);
  expect(askResult(w, waiting(w.ledger, A))).toEqual(refused("worker_result", "result_not_ready"));
  expect(askResult(w, running(w.ledger, A).ref)).toEqual(refused("worker_result", "result_not_ready"));
  // 기다려도 결과가 오지 않는 작업을 "아직"이라고 하면 본체가 계속 묻는다.
  const f = world(longOwners);
  const none = stoppedRun(f, A);
  expect(askResult(f, none.ref)).toEqual(refused("worker_result", "result_not_ready"));
  must(f.ledger.markResult({ runId: none.runId, resultDigest: null, now: NOW }));
  expect(askResult(f, none.ref)).toEqual(refused("worker_result", "result_check_failed"));
  const c = world(longOwners);
  const done = finished(c, A, RESULT, false);
  expect(askResult(c, done.ref)).toEqual(given(done.ref));
  must(c.ledger.markCleanupPending({ runId: done.runId, now: NOW }));
  expect(askResult(c, done.ref)).toEqual(refused("worker_result", "result_cleanup_pending"));
});

test("결과: 관리자가 실패로 닫은 실행은 앞서 확정한 결과가 장부에 남아 있어도 내주지 않는다", () => {
  const w = world(longOwners);
  const { ref } = finished(w, A);
  w.over.toolRequestResult = ((q: { owner: string; ref: string }) => {
    const read = w.ledger.toolRequestResult(q) as { known: true; value: object };
    return { known: true, value: { ...read.value, phase: "failed_stopped" } };
  }) as Fn;
  expect(askResult(w, ref)).toEqual(refused("worker_result", "result_check_failed"));
});

test("결과의 기한: 부탁한 입력의 원문 만료 1밀리초 전까지 주고 정각부터 result_expired다. 파일을 이미 지웠어도 같은 답이다", () => {
  // 원문의 길이가 달라도 닫히는 때는 그 입력의 만료다: 보관한 때부터 따로 세는 기한이 없다.
  for (const [prepare, expiresAt] of [[withOwners, NOW + HOUR], [longOwners, NOW + 168 * HOUR]] as const) {
    const w = world(prepare);
    const { ref, storedRef } = finished(w, A);
    expect(askResult(w, ref, A, expiresAt - 1)).toEqual(given(ref));
    expect(askResult(w, ref, A, expiresAt)).toEqual(refused("worker_result", "result_expired"));
    expect(deleteStored(w.results, storedRef)).toEqual({ status: "deleted" });
    expect(askResult(w, ref, A, expiresAt)).toEqual(refused("worker_result", "result_expired"));
  }
});

test("결과의 기한: 부탁한 입력을 취소하거나 잊으면 원문 만료 전이고 파일이 남아 있어도 곧바로 result_expired다", () => {
  const cases: [string, (w: World) => unknown][] = [
    ["취소", (w) => must(w.ledger.cancelInput(A, NOW))],
    ["잊음", (w) => forget(w)],
  ];
  for (const [name, close] of cases) {
    const w = world(longOwners);
    const mine = finished(w, A);
    const others = finished(w, B);
    close(w);
    expect(askResult(w, mine.ref), name).toEqual(refused("worker_result", "result_expired"));
    // 닫힌 것은 그 입력의 결과뿐이다.
    expect(askResult(w, others.ref, B), name).toEqual(given(others.ref));
  }
});

test("결과의 정리: 부탁한 입력을 잊거나 취소하거나 만료 정각이 되면 장부에 적힌 결과라도 파일이 없어지고 읽기는 거절된다. 다른 입력의 결과는 남는다", () => {
  const cases: [string, (w: World) => unknown, number][] = [
    ["잊음", (w) => forget(w), NOW],
    ["취소", (w) => must(w.ledger.cancelInput(A, NOW)), NOW],
    ["만료 정각", () => null, NOW + HOUR],
  ];
  for (const [name, close, now] of cases) {
    const w = world((ledger) => {
      ready(ledger);
      must(ledger.enqueueInput({ requestId: A, source: "admin-dm", sourceRef: { ref: SRC_A, expiresAt: NOW + HOUR }, receivedAt: NOW }));
      must(ledger.enqueueInput({ requestId: B, source: "admin-dm", sourceRef: { ref: SRC_B, expiresAt: NOW + 2 * HOUR }, receivedAt: NOW }));
    });
    const mine = finished(w, A);
    const others = finished(w, B);
    const sweepAt = (at: number) => sweepResults(w.results, { now: at }, { ended: (t) => w.ledger.endedInputs({ now: t }) });
    expect(sweepAt(NOW + HOUR - 1), name).toEqual({ status: "ok", deleted: [], failed: [], unverified: [] });
    expect(existsSync(pathOf(w, mine.storedRef)), name).toBe(true);
    close(w);
    expect(sweepAt(now), name).toEqual({ status: "ok", deleted: [mine.storedRef], failed: [], unverified: [] });
    expect(existsSync(pathOf(w, mine.storedRef)), name).toBe(false);
    expect(askResult(w, mine.ref, A, now), name).toEqual(refused("worker_result", "result_expired"));
    expect(existsSync(pathOf(w, others.storedRef)), name).toBe(true);
    expect(askResult(w, others.ref, B, now), name).toEqual(given(others.ref));
  }
});

test("결과: 바이트가 바뀌거나 사라진 결과는 result_check_failed, 장부나 보관소를 읽지 못하면 unknown이다", () => {
  const w = world(longOwners);
  const { ref, storedRef } = finished(w, A);
  const path = join(w.dir, readdirSync(w.dir).find((name) => name.includes(storedRef.slice("results/".length))) as string);
  const whole = readFileSync(path);
  const failures: [string, () => void][] = [
    ["보관소 모름", () => void (w.store.read = () => ({ status: "unknown" }))],
    ["보관소 던짐", () => void (w.store.read = () => { throw new Error("디스크"); })],
    ["장부 읽기 실패", () => void (w.over.toolRequestResult = () => ({ known: false, reason: "io" }))],
    ["입력 수명 읽기 실패", () => void (w.over.inputSource = () => ({ known: false, reason: "io" }))],
    ["장부가 다른 부탁을 줌", () => void (w.over.toolRequestResult = ((q: { owner: string }) => w.ledger.toolRequestResult({ owner: q.owner, ref: waiting(w.ledger, A) })) as Fn)],
    ["모르는 단계", () => void (w.over.toolRequestResult = () => ({ known: true, value: { owner: A, ref, phase: "exploded", result: null } }))],
  ];
  for (const [name, breakIt] of failures) {
    breakIt();
    expect(askResult(w, ref), name).toEqual(unknown("worker_result"));
    delete w.store.read;
    w.over.toolRequestResult = undefined as never;
    w.over.inputSource = undefined as never;
  }
  expect(askResult(w, ref)).toEqual(given(ref));
  const changed = Buffer.from(whole);
  changed[changed.length - 5] = (changed[changed.length - 5] as number) ^ 1;
  writeFileSync(path, changed);
  expect(askResult(w, ref)).toEqual(refused("worker_result", "result_check_failed"));
  unlinkSync(path);
  expect(askResult(w, ref)).toEqual(refused("worker_result", "result_check_failed"));
});

test("결과: 읽는 동안 정리가 지우거나 그 자리에 남의 기록이 와도 온전한 자기 결과 아니면 거절이다", () => {
  const w = world(longOwners);
  const mine = finished(w, A);
  const others = finished(w, B, { ...RESULT, summary: "남의 결과" });
  const sweep = () => expect(sweepStored(w.results, { keep: [others.storedRef], before: NOW + 1 })).toMatchObject({ deleted: [mine.storedRef] });
  const otherKey = others.storedRef.replace("results/", "result/");
  // 바이트를 다 읽은 뒤에 지워지면 읽은 사본은 온전하다.
  w.store.read = (key) => {
    const read = w.results.read(key);
    w.store.read = () => ({ status: "ok", bytes: (w.results.read(otherKey) as { bytes: Uint8Array }).bytes });
    sweep();
    return read;
  };
  expect(askResult(w, mine.ref)).toEqual(given(mine.ref));
  // 그 자리에서 남의 온전한 기록이 읽힌다.
  expect(askResult(w, mine.ref)).toEqual(refused("worker_result", "result_check_failed"));
  delete w.store.read;
  const again = finished(w, A);
  w.store.read = (key) => {
    expect(sweepStored(w.results, { keep: [others.storedRef], before: NOW + 1 })).toMatchObject({ deleted: [again.storedRef] });
    return w.results.read(key);
  };
  expect(askResult(w, again.ref)).toEqual(refused("worker_result", "result_check_failed"));
  // 반만 읽힌 바이트.
  delete w.store.read;
  const half = finished(w, A);
  w.store.read = (key) => {
    const read = w.results.read(key) as { bytes: Uint8Array };
    return { status: "ok", bytes: read.bytes.subarray(0, read.bytes.length - 20) };
  };
  expect(askResult(w, half.ref)).toEqual(refused("worker_result", "result_check_failed"));
});

test("결과: 심은 비밀은 가린 답, 막은 답, 거절 어디에도 없고 프로세스 출력에도 없다", () => {
  const secrets = [plants.GITHUB_TOKEN, plants.MODEL_KEY, plants.EMAIL, plants.TAILNET_HOST, plants.PEM_BODY, plants.plain("pw")];
  const output: string[] = [];
  const spies = (["log", "info", "warn", "error", "debug"] as const).map((name) => spyOn(console, name).mockImplementation((...args) => void output.push(args.map(String).join(" "))));
  try {
    const w = world(longOwners);
    const masked = finished(w, A, {
      ...RESULT,
      summary: `토큰 ${plants.GITHUB_TOKEN} 과 ${plants.EMAIL}`,
      items: [
        { kind: "finding", text: plants.PRIVATE_KEY },
        { kind: "risk", text: `DB_PASSWORD=${plants.plain("pw")} ${plants.MODEL_KEY}` },
      ],
      refs: [{ kind: "path", ref: `https://${plants.TAILNET_HOST}/x`, digest: null }],
    });
    const token = plants.GITHUB_TOKEN;
    const blocked = finished(w, A, { ...RESULT, summary: `${token.slice(0, 12)} ${token.slice(12, 24)} ${token.slice(24)}` });
    const answers = [askResult(w, masked.ref), askResult(w, blocked.ref), askResult(w, masked.ref, B), askResult(w, masked.ref, A, NOW + 168 * HOUR)];
    expect(answers.map((a) => a.outcome)).toEqual(["ok", "ok", "refused", "refused"]);
    expect(answers[1]).toEqual(given(blocked.ref, { outcome: "completed", summary: "비밀로 보이는 글이 있어 내주지 않음", items: [], refs: [] }));
    const seen = JSON.stringify(answers) + output.join("\n");
    expect(seen).toContain("[masked:credential]");
    expect([...secrets, token.slice(0, 12), token.slice(12, 24)].filter((secret) => seen.includes(secret))).toEqual([]);
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
});

// ---- 지금 세션(liveSession) ----

// 실제 장부에 첫 세션을 연다(preparing). 증거는 세션 실행기의 규칙 확인 하나다(ledger.md "세션 시작"). 첫 세션의 세대는 1이다(start_seq).
function openSession(ledger: Ledger) {
  const run = must(ledger.admitRun(session())).run;
  const marker = digest(`marker:${run.runId}`);
  const check = ruleCheckInput(marker, id());
  must(ledger.applyRuleCheck(check, { sender: SESSION_EXECUTOR }));
  const requestId = id();
  const sessionId = id();
  must(
    ledger.startSession({ runId: run.runId, requestId, stopGeneration: 0, now: NOW, sessionId, generationMarkerDigest: marker, takeoverReceiptId: null, ruleCheckId: check.reportId, handoffRef: null, handoffDigest: null }),
  );
  return { run, requestId, sessionId };
}

// 세션 실행기의 시작 영수증으로 preparing → running.
function started(ledger: Ledger, opening: ReturnType<typeof openSession>): void {
  must(
    ledger.applyReceipt(
      { action: "receipt_started", receiptId: id(), runId: opening.run.runId, instructionRequestId: opening.requestId, bodyDigest: digest("started"), now: NOW },
      { sender: SESSION_EXECUTOR, runGeneration: opening.run.runGeneration },
    ),
  );
}

const stateOf = (ledger: Ledger, runId: string) => (ledger.getRun(runId) as { value: { state: string } }).value.state;
const TOOLS = ["start_worker", "worker_status", "worker_result", "cancel_worker"] as const;
const argsOf = (tool: string, ref: string) => (tool === "start_worker" ? startArgs(SRC_A) : refArgs(ref));

test("지금 세션: 세션이 없는 장부에서 공장 그대로의 네 도구는 모두 session_retired이고 장부는 liveSession만 읽는다", () => {
  const w = world();
  const own = waiting(w.ledger, A);
  const before = written(w.ledger);
  expect(w.ports.ledger.liveSession()).toEqual({ known: true, value: null });
  w.calls.length = 0;
  expect(TOOLS.map((tool) => handleToolCall(tool, argsOf(tool, own), ctx(A), w.ports))).toEqual(TOOLS.map((tool) => refused(tool, "session_retired")));
  expect(w.calls).toEqual(["liveSession", "liveSession", "liveSession", "liveSession"]);
  expect(w.events).toEqual([]);
  expect(written(w.ledger)).toBe(before);
});

test("지금 세션: preparing·running 세션은 장부의 세션 ID·세대로 옮기고, 같은 문맥의 호출은 다음 포트로 간다(실제 장부)", () => {
  const w = world();
  const own = waiting(w.ledger, A);
  const opening = openSession(w.ledger);
  const live = { known: true, value: { id: opening.sessionId, generation: 1 } };
  const call = ctx(A, { session: { id: opening.sessionId, generation: 1 } });
  // request_reply 처리기 후보의 세션 포트도 같은 함수로 만든다(꼴은 tsc가, 답은 아래 대조가 본다).
  const reply: ReplySessionPort["liveSession"] = liveSessionPort(w.ledger);
  const check = (state: string) => {
    expect(stateOf(w.ledger, opening.run.runId)).toBe(state);
    expect(w.ports.ledger.liveSession(), state).toEqual(live);
    expect(reply(), state).toEqual(live);
    w.calls.length = 0;
    expect(handleToolCall("worker_status", refArgs(own), call, w.ports), state).toMatchObject({ outcome: "ok", tool: "worker_status", phase: "waiting_assignment" });
    expect(w.calls, state).toEqual(["liveSession", "readToolRequest"]);
    // 같은 키의 줄(own)은 다른 질문의 것이라, 세션을 지난 start_worker는 그 줄과 부딪히고 아무것도 적지 않는다.
    const before = written(w.ledger);
    w.calls.length = 0;
    expect(handleToolCall("start_worker", startArgs(SRC_A), call, w.ports), state).toEqual(refused("start_worker", "retry_conflict", own));
    expect(w.calls, state).toEqual(["liveSession", "findToolRequest"]);
    expect(written(w.ledger), state).toBe(before);
  };
  check("preparing");
  started(w.ledger, opening);
  check("running");
});

test("지금 세션: 문맥의 세대나 세션 ID가 장부의 지금 세션과 다르면 session_retired이고 다음 포트를 부르지 않는다", () => {
  const w = world();
  const own = waiting(w.ledger, A);
  const opening = openSession(w.ledger);
  const others = [
    ["다음 세대", { id: opening.sessionId, generation: 2 }],
    ["앞 세대", { id: opening.sessionId, generation: 0 }],
    ["다른 세션 ID", { id: id(), generation: 1 }],
  ] as const;
  for (const [name, other] of others) {
    const before = written(w.ledger);
    w.calls.length = 0;
    for (const tool of TOOLS) expect(handleToolCall(tool, argsOf(tool, own), ctx(A, { session: other }), w.ports), `${name} ${tool}`).toEqual(refused(tool, "session_retired"));
    expect(w.calls, name).toEqual(["liveSession", "liveSession", "liveSession", "liveSession"]);
    expect(written(w.ledger), name).toBe(before);
  }
});

test("지금 세션: session_stop을 적은 세션(stopping)과 모른다고 옮긴 세션(unknown_running)은 같은 문맥이어도 session_retired다", () => {
  for (const [state, end] of [
    ["stopping", (ledger: Ledger, runId: string) => must(ledger.recordStopInstruction({ runId, requestId: id(), action: "session_stop", stopGeneration: 0, now: NOW, reason: "daily_rotation" }))],
    ["unknown_running", (ledger: Ledger) => must(ledger.markLost(NOW))],
  ] as const) {
    const w = world();
    const own = waiting(w.ledger, A);
    const opening = openSession(w.ledger);
    started(w.ledger, opening);
    const call = ctx(A, { session: { id: opening.sessionId, generation: 1 } });
    end(w.ledger, opening.run.runId);
    expect(stateOf(w.ledger, opening.run.runId)).toBe(state);
    expect(w.ports.ledger.liveSession(), state).toEqual({ known: true, value: null });
    const before = written(w.ledger);
    w.calls.length = 0;
    expect(TOOLS.map((tool) => handleToolCall(tool, argsOf(tool, own), call, w.ports)), state).toEqual(TOOLS.map((tool) => refused(tool, "session_retired")));
    expect(w.calls, state).toEqual(["liveSession", "liveSession", "liveSession", "liveSession"]);
    expect(written(w.ledger), state).toBe(before);
  }
});

test("지금 세션: 장부 읽기 실패와 닫힌 장부는 모름이라 살아 있는 세션의 문맥이어도 네 도구 모두 unknown이고 다음 포트를 부르지 않는다(실제 장부)", () => {
  let fail = false;
  const faults = {
    at: (point: string) => {
      if (fail && point === "read") throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" });
    },
  };
  const w = world(withOwners, { faults });
  const own = waiting(w.ledger, A);
  const opening = openSession(w.ledger);
  const call = ctx(A, { session: { id: opening.sessionId, generation: 1 } });
  expect(w.ports.ledger.liveSession()).toEqual({ known: true, value: { id: opening.sessionId, generation: 1 } });
  fail = true;
  expect(w.ports.ledger.liveSession()).toEqual({ known: false });
  w.calls.length = 0;
  expect(TOOLS.map((tool) => handleToolCall(tool, argsOf(tool, own), call, w.ports))).toEqual(TOOLS.map(unknown));
  expect(w.calls).toEqual(["liveSession", "liveSession", "liveSession", "liveSession"]);
  fail = false;
  w.ledger.close();
  expect(w.ports.ledger.liveSession()).toEqual({ known: false });
  expect(handleToolCall("worker_status", refArgs(own), call, w.ports)).toEqual(unknown("worker_status"));
  expect(w.events).toEqual([]);
});

test("지금 세션: 장부의 답이 던지거나 Read 꼴이 아니거나 세션 꼴이 틀리면 null이 아니라 모름이고 처리기는 unknown이다(대역)", () => {
  const w = world();
  const own = waiting(w.ledger, A);
  const call = ctx(A);
  const as = (value: unknown) => () => ({ known: true, value });
  const cases: [string, Fn][] = [
    [
      "던짐",
      () => {
        throw new Error("장부");
      },
    ],
    ["undefined", () => undefined],
    ["known 칸이 true가 아님", () => ({ known: "true", value: null })],
    ["value 칸 없음", () => ({ known: true })],
    ["value가 문자열", as(SESSION.id)],
    ["value가 배열", as([SESSION.id, 1])],
    ["세션 ID 없음", as({ generation: 1, runId: id() })],
    ["포트 꼴(id)로 답함", as({ id: SESSION.id, generation: 1, runId: id() })],
    ["세션 ID가 빈 문자열", as({ sessionId: "", generation: 1, runId: id() })],
    ["세션 ID가 숫자", as({ sessionId: 1, generation: 1, runId: id() })],
    ["세대가 음수", as({ sessionId: SESSION.id, generation: -1, runId: id() })],
    ["세대가 정수가 아님", as({ sessionId: SESSION.id, generation: 1.5, runId: id() })],
    ["세대가 문자열", as({ sessionId: SESSION.id, generation: "1", runId: id() })],
    ["세대가 안전 정수 밖", as({ sessionId: SESSION.id, generation: 2 ** 53, runId: id() })],
  ];
  for (const [name, answer] of cases) {
    w.over.liveSession = answer;
    expect(w.ports.ledger.liveSession(), name).toEqual({ known: false });
    w.calls.length = 0;
    expect(handleToolCall("worker_status", refArgs(own), call, w.ports), name).toEqual(unknown("worker_status"));
    expect(w.calls, name).toEqual(["liveSession"]);
  }
  // 같은 대역 길에서 꼴이 맞으면 지난다: 위의 모름은 꼴 때문이다.
  w.over.liveSession = as({ sessionId: SESSION.id, generation: SESSION.generation, runId: id() });
  expect(handleToolCall("worker_status", refArgs(own), call, w.ports)).toMatchObject({ outcome: "ok", phase: "waiting_assignment" });
});

// ---- start_worker ----

test("start_worker: 새 부탁은 대기로 한 줄 적히고, 같은 재시도 키를 다시 부르면 같은 참조이고 기록을 부르지 않는다", () => {
  const w = world();
  const ports = opened(w.ports);
  const first = handleToolCall("start_worker", startArgs(SRC_A), ctx(A), ports);
  expect(first).toMatchObject({ outcome: "ok", tool: "start_worker", phase: "waiting_assignment" });
  const ref = (first as { ref: string }).ref;
  expect(w.calls).toEqual(["findToolRequest", "recordToolRequest"]);
  const stored = w.ledger.readToolRequest({ owner: A, ref });
  expect(stored).toMatchObject({ known: true, value: { ref, owner: A, dedupeKey: keyOf(A), sourceRef: SRC_A, inputDigest: D1, phase: "waiting_assignment" } });

  w.calls.length = 0;
  const again = handleToolCall("start_worker", startArgs(SRC_A), ctx(A), ports);
  expect(again).toEqual(first);
  expect(w.calls).toEqual(["findToolRequest"]);
  const list = w.ledger.listWaitingToolRequests();
  if (!list.known) throw new Error("읽기 실패");
  expect(list.value.map((r) => r.ref)).toEqual([ref]);
});

test("start_worker: 같은 키에 내용이 다르면 retry_conflict이고 줄은 하나 그대로다", () => {
  const w = world();
  const ports = opened(w.ports);
  const first = handleToolCall("start_worker", startArgs(SRC_A), ctx(A), ports) as { ref: string };
  const before = written(w.ledger);
  expect(handleToolCall("start_worker", startArgs(SRC_OTHER), ctx(A), ports)).toEqual(refused("start_worker", "retry_conflict", first.ref));
  expect(written(w.ledger)).toBe(before);
  expect(w.ledger.readToolRequest({ owner: A, ref: first.ref })).toMatchObject({ known: true, value: { sourceRef: SRC_A } });
});

test("start_worker: 다른 소유자의 같은 키는 각자 자기 줄이고 답의 꼴이 같다(남의 줄의 존재가 드러나지 않는다)", () => {
  const w = world();
  const ports = opened(w.ports);
  const a = handleToolCall("start_worker", startArgs(SRC_A), ctx(A), ports) as { ref: string };
  const b = handleToolCall("start_worker", startArgs(SRC_B), ctx(B), ports) as { ref: string };
  expect({ ...a, ref: "_" }).toEqual({ ...b, ref: "_" });
  expect(a.ref).not.toBe(b.ref);
  expect(w.ledger.readToolRequest({ owner: A, ref: b.ref })).toEqual({ known: true, value: null });
  expect(w.ledger.readToolRequest({ owner: B, ref: b.ref })).toMatchObject({ known: true, value: { owner: B, sourceRef: SRC_B } });
});

test("start_worker: 조회와 기록 사이에 같은 키가 생기면(조회가 못 봄) 기록이 그 줄을 돌려줘 같은 참조, 내용이 다르면 retry_conflict다", () => {
  const w = world();
  const blind = opened(w.ports, { findByRetryKey: () => ({ known: true, value: null }) });
  const first = handleToolCall("start_worker", startArgs(SRC_A), ctx(A), blind);
  expect(first).toMatchObject({ outcome: "ok", phase: "waiting_assignment" });
  const before = written(w.ledger);
  expect(handleToolCall("start_worker", startArgs(SRC_A), ctx(A), blind)).toEqual(first);
  expect(handleToolCall("start_worker", startArgs(SRC_OTHER), ctx(A), blind)).toEqual(refused("start_worker", "retry_conflict", (first as { ref: string }).ref));
  expect(written(w.ledger)).toBe(before);
});

test("start_worker: 남이 같은 문자열의 키를 먼저 적어도 내 조회는 없음이고 새 참조로 적히며, 두 소유자가 같은 문자열을 조회하면 각자 자기 참조다", () => {
  const w = world();
  // B가 A의 처리기가 만들 키 문자열 그대로를 자기 소유로 먼저 적는다.
  const others = waiting(w.ledger, B, keyOf(A));
  const ports = opened(w.ports);
  expect(w.ports.ledger.findByRetryKey({ owner: A, retryKey: keyOf(A) })).toEqual({ known: true, value: null });
  const a = handleToolCall("start_worker", startArgs(SRC_A), ctx(A), ports) as { outcome: string; ref: string };
  expect(a).toMatchObject({ outcome: "ok", phase: "waiting_assignment" });
  expect(a.ref).not.toBe(others);
  expect(w.ports.ledger.findByRetryKey({ owner: A, retryKey: keyOf(A) })).toMatchObject({ known: true, value: { ref: a.ref, owner: A } });
  expect(w.ports.ledger.findByRetryKey({ owner: B, retryKey: keyOf(A) })).toMatchObject({ known: true, value: { ref: others, owner: B, content: { sourceRef: SRC_B } } });
  const list = w.ledger.listWaitingToolRequests();
  if (!list.known) throw new Error("읽기 실패");
  expect(list.value.map((r) => r.ref).sort()).toEqual([a.ref, others].sort());
});

test("start_worker: 장부가 정지면 stopped, 복원 중(접수 허가 없음)이면 intake_closed이고 아무것도 적지 않는다", () => {
  const stoppedWorld = world();
  must(stoppedWorld.ledger.applyStop({ generation: 1, stopped: true, now: NOW }));
  const before = written(stoppedWorld.ledger);
  expect(handleToolCall("start_worker", startArgs(SRC_A), ctx(A), opened(stoppedWorld.ports))).toEqual(refused("start_worker", "stopped"));
  expect(written(stoppedWorld.ledger)).toBe(before);

  const restoring = world();
  restoring.ledger.beginRestore(RESTORE_KEY);
  const beforeRestore = written(restoring.ledger);
  expect(handleToolCall("start_worker", startArgs(SRC_A), ctx(A), opened(restoring.ports))).toEqual(refused("start_worker", "intake_closed"));
  expect(written(restoring.ledger)).toBe(beforeRestore);
});

test("start_worker: 현관의 정지 준비가 접수를 닫은 동안(장부의 거절 stop_preparing)은 intake_closed이고 아무것도 적지 않는다", () => {
  const w = world();
  const stop = w.ledger.readStop();
  if (!stop.known || stop.value === null) throw new Error("정지 기록 없음");
  const jobId = id();
  const prepared = must(w.ledger.applyFrontDoorStopPrepare({ sender: "front-door", jobId, requestDigest: digest(`stop_prepare ${jobId}`), stopGeneration: stop.value.generation + 1, now: NOW }));
  expect(prepared.job.outcome).toBe("prepared");
  // 장부가 낸 거절 이름을 본다: 처리기가 먼저 막은 것이 아니라 기록이 stop_preparing으로 되돌려졌다.
  const answers: unknown[] = [];
  w.over.recordToolRequest = ((input: Parameters<Ledger["recordToolRequest"]>[0]) => {
    const answer = w.ledger.recordToolRequest(input);
    answers.push(answer);
    return answer;
  }) as Fn;
  const before = written(w.ledger);
  expect(handleToolCall("start_worker", startArgs(SRC_A), ctx(A), opened(w.ports))).toEqual(refused("start_worker", "intake_closed"));
  expect(w.calls).toEqual(["findToolRequest", "recordToolRequest"]);
  expect(answers).toEqual([{ ok: false, reason: "stop_preparing" }]);
  expect(written(w.ledger)).toBe(before);
});

test("start_worker: 정지 기록이 없으면(stop_unknown) unknown이다. intake_closed나 stopped로 바꾸지 않는다", () => {
  const w = world(() => {});
  expect(handleToolCall("start_worker", startArgs(SRC_A), ctx(A), opened(w.ports))).toEqual(unknown("start_worker"));
  expect(w.calls).toEqual(["findToolRequest", "recordToolRequest"]);
  expect(w.ledger.listWaitingToolRequests()).toEqual({ known: true, value: [] });
});

test("start_worker: 접수하지 않은 소유자(장부의 invariant_violation)는 unknown이고 줄이 생기지 않는다", () => {
  const w = world();
  const before = written(w.ledger);
  expect(handleToolCall("start_worker", startArgs(SRC_A), ctx(STRANGER), opened(w.ports))).toEqual(unknown("start_worker"));
  expect(written(w.ledger)).toBe(before);
});

test("start_worker: 장부 읽기가 실패하면(닫힌 장부) unknown이고 기록을 부르지 않는다", () => {
  const w = world();
  w.ledger.close();
  expect(handleToolCall("start_worker", startArgs(SRC_A), ctx(A), opened(w.ports))).toEqual(unknown("start_worker"));
  expect(w.calls).toEqual(["findToolRequest"]);
});

test("start_worker: 재시도 키 조회가 던지거나 꼴이 틀린 자기 줄·다른 키의 자기 줄을 주면 unknown이고 기록을 부르지 않는다", () => {
  const cases: [string, Fn][] = [
    [
      "던짐",
      () => {
        throw new Error("장부 실패");
      },
    ],
    ["Read 꼴이 아님", () => ({ ok: true })],
    ["단계가 처리기의 것이 아님", () => ({ known: true, value: row({ phase: "lost" }) })],
    ["소유자 칸 없음", () => ({ known: true, value: row({ owner: undefined }) })],
    ["다른 키의 자기 줄", () => ({ known: true, value: row({ dedupeKey: "start_worker:other" }) })],
  ];
  for (const [name, fake] of cases) {
    const w = world();
    w.over.findToolRequest = fake;
    const before = written(w.ledger);
    expect(handleToolCall("start_worker", startArgs(SRC_A), ctx(A), opened(w.ports)), name).toEqual(unknown("start_worker"));
    expect(w.calls, name).toEqual(["findToolRequest"]);
    expect(written(w.ledger), name).toBe(before);
  }
});

test("start_worker: 재시도 키 조회가 남의 줄을 주면 없는 줄로 다뤄 자기 줄을 새로 적고, 남의 줄은 답에 나오지 않는다", () => {
  const w = world();
  w.over.findToolRequest = () => ({ known: true, value: row({ owner: B, dedupeKey: keyOf(A), ref: MISSING }) });
  expect(w.ports.ledger.findByRetryKey({ owner: A, retryKey: keyOf(A) })).toEqual({ known: true, value: null });
  const answer = handleToolCall("start_worker", startArgs(SRC_A), ctx(A), opened(w.ports)) as { outcome: string; ref: string };
  expect(answer.outcome).toBe("ok");
  expect(answer.ref).not.toBe(MISSING);
  expect(w.ledger.readToolRequest({ owner: A, ref: answer.ref })).toMatchObject({ known: true, value: { owner: A } });
});

test("start_worker: 난수 포트가 참조 후보를 못 만들면 unknown이고 기록을 부르지 않는다", () => {
  const w = world();
  w.bytes.push(new Uint8Array(3));
  const before = written(w.ledger);
  expect(handleToolCall("start_worker", startArgs(SRC_A), ctx(A), opened(w.ports))).toEqual(unknown("start_worker"));
  expect(w.calls).toEqual(["findToolRequest"]);
  expect(written(w.ledger)).toBe(before);
});

test("start_worker: 기록의 거절은 stopped → stopped, intake_closed·snapshot_hold·stop_preparing → intake_closed, 그 밖의 거절은 모두 unknown이다", () => {
  const w = world();
  for (const reason of REFUSALS) {
    w.over.recordToolRequest = () => ({ ok: false, reason });
    const expected =
      reason === "stopped"
        ? refused("start_worker", "stopped")
        : reason === "intake_closed" || reason === "snapshot_hold" || reason === "stop_preparing"
          ? refused("start_worker", "intake_closed")
          : unknown("start_worker");
    expect(handleToolCall("start_worker", startArgs(SRC_A), ctx(A), opened(w.ports)), reason).toEqual(expected);
  }
});

test("start_worker: 기록의 답이 넘긴 값과 맞지 않으면 unknown이다(남의 줄, 다른 키, 결과와 내용의 어긋남, 다른 참조의 새 줄)", () => {
  const cases: [string, (input: Record<string, unknown>) => unknown][] = [
    ["남의 줄", (input) => ({ ok: true, outcome: "existing", request: row({ owner: B, ref: input.ref }) })],
    ["다른 키", (input) => ({ ok: true, outcome: "existing", request: row({ dedupeKey: "start_worker:x", ref: input.ref }) })],
    ["existing인데 내용이 다름", () => ({ ok: true, outcome: "existing", request: row({ sourceRef: SRC_OTHER }) })],
    ["conflict인데 내용이 같음", () => ({ ok: true, outcome: "conflict", request: row() })],
    ["created인데 후보가 아닌 참조", () => ({ ok: true, outcome: "created", request: row() })],
    ["created인데 대기가 아님", (input) => ({ ok: true, outcome: "created", request: row({ ref: input.ref, phase: "running" }) })],
    ["모르는 결과", (input) => ({ ok: true, outcome: "replaced", request: row({ ref: input.ref }) })],
    ["꼴이 틀린 줄", (input) => ({ ok: true, outcome: "created", request: row({ ref: input.ref, inputDigest: "zz" }) })],
    [
      "던짐",
      () => {
        throw new Error("쓰기 실패");
      },
    ],
  ];
  const w = world();
  for (const [name, fake] of cases) {
    w.over.recordToolRequest = fake as Fn;
    expect(handleToolCall("start_worker", startArgs(SRC_A), ctx(A), opened(w.ports)), name).toEqual(unknown("start_worker"));
  }
  // 같은 대역에서 맞는 답이면 ok다(위 칸이 대역 자체 때문에 실패하지 않았음을 본다).
  w.over.recordToolRequest = ((input: Record<string, unknown>) => ({ ok: true, outcome: "created", request: row({ ref: input.ref }) })) as Fn;
  expect(handleToolCall("start_worker", startArgs(SRC_A), ctx(A), opened(w.ports))).toMatchObject({ outcome: "ok", phase: "waiting_assignment" });
});

// ---- 질문: 실제 장부 + 실제 파일 보관소 ----

const QUESTION = "파드가 재시작을 반복하는 원인을 찾는다";
const HOUR = 3_600_000;
const WEEK = 168 * HOUR;
const ask = (brief = QUESTION) => ({ role: "diagnosis", task: { purpose: "diagnose", brief } });
const notFixed: ToolAnswer = { outcome: "refused", tool: "start_worker", reason: "input_not_fixed", field: "task.brief" };
// 세션만 대역으로 두고 질문의 저장·대조와 장부는 공장의 것 그대로인 포트.
const live = (w: World): ToolPorts => ({ ...w.ports, ledger: { ...w.ports.ledger, liveSession: () => ({ known: true, value: SESSION }) } });
const start = (w: World, brief?: string, now = NOW) => handleToolCall("start_worker", ask(brief), ctx(A, { now }), live(w));
// 소유자 A의 입력을 NOW에 받고 168시간 뒤에 만료되게 둔 장부.
const received = (ledger: Ledger) => {
  ready(ledger);
  must(ledger.enqueueInput({ requestId: A, source: "admin-dm", sourceRef: { ref: SRC_A, expiresAt: NOW + WEEK }, receivedAt: NOW }));
};
const forget = (w: World) => {
  const jobId = id();
  must(w.ledger.applyFrontDoorForget({ sender: "front-door", jobId, requestDigest: digest(`forget ${jobId}`), sourceRef: SRC_A, now: NOW }));
};
const sweep = (w: World, now: number) => sweepBriefs(w.results, { now }, { ended: (at) => w.ledger.endedInputs({ now: at }) });
const swept = (deleted: string[], endings = "applied") => ({ status: "ok", deleted, failed: [], unverified: [], endings }) as never;
function recorded(w: World) {
  const read = w.ledger.findToolRequest({ owner: A, dedupeKey: keyOf(A) });
  if (!read.known) throw new Error("읽기 실패");
  return read.value;
}
const pathOf = (w: World, sourceRef: string) => join(w.dir, sourceRef.slice("results/".length));
function flip(path: string): Buffer {
  const bytes = readFileSync(path);
  bytes[bytes.length - 1]! ^= 1;
  writeFileSync(path, bytes);
  return bytes;
}

test("질문: 저장한 질문의 참조와 digest로 접수되고, 장부가 적은 셋으로 같은 바이트를 다시 읽는다. 질문 글은 장부의 답에 없다", () => {
  const w = world();
  expect(start(w)).toMatchObject({ outcome: "ok", phase: "waiting_assignment" });
  const line = recorded(w)!;
  expect(line.inputDigest).toBe(digest(QUESTION));
  expect(readdirSync(w.dir)).toEqual([line.sourceRef.slice("results/".length)]);
  const read = readBrief(w.results, { ref: line.sourceRef, owner: line.owner, digest: line.inputDigest, now: NOW });
  expect(read).toMatchObject({ status: "ok", expiresAt: NOW + 3_600_000 });
  expect(new TextDecoder().decode((read as { bytes: Uint8Array }).bytes)).toBe(QUESTION);
  expect(JSON.stringify(line) + written(w.ledger)).not.toContain(QUESTION);
});

test("질문: 입력 고정은 온전하면 참, 바이트가 바뀌었거나 없거나 남의 것이거나 digest가 다르면 거짓, 읽지 못하면 모름이다", () => {
  const w = world();
  start(w);
  const { sourceRef, inputDigest } = recorded(w)!;
  const pinned = (over = {}) => w.ports.ledger.inputPinned({ owner: A, sourceRef, inputDigest, now: NOW, ...over });
  expect(pinned()).toEqual({ known: true, value: true });
  expect(pinned({ owner: B })).toEqual({ known: true, value: false });
  expect(pinned({ inputDigest: D1 })).toEqual({ known: true, value: false });
  w.store.read = () => ({ status: "unknown" });
  expect(pinned()).toEqual({ known: false });
  delete w.store.read;
  flip(pathOf(w, sourceRef));
  expect(pinned()).toEqual({ known: true, value: false });
  unlinkSync(pathOf(w, sourceRef));
  expect(pinned()).toEqual({ known: true, value: false });
});

test("질문: 보관소의 바이트를 바꾸면 새 부탁도 이미 적힌 부탁도 거절되고 장부와 그 파일을 고치지 않는다", () => {
  const w = world();
  // 저장을 마친 뒤 장부에 적기 전에 바뀐다: 저장이 확인하는 첫 읽기 다음의 읽기부터 바뀐 바이트다.
  let reads = 0;
  w.store.read = (key) => {
    reads += 1;
    if (reads === 2) flip(join(w.dir, key.slice("result/".length)));
    return w.results.read(key);
  };
  expect(start(w)).toEqual(notFixed);
  expect(w.calls).toEqual(["findToolRequest", "inputSource", "inputSource"]);
  expect(recorded(w)).toBeNull();

  const again = world();
  expect(start(again)).toMatchObject({ outcome: "ok" });
  const path = pathOf(again, recorded(again)!.sourceRef);
  const changed = flip(path);
  const before = written(again.ledger);
  expect(start(again)).toEqual(notFixed);
  expect(written(again.ledger)).toBe(before);
  expect(readFileSync(path).equals(changed)).toBe(true);
});

test("질문: 저장은 됐는데 장부 쓰기가 실패하면 unknown이고, 다시 부탁하면 같은 파일 하나로 접수된다. 그사이 다른 질문도 막히지 않는다", () => {
  const w = world();
  w.over.recordToolRequest = () => {
    throw new Error("쓰기 실패");
  };
  expect(start(w)).toEqual(unknown("start_worker"));
  expect(recorded(w)).toBeNull();
  const [orphan] = readdirSync(w.dir);
  delete w.over.recordToolRequest;
  expect(start(w)).toMatchObject({ outcome: "ok", phase: "waiting_assignment" });
  expect(readdirSync(w.dir)).toEqual([orphan!]);
  expect(recorded(w)!.sourceRef).toBe(`results/${orphan}`);

  const other = world();
  other.over.recordToolRequest = () => ({ ok: false, reason: "intake_closed" });
  expect(start(other)).toEqual(refused("start_worker", "intake_closed"));
  delete other.over.recordToolRequest;
  expect(start(other, "다른 질문")).toMatchObject({ outcome: "ok" });
  expect(recorded(other)!.inputDigest).toBe(digest("다른 질문"));
});

test("질문: 저장이 실패하면 장부에 적지 않고, 장부에 적힌 뒤 답을 잃었으면 다시 부탁해도 줄과 파일이 하나다", () => {
  const w = world();
  w.store.putNew = () => ({ status: "unknown" });
  expect(start(w)).toEqual(unknown("start_worker"));
  expect(w.calls).toEqual(["findToolRequest", "inputSource"]);
  expect(readdirSync(w.dir)).toEqual([]);
  delete w.store.putNew;

  w.over.recordToolRequest = ((input: Parameters<Ledger["recordToolRequest"]>[0]) => {
    w.ledger.recordToolRequest(input);
    throw new Error("답을 잃음");
  }) as Fn;
  expect(start(w)).toEqual(unknown("start_worker"));
  const line = recorded(w)!;
  w.calls.length = 0;
  expect(start(w)).toEqual({ outcome: "ok", tool: "start_worker", ref: line.ref, phase: "waiting_assignment" });
  expect(w.calls).toEqual(["findToolRequest", "inputSource"]);
  expect(readdirSync(w.dir)).toHaveLength(1);
});

test("질문: 줄은 있는데 파일이 없으면 거절하고 다시 만들지 않는다. 같은 키의 다른 질문은 충돌이고 앞 질문의 파일을 바꾸거나 늘리지 않는다", () => {
  const w = world();
  start(w);
  const path = pathOf(w, recorded(w)!.sourceRef);
  const kept = readFileSync(path);
  const { ref } = recorded(w)!;
  expect(start(w, "다른 질문")).toEqual(refused("start_worker", "retry_conflict", ref));
  expect(readdirSync(w.dir)).toHaveLength(1);
  expect(readFileSync(path).equals(kept)).toBe(true);
  unlinkSync(path);
  expect(start(w)).toEqual(notFixed);
  expect(readdirSync(w.dir)).toEqual([]);
});

test("질문: 글자 수 상한 안이어도 16,384바이트를 넘으면 malformed_argument이고 저장도 기록도 없다", () => {
  const w = world();
  const wide: ToolPorts = { ...live(w), config: { purposeBriefMaxChars: 10_000 } };
  expect(handleToolCall("start_worker", ask("가".repeat(5_462)), ctx(A), wide)).toEqual({ outcome: "refused", tool: "start_worker", reason: "malformed_argument", field: "task.brief" });
  expect(readdirSync(w.dir)).toEqual([]);
  expect(recorded(w)).toBeNull();
  expect(handleToolCall("start_worker", ask("가".repeat(5_461)), ctx(A), wide)).toMatchObject({ outcome: "ok" });
});

test("질문의 기한: 167시간에 부탁해도 입력을 받은 지 168시간 정각의 정리가 지운다", () => {
  // 끝난 입력을 장부가 알려 주는 길과, 장부를 몰라 파일에 적힌 기한만 보는 길이 같은 정각에 지워야 한다.
  for (const known of [true, false]) {
    const w = world(received);
    expect(start(w, QUESTION, NOW + WEEK - HOUR)).toMatchObject({ outcome: "ok" });
    const { sourceRef } = recorded(w)!;
    const at = (now: number) => (known ? sweep(w, now) : sweepBriefs(w.results, { now }, { ended: () => ({ known: false }) }));
    const endings = known ? "applied" : "unknown";
    expect(at(NOW + WEEK - 1)).toEqual(swept([], endings));
    expect(at(NOW + WEEK)).toEqual(swept([sourceRef], endings));
    expect(readdirSync(w.dir)).toEqual([]);
  }
});

test("질문의 기한: 시작해서 도는 작업의 질문도 168시간에 지워진다", () => {
  const w = world(received);
  start(w);
  const { ref, sourceRef } = recorded(w)!;
  const { run } = must(w.ledger.assignToolRequest({ ref, ...assignment(), deadlineAt: NOW + 400 * HOUR }));
  must(w.ledger.startRun({ runId: run.runId, requestId: id(), stopGeneration: 0, now: NOW }));
  expect(sweep(w, NOW + WEEK)).toEqual(swept([sourceRef]));
});

test("질문의 기한: 만료 정각부터, 그리고 취소하거나 잊은 입력의 새 부탁은 input_closed이고 저장도 접수도 하지 않는다", () => {
  const cases: [string, (w: World) => void, number][] = [
    ["만료 정각", () => {}, NOW + WEEK],
    ["200시간", () => {}, NOW + 200 * HOUR],
    ["취소", (w) => must(w.ledger.cancelInput(A, NOW)), NOW],
    ["잊음", forget, NOW],
  ];
  for (const [name, close, now] of cases) {
    const w = world(received);
    close(w);
    expect(start(w, QUESTION, now), name).toEqual(refused("start_worker", "input_closed"));
    expect(readdirSync(w.dir), name).toEqual([]);
    expect(recorded(w), name).toBeNull();
  }
  const last = world(received);
  expect(start(last, QUESTION, NOW + WEEK - 1)).toMatchObject({ outcome: "ok" });
});

// 같은 세션에 넣은 입력 둘: 0시간에 받은 B와 23시간에 받은 A. 부탁은 A가 한다. 저마다 받은 지 168시간에 만료된다.
const together = (ledger: Ledger) => {
  ready(ledger);
  must(ledger.enqueueInput({ requestId: B, source: "admin-dm", sourceRef: { ref: SRC_B, expiresAt: NOW + WEEK }, receivedAt: NOW }));
  must(ledger.enqueueInput({ requestId: A, source: "admin-dm", sourceRef: { ref: SRC_A, expiresAt: NOW + WEEK + 23 * HOUR }, receivedAt: NOW }));
  must(ledger.setProcessedSeq({ sessionId: openSession(ledger).sessionId, processedSeq: 2 }));
};
const sessionSweep = (w: World, now: number) => sweepBriefs(w.results, { now }, { ended: (at) => w.ledger.peekEndedInputs({ now: at, scope: "session" }) });

test("질문의 기한: 같은 세션의 앞 입력이 만료되면 뒤 입력의 질문도 그 정각에 닫히고 지워진다. 결과는 부탁한 입력의 만료를 따른다", () => {
  const w = world(together);
  expect(start(w)).toMatchObject({ outcome: "ok" });
  const line = recorded(w)!;
  const at = (now: number) => briefReader(w.ledger, w.results)({ ref: line.sourceRef, owner: A, digest: line.inputDigest, now });
  expect(at(NOW + WEEK - 1)).toMatchObject({ status: "ok", expiresAt: NOW + WEEK });
  expect(at(NOW + WEEK)).toEqual({ status: "expired" });
  expect(w.ports.ledger.inputPinned({ owner: A, sourceRef: line.sourceRef, inputDigest: line.inputDigest, now: NOW + WEEK })).toEqual({ known: true, value: "expired" });
  expect(start(w, "다른 질문", NOW + WEEK)).toMatchObject({ outcome: "refused" });
  const done = finished(w, A);
  expect(askResult(w, done.ref, A, NOW + WEEK)).toMatchObject({ outcome: "ok" });
  expect(askResult(w, done.ref, A, NOW + WEEK + 23 * HOUR)).toEqual(refused("worker_result", "result_expired"));
  expect(sessionSweep(w, NOW + WEEK - 1)).toEqual(swept([]));
  expect(sessionSweep(w, NOW + WEEK)).toEqual(swept([line.sourceRef]));
});

test("질문의 기한: 같은 세션의 다른 입력을 잊으면 머리의 기한 전이라도 질문이 닫히고 지워지며, 새 부탁은 input_closed다", () => {
  const w = world(together);
  start(w);
  const line = recorded(w)!;
  expect(sessionSweep(w, NOW)).toEqual(swept([]));
  const jobId = id();
  must(w.ledger.applyFrontDoorForget({ sender: "front-door", jobId, requestDigest: digest(jobId), sourceRef: SRC_B, now: NOW }));
  expect(briefReader(w.ledger, w.results)({ ref: line.sourceRef, owner: A, digest: line.inputDigest, now: NOW })).toEqual({ status: "expired" });
  expect(sessionSweep(w, NOW)).toEqual(swept([line.sourceRef]));
  const fresh = world(together);
  must(fresh.ledger.applyFrontDoorForget({ sender: "front-door", jobId, requestDigest: digest(jobId), sourceRef: SRC_B, now: NOW }));
  expect(start(fresh)).toEqual(refused("start_worker", "input_closed"));
  expect(readdirSync(fresh.dir)).toEqual([]);
});

// B가 맡겨 통과한 변경. 앞의 말 A는 넣지 않고 지나갔다.
const CHANGE = (() => {
  const base = [{ path: "README.md", mode: "100644" as const, blob: gitBlobSha(Buffer.from("hello\n")) }];
  const built = buildBundle({ repository: HOMELAB_SMOKE, base_commit: "c".repeat(40), base, changes: [{ path: "README.md", file: { mode: "100644", content: Buffer.from("hello 2\n") } }], title: "인사말을 고친다", body: "한 줄을 바꿨다" }, []);
  if (!built.ok) throw new Error(built.reason);
  const read = readBundle(built.bytes, [], HOMELAB_SMOKE);
  if (!read.ok) throw new Error(read.reason);
  const bundle_digest = sha256Hex(built.bytes);
  const receipt = {
    format: "olive-verification-receipt/v1", bundle_digest, repository: HOMELAB_SMOKE, base_commit: "c".repeat(40), result_tree: read.head.result_tree, command_id: "smoke-test", commands_revision: COMMANDS.revision,
    tool_digest: COMMANDS.find(HOMELAB_SMOKE, "smoke-test")!.toolchain.sha256, outcome: "passed", exit_code: 0, log_digest: "b".repeat(64), log_bytes: 7, verified_at: NOW,
  };
  const result: Result = { ...resultOf({ outcome: "completed", stage: "output", reason: null, receipt: Buffer.from(canonicalJson(receipt)) }, []), refs: [artifactRef({ digest: bundle_digest, length: built.bytes.length })] };
  const request = new TextEncoder().encode(requestText({ repository: "ukyi-app/homelab-smoke", base_commit: "c".repeat(40), base_tree: gitTreeSha(base), request: "인사말을 고친다" })!);
  const plain = { state: "changed", bundle_digest, changed_files: 1, verification: "passed" };
  const author_notes = { verified: false, title: "인사말을 고친다", description: "한 줄을 바꿨다", description_cut: false, files: [{ name: "`README.md`", change: "modified" }], more_files: 0, hidden_files: 0, left_out: [] };
  return { result, request, plain, noted: { ...plain, author_notes }, artifacts: { read: () => ({ status: "ok" as const, bytes: built.bytes, expiresAt: Number.MAX_SAFE_INTEGER }) } };
})();
function changed({ forgets = false, changeNotes = true, over, faults }: { forgets?: boolean; changeNotes?: boolean; over?: Fn; faults?: { at(point: string): void } }) {
  const w = world((ledger) => {
    longOwners(ledger);
    const { sessionId } = openSession(ledger);
    if (forgets) must(ledger.applyFrontDoorForget({ sender: "front-door", jobId: id(), requestDigest: digest("forget"), sourceRef: SRC_A, now: NOW }));
    must(ledger.setProcessedSeq({ sessionId, processedSeq: 2, unsettled: [2] }));
  }, faults === undefined ? {} : { faults }, CHANGE.artifacts, changeNotes);
  const { ref } = finished(w, B, CHANGE.result);
  const brief = storeBrief(w.results, { owner: B, retryKey: keyOf(B), body: CHANGE.request, now: NOW, expiresAt: NOW + HOUR });
  if (brief.status !== "stored") throw new Error(brief.status);
  // finished가 적는 부탁의 줄에는 저장한 글이 없다. 줄의 자리와 digest만 실제로 저장한 부탁의 것으로 바꾼다.
  w.over.readToolRequest = ((q: { owner: string; ref: string }) => {
    const read = w.ledger.readToolRequest(q) as { known: true; value: object };
    return { known: true, value: { ...read.value, sourceRef: brief.ref, inputDigest: brief.digest } };
  }) as Fn;
  if (over !== undefined) w.over.peekForgottenBesideStrict = over;
  w.calls.length = 0;
  const answer = askResult(w, ref, B) as { outcome: string; change?: object };
  return { w, change: answer.change ?? answer, asked: w.calls.filter((name) => name === "peekForgottenBesideStrict").length };
}

test("고친 내용의 글: 넣지 않고 지나간 앞말을 잊어 묶음이 닫혔으면 그 칸만 빠지고 changed는 그대로다. 잊지 않았으면 칸이 있다", () => {
  expect(changed({}).change).toEqual(CHANGE.noted);
  const { w, change } = changed({ forgets: true });
  expect(change).toEqual(CHANGE.plain);
  // 묶음의 정리와 게시는 이 잊음을 세고, 결과의 읽기는 세지 않는다.
  expect([{}, { countPassedOver: true }].map((over) => w.ledger.peekForgottenBesideStrict({ requestId: B, ...over }))).toEqual([{ known: true, value: false }, { known: true, value: true }]);
});

test("고친 내용의 글: 잊음을 읽지 못하면 그 칸만 빠지고 changed는 그대로다. 끈 감독은 그 읽기를 하지 않는다", () => {
  const failing = { at: (point: string) => { if (point === "forget_read") throw new Error("읽기 오류"); } };
  const cases: [string, Parameters<typeof changed>[0]][] = [
    ["장부의 읽기 오류", { faults: failing }],
    ["던짐", { over: () => { throw new Error("장부"); } }],
    ["꼴 밖의 답", { over: () => ({ known: true, value: null }) }],
  ];
  for (const [name, given] of cases) {
    const { change, asked } = changed(given);
    expect([name, change, asked]).toEqual([name, CHANGE.plain, 1]);
  }
  for (const forgets of [false, true]) {
    const { change, asked } = changed({ forgets, changeNotes: false });
    expect([JSON.stringify(change), asked]).toEqual([JSON.stringify(CHANGE.plain), 0]);
  }
});

test("결과의 기한: 같은 세션의 다른 말을 잊으면 그 말에서 나온 질문의 결과도 곧바로 result_expired이고 정리가 지운다. 취소로는 닫히지 않는다", () => {
  const w = world(together);
  const done = finished(w, A);
  const sweep = () => sweepResults(w.results, { now: NOW }, { ended: (at) => w.ledger.peekEndedInputs({ now: at, scope: "result" }) });
  must(w.ledger.cancelInput(B, NOW));
  expect(askResult(w, done.ref)).toEqual(given(done.ref));
  expect(sweep()).toMatchObject({ status: "ok", deleted: [] });
  const jobId = id();
  must(w.ledger.applyFrontDoorForget({ sender: "front-door", jobId, requestDigest: digest(jobId), sourceRef: SRC_B, now: NOW }));
  expect(askResult(w, done.ref)).toEqual(refused("worker_result", "result_expired"));
  expect(sweep()).toMatchObject({ status: "ok", deleted: [done.storedRef] });
});

test("질문: 조회와 쓰기 사이에 같은 키가 생겨 충돌로 답하면 이번에 쓴 파일만 지운다. 앞 줄이 가리키는 파일과, 적혔는지 모르는 질문은 남긴다", () => {
  const w = world();
  start(w, "앞 질문");
  const line = recorded(w)!;
  const kept = readdirSync(w.dir);
  w.over.findToolRequest = () => ({ known: true, value: null });
  expect(start(w, "다른 질문")).toEqual(refused("start_worker", "retry_conflict", line.ref));
  expect(readdirSync(w.dir)).toEqual(kept);

  // 같은 질문을 다른 역할로 부탁한 앞 줄: 이번에 쓴 파일이 그 줄의 파일이다.
  const same = world();
  const place = same.ports.briefs.place({ owner: A, retryKey: keyOf(A), brief: QUESTION }) as { value: { sourceRef: string; inputDigest: string } };
  must(same.ledger.recordToolRequest({ ref: id(), owner: A, dedupeKey: keyOf(A), role: "isolated_reader", purpose: "diagnose", ...place.value, sessionId: SESSION.id, callId: id(), now: NOW }));
  same.over.findToolRequest = () => ({ known: true, value: null });
  expect(start(same)).toMatchObject({ outcome: "refused", reason: "retry_conflict" });
  expect(readdirSync(same.dir)).toEqual([place.value.sourceRef.slice("results/".length)]);

  const strange = world();
  strange.over.recordToolRequest = () => ({ ok: true, outcome: "existing", request: row({ owner: B }) });
  expect(start(strange)).toEqual(unknown("start_worker"));
  expect(readdirSync(strange.dir)).toHaveLength(1);
});

test("질문의 기한: 장부에 적히지 않은 질문을 169시간에 다시 부탁하면 정리 앞이든 뒤든 같은 거절이고 되살아나지 않는다", () => {
  const w = world(received);
  w.over.recordToolRequest = () => {
    throw new Error("쓰기 실패");
  };
  expect(start(w)).toEqual(unknown("start_worker"));
  delete w.over.recordToolRequest;
  const [orphan] = readdirSync(w.dir);
  const late = NOW + 169 * HOUR;
  expect(start(w, QUESTION, late)).toEqual(refused("start_worker", "input_closed"));
  expect(sweep(w, late)).toEqual(swept([`results/${orphan}`]));
  expect(start(w, QUESTION, late)).toEqual(refused("start_worker", "input_closed"));
  expect(readdirSync(w.dir)).toEqual([]);
});

test("질문: 이미 맡긴 작업을 기한 뒤에 다시 부탁하면 정리 앞이든 뒤든 input_not_fixed가 아니라 input_closed이고 그 작업의 참조를 싣는다", () => {
  const w = world(received);
  start(w);
  const { ref } = recorded(w)!;
  const closed = refused("start_worker", "input_closed", ref);
  expect(start(w, QUESTION, NOW + WEEK)).toEqual(closed);
  sweep(w, NOW + WEEK);
  expect(readdirSync(w.dir)).toEqual([]);
  expect(start(w, QUESTION, NOW + WEEK)).toEqual(closed);
});

test("잊은 질문: 정리 전에도 질문을 읽는 길이 원문을 주지 않고, 다음 정리가 장부에 적히지 않은 것까지 지운다. 취소도 같다", () => {
  for (const [name, close] of [["잊음", forget], ["취소", (w: World) => must(w.ledger.cancelInput(A, NOW))]] as const) {
    const w = world(received);
    start(w);
    const { sourceRef, inputDigest } = recorded(w)!;
    // 목적이 다른 부탁은 저장까지만 되고 장부에 적히지 않았다.
    const orphan = w.ports.briefs.store({ owner: A, retryKey: `start_worker:${A}:rebut`, brief: "다른 질문", now: NOW });
    if (!orphan.known || !orphan.value.ok) throw new Error("준비");
    const read = briefReader(w.ledger, w.results);
    const query = { ref: sourceRef, owner: A, digest: inputDigest, now: NOW + 1_000 };
    expect(read(query), name).toMatchObject({ status: "ok" });
    close(w);
    expect(read(query), name).toEqual({ status: "expired" });
    expect(w.ports.ledger.inputPinned({ owner: A, sourceRef, inputDigest, now: NOW + 1_000 }), name).toEqual({ known: true, value: "expired" });
    expect(sweep(w, NOW + HOUR), name).toEqual(swept([sourceRef, orphan.value.sourceRef].sort()));
    expect(readdirSync(w.dir), name).toEqual([]);
  }
});

test("질문: 장부를 읽지 못하면 기한 지난 질문은 그래도 지우고, 새 부탁은 저장하지 않으며, 읽는 길은 모름이다", () => {
  let fail = false;
  const w = world(received, {
    faults: {
      at(point) {
        if (fail && point === "read") throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" });
      },
    },
  });
  start(w);
  const { sourceRef, inputDigest } = recorded(w)!;
  fail = true;
  expect(briefReader(w.ledger, w.results)({ ref: sourceRef, owner: A, digest: inputDigest, now: NOW })).toEqual({ status: "unknown" });
  expect(w.ports.briefs.store({ owner: A, retryKey: "x", brief: "다른 질문", now: NOW })).toEqual({ known: false });
  expect(sweep(w, NOW + WEEK - 1)).toEqual(swept([], "unknown"));
  expect(sweep(w, NOW + WEEK)).toEqual(swept([sourceRef], "unknown"));
  expect(readdirSync(w.dir)).toEqual([]);
});

test("질문: 입력 수명의 답이 꼴 밖이거나 접수하지 않은 입력이면 저장하지 않고 모름이다", () => {
  const w = world(received);
  for (const answer of [null, { known: true }, { known: true, value: { expiresAt: "x", ended: false } }, { known: true, value: { expiresAt: NOW + WEEK } }, { known: true, value: null }]) {
    w.over.inputSource = () => answer;
    expect(start(w), JSON.stringify(answer)).toEqual(unknown("start_worker"));
  }
  expect(readdirSync(w.dir)).toEqual([]);
  expect(briefReader(w.ledger, w.results)({ ref: `results/${id()}`, owner: STRANGER, digest: D1, now: NOW })).toEqual({ status: "absent" });
});

test("질문: 장부가 확정으로 거절하면 이번에 만든 파일은 곧바로 지우고, 앞선 부탁이 만든 파일은 두며, 모르는 쓰기의 파일도 둔다", () => {
  const w = world(received);
  for (const reason of ["stopped", "intake_closed", "snapshot_hold", "stop_preparing"]) {
    w.over.recordToolRequest = () => ({ ok: false, reason });
    expect(start(w, `${reason} 때의 질문`)).toMatchObject({ outcome: "refused" });
    expect(readdirSync(w.dir), reason).toEqual([]);
  }
  w.over.recordToolRequest = () => ({ ok: false, reason: "ledger_unwritable" });
  expect(start(w)).toEqual(unknown("start_worker"));
  const kept = readdirSync(w.dir);
  expect(kept).toHaveLength(1);
  w.over.recordToolRequest = () => ({ ok: false, reason: "intake_closed" });
  expect(start(w)).toEqual(refused("start_worker", "intake_closed"));
  expect(readdirSync(w.dir)).toEqual(kept);
});

// ---- 읽기 ----

test("worker_status: 자기 부탁은 단계, 없는 부탁과 남의 부탁은 같은 not_found이고 남의 줄은 그대로다", () => {
  const w = world();
  const own = waiting(w.ledger, A);
  const others = waiting(w.ledger, B);
  const ports = opened(w.ports);
  expect(handleToolCall("worker_status", refArgs(own), ctx(A), ports)).toEqual({ outcome: "ok", tool: "worker_status", ref: own, phase: "waiting_assignment" });
  const missing = handleToolCall("worker_status", refArgs(MISSING), ctx(A), ports);
  expect(missing).toEqual(refused("worker_status", "not_found"));
  expect(handleToolCall("worker_status", refArgs(others), ctx(A), ports)).toEqual(missing);
  const { ref: started } = running(w.ledger, B);
  expect(handleToolCall("worker_status", refArgs(started), ctx(A), ports)).toEqual(missing);
  expect(handleToolCall("worker_status", refArgs(started), ctx(B), ports)).toEqual({ outcome: "ok", tool: "worker_status", ref: started, phase: "preparing" });
});

test("worker_status: 참조 읽기가 남의 줄을 주면 not_found, 던짐·읽기 실패·꼴이 틀린 자기 줄·다른 참조의 자기 줄은 unknown이다", () => {
  const cases: [string, Fn, ToolAnswer][] = [
    ["남의 줄", () => ({ known: true, value: row({ owner: B }) }), refused("worker_status", "not_found")],
    ["남의 줄(꼴이 틀려도)", () => ({ known: true, value: row({ owner: B, phase: "lost" }) }), refused("worker_status", "not_found")],
    [
      "던짐",
      () => {
        throw new Error("장부 실패");
      },
      unknown("worker_status"),
    ],
    ["읽기 실패", () => ({ known: false, reason: "io" }), unknown("worker_status")],
    ["꼴이 틀린 자기 줄", () => ({ known: true, value: row({ role: "root" }) }), unknown("worker_status")],
    ["소유자 칸이 문자열이 아님", () => ({ known: true, value: row({ owner: 7 }) }), unknown("worker_status")],
    ["다른 참조의 자기 줄", () => ({ known: true, value: row({ ref: "ffffffff-0000-4000-8000-00000000000f" }) }), unknown("worker_status")],
  ];
  for (const [name, fake, expected] of cases) {
    const w = world();
    w.over.readToolRequest = fake;
    expect(handleToolCall("worker_status", refArgs(MISSING), ctx(A), opened(w.ports)), name).toEqual(expected);
  }
});

// 소유자 칸이 문자열이지만 UUID 꼴이 아닌 값. 남의 줄인지 가릴 수 없다.
const BAD_OWNERS = ["", " ", "AAAAAAAA-0000-4000-8000-000000000001", `${A} `, "owner-a"];

test("읽기: 소유자 칸이 UUID 꼴이 아닌 줄(빈 문자열 등)은 남의 줄이 아니라 모름이고, 기록·취소를 부르지 않는다", () => {
  for (const bad of BAD_OWNERS) {
    const byKey = world();
    byKey.over.findToolRequest = () => ({ known: true, value: row({ owner: bad }) });
    const beforeKey = written(byKey.ledger);
    const startAnswer = handleToolCall("start_worker", startArgs(SRC_A), ctx(A), opened(byKey.ports));
    expect({ calls: byKey.calls, written: written(byKey.ledger) === beforeKey }, bad).toEqual({ calls: ["findToolRequest"], written: true });
    expect(startAnswer, bad).toEqual(unknown("start_worker"));
    expect(byKey.ports.ledger.findByRetryKey({ owner: A, retryKey: keyOf(A) }), bad).toEqual({ known: false });

    const byRef = world();
    byRef.over.readToolRequest = () => ({ known: true, value: row({ owner: bad }) });
    const beforeRef = written(byRef.ledger);
    expect(handleToolCall("worker_status", refArgs(MISSING), ctx(A), opened(byRef.ports)), bad).toEqual(unknown("worker_status"));
    expect(handleToolCall("worker_result", refArgs(MISSING), ctx(A), opened(byRef.ports)), bad).toEqual(unknown("worker_result"));
    expect(handleToolCall("cancel_worker", refArgs(MISSING), ctx(A), opened(byRef.ports)), bad).toEqual(unknown("cancel_worker"));
    expect(byRef.ports.ledger.readOwnedWork({ owner: A, ref: MISSING }), bad).toEqual({ known: false });
    expect(byRef.calls, bad).toEqual(["readToolRequest", "readToolRequest", "readToolRequest", "readToolRequest"]);
    expect(written(byRef.ledger), bad).toBe(beforeRef);
    expect(byRef.events, bad).toEqual([]);
  }
});

test("읽기: 장부 줄의 칸은 한 번만 읽고, 소유자를 판정한 값 그대로 옮긴다", () => {
  // 읽을 때마다 다른 값을 내는 접근자: 처음은 자기 소유자, 그 뒤는 남의 소유자.
  const shifting = (counter: { n: number }) => ({
    ...row(),
    get owner() {
      counter.n += 1;
      return counter.n === 1 ? A : B;
    },
  });
  const byRef = world();
  const refReads = { n: 0 };
  byRef.over.readToolRequest = () => ({ known: true, value: shifting(refReads) });
  expect(byRef.ports.ledger.readOwnedWork({ owner: A, ref: MISSING })).toMatchObject({ known: true, value: { owner: A, ref: MISSING } });
  expect(refReads.n).toBe(1);

  const byKey = world();
  const keyReads = { n: 0 };
  byKey.over.findToolRequest = () => ({ known: true, value: shifting(keyReads) });
  expect(byKey.ports.ledger.findByRetryKey({ owner: A, retryKey: keyOf(A) })).toMatchObject({ known: true, value: { owner: A, retryKey: keyOf(A) } });
  expect(keyReads.n).toBe(1);
});

test("읽기: 재시도 키가 장부의 중복 키 꼴(1~200자, 허용 문자)이 아닌 자기 줄은 상태·결과·취소 모두 unknown이고 취소를 부르지 않는다", () => {
  for (const bad of ["", " ", "a b", ":start", "x".repeat(201), "키", "start_worker\n"]) {
    // 실제 장부에 있는 자기 대기 부탁의 줄에서 키만 바꾼다: 키를 거르지 않으면 취소가 실제로 적힌다.
    const w = world();
    const own = waiting(w.ledger, A);
    w.over.readToolRequest = () => ({ known: true, value: row({ ref: own, dedupeKey: bad }) });
    const before = written(w.ledger);
    const ports = opened(w.ports);
    const answers = ["worker_status", "worker_result", "cancel_worker"].map((tool) => handleToolCall(tool, refArgs(own), ctx(A), ports));
    expect({ answers, calls: w.calls, written: written(w.ledger) === before }, JSON.stringify(bad)).toEqual({
      answers: ["worker_status", "worker_result", "cancel_worker"].map(unknown),
      calls: ["readToolRequest", "readToolRequest", "readToolRequest"],
      written: true,
    });
  }
  // 처리기가 만들지 않는 꼴이라도 장부가 받는 키(200자, 허용 문자 전부)는 그대로 옮긴다.
  for (const good of ["x".repeat(200), "manual/key@1+a=b.c_d-e:f"]) {
    const w = world();
    w.over.readToolRequest = () => ({ known: true, value: row({ dedupeKey: good }) });
    expect(w.ports.ledger.readOwnedWork({ owner: A, ref: MISSING }), good).toMatchObject({ known: true, value: { retryKey: good } });
    expect(handleToolCall("worker_status", refArgs(MISSING), ctx(A), opened(w.ports)), good).toEqual({ outcome: "ok", tool: "worker_status", ref: MISSING, phase: "waiting_assignment" });
  }
});

test("start_worker: 기록 답의 ok 칸은 한 번만 읽는다(읽을 때마다 바뀌는 답은 모름)", () => {
  const w = world();
  let reads = 0;
  w.over.recordToolRequest = ((input: Record<string, unknown>) => ({
    get ok() {
      reads += 1;
      return reads === 1 ? "maybe" : true;
    },
    outcome: "created",
    request: row({ ref: input.ref }),
  })) as Fn;
  expect(handleToolCall("start_worker", startArgs(SRC_A), ctx(A), opened(w.ports))).toEqual(unknown("start_worker"));
  expect(reads).toBe(1);
});

// ---- cancel_worker ----

test("cancel_worker: 대기 부탁은 not_started로 접수되고 다시 부르면 already_ended다. 지시는 0줄이고 아무것도 보내지 않는다", async () => {
  const w = world();
  const own = waiting(w.ledger, A);
  const ports = opened(w.ports);
  expect(handleToolCall("cancel_worker", refArgs(own), ctx(A), ports)).toEqual({ outcome: "ok", tool: "cancel_worker", ref: own, cancel: "accepted", phase: "not_started" });
  // 관측은 처리기가 답하기 전에 왔다: 받는 쪽은 공장을 만들 때 붙였다.
  expect(w.events.map((e) => e.outcome)).toEqual(["nothing_to_send"]);
  expect(handleToolCall("cancel_worker", refArgs(own), ctx(A), ports)).toEqual(refused("cancel_worker", "already_ended"));
  expect(handleToolCall("worker_status", refArgs(own), ctx(A), ports)).toMatchObject({ outcome: "ok", phase: "not_started" });
  await flush();
  expect(w.sent).toEqual([]);
  expect(w.ledger.unansweredInstructions()).toMatchObject({ known: true, value: { instructions: [] } });
});

test("cancel_worker: 시작한 실행은 stopping으로 접수되고 장부가 적은 지시 줄 하나를 그대로 한 번 보낸다(요청 ID는 문맥의 호출 ID가 아니다)", async () => {
  const w = world();
  const { ref, runId } = running(w.ledger, A);
  const call = ctx(A);
  expect(handleToolCall("cancel_worker", refArgs(ref), call, opened(w.ports))).toEqual({ outcome: "ok", tool: "cancel_worker", ref, cancel: "accepted", phase: "stopping" });
  const read = w.ledger.unansweredInstructions();
  if (!read.known) throw new Error("읽기 실패");
  const cancels = read.value.instructions.filter((i) => i.action === "task_cancel");
  expect(cancels).toHaveLength(1);
  expect(cancels[0]).toMatchObject({ runId });
  expect(cancels[0]?.requestId).not.toBe(call.callId);
  await flush();
  expect(w.sent).toHaveLength(1);
  expect(w.sent[0]?.header).toMatchObject({ action: "task_cancel", request_id: cancels[0]?.requestId });
  expect(w.events.map((e) => e.outcome)).toEqual(["sent"]);
});

test("cancel_worker: 배정됐지만 시작 전인 부탁은 not_started로 닫히고 다시 부르면 already_ended다. 지시는 0줄이다", async () => {
  const w = world();
  const { ref } = running(w.ledger, A, false);
  const ports = opened(w.ports);
  expect(handleToolCall("worker_status", refArgs(ref), ctx(A), ports)).toMatchObject({ outcome: "ok", phase: "queued" });
  expect(handleToolCall("cancel_worker", refArgs(ref), ctx(A), ports)).toEqual({ outcome: "ok", tool: "cancel_worker", ref, cancel: "accepted", phase: "not_started" });
  expect(handleToolCall("cancel_worker", refArgs(ref), ctx(A), ports)).toEqual(refused("cancel_worker", "already_ended"));
  expect(handleToolCall("worker_status", refArgs(ref), ctx(A), ports)).toMatchObject({ outcome: "ok", phase: "not_started" });
  await flush();
  expect(w.sent).toEqual([]);
  expect(w.ledger.unansweredInstructions()).toMatchObject({ known: true, value: { instructions: [] } });
});

test("cancel_worker: 남의 부탁은 not_found이고 취소를 부르지 않으며 그 부탁은 대기 그대로다", () => {
  const w = world();
  const others = waiting(w.ledger, B);
  const before = written(w.ledger);
  expect(handleToolCall("cancel_worker", refArgs(others), ctx(A), opened(w.ports))).toEqual(refused("cancel_worker", "not_found"));
  expect(w.calls).toEqual(["readToolRequest"]);
  expect(written(w.ledger)).toBe(before);
  expect(w.events).toEqual([]);
});

test("cancel_worker: 장부의 stop_unknown·invariant_violation·던짐은 unknown이고 아무것도 보내지 않는다", async () => {
  const cases: [string, Fn][] = [
    ["stop_unknown", () => ({ ok: false, reason: "stop_unknown" })],
    ["invariant_violation", () => ({ ok: false, reason: "invariant_violation" })],
    [
      "던짐",
      () => {
        throw new Error("쓰기 실패");
      },
    ],
  ];
  for (const [name, fake] of cases) {
    const w = world();
    const { ref } = running(w.ledger, A);
    w.over.cancelToolRequest = fake;
    expect(handleToolCall("cancel_worker", refArgs(ref), ctx(A), opened(w.ports)), name).toEqual(unknown("cancel_worker"));
    await flush();
    expect(w.sent, name).toEqual([]);
  }
});

test("cancel_worker: 같은 호출 ID로 두 번 부르면 둘 다 접수되고 서로 다른 요청 ID의 지시가 두 줄이다(같은 호출의 답 재생은 세션 계약의 일)", () => {
  const w = world();
  const { ref } = running(w.ledger, A);
  const call = ctx(A);
  const ports = opened(w.ports);
  expect(handleToolCall("cancel_worker", refArgs(ref), call, ports)).toMatchObject({ outcome: "ok", phase: "stopping" });
  expect(handleToolCall("cancel_worker", refArgs(ref), call, ports)).toMatchObject({ outcome: "ok", phase: "stopping" });
  const read = w.ledger.unansweredInstructions();
  if (!read.known) throw new Error("읽기 실패");
  const ids = read.value.instructions.filter((i) => i.action === "task_cancel").map((i) => i.requestId);
  expect(new Set(ids).size).toBe(2);
});

// ---- 조립 ----

test("조립: 취소 관측 포트·장부 함수가 없으면 만들 때 던지고, 만든 포트는 바꿀 수 없다", () => {
  const w = world();
  const base = {
    ledger: w.ledger,
    results: w.results,
    policy: { judge: () => "allowed" as const },
    config: { purposeBriefMaxChars: 10 },
    random: { bytes: (n: number) => new Uint8Array(n) },
    cancel: { links: { mayIssue: () => ({ ok: true as const }) }, clock: { now: () => NOW }, signer: { seal: () => ({}) as never }, sink: { send: async () => "sent" as const }, observe: () => {} },
  } satisfies ToolAdapterDeps;
  expect(() => createToolPorts({ ...base, cancel: { ...base.cancel, observe: undefined as never } })).toThrow(TypeError);
  expect(() => createToolPorts({ ...base, results: undefined as never })).toThrow(TypeError);
  const bound = Object.fromEntries(NAMES.map((name) => [name, (w.ledger[name] as Fn).bind(w.ledger)]));
  expect(() => createToolPorts({ ...base, ledger: bound as unknown as ToolLedger })).not.toThrow();
  expect(() => createToolPorts({ ...base, ledger: { ...bound, findToolRequest: undefined } as unknown as ToolLedger })).toThrow(TypeError);
  expect(() => createToolPorts({ ...base, ledger: { ...bound, liveSession: undefined } as unknown as ToolLedger })).toThrow(TypeError);
  expect(() => liveSessionPort({} as never)).toThrow(TypeError);
  const ports = createToolPorts(base);
  expect(Object.isFrozen(ports) && Object.isFrozen(ports.ledger) && Object.isFrozen(ports.config)).toBe(true);
});

test("정적: tools-adapter.ts는 시계·난수·타이머·환경을 직접 부르지 않고, 소유자를 가리지 않는 장부 읽기와 배정을 잇지 않는다", async () => {
  const source = (await readText("src/supervisor/runtime/tools-adapter.ts"))
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("//"))
    .join("\n");
  for (const banned of [
    /process\.env/,
    /\bprocess\b/,
    /\bDate\b/,
    /\bperformance\b/,
    /\bMath\.random\b/,
    /\bcrypto\b/,
    /\bsetTimeout\b/,
    /\bsetInterval\b/,
    /\bBun\b/,
    /["']node:/,
    /["']bun:/,
    /listWaitingToolRequests/,
    /assignToolRequest/,
    /\bgetRun\b/,
    /\blistRuns\b/,
  ]) {
    expect(source, String(banned)).not.toMatch(banned);
  }
});
