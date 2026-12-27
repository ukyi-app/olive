// 시험 고정 답의 루프백 통합(D-233): 조립(boot.ts)을 실제 연결 서버·실제 현관 수신·실제 임시 장부·실제 결과 보관 폴더로 띄우고, 루프백의
// 실제 상호 TLS로 가짜 현관이 붙는다. 가짜 현관은 계약의 공개 면(FRONTDOOR_CONTRACT.seal, 바이트 틀, assembleCandidate)만 쓴다.
// 새 admin 입력 하나 → 바로 답 queued → 링크 밖 처리 루프의 고정 답 하나 → 현관의 후보 조회로 같은 37바이트 조립을 보고, 같은 입력의
// 재전달·다른 출처·재시작(같은 job_id로만 묻고 다시 냄)·시험 허용을 끈 재시작(새 시험 출력 0)에서 파일·낸 출력·싣기 수를 대조한다.
// 쓸 계정이 없는 동안의 고정 안내도 같은 조립으로 본다(맨 아래).
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, type KeyObject, randomBytes, randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import * as tls from "node:tls";
import { sealEnvelope } from "../../../src/contract/v1/index.ts";
import { assembleCandidate, type CandidateChunkReply, type Envelope, FRONTDOOR_CONTRACT } from "../../../src/contract/v2/index.ts";
import { openLedger } from "../../../src/ledger/index.ts";
import { liveFrontDoorFrom } from "../../../src/main/supervisor.ts";
import { frontDoorOriginOf } from "../../../src/supervisor/frontdoor/effects.ts";
import { bootSupervisor, type LogFields, SUPERVISOR_EXIT, type SupervisorDeps, type SupervisorSettings } from "../../../src/supervisor/runtime/boot.ts";
import { createFileResultBackend } from "../../../src/supervisor/scheduler/result-store-file.ts";
import { startConnectionServer } from "../../../src/supervisor/transport/server.ts";
import { createFrameDecoder, encodeFrame } from "../../../src/transport/framing.ts";
import { createTlsClient } from "../../../src/transport/tls-client.ts";
import { makePki, SUPERVISOR_DNS, SUPERVISOR_URI } from "../../transport/certs.ts";
import { digest, id, must, ready, worker } from "../../ledger/helpers.ts";
import { baseSettings, type Captured, capturingMakers, executorKey, FILES, installedLedger, loopbackTime, registryDoc, resultDir, SESSION_TARGET } from "./boot-world.ts";

const HOST = "127.0.0.1";
const NAMESPACE = "olive-frontdoor";
const FRONT_DOOR_URI = `spiffe://olive.internal/ns/${NAMESPACE}/front-door`;
const POLICY = "policy-1";
// §B-F04 벡터: {"v":1,"text":"시험 답입니다."}.
const REPLY_BYTES = new TextEncoder().encode('{"v":1,"text":"시험 답입니다."}');
const REPLY_DIGEST = "1a5130123f736fbf77379b0c3599508b10336200b22e75ba9c0cada5cb7e8319";
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

function queue<T>() {
  const seen: T[] = [];
  const waiting: { match: (value: T) => boolean; done: (value: T) => void }[] = [];
  return {
    push(value: T) {
      seen.push(value);
      for (const w of waiting.splice(0)) {
        if (w.match(value)) w.done(value);
        else waiting.push(w);
      }
    },
    next(match: (value: T) => boolean, what: string, ms = 8_000): Promise<T> {
      const found = seen.find(match);
      if (found !== undefined) return Promise.resolve(found);
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`기다리던 ${what}이(가) 오지 않았다`)), ms);
        waiting.push({
          match,
          done: (value) => {
            clearTimeout(timer);
            resolve(value);
          },
        });
      });
    },
    all: () => [...seen],
  };
}

const pem = {
  pub: (p: { publicKey: KeyObject }) => p.publicKey.export({ type: "spki", format: "pem" }).toString(),
  priv: (p: { privateKey: KeyObject }) => p.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
};

