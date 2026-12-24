// 세션 한 바퀴의 종단 시험(시작 → 입력 → 답 도구 → 출력). 양쪽을 함께 돌려 서로 다르게 읽은 계약을 찾는다.
// 실제: 임시 장부, 감독 조립(bootSupervisor, 세션 정책과 실제 현관 켬), 루프백 상호 TLS, 세션 실행기 조립 프로세스(OLIVE_SESSION_BODY=on,
// session-entry.ts), 본체 init 진입점 프로세스(src/main/body-init.ts), MCP 연결기 진입점 프로세스(src/main/body-mcp.ts), 경로 유닉스 소켓 셋.
// 가짜와 그 이유:
// - hc: 실제 hc를 쓰지 않는다(작업 범위). test/session/fake-body.ts의 가짜 hc(deliver 모드: 넣은 글을 중계 터미널 표준 입력에 쓴다).
// - Claude: 가짜 모델(fake-model.ts). 입력 줄을 호출 계획으로 읽어 실제 MCP 연결기를 부른다. 뜰 때 받은 환경(이름, 출구 프록시 값)을 남긴다.
// - 현관: 루프백 TLS로 붙는 가짜 현관. 계약 v2의 공개 면(FRONTDOOR_CONTRACT.seal, 바이트 틀, assembleCandidate)만 쓴다.
// - 세션 실행기 진입점 파일: 세대 표식 경로·본체 uid·수신점 검사의 net 폴더가 고정이라 같은 조립을 그 세 값만 바꿔 띄운다
//   (session-entry.ts 머리 주석). net 폴더는 수신점이 없는 고정 표다. 호스트의 /proc/self/net에는 이 시험의 감독이 듣는 TCP가 보인다.
// - kubelet: 새 파드와 94 뒤의 전체 재시작은 sessionPod가 두 컨테이너 프로세스를 다시 띄워 흉내 낸다. 재시작 지연은 없다.
// - 시계: 실제 시계다. 세션 실행기는 별도 프로세스라 가짜 시계를 나눌 수 없다.
import { afterEach, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, type KeyObject, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import * as net from "node:net";
import { join } from "node:path";
import * as tls from "node:tls";
import { CONNECTOR_WATCH } from "../../src/body/config.ts";
import { rawPublicKey } from "../../src/contract/v1/index.ts";
import { assembleCandidate, type CandidateChunkReply, type Envelope, FRONTDOOR_CONTRACT } from "../../src/contract/v2/index.ts";
import { openLedger } from "../../src/ledger/index.ts";
import { liveFrontDoorFrom } from "../../src/main/supervisor.ts";
import { frontDoorOriginOf } from "../../src/supervisor/frontdoor/effects.ts";
import { bootSupervisor, type LogFields, type SupervisorDeps } from "../../src/supervisor/runtime/boot.ts";
import { createFileResultBackend } from "../../src/supervisor/scheduler/result-store-file.ts";
import { startConnectionServer } from "../../src/supervisor/transport/server.ts";
import { createFrameDecoder, encodeFrame } from "../../src/transport/framing.ts";
import { scratch } from "../executor/support.ts";
import { fakeHcFiles, installFakes, startOf } from "../session/fake-body.ts";
import { writeNetDir } from "../session/proc-net-fixture.ts";
import { baseSettings, capturingMakers, type Captured, FILES, installedLedger, loopbackTime, resultDir, SESSION_TARGET } from "../supervisor/runtime/boot-world.ts";
import { makePki, SUPERVISOR_DNS, SUPERVISOR_URI } from "../transport/certs.ts";
import { installFakeModel } from "./fake-model.ts";

const HOST = "127.0.0.1";
const POLICY = "policy-1";
const FRONT_NAMESPACE = "olive-frontdoor";
const FRONT_DOOR_URI = `spiffe://olive.internal/ns/${FRONT_NAMESPACE}/front-door`;
const SESSION_URI = `spiffe://olive.internal/ns/${SESSION_TARGET.namespace}/executor/session`;
const ACCOUNT = { account: "acct-a", method: "subscription" } as const;
const STOP_GENERATION = 3;
const SESSION_ENTRY = join(import.meta.dir, "session-entry.ts");
const BODY_ENTRY = join(import.meta.dir, "../../src/main/body-init.ts");
const SHORT_CONNECTOR_LIMIT = join(import.meta.dir, "../body/short-connector-limit.ts");
// 시험용 가짜 자격(진짜 토큰이 아니다).
const SECRET = `fake-oauth-${randomUUID()}`;
// 차트가 본체 컨테이너에 주는 출구 프록시(homelab olive.sessionEgress.proxyURL = http://<clusterIP>:<port>, values.yaml 10.43.0.31:3128).
// 시험에서는 아무도 그 주소로 나가지 않는다(가짜 모델은 네트워크를 쓰지 않는다).
const CHART_PROXY = "http://10.43.0.31:3128";
// 본체 컨테이너 환경에 섞여 있어도 모델에게 가면 안 되는 이름(다른 꼴의 프록시, 자격 계열).
const BODY_DECOYS = { https_proxy: "http://192.0.2.1:9", ANTHROPIC_API_KEY: "decoy-key", CLAUDE_CODE_OAUTH_TOKEN: "decoy-oauth" };
// 본체 init이 모델에게 주는 환경 이름(src/body/init.ts, README "본체 init(본체 쪽)" 4).
const MODEL_ENV_KEYS = ["CLAUDE_CODE_OAUTH_TOKEN", "COLUMNS", "DISABLE_AUTOUPDATER", "HOME", "HTTPS_PROXY", "LINES", "PATH", "TERM", "TMPDIR"];
const ME = process.getuid!();

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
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
    next(match: (value: T) => boolean, what: string, ms = 15_000): Promise<T> {
      const found = seen.find(match);
      if (found !== undefined) return Promise.resolve(found);
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`기다리던 ${what}이(가) 오지 않았다`)), ms);
        waiting.push({ match, done: (value) => (clearTimeout(timer), resolve(value)) });
      });
    },
    all: () => [...seen],
  };
}

