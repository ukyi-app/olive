// 현관 출력 송신기(outputs.ts) 시험: 내는 차례(장부 묶음 쓰기 → 조립의 접수 문 → 봉하기 → 싣기), 닫힌 접수·세대, 바로 답 반영(게시의
// 확정과 PR 번호, publication_confirmed는 이미 확정), 바로 답을 잃었을 때의 job_lookup, 정책이 어긋난 링크, 다시 낼 때의 규칙(retryStep),
// 복원 4단계의 PR 번호, 생산자 0(D-223). 현관 쪽은 계약 공개 면으로 봉한 봉투로 흉내 낸다. ID·digest·시각은 이 시험이 지어낸 값이다.
import { expect, test } from "bun:test";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { readdirSync } from "node:fs";
import { type Envelope, FRONTDOOR_CONTRACT, type JobStatus } from "../../../src/contract/v2/index.ts";
import { type Ledger, Restorer } from "../../../src/ledger/index.ts";
import { ledgerAnswers } from "../../../src/supervisor/frontdoor/answers.ts";
import { type IntakeGate, ledgerAuthority } from "../../../src/supervisor/frontdoor/effects.ts";
import { createFrontDoorLink, createNonceBook, type FrontDoorLink, linkRecoveryQueries } from "../../../src/supervisor/frontdoor/link.ts";
import { createFrontDoorOutputs, type OutputAttempt, type OutputDraft, type OutputOutcome, retryStep } from "../../../src/supervisor/frontdoor/outputs.ts";
import { recoveryPorts } from "../../../src/supervisor/frontdoor/recovery.ts";
import { list, readText, root } from "../../files.ts";
import { executableCode, extractedUses, extractionsInSrc, importedModules, importersInSrc, SCRIPT_EXTENSIONS, symbolUses, usesInSrc } from "./symbol-uses.ts";
import { clock, digest, id, must, NOW, open, ready, sendOutput, startedWorker, tempPath } from "../../ledger/helpers.ts";

const POLICY = "policy-7";
const nonce = () => randomBytes(16).toString("hex");

type Respond = (envelope: Envelope) => JobStatus | null;

interface World {
  ledger: Ledger;
  link: FrontDoorLink;
  outputs: ReturnType<typeof createFrontDoorOutputs>;
  sent: Envelope[];
  order: string[];
  gate: { open: boolean; stop: number | null };
  linked: { on: boolean };
  respond: { effect: Respond; lookup: Respond };
  // 참이면 봉하기 포트가 출력 효과의 본문을 바꿔 봉한다(장부에 적은 본문과 다른 봉투).
  tamper: { on: boolean };
}

// 감독 링크 하나와 그 앞의 가짜 현관. 현관은 감독이 실은 봉투를 계약으로 검증한 뒤 respond가 준 결과를 job_status로 답한다(null이면 답하지 않음).
async function world(ledger: Ledger = ready(open(tempPath())), theirPolicy = POLICY): Promise<World> {
  const supervisor = generateKeyPairSync("ed25519");
  const front = generateKeyPairSync("ed25519");
  const sent: Envelope[] = [];
  const order: string[] = [];
  const gate = { open: true, stop: 0 as number | null };
  const linked = { on: true };
  const tamper = { on: false };
  const respond: World["respond"] = { effect: () => null, lookup: () => ({ state: "unknown" }) };
  const intake: IntakeGate = {
    intakeOpen: () => (order.push("gate"), gate.open),
    stopGeneration: () => gate.stop,
  };
  const fromFront = (action: string, body: unknown): Envelope =>
    FRONTDOOR_CONTRACT.seal({ sender: "front-door", recipient: "supervisor", action, request_id: id(), issued_at: NOW, nonce: nonce(), body }, front.privateKey);
  let link!: FrontDoorLink;
  link = createFrontDoorLink({
    now: () => NOW,
    frontDoorKey: () => front.publicKey,
    seal: (input) => {
      order.push("seal");
      const body = tamper.on && input.action === "reply_candidate" ? { ...(input.body as Record<string, unknown>), purpose: "start" } : input.body;
      return FRONTDOOR_CONTRACT.seal({ ...input, body }, supervisor.privateKey);
    },
    random: { bytes: (n) => new Uint8Array(randomBytes(n)) },
    policyRevision: POLICY,
    // 링크가 받는 봉투의 검증에 쓰는 권위 값. 차례에 적지 않는다(송신기의 문 읽기만 적는다).
    authority: ledgerAuthority(ledger, { intakeOpen: () => gate.open, stopGeneration: () => gate.stop }),
    nonces: createNonceBook(() => NOW),
    send: (envelope) => {
      order.push(`send:${envelope.header.action}`);
      sent.push(envelope);
      const body = envelope.body as { job_id: string; action?: string; request_digest?: string };
      const isLookup = envelope.header.action === "job_lookup";
      if (envelope.header.action === "handshake_reply") return;
      const job = isLookup ? { job_id: body.job_id, action: body.action as string, request_digest: body.request_digest as string } : { job_id: body.job_id, action: envelope.header.action, request_digest: envelope.header.body_digest };
      const status = (isLookup ? respond.lookup : respond.effect)(envelope);
      if (status === null) return;
      queueMicrotask(() => void link.receive(fromFront("job_status", { in_reply_to: envelope.header.request_id, ...job, status })));
    },
    answers: ledgerAnswers(ledger),
    effects: { apply: () => ({ state: "unknown" }) },
    setTimer: (ms, fire) => {
      const t = setTimeout(fire, ms);
      return () => clearTimeout(t);
    },
    replyWaitMs: 20,
  });
  const agreed = theirPolicy === POLICY ? "agreed" : "policy_mismatch";
  expect(await link.receive(fromFront("handshake", { policy_revision: theirPolicy }))).toMatchObject({ kind: "handshake", state: agreed, replied: true });
  sent.length = 0;
  order.length = 0;
  // 장부의 묶음 쓰기도 차례에 적는다.
  const recording = new Proxy(ledger, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver);
      if (key === "recordFrontDoorOutput") return (input: Parameters<Ledger["recordFrontDoorOutput"]>[0]) => (order.push("record"), target.recordFrontDoorOutput(input));
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const outputs = createFrontDoorOutputs({ ledger: recording, gate: intake, current: () => (linked.on ? link : undefined), now: () => NOW, random: { bytes: (n) => new Uint8Array(randomBytes(n)) } });
  return { ledger, link, outputs, sent, order, gate, linked, respond, tamper };
}