// 한 시험의 고정 재료: 인증서·키·장부·결과 폴더. 재시작은 같은 재료로 다시 띄운다.
function world() {
  const pki = makePki();
  const supervisorLeaf = pki.supervisor();
  const frontLeaf = pki.executor({ subject: "front-door", uris: [FRONT_DOOR_URI] });
  const v1 = generateKeyPairSync("ed25519");
  const v2 = generateKeyPairSync("ed25519");
  const front = generateKeyPairSync("ed25519");
  const { path } = installedLedger();
  const results = resultDir();
  return { pki, supervisorLeaf, frontLeaf, v1, v2, front, path, results };
}

type World = ReturnType<typeof world>;

// 감독 하나를 띄우고 가짜 현관이 붙어 인사·복원(정지 기록 세대 3)까지 마친다.
async function session(w: World, testReply: boolean, over: { settings?: Partial<SupervisorSettings>; files?: [string, Uint8Array][]; bodyKey?: KeyObject; deps?: (deps: SupervisorDeps) => SupervisorDeps } = {}) {
  const keyFiles = new Map([
    ["/k/front-door.pub", pem.pub(w.front)],
    ["/k/supervisor-v2.key", pem.priv(w.v2)],
  ]);
  const loaded = await liveFrontDoorFrom({ namespace: NAMESPACE, keyFiles: { frontDoorKey: "/k/front-door.pub", seal: "/k/supervisor-v2.key" } }, async (p) => {
    const text = keyFiles.get(p);
    if (text === undefined) throw new Error("ENOENT");
    return new TextEncoder().encode(text);
  });
  if (!loaded.ok) throw new Error(`${loaded.name} ${loaded.reason}`);
  const files = new Map<string, Uint8Array>([
    [FILES.certificate, new TextEncoder().encode(w.supervisorLeaf.pem)],
    [FILES.privateKey, new TextEncoder().encode(w.supervisorLeaf.keyPem)],
    [FILES.trustBundle, new TextEncoder().encode(w.pki.ca.pem)],
    [FILES.signingKey, new TextEncoder().encode(pem.priv(w.v1))],
    [FILES.registry, registryDoc()],
    ...(over.files ?? []),
  ]);
  const base = baseSettings(w.path, w.results, {
    otherPeers: ["front-door"],
    timing: { beatEveryMs: 20, beatWaitMs: 5_000, restoreStepWaitMs: 7_000, startupWaitMs: 10_000, stopWaitMs: 10_000 },
  });
  const settings = { ...base, assign: { ...base.assign, originOf: frontDoorOriginOf }, ...(testReply ? { testReply: true } : {}), ...over.settings };
  const log = queue<{ event: string; fields: LogFields }>();
  const captured: Captured = { pumps: 0, delivers: 0 };
  const time = loopbackTime();
  const given: SupervisorDeps = {
    readFile: async (file) => {
      const bytes = files.get(file);
      if (bytes === undefined) throw new Error("ENOENT");
      return bytes;
    },
    openLedger,
    createResultBackend: createFileResultBackend,
    startServer: startConnectionServer,
    credentialFiles: { read: async () => ({ kind: "missing" }) as never },
    frontDoor: loaded.front,
    wallNow: time.wall,
    monoNow: time.mono,
    setTimer: time.setTimer,
    random: time.random,
    log: (event, fields = {}) => log.push({ event, fields }),
    make: capturingMakers(captured, []),
  };
  const booted = await bootSupervisor(settings, over.deps?.(given) ?? given, new AbortController().signal);
  if (!booted.ok) throw new Error(`기동하지 못했다: ${booted.step} ${booted.reason}`);
  const running = booted.running;
  const ended: { code: number | null } = { code: null };
  void running.done.then((code) => (ended.code = code));
  const stop = async () => {
    if (ended.code === null) await running.stop();
  };
  cleanup.push(stop);
  const port = (await log.next((e) => e.event === "boot_step" && e.fields.step === "server", "서버 시작")).fields.port as number;

  const socket = tls.connect({ host: HOST, port, servername: SUPERVISOR_DNS, ca: w.pki.ca.pem, key: w.frontLeaf.keyPem, cert: w.frontLeaf.pem, minVersion: "TLSv1.3" });
  socket.on("error", () => {});
  cleanup.push(() => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    socket.once("secureConnect", () => resolve());
    socket.once("close", () => reject(new Error("TLS가 맺어지지 않았다")));
  });
  const decoder = createFrameDecoder();
  const received = queue<Envelope>();
  socket.on("data", (chunk: Buffer) => {
    for (const decoded of decoder.push(new Uint8Array(chunk)).envelopes) received.push(decoded.value as Envelope);
  });
  const put = (action: string, body: unknown): Envelope => {
    const envelope = FRONTDOOR_CONTRACT.seal(
      { sender: "front-door", recipient: "supervisor", action, request_id: randomUUID(), issued_at: Date.now() - 1_000, nonce: randomBytes(16).toString("hex"), body },
      w.front.privateKey,
    );
    const encoded = encodeFrame(new TextEncoder().encode(JSON.stringify(envelope)));
    if (!encoded.ok) throw new Error(encoded.reason);
    socket.write(encoded.frame);
    return envelope;
  };
  const statusOf = async (action: string, body: { readonly job_id: string } & Record<string, unknown>) => {
    const sent = put(action, body);
    const reply = await received.next(
      (e) => e.header.action === "job_status" && (e.body as { in_reply_to?: unknown }).in_reply_to === sent.header.request_id,
      `${action}의 job_status`,
    );
    return (reply.body as { status: unknown }).status;
  };
  // 감독이 실은 출력 효과(reply_candidate)에 바로 답(job_status)을 준다.
  const answerOutput = (env: Envelope, status: unknown) => {
    const body = env.body as { job_id: string };
    put("job_status", { in_reply_to: env.header.request_id, job_id: body.job_id, action: env.header.action, request_digest: env.header.body_digest, status });
  };

  put("handshake", { policy_revision: POLICY });
  await received.next((e) => e.header.action === "handshake_reply", "인사의 답");
  const lookup = await received.next((e) => e.header.action === "stop_record_lookup", "정지 기록 조회");
  put("stop_record", { in_reply_to: lookup.header.request_id, record: { state: "recorded", generation: 3, stopped: false } });
  const body = over.bodyKey === undefined ? null : (await log.next((e) => e.event === "restore_step" && e.fields.step === 1, "복원 1단계"), await attachBody(w, port, over.bodyKey));
  const step5 = await log.next((e) => e.event === "restore_step" && e.fields.step === 5, "복원 5단계");
  expect(step5.fields).toMatchObject({ intakeMayOpen: true });
  return { put, received, statusOf, answerOutput, log, stop, ended, running, body, shared: captured.shared! };
}