async function until(ready: () => boolean, what: string, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ready()) {
    if (Date.now() > end) throw new Error(`기다리던 ${what}이(가) 오지 않았다`);
    await Bun.sleep(20);
  }
}

const pemOf = {
  pub: (p: { publicKey: KeyObject }) => p.publicKey.export({ type: "spki", format: "pem" }).toString(),
  priv: (p: { privateKey: KeyObject }) => p.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
};
const sha256 = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex");

function lines(stream: ReadableStream<Uint8Array>, into: string[]) {
  void (async () => {
    let rest = "";
    const decoder = new TextDecoder();
    for await (const chunk of stream) {
      rest += decoder.decode(chunk, { stream: true });
      const parts = rest.split("\n");
      rest = parts.pop()!;
      into.push(...parts);
    }
    if (rest !== "") into.push(rest);
  })();
}

// 한 시험의 고정 재료와 폴더.
function world() {
  const root = scratch("olive-e2e-");
  const pki = makePki();
  const keys = { v1: generateKeyPairSync("ed25519"), v2: generateKeyPairSync("ed25519"), front: generateKeyPairSync("ed25519"), session: generateKeyPairSync("ed25519") };
  const dirs = Object.fromEntries(["store", "tls", "trust", "relay", "sessions", "body", "bin"].map((name) => [name, join(root, name)])) as Record<
    "store" | "tls" | "trust" | "relay" | "sessions" | "body" | "bin",
    string
  >;
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
  const sessionLeaf = pki.executor({ subject: "executor", uris: [SESSION_URI] });
  writeFileSync(join(dirs.tls, "tls.crt"), sessionLeaf.pem);
  writeFileSync(join(dirs.tls, "tls.key"), sessionLeaf.keyPem);
  writeFileSync(join(dirs.trust, "ca-bundle.pem"), pki.ca.pem);
  writeFileSync(join(dirs.trust, "supervisor-signing.pub"), pemOf.pub(keys.v1));
  const signingKey = join(root, "signing.key");
  writeFileSync(signingKey, pemOf.priv(keys.session));
  const { hcBin } = installFakes(root, "deliver");
  const model = installFakeModel(root, dirs.relay);
  const ledger = installedLedger();
  const results = resultDir();
  const marker = join(root, "marker");
  const podUid = randomUUID();
  // 수신점 검사가 읽는 net 폴더: 다섯 표의 머리 줄만 있다(수신점 0).
  const procNet = writeNetDir(join(root, "net"), []);
  return { root, pki, keys, dirs, signingKey, hcBin, model, ledger, results, marker, podUid, procNet };
}
type World = ReturnType<typeof world>;

// 세션 실행기 한 번. 세대 표식을 새로 쓰고 띄운다(표식이 바뀌면 파드 전체가 다시 뜬 세대다).
function sessionExecutor(w: World, port: number) {
  writeFileSync(w.marker, randomBytes(32).toString("hex"));
  const proc = Bun.spawn([process.execPath, SESSION_ENTRY], {
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      OLIVE_INSTANCE: "0",
      OLIVE_POLICY_REVISION: POLICY,
      OLIVE_PROFILE_REVISION: "profile-1",
      OLIVE_SUPERVISOR_ADDR: `${HOST}:${port}`,
      OLIVE_SUPERVISOR_SERVER_NAME: SUPERVISOR_DNS,
      OLIVE_SUPERVISOR_URI: SUPERVISOR_URI,
      OLIVE_STORE_DIR: w.dirs.store,
      OLIVE_TLS_DIR: w.dirs.tls,
      OLIVE_TRUST_DIR: w.dirs.trust,
      OLIVE_SIGNING_KEY_FILE: w.signingKey,
      OLIVE_POD_UID: w.podUid,
      OLIVE_SESSION_BODY: "on",
      OLIVE_HC_BIN: w.hcBin,
      OLIVE_RELAY_DIR: w.dirs.relay,
      OLIVE_SESSION_DIR: w.dirs.sessions,
      OLIVE_E2E_MARKER: w.marker,
      OLIVE_E2E_PROC_NET: w.procNet,
    },
  });
  const log: string[] = [];
  lines(proc.stderr, log);
  lines(proc.stdout, log);
  cleanups.push(async () => {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill();
    await proc.exited;
  });
  return { proc, log };
}

function bodyInit(w: World, preload?: string) {
  const proc = Bun.spawn([process.execPath, ...(preload === undefined ? [] : ["--preload", preload]), BODY_ENTRY, w.dirs.relay, w.dirs.body, w.model.path, String(ME)], {
    stdout: "pipe",
    stderr: "pipe",
    env: { PATH: process.env.PATH ?? "", HTTPS_PROXY: CHART_PROXY, ...BODY_DECOYS },
  });
  const log: string[] = [];
  lines(proc.stderr, log);
  lines(proc.stdout, log);
  cleanups.push(async () => {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill();
    await proc.exited;
  });
  return { proc, log };
}