const reply = (inputJobId = id()): OutputDraft => ({ action: "reply_candidate", fields: { input_job_id: inputJobId, purpose: "answer", candidate_digest: digest("답 글") } });
const publication = (runId: string | null = null): OutputDraft => ({ action: "publication_candidate", fields: { kind: "pull_request", candidate_digest: digest("PR 본문"), run_id: runId, input_job_id: null } });
const POSTED: JobStatus = { state: "confirmed", result: { outcome: "posted" } };
const prPosted = (n: number): JobStatus => ({ state: "confirmed", result: { outcome: "posted", pr_number: n } });
const attemptOf = (outcome: OutputOutcome): OutputAttempt => {
  if (outcome.kind === "not_prepared") throw new Error("본문 없음");
  return outcome.attempt;
};

test("송신 차례: 장부 묶음 쓰기 → 조립의 접수 문 → 봉하기 → 싣기. 실은 봉투의 body_digest는 장부에 적은 request_digest이고 두 세대는 지금 값이다", async () => {
  const w = await world();
  w.respond.effect = () => POSTED;
  const outcome = await w.outputs.issue(reply());
  expect(w.order).toEqual(["record", "gate", "seal", "send:reply_candidate"]);
  expect(outcome).toMatchObject({ kind: "answered", via: "reply", status: POSTED, publication: null });
  const attempt = attemptOf(outcome);
  const envelope = w.sent[0]!;
  expect(envelope.header.body_digest).toBe(attempt.job.request_digest);
  expect(envelope.body).toMatchObject({ job_id: attempt.job.job_id, stop_generation: 0, execution_generation: 1 });
  expect(w.ledger.frontDoorSentJob({ recipient: "front-door", jobId: attempt.job.job_id })).toMatchObject({ known: true, value: { action: "reply_candidate", requestDigest: attempt.job.request_digest } });
  expect(w.ledger.frontDoorSentOutput({ recipient: "front-door", jobId: attempt.job.job_id })).toMatchObject({ known: true, value: { candidateDigest: digest("답 글"), stopGeneration: 0, executionGeneration: 1 } });
});

test("닫힌 접수에서는 내지 않는다: 장부가 닫혔으면 적지도 싣지도 않고, 조립의 문이 닫혔거나 그 세대가 다르면 적은 뒤 싣지 않는다", async () => {
  // 장부의 허가가 없다(복원 전): start 쓰기가 거절되고 문·봉하기·싣기에 닿지 않는다.
  const closed = await world(open(tempPath()));
  closed.ledger.applyStop({ generation: 0, stopped: false, now: NOW });
  expect(await closed.outputs.issue(reply())).toMatchObject({ kind: "not_recorded", reason: "intake_closed" });
  expect(closed.order).toEqual(["record"]);
  expect(closed.sent).toEqual([]);

  // 장부는 열렸지만 조립의 래치가 닫혔다.
  const w = await world();
  w.gate.open = false;
  const shut = await w.outputs.issue(reply());
  expect(shut).toMatchObject({ kind: "not_sent", reason: "intake_closed" });
  expect(w.order).toEqual(["record", "gate"]);
  expect(w.sent).toEqual([]);
  // 적힌 줄은 남고, 같은 세대에서 다시 열리면 같은 본문으로 다시 낸다(장부는 existing).
  expect(retryStep(shut, { intakeOpen: false, stopGeneration: 0, executionGeneration: 1 })).toBe("wait");
  expect(retryStep(shut, { intakeOpen: true, stopGeneration: 0, executionGeneration: 1 })).toBe("resend");
  w.gate.open = true;
  w.respond.effect = () => POSTED;
  const again = await w.outputs.resend(attemptOf(shut));
  expect(again).toMatchObject({ kind: "answered", via: "reply", status: POSTED });
  expect(w.sent.map((e) => (e.body as { job_id: string }).job_id)).toEqual([attemptOf(shut).job.job_id]);

  // 문의 정지 세대가 본문의 것과 다르면(그 사이 정지 세대가 바뀜) 싣지 않는다.
  const moved = await world();
  const draft = await moved.outputs.issue(reply());
  moved.sent.length = 0;
  moved.gate.stop = 1;
  expect(await moved.outputs.resend(attemptOf(draft))).toMatchObject({ kind: "not_sent", reason: "intake_closed" });
  expect(moved.sent).toEqual([]);
});

test("봉한 봉투의 body_digest가 장부에 적은 request_digest와 다르면 싣지 않는다: 장부의 작업과 다른 본문은 현관에 가지 않는다", async () => {
  const w = await world();
  w.tamper.on = true;
  w.respond.effect = () => POSTED;
  const outcome = await w.outputs.issue(reply());
  expect(w.sent.map((e) => e.header.action)).toEqual(["job_lookup"]);
  expect(outcome).toMatchObject({ kind: "answered", via: "lookup", status: { state: "unknown" } });
});

test("세대는 장부 안에서 닫힌다: 조립이 옛 정지 세대를 주면 장부가 거절하고 싣지 않는다", async () => {
  const w = await world();
  w.gate.stop = 4;
  expect(await w.outputs.issue(reply())).toMatchObject({ kind: "not_recorded", reason: "stop_generation_mismatch" });
  expect(w.sent).toEqual([]);
  w.gate.stop = null;
  expect(await w.outputs.issue(reply())).toEqual({ kind: "not_prepared", reason: "generation_unknown" });
});