// 세션 실행기의 시험 클라이언트. 인사까지 마친다. 등록된 세션 실행기가 붙어야 감독이 복원을 마친다.
async function attachBody(w: World, port: number, key: KeyObject) {
  const leaf = w.pki.executor({ uris: [`spiffe://olive.internal/ns/${SESSION_TARGET.namespace}/executor/${SESSION_TARGET.target}`] });
  const client = createTlsClient({ address: HOST, port, supervisorDnsName: SUPERVISOR_DNS, supervisorUri: SUPERVISOR_URI, material: { certificatePem: leaf.pem, privateKeyPem: leaf.keyPem, trustBundlePem: w.pki.ca.pem }, now: Date.now });
  cleanup.push(() => client.close());
  const { socket } = await client.connect();
  socket.on("error", () => {});
  const decoder = createFrameDecoder();
  const envelopes = queue<{ header: { action: string } }>();
  socket.on("data", (chunk: Buffer) => {
    for (const decoded of decoder.push(new Uint8Array(chunk)).envelopes) envelopes.push(decoded.value as { header: { action: string } });
  });
  const put = (action: string, stopGeneration: number, body: unknown) => {
    const header = { sender: "executor/session/0/store-a", recipient: "supervisor", action, request_id: randomUUID(), stop_generation: stopGeneration, run_generation: 0, issued_at: Date.now(), nonce: randomBytes(16).toString("hex"), body };
    const encoded = encodeFrame(new TextEncoder().encode(JSON.stringify(sealEnvelope(header as never, key))));
    if (!encoded.ok) throw new Error(encoded.reason);
    socket.write(encoded.frame);
  };
  put("stop_sync_request", 0, { challenge: randomBytes(16).toString("hex") });
  await envelopes.next((e) => e.header.action === "stop_sync_reply", "정지 맞춤 답");
  put("hello", 3, { profile_revision: "profile-1", policy_revision: POLICY, runs: [], unacked_ids: [] });
  return { close: () => client.close() };
}

