// 실제 현관의 루프백 통합: 조립(boot.ts)을 실제 연결 서버·실제 현관 수신(createFrontDoorReceiver)·실제 임시 장부로 띄우고, 루프백(127.0.0.1,
// 운영체제가 고르는 포트)의 실제 상호 TLS(시험 CA가 낸 현관 신원 인증서)로 가짜 현관 클라이언트가 붙는다. 가짜 현관은 계약의 공개 면
// (FRONTDOOR_CONTRACT.seal, 바이트 틀)만 쓰고 감독의 코드를 부르지 않는다. 한 프로세스 안에서 인사 → 복원 1~5단계 → 입력 하나 → 정지 준비·확정
// (닫힌 채 계속) → 풀기 준비·확정 → 100까지 본다. 키는 진입점의 키 읽기(liveFrontDoorFrom)로 만든다.
import { afterEach, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, type KeyObject, randomBytes, randomUUID, verify } from "node:crypto";
import * as tls from "node:tls";
import { type Envelope, FRONTDOOR_CONTRACT, signingBytes } from "../../../src/contract/v2/index.ts";
import { openLedger } from "../../../src/ledger/index.ts";
import { liveFrontDoorFrom } from "../../../src/main/supervisor.ts";
import { frontDoorOriginOf } from "../../../src/supervisor/frontdoor/effects.ts";
import { bootSupervisor, type LogFields, SUPERVISOR_EXIT, type SupervisorDeps } from "../../../src/supervisor/runtime/boot.ts";
import { createFileResultBackend } from "../../../src/supervisor/scheduler/result-store-file.ts";
import { startConnectionServer } from "../../../src/supervisor/transport/server.ts";
import { createFrameDecoder, encodeFrame } from "../../../src/transport/framing.ts";
import { makePki, SUPERVISOR_DNS } from "../../transport/certs.ts";
import { baseSettings, type Captured, capturingMakers, FILES, installedLedger, loopbackTime, registryDoc, resultDir } from "./boot-world.ts";

const HOST = "127.0.0.1";
const NAMESPACE = "olive-frontdoor";
const FRONT_DOOR_URI = `spiffe://olive.internal/ns/${NAMESPACE}/front-door`;
const POLICY = "policy-1";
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