test("게시의 바로 답: 확정과 PR 번호를 settleFrontDoorPublication 한 번으로 적는다", async () => {
  const ledger = open(tempPath());
  const run = startedWorker(ledger);
  const w = await world(ledger);
  w.respond.effect = () => prPosted(17);
  const outcome = await w.outputs.issue(publication(run.runId));
  expect(outcome).toMatchObject({ kind: "answered", via: "reply", publication: { kind: "settled" } });
  const jobId = attemptOf(outcome).job.job_id;
  expect(ledger.publications()).toMatchObject({ known: true, value: [{ frontJobId: jobId, state: "confirmed", outcome: "posted", runId: run.runId }] });
  expect(ledger.frontDoorSentOutput({ recipient: "front-door", jobId })).toMatchObject({ known: true, value: { prNumber: 17 } });
  // 같은 답을 다시 반영해도(조회) 이미 같게 적혀 있다.
  w.respond.lookup = () => prPosted(17);
  expect(await w.outputs.lookup(attemptOf(outcome))).toMatchObject({ kind: "answered", via: "lookup", publication: { kind: "existing" } });
});

test("publication_confirmed는 이미 확정이다: 현관의 게시 변화 사실이 먼저 다른 결과로 확정했으면 오류가 아니라 already_confirmed다", async () => {
  const w = await world();
  w.respond.effect = () => ({ state: "pending" });
  const outcome = await w.outputs.issue(publication());
  expect(outcome).toMatchObject({ kind: "answered", status: { state: "pending" }, publication: null });
  expect(retryStep(outcome, { intakeOpen: true, stopGeneration: 0, executionGeneration: 1 })).toBe("lookup");
  const jobId = attemptOf(outcome).job.job_id;
  must(
    w.ledger.applyFrontDoorPublication({ sender: "front-door", jobId: id(), requestDigest: digest("fact"), publicationJobId: jobId, candidateDigest: digest("PR 본문"), seq: 1, state: "not_posted", now: NOW }),
  );
  w.respond.lookup = () => prPosted(9);
  expect(await w.outputs.lookup(attemptOf(outcome))).toMatchObject({ kind: "answered", via: "lookup", publication: { kind: "already_confirmed" } });
  expect(w.ledger.publications()).toMatchObject({ known: true, value: [{ frontJobId: jobId, state: "confirmed", outcome: "not_posted" }] });
  expect(w.ledger.frontDoorSentOutput({ recipient: "front-door", jobId })).toMatchObject({ known: true, value: { prNumber: null } });
});

test("바로 답을 잃으면 같은 job_id·request_digest로 job_lookup을 하고 그 답을 같은 길로 적는다", async () => {
  const w = await world();
  w.respond.effect = () => null;
  w.respond.lookup = () => prPosted(18);
  const outcome = await w.outputs.issue(publication());
  expect(w.sent.map((e) => e.header.action)).toEqual(["publication_candidate", "job_lookup"]);
  const attempt = attemptOf(outcome);
  expect(w.sent[1]!.body).toEqual({ job_id: attempt.job.job_id, action: "publication_candidate", request_digest: attempt.job.request_digest });
  expect(outcome).toMatchObject({ kind: "answered", via: "lookup", status: prPosted(18), publication: { kind: "settled" } });
  expect(w.ledger.frontDoorSentOutput({ recipient: "front-door", jobId: attempt.job.job_id })).toMatchObject({ known: true, value: { prNumber: 18 } });

  // 조회도 답이 없으면 모름(unanswered)이고 다음 걸음은 다시 묻기다(다시 내지 않는다).
  const lost = await world();
  lost.respond.lookup = () => null;
  const unknown = await lost.outputs.issue(reply());
  expect(unknown).toMatchObject({ kind: "unanswered", cause: "timeout" });
  expect(retryStep(unknown, { intakeOpen: true, stopGeneration: 0, executionGeneration: 1 })).toBe("lookup");
});

test("지금 링크가 없으면 낸 것으로 보지 않는다: 적은 줄은 남고(unanswered no_link), 링크가 생기면 같은 본문을 다시 낸다", async () => {
  const w = await world();
  w.linked.on = false;
  const outcome = await w.outputs.issue(reply());
  expect(outcome).toMatchObject({ kind: "unanswered", cause: "no_link" });
  expect(w.sent).toEqual([]);
  w.linked.on = true;
  // 현관은 그 작업을 모른다(unknown): 같은 세대면 같은 본문으로 다시 낸다.
  const looked = await w.outputs.lookup(attemptOf(outcome));
  expect(looked).toMatchObject({ kind: "answered", via: "lookup", status: { state: "unknown" } });
  expect(retryStep(looked, { intakeOpen: true, stopGeneration: 0, executionGeneration: 1 })).toBe("resend");
  w.respond.effect = () => POSTED;
  expect(await w.outputs.resend(attemptOf(outcome))).toMatchObject({ kind: "answered", via: "reply", status: POSTED });
});

test("정책이 어긋난 링크에는 출력 효과를 싣지 않는다: 인사는 됐어도 봉투에 출력 동작이 없고 송신은 모름이다", async () => {
  const w = await world(undefined, "policy-other");
  w.respond.effect = () => POSTED;
  const outcome = await w.outputs.issue(reply());
  expect(w.sent.map((e) => e.header.action)).not.toContain("reply_candidate");
  expect(w.order).not.toContain("send:reply_candidate");
  expect(outcome).not.toMatchObject({ kind: "answered", via: "reply" });
  expect(await w.link.sendOutput({ ...attemptOf(outcome).job }, attemptOf(outcome).body)).toEqual({ answered: false, cause: "disconnected" });
  expect(w.sent.map((e) => e.header.action)).not.toContain("reply_candidate");
});