const adminInput = (source = "admin") => ({
  job_id: randomUUID(),
  stop_generation: 3,
  source,
  source_ref: { ref: `originals/${randomUUID()}`, digest: createHash("sha256").update(randomUUID()).digest("hex"), expires_at: Date.now() + 86_400_000 },
});

function counts(path: string) {
  const db = new Database(path, { readonly: true });
  try {
    return db
      .query(
        "SELECT (SELECT COUNT(*) FROM frontdoor_test_reply_marks) AS marks, (SELECT COUNT(*) FROM frontdoor_sent_outputs) AS outputs, (SELECT COUNT(*) FROM frontdoor_reply_candidates) AS replies",
      )
      .get() as { marks: number; outputs: number; replies: number };
  } finally {
    db.close();
  }
}

const filesIn = (dir: string) => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).length;
const outputsOf = (received: ReturnType<typeof queue<Envelope>>) => received.all().filter((e) => e.header.action === "reply_candidate");
const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("시험 고정 답은 실제 현관에서만 조립한다: 현관 없음·시험 대역에서 참이면 파일·장부를 열기 전에 설정 오류(91)이고 표식·루프를 만들지 않는다", async () => {
  const w = world();
  const opened: string[] = [];
  const absent = () => Promise.reject(new Error("front_door_absent"));
  for (const frontDoor of [
    { stopAuthority: { latestStop: absent }, publications: { lookup: absent }, peers: { contracts: absent } },
    { stopAuthority: { latestStop: absent }, publications: { lookup: absent }, peers: { contracts: absent }, testInput: () => ({}) as never },
  ]) {
    const deps = {
      readFile: async (p: string) => {
        opened.push(p);
        throw new Error("ENOENT");
      },
      openLedger: (p: string) => {
        opened.push(p);
        throw new Error("열면 안 된다");
      },
      createResultBackend: () => {
        throw new Error("만들면 안 된다");
      },
      startServer: async () => {
        throw new Error("서면 안 된다");
      },
      credentialFiles: { read: async () => ({ kind: "missing" }) as never },
      frontDoor,
      ...loopbackTime(),
      wallNow: Date.now,
      monoNow: () => performance.now(),
      log: () => {},
    } as unknown as SupervisorDeps;
    const result = await bootSupervisor({ ...baseSettings(w.path, w.results), testReply: true }, deps, new AbortController().signal);
    expect(result).toEqual({ ok: false, step: "config", code: SUPERVISOR_EXIT.config, reason: "testReply" });
  }
  expect(opened).toEqual([]);
});

