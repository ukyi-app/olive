// 현관의 조회에 장부(판 11 작업 기록, run_epoch)로 답하는 길과, 복원 4단계 게시 조회가 원 요청 digest로 현관에 묻는 길.
// 감독이 낸 답은 현관 쪽 검증 문맥으로 계약에 맞는지 다시 본다. ID·digest·시각은 이 시험이 지어낸 값이다.
import { expect, test } from "bun:test";
import { generateKeyPairSync, type KeyObject, randomBytes } from "node:crypto";
import {
  adoptExecutionGeneration,
  type Envelope,
  FRONTDOOR_CONTRACT,
  type GenerationAuthorities,
  type HandshakeState,
  type JobRef,
  type JobStatus,
  type VerifyContext,
} from "../../../src/contract/v2/index.ts";
import type { Ledger } from "../../../src/ledger/index.ts";
import { ledgerAnswers, ledgerPublicationRequests } from "../../../src/supervisor/frontdoor/answers.ts";
import { createFrontDoorLink, createNonceBook, type FrontDoorLink, linkRecoveryQueries } from "../../../src/supervisor/frontdoor/link.ts";
import { FrontDoorUnknownError, recoveryPorts } from "../../../src/supervisor/frontdoor/recovery.ts";
import { digest, id, must, NOW, open, ready, tempPath } from "../../ledger/helpers.ts";

const POLICY = "policy-7";
const UNKNOWN: GenerationAuthorities = { stop: { known: false }, execution: { known: false } };
const flush = () => Bun.sleep(0);

interface Linked {
  link: FrontDoorLink;
  sent: Envelope[];
  front: KeyObject;
  supervisorKey: KeyObject;
}

// 장부를 답 포트로 쓰는 연결. theirs가 감독의 정책과 다르면 정책이 어긋난 연결이다.
async function linked(ledger: Ledger, theirs = POLICY): Promise<Linked> {
  const front = generateKeyPairSync("ed25519");
  const supervisor = generateKeyPairSync("ed25519");
  const sent: Envelope[] = [];
  const link = createFrontDoorLink({
    now: () => NOW,
    frontDoorKey: () => front.publicKey,
    seal: (input) => FRONTDOOR_CONTRACT.seal(input, supervisor.privateKey),
    random: { bytes: (length) => new Uint8Array(randomBytes(length)) },
    policyRevision: POLICY,
    authority: () => ({ intakeOpen: false, generations: UNKNOWN }),
    nonces: createNonceBook(() => NOW),
    send: (envelope) => {
      sent.push(envelope);
    },
    setTimer: () => () => {},
    answers: ledgerAnswers(ledger),
    effects: { apply: () => Promise.reject(new Error("no_effects")) },
    replyWaitMs: 5_000,
  });
  const shook = await link.receive(fromFrontDoor(front.privateKey, "handshake", { policy_revision: theirs }));
  expect(shook.kind).toBe("handshake");
  return { link, sent, front: front.privateKey, supervisorKey: supervisor.publicKey };
}

function fromFrontDoor(key: KeyObject, action: string, body: unknown): Envelope {
  return FRONTDOOR_CONTRACT.seal({ sender: "front-door", recipient: "supervisor", action, request_id: id(), issued_at: NOW - 1_000, nonce: randomBytes(16).toString("hex"), body }, key);
}

// 현관 쪽에서 감독의 답을 검증하는 문맥. 기다리는 요청은 현관이 보낸 조회 하나다.
function onFrontDoor(h: Linked, handshake: HandshakeState, requestId: string, awaited: { action: string; job: JobRef | null }): VerifyContext {
  return {
    now: NOW,
    expectedRecipient: "front-door",
    publicKeyFor: (sender) => (sender === "supervisor" ? h.supervisorKey : undefined),
    handshake,
    intakeOpen: true,
    generations: UNKNOWN,
    awaiting: (requestId_) => (requestId_ === requestId ? awaited : undefined),
    nonces: createNonceBook(() => NOW),
  };
}

