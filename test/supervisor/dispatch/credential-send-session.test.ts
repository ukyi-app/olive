// 세션 시작의 자격 값 보내기(credential-send.ts, D-95). 실제 임시 장부에 세션 박자(session-loop.ts)로 세션을 시작하고,
// 세션 실행기 연결은 서버의 쓰기 면을 흉내 낸 가짜로 둔다. 기대값은 D-95(같은 상호 TLS 연결에 값만 담는 틀, 지문 대조),
// 장부의 세션 시작 답(ledger.md "세션 시작"의 credential), credential-send.md의 보장 넷에서 정한다.
import { expect, test } from "bun:test";
import { createHash, generateKeyPairSync, getRandomValues } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { type Envelope, parsePrincipal, sealEnvelope } from "../../../src/contract/v1/index.ts";
import type { Ledger } from "../../../src/ledger/index.ts";
import type { CredentialFiles, CredentialRefPolicy } from "../../../src/supervisor/accounts/credential-ref.ts";
import { createSessionCredentialGate } from "../../../src/supervisor/accounts/select.ts";
import { type CredentialSendNote, createCredentialSender } from "../../../src/supervisor/dispatch/credential-send.ts";
import type { ForwardInput, ReceiptOutcome } from "../../../src/supervisor/dispatch/receipts.ts";
import { type SessionLoopPolicy, type SessionLoopPorts, sessionTick } from "../../../src/supervisor/dispatch/session-loop.ts";
import type { SendEnd, WriteFrameOptions, WriteFrameResult } from "../../../src/supervisor/transport/server.ts";
import { createMixedFrameDecoder } from "../../../src/transport/framing.ts";
import { digest, id, must, NOW, open, ready, ruleCheckInput, SESSION_EXECUTOR, tempPath, worker } from "../../ledger/helpers.ts";

// 값의 표본. 이름·사유·UUID·지문 어디에도 나올 수 없는 꼴이다. 새는지는 불리언으로만 단언한다(실패 진단문에 표본이 실리지 않게).
const SAMPLE = "SESS-QV7M-K2XR-P9WD-H4TB";
const sampleBytes = () => new TextEncoder().encode(SAMPLE);
const DIGEST = createHash("sha256").update(sampleBytes()).digest("hex");
const CREDENTIAL = { account: "acct-a", method: "subscription", revision: "cred-3", digest: DIGEST };
const keys = generateKeyPairSync("ed25519");
const SESSION_POLICY: SessionLoopPolicy = { executorId: SESSION_EXECUTOR, account: { account: "acct-a", method: "subscription" }, policyRevision: "policy-1", deadlineMs: 600_000 };
const FILE_POLICY: CredentialRefPolicy = { dir: "/accounts", keys: { subscription: "CLAUDE_CODE_OAUTH_TOKEN" }, maxBytes: 16_384, revisionOf: () => "cred-3" };

const leaks = (value: unknown): boolean => {
  const text =
    JSON.stringify(value, (_key, v: unknown) => (ArrayBuffer.isView(v) ? Array.from(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) : v)) ?? "";
  return text.includes(SAMPLE) || text.includes(Buffer.from(SAMPLE).toString("hex")) || text.includes(Buffer.from(SAMPLE).toString("base64"));
};

interface Handed {
  readonly connection: number;
  readonly principal: string;
  readonly frame: Uint8Array;
  readonly copy: Uint8Array;
  readonly settled: (end: SendEnd) => void;
}