test("새 admin 입력 하나 → 바로 답 queued → 링크 밖 처리 루프가 고정 답 하나 → 현관의 후보 조회로 37바이트 조립. 같은 입력 재전달·alert 입력은 새 출력 0", async () => {
  const w = world();
  const s = await session(w, true);
  const input = adminInput();
  // 수신 처리는 답 글을 기다리지 않는다: 입력의 바로 답이 그 입력의 답 글 출력보다 먼저 온다.
  expect(await s.statusOf("input_submit", input)).toEqual({ state: "confirmed", result: { outcome: "queued" } });
  const out = await s.received.next((e) => e.header.action === "reply_candidate", "고정 답 출력");
  const queuedAt = s.received.all().findIndex((e) => e.header.action === "job_status");
  expect(queuedAt).toBeLessThan(s.received.all().indexOf(out));
  expect(out.body).toMatchObject({ input_job_id: input.job_id, purpose: "answer", candidate_digest: REPLY_DIGEST, stop_generation: 3 });
  const outputJobId = (out.body as { job_id: string }).job_id;
  s.answerOutput(out, { state: "pending" });
  // 처리 루프가 링크 밖에 있어 현관의 바로 답이 곧 처리된다(수신이 막히면 링크의 답 기다림 2초를 넘겨 시간 초과다).
  const noted = await s.log.next((e) => e.event === "test_reply" && e.fields.kind === "called", "고정 답의 결과", 1_500);
  expect(noted.fields).toEqual({ kind: "called", outcome: "answered", reason: "pending" });

  // 현관의 후보 조회: 작업자 보고 없이 같은 바이트를 조립한다.
  const ask = s.put("candidate_fetch", { candidate_digest: REPLY_DIGEST, offset: 0 });
  const chunk = await s.received.next((e) => e.header.action === "candidate_chunk" && (e.body as { in_reply_to?: unknown }).in_reply_to === ask.header.request_id, "후보 조각");
  const assembled = assembleCandidate(REPLY_DIGEST, [{ answered: true, reply: chunk.body as CandidateChunkReply }]);
  expect(assembled.kind).toBe("complete");
  if (assembled.kind === "complete") {
    expect(assembled.bytes.length).toBe(37);
    expect([...assembled.bytes]).toEqual([...REPLY_BYTES]);
  }

  // 같은 입력의 재전달과 alert 입력: queued로 답하지만 새 출력 작업은 없다.
  expect(await s.statusOf("input_submit", input)).toEqual({ state: "confirmed", result: { outcome: "queued" } });
  expect(await s.statusOf("input_submit", adminInput("alert"))).toEqual({ state: "confirmed", result: { outcome: "queued" } });
  // 현관이 아직 확정하지 않은(pending) 출력은 다음 바퀴에 같은 job_id로만 묻는다.
  const asked = await s.received.next((e) => e.header.action === "job_lookup", "같은 작업 조회");
  expect((asked.body as { job_id: string }).job_id).toBe(outputJobId);
  s.put("job_status", { in_reply_to: asked.header.request_id, job_id: outputJobId, action: "reply_candidate", request_digest: (asked.body as { request_digest: string }).request_digest, status: { state: "confirmed", result: { outcome: "posted" } } });
  await settle(300);
  expect(new Set(outputsOf(s.received).map((e) => (e.body as { job_id: string }).job_id))).toEqual(new Set([outputJobId]));
  expect(outputsOf(s.received).length).toBe(1);
  await s.stop();
  expect(counts(w.path)).toEqual({ marks: 1, outputs: 1, replies: 1 });
  expect(filesIn(w.results)).toBe(1);
  expect(s.log.all().filter((e) => e.event === "fatal")).toEqual([]);
}, 30_000);

test("재시작: 열린 표식은 같은 job_id로만 다시 묻고 현관이 모르면 같은 본문을 다시 싣는다. 시험 허용을 끈 재시작은 새 입력에도 시험 출력 0", async () => {
  const w = world();
  const first = await session(w, true);
  const input = adminInput();
  expect(await first.statusOf("input_submit", input)).toEqual({ state: "confirmed", result: { outcome: "queued" } });
  const out = await first.received.next((e) => e.header.action === "reply_candidate", "고정 답 출력");
  const outputJobId = (out.body as { job_id: string }).job_id;
  // 바로 답을 주지 않고 끝낸다(송신 뒤 중단).
  await first.stop();
  expect(counts(w.path)).toEqual({ marks: 1, outputs: 1, replies: 1 });

  const second = await session(w, true);
  const asked = await second.received.next((e) => e.header.action === "job_lookup", "재시작 뒤 같은 작업 조회");
  expect((asked.body as { job_id: string }).job_id).toBe(outputJobId);
  second.put("job_status", { in_reply_to: asked.header.request_id, job_id: outputJobId, action: "reply_candidate", request_digest: (asked.body as { request_digest: string }).request_digest, status: { state: "unknown" } });
  const again = await second.received.next((e) => e.header.action === "reply_candidate", "같은 본문 다시 싣기");
  expect(again.body).toEqual(out.body);
  expect(again.header.body_digest).toBe(out.header.body_digest);
  second.answerOutput(again, { state: "confirmed", result: { outcome: "posted" } });
  await settle(300);
  await second.stop();
  expect(counts(w.path)).toEqual({ marks: 1, outputs: 1, replies: 1 });
  expect(filesIn(w.results)).toBe(1);

  // 시험 허용을 끈 재시작: 남은 표식을 읽지 않고, 새 admin 입력에도 표식·출력·파일이 생기지 않는다.
  const third = await session(w, false);
  expect(await third.statusOf("input_submit", adminInput())).toEqual({ state: "confirmed", result: { outcome: "queued" } });
  await settle(500);
  expect(third.received.all().filter((e) => e.header.action === "reply_candidate" || e.header.action === "job_lookup")).toEqual([]);
  expect(third.log.all().filter((e) => e.event === "test_reply")).toEqual([]);
  await third.stop();
  expect(counts(w.path)).toEqual({ marks: 1, outputs: 1, replies: 1 });
  expect(filesIn(w.results)).toBe(1);
}, 60_000);

