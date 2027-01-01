// 감독 쪽 현관 연결(link.ts) 시험. v2 표본 가운데 감독이 받는 것을 연결을 거쳐 재생하고(재생한 수를 정확히 단언),
// 인사·정책 어긋남(D-72·D-79·D-84)·복원 질의(정지 기록의 "없음"과 "모름")의 규칙을 고정한다.
import { expect, test } from "bun:test";
import { generateKeyPairSync, type KeyObject, randomBytes, sign } from "node:crypto";
import { publicKeyFromRaw } from "../../../src/contract/v1/index.ts";
import {
  CONTRACT as CONTRACT_V2,
  type Envelope,
  FRONTDOOR_CONTRACT,
  type GenerationAuthorities,
  type HandshakeState,
  type JobRef,
  type JobStatus,
  type KnowledgeFetch,
  type NonceStore,
  SealError,
  type SourceFetch,
  signingBytes,
  sourceDigestOf,
  sourcePieceOf,
  type VerifyContext,
} from "../../../src/contract/v2/index.ts";
import { type OccupancyPort, Restorer } from "../../../src/ledger/index.ts";
import {
  createFrontDoorLink,
  createNonceBook,
  type FrontDoorAnswers,
  type FrontDoorLink,
  type FrontDoorEffects,
  type Inbound,
  linkFrontPeers,
  linkRecoveryQueries,
  type PublicationRequestOf,
} from "../../../src/supervisor/frontdoor/link.ts";
import { FrontDoorUnknownError, recoveryPorts } from "../../../src/supervisor/frontdoor/recovery.ts";
import { readRepositoryBase } from "../../../src/supervisor/frontdoor/repository-base.ts";
import { list, readText } from "../../files.ts";
import { clock, open, tempPath } from "../../ledger/helpers.ts";

// 표본의 "지금"(2026-11-19T00:00:00Z)과 정책 값. 규칙 시험도 같은 시각으로 봉한다.
const NOW = 1_795_046_400_000;
const POLICY = "policy-7";
const OTHER_POLICY = "policy-8";
const UNKNOWN: GenerationAuthorities = { stop: { known: false }, execution: { known: false } };
// 장부를 쓰지 않는 시험의 답 포트: 작업은 늘 unknown, 실행 세대는 모름(답하지 않음). 게시 원 요청은 없다.
const NO_ANSWERS: FrontDoorAnswers = { jobStatus: () => ({ state: "unknown" }), executionGeneration: () => undefined };
const NO_PUBLICATIONS: PublicationRequestOf = () => undefined;
// 처리기 없는 시험의 효과 포트: 늘 던진다(답 없음).
const NO_EFFECTS: FrontDoorEffects = {
  apply: () => {
    throw new Error("no_effects");
  },
};
const isEffect = (action: string) => FRONTDOOR_CONTRACT.actions[action]?.class === "effect";

type Expect = { ok: true; handshake_after: string | null } | { ok: false; reason: string };
interface Fixture {
  name: string;
  expect: Expect;
  keys: Record<string, string>;
  context: {
    now: number;
    expected_recipient: string;
    own_policy_revision: string;
    handshake: HandshakeState;
    intake_open: boolean;
    generations: GenerationAuthorities;
    awaiting: Record<string, { action: string; job: JobRef | null; body?: unknown }>;
    spent_nonces: { sender: string; nonce: string }[];
  };
  message: Envelope;
}

const fixtures: Fixture[] = [];
for (const file of await list("contracts/fixtures/v2/frontdoor/**/*.json")) fixtures.push(JSON.parse(await readText(file)) as Fixture);
const byName = new Map(fixtures.map((f) => [f.name, f]));
const fixture = (name: string): Fixture => {
  const f = byName.get(name);
  if (f === undefined) throw new Error(`표본 없음: ${name}`);
  return f;
};

// ---- 시험 도구 ----

const hexOf = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const uuidBytes = (uuid: string) => Uint8Array.from(Buffer.from(uuid.replaceAll("-", ""), "hex"));
const newId = () => crypto.randomUUID();

interface Timer {
  ms: number;
  fire: () => void;
  cancelled: boolean;
}

interface Harness {
  link: FrontDoorLink;
  sent: Envelope[];
  timers: Timer[];
  supervisorKey: KeyObject;
  // 다음 요청 ID로 쓸 값(표본이 기다리는 요청의 ID를 만들 때).
  queueRequestId(uuid: string): void;
}

interface HarnessOptions {
  now?: number;
  policy?: string;
  frontKey?: () => KeyObject | undefined;
  authority?: () => { intakeOpen: boolean; generations: GenerationAuthorities };
  nonces?: NonceStore;
  send?: (envelope: Envelope) => void | Promise<void>;
  answers?: FrontDoorAnswers;
  effects?: FrontDoorEffects;
}