test("실제 TLS 위의 실제 현관: 인사 → 복원 1~5단계 → 입력 queued → 정지 준비·확정(닫힌 채 계속) → 풀기 확정의 답을 받은 뒤 100", async () => {
  const pki = makePki();
  const supervisorLeaf = pki.supervisor();
  const frontLeaf = pki.executor({ subject: "front-door", uris: [FRONT_DOOR_URI] });
  // 감독 v1 서명 키와 v2 효과 서명 키는 따로다(I-3). 현관은 v2 공개 키만 안다.
  const v1 = generateKeyPairSync("ed25519");
  const v2 = generateKeyPairSync("ed25519");
  const front = generateKeyPairSync("ed25519");
  const keyFiles = new Map([
    ["/k/front-door.pub", pem.pub(front)],
    ["/k/supervisor-v2.key", pem.priv(v2)],
  ]);
  const loaded = await liveFrontDoorFrom({ namespace: NAMESPACE, keyFiles: { frontDoorKey: "/k/front-door.pub", seal: "/k/supervisor-v2.key" } }, async (path) => {
    const text = keyFiles.get(path);
    if (text === undefined) throw new Error("ENOENT");
    return new TextEncoder().encode(text);
  });
  if (!loaded.ok) throw new Error(`${loaded.name} ${loaded.reason}`);
  const { path } = installedLedger();
  const files = new Map<string, Uint8Array>([
    [FILES.certificate, new TextEncoder().encode(supervisorLeaf.pem)],
    [FILES.privateKey, new TextEncoder().encode(supervisorLeaf.keyPem)],
    [FILES.trustBundle, new TextEncoder().encode(pki.ca.pem)],
    [FILES.signingKey, new TextEncoder().encode(pem.priv(v1))],
    [FILES.registry, registryDoc()],
  ]);
  const base = baseSettings(path, resultDir(), {
    otherPeers: ["front-door"],
    timing: { beatEveryMs: 20, beatWaitMs: 5_000, restoreStepWaitMs: 10_000, startupWaitMs: 10_000, stopWaitMs: 10_000 },
  });
  const settings = { ...base, assign: { ...base.assign, originOf: frontDoorOriginOf } };
  const log = queue<{ event: string; fields: LogFields }>();
  const captured: Captured = { pumps: 0, delivers: 0 };
  const time = loopbackTime();
  const deps: SupervisorDeps = {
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
  const booted = await bootSupervisor(settings, deps, new AbortController().signal);
  if (!booted.ok) throw new Error(`기동하지 못했다: ${booted.step} ${booted.reason}`);
  const running = booted.running;
  const ended: { code: number | null } = { code: null };
  void running.done.then((code) => (ended.code = code));
  cleanup.push(async () => {
    if (ended.code === null) await running.stop();
  });
  const port = (await log.next((e) => e.event === "boot_step" && e.fields.step === "server", "서버 시작")).fields.port as number;

  // ---- 가짜 현관: 실제 TLS, 바이트 틀, 계약의 seal ----
  const socket = tls.connect({ host: HOST, port, servername: SUPERVISOR_DNS, ca: pki.ca.pem, key: frontLeaf.keyPem, cert: frontLeaf.pem, minVersion: "TLSv1.3" });
  socket.on("error", () => {});
  cleanup.push(() => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    socket.once("secureConnect", () => resolve());
    socket.once("close", () => reject(new Error("TLS가 맺어지지 않았다")));
  });
  const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
  const decoder = createFrameDecoder();
  const received = queue<Envelope>();
  socket.on("data", (chunk: Buffer) => {
    for (const decoded of decoder.push(new Uint8Array(chunk)).envelopes) received.push(decoded.value as Envelope);
  });
  const put = (action: string, body: unknown): Envelope => {
    const envelope = FRONTDOOR_CONTRACT.seal(
      { sender: "front-door", recipient: "supervisor", action, request_id: randomUUID(), issued_at: Date.now() - 1_000, nonce: randomBytes(16).toString("hex"), body },
      front.privateKey,
    );
    const encoded = encodeFrame(new TextEncoder().encode(JSON.stringify(envelope)));
    if (!encoded.ok) throw new Error(encoded.reason);
    socket.write(encoded.frame);
    return envelope;
  };
  const statusOf = async (action: string, body: { readonly job_id: string } & Record<string, unknown>) => {
    put(action, body);
    const reply = await received.next((e) => e.header.action === "job_status" && (e.body as { job_id?: unknown }).job_id === body.job_id, `${action}의 job_status`);
    return (reply.body as { status: unknown }).status;
  };

  // 인사.
  const greeting = put("handshake", { policy_revision: POLICY });
  const reply = await received.next((e) => e.header.action === "handshake_reply", "인사의 답");
  expect(reply.body).toEqual({ in_reply_to: greeting.header.request_id, policy_revision: POLICY });
  // 감독의 봉투는 v2 키로 봉했고 v1 키로는 검증되지 않는다(I-3).
  const signature = Buffer.from(reply.signature, "base64url");
  expect(verify(null, signingBytes(reply.header), v2.publicKey, signature)).toBe(true);
  expect(verify(null, signingBytes(reply.header), v1.publicKey, signature)).toBe(false);
  expect(reply.header).toMatchObject({ sender: "supervisor", recipient: "front-door" });

  // 복원 1단계: 감독이 정지 기록을 묻고 현관이 답한다. 2~5단계는 그 연결의 이웃 행·장부로 지나 접수가 열린다.
  const lookup = await received.next((e) => e.header.action === "stop_record_lookup", "정지 기록 조회");
  put("stop_record", { in_reply_to: lookup.header.request_id, record: { state: "recorded", generation: 3, stopped: false } });
  const step5 = await log.next((e) => e.event === "restore_step" && e.fields.step === 5, "복원 5단계");
  expect(step5.fields).toEqual({ step: 5, intakeMayOpen: true, closedBecause: "" });
  expect(captured.restorer!.requiredPeers).toEqual(["front-door"]);

  // 입력 하나: 장부에 queued로 들어가고 배정은 그 출처를 admin으로 본다.
  const input = {
    job_id: randomUUID(),
    stop_generation: 3,
    source: "admin",
    source_ref: { ref: `originals/${randomUUID()}`, digest: createHash("sha256").update("원문").digest("hex"), expires_at: Date.now() + 86_400_000 },
  };
  expect(await statusOf("input_submit", input)).toEqual({ state: "confirmed", result: { outcome: "queued" } });
  expect(settings.assign.originOf(input.source)).toBe("admin");

  // 정지 준비·확정: 받은 허가가 버려져도 끝내지 않고 닫힌 채 박자가 돈다.
  expect(await statusOf("stop_prepare", { job_id: randomUUID(), stop_generation: 4 })).toEqual({ state: "confirmed", result: { outcome: "prepared" } });
  expect(await statusOf("stop_commit", { job_id: randomUUID(), stop_generation: 4 })).toEqual({ state: "confirmed", result: { outcome: "stopped" } });
  await log.next((e) => e.event === "front_door_closed_intake", "닫힘 기록");
  const beatsAt = log.all().filter((e) => e.event === "beat").length;
  for (let i = 0; i < 5; i += 1) await log.next((e) => e.event === "beat" && log.all().filter((x) => x.event === "beat").length > beatsAt + i, "박자");
  expect(ended.code).toBeNull();
  expect(log.all().filter((e) => e.event === "fatal")).toEqual([]);
  expect(log.all().filter((e) => e.event === "front_door_closed_intake").map((e) => e.fields)).toEqual([{ cause: "frontdoor_stop" }]);

  // 풀기 준비·확정: 확정의 바로 답을 현관이 받은 뒤 100으로 끝나고 연결이 닫힌다.
  const prepared = (await statusOf("release_prepare", { job_id: randomUUID(), stop_generation: 4 })) as { state: string; result: { outcome: string; execution_generation: number } };
  expect(prepared).toMatchObject({ state: "confirmed", result: { outcome: "prepared" } });
  const commit = { job_id: randomUUID(), stop_generation: 4, execution_generation: prepared.result.execution_generation };
  expect(await statusOf("release_commit", commit)).toEqual({ state: "confirmed", result: { outcome: "released" } });
  expect(await running.done).toBe(SUPERVISOR_EXIT.frontdoor_restart);
  await closed;
  expect(log.all().filter((e) => e.event === "fatal")).toEqual([]);
  expect(log.all().find((e) => e.event === "shutdown_called")?.fields).toMatchObject({ reason: "frontdoor_restart", cause: "frontdoor_release", action: "release_commit" });
  // 감독이 이 연결에 실은 것: 인사의 답, 정지 기록 조회 하나, 효과마다 바로 답 하나. 기동·복원·입력 접수에서 원문을 묻지 않는다(원문
  // 요청기의 운영 호출처가 없다, D-232).
  expect(received.all().map((e) => e.header.action)).toEqual(["handshake_reply", "stop_record_lookup", "job_status", "job_status", "job_status", "job_status", "job_status"]);
  expect(received.all().filter((e) => e.header.action === "source_fetch")).toEqual([]);
}, 30_000);