test("시계 장애: 장부 쓰기 직전에 시계를 읽지 못하면 장부에 적지 않고 clock_unavailable이다. 버리지 않고 다시 낸다(new_job)", async () => {
  let writes = 0;
  const ledger = {
    recordFrontDoorOutput: () => {
      writes += 1;
      throw new Error("불리면 안 된다");
    },
    settleFrontDoorPublication: () => {
      throw new Error("불리면 안 된다");
    },
    runEpoch: () => ({ known: true as const, value: 1 }),
  } as unknown as Parameters<typeof createFrontDoorOutputs>[0]["ledger"];
  for (const broken of [() => Number.NaN, () => { throw new Error("시계 장애"); }]) {
    const outputs = createFrontDoorOutputs({ ledger, gate: { intakeOpen: () => true, stopGeneration: () => 0 }, current: () => undefined, now: broken, random: { bytes: (n) => new Uint8Array(randomBytes(n)) } });
    const outcome = await outputs.issue({ action: "progress_update", fields: { run_id: id(), seq: 1, phase: "started" } } as unknown as OutputDraft);
    expect(outcome).toMatchObject({ kind: "not_recorded", reason: "clock_unavailable" });
    expect(retryStep(outcome, { intakeOpen: true, stopGeneration: 0, executionGeneration: 1 })).toBe("new_job");
  }
  expect(writes).toBe(0);
});

test("다시 낼 때의 규칙(retryStep): 같은 본문이 늘 같은 거절을 받는 실패는 세대·접수가 그대로여도 버린다", () => {
  const attempt: OutputAttempt = { job: { job_id: id(), action: "reply_candidate", request_digest: digest("본문") }, body: {}, stopGeneration: 3, executionGeneration: 2 };
  const same = { intakeOpen: true, stopGeneration: 3, executionGeneration: 2 };
  for (const failed of [
    { kind: "not_sent", attempt, reason: "seal_refused" },
    { kind: "not_prepared", reason: "body_malformed" },
    { kind: "not_recorded", attempt, reason: "ledger_input" },
    { kind: "not_recorded", attempt, reason: "reference_mismatch" },
  ] satisfies OutputOutcome[]) {
    expect(retryStep(failed, same), failed.reason).toBe("discard");
    expect(retryStep(failed, { ...same, intakeOpen: false }), failed.reason).toBe("discard");
  }
  // 일시적인 실패는 그대로 다시 낸다(대조군).
  expect(retryStep({ kind: "not_sent", attempt, reason: "intake_closed" }, same)).toBe("resend");
  expect(retryStep({ kind: "not_prepared", reason: "random_unavailable" }, same)).toBe("new_job");
  expect(retryStep({ kind: "not_recorded", attempt, reason: "io" }, same)).toBe("new_job");
});

test("다시 낼 때의 규칙(retryStep): 적지 못한 출력은 다시 열리면 새 job_id, 세대가 바뀌면 버림, 같은 job_id 다른 본문도 버림", () => {
  const attempt: OutputAttempt = { job: { job_id: id(), action: "reply_candidate", request_digest: digest("본문") }, body: {}, stopGeneration: 3, executionGeneration: 2 };
  const same = { intakeOpen: true, stopGeneration: 3, executionGeneration: 2 };
  const notRecorded: OutputOutcome = { kind: "not_recorded", attempt, reason: "intake_closed" };
  expect(retryStep(notRecorded, { ...same, intakeOpen: false })).toBe("wait");
  expect(retryStep(notRecorded, same)).toBe("new_job");
  expect(retryStep(notRecorded, { ...same, stopGeneration: 4 })).toBe("discard");
  expect(retryStep(notRecorded, { ...same, executionGeneration: 3 })).toBe("discard");
  expect(retryStep({ kind: "not_recorded", attempt, reason: "conflict" }, same)).toBe("discard");
  expect(retryStep({ kind: "not_sent", attempt, reason: "intake_closed" }, same)).toBe("resend");
  expect(retryStep({ kind: "not_sent", attempt, reason: "intake_closed" }, { ...same, executionGeneration: 3 })).toBe("discard");
  expect(retryStep({ kind: "not_sent", attempt, reason: "intake_closed" }, { ...same, stopGeneration: null })).toBe("wait");
  expect(retryStep({ kind: "answered", attempt, via: "reply", status: POSTED, publication: null }, { ...same, stopGeneration: 9 })).toBe("done");
  expect(retryStep({ kind: "answered", attempt, via: "lookup", status: { state: "unknown" }, publication: null }, same)).toBe("resend");
  expect(retryStep({ kind: "answered", attempt, via: "lookup", status: { state: "unknown" }, publication: null }, { ...same, stopGeneration: 4 })).toBe("discard");
  expect(retryStep({ kind: "unanswered", attempt, cause: "timeout" }, { ...same, stopGeneration: 4 })).toBe("lookup");
  expect(retryStep({ kind: "not_prepared", reason: "generation_unknown" }, same)).toBe("new_job");
  expect(retryStep({ kind: "not_prepared", reason: "generation_unknown" }, { ...same, intakeOpen: false })).toBe("wait");
});

test("배정 job_id(prepare의 둘째 인자): 꼴이 틀린 값은 지어낸 ID로 바꾸지 않고 random_unavailable이고, 소문자 UUID면 난수 없이 그 job_id로 본문을 만든다", () => {
  let draws = 0;
  const random = {
    bytes: (n: number) => {
      draws += 1;
      return new Uint8Array(randomBytes(n));
    },
  };
  const outputs = createFrontDoorOutputs({ ledger: ready(open(tempPath())), gate: { intakeOpen: () => true, stopGeneration: () => 0 }, current: () => undefined, now: () => NOW, random });
  for (const bad of [id().toUpperCase(), id().slice(0, 35), "", `${id()}\n`]) {
    expect({ bad, made: outputs.prepare(reply(), bad) }).toEqual({ bad, made: { kind: "not_prepared", reason: "random_unavailable" } });
  }
  const jobId = id();
  expect(outputs.prepare(reply(), jobId)).toMatchObject({
    job: { job_id: jobId, action: "reply_candidate" },
    body: { job_id: jobId, stop_generation: 0, execution_generation: 1 },
    stopGeneration: 0,
    executionGeneration: 1,
  });
  expect(draws).toBe(0);
  expect(outputs.prepare(reply())).toMatchObject({ job: { action: "reply_candidate" } });
  expect(draws).toBe(1);
});