// 현관이 job_lookup을 보내고, 감독의 답이 계약을 지나면 그 상태를 돌려준다.
async function ask(h: Linked, job: JobRef, handshake: HandshakeState = "agreed"): Promise<JobStatus> {
  const lookup = fromFrontDoor(h.front, "job_lookup", job);
  expect(await h.link.receive(lookup)).toEqual({ kind: "replied", action: "job_lookup", sent: true });
  const reply = h.sent.at(-1)!;
  expect(reply.header.action).toBe("job_status");
  const verified = await FRONTDOOR_CONTRACT.verify(reply, onFrontDoor(h, handshake, lookup.header.request_id, { action: "job_lookup", job }));
  if (!verified.ok) throw new Error(`현관이 답을 거절: ${verified.reason}`);
  const body = verified.body as { in_reply_to: string; status: JobStatus } & JobRef;
  expect({ job_id: body.job_id, action: body.action, request_digest: body.request_digest, in_reply_to: body.in_reply_to }).toEqual({ ...job, in_reply_to: lookup.header.request_id });
  return body.status;
}

test("현관의 job_lookup: 확정은 기록한 결과, pending은 pending, 모르는 ID·다른 digest·다른 동작은 unknown이다(confirmed·pending으로 짓지 않는다)", async () => {
  const ledger = open(tempPath());
  const release = { sender: "front-door", jobId: id(), action: "release_prepare", requestDigest: digest("release_prepare"), now: NOW };
  must(ledger.recordFrontDoorJob(release));
  must(ledger.settleFrontDoorJob({ ...release, outcome: "prepared", executionGeneration: 3, now: NOW + 1 }));
  const input = { sender: "front-door", jobId: id(), action: "input_submit", requestDigest: digest("input_submit"), now: NOW };
  must(ledger.recordFrontDoorJob(input));
  const h = await linked(ledger);
  const ref = (j: typeof release): JobRef => ({ job_id: j.jobId, action: j.action, request_digest: j.requestDigest });

  expect(await ask(h, ref(release))).toEqual({ state: "confirmed", result: { outcome: "prepared", execution_generation: 3 } });
  expect(await ask(h, ref(input))).toEqual({ state: "pending" });
  expect(await ask(h, { ...ref(release), request_digest: digest("other body") })).toEqual({ state: "unknown" });
  expect(await ask(h, { ...ref(input), request_digest: digest("other body") })).toEqual({ state: "unknown" });
  expect(await ask(h, { ...ref(release), action: "release_commit" })).toEqual({ state: "unknown" });
  expect(await ask(h, { job_id: id(), action: "stop_commit", request_digest: digest("never") })).toEqual({ state: "unknown" });
});

test("정책이 어긋난 연결에서도 job_lookup에 답한다(이미 보낸 작업의 결과는 뜻이 고정된 사실)", async () => {
  const ledger = open(tempPath());
  const stop = { sender: "front-door", jobId: id(), action: "stop_commit", requestDigest: digest("stop_commit"), now: NOW };
  must(ledger.recordFrontDoorJob(stop));
  must(ledger.settleFrontDoorJob({ ...stop, outcome: "stopped", executionGeneration: null, now: NOW + 1 }));
  const h = await linked(ledger, "policy-8");
  expect(await ask(h, { job_id: stop.jobId, action: "stop_commit", request_digest: stop.requestDigest }, "policy_mismatch")).toEqual({ state: "confirmed", result: { outcome: "stopped" } });
});

test("장부를 읽지 못하면 job_lookup에는 unknown으로 답하고, 실행 세대 조회에는 답하지 않는다", async () => {
  const ledger = open(tempPath());
  const stop = { sender: "front-door", jobId: id(), action: "stop_prepare", requestDigest: digest("stop_prepare"), now: NOW };
  must(ledger.recordFrontDoorJob(stop));
  const h = await linked(ledger);
  ledger.close();
  expect(await ask(h, { job_id: stop.jobId, action: "stop_prepare", request_digest: stop.requestDigest })).toEqual({ state: "unknown" });
  const before = h.sent.length;
  expect(await h.link.receive(fromFrontDoor(h.front, "execution_generation_lookup", {}))).toEqual({ kind: "replied", action: "execution_generation_lookup", sent: false });
  expect(h.sent.length).toBe(before);
});