const HOUR = 3_600_000;
const ACCOUNTS = ["acct-a", "acct-b"] as const;
const DOC = {
  schema: "olive-account-registry/v1",
  creditsEnabled: false,
  accounts: ACCOUNTS.map((name) => ({ name, enabled: true, methods: ["subscription"] })),
  orders: { orchestrator: { subscriptions: ACCOUNTS }, diagnosis: { credits: [], subscriptions: ACCOUNTS } },
};
// 본체의 세션 실행기가 있는 감독. switching이면 본체의 계정을 고른다.
const withBody = (w: World, switching: boolean): Parameters<typeof session>[2] => {
  const base = baseSettings(w.path, w.results);
  const key = executorKey();
  return {
    bodyKey: key.privateKey,
    files: [
      [FILES.registry, registryDoc([{ publicKeyRaw: key.raw, slot: "session" }])],
      ["/m/account-registry.json", new TextEncoder().encode(JSON.stringify(DOC))],
    ],
    settings: {
      registry: { ...base.registry, targets: [...base.registry.targets, SESSION_TARGET] },
      credentials: { ...base.credentials, revisionOf: () => "rev-1" },
      assign: { ...base.assign, accounts: [{ account: "acct-a", method: "subscription" }], originOf: frontDoorOriginOf },
      accountRegistryFile: "/m/account-registry.json",
      accountRecord: true,
      ...(switching ? { accountSwitching: true } : {}),
    },
  };
};
// 감독이 뜨기 전의 장부에 두 계정의 한도를 적는다.
function limitBoth(path: string, at: number, recheckAt: number): void {
  const opened = openLedger(path, { clock: () => at, mode: "reopen" });
  if (!opened.ok) throw new Error(opened.reason);
  const ledger = ready(opened.ledger);
  for (const account of ACCOUNTS) {
    const { run } = must(ledger.admitRun(worker({ credential: { account, method: "subscription", revision: "rev-1", digest: digest("rev-1") }, now: at, deadlineAt: at + HOUR })));
    must(ledger.recordAccountFailure({ runId: run.runId, cause: "usage_limit_reached", block: { state: "limited", recheckAt }, failedAt: at, now: at }));
    must(ledger.recordStopInstruction({ runId: run.runId, requestId: id(), action: "task_cancel", stopGeneration: 0, now: at }));
  }
  ledger.close();
}
const pendingIn = (path: string) => {
  const opened = openLedger(path, { clock: Date.now, mode: "reopen" });
  if (!opened.ok) throw new Error(opened.reason);
  const read = opened.ledger.queueView();
  opened.ledger.close();
  if (!read.known) throw new Error(read.reason);
  return read.value.inputs.pending.map((row) => row.requestId);
};