test("복원 4단계: 현관의 조회 답이 실은 PR 번호를 확정과 한 트랜잭션에 적는다. 판 15 묶음 쓰기로 내지 않은 게시는 확정만 적는다", async () => {
  const ledger = ready(open(tempPath()));
  const issued = sendOutput(ledger, "publication_candidate").job.jobId;
  const legacy = id();
  must(ledger.recordPublication({ frontJobId: legacy, candidateDigest: digest("옛 후보"), runId: null, now: NOW }));
  const numbers: Record<string, number> = { [issued]: 21, [legacy]: 22 };
  const restorer = new Restorer(
    ledger,
    {
      stopAuthority: { latestStop: async () => ({ generation: 0, stopped: false }) },
      peers: { contracts: async () => [{ peer: "front-door", contract: "olive-control/v2", policy: "match" as const }] },
      occupancy: { occupancy: async () => [] },
      publications: { lookup: async (frontJobId) => ({ kind: "confirmed" as const, outcome: "posted" as const, prNumber: numbers[frontJobId] as number }) },
    },
    clock,
    { requiredPeers: ["front-door"] },
  );
  await restorer.step1();
  await restorer.step2();
  await restorer.step3();
  expect((await restorer.step4()).confirmed.sort()).toEqual([issued, legacy].sort());
  expect(ledger.frontDoorSentOutput({ recipient: "front-door", jobId: issued })).toMatchObject({ known: true, value: { prNumber: 21 } });
  expect(ledger.publications()).toMatchObject({ known: true, value: expect.arrayContaining([expect.objectContaining({ frontJobId: issued, state: "confirmed", outcome: "posted" }), expect.objectContaining({ frontJobId: legacy, state: "confirmed", outcome: "posted" })]) });
});

test("복원 4단계: 묻는 사이 현관의 게시 사실이 같은 게시를 not_posted로 먼저 확정하면 posted+번호 답은 이미 확정이고 번호를 적지 않는다", async () => {
  const ledger = ready(open(tempPath()));
  const issued = sendOutput(ledger, "publication_candidate").job.jobId;
  const restorer = new Restorer(
    ledger,
    {
      stopAuthority: { latestStop: async () => ({ generation: 0, stopped: false }) },
      peers: { contracts: async () => [{ peer: "front-door", contract: "olive-control/v2", policy: "match" as const }] },
      occupancy: { occupancy: async () => [] },
      publications: {
        lookup: async (frontJobId) => {
          must(ledger.applyFrontDoorPublication({ sender: "front-door", jobId: id(), requestDigest: digest("fact"), publicationJobId: frontJobId, candidateDigest: digest("candidate"), seq: 1, state: "not_posted", now: NOW }));
          return { kind: "confirmed" as const, outcome: "posted" as const, prNumber: 23 };
        },
      },
    },
    clock,
    { requiredPeers: ["front-door"] },
  );
  await restorer.step1();
  await restorer.step2();
  await restorer.step3();
  expect(await restorer.step4()).toEqual({ confirmed: [issued], pending: [], unknown: [] });
  expect(ledger.publications()).toMatchObject({ known: true, value: [{ frontJobId: issued, state: "confirmed", outcome: "not_posted" }] });
  expect(ledger.frontDoorSentOutput({ recipient: "front-door", jobId: issued })).toMatchObject({ known: true, value: { prNumber: null } });
});

test("복원 포트: 링크의 조회 답이 실은 pr_number를 옮기고, 번호가 틀린 확정은 모름이다", async () => {
  const w = await world();
  const jobId = sendOutput(w.ledger, "publication_candidate").job.jobId;
  const request = { job_id: jobId, action: "publication_candidate", request_digest: digest(`publication_candidate ${jobId}`) };
  w.respond.lookup = () => prPosted(5);
  const ports = recoveryPorts(linkRecoveryQueries(() => w.link, () => request));
  expect(await ports.publications.lookup(jobId)).toEqual({ kind: "confirmed", outcome: "posted", prNumber: 5 });
  w.respond.lookup = () => ({ state: "confirmed", result: { outcome: "not_posted" } });
  expect(await ports.publications.lookup(jobId)).toEqual({ kind: "confirmed", outcome: "not_posted" });
  const bad = recoveryPorts({ readStopLedger: async () => ({ kind: "no_response" }), lookupPublication: async () => ({ kind: "confirmed", outcome: "not_posted", prNumber: 3 }) });
  await expect(bad.publications.lookup(jobId)).rejects.toThrow("invalid_reply");
  const zero = recoveryPorts({ readStopLedger: async () => ({ kind: "no_response" }), lookupPublication: async () => ({ kind: "confirmed", outcome: "posted", prNumber: 0 }) });
  await expect(zero.publications.lookup(jobId)).rejects.toThrow("invalid_reply");
});