// locks가 참이면 계정을 고르는 감독의 확인(select.ts의 createSessionCredentialGate)을 함께 넘긴다.
function world(locks = false) {
  const path = tempPath();
  const ledger: Ledger = ready(open(path, { clock: () => NOW }));
  const sent: Envelope[] = [];
  const ports: SessionLoopPorts = {
    ledger,
    intake: { intakeOpen: () => ledger.intakeOpen(), stopGeneration: () => 0 },
    connections: {
      candidates: () => ({
        known: true,
        value: [{ connection: 1, target: "session", principal: parsePrincipal(SESSION_EXECUTOR)!, keyId: "k", hello: { profile_revision: "profile-1", policy_revision: "policy-1" } }],
      }),
    },
    credentials: { reference: async () => ({ known: true, credential: CREDENTIAL }) },
    random: { bytes: (n) => getRandomValues(new Uint8Array(n)) },
    signer: { seal: (input) => sealEnvelope(input, keys.privateKey) },
    sink: { send: async (envelope) => (sent.push(envelope), "sent") },
    unsettled: () => [],
  };

  // 계정 파일: 읽을 때마다 새 버퍼를 빌려주고 남긴다(0으로 채워졌는지 본다). hold면 release까지 붙든다.
  const lent: Uint8Array[] = [];
  let reads = 0;
  let gate: Promise<void> | null = null;
  const files: CredentialFiles = {
    async read() {
      reads += 1;
      if (gate) await gate;
      const bytes = sampleBytes();
      lent.push(bytes);
      return { kind: "bytes", bytes };
    },
  };

  // 세션 실행기 연결 하나(연결 1)를 인정하는 서버의 쓰기 면: 인정 → lastCheck → 넘김.
  const handed: Handed[] = [];
  const refusals: string[] = [];
  const server = {
    writeFrame(connection: number, principal: string, frame: Uint8Array, options: WriteFrameOptions): WriteFrameResult {
      if (principal !== SESSION_EXECUTOR || connection !== 1) return { kind: "not_written", reason: "not_recognized" };
      const verdict = options.lastCheck();
      if (verdict !== null) {
        refusals.push(verdict);
        return { kind: "not_written", reason: "refused", refusal: verdict };
      }
      handed.push({ connection, principal, frame, copy: frame.slice(), settled: options.settled });
      return { kind: "written" };
    },
  };
  const notes: CredentialSendNote[] = [];
  const sender = createCredentialSender({
    server,
    ledger,
    gate: { stopGeneration: () => 0, intakeOpen: () => ledger.intakeOpen() },
    clock: { now: () => NOW },
    files,
    policy: FILE_POLICY,
    ...(locks ? { sessionAccount: createSessionCredentialGate(ledger) } : {}),
    observe: (note) => notes.push(note),
  });
  return {
    path,
    ledger,
    sent,
    lent,
    handed,
    refusals,
    notes,
    sender,
    reads: () => reads,
    start: () => sessionTick(ports, SESSION_POLICY, NOW),
    hold() {
      let release!: () => void;
      gate = new Promise<void>((resolve) => (release = resolve));
      return () => {
        gate = null;
        release();
      };
    },
  };
}
type World = ReturnType<typeof world>;

// 첫 세션을 규칙 확인으로 시작하고, 내보낸 session_start에서 실행 ID와 요청 ID를 꺼낸다.
async function startedSession(w: World) {
  const marker = digest(`marker:${id()}`);
  must(w.ledger.applyRuleCheck(ruleCheckInput(marker, id()), { sender: SESSION_EXECUTOR }));
  expect(await w.start()).toMatchObject({ kind: "started", start: { kind: "sent" } });
  const envelope = w.sent.at(-1)!;
  const body = envelope.body as { run_id: string; credential: { digest: string } };
  return { runId: body.run_id, requestId: envelope.header.request_id as string, runGeneration: envelope.header.run_generation as number, bodyDigest: body.credential.digest };
}

// 세션 실행기의 접수 영수증을 장부에 적고, 답 줄이 송신기에 넘기는 forward·결과의 꼴로 돌려준다.
// record: 장부에 적는가(기본은 실행·지시를 바꾸지 않은 정상 영수증일 때만).
function accepted(w: World, s: { runId: string; requestId: string; runGeneration: number }, over: { instruction?: string; sender?: string; runId?: string; record?: boolean } = {}) {
  const receiptId = id();
  const instruction = over.instruction ?? "session_start";
  const sender = over.sender ?? SESSION_EXECUTOR;
  const runId = over.runId ?? s.runId;
  if (over.record ?? (over.runId === undefined && over.instruction === undefined)) {
    must(w.ledger.applyReceipt({ action: "receipt_accepted", instruction: "session_start", receiptId, runId, instructionRequestId: s.requestId, bodyDigest: digest(`acc:${receiptId}`), now: NOW }, { sender, runGeneration: s.runGeneration }));
  }
  const action = "receipt_accepted";
  const body = { receipt_id: receiptId, run_id: runId, instruction_request_id: s.requestId, instruction };
  const forward = { connection: 1, verified: { ok: true, action, header: { action, sender, recipient: "supervisor" }, body, sender, recipient: "supervisor" } } as unknown as ForwardInput["forward"];
  const outcome = { outcome: "ack", action, id: receiptId, delivery: "new", ack: {} } as unknown as ReceiptOutcome;
  return [forward, outcome] as const;
}