function harness(options: HarnessOptions = {}): Harness {
  const supervisor = generateKeyPairSync("ed25519");
  const sent: Envelope[] = [];
  const timers: Timer[] = [];
  const queued: Uint8Array[] = [];
  const now = options.now ?? NOW;
  const send = options.send;
  const link = createFrontDoorLink({
    now: () => now,
    frontDoorKey: options.frontKey ?? (() => undefined),
    seal: (input) => FRONTDOOR_CONTRACT.seal(input, supervisor.privateKey),
    random: { bytes: (length) => (queued.length > 0 && queued[0]!.length === length ? queued.shift()! : new Uint8Array(randomBytes(length))) },
    policyRevision: options.policy ?? POLICY,
    authority: options.authority ?? (() => ({ intakeOpen: false, generations: UNKNOWN })),
    nonces: options.nonces ?? createNonceBook(() => now),
    send: (envelope) => {
      if (send !== undefined) return send(envelope);
      sent.push(envelope);
    },
    setTimer: (ms, fire) => {
      const timer: Timer = { ms, fire, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    answers: options.answers ?? NO_ANSWERS,
    effects: options.effects ?? NO_EFFECTS,
    replyWaitMs: 5_000,
  });
  return { link, sent, timers, supervisorKey: supervisor.publicKey, queueRequestId: (uuid) => queued.push(uuidBytes(uuid)) };
}

// 현관이 봉한 봉투. 계약의 seal이 모양·방향·본문을 검사하므로 계약에 맞는 것만 만든다.
function fromFrontDoor(key: KeyObject, action: string, body: unknown, at = NOW - 1_000): Envelope {
  return FRONTDOOR_CONTRACT.seal({ sender: "front-door", recipient: "supervisor", action, request_id: newId(), issued_at: at, nonce: hexOf(randomBytes(16)), body }, key);
}

const flush = () => Bun.sleep(0);

// 현관과 인사를 마친 연결. theirs가 감독의 값과 다르면 정책이 어긋난 연결이다.
async function linked(theirs: string, options: HarnessOptions = {}) {
  const front = generateKeyPairSync("ed25519");
  const h = harness({ frontKey: () => front.publicKey, ...options });
  const answer = await h.link.receive(fromFrontDoor(front.privateKey, "handshake", { policy_revision: theirs }));
  expect(answer.kind).toBe("handshake");
  return { ...h, front: front.privateKey };
}

// 현관 쪽 검증 문맥(감독이 낸 봉투가 계약에 맞는지 보는 데만 쓴다).
function frontDoorContext(supervisorKey: KeyObject, handshake: HandshakeState, awaiting: Record<string, { action: string; job: JobRef | null }>, now = NOW): VerifyContext {
  return {
    now,
    expectedRecipient: "front-door",
    publicKeyFor: (sender) => (sender === "supervisor" ? supervisorKey : undefined),
    handshake,
    intakeOpen: true,
    generations: UNKNOWN,
    awaiting: (id) => awaiting[id],
    nonces: createNonceBook(() => now),
  };
}

// ---- 표본 재생 ----

// 연결이 실제로 보내는 요청. 이 밖의 요청(감독이 내는 출력 효과, 현관의 후보 조회)을 기다리는 표본은 이 조각에서 그 상태를 만들 수 없다.
const LINK_REQUESTS = new Set(["stop_record_lookup", "job_lookup", "source_fetch", "base_lookup", "pull_lookup", "knowledge_fetch"]);
// 정책이 어긋난 연결에는 싣지 않는 요청. 기다림이 없어도 그 연결의 답은 연결 단계(policy_mismatch)에서 먼저 거절된다.
const AGREED_ONLY = new Set(["source_fetch", "base_lookup", "pull_lookup", "knowledge_fetch"]);
const toSupervisor = fixtures.filter((f) => f.context.expected_recipient === "supervisor");
const needsOtherRequest = (f: Fixture) => Object.values(f.context.awaiting).some((a) => !LINK_REQUESTS.has(a.action));
const replayable = toSupervisor.filter((f) => !needsOtherRequest(f));

// 표본의 문맥을 연결의 실제 상태로 만든 뒤 그 봉투를 받는다. 인사 상태는 다른 키로 서명한 인사로, 기다리는 요청은 그 ID로 실제로 물어서,
// 쓴 nonce는 함께 쓰는 nonce 저장소에 미리 넣어서 만든다. 표본의 키는 그다음에 믿는다(인사의 키와 섞이지 않게).
async function replay(f: Fixture): Promise<{ result: Inbound; h: Harness }> {
  const c = f.context;
  const setup = generateKeyPairSync("ed25519");
  const raw = f.keys["front-door"];
  const fixtureKey = raw === undefined ? undefined : publicKeyFromRaw(raw);
  let trusted: KeyObject | undefined = setup.publicKey;
  const nonces = createNonceBook(() => c.now);
  for (const spent of c.spent_nonces) expect(await nonces.consume(spent.sender, spent.nonce, c.now + 30_000)).toBe(true);
  const h = harness({ now: c.now, policy: c.own_policy_revision, frontKey: () => trusted, nonces, authority: () => ({ intakeOpen: c.intake_open, generations: c.generations }) });
  if (c.handshake !== "none") {
    const theirs = c.handshake === "agreed" ? c.own_policy_revision : `${c.own_policy_revision}-other`;
    const shook = await h.link.receive(fromFrontDoor(setup.privateKey, "handshake", { policy_revision: theirs }, c.now - 1_000));
    expect(shook, f.name).toEqual({ kind: "handshake", state: c.handshake, replied: true });
  }
  for (const [requestId, awaited] of Object.entries(c.awaiting)) {
    h.queueRequestId(requestId);
    if (awaited.action === "stop_record_lookup") void h.link.readStopRecord();
    else if (awaited.action === "source_fetch") void h.link.fetchSourcePiece(awaited.body as SourceFetch);
    else if (awaited.action === "base_lookup") void readRepositoryBase(() => h.link, (awaited.body as { repository: string }).repository);
    else if (awaited.action === "pull_lookup") {
      const asked = awaited.body as { repository: string; number: number };
      void h.link.lookupPullRequest(asked.repository, asked.number);
    }
    else if (awaited.action === "knowledge_fetch") void h.link.fetchKnowledgePiece(awaited.body as KnowledgeFetch);
    else void h.link.lookupJob(awaited.job!);
    await flush();
    if (AGREED_ONLY.has(awaited.action) && c.handshake !== "agreed") {
      expect(h.sent.some((e) => e.header.request_id === requestId), f.name).toBe(false);
      continue;
    }
    expect(h.sent.at(-1)?.header.request_id, f.name).toBe(requestId);
  }
  trusted = fixtureKey;
  return { result: await h.link.receive(f.message), h };
}

test("표본 재생: 감독이 받는 표본 182개 가운데 연결이 상태를 만들 수 있는 158개를 연결을 거쳐 재생하면 모두 기대와 같다(원문 조각, 저장소 기준, PR 고정, 지식 글의 답은 실제 묻기가 만든 기다림으로)", async () => {
  expect(fixtures.length).toBe(303);
  expect(toSupervisor.length).toBe(182);
  expect(fixtures.length - toSupervisor.length).toBe(121);
  // 재생하지 않는 24개: 감독이 낸 출력 효과(답·카드·게시)나 정지 준비, 현관의 후보 조회와 배운 문장 조회, 감독의 관측 조회를 기다리는 문맥이다.
  // 그 요청은 이 조각이 보내지 않는다(관측 조회의 생산자는 오케스트레이터의 관측 도구다).
  expect(toSupervisor.filter(needsOtherRequest).map((f) => f.name).sort()).toEqual([
    "accept/approval-card-shown",
    "accept/observation-reply-alerts",
    "accept/observation-reply-deployment",
    "accept/observation-reply-job-progress",
    "accept/observation-reply-publication",
    "accept/observation-reply-refused",
    "accept/observation-reply-service",
    "accept/observation-reply-statuses-at-limit",
    "accept/publication-candidate-posted",
    "accept/reply-candidate-posted",
    "reject/approval-card-approved-result",
    "reject/candidate-chunk-from-front-door",
    "reject/learned-chunk-from-front-door",
    "reject/observation-reply-free-text",
    "reject/observation-reply-other-target",
    "reject/observation-reply-other-view",
    "reject/observation-reply-policy-mismatch",
    "reject/observation-reply-posted-without-number",
    "reject/observation-reply-refused-with-reason",
    "reject/observation-reply-statuses-over-limit",
    "reject/observation-reply-unknown-status",
    "reject/publication-posted-without-pr-number",
    "reject/publication-status-unknown-as-result",
    "reject/stop-prepare-status-from-front-door",
  ]);
  let replayed = 0;
  let accepted = 0;
  for (const f of replayable) {
    const { result } = await replay(f);
    const got: Expect = result.kind === "rejected" ? { ok: false, reason: result.reason } : { ok: true, handshake_after: result.kind === "handshake" ? result.state : null };
    expect(got, f.name).toEqual(f.expect);
    if (f.expect.ok) {
      // 받아들인 것은 넷 중 하나다: 인사, 연결이 기다리던 답, 답하는 현관의 조회(job_lookup·execution_generation_lookup),
      // 효과(처리기 포트에 넘김. 이 시험의 포트는 던져 답하지 않음), 처리기가 없는 후보 조회와 배운 문장 조회(답하지 않음).
      const action = f.message.header.action;
      const kind =
        action === "handshake"
          ? "handshake"
          : action === "stop_record" || action === "job_status" || action === "source_chunk" || action === "base_reply" || action === "pull_reply" || action === "knowledge_chunk"
            ? "answered"
            : action === "job_lookup" || action === "execution_generation_lookup"
              ? "replied"
              : isEffect(action)
                ? "effect"
                : "unhandled";
      expect(result.kind, f.name).toBe(kind);
      accepted += 1;
    }
    replayed += 1;
  }
  expect(replayed).toBe(158);
  expect(accepted).toBe(49);
});

test("관측 조회: 감독은 아직 observation_lookup을 내지 않으므로(생산자는 관측 도구) 현관이 보낸 observation_reply는 기다리는 요청이 없어 reply_mismatch이고, 현관이 낸 묻기는 wrong_direction이다", async () => {
  const h = await linked(POLICY);
  const answer = fixture("accept/observation-reply-service");
  expect(await h.link.receive(fromFrontDoor(h.front, "observation_reply", answer.message.body))).toEqual({ kind: "rejected", reason: "reply_mismatch" });
  // 감독이 기다리는 다른 요청(정지 기록 조회)을 가리켜도 그 요청의 답 동작이 아니라 받지 않는다.
  void h.link.readStopRecord();
  await flush();
  const pending = h.sent.at(-1)!;
  expect(pending.header.action).toBe("stop_record_lookup");
  const pointed = { ...(answer.message.body as Record<string, unknown>), in_reply_to: pending.header.request_id };
  expect(await h.link.receive(fromFrontDoor(h.front, "observation_reply", pointed))).toEqual({ kind: "rejected", reason: "reply_mismatch" });
  // 현관이 자기 키로 서명한 관측 묻기(seal은 방향을 검사해 만들지 않으므로 머리를 직접 서명한다).
  const lookup = fixture("accept/observation-lookup-service");
  const header = { ...lookup.message.header, sender: "front-door", recipient: "supervisor", request_id: newId(), nonce: hexOf(randomBytes(16)) } as Envelope["header"];
  const forged: Envelope = { header, signature: sign(null, signingBytes(header), h.front).toString("base64url"), body: lookup.message.body };
  expect(await h.link.receive(forged)).toEqual({ kind: "rejected", reason: "wrong_direction" });
  // 처리기 없는 답에는 아무것도 싣지 않는다(인사의 답과 정지 기록 조회 하나뿐).
  expect(h.sent.map((e) => e.header.action)).toEqual(["handshake_reply", "stop_record_lookup"]);
  h.link.close();
});

test("표본 재생: 인사에 handshake_reply를 내고, 현관이 그 답을 계약대로 받는다", async () => {
  const f = fixture("accept/handshake");
  const { result, h } = await replay(f);
  expect(result).toEqual({ kind: "handshake", state: "agreed", replied: true });
  expect(h.sent.length).toBe(1);
  const reply = h.sent[0]!;
  expect(reply.header.action).toBe("handshake_reply");
  expect(reply.body).toEqual({ in_reply_to: f.message.header.request_id, policy_revision: POLICY });
  const verified = await FRONTDOOR_CONTRACT.verify(reply, frontDoorContext(h.supervisorKey, "none", { [f.message.header.request_id]: { action: "handshake", job: null } }, f.context.now));
  expect(verified.ok).toBe(true);
});

// ---- 인사 ----

test("인사 전: 묻지 않고(싣지 않음) 모름이며, 효과는 handshake_required, 이웃 행은 없다", async () => {
  const front = generateKeyPairSync("ed25519");
  const h = harness({ frontKey: () => front.publicKey });
  expect(await h.link.readStopRecord()).toEqual({ answered: false, cause: "disconnected" });
  expect(h.sent.length).toBe(0);
  expect(h.link.peerRow()).toBeUndefined();
  await expect(linkFrontPeers(() => h.link).contracts()).rejects.toThrow("front_door_not_linked");
  const stop = await h.link.receive(fromFrontDoor(front.privateKey, "stop_prepare", { job_id: newId(), stop_generation: 8 }));
  expect(stop).toEqual({ kind: "rejected", reason: "handshake_required" });
  // 복원기 쪽에서는 모름(던짐)이지 기록 없음(null)이 아니다.
  const ports = recoveryPorts(linkRecoveryQueries(() => h.link, NO_PUBLICATIONS));
  const error = await ports.stopAuthority.latestStop().catch((e: unknown) => e);
  expect(error).toBeInstanceOf(FrontDoorUnknownError);
  expect((error as FrontDoorUnknownError).reason).toBe("disconnected");
  const none = await recoveryPorts(linkRecoveryQueries(() => undefined, NO_PUBLICATIONS)).stopAuthority.latestStop().catch((e: unknown) => e);
  expect((none as FrontDoorUnknownError).reason).toBe("no_response");
});

test("인사는 연결마다 한 번: 다시 온 인사는 handshake_repeated이고 상태와 답 수가 그대로다(동시에 와도)", async () => {
  const front = generateKeyPairSync("ed25519");
  const h = harness({ frontKey: () => front.publicKey });
  const [first, second] = await Promise.all([
    h.link.receive(fromFrontDoor(front.privateKey, "handshake", { policy_revision: POLICY })),
    h.link.receive(fromFrontDoor(front.privateKey, "handshake", { policy_revision: OTHER_POLICY })),
  ]);
  expect(first).toEqual({ kind: "handshake", state: "agreed", replied: true });
  expect(second).toEqual({ kind: "rejected", reason: "handshake_repeated" });
  expect(h.link.handshake()).toBe("agreed");
  expect(h.sent.map((e) => e.header.action)).toEqual(["handshake_reply"]);
});

test("이웃 행: 정책이 같으면 match, 다르면 mismatch이고 둘 다 판은 v2다. 정책이 달라도 감독은 인사에 답한다", async () => {
  for (const [theirs, policy] of [
    [POLICY, "match"],
    [OTHER_POLICY, "mismatch"],
  ] as const) {
    const h = await linked(theirs);
    expect(h.sent.map((e) => e.header.action)).toEqual(["handshake_reply"]);
    expect(await linkFrontPeers(() => h.link).contracts()).toEqual([{ peer: "front-door", contract: CONTRACT_V2, policy }]);
  }
});

// ---- 정책이 어긋난 연결(D-72·D-79·D-84) ----

// 현관이 낼 수 있는 동작(인사와 답 밖) 전부. 본문과 접수·세대는 그 동작의 통과 표본에서 가져온다.
const FROM_FRONT_DOOR: Record<string, { fixture: string; duringMismatch: boolean }> = {
  stop_prepare: { fixture: "accept/stop-prepare", duringMismatch: true },
  stop_commit: { fixture: "accept/stop-commit", duringMismatch: true },
  job_lookup: { fixture: "accept/stop-commit-lookup", duringMismatch: true },
  execution_generation_lookup: { fixture: "accept/execution-generation-lookup", duringMismatch: true },
  release_prepare: { fixture: "accept/release-prepare", duringMismatch: false },
  release_commit: { fixture: "accept/release-commit", duringMismatch: false },
  input_submit: { fixture: "accept/input-submit", duringMismatch: false },
  input_cancel: { fixture: "accept/input-cancel", duringMismatch: false },
  approval_changed: { fixture: "accept/approval-changed", duringMismatch: false },
  publication_changed: { fixture: "accept/publication-changed", duringMismatch: false },
  merge_observed: { fixture: "accept/merge-observed", duringMismatch: false },
  source_forgotten: { fixture: "accept/source-forgotten", duringMismatch: false },
  candidate_fetch: { fixture: "accept/candidate-fetch", duringMismatch: false },
  learned_fetch: { fixture: "accept/learned-fetch", duringMismatch: false },
};

test("정책이 어긋난 연결: 정지의 준비·확정과 뜻이 고정된 조회만 받고, 풀기·새 일·사실·후보 조회·배운 문장 조회는 policy_mismatch다. 맞는 연결에서는 모두 받는다", async () => {
  // 표가 현관이 낼 수 있는 동작과 같다(빠진 동작이 없다).
  const frontDoorActions = Object.entries(FRONTDOOR_CONTRACT.actions)
    .filter(([, spec]) => spec.from.includes("front-door") && spec.class !== "handshake" && spec.answers === undefined)
    .map(([name]) => name)
    .sort();
  expect(Object.keys(FROM_FRONT_DOOR).sort()).toEqual(frontDoorActions);
  for (const [action, { fixture: name, duringMismatch }] of Object.entries(FROM_FRONT_DOOR)) {
    const f = fixture(name);
    expect(f.message.header.action).toBe(action);
    for (const theirs of [OTHER_POLICY, POLICY]) {
      const h = await linked(theirs, { authority: () => ({ intakeOpen: true, generations: f.context.generations }) });
      const result = await h.link.receive(fromFrontDoor(h.front, action, f.message.body));
      // 답하는 조회 둘: 작업 조회는 늘 답하고(장부 없는 답 포트라 unknown), 실행 세대 조회는 모르는 값이라 답하지 않는다.
      const replied: Inbound | null = action === "job_lookup" ? { kind: "replied", action, sent: true } : action === "execution_generation_lookup" ? { kind: "replied", action, sent: false } : null;
      if (replied !== null) expect(result, `${action} ${theirs}`).toEqual(replied);
      else if (theirs === POLICY || duringMismatch) expect(result.kind, `${action} ${theirs}`).toBe(isEffect(action) ? "effect" : "unhandled");
      else expect(result, `${action} ${theirs}`).toEqual({ kind: "rejected", reason: "policy_mismatch" });
      // 처리기가 던진 효과와 처리기가 없는 조회는 답을 싣지 않는다(인사의 답 하나뿐). 작업 조회만 job_status를 하나 더 싣는다.
      expect([action, theirs, h.sent.map((e) => e.header.action)]).toEqual([action, theirs, replied?.sent === true ? ["handshake_reply", "job_status"] : ["handshake_reply"]]);
    }
  }
});

test("정책이 어긋난 연결에서도 권위 정지 기록을 묻고 받아 복원 1단계를 지난다", async () => {
  for (const theirs of [OTHER_POLICY, POLICY]) {
    const h = await linked(theirs);
    const occupancy: OccupancyPort = { occupancy: async () => [] };
    const restorer = new Restorer(
      open(tempPath()),
      { ...recoveryPorts(linkRecoveryQueries(() => h.link, NO_PUBLICATIONS)), peers: linkFrontPeers(() => h.link), occupancy },
      clock,
      { requiredPeers: ["front-door"] },
    );
    const step1 = restorer.step1();
    await flush();
    const lookup = h.sent.at(-1)!;
    expect(lookup.header.action).toBe("stop_record_lookup");
    expect(lookup.body).toEqual({});
    // 감독이 낸 묻기가 현관에서 계약대로 받아진다(정책이 어긋난 현관 쪽 연결에서도).
    const onFront = await FRONTDOOR_CONTRACT.verify(lookup, frontDoorContext(h.supervisorKey, theirs === POLICY ? "agreed" : "policy_mismatch", {}));
    expect(onFront.ok).toBe(true);
    const answer = await h.link.receive(fromFrontDoor(h.front, "stop_record", { in_reply_to: lookup.header.request_id, record: { state: "recorded", generation: 7, stopped: true } }));
    expect(answer).toEqual({ kind: "answered", action: "stop_record" });
    expect(await step1).toEqual({ stopGeneration: 7, stopped: true, source: "authority" });
  }
});

// ---- 복원 질의: 없음과 모름 ----

test("현관이 서명해 답한 absent만 기록 없음(null)이다", async () => {
  const h = await linked(POLICY);
  const ports = recoveryPorts(linkRecoveryQueries(() => h.link, NO_PUBLICATIONS));
  const pendingStop = ports.stopAuthority.latestStop();
  await flush();
  const lookup = h.sent.at(-1)!;
  await h.link.receive(fromFrontDoor(h.front, "stop_record", { in_reply_to: lookup.header.request_id, record: { state: "absent" } }));
  expect(await pendingStop).toBeNull();
});

test("시간 초과·연결 닫힘·싣기 실패는 모름이고, 기다림이 끝난 뒤 온 답은 reply_mismatch다", async () => {
  // 시간 초과
  const h = await linked(POLICY);
  const ports = recoveryPorts(linkRecoveryQueries(() => h.link, NO_PUBLICATIONS));
  const timedOut = ports.stopAuthority.latestStop().catch((e: unknown) => e);
  await flush();
  const timer = h.timers.at(-1)!;
  expect(timer.ms).toBe(5_000);
  timer.fire();
  const error = await timedOut;
  expect(error).toBeInstanceOf(FrontDoorUnknownError);
  expect((error as FrontDoorUnknownError).reason).toBe("timeout");
  const late = await h.link.receive(fromFrontDoor(h.front, "stop_record", { in_reply_to: h.sent.at(-1)!.header.request_id, record: { state: "absent" } }));
  expect(late).toEqual({ kind: "rejected", reason: "reply_mismatch" });

  // 연결 닫힘: 기다리던 물음은 disconnected, 닫힌 뒤 받은 봉투는 검증하지 않는다, 이웃 행은 없다
  const closing = await linked(POLICY);
  const job: JobRef = { job_id: newId(), action: "publication_candidate", request_digest: "a".repeat(64) };
  const asked = closing.link.lookupJob(job);
  await flush();
  closing.link.close();
  expect(await asked).toEqual({ answered: false, cause: "disconnected" });
  expect(closing.timers.at(-1)!.cancelled).toBe(true);
  expect(await closing.link.receive(fromFrontDoor(closing.front, "stop_prepare", { job_id: newId(), stop_generation: 8 }))).toEqual({ kind: "closed" });
  expect(closing.link.peerRow()).toBeUndefined();

  // 싣기 실패
  let failing = false;
  const sendFails = await linked(POLICY, {
    send: () => {
      if (failing) throw new Error("끊김");
    },
  });
  failing = true;
  expect(await sendFails.link.readStopRecord()).toEqual({ answered: false, cause: "disconnected" });
});

test("작업 조회: 현관의 unknown은 그대로 unknown이고(없음이 아님), 다른 작업의 답은 받지 않으며, 감독이 낼 수 없는 효과는 묻지 않는다", async () => {
  const h = await linked(POLICY);
  const job: JobRef = { job_id: newId(), action: "publication_candidate", request_digest: "b".repeat(64) };
  const asked = h.link.lookupJob(job);
  await flush();
  const lookup = h.sent.at(-1)!;
  expect(lookup.header.action).toBe("job_lookup");
  expect(lookup.body).toEqual(job);
  await h.link.receive(fromFrontDoor(h.front, "job_status", { in_reply_to: lookup.header.request_id, ...job, status: { state: "unknown" } }));
  expect(await asked).toEqual({ answered: true, status: { state: "unknown" } });

  const again = h.link.lookupJob(job);
  await flush();
  const second = h.sent.at(-1)!;
  const other = await h.link.receive(fromFrontDoor(h.front, "job_status", { in_reply_to: second.header.request_id, ...job, request_digest: "c".repeat(64), status: { state: "pending" } }));
  expect(other).toEqual({ kind: "rejected", reason: "reply_mismatch" });
  h.link.close();
  expect(await again).toEqual({ answered: false, cause: "disconnected" });

  const fresh = await linked(POLICY);
  await expect(fresh.link.lookupJob({ ...job, action: "input_submit" })).rejects.toBeInstanceOf(SealError);
  expect(fresh.sent.length).toBe(1);
});

test("게시 조회: 원 요청을 모르면(포트가 undefined·던짐) 묻지 않고 모름이다(복원 4단계는 unknown으로 남김)", async () => {
  const h = await linked(POLICY);
  const error = await recoveryPorts(linkRecoveryQueries(() => h.link, NO_PUBLICATIONS))
    .publications.lookup(newId())
    .catch((e: unknown) => e);
  expect(error).toBeInstanceOf(FrontDoorUnknownError);
  expect((error as FrontDoorUnknownError).reason).toBe("no_response");
  const throwing = await recoveryPorts(
    linkRecoveryQueries(
      () => h.link,
      () => {
        throw new Error("장부 고장");
      },
    ),
  )
    .publications.lookup(newId())
    .catch((e: unknown) => e);
  expect((throwing as FrontDoorUnknownError).reason).toBe("no_response");
  expect(h.sent.length).toBe(1);
});

test("nonce는 연결을 넘어 함께 쓴다: 한 연결에서 받은 봉투를 새 연결에서 되풀이하면 replayed다", async () => {
  const front = generateKeyPairSync("ed25519");
  const nonces = createNonceBook(() => NOW);
  const handshake = fromFrontDoor(front.privateKey, "handshake", { policy_revision: POLICY });
  const first = harness({ frontKey: () => front.publicKey, nonces });
  expect((await first.link.receive(handshake)).kind).toBe("handshake");
  const second = harness({ frontKey: () => front.publicKey, nonces });
  expect(await second.link.receive(handshake)).toEqual({ kind: "rejected", reason: "replayed" });
  expect(second.link.handshake()).toBe("none");
});

test("키 포트가 던지면 키 없음과 같고, 감독이 낸 봉투가 되돌아오면 unknown_sender다", async () => {
  const front = generateKeyPairSync("ed25519");
  const noKey = harness({
    frontKey: () => {
      throw new Error("키 없음");
    },
  });
  expect(await noKey.link.receive(fromFrontDoor(front.privateKey, "handshake", { policy_revision: POLICY }))).toEqual({ kind: "rejected", reason: "unknown_sender" });
  const h = await linked(POLICY);
  expect(await h.link.receive(h.sent[0]!)).toEqual({ kind: "rejected", reason: "unknown_sender" });
});

// ---- 인사의 답을 싣지 못함 ----

test("인사의 답을 싣지 못하면 연결을 닫는다: 그동안 낸 묻기와 뒤의 묻기는 disconnected, 이웃 행은 없고 뒤에 온 봉투는 검증하지 않는다", async () => {
  for (const theirs of [POLICY, OTHER_POLICY]) {
    const front = generateKeyPairSync("ed25519");
    const shipped: string[] = [];
    let failReply: (error: Error) => void = () => {};
    const h = harness({
      frontKey: () => front.publicKey,
      send: (envelope) => {
        shipped.push(envelope.header.action);
        if (envelope.header.action !== "handshake_reply") return;
        return new Promise<void>((_, reject) => {
          failReply = reject;
        });
      },
    });
    const shaking = h.link.receive(fromFrontDoor(front.privateKey, "handshake", { policy_revision: theirs }));
    await flush();
    // 답을 싣는 동안 상태는 이미 정해져 묻기가 실린다. 싣기가 실패하면 그 묻기도 끝난다.
    const during = h.link.readStopRecord();
    await flush();
    expect(shipped).toEqual(["handshake_reply", "stop_record_lookup"]);
    failReply(new Error("끊김"));
    expect(await shaking).toEqual({ kind: "handshake", state: theirs === POLICY ? "agreed" : "policy_mismatch", replied: false });
    expect(await during).toEqual({ answered: false, cause: "disconnected" });
    expect(h.timers.at(-1)!.cancelled).toBe(true);
    expect(h.link.peerRow()).toBeUndefined();
    await expect(linkFrontPeers(() => h.link).contracts()).rejects.toThrow("front_door_not_linked");
    expect(await h.link.readStopRecord()).toEqual({ answered: false, cause: "disconnected" });
    expect(await h.link.receive(fromFrontDoor(front.privateKey, "stop_prepare", { job_id: newId(), stop_generation: 8 }))).toEqual({ kind: "closed" });
    expect(shipped).toEqual(["handshake_reply", "stop_record_lookup"]);
  }
});

test("싣기 포트가 인사의 답에서 바로 던져도 replied: false이고 연결을 닫는다", async () => {
  const front = generateKeyPairSync("ed25519");
  const h = harness({
    frontKey: () => front.publicKey,
    send: () => {
      throw new Error("끊김");
    },
  });
  expect(await h.link.receive(fromFrontDoor(front.privateKey, "handshake", { policy_revision: POLICY }))).toEqual({ kind: "handshake", state: "agreed", replied: false });
  expect(h.link.peerRow()).toBeUndefined();
  expect(await h.link.readStopRecord()).toEqual({ answered: false, cause: "disconnected" });
});

// ---- 검증 중의 경쟁과 저장소 고장 ----

// 차단을 켜면 consume이 풀어 줄 때까지 끝나지 않는 nonce 저장소. 검증의 마지막 단계(nonce)에서 받기를 멈춘다.
function heldNonces() {
  const book = createNonceBook(() => NOW);
  const held: (() => void)[] = [];
  let holding = false;
  const store: NonceStore = {
    consume(sender, nonce, expiresAt) {
      if (!holding) return book.consume(sender, nonce, expiresAt);
      return new Promise<boolean>((resolve) => held.push(() => resolve(book.consume(sender, nonce, expiresAt) as boolean)));
    },
  };
  return {
    store,
    hold: () => {
      holding = true;
    },
    release: () => {
      for (const resume of held.splice(0)) resume();
    },
    waiting: () => held.length,
  };
}

test("검증하는 동안 기다림이 끝나면(닫힘·시간 초과) 그 답은 late로 버리고, 묻기의 끝(disconnected·timeout)은 바뀌지 않는다", async () => {
  for (const ending of ["close", "timeout"] as const) {
    const gate = heldNonces();
    const h = await linked(POLICY, { nonces: gate.store });
    const ports = recoveryPorts(linkRecoveryQueries(() => h.link, NO_PUBLICATIONS));
    const asked = ports.stopAuthority.latestStop().catch((e: unknown) => e);
    await flush();
    const lookup = h.sent.at(-1)!;
    expect(lookup.header.action).toBe("stop_record_lookup");
    gate.hold();
    // 서명된 absent: 검증을 마쳤다면 confirmed_absent(null)가 됐을 답이다.
    const answer = h.link.receive(fromFrontDoor(h.front, "stop_record", { in_reply_to: lookup.header.request_id, record: { state: "absent" } }));
    await flush();
    expect([ending, gate.waiting()]).toEqual([ending, 1]);
    if (ending === "close") h.link.close();
    else h.timers.at(-1)!.fire();
    gate.release();
    expect([ending, await answer]).toEqual([ending, { kind: "late", action: "stop_record" }]);
    const error = await asked;
    expect(error).toBeInstanceOf(FrontDoorUnknownError);
    expect([ending, (error as FrontDoorUnknownError).reason]).toEqual([ending, ending === "close" ? "disconnected" : "timeout"]);
  }
});

test("nonce 저장소가 던지거나 거절하면 failed이고 받지 않은 것으로 본다: 기다리던 묻기는 그대로 남아 다음 답을 받는다", async () => {
  for (const fault of ["throw", "reject"] as const) {
    const book = createNonceBook(() => NOW);
    let broken = false;
    const nonces: NonceStore = {
      consume(sender, nonce, expiresAt) {
        if (!broken) return book.consume(sender, nonce, expiresAt);
        if (fault === "throw") throw new Error("저장소 고장");
        return Promise.reject(new Error("저장소 고장"));
      },
    };
    const h = await linked(POLICY, { nonces });
    const asked = h.link.readStopRecord();
    await flush();
    const lookup = h.sent.at(-1)!;
    broken = true;
    const absent = await h.link.receive(fromFrontDoor(h.front, "stop_record", { in_reply_to: lookup.header.request_id, record: { state: "absent" } }));
    expect([fault, absent]).toEqual([fault, { kind: "failed" }]);
    broken = false;
    const recorded = await h.link.receive(fromFrontDoor(h.front, "stop_record", { in_reply_to: lookup.header.request_id, record: { state: "recorded", generation: 3, stopped: false } }));
    expect([fault, recorded]).toEqual([fault, { kind: "answered", action: "stop_record" }]);
    expect(await asked).toEqual({ answered: true, record: { state: "recorded", generation: 3, stopped: false } });
  }
});

test("처리기가 던진 효과는 status: null로 답을 싣지 않고, effect.job은 본문의 job_id·동작·봉투의 body_digest다. 처리기가 없는 조회(후보 내용)는 unhandled(job null)다", async () => {
  const prepare = fixture("accept/stop-prepare");
  const h = await linked(POLICY, { authority: () => ({ intakeOpen: true, generations: prepare.context.generations }) });
  const effect = fromFrontDoor(h.front, "stop_prepare", prepare.message.body);
  expect(await h.link.receive(effect)).toEqual({
    kind: "effect",
    action: "stop_prepare",
    job: { job_id: (prepare.message.body as { job_id: string }).job_id, action: "stop_prepare", request_digest: effect.header.body_digest },
    status: null,
    sent: false,
  });
  const fetch = fixture("accept/candidate-fetch");
  expect(await h.link.receive(fromFrontDoor(h.front, "candidate_fetch", fetch.message.body))).toEqual({
    kind: "unhandled",
    action: "candidate_fetch",
    job: null,
  });
  expect(h.sent.map((e) => e.header.action)).toEqual(["handshake_reply"]);
});

test("효과의 바로 답: 처리기의 결과를 job_status로 싣고(in_reply_to = 효과의 request_id, 작업은 검증기가 원본에서 읽은 값), 현관이 계약대로 받는다. 싣기 실패는 sent: false", async () => {
  const f = fixture("accept/input-cancel");
  const seen: unknown[] = [];
  const out: Envelope[] = [];
  let fail = false;
  const h = await linked(POLICY, {
    authority: () => ({ intakeOpen: true, generations: f.context.generations }),
    effects: {
      apply: async (effect) => {
        seen.push(effect);
        return { state: "confirmed", result: { outcome: "not_found" } };
      },
    },
    send: (envelope) => {
      if (fail && envelope.header.action === "job_status") throw new Error("send");
      out.push(envelope);
    },
  });
  const effect = fromFrontDoor(h.front, "input_cancel", f.message.body);
  const job = { job_id: (f.message.body as { job_id: string }).job_id, action: "input_cancel", request_digest: effect.header.body_digest };
  const status: JobStatus = { state: "confirmed", result: { outcome: "not_found" } };
  expect(await h.link.receive(effect)).toEqual({ kind: "effect", action: "input_cancel", job, status, sent: true });
  expect(seen).toEqual([{ action: "input_cancel", body: f.message.body, job }]);
  expect(out.map((e) => e.header.action)).toEqual(["handshake_reply", "job_status"]);
  const reply = out.at(-1) as Envelope;
  expect(reply.body).toEqual({ in_reply_to: effect.header.request_id, ...job, status });
  const ctx = frontDoorContext(h.supervisorKey, "agreed", { [effect.header.request_id]: { action: "input_cancel", job } });
  expect((await FRONTDOOR_CONTRACT.verify(reply, ctx)).ok).toBe(true);
  fail = true;
  const again = fromFrontDoor(h.front, "input_cancel", f.message.body);
  expect(await h.link.receive(again)).toEqual({ kind: "effect", action: "input_cancel", job, status, sent: false });
  // 닫힌 연결은 검증도 처리도 하지 않는다.
  h.link.close();
  expect(await h.link.receive(fromFrontDoor(h.front, "input_cancel", f.message.body))).toEqual({ kind: "closed" });
  expect(seen.length).toBe(2);
});

test("검증하는 사이 연결이 닫힌 효과는 처리기에 넘기지 않는다: 처리기 호출 0, status: null, job_status를 싣지 않는다", async () => {
  const f = fixture("accept/input-cancel");
  const gate = heldNonces();
  const seen: unknown[] = [];
  const h = await linked(POLICY, {
    nonces: gate.store,
    authority: () => ({ intakeOpen: true, generations: f.context.generations }),
    effects: {
      apply: async (effect) => {
        seen.push(effect);
        return { state: "confirmed", result: { outcome: "not_found" } };
      },
    },
  });
  gate.hold();
  const effect = fromFrontDoor(h.front, "input_cancel", f.message.body);
  const answer = h.link.receive(effect);
  await flush();
  expect(gate.waiting()).toBe(1);
  h.link.close();
  gate.release();
  const job = { job_id: (f.message.body as { job_id: string }).job_id, action: "input_cancel", request_digest: effect.header.body_digest };
  expect(await answer).toEqual({ kind: "effect", action: "input_cancel", job, status: null, sent: false });
  expect(seen).toEqual([]);
  expect(h.sent.map((e) => e.header.action)).toEqual(["handshake_reply"]);
});

// ---- 원문 조각 묻기(fetchSourcePiece, D-232) ----

const SOURCE_BYTES = new TextEncoder().encode('{"v":1,"request":"꾸며 낸 요청","quoted":[]}');
const ASKED: SourceFetch = { input_job_id: newId(), source_ref: `originals/${newId()}`, source_digest: sourceDigestOf(SOURCE_BYTES), offset: 0 };
const chunkReply = (inReplyTo: string, over: Record<string, unknown> = {}) => ({ in_reply_to: inReplyTo, ...ASKED, piece: sourcePieceOf(SOURCE_BYTES, 0), ...over });

test("원문 묻기: 보내기 전에 물은 네 칸의 얼린 사본을 기다림에 적는다. 부른 쪽이 넘긴 객체를 바꿔도 대조는 실은 값으로 하고, 네 칸이 다른 답은 reply_mismatch로 거절되어 기다림을 끝내지 않는다", async () => {
  const h = await linked(POLICY);
  const asked = { ...ASKED };
  const pending = h.link.fetchSourcePiece(asked);
  await flush();
  const sent = h.sent.at(-1)!;
  expect(sent.header.action).toBe("source_fetch");
  expect(sent.body).toEqual(ASKED);
  // 현관 쪽 검증기도 이 봉투를 받는다(감독만 묻고, 세대 칸이 없다).
  expect((await FRONTDOOR_CONTRACT.verify(sent, frontDoorContext(h.supervisorKey, "agreed", {}))).ok).toBe(true);
  asked.offset = 7;
  asked.source_digest = "e".repeat(64);
  const id = sent.header.request_id;
  for (const over of [{ input_job_id: newId() }, { source_ref: `originals/${newId()}` }, { source_digest: "e".repeat(64) }, { offset: 1, piece: { state: "unavailable" } }]) {
    expect(await h.link.receive(fromFrontDoor(h.front, "source_chunk", chunkReply(id, over))), JSON.stringify(over)).toEqual({ kind: "rejected", reason: "reply_mismatch" });
  }
  expect(await h.link.receive(fromFrontDoor(h.front, "source_chunk", chunkReply(id)))).toEqual({ kind: "answered", action: "source_chunk" });
  const outcome = await pending;
  expect(outcome).toEqual({ answered: true, reply: chunkReply(id) as never });
  // 끝난 기다림에 같은 답이 다시 오면 기다림이 없어 받지 않는다.
  expect(await h.link.receive(fromFrontDoor(h.front, "source_chunk", chunkReply(id)))).toEqual({ kind: "rejected", reason: "reply_mismatch" });
});

test("원문 묻기: 기다림은 replyWaitMs와 부른 쪽 waitMs 중 짧은 쪽이고, 지나면 timeout이며 늦은 답은 받지 않는다. 취소(signal)는 timeout으로 끝내고 기다림과 타이머를 지운다", async () => {
  const h = await linked(POLICY);
  const late = h.link.fetchSourcePiece(ASKED, { waitMs: 1_234 });
  await flush();
  const first = h.sent.at(-1)!;
  const timer = h.timers.at(-1)!;
  expect(timer.ms).toBe(1_234);
  timer.fire();
  expect(await late).toEqual({ answered: false, cause: "timeout" });
  expect(await h.link.receive(fromFrontDoor(h.front, "source_chunk", chunkReply(first.header.request_id)))).toEqual({ kind: "rejected", reason: "reply_mismatch" });

  const long = h.link.fetchSourcePiece(ASKED, { waitMs: 60_000 });
  await flush();
  expect(h.timers.at(-1)!.ms).toBe(5_000);
  h.timers.at(-1)!.fire();
  expect(await long).toEqual({ answered: false, cause: "timeout" });

  const controller = new AbortController();
  const cancelled = h.link.fetchSourcePiece(ASKED, { signal: controller.signal });
  await flush();
  const asked = h.sent.at(-1)!;
  const cancelTimer = h.timers.at(-1)!;
  controller.abort();
  expect(await cancelled).toEqual({ answered: false, cause: "timeout" });
  expect(cancelTimer.cancelled).toBe(true);
  expect(await h.link.receive(fromFrontDoor(h.front, "source_chunk", chunkReply(asked.header.request_id)))).toEqual({ kind: "rejected", reason: "reply_mismatch" });
  // 이미 취소된 signal이면 싣지 않는다.
  const before = h.sent.length;
  expect(await h.link.fetchSourcePiece(ASKED, { signal: controller.signal })).toEqual({ answered: false, cause: "timeout" });
  expect(h.sent.length).toBe(before);
});

test("원문 묻기: 정책이 어긋난 연결·인사 전에는 싣지 않고 disconnected다. 연결이 닫히면 기다림은 disconnected이고, 다른 연결에 온 같은 답은 그 연결의 기다림이 아니라 받지 않는다", async () => {
  const mismatch = await linked(OTHER_POLICY);
  expect(await mismatch.link.fetchSourcePiece(ASKED)).toEqual({ answered: false, cause: "disconnected" });
  expect(mismatch.sent.filter((e) => e.header.action === "source_fetch")).toEqual([]);
  const fresh = harness();
  expect(await fresh.link.fetchSourcePiece(ASKED)).toEqual({ answered: false, cause: "disconnected" });
  expect(fresh.sent).toEqual([]);

  const h = await linked(POLICY);
  const waiting = h.link.fetchSourcePiece(ASKED);
  await flush();
  const id = h.sent.at(-1)!.header.request_id;
  const other = await linked(POLICY);
  h.link.close();
  expect(await waiting).toEqual({ answered: false, cause: "disconnected" });
  expect(await h.link.receive(fromFrontDoor(h.front, "source_chunk", chunkReply(id)))).toEqual({ kind: "closed" });
  expect(await other.link.receive(fromFrontDoor(other.front, "source_chunk", chunkReply(id)))).toEqual({ kind: "rejected", reason: "reply_mismatch" });
});