test("쓸 계정이 없는 감독: 본체의 연결이 끊겨도 관리자의 말마다 안내가 하나 나가고 경보는 대기에 남는다. 다시 떠도 같은 작업만 묻는다. 계정을 고르지 않는 감독은 새 안내를 내지 않는다", async () => {
  const w = world();
  limitBoth(w.path, Date.now(), Date.now() + 90 * 60_000);
  const s = await session(w, false, withBody(w, true));
  s.body!.close();
  const [alert, word] = [adminInput("alert"), adminInput()];
  for (const input of [alert, word]) expect(await s.statusOf("input_submit", input)).toEqual({ state: "confirmed", result: { outcome: "queued" } });
  const out = await s.received.next((e) => e.header.action === "reply_candidate", "고정 안내");
  expect(out.body).toMatchObject({ input_job_id: word.job_id, purpose: "answer", stop_generation: 3 });
  const { candidate_digest: candidate, job_id: outputJobId } = out.body as { candidate_digest: string; job_id: string };
  const ask = s.put("candidate_fetch", { candidate_digest: candidate, offset: 0 });
  const chunk = await s.received.next((e) => e.header.action === "candidate_chunk" && (e.body as { in_reply_to?: unknown }).in_reply_to === ask.header.request_id, "후보 조각");
  const assembled = assembleCandidate(candidate, [{ answered: true, reply: chunk.body as CandidateChunkReply }]);
  expect(assembled.kind === "complete" ? (JSON.parse(new TextDecoder().decode(assembled.bytes)) as { text: string }).text : assembled.kind).toMatch(/^지금은 답할 수 없어요\. 모델 사용이 제한돼 있어요\. (\d+월 \d+일 )?\d\d:\d\d쯤 풀려요\. 이 말은 처리하지 않았으니 나중에 다시 보내 주세요\.$/);
  // 바로 답을 주지 않고 끝낸다.
  await settle(300);
  await s.stop();
  expect(outputsOf(s.received)).toHaveLength(1);
  expect(pendingIn(w.path)).toEqual([alert.job_id]);

  const again = await session(w, false, withBody(w, true));
  const asked = await again.received.next((e) => e.header.action === "job_lookup", "다시 뜬 뒤 같은 작업 조회");
  expect((asked.body as { job_id: string }).job_id).toBe(outputJobId);
  again.put("job_status", { in_reply_to: asked.header.request_id, job_id: outputJobId, action: "reply_candidate", request_digest: (asked.body as { request_digest: string }).request_digest, status: { state: "confirmed", result: { outcome: "posted" } } });
  const noted = await again.log.next((e) => e.event === "blocked_notice", "이어 묻기의 기록");
  expect(noted.fields).toEqual({ step: "resume", outcome: "answered", reason: "confirmed" });
  await settle(300);
  await again.stop();
  expect(outputsOf(again.received)).toEqual([]);

  // 계정을 고르지 않는 감독은 새 말을 대기에 두기만 하고, 이미 안내한 말은 되살리지 않는다. 현관이 확정했는지는 장부에 없어 한 번 다시 묻는다.
  const off = await session(w, false, withBody(w, false));
  const once = await off.received.next((e) => e.header.action === "job_lookup", "끈 감독의 같은 작업 조회");
  expect((once.body as { job_id: string }).job_id).toBe(outputJobId);
  off.put("job_status", { in_reply_to: once.header.request_id, job_id: outputJobId, action: "reply_candidate", request_digest: (once.body as { request_digest: string }).request_digest, status: { state: "confirmed", result: { outcome: "posted" } } });
  const later = adminInput();
  expect(await off.statusOf("input_submit", later)).toEqual({ state: "confirmed", result: { outcome: "queued" } });
  await settle(300);
  await off.stop();
  expect(off.received.all().filter((e) => e.header.action === "reply_candidate" || e.header.action === "job_lookup")).toEqual([once]);
  expect(off.log.all().filter((e) => e.event === "blocked_notice").map((e) => e.fields)).toEqual([{ step: "resume", outcome: "answered", reason: "confirmed" }]);
  expect([pendingIn(w.path), counts(w.path)]).toEqual([[alert.job_id, later.job_id], { marks: 0, outputs: 1, replies: 1 }]);
  for (const each of [s, again, off]) expect(each.log.all().filter((e) => e.event === "fatal" || e.event === "shutdown_incomplete")).toEqual([]);
}, 60_000);