// kubelet 대신 세션 파드 하나를 돌린다: 본체가 먼저 끝나면 본체 컨테이너만 다시 띄우고, 제어가 94로 끝나면 둘 다 새 세대로 다시 띄운다.
// 제어가 다른 코드로 끝나면 멈춘다. 새 파드는 w의 podUid를 새 값으로 바꿔 부른다.
function sessionPod(w: World, port: number, bodyPreload?: string) {
  const bodyExits: (number | null)[] = [];
  const controlExits: (number | null)[] = [];
  const logs: string[][] = [];
  let over = false;
  // 뒤에 넣은 정리가 먼저 돈다: 띄울 때마다 넣어, 프로세스를 끝내기 전에 다시 띄우기를 막는다.
  const watched = <T extends { readonly log: string[] }>(container: T): T => {
    logs.push(container.log);
    cleanups.push(() => (over = true));
    return container;
  };
  void (async () => {
    while (!over) {
      let up = true;
      let body = watched(bodyInit(w, bodyPreload));
      const bodies = (async () => {
        for (;;) {
          await body.proc.exited;
          if (!up || over) return;
          bodyExits.push(body.proc.exitCode);
          body = watched(bodyInit(w, bodyPreload));
        }
      })();
      const control = watched(sessionExecutor(w, port));
      const code = await control.proc.exited;
      up = false;
      controlExits.push(code);
      if (body.proc.exitCode === null && body.proc.signalCode === null) body.proc.kill();
      await bodies;
      if (code !== 94) return;
    }
  })();
  return { bodyExits, controlExits, said: (text: string) => count(logs.flat(), (line) => line.includes(text)) };
}

// 등록표: 세션 실행기 한 줄(저장소 ID는 세션 실행기가 처음 열 때 만든 값).
function registry(w: World, storeId: string): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify({
      environment: "home",
      revision: 1,
      executors: [{ target: SESSION_TARGET.target, role: "session", instance: "0", storage: storeId, public_key: rawPublicKey(w.keys.session.publicKey), active: true }],
    }),
  );
}

async function supervisor(w: World, storeId: string, port = 0) {
  const keyFiles = new Map([
    ["/k/front-door.pub", pemOf.pub(w.keys.front)],
    ["/k/supervisor-v2.key", pemOf.priv(w.keys.v2)],
  ]);
  const loaded = await liveFrontDoorFrom({ namespace: FRONT_NAMESPACE, keyFiles: { frontDoorKey: "/k/front-door.pub", seal: "/k/supervisor-v2.key" } }, async (p) => {
    const text = keyFiles.get(p);
    if (text === undefined) throw new Error("ENOENT");
    return new TextEncoder().encode(text);
  });
  if (!loaded.ok) throw new Error(`${loaded.name} ${loaded.reason}`);
  const supervisorLeaf = w.pki.supervisor();
  const files = new Map<string, Uint8Array>([
    [FILES.certificate, new TextEncoder().encode(supervisorLeaf.pem)],
    [FILES.privateKey, new TextEncoder().encode(supervisorLeaf.keyPem)],
    [FILES.trustBundle, new TextEncoder().encode(w.pki.ca.pem)],
    [FILES.signingKey, new TextEncoder().encode(pemOf.priv(w.keys.v1))],
    [FILES.registry, registry(w, storeId)],
  ]);
  const base = baseSettings(w.ledger.path, w.results, {
    listen: { host: HOST, port },
    otherPeers: ["front-door"],
    registry: { environment: "home", targets: [{ target: "reader", namespace: "olive-reader", roles: ["diagnosis"] }, SESSION_TARGET] },
    credentials: { dir: "/accounts", keys: { subscription: "CLAUDE_CODE_OAUTH_TOKEN" }, maxBytes: 16_384, revisionOf: () => "cred-1" },
    timing: { beatEveryMs: 20, beatWaitMs: 5_000, restoreStepWaitMs: 7_000, startupWaitMs: 10_000, stopWaitMs: 10_000 },
  });
  const settings = { ...base, assign: { ...base.assign, accounts: [ACCOUNT], originOf: frontDoorOriginOf } };
  const log = queue<{ event: string; fields: LogFields }>();
  const time = loopbackTime();
  const credentialReads: string[] = [];
  const deps: SupervisorDeps = {
    readFile: async (file) => {
      const bytes = files.get(file);
      if (bytes === undefined) throw new Error("ENOENT");
      return bytes;
    },
    openLedger,
    createResultBackend: createFileResultBackend,
    startServer: startConnectionServer,
    credentialFiles: {
      read: async (location) => {
        credentialReads.push(`${location.account}/${location.key}`);
        return { kind: "bytes", bytes: new TextEncoder().encode(SECRET) };
      },
    },
    frontDoor: loaded.front,
    wallNow: time.wall,
    monoNow: time.mono,
    setTimer: time.setTimer,
    random: time.random,
    log: (event, fields = {}) => log.push({ event, fields }),
    make: capturingMakers({ pumps: 0, delivers: 0 } as Captured, []),
  };
  const booted = await bootSupervisor(settings, deps, new AbortController().signal);
  if (!booted.ok) throw new Error(`감독이 뜨지 않았다: ${booted.step} ${booted.reason}`);
  const running = booted.running;
  let ended = false;
  void running.done.then(() => (ended = true));
  const stop = async () => {
    if (!ended) await running.stop();
  };
  cleanups.push(stop);
  const listening = (await log.next((e) => e.event === "boot_step" && e.fields.step === "server", "서버 시작")).fields.port as number;
  const front = await frontDoor(w, listening);
  return { port: listening, log, stop, front, credentialReads };
}