test("execution_generation_lookup: 장부의 run_epoch로 답하고, 현관이 그 답을 계약대로 받아 실행 세대로 삼는다", async () => {
  const ledger = ready(open(tempPath()));
  const epoch = ledger.runEpoch();
  expect(epoch).toMatchObject({ known: true });
  const h = await linked(ledger);
  const lookup = fromFrontDoor(h.front, "execution_generation_lookup", {});
  expect(await h.link.receive(lookup)).toEqual({ kind: "replied", action: "execution_generation_lookup", sent: true });
  const reply = h.sent.at(-1)!;
  expect(reply.header.action).toBe("execution_generation_reply");
  const verified = await FRONTDOOR_CONTRACT.verify(reply, onFrontDoor(h, "agreed", lookup.header.request_id, { action: "execution_generation_lookup", job: null }));
  expect(verified.ok).toBe(true);
  const generation = (verified as { body: { generation: number } }).body.generation;
  expect(generation).toBe((epoch as { value: number }).value);
  expect(adoptExecutionGeneration({ known: false }, { answered: true, generation })).toEqual({ authority: { known: true, current: generation, prepared: null }, regressed: false });
});

// ---- 복원 4단계의 게시 조회 ----

// 게시 연결과 그 원 요청(감독이 낸 publication_candidate)을 적은 장부.
function publishedLedger() {
  const ledger = ready(open(tempPath()));
  const jobId = id();
  const requestDigest = digest("publication_candidate body");
  must(ledger.recordPublication({ frontJobId: jobId, candidateDigest: digest("candidate bytes"), runId: null, now: NOW }));
  must(ledger.recordFrontDoorSentJob({ recipient: "front-door", jobId, action: "publication_candidate", requestDigest, now: NOW }));
  return { ledger, job: { job_id: jobId, action: "publication_candidate", request_digest: requestDigest } satisfies JobRef };
}

test("게시 조회: 장부에 적힌 원 요청 digest로 job_lookup을 내고, 현관의 확정(posted·not_posted)과 대기만 포트의 답이다", async () => {
  for (const [status, expected] of [
    [{ state: "confirmed", result: { outcome: "posted", pr_number: 12 } }, { kind: "confirmed", outcome: "posted" }],
    [{ state: "confirmed", result: { outcome: "not_posted" } }, { kind: "confirmed", outcome: "not_posted" }],
    [{ state: "pending" }, { kind: "pending" }],
  ] as const) {
    const { ledger, job } = publishedLedger();
    const h = await linked(ledger);
    const ports = recoveryPorts(linkRecoveryQueries(() => h.link, ledgerPublicationRequests(ledger)));
    const asked = ports.publications.lookup(job.job_id);
    await flush();
    const lookup = h.sent.at(-1)!;
    expect(lookup.header.action).toBe("job_lookup");
    expect(lookup.body).toEqual(job);
    expect(await h.link.receive(fromFrontDoor(h.front, "job_status", { in_reply_to: lookup.header.request_id, ...job, status }))).toEqual({ kind: "answered", action: "job_status" });
    expect(await asked).toEqual(expected);
  }
});

test("게시 조회: 현관의 unknown은 모름이고(not_posted가 아님), 원 요청이 없거나 게시 후보가 아니거나 ID 꼴이 다르면 묻지 않고 모름이다", async () => {
  const { ledger, job } = publishedLedger();
  const h = await linked(ledger);
  const ports = recoveryPorts(linkRecoveryQueries(() => h.link, ledgerPublicationRequests(ledger)));
  const asked = ports.publications.lookup(job.job_id).catch((e: unknown) => e);
  await flush();
  const lookup = h.sent.at(-1)!;
  await h.link.receive(fromFrontDoor(h.front, "job_status", { in_reply_to: lookup.header.request_id, ...job, status: { state: "unknown" } }));
  const unknown = await asked;
  expect(unknown).toBeInstanceOf(FrontDoorUnknownError);
  expect((unknown as FrontDoorUnknownError).reason).toBe("no_response");

  const replyJob = id();
  must(ledger.recordFrontDoorSentJob({ recipient: "front-door", jobId: replyJob, action: "reply_candidate", requestDigest: digest("reply"), now: NOW }));
  const sentBefore = h.sent.length;
  for (const frontJobId of [id(), replyJob, "front-job-not-a-uuid"]) {
    const error = await ports.publications.lookup(frontJobId).catch((e: unknown) => e);
    expect([frontJobId, (error as FrontDoorUnknownError).reason]).toEqual([frontJobId, "no_response"]);
  }
  expect(h.sent.length).toBe(sentBefore);
});