test("정적(D-223·D-233): 심벌마다 src/의 허용 위치와 쓰임 수가 정확하다. 낸 출력을 적는 곳(recordFrontDoorOutput)은 송신기 한 자리, 송신기를 만드는 곳은 답 글 내부 연산, 게시 도구의 처리기, 지우기 확인을 부탁하는 도구의 처리기 셋, 뒤의 두 처리기를 만드는 곳은 저마다의 잇기 조각(runtime/publication-tool-wiring.ts, runtime/erase-tool-wiring.ts) 하나, 답 글 내부 연산을 부르는 생산자는 시험 고정 답 도구, request_reply 처리기 후보, 고정 안내 셋이고, 조립은 시험 허용 조건 안에서 시험 도구의 팩터리 둘을, 세션 정책이 있을 때만 고정 안내의 팩터리를 부르며, 처리기 후보는 그 잇기 조각(runtime/reply-tool-wiring.ts) 하나만 만들고 다시 내기 루프는 처리기 후보만 부른다", async () => {
  // 수는 실행 코드에서 이름이 나온 수다(정의·import·호출·장부 입력 검사의 이름표). 장부의 두 쓰기 메서드는 따로 센다.
  expect(await usesInSrc("recordFrontDoorOutput")).toEqual({ "src/ledger/ledger.ts": 2, "src/supervisor/frontdoor/outputs.ts": 1 });
  expect(await usesInSrc("recordFrontDoorSentJob")).toEqual({ "src/ledger/ledger.ts": 2 });
  expect(await usesInSrc("createFrontDoorOutputs")).toEqual({ "src/supervisor/frontdoor/erase-tool.ts": 2, "src/supervisor/frontdoor/outputs.ts": 1, "src/supervisor/frontdoor/publication-tool.ts": 2, "src/supervisor/frontdoor/reply-candidates.ts": 2 });
  // 게시 후보를 만드는 곳은 게시 도구 하나이고, 그 처리기를 만드는 곳은 잇기 조각 하나다(import·호출). 판정을 부르는 곳은 처리기 하나다: 판정을 지나지 않고 변경의 후보를 내는 길이 없어야 한다. 리뷰의 내용을 짓는 곳은 게시할 근거와 바이트를 내주는 두 자리이고 둘 다 같은 조각에 있다.
  expect(await usesInSrc("createPublicationTool")).toEqual({ "src/supervisor/frontdoor/publication-tool.ts": 1, "src/supervisor/runtime/publication-tool-wiring.ts": 2 });
  expect(await usesInSrc("judgePublication")).toEqual({ "src/supervisor/frontdoor/publication-judge.ts": 1, "src/supervisor/frontdoor/publication-tool.ts": 2 });
  expect(await usesInSrc("pullReviewContent")).toEqual({ "src/supervisor/frontdoor/pull-review-content.ts": 1, "src/supervisor/runtime/pull-assign.ts": 3 });
  // 지우기 확인을 부탁하는 도구는 입력이 열렸는지 보는 조건과 기다리는 상한만 가져온다.
  expect(await importersInSrc("src/supervisor/frontdoor/publication-tool.ts")).toEqual(["src/supervisor/frontdoor/erase-tool.ts", "src/supervisor/runtime/publication-tool-wiring.ts"]);
  expect(await importersInSrc("src/supervisor/runtime/publication-tool-wiring.ts")).toEqual(["src/supervisor/runtime/boot.ts"]);
  expect(await usesInSrc("createEraseTool")).toEqual({ "src/supervisor/frontdoor/erase-tool.ts": 1, "src/supervisor/runtime/erase-tool-wiring.ts": 2 });
  expect(await importersInSrc("src/supervisor/frontdoor/erase-tool.ts")).toEqual(["src/supervisor/runtime/erase-tool-wiring.ts"]);
  expect(await importersInSrc("src/supervisor/runtime/erase-tool-wiring.ts")).toEqual(["src/supervisor/runtime/boot.ts"]);
  // 내부 연산을 부르는 생산자는 시험 고정 답 도구, request_reply 처리기 후보, 고정 안내 셋이다(정의·import·호출).
  expect(await usesInSrc("createReplyCandidates")).toEqual({
    "src/supervisor/frontdoor/blocked-notice.ts": 2,
    "src/supervisor/frontdoor/reply-candidates.ts": 1,
    "src/supervisor/frontdoor/reply-tool.ts": 2,
    "src/supervisor/frontdoor/test-reply.ts": 2,
  });
  // 운영 생산자(request_reply 처리기 후보)를 만드는 곳은 잇기 조각(runtime/reply-tool-wiring.ts) 하나다(import·호출). 조립(boot.ts)은 그 조각을
  // 세션 정책과 실제 현관이 함께 있을 때만 부른다(boot.test.ts의 정적 시험). 다시 내기 루프를 부르는 곳은 처리기 후보 하나다. 새 호출처를
  // 더하는 PR은 이 단언과 README·AGENTS.md의 생산자 문장을 함께 고친다.
  expect(await usesInSrc("createRequestReply")).toEqual({ "src/supervisor/frontdoor/reply-tool.ts": 1, "src/supervisor/runtime/reply-tool-wiring.ts": 2 });
  expect(await usesInSrc("runOutputRetry")).toEqual({ "src/supervisor/frontdoor/output-retry.ts": 1, "src/supervisor/frontdoor/reply-tool.ts": 2 });
  // 게시 도구, 지우기 확인을 부탁하는 도구, 배우는 도구, 지난 일 찾기는 호출을 받아도 되는지 보는 admit만, 고정 안내는 비밀 안내의 글(REPLY_WITHHELD_NOTICE)만 가져온다.
  expect(await importersInSrc("src/supervisor/frontdoor/reply-tool.ts")).toEqual(["src/supervisor/frontdoor/blocked-notice.ts", "src/supervisor/frontdoor/erase-tool.ts", "src/supervisor/frontdoor/publication-tool.ts", "src/supervisor/learned/learn-tool.ts", "src/supervisor/memory/search-memory.ts", "src/supervisor/runtime/reply-tool-wiring.ts"]);
  expect(await importersInSrc("src/supervisor/runtime/reply-tool-wiring.ts")).toEqual(["src/supervisor/runtime/boot.ts"]);
  expect(await importersInSrc("src/supervisor/frontdoor/output-retry.ts")).toEqual(["src/supervisor/frontdoor/reply-tool.ts"]);
  // 그 도구의 팩터리 둘(처리 루프, 표식 배정)은 조립만 부른다(정의, import·호출).
  expect(await usesInSrc("createTestReply")).toEqual({ "src/supervisor/frontdoor/test-reply.ts": 1, "src/supervisor/runtime/boot.ts": 2 });
  expect(await usesInSrc("testReplyMarks")).toEqual({ "src/supervisor/frontdoor/test-reply.ts": 1, "src/supervisor/runtime/boot.ts": 2 });
  // 고정 안내를 만드는 곳은 조립 하나다.
  expect(await usesInSrc("createBlockedNotice")).toEqual({ "src/supervisor/frontdoor/blocked-notice.ts": 1, "src/supervisor/runtime/boot.ts": 2 });
  expect(await importersInSrc("src/supervisor/frontdoor/blocked-notice.ts")).toEqual(["src/supervisor/runtime/boot.ts"]);
  expect(await usesInSrc("storeReply")).toEqual({ "src/supervisor/frontdoor/reply-candidates.ts": 2, "src/supervisor/scheduler/result-store.ts": 1 });
  // 수는 이름이 나온 수라, 허용 위치에서 메서드를 꺼내 두 번 불러도 같은 수다. 그래서 운영 코드 어디서도 꺼내지 않는다.
  for (const symbol of ["recordFrontDoorOutput", "recordFrontDoorSentJob", "createFrontDoorOutputs", "createReplyCandidates", "createTestReply", "testReplyMarks", "createBlockedNotice", "storeReply", "createRequestReply", "runOutputRetry", "createPublicationTool", "createEraseTool", "judgePublication"]) {
    expect({ symbol, found: await extractionsInSrc(symbol) }).toEqual({ symbol, found: {} });
  }
  // 두 모듈을 실행 시 들이는 파일(정적·동적 import, export … from, require). 쓰임 수는 이름을 세므로 모듈째 들여 이름을 이어 붙여 꺼내는
  // 길을 못 잡는다: 들이는 파일 자체를 정확히 고정한다. candidates.ts는 낸 본문 대조용 issuedPurpose 하나를, store-sweeps.ts는 만료 관측을 적는 ledgerReplyClosures 하나를 들인다.
  expect(await importersInSrc("src/supervisor/frontdoor/test-reply.ts")).toEqual(["src/supervisor/runtime/boot.ts"]);
  expect(await importersInSrc("src/supervisor/frontdoor/reply-candidates.ts")).toEqual([
    "src/supervisor/frontdoor/blocked-notice.ts",
    "src/supervisor/frontdoor/candidates.ts",
    "src/supervisor/frontdoor/reply-tool.ts",
    "src/supervisor/frontdoor/test-reply.ts",
    "src/supervisor/runtime/store-sweeps.ts",
  ]);
  // 조립의 두 호출은 시험 허용 조건(설정 참 + 실제 현관) 안에만 있다.
  // 실행 코드(Bun 변환: 주석·타입 뺌, 변환기가 다시 쓴 배치)의 공백을 하나로 접어 본다: 주석·들여쓰기·괄호 안 공백만 다른 같은 코드는 같다.
  // 표식 배정은 인자 하나가 통째로 `이름 ? testReplyMarks(deps.random) : undefined`여야 한다(앞이 `(`·`,`, 뒤가 `)`·`,`라 `!이름`이나
  // `a || 이름`이 끼면 맞지 않는다). 처리 루프는 조건이 이름 하나뿐인 if 블록의 첫 문장이다. 두 이름이 같고, 그 이름의 선언이 하나이며
  // 그 선언이 시험 허용 조건 그대로면 이름이 무엇이든 받는다.
  // 함정: 선언은 const·let·var만 센다. 같은 이름의 함수 인자나 구조 분해로 가리는 것은 못 잡는다.
  const boot = executableCode(await readText("src/supervisor/runtime/boot.ts")).replace(/\s+/g, " ");
  const count = (pattern: string) => boot.match(new RegExp(pattern, "g"))?.length ?? 0;
  const marksGates = [...boot.matchAll(/[(,] ?([A-Za-z_$][\w$]*) \? testReplyMarks\(deps\.random\) : undefined ?[,)]/g)].map((m) => m[1]);
  const loopGates = [...boot.matchAll(/(?<![\w$.])if \(([A-Za-z_$][\w$]*)\) \{ testReply = createTestReply\(\{/g)].map((m) => m[1]);
  expect(marksGates).toHaveLength(1);
  const gate = (marksGates[0] as string).replace(/[$]/g, "\\$");
  expect(loopGates).toEqual(marksGates);
  expect(count(`(?<![\\w$])(?:const|let|var) ${gate}(?![\\w$])`)).toBe(1);
  expect(count(`(?<![\\w$])const ${gate} = settings\\.testReply === true && liveFront !== null;`)).toBe(1);
  expect(count("testReplyMarks\\(")).toBe(1);
  expect(count("createTestReply\\(")).toBe(1);
  // 고정 안내는 세션 정책이 있으면 만든다. 계정을 고를 때만 만들면, 등록한 안내가 끈 감독에서 현관에 닿지 못한다. 끈 감독이 새 안내를 내지 않는 것은
  // boot-test-reply-loopback.test.ts가 본다.
  expect(boot).toMatch(/(?<![\w$.])if \(sessionPolicy !== null\) \{ blockedNotice = createBlockedNotice\(\{/);
  expect(count("createBlockedNotice\\(")).toBe(1);
});

test("배선(runtime/boot.md 정한 것 12): 출력 생산자에 넘기는 gate는 링크의 authority를 만든 조립의 접수 문(intake)과 같은 객체다", async () => {
  // 같은 이름이고 그 이름의 선언이 하나면 같은 객체다. 다른 문(예: 후보 조회의 candidateIntake)을 넘기면 장부 허가와 조립 래치가 갈린다.
  const boot = executableCode(await readText("src/supervisor/runtime/boot.ts")).replace(/\s+/g, " ");
  const authorities = [...boot.matchAll(/frontDoorAuthority\(ledger, ([A-Za-z_$][\w$]*)\)/g)].map((m) => m[1]);
  const gates = [...boot.matchAll(/(createTestReply|createBlockedNotice)\(\{[^}]*?[{,] ?gate: ([A-Za-z_$][\w$]*) ?[,}]/g)].map((m) => [m[1], m[2]]);
  expect(authorities).toEqual(["intake"]);
  expect(gates).toEqual([["createTestReply", authorities[0]], ["createBlockedNotice", authorities[0]]]);
  // 후보 조회에 묶음 보관소나 리뷰의 내용이 빠지면 현관이 게시 후보의 바이트를 받지 못한다.
  expect(boot).toMatch(/ledgerCandidates\(\{ ledger, backend: backend\.backend, \.\.\.\(?artifacts === undefined \? \{\} : \{ artifacts \}\)?, \.\.\.\(?pullReview === null \? \{\} : \{ reviews: pullReviewBytes\([^}]*\) \}\)?, gate: candidateIntake,/);
  expect(boot.match(/(?<![\w$])(?:const|let|var) intake(?![\w$])/g)?.length).toBe(1);
});

test("정적 시험의 범위: 운영 코드(이미지가 싣는 src/) 밖의 저장소 최상위 폴더에 스크립트 파일이 없다", async () => {
  const outside: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (["src", "test", "node_modules"].includes(entry.name) || entry.name.startsWith(".")) continue;
    if (entry.isDirectory()) outside.push(...(await list(`${entry.name}/**/*.${SCRIPT_EXTENSIONS}`)));
    else if (new Bun.Glob(`*.${SCRIPT_EXTENSIONS}`).match(entry.name)) outside.push(entry.name);
  }
  expect(outside).toEqual([]);
});

test("정적 시험의 회귀 표본: 메서드를 호출식 밖으로 꺼내면(바인딩·로컬 참조·구조 분해·별칭·값으로 넘김·계산된 접근) 꺼낸 자리로 잡고, 호출·정의·이름표 문자열은 잡지 않는다", () => {
  const name = "recordFrontDoorOutput";
  expect(extractedUses("export function a(o: any) { return o.recordFrontDoorOutput(1); }", name)).toEqual([]);
  expect(extractedUses("export function a(o: any) { return o.recordFrontDoorOutput?.(1); }", name)).toEqual([]);
  expect(extractedUses('export class L { recordFrontDoorOutput(i: unknown) { return exact(i, [], "recordFrontDoorOutput"); } }\nfunction exact(...a: unknown[]) { return a; }', name)).toEqual([]);
  for (const extracted of [
    "export function a(o: any) { const write = o.recordFrontDoorOutput.bind(o); write(1); write(2); }",
    "export function a(o: any) { const write = o.recordFrontDoorOutput; write.call(o, 1); }",
    "export function a(o: any) { const { recordFrontDoorOutput } = o; recordFrontDoorOutput(1); }",
    "export function a(o: any) { const { recordFrontDoorOutput: w } = o; w(1); }",
    "export function a(o: any, f: (x: unknown) => void) { f(o.recordFrontDoorOutput); }",
    'export function a(o: any) { const w = o["recordFrontDoorOutput"]; w(1); }',
    'import { recordFrontDoorOutput as w } from "./x.ts";\nexport const b = w(1);',
    'export function a(o: any) { const key = "recordFrontDoorOutput" as const; const w = o[key].bind(o); w(1); return w(2); }',
    'export function a(o: any) { const name = "recordFrontDoorOutput"; return [o[name](1), o[name](2)]; }',
    'export function a(o: any) { return label(o, "recordFrontDoorOutput"); }\nfunction label(...a: unknown[]) { return a; }',
  ]) {
    expect({ extracted, found: extractedUses(extracted, name).length > 0 }).toEqual({ extracted, found: true });
  }
});

test("정적 시험의 회귀 표본: 실제 송신기 원문의 장부 쓰기 호출을 문자열 상수로 꺼내 두 번 부르는 것으로 바꾸면 꺼낸 자리로 잡는다(쓰임 수는 그대로라 수만으로는 못 잡는다)", async () => {
  const name = "recordFrontDoorOutput";
  const source = await Bun.file("src/supervisor/frontdoor/outputs.ts").text();
  const call = "written = deps.ledger.recordFrontDoorOutput({";
  expect(source.split(call)).toHaveLength(2);
  const twice = source.replace(
    call,
    `const key = "recordFrontDoorOutput" as const;
      const write = deps.ledger[key].bind(deps.ledger);
      const again = (i: Parameters<typeof write>[0]) => {
        write(i);
        return write(i);
      };
      written = again({`,
  );
  expect(symbolUses(twice, name)).toBe(symbolUses(source, name));
  expect(extractedUses(source, name)).toEqual([]);
  expect(extractedUses(twice, name).length).toBeGreaterThan(0);
});

test("정적 시험의 회귀 표본: 별칭 import 호출, 정의 파일 안 두 번째 호출, 구조 분해 별칭은 쓰임 수를 바꾸고, 타입만 쓴 것은 세지 않는다", () => {
  expect(symbolUses('import { createReplyCandidates as make } from "./reply-candidates.ts";\nexport const x = make({} as never);', "createReplyCandidates")).toBe(2);
  expect(symbolUses('import * as rc from "./reply-candidates.ts";\nexport const x = rc.createReplyCandidates({} as never);', "createReplyCandidates")).toBe(1);
  expect(symbolUses("export function createFrontDoorOutputs(d: unknown) { return d; }\nexport const again = createFrontDoorOutputs({});", "createFrontDoorOutputs")).toBe(2);
  expect(symbolUses("export function f(ledger: any) { const { recordFrontDoorOutput: w } = ledger; return w({}); }", "recordFrontDoorOutput")).toBe(2);
  expect(symbolUses('import type { createReplyCandidates } from "./x.ts";\nexport type T = typeof createReplyCandidates;', "createReplyCandidates")).toBe(0);
});

test("정적 시험의 회귀 표본: 모듈째 들이는 길(import * as 뒤 이어 붙인 이름, 동적 import 결과를 값으로 훑기, 다시 내보냄, 상수끼리 이어 붙인 지정 문자열, require)은 들인 파일로 잡고, 타입만 들인 것은 잡지 않는다", () => {
  const from = "src/supervisor/frontdoor/zz-new.ts";
  const target = "src/supervisor/frontdoor/test-reply";
  for (const source of [
    'import * as T from "./test-reply.ts";\nexport const make = (T as Record<string, unknown>)["create" + "TestReply"];',
    'export const all = Object.values(await import("./test-reply.ts"));',
    'export * from "./test-reply";',
    'export { createTestReply as make } from "../frontdoor/test-reply.js";',
    'export const m = await import("./test-" + "reply.ts");',
    'export const m = require("./test-reply.ts");',
    'import "./test-reply.ts";',
  ]) {
    expect({ source, found: importedModules(source, from).includes(target) }).toEqual({ source, found: true });
  }
  expect(importedModules('import type { TestReply } from "./test-reply.ts";\nexport type T = TestReply;', from)).toEqual([]);
});