// 가짜 현관: 인사·정지 기록에 답하고, 원문 조회(source_fetch)에는 넣어 둔 원문의 조각으로, 낸 출력(reply_candidate)과 그 조회에는
// 올렸다고 확정(confirmed, posted)으로 답한다.
async function frontDoor(w: World, port: number) {
  const leaf = w.pki.executor({ subject: "front-door", uris: [FRONT_DOOR_URI] });
  const socket = tls.connect({ host: HOST, port, servername: SUPERVISOR_DNS, ca: w.pki.ca.pem, key: leaf.keyPem, cert: leaf.pem, minVersion: "TLSv1.3" });
  socket.on("error", () => {});
  cleanups.push(() => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    socket.once("secureConnect", () => resolve());
    socket.once("close", () => reject(new Error("TLS가 맺어지지 않았다")));
  });
  const sources = new Map<string, Uint8Array>();
  const received = queue<Envelope>();
  const put = (action: string, body: unknown): Envelope => {
    const envelope = FRONTDOOR_CONTRACT.seal(
      { sender: "front-door", recipient: "supervisor", action, request_id: randomUUID(), issued_at: Date.now() - 1_000, nonce: randomBytes(16).toString("hex"), body },
      w.keys.front.privateKey,
    );
    const encoded = encodeFrame(new TextEncoder().encode(JSON.stringify(envelope)));
    if (!encoded.ok) throw new Error(encoded.reason);
    socket.write(encoded.frame);
    return envelope;
  };
  const posted = { state: "confirmed", result: { outcome: "posted" } };
  const respond = (e: Envelope) => {
    const body = e.body as Record<string, unknown>;
    if (e.header.action === "stop_record_lookup") put("stop_record", { in_reply_to: e.header.request_id, record: { state: "recorded", generation: STOP_GENERATION, stopped: false } });
    if (e.header.action === "source_fetch") {
      const bytes = sources.get(body.input_job_id as string)!;
      const offset = body.offset as number;
      const piece = { state: "chunk", total: bytes.length, chunk_b64url: Buffer.from(bytes.subarray(offset, offset + 32 * 1024)).toString("base64url") };
      put("source_chunk", { in_reply_to: e.header.request_id, input_job_id: body.input_job_id, source_ref: body.source_ref, source_digest: body.source_digest, offset, piece });
    }
    if (e.header.action === "reply_candidate")
      put("job_status", { in_reply_to: e.header.request_id, job_id: body.job_id, action: "reply_candidate", request_digest: e.header.body_digest, status: posted });
    if (e.header.action === "job_lookup")
      put("job_status", { in_reply_to: e.header.request_id, job_id: body.job_id, action: body.action, request_digest: body.request_digest, status: posted });
  };
  const decoder = createFrameDecoder();
  socket.on("data", (chunk: Buffer) => {
    for (const decoded of decoder.push(new Uint8Array(chunk)).envelopes) {
      const envelope = decoded.value as Envelope;
      received.push(envelope);
      respond(envelope);
    }
  });
  put("handshake", { policy_revision: POLICY });
  await received.next((e) => e.header.action === "handshake_reply", "인사의 답");
  // 현관 입력 하나를 낸다. 원문은 B-F05 입력 자료이고 request에 가짜 모델의 호출 계획을 싣는다.
  const submitted = new Map<string, unknown>();
  const statusOf = async (body: unknown) => {
    const sent = put("input_submit", body);
    const reply = await received.next((e) => e.header.action === "job_status" && (e.body as { in_reply_to?: unknown }).in_reply_to === sent.header.request_id, "input_submit의 답");
    return (reply.body as { status: unknown }).status;
  };
  const submit = async (calls: unknown[][]) => {
    const jobId = randomUUID();
    const bytes = new TextEncoder().encode(JSON.stringify({ v: 1, request: JSON.stringify({ calls }), quoted: [] }));
    sources.set(jobId, bytes);
    const body = { job_id: jobId, stop_generation: STOP_GENERATION, source: "admin", source_ref: { ref: `originals/${jobId}`, digest: sha256(bytes), expires_at: Date.now() + 86_400_000 } };
    submitted.set(jobId, body);
    return { jobId, bytes, status: await statusOf(body) };
  };
  // 같은 job_id의 같은 본문을 다시 낸다(현관의 재전송).
  const resubmit = (jobId: string) => statusOf(submitted.get(jobId));
  return { received, put, submit, resubmit };
}

const modelResults = (w: World) =>
  readFileSync(w.model.results, "utf8")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l) as ModelNote);
interface ModelNote {
  readonly source: "env" | "input" | "plan";
  readonly keys?: string[];
  readonly proxy?: string | null;
  readonly sha?: string;
  readonly name?: string;
  readonly answer?: { result?: { content: { type: string; text: string }[]; isError: boolean }; error?: { code: number; message: string } };
}

// 세션 실행기와 감독 사이의 TCP 중계. 연결을 끊어(cut) 세션 실행기가 다시 붙게 하고, 감독을 다시 띄우면 대상 포트를 바꾼다.
function proxy() {
  const target = { port: 0 };
  const sockets = new Set<net.Socket>();
  const server = net.createServer((client) => {
    const upstream = net.connect(target.port, HOST);
    client.pipe(upstream);
    upstream.pipe(client);
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on("error", () => {});
      socket.on("close", () => {
        sockets.delete(socket);
        client.destroy();
        upstream.destroy();
      });
    }
  });
  const listening = new Promise<number>((resolve) => server.listen(0, HOST, () => resolve((server.address() as net.AddressInfo).port)));
  cleanups.push(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  return { target, listening, cut: () => [...sockets].forEach((socket) => socket.destroy()) };
}

const textOf = (note: ModelNote | undefined) => JSON.parse(note!.answer!.result!.content[0]!.text) as Record<string, unknown>;
const count = <T,>(items: readonly T[], match: (item: T) => boolean) => items.filter(match).length;

