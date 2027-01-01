// 실제 현관을 고른 조립(boot.ts의 LiveFrontDoor): 연결마다 현관 링크(같은 장부 시계·조립의 접수 문·장부 nonce·프로세스에 하나인 처리기),
// 복원 포트·2단계 이웃 행을 그 링크로, D-221의 래치 예외(정지 준비·정지 확정은 닫힌 채 계속, 풀기 확정만 100, 그 밖의 폐기는 96),
// 풀기 확정의 바로 답을 실은 뒤에만 끝내기, 풀기 거절 까닭의 기록, D-222의 필수 이웃, 후보 내용 조회의 포트(프로세스에 하나). 장부는 실제 임시 장부, 서버는 가짜, 현관 수신은
// 시험이 쥔 대역(링크는 조립이 넘긴 createLink로 만든다), 현관 봉투는 시험 키로 계약의 seal이 봉한다. 복원 단계의 현관 답(링크의 답 기다림이
// 단계 기한보다 짧음, 현관이 바뀔 때 옛 링크의 물음)도 여기서 본다. 실제 TLS 위의 한 바퀴는 boot-frontdoor-loopback.test.ts다.
import { describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { parsePrincipal } from "../../../src/contract/v1/index.ts";
import { type Envelope, FRONTDOOR_CONTRACT, type LearnedBundle } from "../../../src/contract/v2/index.ts";
import type { FrontDoorLink } from "../../../src/supervisor/frontdoor/link.ts";
import { frontDoorOriginOf } from "../../../src/supervisor/frontdoor/effects.ts";
import { replyRequestDigest } from "../../../src/supervisor/frontdoor/reply-candidates.ts";
import { createFileResultBackend } from "../../../src/supervisor/scheduler/result-store-file.ts";
import { storeReply } from "../../../src/supervisor/scheduler/result-store.ts";
import { type LiveFrontDoor, type RunningSupervisor, SUPERVISOR_EXIT } from "../../../src/supervisor/runtime/boot.ts";
import type { FrontDoorReceiver, FrontDoorSend } from "../../../src/supervisor/transport/frontdoor-socket.ts";
import { createSessionInput } from "../../../src/supervisor/dispatch/session-input.ts";
import type { SessionLoopPorts } from "../../../src/supervisor/dispatch/session-loop.ts";
import type { SharedClock } from "../../../src/supervisor/runtime/shared-clock.ts";
import { createToolCalls, type ToolCallPorts, type ToolCalls } from "../../../src/supervisor/dispatch/tool-calls.ts";
import { valueDigestOf } from "../../../src/contract/session-io/index.ts";
import { beginSession, digest, grant, must, SESSION_EXECUTOR, session } from "../../ledger/helpers.ts";
import { openLearnedFiles } from "../../../src/supervisor/learned/files.ts";
import { bundleBytes, commitOf, type Page, pieceOf } from "../knowledge/bundle.ts";
import { save, SENTENCE, talk } from "../learned/learned-world.ts";
import { forget } from "../memos/memo-world.ts";
import { executorKey, FILES, registryDoc, SESSION_TARGET, type World, world } from "./boot-world.ts";

const NAMESPACE = "olive";
const POLICY = "policy-1";

interface Front {
  readonly w: World;
  readonly live: LiveFrontDoor;
  // 감독이 이 연결에 실은 봉투(차례대로).
  readonly sent: Envelope[];
  // 이 함수가 약속을 돌려주면 그 봉투의 싣기는 그 약속이 풀릴 때 끝난다(로컬 쓰기의 끝을 늦춘다).
  hold: ((envelope: Envelope) => Promise<void> | undefined) | null;
  // 현관의 권위 정지 기록(감독이 stop_record_lookup으로 물으면 이 값으로 답한다).
  record: { state: "absent" } | { state: "recorded"; generation: number; stopped: boolean };
  link: FrontDoorLink | null;
  // 거짓이면 감독의 정지 기록 조회에 답하지 않는다(붙었지만 멎은 현관).
  answerLookups: boolean;
  // 감독이 실은 봉투의 동작을 연결 차례(1부터)와 함께 적는다.
  readonly sentOn: [number, string][];
  connect(): Promise<FrontDoorLink>;
  effect(action: string, body: Record<string, unknown>): Promise<unknown>;
}

const flushAll = async (w: World) => {
  for (let i = 0; i < 5; i += 1) await w.time.flush();
};

// 실제 현관을 고른 세계. 현관 수신은 시험이 쥔 대역이고, 링크는 조립이 넘긴 createLink(조립의 배선 그대로)로 만든다.
// 단계 기한은 링크의 답 기다림 여유(5초)보다 길어야 실제 현관을 받는다(boot.ts의 FRONT_REPLY_MARGIN_MS).
const STEP_WAIT_MS = 8_000;

function frontWorld(over: { otherPeers?: string[]; namespace?: string; restoreStepWaitMs?: number } = {}): Front {
  const supervisor = generateKeyPairSync("ed25519");
  const front = generateKeyPairSync("ed25519");
  const live: LiveFrontDoor = {
    kind: "live",
    namespace: over.namespace ?? NAMESPACE,
    seal: (input) => FRONTDOOR_CONTRACT.seal(input, supervisor.privateKey),
    frontDoorKey: () => front.publicKey,
  };
  let createLink: ((send: FrontDoorSend) => FrontDoorLink) | null = null;
  let connections = 0;
  const state = {} as Front;
  const receiver: FrontDoorReceiver = {
    admit: () => {
      throw new Error("시험은 소켓을 넘기지 않는다");
    },
    current: () => state.link ?? undefined,
    tick: () => {},
    retrust: () => 0,
    close: () => {},
  };
  const w = world({
    settings: {
      otherPeers: over.otherPeers ?? ["front-door"],
      timing: { beatEveryMs: 100, beatWaitMs: 1_000, restoreStepWaitMs: over.restoreStepWaitMs ?? STEP_WAIT_MS, startupWaitMs: 500, stopWaitMs: 700 },
    },
    deps: { frontDoor: live },
    makers: {
      frontDoorReceiver: (options) => {
        createLink = options.createLink;
        w.captured.frontReceiver = { value: receiver, options };
        return receiver;
      },
    },
  });
  const seal = (action: string, body: unknown): Envelope =>
    FRONTDOOR_CONTRACT.seal(
      { sender: "front-door", recipient: "supervisor", action, request_id: randomUUID(), issued_at: w.wall - 1_000, nonce: randomBytes(16).toString("hex"), body },
      front.privateKey,
    );
  Object.assign(state, {
    w,
    live,
    sent: [],
    hold: null,
    record: { state: "recorded", generation: 3, stopped: false },
    link: null,
    answerLookups: true,
    sentOn: [],
    async connect() {
      if (createLink === null) throw new Error("수신을 만들지 않았다");
      connections += 1;
      const connection = connections;
      const made: FrontDoorLink = createLink((envelope) => {
        state.sent.push(envelope);
        state.sentOn.push([connection, envelope.header.action]);
        w.trace.push(`front_send:${envelope.header.action}`);
        // 감독의 정지 기록 조회에는 현관이 곧바로 답한다(answerLookups가 거짓이면 답하지 않는다).
        if (envelope.header.action === "stop_record_lookup" && state.answerLookups) {
          const reply = seal("stop_record", { in_reply_to: envelope.header.request_id, record: state.record });
          queueMicrotask(() => void made.receive(reply));
        }
        return state.hold?.(envelope) ?? Promise.resolve();
      });
      const shook = (await made.receive(seal("handshake", { policy_revision: POLICY }))) as { kind: string; replied: boolean };
      expect(shook).toMatchObject({ kind: "handshake", replied: true });
      state.link = made;
      return made;
    },
    effect: (action: string, body: Record<string, unknown>) => state.link!.receive(seal(action, body)),
  });
  return state;
}

async function started(f: Front): Promise<RunningSupervisor> {
  const result = await f.w.boot();
  if (!result.ok) throw new Error(`기동하지 못했다: ${result.step} ${result.reason}`);
  await f.connect();
  return result.running;
}

async function untilOpen(w: World): Promise<void> {
  for (let i = 0; i < 30 && !w.events.some((e) => e.event === "restore_step" && e.fields.step === 5); i += 1) await w.time.advance(w.settings.timing.beatEveryMs);
  expect(w.events.find((e) => e.event === "restore_step" && e.fields.step === 5)?.fields).toEqual({ step: 5, intakeMayOpen: true, closedBecause: "" });
}

const beats = (w: World) => w.events.filter((e) => e.event === "beat").length;
const fatal = (w: World) => w.events.find((e) => e.event === "fatal")?.fields ?? null;
const jobStatusFor = (f: Front, jobId: string) => f.sent.find((e) => e.header.action === "job_status" && (e.body as { job_id?: unknown }).job_id === jobId);

// 정지 준비 → 정지 확정. 받은 허가는 정지 준비에서 버려진다.
async function stopAt(f: Front, generation: number) {
  const prepare = { job_id: randomUUID(), stop_generation: generation };
  expect(await f.effect("stop_prepare", prepare)).toMatchObject({ kind: "effect", status: { state: "confirmed", result: { outcome: "prepared" } }, sent: true });
  await f.w.time.advance(f.w.settings.timing.beatEveryMs);
  const commit = { job_id: randomUUID(), stop_generation: generation };
  expect(await f.effect("stop_commit", commit)).toMatchObject({ kind: "effect", status: { state: "confirmed", result: { outcome: "stopped" } }, sent: true });
  await f.w.time.advance(f.w.settings.timing.beatEveryMs);
}

describe("링크 배선(같은 객체)", () => {
  test("링크·처리기·현관 수신·연결 서버의 시계는 장부 시계 하나, 권위 값의 접수 문은 조립의 intake 그대로, 처리기·nonce는 연결마다 같은 것", async () => {
    const f = frontWorld();
    const running = await started(f);
    await f.connect();
    const c = f.w.captured;
    const links = c.frontLinks!;
    expect(links.length).toBe(2);
    const options = f.w.fake.options!;
    // 시계: 연결 서버의 clock과 같은 함수(장부 시계)를 수신·링크·처리기가 받는다.
    expect(c.frontReceiver!.options.clock).toBe(options.clock);
    for (const link of links) expect(link.deps.now).toBe(options.clock);
    expect(c.frontEffects!.length).toBe(1);
    expect(c.frontEffects![0]!.now).toBe(options.clock);
    // 처리기는 프로세스에 하나: 두 링크가 같은 처리기를 받는다.
    for (const link of links) expect(link.deps.effects).toBe(c.frontEffects![0]!.value);
    // 권위 값: 조립의 접수 문(박자가 받는 intake) 그 객체다. 장부의 intakeOpen 같은 낡은 값이 아니다.
    expect(c.frontAuthority!.length).toBe(1);
    await f.w.time.advance(f.w.settings.timing.beatEveryMs);
    await untilOpen(f.w);
    await f.w.time.advance(f.w.settings.timing.beatEveryMs);
    const intake = (c.beatPorts!.resultCheck as unknown as { intake: unknown }).intake;
    expect(intake).toBeDefined();
    expect<unknown>(c.frontAuthority![0]!.gate).toBe(intake);
    for (const link of links) expect(link.deps.authority).toBe(c.frontAuthority![0]!.value);
    // nonce는 연결마다 같은 저장소이고 장부의 것이다(재시작에도 남는다): 링크가 받은 인사의 nonce를 장부가 이미 썼다고 답한다.
    expect(links[0]!.deps.nonces).toBe(links[1]!.deps.nonces);
    const spent = f.w.opened!.nonceStore();
    const anyNonce = randomBytes(16).toString("hex");
    expect(spent.consume("front-door", anyNonce, f.w.wall + 60_000)).toBe(true);
    expect(await links[0]!.deps.nonces.consume("front-door", anyNonce, f.w.wall + 60_000)).toBe(false);
    // 연결 서버가 받은 현관 수신과 네임스페이스.
    expect(options.frontDoor).toBe(c.frontReceiver!.value);
    expect(options.frontDoorNamespace).toBe(NAMESPACE);
    expect(await running.stop()).toBe(0);
  });

  test("복원: 1단계의 정지 기록은 링크로 현관에 묻고, 권위 값의 정지 세대는 장부의 정지 기록(복원기의 stopGeneration)이다. 2단계 이웃 행은 링크의 행 하나", async () => {
    const f = frontWorld();
    f.record = { state: "recorded", generation: 4, stopped: false };
    const running = await started(f);
    // 인사 전 연결에는 묻지 않는다: 링크가 없으면 1단계는 모름(다음 주기에 다시)이다.
    await untilOpen(f.w);
    expect(f.sent.filter((e) => e.header.action === "stop_record_lookup").length).toBeGreaterThanOrEqual(1);
    expect(f.w.captured.restorer!.requiredPeers).toEqual(["front-door"]);
    const restorer = f.w.captured.restorer!.value;
    expect(restorer.stopGeneration()).toBe(4);
    const authority = f.w.captured.frontAuthority![0]!.value();
    expect(authority.intakeOpen).toBe(true);
    expect(authority.generations.stop).toEqual({ known: true, current: 4, prepared: null });
    expect(await running.stop()).toBe(0);
  });

  test("복원: 지금 연결이 없으면 1단계는 모름이라 같은 단계를 다시 부르고 끝내지 않는다(현관 없음과 같다)", async () => {
    const f = frontWorld();
    const result = await f.w.boot();
    if (!result.ok) throw new Error("기동 실패");
    for (let i = 0; i < 5; i += 1) await f.w.time.advance(f.w.settings.timing.beatEveryMs);
    expect(f.w.events.filter((e) => e.event === "restore_retry").map((e) => e.fields.step)).toEqual([1]);
    expect(fatal(f.w)).toBeNull();
    await f.connect();
    await untilOpen(f.w);
    expect(await result.running.stop()).toBe(0);
  });
});

describe("후보 내용 조회(D-80)", () => {
  test("연결마다 같은 후보 포트(프로세스에 하나)이고, 낸 적 없는 digest에는 unavailable 한 값으로 답하며 기록에 digest가 남지 않는다", async () => {
    const f = frontWorld();
    const running = await started(f);
    await f.connect();
    const links = f.w.captured.frontLinks!;
    expect(links[0]!.deps.candidates).toBeDefined();
    expect(links[0]!.deps.candidates).toBe(links[1]!.deps.candidates);
    const digest = createHash("sha256").update("낸 적 없는 후보").digest("hex");
    expect(await f.effect("candidate_fetch", { candidate_digest: digest, offset: 0 })).toEqual({ kind: "replied", action: "candidate_fetch", sent: true });
    const chunk = f.sent.find((e) => e.header.action === "candidate_chunk");
    expect(chunk?.body).toMatchObject({ candidate_digest: digest, offset: 0, piece: { state: "unavailable" } });
    expect(JSON.stringify(f.w.events).includes(digest)).toBe(false);
    expect(await running.stop()).toBe(0);
  });
});

describe("D-221: 현관의 정지는 닫힌 채 계속, 풀기 확정만 100, 그 밖의 허가 폐기는 96", () => {
  test("정지 준비·정지 확정이 받은 허가를 버려도 끝내지 않는다: 치명 기록 없이 접수 닫힘으로 박자가 계속 돈다", async () => {
    const f = frontWorld();
    const running = await started(f);
    await untilOpen(f.w);
    await stopAt(f, 4);
    const before = beats(f.w);
    for (let i = 0; i < 5; i += 1) await f.w.time.advance(f.w.settings.timing.beatEveryMs);
    expect(beats(f.w)).toBeGreaterThan(before);
    expect(fatal(f.w)).toBeNull();
    expect(f.w.events.filter((e) => e.event === "front_door_closed_intake").map((e) => e.fields)).toEqual([{ cause: "frontdoor_stop" }]);
    expect(f.w.events.some((e) => e.event === "shutdown_called")).toBe(false);
    // 접수 문은 닫혔고 박자 유효 문은 열려 있다(기존 실행의 정리는 나간다).
    expect(f.w.captured.frontAuthority![0]!.value().intakeOpen).toBe(false);
    const beatValid = f.w.captured.beatPorts!.linkLoss!.beatValid!;
    expect(beatValid()).toBe(true);
    expect(running.admin.progress()).toMatchObject({ alive: true });
    expect(await running.stop()).toBe(0);
    expect(fatal(f.w)).toBeNull();
  });

  test("풀기 확정: 그 바로 답 봉투의 쓰기가 끝난 뒤에만 치명 기록 없이 100으로 끝낸다(shutdown_called에 까닭)", async () => {
    const f = frontWorld();
    const running = await started(f);
    await untilOpen(f.w);
    await stopAt(f, 4);
    const prepare = { job_id: randomUUID(), stop_generation: 4 };
    expect(await f.effect("release_prepare", prepare)).toMatchObject({ status: { state: "confirmed", result: { outcome: "prepared", execution_generation: 2 } } });
    const commit = { job_id: randomUUID(), stop_generation: 4, execution_generation: 2 };
    // 풀기 확정의 바로 답 쓰기를 붙잡아 둔다.
    let release!: () => void;
    const written = new Promise<void>((resolve) => (release = resolve));
    f.hold = (envelope) => ((envelope.body as { job_id?: unknown }).job_id === commit.job_id ? written : undefined);
    const ended: { code: number | null } = { code: null };
    void running.done.then((value) => (ended.code = value));
    const inbound = f.effect("release_commit", commit);
    for (let i = 0; i < 5; i += 1) await f.w.time.advance(f.w.settings.timing.beatEveryMs);
    // 처리기는 신호를 붙잡았지만 답 쓰기가 끝나지 않아 끝내지 않는다.
    expect(f.w.captured.frontEffects![0]!.value.restart()).toMatchObject({ cause: "frontdoor_release", action: "release_commit", jobId: commit.job_id });
    expect(jobStatusFor(f, commit.job_id)).toBeDefined();
    expect(ended.code).toBeNull();
    expect(f.w.events.some((e) => e.event === "shutdown_called")).toBe(false);
    release();
    expect(await inbound).toMatchObject({ kind: "effect", status: { state: "confirmed", result: { outcome: "released" } }, sent: true });
    for (let i = 0; i < 3 && ended.code === null; i += 1) await f.w.time.advance(f.w.settings.timing.beatEveryMs);
    await flushAll(f.w);
    expect(ended.code).toBe(SUPERVISOR_EXIT.frontdoor_restart);
    expect(await running.done).toBe(100);
    expect(fatal(f.w)).toBeNull();
    expect(f.w.events.find((e) => e.event === "shutdown_called")?.fields).toMatchObject({ reason: "frontdoor_restart", cause: "frontdoor_release", action: "release_commit" });
    expect(f.w.events.find((e) => e.event === "stopped")?.fields).toEqual({ code: 100 });
    // 답을 실은 뒤에 끝 차례(서버 닫기)가 왔다.
    expect(f.w.trace.lastIndexOf("front_send:job_status")).toBeLessThan(f.w.trace.indexOf("server_close"));
  });

  test("풀기 확정의 답을 붙잡은 동안 둘째 연결이 인사해도(다른 봉투의 receive가 돌아와도) 끝내지 않는다. 그 답 쓰기가 끝난 뒤에만 100", async () => {
    const f = frontWorld();
    const running = await started(f);
    await untilOpen(f.w);
    await stopAt(f, 4);
    await f.effect("release_prepare", { job_id: randomUUID(), stop_generation: 4 });
    const commit = { job_id: randomUUID(), stop_generation: 4, execution_generation: 2 };
    let release!: () => void;
    const written = new Promise<void>((resolve) => (release = resolve));
    f.hold = (envelope) => ((envelope.body as { job_id?: unknown }).job_id === commit.job_id ? written : undefined);
    const ended: { code: number | null } = { code: null };
    void running.done.then((value) => (ended.code = value));
    const inbound = f.effect("release_commit", commit);
    await f.w.time.advance(f.w.settings.timing.beatEveryMs);
    expect(f.w.captured.frontEffects![0]!.value.restart()).toMatchObject({ jobId: commit.job_id });
    // 둘째 연결의 인사(조립이 감싼 receive가 handshake로 돌아온다)는 그 풀기 확정의 끝이 아니다.
    await f.connect();
    for (let i = 0; i < 5; i += 1) await f.w.time.advance(f.w.settings.timing.beatEveryMs);
    await flushAll(f.w);
    expect(ended.code).toBeNull();
    expect(f.w.events.some((e) => e.event === "shutdown_called")).toBe(false);
    release();
    expect(await inbound).toMatchObject({ kind: "effect", status: { state: "confirmed", result: { outcome: "released" } }, sent: true });
    for (let i = 0; i < 3 && ended.code === null; i += 1) await f.w.time.advance(f.w.settings.timing.beatEveryMs);
    await flushAll(f.w);
    expect(ended.code).toBe(SUPERVISOR_EXIT.frontdoor_restart);
    expect(fatal(f.w)).toBeNull();
  });

  test("풀기 확정의 끝 차례가 실패하면(서버 닫기 실패) 지금처럼 96으로 덮는다", async () => {
    const f = frontWorld();
    const running = await started(f);
    await untilOpen(f.w);
    await stopAt(f, 4);
    await f.effect("release_prepare", { job_id: randomUUID(), stop_generation: 4 });
    f.w.fake.closeWith = () => Promise.reject(new Error("close failed"));
    await f.effect("release_commit", { job_id: randomUUID(), stop_generation: 4, execution_generation: 2 });
    for (let i = 0; i < 3; i += 1) await f.w.time.advance(f.w.settings.timing.beatEveryMs);
    await flushAll(f.w);
    expect(await running.done).toBe(SUPERVISOR_EXIT.fatal);
    expect(f.w.events.find((e) => e.event === "shutdown_called")?.fields).toMatchObject({ reason: "frontdoor_restart" });
  });

  test("대조: 처리기가 정지를 적용하지 않은 허가 폐기(장부의 정지 기록을 다른 길로 씀)는 지금처럼 96 intake_discarded다", async () => {
    const f = frontWorld();
    const running = await started(f);
    await untilOpen(f.w);
    // 끝나기를 기다리지 않고 코드를 받는다: 래치의 예외가 넓어지면 감독이 끝나지 않으므로 시간 초과가 아니라 아래 단언으로 실패한다.
    const ended: { code: number | null } = { code: null };
    void running.done.then((value) => (ended.code = value));
    const applied = f.w.opened!.applyStop({ generation: 9, stopped: true, now: f.w.wall });
    expect(applied.ok).toBe(true);
    for (let i = 0; i < 5 && ended.code === null; i += 1) await f.w.time.advance(f.w.settings.timing.beatEveryMs);
    await flushAll(f.w);
    expect(fatal(f.w)).toEqual({ reason: "intake_discarded" });
    expect(ended.code).toBe(SUPERVISOR_EXIT.fatal);
    expect(f.w.events.some((e) => e.event === "front_door_closed_intake")).toBe(false);
  });

  test("대조: 5단계 전에 처리기가 적용한 정지 준비는 5단계가 보고 닫힌 판정을 낸다(받은 허가 없음, 끝내지 않음)", async () => {
    const f = frontWorld();
    const running = await started(f);
    // 1단계 뒤 5단계 전에 정지를 준비한다(처리기의 정지 적용 수가 1이 된다).
    for (let i = 0; i < 2; i += 1) await f.w.time.advance(f.w.settings.timing.beatEveryMs);
    expect(f.w.events.some((e) => e.event === "restore_step" && e.fields.step === 1)).toBe(true);
    expect(f.w.events.some((e) => e.event === "restore_step" && e.fields.step === 5)).toBe(false);
    expect(await f.effect("stop_prepare", { job_id: randomUUID(), stop_generation: 4 })).toMatchObject({ status: { result: { outcome: "prepared" } } });
    expect(f.w.captured.frontEffects![0]!.value.stopsApplied()).toBe(1);
    // 그 정지 준비가 열려 있어 5단계는 stop_preparing으로 닫힌다(받은 허가 없음). 끝내지 않는다.
    for (let i = 0; i < 6; i += 1) await f.w.time.advance(f.w.settings.timing.beatEveryMs);
    expect(f.w.events.find((e) => e.event === "restore_step" && e.fields.step === 5)?.fields).toMatchObject({ intakeMayOpen: false });
    expect(fatal(f.w)).toBeNull();
    expect(await running.stop()).toBe(0);
  });
});

describe("복원 단계의 현관 답(링크의 답 기다림 < 단계 기한)", () => {
  test("링크의 답 기다림은 단계 기한 − 5초다", async () => {
    const f = frontWorld();
    const running = await started(f);
    expect(f.w.captured.frontLinks![0]!.deps.replyWaitMs).toBe(STEP_WAIT_MS - 5_000);
    expect(await running.stop()).toBe(0);
  });

  test("붙었지만 답하지 않는 현관: 링크의 기다림이 단계 기한보다 먼저 끝나 1단계는 모름이고 같은 단계를 다시 부른다(96 아님). 답하기 시작하면 연다", async () => {
    const f = frontWorld();
    f.answerLookups = false;
    const running = await started(f);
    const ended: { code: number | null } = { code: null };
    void running.done.then((value) => (ended.code = value));
    // 단계 기한(8초)을 세 번 넘길 만큼 흘린다.
    for (let i = 0; i < 25; i += 1) await f.w.time.advance(1_000);
    await flushAll(f.w);
    expect(fatal(f.w)).toBeNull();
    expect(ended.code).toBeNull();
    expect(f.sent.filter((e) => e.header.action === "stop_record_lookup").length).toBeGreaterThanOrEqual(3);
    expect(f.w.events.filter((e) => e.event === "restore_retry").map((e) => e.fields)).toEqual([{ step: 1 }]);
    f.answerLookups = true;
    await untilOpen(f.w);
    expect(await running.stop()).toBe(0);
  });

  test("현관이 바뀔 때: 1단계 답을 붙잡은 채 둘째 연결이 붙고 옛 링크가 닫히면 그 물음은 모름(restore_retry 1, fatal 없음)이고, 다음 주기에 새 링크로 1단계를 마친다", async () => {
    const f = frontWorld();
    f.answerLookups = false;
    const result = await f.w.boot();
    if (!result.ok) throw new Error("기동 실패");
    const first = await f.connect();
    await f.w.time.advance(f.w.settings.timing.beatEveryMs);
    expect(f.sentOn.filter(([, action]) => action === "stop_record_lookup")).toEqual([[1, "stop_record_lookup"]]);
    const askedAt = f.w.time.monoNow();
    f.answerLookups = true;
    await f.connect();
    // 수신이 옛 연결을 닫으면(superseded) 그 링크를 close()한다.
    first.close();
    await flushAll(f.w);
    await f.w.time.advance(f.w.settings.timing.beatEveryMs);
    await flushAll(f.w);
    // 옛 링크의 물음은 닫힘(disconnected)으로 끝났다: 링크의 답 기다림(3초)이 지나기 전에 다시 부른 1단계가 새 링크(둘째 연결)로 물어 마쳤다.
    expect(f.w.time.monoNow() - askedAt).toBeLessThan(STEP_WAIT_MS - 5_000);
    expect(f.sentOn.filter(([, action]) => action === "stop_record_lookup").map(([connection]) => connection)).toEqual([1, 2]);
    expect(f.w.events.some((e) => e.event === "restore_step" && e.fields.step === 1)).toBe(true);
    // 1단계의 모름은 한 줄이다(같은 단계의 되풀이는 기록을 다시 남기지 않는다: 연결 전 첫 시도와 이 닫힘이 같은 줄).
    expect(f.w.events.filter((e) => e.event === "restore_retry").map((e) => e.fields)).toEqual([{ step: 1 }]);
    expect(fatal(f.w)).toBeNull();
    await untilOpen(f.w);
    expect(fatal(f.w)).toBeNull();
    expect(await result.running.stop()).toBe(0);
  });
});

describe("풀기 거절의 까닭과 D-222", () => {
  test("풀기를 refused로 확정하면 처음 걸린 조건을 기록 한 줄로 남긴다(계약 결과는 refused 그대로)", async () => {
    const f = frontWorld();
    const running = await started(f);
    await untilOpen(f.w);
    await stopAt(f, 4);
    // 계약 검증을 지나지 못할 세대는 장부까지 오지 않으므로, 링크가 받은 처리기에 검증된 효과를 직접 넘긴다(배선의 기록만 본다).
    const handler = f.w.captured.frontLinks![0]!.deps.effects;
    const body = { job_id: randomUUID(), stop_generation: 3 };
    const status = await handler.apply({ action: "release_prepare", body, job: { job_id: body.job_id, action: "release_prepare", request_digest: createHash("sha256").update(JSON.stringify(body)).digest("hex") } });
    expect(status).toEqual({ state: "confirmed", result: { outcome: "refused" } });
    expect(f.w.events.filter((e) => e.event === "frontdoor_release_refused").map((e) => e.fields)).toEqual([{ action: "release_prepare", reason: "stop_mismatch" }]);
    expect(await running.stop()).toBe(0);
  });

  test("D-222: 실제 현관이면 필수 이웃은 현관 하나다. 관측 중계가 남았거나 네임스페이스 꼴이 틀리거나 단계 기한이 답 기다림 여유(5초) 이하면 파일을 읽기 전에 91", async () => {
    for (const [over, reason] of [
      [{ otherPeers: ["front-door", "observation-relay"] }, "otherPeers"],
      [{ otherPeers: [] }, "otherPeers"],
      [{ otherPeers: ["observation-relay"] }, "otherPeers"],
      [{ namespace: "Bad_NS" }, "frontDoor.namespace"],
      // 링크의 답 기다림(단계 기한 − 5초)이 양수가 아니면 붙었지만 멎은 현관이 단계 기한(96)에 먼저 걸린다.
      [{ restoreStepWaitMs: 5_000 }, "timing.restoreStepWaitMs"],
    ] as const) {
      const f = frontWorld(over as { otherPeers?: string[]; namespace?: string; restoreStepWaitMs?: number });
      expect(await f.w.boot()).toEqual({ ok: false, step: "config", code: SUPERVISOR_EXIT.config, reason });
      expect(f.w.trace.filter((item) => item.startsWith("read:"))).toEqual([]);
    }
  });
});

test("후보 조회의 접수 문(실제 조립): 복원기의 허가 읽기가 던지면 확정 답(unavailable)을 보내지 않고 답하지 않는다. 다음 박자가 intake_unreadable로 끝낸다", async () => {
  const f = frontWorld();
  f.w.deps = { ...f.w.deps, createResultBackend: createFileResultBackend };
  const run = await started(f);
  await untilOpen(f.w);
  const ledger = f.w.opened;
  if (ledger === null) throw new Error("장부를 열지 않았다");
  const jobId = randomUUID();
  const inputJobId = randomUUID();
  const stopGeneration = 3;
  const epoch = ledger.runEpoch();
  if (!epoch.known) throw new Error("실행 세대 모름");
  const executionGeneration = epoch.value;
  const body = new TextEncoder().encode('{"v":1,"text":"x"}');
  const digest = createHash("sha256").update(body).digest("hex");
  const expiresAt = f.w.wall + 60_000;
  const submit = { job_id: inputJobId, stop_generation: stopGeneration, source: "admin", source_ref: { ref: `sources/${randomUUID()}`, digest, expires_at: expiresAt } };
  expect(await f.effect("input_submit", submit)).toMatchObject({ status: { result: { outcome: "queued" } } });
  const made = createFileResultBackend({ dir: f.w.settings.resultDir, maxRecordBytes: 20_480 });
  if (made.status !== "ok") throw new Error("보관소");
  const stored = storeReply(made.backend, { outputJobId: jobId, inputJobId, digest, body, now: f.w.wall, expiresAt });
  if (stored.status !== "stored") throw new Error("보관 실패");
  const requestDigest = replyRequestDigest({ inputJobId, candidateDigest: digest, jobId, stopGeneration, executionGeneration });
  if (requestDigest === null) throw new Error("본문 digest");
  expect(
    ledger.recordFrontDoorOutput({
      recipient: "front-door",
      jobId,
      action: "reply_candidate",
      requestDigest,
      candidateDigest: digest,
      stopGeneration,
      executionGeneration,
      publication: null,
      now: f.w.wall,
      selfCandidate: { inputJobId, storedRef: stored.ref, expiresAt, producerKind: "tool", dedupeKey: randomUUID() },
    }),
  ).toMatchObject({ ok: true });
  const ask = () => f.effect("candidate_fetch", { candidate_digest: digest, offset: 0 });
  expect(await ask()).toMatchObject({ kind: "replied", sent: true });
  expect((f.sent.at(-1)?.body as { piece?: { state?: string } }).piece?.state).toBe("chunk");
  const restorer = f.w.captured.restorer?.value;
  if (restorer === undefined) throw new Error("복원기 없음");
  restorer.intakeOpen = () => {
    throw new Error("허가 읽기 실패");
  };
  const before = f.sent.length;
  expect(await ask()).toEqual({ kind: "replied", action: "candidate_fetch", sent: false });
  expect(f.sent.slice(before).filter((e) => e.header.action === "candidate_chunk")).toEqual([]);
  await f.w.time.advance(f.w.settings.timing.beatEveryMs);
  expect(fatal(f.w)).toMatchObject({ reason: "intake_unreadable" });
  expect(await run.stop()).toBe(96);
});

describe("실제 현관과 세션 정책", () => {
  // 활성 세션 실행기 한 줄과 고정 계정 하나: 세션 정책이 서는 가장 작은 구성이다.
  function withSession(f: Front): void {
    f.w.settings = {
      ...f.w.settings,
      registry: { environment: "home", targets: [SESSION_TARGET] },
      assign: { ...f.w.settings.assign, accounts: [{ account: "acct-a", method: "subscription" }] },
    };
    f.w.files.set(FILES.registry, async () => registryDoc([{ publicKeyRaw: executorKey().raw, slot: "session" }]));
  }
  const missing = (w: World) => w.events.filter((e) => e.event === "session_policy_missing").map((e) => e.fields);

  test("세션 정책이 없으면 경고 한 줄(활성 세션 실행기 수, 계정 수)이고, 정책이 있거나 실제 현관이 아니면 없다", async () => {
    const bare = frontWorld();
    const running = await started(bare);
    await untilOpen(bare.w);
    expect(missing(bare.w)).toEqual([{ sessionExecutors: 0, accounts: 0 }]);
    expect(await running.stop()).toBe(0);

    const configured = frontWorld();
    withSession(configured);
    const other = await started(configured);
    expect(missing(configured.w)).toEqual([]);
    expect(await other.stop()).toBe(0);

    const absent = world();
    const third = await absent.boot();
    if (!third.ok) throw new Error(third.reason);
    expect(missing(absent)).toEqual([]);
    expect(await third.running.stop()).toBe(0);
  });

  test("작성 설정이 있는 조립의 기록은 실제 현관, 세션 정책, 활성 작성 실행기가 모두 있을 때만 linked가 참이다", async () => {
    const seen: unknown[] = [];
    for (const missing of ["", "현관", "세션", "실행기"]) {
      const f = frontWorld();
      if (missing !== "세션") withSession(f);
      const { settings } = f.w;
      const row = (target: string, role: string, instance: string, active = true) => ({ target, role, instance, storage: "store-a", public_key: executorKey().raw, active });
      f.w.settings = {
        ...settings,
        registry: { ...settings.registry, targets: [{ target: "reader", namespace: "olive-reader", roles: ["diagnosis"] }, { target: "author", namespace: "olive-author", roles: ["code_author"] }, SESSION_TARGET] },
        diagnosis: { programLimitMs: 300_000, assignDeadlineMs: 420_000, runTokens: 1, outputTokens: 1, queryLimit: 1, requestTokens: 1, briefProfile: "p-1" },
        author: { assignDeadlineMs: 2_700_000, runTokens: 1 },
      };
      const rows = [row("reader", "diagnosis", "0"), row("author", "code_author", "1", missing !== "실행기"), ...(missing === "세션" ? [] : [row("session", "session", "2")])];
      f.w.files.set(FILES.registry, async () => new TextEncoder().encode(JSON.stringify({ environment: "home", revision: 1, executors: rows })));
      f.w.deps = { ...f.w.deps, createResultBackend: createFileResultBackend, ...(missing === "현관" ? { frontDoor: world().deps.frontDoor } : {}) };
      const booted = await f.w.boot();
      if (!booted.ok) throw new Error(`${missing} ${booted.step} ${booted.reason}`);
      seen.push([missing, ...f.w.events.filter((e) => e.event === "author_tools").map((e) => e.fields)]);
      await booted.running.stop();
    }
    expect(seen).toEqual([
      ["", { linked: true, authorExecutors: 1 }],
      ["현관", { linked: false, authorExecutors: 1 }],
      ["세션", { linked: false, authorExecutors: 1 }],
      ["실행기", { linked: false, authorExecutors: 0 }],
    ]);
  });

  test("격리 읽기는 작성 없이도 이어지고, 기록의 linked는 실제 현관, 세션 정책, 역할 표의 대상에 붙는 활성 읽기 실행기가 모두 있을 때만 참이다. 진단이 없는 설정은 뜨지 않는다", async () => {
    const seen: unknown[] = [];
    for (const missing of ["", "현관", "세션", "실행기", "대상", "설정", "진단"]) {
      const f = frontWorld();
      if (missing !== "세션") withSession(f);
      const { settings } = f.w;
      const row = (target: string, role: string, instance: string, active = true) => ({ target, role, instance, storage: "store-a", public_key: executorKey().raw, active });
      f.w.settings = {
        ...settings,
        registry: { ...settings.registry, targets: [{ target: "diagnosis", namespace: "olive-diagnosis", roles: ["diagnosis"] }, { target: "reader", namespace: "olive-reader", roles: ["isolated_reader"] }, { target: "reader-alt", namespace: "olive-reader-alt", roles: ["isolated_reader"] }, SESSION_TARGET] },
        ...(missing === "진단" ? {} : { diagnosis: { programLimitMs: 300_000, assignDeadlineMs: 420_000, runTokens: 1, outputTokens: 1, queryLimit: 1, requestTokens: 1, briefProfile: "p-1" } }),
        ...(missing === "설정" ? {} : { reader: { assignDeadlineMs: 480_000, runTokens: 200_000 } }),
      };
      const rows = [row("diagnosis", "diagnosis", "0"), row(missing === "대상" ? "reader-alt" : "reader", "isolated_reader", "1", missing !== "실행기"), ...(missing === "세션" ? [] : [row("session", "session", "2")])];
      f.w.files.set(FILES.registry, async () => new TextEncoder().encode(JSON.stringify({ environment: "home", revision: 1, executors: rows })));
      f.w.deps = { ...f.w.deps, createResultBackend: createFileResultBackend, ...(missing === "현관" ? { frontDoor: world().deps.frontDoor } : {}) };
      const booted = await f.w.boot();
      seen.push([missing, ...(booted.ok ? f.w.events.filter((e) => e.event === "reader_tools").map((e) => e.fields) : [booted.step, booted.reason])]);
      if (booted.ok) await booted.running.stop();
    }
    expect(seen).toEqual([
      ["", { linked: true, readerExecutors: 1 }],
      ["현관", { linked: false, readerExecutors: 1 }],
      ["세션", { linked: false, readerExecutors: 1 }],
      ["실행기", { linked: false, readerExecutors: 0 }],
      ["대상", { linked: false, readerExecutors: 0 }],
      ["설정"],
      ["진단", "config", "reader"],
    ]);
  });

  test("지난 일 찾기는 진단 설정 없이도 실제 현관과 세션 정책이 있으면 이어지고, 끈 감독에는 그 도구도 기록도 없다", async () => {
    const seen: unknown[] = [];
    for (const name of ["끔", "켬", "보관", "지우기", "현관", "세션"] as const) {
      const f = frontWorld();
      if (name !== "세션") withSession(f);
      f.w.settings = { ...f.w.settings, ...(name === "끔" ? {} : { searchMemory: true }), ...(name === "보관" ? { memoKeep: "on" } : name === "지우기" ? { memoKeep: "purge" } : {}) };
      let tools: string[] | null = null;
      f.w.deps = { ...f.w.deps, createResultBackend: createFileResultBackend, ...(name === "현관" ? { frontDoor: world().deps.frontDoor } : {}), make: { ...f.w.deps.make, toolCalls: (ports) => ((tools = Object.keys(ports.handlers)), createToolCalls(ports)) } };
      const booted = await f.w.boot();
      if (!booted.ok) throw new Error(`${name} ${booted.step} ${booted.reason}`);
      seen.push([name, tools, ...f.w.events.filter((e) => e.event === "search_memory_tool").map((e) => e.fields)]);
      await booted.running.stop();
    }
    expect(seen).toEqual([
      ["끔", ["request_reply", "ask_forget"]],
      ["켬", ["request_reply", "ask_forget", "search_memory"], { linked: true, memos: false }],
      ["보관", ["request_reply", "ask_forget", "search_memory"], { linked: true, memos: true }],
      ["지우기", ["request_reply", "ask_forget", "search_memory"], { linked: true, memos: false }],
      ["현관", null, { linked: false, memos: false }],
      ["세션", null, { linked: false, memos: false }],
    ]);
  });

  test("지식 글 범위는 켠 감독에서만 이어지고 기록 한 줄을 남긴다. 찾기 없이 켜면 기동하지 않는다", async () => {
    const seen: unknown[] = [];
    for (const name of ["끔", "켬", "현관", "세션", "찾기"] as const) {
      const f = frontWorld();
      if (name !== "세션") withSession(f);
      f.w.settings = { ...f.w.settings, ...(name === "찾기" ? {} : { searchMemory: true }), ...(name === "끔" ? {} : { knowledge: true }) };
      let tools: string[] | null = null;
      f.w.deps = { ...f.w.deps, createResultBackend: createFileResultBackend, ...(name === "현관" ? { frontDoor: world().deps.frontDoor } : {}), make: { ...f.w.deps.make, toolCalls: (ports) => ((tools = Object.keys(ports.handlers)), createToolCalls(ports)) } };
      const booted = await f.w.boot();
      seen.push([name, booted.ok ? tools : [booted.step, booted.reason], ...f.w.events.filter((e) => e.event === "knowledge_search").map((e) => e.fields)]);
      if (booted.ok) await booted.running.stop();
    }
    expect(seen).toEqual([
      ["끔", ["request_reply", "ask_forget", "search_memory"]],
      ["켬", ["request_reply", "ask_forget", "search_memory"], { linked: true }],
      ["현관", null, { linked: false }],
      ["세션", null, { linked: false }],
      ["찾기", ["config", "knowledge:search_off"]],
    ]);
  });

  // 세션 실행기가 붙어 접수가 열린 감독. 연결 1번이 역할 표의 그 실행기다.
  async function attached(f: Front): Promise<RunningSupervisor> {
    const who = "executor/session/0/store-a";
    const server = f.w.fake.server as unknown as Record<string, unknown>;
    server.recognized = (principal: string) => (principal === who ? 1 : null);
    server.table = () => ({
      candidates: () => [{ connection: 1, target: SESSION_TARGET.target, keyId: "key-1", principal: parsePrincipal(who), hello: { profile_revision: "", policy_revision: POLICY } }],
      occupancy: () => [{ executorId: who, coverage: "full", runs: [] }],
      greetedCounts: () => new Map([[who, 1]]),
      get: (key: number) => (key === 1 ? { id: 1, phase: "greeted", sync: { principal: who, generation: 0 }, greeting: { issued_at: f.w.wall, runs: [] } } : undefined),
    });
    const running = await started(f);
    f.w.fake.options!.deliver({ kind: "occupancy", connection: 1, answer: { executorId: who, coverage: "full", runs: [] }, issuedAt: f.w.wall });
    await untilOpen(f.w);
    return running;
  }

  test("배우기를 끈 감독은 저장된 문장이 있어도 도구, 지식 글을 찾은 답, 현관에 보낸 것, 부품이 받는 포트에 그 흔적이 없고 현관의 배운 문장 물음에 답하지 않는다. 켜면 learn, 지식 글의 답의 칸 셋, 잊은 문장을 받아 간 세션인지 묻는 포트 둘, 현관의 물음에 주는 답만 더해지고, 그 물음의 상한은 다시 붙어도 이어진다. 지식 글 없이 켜면 기동하지 않는다", async () => {
    const COMMIT = commitOf("learned");
    const bytes = bundleBytes(COMMIT, [["INDEX.md", "# 색인"], ["lessons/learned.md", "- 초록색 창고의 열쇠는 서랍에 둔다"], ["lessons/shed.md", "초록색 창고의 사다리는 문 옆에 둔다"]]);
    const seen = [];
    for (const learn of [false, true]) {
      const f = frontWorld();
      withSession(f);
      f.record = { state: "recorded", generation: 0, stopped: false };
      f.w.settings = { ...f.w.settings, assign: { ...f.w.settings.assign, originOf: frontDoorOriginOf }, searchMemory: true, knowledge: true, ...(learn ? { learn } : {}) };
      f.hold = ({ header, body }) => {
        if (header.action !== "knowledge_fetch") return undefined;
        const { commit, offset } = body as unknown as { commit: string | null; offset: number };
        queueMicrotask(() => void f.effect("knowledge_chunk", { in_reply_to: header.request_id, asked_commit: commit, offset, piece: pieceOf(COMMIT, bytes, offset) }));
        return undefined;
      };
      let given: ToolCallPorts | null = null;
      let input: object = {};
      f.w.deps = { ...f.w.deps, createResultBackend: createFileResultBackend, make: { ...f.w.deps.make, toolCalls: (ports) => createToolCalls((given = ports)), sessionInput: (ports) => createSessionInput((input = ports)) } };
      const running = await attached(f);
      const ledger = f.w.opened!;
      const files = openLearnedFiles(f.w.settings.resultDir, createFileResultBackend);
      const t = talk(ledger, f.w.wall);
      const noteId = save(ledger, files, t, { now: f.w.wall + 600_000 });
      const live = ledger.liveSession();
      if (!live.known || live.value === null) throw new Error("세션 없음");
      const facts = { runId: live.value.runId, session: { id: t.sessionId, generation: live.value.generation }, inputJobId: t.words[2]!.owner, callId: randomUUID(), receivedAt: f.w.wall };
      const answer = await given!.handlers.search_memory!(facts, { scope: "knowledge", words: "창고" }, 0, () => true);
      for (let i = 0; i < 12; i += 1) await f.w.time.advance(f.w.settings.timing.beatEveryMs);
      const learned = (event: string) => f.w.events.filter((e) => e.event === event).map((e) => e.fields);
      expect([learn, files.list(), learned("learning"), learned("learned_notes").at(-1)]).toEqual([learn, [noteId], learn ? [{ tool: true, search: true, front: true }] : [], learn ? { waiting: 1, merged: 0, saved: 1, corrected: 0, recorrected: 0, dropped: 0, merged_ever: 0 } : undefined]);
      const beat = (f.w.captured.beatPorts!.session ?? {}) as { served?: (runId: string) => boolean };
      const keys = (ports: object) => Object.keys(ports).sort();
      const sent = [...new Set(f.sent.map((envelope) => envelope.header.action))].sort();
      const link = keys(f.w.captured.frontLinks![0]!.deps);
      expect(link.includes("learned")).toBe(learn);
      const fetched = () => f.effect("learned_fetch", { rejected: [], ask: [] });
      if (learn) {
        expect(await fetched()).toEqual({ kind: "replied", action: "learned_fetch", sent: true });
        const { piece } = f.sent.at(-1)!.body as { piece: { chunk_b64url: string } };
        expect((JSON.parse(Buffer.from(piece.chunk_b64url, "base64url").toString("utf8")) as LearnedBundle).notes).toMatchObject([{ note_id: noteId, input_job_ids: [facts.inputJobId], sentence: SENTENCE }]);
        for (let n = 2; n <= 16; n += 1) expect(await fetched()).toMatchObject({ sent: true });
        await f.connect();
        expect(await fetched()).toEqual({ kind: "replied", action: "learned_fetch", sent: false });
        const asked = () => [beat.served!(facts.runId), (input as typeof beat).served!(facts.runId)];
        expect(await given!.handlers.learn!(facts, { list: true }, 0, () => true)).toMatchObject({ did: "listed", notes: [{ note_id: noteId, sentence: SENTENCE }] });
        expect(asked()).toEqual([false, false]);
        forget(ledger, t.words[2]!.sourceRef, f.w.wall);
        expect(asked()).toEqual([true, true]);
      } else {
        const before = f.sent.length;
        expect([await fetched(), f.sent.length]).toEqual([{ kind: "unhandled", action: "learned_fetch", job: null }, before]);
      }
      seen.push({ tools: Object.keys(given!.handlers), answer, sent, input: keys(input), link: link.filter((name) => name !== "learned"), session: keys(beat) });
      expect(await running.stop()).toBe(0);
      expect(JSON.stringify([f.w.events, f.sent])).not.toContain(SENTENCE);
    }
    const [off, on] = seen as [(typeof seen)[number], (typeof seen)[number]];
    // 켜면 지식 글의 답에 배운 문장의 칸 셋도 더해진다.
    const added = { learned: [expect.objectContaining({ sentence: SENTENCE })], learned_not_shown: 0, marked: [] };
    expect(on).toEqual({ ...off, answer: { ...(off.answer as object), ...added }, tools: [...off.tools, "learn"], input: [...off.input, "served"].sort(), session: [...off.session, "served"].sort() });
    expect(seen[0]).toMatchObject({ tools: ["request_reply", "ask_forget", "search_memory"], answer: { outcome: "ok", scope: "knowledge", found: [{ path: "lessons/shed.md" }], unseen: 1 } });
    expect(JSON.stringify(seen[0]!.answer)).not.toMatch(/learned|marked|열쇠/);

    const refused = frontWorld();
    withSession(refused);
    refused.w.settings = { ...refused.w.settings, searchMemory: true, learn: true };
    expect(await refused.w.boot()).toMatchObject({ ok: false, step: "config", reason: "learn:knowledge_off" });
  });

  // 도는 세션에 말 하나가 실제 송신기로 넘어간 조립. 현관은 지식 글을 물은 지 6초 뒤에 답하고, 본체는 말을 받은 지 2.4초 뒤에 첫 읽기를 부른다.
  async function firstRead({ source = "admin", knowledge = true }: { source?: "admin" | "alert"; knowledge?: boolean } = {}) {
    // 현관의 답 기다림(단계 기한 − 5초)이 6초보다 길어야 한다.
    const f = frontWorld({ restoreStepWaitMs: 30_000 });
    withSession(f);
    f.w.files.set(FILES.registry, async () => new TextEncoder().encode(JSON.stringify({ environment: "home", revision: 1, executors: [{ target: SESSION_TARGET.target, role: "session", instance: "0", storage: "store-s", public_key: executorKey().raw, active: true }] })));
    f.record = { state: "recorded", generation: 0, stopped: false };
    f.w.settings = { ...f.w.settings, assign: { ...f.w.settings.assign, originOf: frontDoorOriginOf }, searchMemory: true, ...(knowledge ? { knowledge: true } : {}) };
    let given: ToolCallPorts | null = null;
    f.w.deps = { ...f.w.deps, createResultBackend: createFileResultBackend, make: { ...f.w.deps.make, toolCalls: (ports) => createToolCalls((given = ports)) } };
    const main = { commit: commitOf("first"), pages: [["INDEX.md", "# 색인"], ["lessons/always/house.md", "화분에는 아침에 물을 준다."]] as readonly Page[] };
    const asks: unknown[] = [];
    const text = JSON.stringify({ v: 1, request: "화분은 언제 돌봐?", quoted: [] });
    f.hold = ({ header: { action, request_id: in_reply_to }, body }) => {
      const asked = body as Record<string, unknown>;
      if (action === "source_fetch") {
        const { input_job_id, source_ref, source_digest, offset } = asked;
        queueMicrotask(() => void f.effect("source_chunk", { in_reply_to, input_job_id, source_ref, source_digest, offset, piece: { state: "chunk", total: Buffer.byteLength(text), chunk_b64url: Buffer.from(text).toString("base64url") } }));
      }
      if (action === "knowledge_fetch") {
        asks.push(asked);
        const piece = pieceOf(main.commit, bundleBytes(main.commit, main.pages), asked.offset as number);
        f.w.deps.setTimer(6_000, () => void f.effect("knowledge_chunk", { in_reply_to, asked_commit: asked.commit, offset: asked.offset, piece }));
      }
      return undefined;
    };
    const server = f.w.fake.server as unknown as Record<string, unknown>;
    const handed: number[] = [];
    server.recognized = (principal: string) => (principal === SESSION_EXECUTOR ? 1 : null);
    server.writeFrame = () => (handed.push(f.w.time.monoNow()), { kind: "written" });
    const occupancy = { executorId: SESSION_EXECUTOR, coverage: "full", runs: [] };
    server.table = () => ({
      candidates: () => [{ connection: 1, target: SESSION_TARGET.target, keyId: "key-1", principal: parsePrincipal(SESSION_EXECUTOR), hello: { profile_revision: "", policy_revision: POLICY } }],
      occupancy: () => [occupancy],
      greetedCounts: () => new Map([[SESSION_EXECUTOR, 1]]),
      get: (key: number) => (key === 1 ? { id: 1, phase: "greeted", sync: { principal: SESSION_EXECUTOR, generation: 0 }, greeting: { issued_at: f.w.wall, runs: [] } } : undefined),
    });
    const running = await started(f);
    f.w.fake.options!.deliver({ kind: "occupancy", connection: 1, answer: occupancy, issuedAt: f.w.wall } as never);
    await untilOpen(f.w);
    const ledger = f.w.opened!;
    const { runId, sessionId, runGeneration, requestId } = beginSession(ledger, { now: f.w.wall });
    for (const receipt of [{ action: "receipt_accepted", instruction: "session_start" }, { action: "receipt_started" }] as const) must(ledger.applyReceipt({ ...receipt, receiptId: randomUUID(), runId, instructionRequestId: requestId, bodyDigest: digest(receipt.action), now: f.w.wall }, { sender: SESSION_EXECUTOR, runGeneration }));
    const pass = async (ms: number) => {
      for (let at = 0; at < ms; at += 100) await ((f.w.wall += 100), f.w.time.advance(100));
    };
    const inputJobId = randomUUID();
    const source_ref = { ref: `sources/${randomUUID()}`, digest: createHash("sha256").update(text).digest("hex"), expires_at: f.w.wall + 600_000 };
    expect(await f.effect("input_submit", { job_id: inputJobId, stop_generation: 0, source, source_ref })).toMatchObject({ status: { result: { outcome: "queued" } } });
    handed.length = 0;
    for (let i = 0; i < 20 && handed.length < 2; i += 1) await pass(100);
    expect(f.w.events.filter((e) => e.event === "session_input" && e.fields.kind === "sent")).toHaveLength(1);
    const sentAt = handed[1]!;
    must(ledger.setProcessedSeq({ sessionId, processedSeq: 1 }));
    const live = ledger.liveSession();
    if (!live.known || live.value === null) throw new Error("세션 없음");
    const facts = { runId, session: { id: sessionId, generation: live.value.generation }, inputJobId, receivedAt: f.w.wall };
    // 답과, 말을 넘긴 때부터 그 답까지의 밀리초.
    const find = async (words: string) => {
      let answeredAt: number | null = null;
      const answer = given!.handlers.search_memory!({ ...facts, callId: randomUUID() }, { scope: "knowledge", words }, 0, () => true).then((got) => ((answeredAt = f.w.time.monoNow()), got));
      await pass(0);
      await f.w.time.flush();
      for (let i = 0; i < 600 && answeredAt === null; i += 1) await pass(100);
      return { answer: (await answer) as Record<string, unknown>, ms: answeredAt! - sentAt };
    };
    await pass(2_400 - (f.w.time.monoNow() - sentAt));
    return { f, asks, main, find, pass, stop: () => running.stop() };
  }

  test("새 세션의 첫 읽기: 현관이 6초 뒤에 답해도 말을 넘기는 순간 읽기를 시작해, 2.4초 뒤에 부른 본체가 4초 안에 규칙 글을 받는다. 그 판이 세션의 판이고 현관에는 한 번만 묻는다", async () => {
    const w = await firstRead();
    const first = await w.find("lessons/always/");
    expect(first).toMatchObject({ answer: { outcome: "ok", fresh: true, revision: w.main.commit.slice(0, 12) }, ms: 6_000 });
    expect((first.answer.found as { text: string }[])[0]!.text).toBe("화분에는 아침에 물을 준다.");
    Object.assign(w.main, { commit: commitOf("second"), pages: [["INDEX.md", "# 새 색인"]] });
    expect((await w.find("화분")).answer).toMatchObject({ outcome: "ok", revision: commitOf("first").slice(0, 12) });
    expect(w.asks).toEqual([{ commit: null, offset: 0 }]);
    expect(w.f.w.events.filter((e) => e.event === "knowledge_read").map((e) => e.fields)).toEqual([{ result: "ok", files: 2, bytes: expect.any(Number), tookMs: 6_000 }]);
    expect(await w.stop()).toBe(0);
  });

  test("경보의 말을 넘기거나 지식 글을 켜지 않은 감독이 말을 넘기면 현관에 지식 글을 묻지 않는다", async () => {
    for (const over of [{ source: "alert" }, { knowledge: false }] as const) {
      const w = await firstRead(over);
      await w.pass(7_000);
      expect([over, w.asks, w.f.w.events.filter((e) => e.event === "knowledge_read")]).toEqual([over, [], []]);
      expect(await w.stop()).toBe(0);
    }
  });

  test("지난 일 찾기의 장부 읽기가 어느 것이든 한 번 실패해도 그 찾기만 모름이다: 다음 말이 접수되고 감독은 계속 돌며, 공유 시계의 하한도 오르지 않는다", async () => {
    const f = frontWorld();
    withSession(f);
    f.record = { state: "recorded", generation: 0, stopped: false };
    f.w.settings = { ...f.w.settings, assign: { ...f.w.settings.assign, originOf: frontDoorOriginOf }, searchMemory: true, memoKeep: "on" };
    let given: ToolCallPorts | null = null;
    // nth가 0이 아니면 그 수만큼 뒤의 장부 읽기 하나만 실패한다.
    const fault = { nth: 0, reads: 0 };
    const { openLedger } = f.w.deps;
    const at = (point: string) => {
      if (point !== "read") return;
      fault.reads += 1;
      if (fault.nth > 0 && (fault.nth -= 1) === 0) throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" });
    };
    f.w.deps = {
      ...f.w.deps,
      createResultBackend: createFileResultBackend,
      openLedger: (path, options) => openLedger(path, { ...options, faults: { at } }),
      make: { ...f.w.deps.make, toolCalls: (ports) => createToolCalls((given = ports)) },
    };
    const running = await attached(f);
    const beat = () => f.w.time.advance(f.w.settings.timing.beatEveryMs);
    const ledger = f.w.opened!;
    const submit = async () => {
      const jobId = randomUUID();
      const source_ref = { ref: `sources/${randomUUID()}`, digest: createHash("sha256").update(jobId).digest("hex"), expires_at: f.w.wall + 600_000 };
      expect(await f.effect("input_submit", { job_id: jobId, stop_generation: 0, source: "admin", source_ref })).toMatchObject({ status: { result: { outcome: "queued" } } });
      return jobId;
    };
    const inputJobId = await submit();
    const { runId, sessionId } = beginSession(ledger, { now: f.w.wall });
    must(ledger.setProcessedSeq({ sessionId, processedSeq: 1 }));
    const live = ledger.liveSession();
    if (!live.known || live.value === null) throw new Error("세션 없음");
    const facts = { runId, session: { id: sessionId, generation: live.value.generation }, inputJobId, callId: randomUUID(), receivedAt: f.w.wall };
    for (const scope of ["incidents", "memos"]) {
      const call = () => given!.handlers.search_memory!(facts, { scope }, 0, () => true);
      const before = fault.reads;
      expect(await call()).toMatchObject({ outcome: "ok", found: [], unseen: 0 });
      const reads = fault.reads - before;
      expect(reads).toBeGreaterThan(1);
      for (let nth = 1; nth <= reads; nth += 1) {
        fault.nth = nth;
        expect([scope, nth, await call(), fault.nth, ledger.health()]).toEqual([scope, nth, { outcome: "unknown", tool: "search_memory" }, 0, { writable: true }]);
        await submit();
      }
    }
    // 찾는 때의 벽시계가 앞서 있었어도 되돌아온 뒤의 박자가 시계 후퇴로 보지 않는다.
    const clock = given!.clock as SharedClock;
    f.w.wall += 5_000;
    expect(await given!.handlers.search_memory!(facts, { scope: "memos" }, 0, () => true)).toMatchObject({ outcome: "ok" });
    f.w.wall -= 5_000;
    expect(clock.read().state).toBe("ok");
    const count = beats(f.w);
    await beat();
    expect([fatal(f.w), beats(f.w) > count]).toEqual([null, true]);
    expect(await running.stop()).toBe(0);
  });

  test("두 리뷰는 역할 표의 대상에 붙는 활성 리뷰 실행기만 세고 그것이 있을 때만 이어진다. 고정 계정이 없으면 세션 정책이 없어 이어지지 않는다", async () => {
    const seen: unknown[] = [];
    for (const [name, targets] of [["맞는 대상", ["reviewer"]], ["다른 대상", ["reviewer-alt"]], ["두 대상", ["reviewer", "reviewer-alt"]], ["비활성", []], ["계정 없음", ["reviewer"]]] as const) {
      const f = frontWorld();
      withSession(f);
      const { settings } = f.w;
      const row = (target: string, role: string, instance: string, active = true) => ({ target, role, instance, storage: "store-a", public_key: executorKey().raw, active });
      f.w.settings = {
        ...settings,
        registry: { ...settings.registry, targets: [{ target: "diagnosis", namespace: "olive-diagnosis", roles: ["diagnosis"] }, { target: "author", namespace: "olive-author", roles: ["code_author"] }, { target: "reviewer", namespace: "olive-reviewer", roles: ["pr_review"] }, { target: "reviewer-alt", namespace: "olive-reviewer-alt", roles: ["pr_review"] }, SESSION_TARGET] },
        ...(name === "계정 없음" ? { assign: { ...settings.assign, accounts: [] } } : {}),
        diagnosis: { programLimitMs: 300_000, assignDeadlineMs: 420_000, runTokens: 1, outputTokens: 1, queryLimit: 1, requestTokens: 1, briefProfile: "p-1" },
        author: { assignDeadlineMs: 2_700_000, runTokens: 1 },
        review: { assignDeadlineMs: 1_500_000, runTokens: 100_000 },
        pullReview: { assignDeadlineMs: 1_320_000, runTokens: 100_000 },
      };
      const rows = [row("diagnosis", "diagnosis", "0"), row("author", "code_author", "1"), row("session", "session", "2"), ...(["reviewer", "reviewer-alt"] as const).map((target, at) => row(target, "pr_review", String(at + 3), (targets as readonly string[]).includes(target)))];
      f.w.files.set(FILES.registry, async () => new TextEncoder().encode(JSON.stringify({ environment: "home", revision: 1, executors: rows })));
      f.w.deps = { ...f.w.deps, createResultBackend: createFileResultBackend };
      const booted = await f.w.boot();
      if (!booted.ok) throw new Error(`${name} ${booted.step} ${booted.reason}`);
      const fields = (event: string) => f.w.events.filter((e) => e.event === event).map((e) => e.fields);
      seen.push([name, fields("review_tools"), fields("pull_review_tools"), fields("publication_tool"), missing(f.w)]);
      await booted.running.stop();
    }
    const on = [{ linked: true, reviewExecutors: 1 }];
    const off = [{ linked: false, reviewExecutors: 0 }];
    const publishes = [{ linked: true, changes: true, pullReviews: true }];
    const unlinked = [{ linked: false, reviewExecutors: 1 }];
    expect(seen).toEqual([
      ["맞는 대상", on, on, publishes, []],
      ["다른 대상", off, off, [], []],
      ["두 대상", on, on, publishes, []],
      ["비활성", off, off, [], []],
      ["계정 없음", unlinked, unlinked, [], [{ sessionExecutors: 1, accounts: 0 }]],
    ]);
  });

  test("도구 호출 모듈이 받은 영수증 지켜보기는 같은 조립의 세션 입력 송신기의 것이다: 실행·입력을 그대로 넘기고, 송신기가 알리면 풀리고, 그만두기도 송신기에 닿는다", async () => {
    const f = frontWorld();
    withSession(f);
    const watched: [string, string][] = [];
    let settle: (() => void) | null = null;
    let unwatched = 0;
    let ports: ToolCallPorts | null = null;
    f.w.deps = {
      ...f.w.deps,
      make: {
        ...f.w.deps.make,
        sessionInput: (given) => ({
          ...createSessionInput(given),
          watchReceipt: (runId, inputJobId, done) => {
            watched.push([runId, inputJobId]);
            settle = done;
            return () => void (unwatched += 1);
          },
        }),
        toolCalls: (given) => {
          ports = given;
          return createToolCalls(given);
        },
      },
    };
    const running = await started(f);
    let received = 0;
    const stop = ports!.watchReceipt("run-1", "input-1", () => (received += 1));
    expect(watched).toEqual([["run-1", "input-1"]]);
    settle!();
    expect(received).toBe(1);
    stop!();
    expect(unwatched).toBe(1);
    expect(await running.stop()).toBe(0);
  });

  test("값을 기다리는 도구 호출이 있으면 계정에 적기를 미룬다: 적는 동안 메타의 시한이 지나 답이 버려지지 않고, 호출이 끝나면 적힌다", async () => {
    const f = frontWorld();
    withSession(f);
    f.w.settings = { ...f.w.settings, accountRecord: true };
    let calls: ToolCalls | null = null;
    let given: ToolCallPorts | null = null;
    let live: { runId: string; sessionId: string; generation: number } | null = null;
    let handled = 0;
    const { openLedger } = f.w.deps;
    f.w.deps = {
      ...f.w.deps,
      // 계정 줄을 커밋하는 동안 메타의 수명만큼 시간이 흐른다(느린 디스크).
      openLedger: (path, options) => openLedger(path, { ...options, faults: { at: (point: string) => { if (point === "account_failure:before_commit") f.w.wall += 30_000; } } }),
      make: {
        ...f.w.deps.make,
        toolCalls: (ports) => {
          given = ports;
          return (calls = createToolCalls({ ...ports, ledger: { liveSession: () => ({ known: true, value: live }) }, handlers: { echo: async () => ((handled += 1), {}) } }));
        },
      },
    };
    const running = await started(f);
    const beat = () => f.w.time.advance(f.w.settings.timing.beatEveryMs);
    for (let i = 0; i < 60 && !f.w.events.some((e) => e.event === "restore_step" && e.fields.step === 5); i += 1) await beat();
    const ledger = f.w.opened!;
    grant(ledger);
    const { runId } = must(ledger.admitRun(session({ now: f.w.wall, deadlineAt: f.w.wall + 600_000 }))).run;
    live = { runId, sessionId: randomUUID(), generation: 1 };
    const facts = { runId, session: { id: live.sessionId, generation: 1 }, inputJobId: null, callId: randomUUID(), receivedAt: f.w.wall };
    const args = new TextEncoder().encode("{}");
    const body = { call_id: randomUUID(), run_id: runId, input_job_id: null, tool: "echo", value_digest: valueDigestOf(args), value_length: args.length };
    const verified = { action: "tool_call", header: { sender: "executor/session/0/store-s", run_generation: 1, issued_at: f.w.wall, expires_at: f.w.wall + 30_000 }, body } as unknown as Parameters<ToolCalls["onCall"]>[1];

    const recorded = () => f.w.events.filter((e) => e.event === "account_record").map((e) => e.fields.outcome);
    await given!.handlers.request_reply!(facts, { text: "안내", turn_failure: "rate_limit" }, 0, () => true);
    calls!.onCall(7, verified);
    for (let i = 0; i < 3; i += 1) await beat();
    expect(f.w.events.filter((e) => e.event === "turn_failure")).toHaveLength(1);
    calls!.onValue(7, { id: body.call_id, digest: body.value_digest, value: args.slice() });
    await flushAll(f.w);
    expect([handled, f.w.events.filter((e) => e.event === "tool_call" && e.fields.kind === "value").map((e) => e.fields.outcome), recorded()]).toEqual([1, ["matched"], []]);
    for (let i = 0; i < 2; i += 1) await beat();
    expect(recorded()).toEqual(["recorded"]);

    // 값이 끝내 오지 않은 메타는 시한까지만 미룬다.
    await given!.handlers.request_reply!({ ...facts, callId: randomUUID() }, { text: "안내", turn_failure: "rate_limit" }, 0, () => true);
    const lost = { ...verified, header: { ...verified.header, expires_at: f.w.wall + 30_000 }, body: { ...body, call_id: randomUUID() } } as unknown as typeof verified;
    calls!.onCall(7, lost);
    f.w.wall += 29_999;
    await beat();
    expect(recorded()).toHaveLength(1);
    f.w.wall += 1;
    await beat();
    expect(recorded()).toHaveLength(2);
    await running.stop();
  });

  test("세션 박자가 받은 답 모르는 말의 목록은 같은 조립의 세션 입력 송신기의 것이다", async () => {
    const f = frontWorld();
    withSession(f);
    const asked: [string, number][] = [];
    f.w.deps = {
      ...f.w.deps,
      make: { ...f.w.deps.make, sessionInput: (given) => ({ ...createSessionInput(given), unsettled: (runId, now) => (asked.push([runId, now]), [7]) }) },
    };
    const running = await started(f);
    // 세션 실행기가 붙지 않아 접수가 닫힌 채여도 복원이 끝나면 세션 박자는 불린다.
    for (let i = 0; i < 60 && f.w.captured.beatPorts?.session === undefined; i += 1) await f.w.time.advance(f.w.settings.timing.beatEveryMs);
    const ports = f.w.captured.beatPorts?.session as unknown as SessionLoopPorts | undefined;
    expect(ports?.unsettled("run-1", 5)).toEqual([7]);
    expect(asked).toEqual([["run-1", 5]]);
    expect(await running.stop()).toBe(0);
  });
});