function decode(bytes: Uint8Array) {
  const step = createMixedFrameDecoder().push(bytes);
  expect(step.rejected).toBeNull();
  expect(step.frames.length).toBe(1);
  const frame = step.frames[0]!;
  if (frame.kind !== "credential") throw new Error("값 틀이 아니다");
  return frame.credential;
}

test("세션 시작의 접수 영수증 뒤 같은 연결로 값 틀 하나를 넘기고, 세션 실행기 쪽 디코더가 시작 봉투의 지문과 같은 값을 받는다", async () => {
  const w = world();
  const s = await startedSession(w);
  // 봉투의 자격은 참조뿐이고 그 지문은 startSession 성공 답의 credential(접수 때 적은 참조)이다.
  expect(s.bodyDigest).toBe(DIGEST);
  expect(leaks(w.sent)).toBe(false);
  const receipt = accepted(w, s);
  expect(await w.sender.onReceipt(...receipt)).toEqual({ kind: "written", connection: 1, runId: s.runId });
  expect(w.handed.map((h) => [h.connection, h.principal])).toEqual([[1, SESSION_EXECUTOR]]);
  const got = decode(w.handed[0]!.copy);
  expect([got.runId, got.digest, new TextDecoder().decode(got.value) === SAMPLE]).toEqual([s.runId, DIGEST, true]);
  // 같은 연결의 같은 영수증이 다시 와도(재전송) 다시 읽지 않는다.
  expect(await w.sender.onReceipt(...receipt)).toEqual({ kind: "already_sent", connection: 1, runId: s.runId });
  expect(w.reads()).toBe(1);
  // 넘긴 틀의 끝을 알리면 값과 틀을 0으로 채운다.
  w.handed[0]!.settled("flushed");
  expect([w.lent.every((b) => b.every((x) => x === 0)), w.handed[0]!.frame.every((x) => x === 0)]).toEqual([true, true]);
});

test("값은 결과·기록·장부·내보낸 봉투에 남지 않는다", async () => {
  const w = world();
  const s = await startedSession(w);
  const result = await w.sender.onReceipt(...accepted(w, s));
  w.handed[0]!.settled("flushed");
  expect(leaks({ result, notes: w.notes, sent: w.sent })).toBe(false);
  expect(w.notes.map((n) => n.kind)).toEqual(["attempt", "wiped"]);
  w.ledger.close();
  const stored = [w.path, `${w.path}-wal`].filter((p) => existsSync(p)).map((p) => readFileSync(p));
  expect(stored.length).toBeGreaterThan(0);
  expect(stored.some((bytes) => bytes.includes(Buffer.from(SAMPLE)) || bytes.includes(Buffer.from(SAMPLE).toString("hex")))).toBe(false);
});

test("지시와 실행 종류가 짝이 아니면 계정 파일을 읽지 않는다: session_start는 세션 실행에만, task_start는 작업자 실행에만", async () => {
  const w = world();
  const s = await startedSession(w);
  const workerRun = must(w.ledger.admitRun(worker())).run;
  // session_start를 접수했다는데 실행 줄은 작업자 실행이다.
  expect(await w.sender.onReceipt(...accepted(w, s, { runId: workerRun.runId, sender: workerRun.executorId }))).toEqual({ kind: "blocked", connection: 1, runId: workerRun.runId, reason: "not_session" });
  // task_start를 접수했다는데 실행 줄은 세션 실행이다.
  expect(await w.sender.onReceipt(...accepted(w, s, { instruction: "task_start" }))).toEqual({ kind: "blocked", connection: 1, runId: s.runId, reason: "not_worker" });
  // 시작이 아닌 지시의 접수(세션 정지)는 대상이 아니다.
  expect(await w.sender.onReceipt(...accepted(w, s, { instruction: "session_stop" }))).toEqual({ kind: "ignored", reason: "not_task_start" });
  expect([w.reads(), w.handed.length]).toEqual([0, 0]);
});