test("세션 한 바퀴: session_start → 접수·자격 → 첫 idle 뒤 시작 → 현관 입력이 본체에 한 번 → request_reply → tool_result와 현관 출력 하나. 감독 거절·재전송·session_stop 뒤 호출", async () => {
  const w = world();
  // 첫 기동은 새 파드라 규칙 확인용 재시작(94)으로 끝나고 저장소 ID가 생긴다(README "세대 판단" 2). 감독에 붙지 않으므로 주소는 자리값이다.
  const probe = sessionExecutor(w, 9);
  expect(await probe.proc.exited).toBe(94);
  const storeId = readFileSync(join(w.dirs.store, "storage-id"), "utf8").trim();
  const sup = await supervisor(w, storeId);
  const relay = proxy();
  relay.target.port = sup.port;
  const body = bodyInit(w);
  const exec = sessionExecutor(w, await relay.listening);
  const supLog = () => sup.log.all();
  const execSaid = (text: string) => count(exec.log, (l) => l.includes(text));

  // 1. 시작: 감독의 세션 박자가 session_start를 내고, 실행기가 접수한 뒤 감독이 그 연결로 자격 값을 보내고, 본체 init이 그 값을 받아 모델을
  //    띄우고, hc가 본 첫 idle 뒤 receipt_started. 감독은 그 영수증으로 실행을 running으로 옮겨 입력 송신기가 대기 입력을 찾기 시작한다.
  await sup.log.next((e) => e.event === "session_input" && e.fields.reason === "no_pending_input", "running이 된 세션", 15_000);
  expect(count(supLog(), (e) => e.event === "session_beat" && e.fields.kind === "sent")).toBe(1);
  expect(execSaid("session_start를 접수했다")).toBe(1);
  // 자격 파일은 참조(지문)를 만들 때와 값을 보낼 때 읽는다. 읽는 자리는 고정 계정의 그 키 하나다.
  expect(new Set(sup.credentialReads)).toEqual(new Set(["acct-a/CLAUDE_CODE_OAUTH_TOKEN"]));
  expect(exec.log).toContainEqual(expect.stringMatching(new RegExp(`자격 값을 본체에 넘겼다\\(상대 pid \\d+, uid ${ME}\\)`)));
  expect(body.log).toContain("olive body-init: 자격 값을 받았다");
  expect(execSaid("본체의 첫 idle을 봤다")).toBe(1);
  expect(execSaid("본체가 떴다")).toBe(1);
  const runDir = (await readdir(w.dirs.sessions))[0]!;
  const hc = fakeHcFiles(join(w.dirs.sessions, runDir, "home"));
  for (const where of [exec.log.join("\n"), body.log.join("\n"), hc.screen(), JSON.stringify(supLog())]) expect(where.includes(SECRET)).toBe(false);
  // 모델은 차트의 출구 프록시를 받았고, 본체 init 환경의 다른 프록시·자격 이름은 받지 않았다.
  const modelEnv = modelResults(w).filter((r) => r.source === "env");
  expect(modelEnv).toEqual([{ source: "env", keys: MODEL_ENV_KEYS, proxy: CHART_PROXY }]);

  // 2. 입력: 현관 입력 하나 → 감독이 현관에 원문을 묻고 session_input + 값 틀 → 실행기가 hc connect로 본체에 한 번 넣고 receipt_input(inserted)
  //    → 감독이 처리 위치를 적고 ack. 모델은 그 줄을 호출 계획으로 읽는다.
  const input = await sup.front.submit([["request_reply", { text: "안녕하세요" }], ["worker_status", { ref: randomUUID() }], ["no_such_tool", {}]]);
  expect(input.status).toEqual({ state: "confirmed", result: { outcome: "queued" } });
  await until(() => count(modelResults(w), (r) => r.source === "input" && r.name !== undefined) === 3, "모델의 호출 셋");
  const receipt = await sup.log.next((e) => e.event === "session_receipt" && e.fields.inputJobId === input.jobId, "receipt_input 반영");
  expect(receipt.fields).toMatchObject({ kind: "applied", processedSeq: 1, ack: "written" });
  expect(count(sup.front.received.all(), (e) => e.header.action === "source_fetch")).toBe(1);
  expect(hc.sends()).toEqual([{ method: "terminal.send", id: 1, terminal: "body", if: "idle", keys: ["if", "terminal", "text"], sha: sha256(input.bytes) }]);
  expect(modelResults(w).filter((r) => r.source === "input" && r.sha !== undefined).map((r) => r.sha)).toEqual([sha256(input.bytes)]);

  // 3. 답 도구: 모델 → MCP 연결기 → 도구 소켓 → tool_call + 값 틀 → 감독의 request_reply 처리기 → 현관에 출력 하나(posted) → tool_result + 값 틀
  //    → 모델에게 처리기의 답 JSON. 출력은 그 입력에 묶이고 내용은 모델이 넘긴 글이다.
  const results = modelResults(w).filter((r) => r.source === "input" && r.name !== undefined);
  const reply = results.find((r) => r.name === "request_reply");
  expect(reply!.answer!.result!.isError).toBe(false);
  const answer = textOf(reply);
  expect(answer).toEqual({ outcome: "ok", tool: "request_reply", job_id: expect.any(String), delivery: "confirmed" });
  const outputs = sup.front.received.all().filter((e) => e.header.action === "reply_candidate");
  expect(outputs).toHaveLength(1);
  const output = outputs[0]!.body as { job_id: string; input_job_id: string; candidate_digest: string; stop_generation: number };
  expect(output).toMatchObject({ job_id: answer.job_id, input_job_id: input.jobId, stop_generation: STOP_GENERATION });
  const ask = sup.front.put("candidate_fetch", { candidate_digest: output.candidate_digest, offset: 0 });
  const chunk = await sup.front.received.next((e) => e.header.action === "candidate_chunk" && (e.body as { in_reply_to?: unknown }).in_reply_to === ask.header.request_id, "후보 조각");
  const assembled = assembleCandidate(output.candidate_digest, [{ answered: true, reply: chunk.body as CandidateChunkReply }]);
  expect(assembled.kind).toBe("complete");
  if (assembled.kind === "complete") expect(JSON.parse(new TextDecoder().decode(assembled.bytes))).toEqual({ v: 1, text: "안녕하세요" });

  // 갈래 1. 거절: 감독 처리기가 없는 도구(worker_status)는 감독이 tool-calls.ts의 거절 꼴로 답하고, 모델에게는 그 JSON 그대로
  //    isError: true인 결과로 보인다(src/body/mcp.ts의 SUPERVISOR_FAILURES). MCP 연결기의 도구 목록에 없는 이름(no_such_tool)은 감독에
  //    닿지 않고 JSON-RPC -32602다.
  const refused = results.find((r) => r.name === "worker_status");
  expect(refused!.answer!.result!.isError).toBe(true);
  expect(textOf(refused)).toEqual({ outcome: "refused", tool: "worker_status", reason: "unknown_tool", field: null });
  expect(results.find((r) => r.name === "no_such_tool")!.answer).toMatchObject({ error: { code: -32602 } });
  expect(supLog().filter((e) => e.event === "tool_call" && e.fields.kind === "call").map((e) => e.fields.tool)).toEqual(["request_reply", "worker_status"]);

  // 갈래 2. 현관의 재전송(같은 job_id, 같은 본문): queued로 답하고 원문을 다시 묻지 않으며 본체에 다시 넣지 않는다.
  expect(await sup.front.resubmit(input.jobId)).toEqual({ state: "confirmed", result: { outcome: "queued" } });

  // 갈래 3. 넣는 중에 감독 연결이 끊김: hc가 글을 받은 뒤 답하기 전에 연결을 끊는다. 다시 붙은 연결로 감독이 같은 입력을 새 전달(새 input_id)로
  //    보내도 실행기는 저장소에 적힌 input_job_id라 넣지 않고 inserted로 답한다. 본체에 들어간 것은 한 번이다.
  //    첫 턴을 마친 모델은 done을 내고 그대로 둔다(실제 Claude Code의 순서, fake-model.ts). 둘째 입력은 그 상태에서 들어간다.
  await until(() => hc.state()?.status?.state === "done", "첫 턴 뒤 done");
  writeFileSync(join(hc.dir, "hold-connect"), "");
  const second = await sup.front.submit([]);
  await until(() => hc.sends().length === 2, "둘째 입력의 hc connect");
  relay.cut();
  const sentSecond = () => count(supLog(), (e) => e.event === "session_input" && e.fields.kind === "sent" && e.fields.inputJobId === second.jobId);
  await until(() => sentSecond() >= 2, "다시 붙은 연결의 새 전달");
  rmSync(join(hc.dir, "hold-connect"));
  await sup.log.next((e) => e.event === "session_receipt" && e.fields.inputJobId === second.jobId && e.fields.kind === "applied", "둘째 입력의 반영");
  await until(() => modelResults(w).filter((r) => r.sha === sha256(second.bytes)).length === 1, "둘째 입력의 모델 도착");
  expect(hc.sends().map((s) => s.sha)).toEqual([sha256(input.bytes), sha256(second.bytes)]);
  // 첫 입력은 idle을 읽어 if idle로, 둘째 입력은 done을 읽어 if 없이 넣었다(hc 0.1.23의 if는 idle·working만 받는다).
  expect(hc.sends().map((s) => s.keys)).toEqual([["if", "terminal", "text"], ["terminal", "text"]]);
  // 원문은 전달마다 현관에 다시 묻는다(sources.ts: 사본을 두지 않는다). 첫 입력 하나 + 둘째 입력의 전달 수.
  expect(count(sup.front.received.all(), (e) => e.header.action === "source_fetch")).toBe(1 + sentSecond());
  // 감독은 다시 붙은 연결로 한 번 더 보냈고(전달 둘), 실행기는 그 전달을 원래 넣기의 결과 뒤에 판단해 넣지 않았다.
  expect(sentSecond()).toBe(2);
  expect(execSaid(`이미 넣은 입력이다(input_job_id ${second.jobId}). 다시 넣지 않는다`)).toBe(1);

  // 갈래 4. session_stop 뒤 호출: 감독을 다시 띄우면 지금 복원 규칙(복원 3단계의 markLost)이 running 세션 실행을 unknown_running으로 옮기고
  //    세션 박자가 session_stop(session_broken)을 낸다. 함정: 이 규칙이 바뀌면 정지를 부르는 다른 길로 바꾼다.
  //    실행기는 정지를 적고 94로 끝나며 본체 포트가 도구 소켓을 지운다. 그 뒤 모델의 호출은 control_unavailable이고 감독에 닿지 않는다.
  await sup.stop();
  const sup2 = await supervisor(w, storeId);
  relay.target.port = sup2.port;
  expect(await exec.proc.exited).toBe(94);
  expect(execSaid("session_stop을 적었다(session_broken")).toBe(1);
  expect(sup2.log.all()).toContainEqual({ event: "session_beat", fields: { kind: "stopped", stops: "unknown_running:stop_sent", settles: "" } });
  writeFileSync(join(w.model.plans, "after-stop.json"), JSON.stringify({ calls: [["request_reply", { text: "정지 뒤" }]] }));
  await until(() => modelResults(w).some((r) => r.source === "plan"), "정지 뒤 호출의 답");
  const late = modelResults(w).find((r) => r.source === "plan");
  expect(late!.answer!.result).toEqual({ content: [{ type: "text", text: JSON.stringify({ error: "control_unavailable" }) }], isError: true });
  expect(sup2.log.all().filter((e) => e.event === "tool_call")).toEqual([]);
  expect(sup2.front.received.all().filter((e) => e.header.action === "reply_candidate")).toEqual([]);
  expect(hc.sends()).toHaveLength(2);
  for (const log of [supLog(), sup2.log.all()]) expect(log.filter((e) => e.event === "fatal")).toEqual([]);
  // 한 바퀴 내내 깨짐 감시(본체 끝남·중계 끊김·수신점)는 보고하지 않았다. 정지는 감독의 session_stop 하나로 왔다.
  expect(exec.log.filter((l) => l.includes("이 깨졌다(") || l.includes("의 깨짐("))).toEqual([]);
}, 60_000);