test("안내를 등록하고 현관에 닿기 전에 끊긴 뒤 계정 바꾸기를 끄고 다시 떠도 그 안내는 같은 작업으로 나간다. 새 안내는 내지 않고, 열린 안내가 없으면 묻지도 적지도 않는다", async () => {
  const w = world();
  limitBoth(w.path, Date.now(), Date.now() + 90 * 60_000);
  const asks = (s: Awaited<ReturnType<typeof session>>) => s.received.all().filter((e) => e.header.action === "reply_candidate" || e.header.action === "job_lookup").map((e) => e.header.action);
  const notes = (s: Awaited<ReturnType<typeof session>>) => s.log.all().filter((e) => e.event === "blocked_notice").map((e) => e.fields);

  const before = await session(w, false, withBody(w, false));
  const word = adminInput();
  expect(await before.statusOf("input_submit", word)).toEqual({ state: "confirmed", result: { outcome: "queued" } });
  await settle(300);
  await before.stop();
  expect([asks(before), notes(before), pendingIn(w.path)]).toEqual([[], [], [word.job_id]]);

  // 바로 답을 주지 않고 끝낸다. 현관은 이 작업을 받지 못한 것으로 친다.
  const on = await session(w, false, withBody(w, true));
  const out = await on.received.next((e) => e.header.action === "reply_candidate", "고정 안내");
  await on.stop();

  const off = await session(w, false, withBody(w, false));
  const later = adminInput();
  expect(await off.statusOf("input_submit", later)).toEqual({ state: "confirmed", result: { outcome: "queued" } });
  const asked = await off.received.next((e) => e.header.action === "job_lookup", "끈 감독의 같은 작업 조회");
  const { job_id: jobId, request_digest } = asked.body as { job_id: string; request_digest: string };
  expect(jobId).toBe((out.body as { job_id: string }).job_id);
  off.put("job_status", { in_reply_to: asked.header.request_id, job_id: jobId, action: "reply_candidate", request_digest, status: { state: "unknown" } });
  const resent = await off.received.next((e) => e.header.action === "reply_candidate", "같은 본문 다시 싣기");
  expect(resent.body).toEqual(out.body);
  off.answerOutput(resent, { state: "confirmed", result: { outcome: "posted" } });
  await settle(300);
  await off.stop();
  expect([asks(off), notes(off)]).toEqual([["job_lookup", "reply_candidate"], [{ step: "resume", outcome: "answered", reason: "confirmed" }]]);
  expect([pendingIn(w.path), counts(w.path)]).toEqual([[later.job_id], { marks: 0, outputs: 1, replies: 1 }]);
  for (const each of [before, on, off]) expect(each.log.all().filter((e) => e.event === "fatal" || e.event === "shutdown_incomplete")).toEqual([]);
}, 60_000);

test("안내를 낸 적 없는 끈 감독이 열린 안내를 찾는 사이 벽시계가 튀어도 공유 시계의 하한은 오르지 않는다", async () => {
  const w = world();
  let [jump, looks] = [0, 0];
  const s = await session(w, false, {
    ...withBody(w, false),
    deps: (deps) => ({
      ...deps,
      wallNow: () => deps.wallNow() + jump,
      // 세션 박자를 적은 뒤부터 열린 안내를 찾을 때까지만 앞선 시각이 보인다.
      log: (event, fields) => {
        if (event === "session_beat") jump = HOUR;
        deps.log(event, fields);
      },
      openLedger: (path, options) => {
        const opened = deps.openLedger(path, options);
        if (!opened.ok) return opened;
        const { ledger } = opened;
        const find = ledger.peekOpenNotices.bind(ledger);
        ledger.peekOpenNotices = (query) => {
          looks += 1;
          try {
            return find(query);
          } finally {
            jump = 0;
          }
        };
        return opened;
      },
    }),
  });
  const word = adminInput();
  expect(await s.statusOf("input_submit", word)).toEqual({ state: "confirmed", result: { outcome: "queued" } });
  await settle(300);
  const floor = s.shared.floor();
  await s.stop();
  expect(floor).toBeLessThanOrEqual(Date.now());
  expect(looks).toBeGreaterThan(1);
  expect([pendingIn(w.path), s.log.all().filter((e) => e.event === "fatal")]).toEqual([[word.job_id], []]);
}, 60_000);