test("장부가 접수를 받지 않은 세션 실행에는 보내지 않는다(not_accepted)", async () => {
  const w = world();
  const s = await startedSession(w);
  // 영수증을 장부에 적지 않고 송신기에만 넘긴다(답 줄은 장부가 받은 영수증만 넘기므로 계약 밖의 입력이다).
  const receipt = accepted(w, s, { record: false });
  expect(await w.sender.onReceipt(...receipt)).toEqual({ kind: "blocked", connection: 1, runId: s.runId, reason: "not_accepted" });
  expect(w.reads()).toBe(0);
});

test("계정 파일을 읽는 동안 세션 정지가 적히면 쓰기 앞에서 막고(not_preparing) 값을 0으로 채운다", async () => {
  const w = world();
  const s = await startedSession(w);
  const release = w.hold();
  const pending = w.sender.onReceipt(...accepted(w, s));
  must(w.ledger.recordStopInstruction({ runId: s.runId, requestId: id(), action: "session_stop", stopGeneration: 0, now: NOW, reason: "session_broken" }));
  release();
  expect(await pending).toEqual({ kind: "not_written", connection: 1, runId: s.runId, reason: "refused", refusal: "not_preparing" });
  expect([w.refusals, w.handed.length, w.lent.every((b) => b.every((x) => x === 0))]).toEqual([["not_preparing"], 0, true]);
});

// 시작을 지시한 뒤 같은 계정의 다른 실행이 로그인에 실패해 계정이 잠겼다.
function lock(w: World, account = "acct-a") {
  const { run } = must(w.ledger.admitRun(worker({ credential: { ...CREDENTIAL, account } })));
  must(w.ledger.recordAccountFailure({ runId: run.runId, cause: "subscription_auth_failed", block: { state: "locked" }, failedAt: NOW, now: NOW }));
}

test("계정을 고르는 감독: 시작을 지시한 뒤 그 계정이 잠겼거나 상태를 읽지 못하면 값을 보내지 않는다. 다른 계정의 잠금은 막지 않고, 고르지 않는 감독은 보지 않는다", async () => {
  const before = world(true);
  const s = await startedSession(before);
  lock(before);
  expect(await before.sender.onReceipt(...accepted(before, s))).toEqual({ kind: "blocked", connection: 1, runId: s.runId, reason: "account_locked" });
  expect([before.reads(), before.handed.length]).toEqual([0, 0]);

  const during = world(true);
  const d = await startedSession(during);
  const release = during.hold();
  const pending = during.sender.onReceipt(...accepted(during, d));
  lock(during);
  release();
  expect(await pending).toEqual({ kind: "not_written", connection: 1, runId: d.runId, reason: "refused", refusal: "account_locked" });
  expect([during.handed.length, during.lent.every((b) => b.every((x) => x === 0))]).toEqual([0, true]);

  for (const peek of [() => ({ known: false, reason: "corrupt" }) as never, () => { throw new Error("secret-looking text"); }]) {
    const unread = world(true);
    const u = await startedSession(unread);
    unread.ledger.peekAccounts = peek;
    expect(await unread.sender.onReceipt(...accepted(unread, u))).toEqual({ kind: "blocked", connection: 1, runId: u.runId, reason: "account_unread" });
  }

  for (const [locks, account] of [[true, "acct-b"], [false, "acct-a"]] as const) {
    const w = world(locks);
    const o = await startedSession(w);
    lock(w, account);
    expect(await w.sender.onReceipt(...accepted(w, o))).toEqual({ kind: "written", connection: 1, runId: o.runId });
  }
});