test("세션 깨짐: 시작된 실행 동안 파드 네트워크에 수신점이 생기면 중계 터미널이 실제로 끝나고(hc server stop) 본체 쪽 중계가 닫히며 report_session_broken(relay_lost)을 낸다", async () => {
  const w = world();
  const probe = sessionExecutor(w, 9);
  expect(await probe.proc.exited).toBe(94);
  const storeId = readFileSync(join(w.dirs.store, "storage-id"), "utf8").trim();
  const sup = await supervisor(w, storeId);
  const body = bodyInit(w);
  const exec = sessionExecutor(w, sup.port);
  const execSaid = (text: string) => count(exec.log, (l) => l.includes(text));
  await sup.log.next((e) => e.event === "session_input" && e.fields.reason === "no_pending_input", "running이 된 세션", 15_000);
  expect(modelResults(w).filter((r) => r.source === "env")).toEqual([{ source: "env", keys: MODEL_ENV_KEYS, proxy: CHART_PROXY }]);
  const hc = fakeHcFiles(join(w.dirs.sessions, (await readdir(w.dirs.sessions))[0]!, "home"));
  const relayPid = hc.relayPid()!;
  const relayStart = startOf(relayPid);
  expect(relayStart).not.toBeNull();

  // 제어의 뿌리 밖 경로에 유닉스 수신점이 생긴다(본체가 수신점을 연 변형). 감시는 10초(SESSION_BODY.listenerScanMs)마다 본다.
  writeNetDir(w.procNet, [{ kind: "unix_listen", inode: "64540053", path: join(w.root, "late.sock") }]);
  await until(() => execSaid("근거 listener_found") === 1, "수신점 깨짐의 보고", 25_000);
  expect(execSaid("제어가 열지 않은 수신점 때문에 중계 터미널을 끊는다(listener_found, unix inode 64540053")).toBe(1);
  // 중계 터미널이 실제로 끝났다: 중계 프로그램이 없고, 본체 init은 중계가 닫힌 것을 보았다(Claude는 살려 둔다, 정리는 감독의 session_stop).
  await until(() => startOf(relayPid) !== relayStart, "중계 프로그램의 끝");
  expect(hc.calls().at(-1)).toEqual(["server", "stop"]);
  await until(() => body.log.includes("olive body-init: 중계가 닫혔다. Claude는 살려 둔다"), "본체 쪽 중계 닫힘");
  expect(execSaid("hc server stop으로 core가 끝나지 않아")).toBe(0);
  expect(body.proc.exitCode).toBeNull();
}, 60_000);

// 세션이 running이고 말 하나에 답까지 한 상태.
async function answeredSession() {
  const w = world();
  expect(await sessionExecutor(w, 9).proc.exited).toBe(94);
  const storeId = readFileSync(join(w.dirs.store, "storage-id"), "utf8").trim();
  const sup = await supervisor(w, storeId);
  const relay = proxy();
  relay.target.port = sup.port;
  const port = await relay.listening;
  const body = bodyInit(w);
  const exec = sessionExecutor(w, port);
  await running(sup);
  const first = await sup.front.submit([["request_reply", { text: "교체 앞" }]]);
  await answered(sup, first.jobId);
  // 옛 파드가 끝난다. 세션 실행은 정지 지시 없이 끊긴다.
  const removePod = async () => {
    for (const { proc } of [exec, body]) proc.kill("SIGTERM");
    await Promise.all([exec.proc.exited, body.proc.exited]);
  };
  return { w, storeId, sup, relay, port, first, removePod };
}
type Supervisor = Awaited<ReturnType<typeof supervisor>>;

const running = (sup: Supervisor) => sup.log.next((e) => e.event === "session_input" && e.fields.reason === "no_pending_input", "running이 된 세션", 25_000);
async function answered(sup: Supervisor, jobId: string) {
  await sup.log.next((e) => e.event === "session_receipt" && e.fields.inputJobId === jobId && e.fields.kind === "applied", "입력의 반영", 20_000);
  await sup.front.received.next((e) => e.header.action === "reply_candidate" && (e.body as { input_job_id?: unknown }).input_job_id === jobId, "입력의 답", 20_000);
}
const replies = (sup: Supervisor, jobId: string) => count(sup.front.received.all(), (e) => e.header.action === "reply_candidate" && (e.body as { input_job_id?: unknown }).input_job_id === jobId);
const beats = (sup: Supervisor, kind: string) => sup.log.all().filter((e) => e.event === "session_beat" && e.fields.kind === kind);
const arrivals = (w: World, bytes: Uint8Array) => count(modelResults(w), (r) => r.source === "input" && r.sha === sha256(bytes));

test("세션 파드만 교체: 감독은 그대로여도 새 세대가 앞 실행의 깨짐을 보고해 정지 하나로 새 세션이 열리고, 교체 중에 온 말은 새 세션에 한 번 가고 답도 한 번이다", async () => {
  const s = await answeredSession();
  expect(beats(s.sup, "sent")).toHaveLength(1);
  await s.removePod();
  const during = await s.sup.front.submit([["request_reply", { text: "교체 중" }]]);
  const pod = sessionPod({ ...s.w, podUid: randomUUID() }, s.port);
  await until(() => beats(s.sup, "sent").length === 2, "새 세션의 session_start");
  await answered(s.sup, during.jobId);
  // 입력은 하나씩 차례로 간다. 뒤에 낸 말의 답까지 왔으면 앞 말의 두 번째 전달도 이미 드러났다.
  const last = await s.sup.front.submit([["request_reply", { text: "교체 뒤" }]]);
  await answered(s.sup, last.jobId);

  expect(beats(s.sup, "sent")).toHaveLength(2);
  expect(beats(s.sup, "stopped").map((e) => e.fields.stops)).toEqual(["broken_report:stop_sent"]);
  expect(pod.said("session_stop을 적었다(session_broken")).toBe(1);
  for (const input of [s.first, during, last]) {
    expect(arrivals(s.w, input.bytes)).toBe(1);
    expect(replies(s.sup, input.jobId)).toBe(1);
  }
}, 60_000);

test("세션 파드 교체와 감독 재시작이 겹침: 새 세대의 깨짐 보고와 복원의 unknown_running이 함께 있어도 정지는 하나이고 새 세션도 하나다", async () => {
  const s = await answeredSession();
  await s.removePod();
  await s.sup.stop();
  const pod = sessionPod({ ...s.w, podUid: randomUUID() }, s.port);
  await until(() => pod.said("깨짐(main_exited)으로 보고한다") === 1, "새 세대가 적은 깨짐 보고");
  const sup2 = await supervisor(s.w, s.storeId);
  s.relay.target.port = sup2.port;
  await running(sup2);
  const input = await sup2.front.submit([["request_reply", { text: "겹친 뒤" }]]);
  await answered(sup2, input.jobId);

  const stops = sup2.log.all().filter((e) => e.event === "session_beat" && e.fields.kind === "stopped").map((e) => e.fields.stops);
  expect(stops).toHaveLength(1);
  expect(stops[0]).toMatch(/^(unknown_running|broken_report):stop_(sent|recorded_not_sent)/);
  expect(beats(sup2, "sent")).toHaveLength(1);
  expect(pod.said("session_stop을 적었다(session_broken")).toBe(1);
  expect(arrivals(s.w, s.first.bytes)).toBe(1);
  expect(arrivals(s.w, input.bytes)).toBe(1);
  expect(replies(sup2, input.jobId)).toBe(1);
}, 60_000);

// 연결기를 잃는 시점 셋. 앞의 둘은 첫 답을 받은 뒤 연결기만 죽는다: 세션이 뜨자마자 온 첫 말에 답한 직후와 한참 지켜본 뒤다.
// 마지막은 연결기가 끝내 뜨지 못한 세션이라 첫 말을 넣지 않고 새 세션을 기다린다.
for (const [when, plan] of [
  ["뜨자마자 답하고 죽음", { settleMs: 0, file: "kill-connector" }],
  ["지켜보던 중에 죽음", { settleMs: 2_500, file: "kill-connector" }],
  ["한 번도 뜨지 않음", { settleMs: 0, file: "no-connector" }],
] as const) {
  test(`연결기를 잃은 세션(${when}): 본체 init이 117로 끝나고 새 세션이 한 번 열려 다음 말에 한 번 답하며, 앞 말은 다시 들어가지 않는다`, async () => {
    const w = world();
    const probe = sessionExecutor(w, 9);
    expect(await probe.proc.exited).toBe(94);
    const storeId = readFileSync(join(w.dirs.store, "storage-id"), "utf8").trim();
    const sup = await supervisor(w, storeId);
    const kills = plan.file === "kill-connector";
    writeFileSync(join(w.model.plans, plan.file), "");
    const pod = sessionPod(w, sup.port, kills ? undefined : SHORT_CONNECTOR_LIMIT);
    const answers = () => modelResults(w).filter((r) => r.name === "request_reply");
    const outputs = () => sup.front.received.all().filter((e) => e.header.action === "reply_candidate").map((e) => (e.body as { input_job_id: string }).input_job_id);
    await running(sup);
    await Bun.sleep(plan.settleMs);
    const first = kills ? await sup.front.submit([["request_reply", { text: "하나" }]]) : null;
    if (first !== null) await until(() => answers().length === 1, "첫 답");

    await until(() => beats(sup, "sent").length === 2, "새 세션", 20_000);
    expect(pod.bodyExits).toEqual([117]);
    expect(beats(sup, "stopped").map((e) => e.fields.stops)).toEqual(["broken_report:stop_sent"]);

    const second = await sup.front.submit([["request_reply", { text: "둘" }]]);
    const expected = first === null ? [second.jobId] : [first.jobId, second.jobId];
    await until(() => answers().length === expected.length, "다음 말의 답", 20_000);
    // 새 세션이 열린 뒤에도 감시 간격과 유예보다 오래 두어, 되풀이해 끝내거나 앞 말을 다시 넣지 않는지 본다.
    await Bun.sleep(CONNECTOR_WATCH.watchEveryMs + CONNECTOR_WATCH.settleMs + 1_000);
    expect(answers().map(textOf)).toEqual(expected.map(() => expect.objectContaining({ outcome: "ok" })));
    expect(outputs()).toEqual(expected);
    if (first !== null) expect(arrivals(w, first.bytes)).toBe(1);
    expect(arrivals(w, second.bytes)).toBe(1);
    expect(beats(sup, "sent")).toHaveLength(2);
    expect(pod.bodyExits).toEqual([117]);
    expect(pod.controlExits).toEqual([94]);
    expect(pod.said("이 깨졌다(main_exited")).toBe(1);
  }, 90_000);
}
