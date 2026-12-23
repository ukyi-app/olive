// 도구 호출의 끝에서 끝: 실제 MCP 연결기 프로세스(src/main/body-mcp.ts) → 실제 경로 유닉스 소켓(tool-socket.ts) → 세션 실행기 조립(runtime.ts,
// tools.ts) → 루프백의 실제 상호 TLS 감독 흉내. 본체 포트만 가짜다(launch가 곧 started이고 그때 도구 소켓을 연다).
// 기대값의 근거: 계약 src/contract/session-io.md(tool_call·tool_result 동작 표, 값 틀, "도구 호출은 연결을 넘지 않는다"), 감독 쪽 기록이
// 세션 실행기에 요구한 문장(tool_call에는 지금 답이 없으니 call_id마다 기다림 한도를 두고 넘으면 unavailable, 같은 call_id를 다시 보내지
// 않음), 설계 2.5(실행기가 run_id·처리 중 입력을 붙임), 작업 계약 3·4(원문은 값 틀로만, 실패마다 다른 이름, 멈추는 중이면 받지 않음).
import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type * as tls from "node:tls";
import { checkValue, sealSessionEnvelope, type ToolCall, valueDigestOf, valueMetaOf, verifySessionEnvelope } from "../../src/contract/session-io/index.ts";
import type { Envelope } from "../../src/contract/v1/index.ts";
import { GENERATION_TARGET } from "../../src/main/agent-install.ts";
import { type SessionSettings, sessionSettingsFromEnv } from "../../src/session/config.ts";
import { markerDigest, settleGeneration } from "../../src/session/generation.ts";
import { TOOL_SOCKET } from "../../src/session/relay-layout.ts";
import { type SessionDeps, startSessionExecutor } from "../../src/session/runtime.ts";
import type { BodyPort, InsertTicket, ToolHandler } from "../../src/session/start.ts";
import { SessionStore } from "../../src/session/store.ts";
import { serveTools, type ToolSocket } from "../../src/session/tool-socket.ts";
import { TOOL_WAIT_MS } from "../../src/session/tools.ts";
import { startTlsServer, type TlsServer } from "../../src/supervisor/transport/tls-server.ts";
import { createSessionFrameDecoder, encodeCredentialFrame, encodeFrame, encodeValueFrame } from "../../src/transport/framing.ts";
import { createTlsClient } from "../../src/transport/tls-client.ts";
import { makePki, SUPERVISOR_DNS, SUPERVISOR_URI } from "../transport/certs.ts";
import { Clock, fromSupervisor, POD_UID, scratch, sha256, supervisorKeys, until } from "../executor/support.ts";

const pki = makePki();
const leaf = pki.executor();
const signing = generateKeyPairSync("ed25519");
const pemOf = (key: { export(options: { type: "pkcs8" | "spki"; format: "pem" }): string | Buffer }, type: "pkcs8" | "spki") => String(key.export({ type, format: "pem" }));
const FILES = new Map([
  ["/olive/signing.pem", pemOf(signing.privateKey, "pkcs8")],
  ["/olive/trust/supervisor-signing.pub", pemOf(supervisorKeys.publicKey, "spki")],
  ["/olive/tls/tls.crt", leaf.pem],
  ["/olive/tls/tls.key", leaf.keyPem],
  ["/olive/trust/ca-bundle.pem", pki.ca.pem],
]);
const ENV = {
  OLIVE_INSTANCE: "session",
  OLIVE_POLICY_REVISION: "policy-r1",
  OLIVE_PROFILE_REVISION: "session-profile-r1",
  OLIVE_SUPERVISOR_ADDR: "127.0.0.1:1",
  OLIVE_SUPERVISOR_SERVER_NAME: SUPERVISOR_DNS,
  OLIVE_SUPERVISOR_URI: SUPERVISOR_URI,
  OLIVE_STORE_DIR: "/olive/store",
  OLIVE_TLS_DIR: "/olive/tls",
  OLIVE_TRUST_DIR: "/olive/trust",
  OLIVE_SIGNING_KEY_FILE: "/olive/signing.pem",
  OLIVE_POD_UID: POD_UID,
};
const SECRET = `fake-oauth-${randomUUID()}`;
const RUN_GENERATION = 4;
const ME = process.getuid!();
const ROOT = join(import.meta.dir, "../..");

const cleanups: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const frame = (value: unknown) => {
  const made = encodeFrame(new TextEncoder().encode(JSON.stringify(value)));
  if (!made.ok) throw new Error(made.reason);
  return made.frame;
};
const realTimer = (ms: number, fire: () => void) => {
  const handle = setTimeout(fire, ms);
  return () => clearTimeout(handle);
};

interface Seen {
  envelope?: Envelope;
  value?: { id: string; digest: string; value: Uint8Array };
}
interface Peer {
  socket: tls.TLSSocket;
  got: Envelope[];
  // 받은 차례대로의 봉투·값 틀.
  seen: Seen[];
}
interface Timer {
  ms: number;
  fire: () => void;
  done: boolean;
}

// 가짜 본체 포트: launch가 곧 started이고 그때 <중계 폴더>/<이름>/tool.sock을 연다(실제 포트의 openTools와 같은 자리). stop은 한 박자 뒤에 닫는다.
function toolBody(relayDir: string) {
  let handler: ToolHandler | null = null;
  let socket: ToolSocket | null = null;
  const runDir = join(relayDir, randomBytes(16).toString("hex"));
  const port: BodyPort = {
    launch: async () => {
      mkdirSync(runDir, { recursive: true });
      socket = serveTools({ path: join(runDir, TOOL_SOCKET), mode: 0o600, uid: ME, chmod: chmodSync, onCall: handler!, setTimer: realTimer });
      return { kind: "started" };
    },
    insert: { read: () => Promise.resolve({ kind: "ready", ticket: Object.freeze({}) as InsertTicket }), send: () => Promise.resolve({ kind: "inserted" }) },
    attachTools: (h) => (handler = h),
    stop: async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      socket?.close();
    },
  };
  return port;
}

async function boot() {
  const root = scratch("olive-session-tools-");
  const dir = join(root, "store");
  const relayDir = join(root, "relay");
  const marker = sha256(randomUUID());
  {
    const store = await SessionStore.open(dir);
    await settleGeneration(store, { marker: sha256(randomUUID()), podUid: POD_UID, now: Date.now() });
    await settleGeneration(store, { marker, podUid: POD_UID, now: Date.now() });
    await store.ack(store.unacked().map((event) => event.id));
  }
  const ruleCheckId = (await SessionStore.open(dir)).outboxAll().find((event) => event.action === "report_rule_check")!.id;
  const supervisorLeaf = pki.supervisor();
  const peers: Peer[] = [];
  const server: TlsServer = await startTlsServer({
    host: "127.0.0.1",
    port: 0,
    material: { certificatePem: supervisorLeaf.pem, privateKeyPem: supervisorLeaf.keyPem, trustBundlePem: pki.ca.pem },
    now: Date.now,
    onConnection: (c) => {
      const decoder = createSessionFrameDecoder({ credential: false });
      const peer: Peer = { socket: c.socket, got: [], seen: [] };
      c.socket.on("data", (chunk: Uint8Array) => {
        for (const f of decoder.push(chunk).frames) {
          if (f.kind === "envelope") {
            peer.got.push(f.envelope.value as Envelope);
            peer.seen.push({ envelope: f.envelope.value as Envelope });
          } else if (f.kind === "value") peer.seen.push({ value: f.value });
        }
      });
      peers.push(peer);
    },
  });
  const parsed = sessionSettingsFromEnv({ ...ENV, OLIVE_SUPERVISOR_ADDR: `127.0.0.1:${server.port}` });
  if (!parsed.ok) throw new Error(parsed.name);
  const settings: SessionSettings = { ...parsed.settings, storeDir: dir, timing: { ...parsed.settings.timing, tickMs: 60_001 } };
  const timers: Timer[] = [];
  const logs: string[] = [];
  const deps: SessionDeps = {
    readText: async (path) => {
      const text = path === GENERATION_TARGET ? marker : FILES.get(path);
      if (text === undefined) throw new Error("ENOENT");
      return text;
    },
    openStore: (d, now) => SessionStore.open(d, { now }),
    createTlsClient,
    wallNow: Date.now,
    monoNow: () => performance.now(),
    setTimer: (ms, fire) => {
      const timer: Timer = { ms, fire, done: false };
      timers.push(timer);
      return () => (timer.done = true);
    },
    random: () => 0,
    log: (line) => logs.push(line),
    bodyPort: toolBody(relayDir),
  };
  const started = await startSessionExecutor(settings, deps);
  if (!started.ok) throw new Error(started.reason);
  const running = started.running;
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await running.stop();
    await server.close();
  };
  cleanups.push(stop);
  await until(() => peers.length === 1);
  const clock = new Clock(Date.now());
  const name = running.peer.name;
  const peer = peers[0]!;
  await until(() => peer.got.some((e) => actionOf(e) === "stop_sync_request"));
  const request = peer.got.find((e) => actionOf(e) === "stop_sync_request")!;
  peer.socket.write(frame(fromSupervisor(clock, name, "stop_sync_reply", { challenge: (request.body as { challenge: string }).challenge }, { stop_generation: 0 })));
  await until(() => peer.got.some((e) => actionOf(e) === "hello"));
  return { root, dir, relayDir, marker, ruleCheckId, running, peer, peers, timers, logs, clock, name, stop };
}
type Booted = Awaited<ReturnType<typeof boot>>;

async function startRun(r: Booted): Promise<string> {
  const runId = randomUUID();
  const start = fromSupervisor(
    r.clock,
    r.name,
    "session_start",
    {
      run_id: runId,
      generation_marker_digest: markerDigest(r.marker),
      takeover_receipt_id: null,
      rule_check_id: r.ruleCheckId,
      profile_revision: "session-profile-r1",
      policy_revision: "policy-r1",
      handoff_digest: null,
      credential: { account: "main", method: "subscription", revision: "account-r1", digest: sha256(SECRET) },
    },
    { stop_generation: 0, run_generation: RUN_GENERATION },
  );
  r.peer.socket.write(frame(start));
  await until(() => r.peer.got.some((e) => actionOf(e) === "receipt_accepted"));
  const credential = encodeCredentialFrame(runId, sha256(SECRET), new TextEncoder().encode(SECRET));
  if (!credential.ok) throw new Error(credential.reason);
  r.peer.socket.write(credential.frame);
  await until(() => r.peer.got.some((e) => actionOf(e) === "receipt_started"));
  return runId;
}

// 세션 입력 하나를 넣는다(처리 중 입력이 tool_call에 실리는지 보려고).
async function insertInput(r: Booted, runId: string): Promise<string> {
  const jobId = randomUUID();
  const inputId = randomUUID();
  const bytes = new TextEncoder().encode(`입력 ${randomUUID()}`);
  const meta = sealSessionEnvelope(
    {
      sender: "supervisor",
      recipient: r.name,
      action: "session_input",
      request_id: randomUUID(),
      stop_generation: 0,
      run_generation: RUN_GENERATION,
      issued_at: Date.now(),
      nonce: randomBytes(16).toString("hex"),
      body: { run_id: runId, input_id: inputId, input_job_id: jobId, value_digest: valueDigestOf(bytes), value_length: bytes.length, expires_at: Date.now() + 3_600_000 },
    },
    supervisorKeys.privateKey,
  );
  r.peer.socket.write(frame(meta));
  const value = encodeValueFrame(inputId, valueDigestOf(bytes), bytes);
  if (!value.ok) throw new Error(value.reason);
  r.peer.socket.write(value.frame);
  await until(() => r.peer.got.some((e) => actionOf(e) === "receipt_input"));
  return jobId;
}

// Envelope의 action 타입은 v1 판만 담는다. 세션 입출력 판의 action과 비교하려고 글로 읽는다.
const actionOf = (envelope: Envelope | undefined): string | undefined => envelope?.header.action;

// 감독 쪽 규칙으로 tool_call 메타를 검증하고, 바로 뒤에 온 값 틀을 대조한다.
async function toolCall(r: Booted, runId: string, peer: Peer = r.peer): Promise<{ body: ToolCall; args: Uint8Array; raw: Envelope }> {
  await until(() => peer.seen.some((s) => actionOf(s.envelope) === "tool_call"));
  const at = peer.seen.findIndex((s) => actionOf(s.envelope) === "tool_call");
  await until(() => peer.seen.length > at + 1);
  const raw = peer.seen[at]!.envelope!;
  const value = peer.seen[at + 1]!.value!;
  peer.seen.splice(0, at + 2);
  const verified = await verifySessionEnvelope(raw, {
    now: Date.now(),
    expectedRecipient: "supervisor",
    publicKeyFor: (sender: string) => (sender === r.name ? signing.publicKey : undefined),
    stopGeneration: 0,
    stopSyncChallenge: null,
    runGeneration: (id: string) => (id === runId ? RUN_GENERATION : undefined),
    nonces: { consume: () => true },
  });
  if (!verified.ok || verified.action !== "tool_call") throw new Error(verified.ok ? verified.action : verified.reason);
  expect(checkValue(valueMetaOf("tool_call", verified.body), value)).toEqual({ ok: true });
  return { body: verified.body, args: value.value, raw };
}

function toolResult(r: Booted, call: ToolCall, result: string, options: { digest?: string } = {}) {
  const bytes = new TextEncoder().encode(result);
  const meta = sealSessionEnvelope(
    {
      sender: "supervisor",
      recipient: r.name,
      action: "tool_result",
      request_id: randomUUID(),
      stop_generation: 0,
      run_generation: RUN_GENERATION,
      issued_at: Date.now(),
      nonce: randomBytes(16).toString("hex"),
      body: { call_id: call.call_id, run_id: call.run_id, value_digest: options.digest ?? valueDigestOf(bytes), value_length: bytes.length },
    },
    supervisorKeys.privateKey,
  );
  r.peer.socket.write(frame(meta));
  const value = encodeValueFrame(call.call_id, valueDigestOf(bytes), bytes);
  if (!value.ok) throw new Error(value.reason);
  r.peer.socket.write(value.frame);
}

// 실제 연결기 프로세스. 줄마다 MCP 메시지 하나를 쓰고 같은 id의 답을 기다린다.
function connector(relayDir: string) {
  const proc = Bun.spawn([process.execPath, join(ROOT, "src/main/body-mcp.ts"), relayDir], { stdin: "pipe", stdout: "pipe", stderr: "pipe", env: {} });
  const answers = new Map<number, Record<string, unknown>>();
  const lines: string[] = [];
  void (async () => {
    let buffer = "";
    const decoder = new TextDecoder();
    for await (const chunk of proc.stdout) {
      buffer += decoder.decode(chunk, { stream: true });
      let at: number;
      while ((at = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        lines.push(line);
        const message = JSON.parse(line) as Record<string, unknown>;
        answers.set(message.id as number, message);
      }
    }
  })();
  let next = 1;
  const send = (message: unknown) => {
    proc.stdin.write(`${JSON.stringify(message)}\n`);
    proc.stdin.flush();
  };
  const request = async (method: string, params?: unknown) => {
    const id = next++;
    send({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
    await until(() => answers.has(id), 10_000);
    return answers.get(id)!;
  };
  let ending: Promise<{ code: number; stderr: string; stdout: string }> | undefined;
  const end = () =>
    (ending ??= (async () => {
      try {
        proc.stdin.end();
      } catch {
        // 이미 닫힘
      }
      const code = await proc.exited;
      return { code, stderr: await new Response(proc.stderr).text(), stdout: lines.join("\n") };
    })());
  cleanups.push(end);
  return { proc, request, send, end, lines: () => lines };
}

const call = (c: ReturnType<typeof connector>, name: string, args: unknown) => c.request("tools/call", { name, arguments: args });
const textOf = (answer: Record<string, unknown>) => ((answer.result as { content: { text: string }[] }).content[0]!.text);
const errorOf = (answer: Record<string, unknown>) => {
  const result = answer.result as { isError: boolean; content: { text: string }[] };
  expect(result.isError).toBe(true);
  return (JSON.parse(result.content[0]!.text) as { error: string }).error;
};

function hits(dir: string, value: string): number {
  let count = 0;
  for (const entry of readdirSync(dir, { recursive: true }) as string[]) {
    const path = join(dir, entry);
    const stat = statSync(path, { throwIfNoEntry: false });
    if (stat?.isFile() && readFileSync(path).includes(value)) count++;
  }
  return count;
}

test("도구 호출: 연결기 → 도구 소켓 → tool_call(메타 + 값 틀) → tool_result → 모델의 답. 원문은 봉투·저장소·로그·디스크에 없다", async () => {
  const r = await boot();
  const runId = await startRun(r);
  const jobId = await insertInput(r, runId);
  const c = connector(r.relayDir);
  const init = await c.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } });
  expect((init.result as { protocolVersion: string }).protocolVersion).toBe("2025-06-18");
  c.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  const argText = `답 글 원문 표지 ${randomUUID()}`;
  const resultMark = `결과 원문 표지 ${randomUUID()}`;
  const pending = call(c, "request_reply", { text: argText });
  const got = await toolCall(r, runId);
  // 메타는 실행기가 붙인다: 이 세대에 시작된 실행, 그 실행에 마지막으로 넣은 입력, 모델이 부른 이름.
  expect(got.body).toMatchObject({ run_id: runId, input_job_id: jobId, tool: "request_reply" });
  expect(new TextDecoder().decode(got.args)).toBe(JSON.stringify({ text: argText }));
  expect(JSON.stringify(got.raw)).not.toContain(argText);
  const result = JSON.stringify({ outcome: "ok", tool: "request_reply", note: resultMark });
  toolResult(r, got.body, result);
  const answer = await pending;
  expect(answer.result).toEqual({ content: [{ type: "text", text: result }], isError: false });
  // 같은 call_id를 다시 보내지 않았다.
  expect(r.peer.got.filter((e) => actionOf(e) === "tool_call")).toHaveLength(1);
  const ended = await c.end();
  expect(ended.code).toBe(0);
  await r.stop();
  for (const mark of [argText, resultMark]) {
    expect(hits(r.root, mark)).toBe(0);
    expect(r.logs.join("\n")).not.toContain(mark);
    expect(ended.stderr).not.toContain(mark);
  }
  expect(r.logs.some((line) => line.includes(`도구 호출 ${got.body.call_id}(request_reply): 답을 받았다`))).toBe(true);
});

test("도구 호출: 감독이 답하지 않으면 TOOL_WAIT_MS 뒤 timeout, 끊기면 supervisor_unavailable, 붙지 않은 동안 바로 supervisor_unavailable", async () => {
  const r = await boot();
  const runId = await startRun(r);
  const c = connector(r.relayDir);
  await c.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } });
  // 기다림 한도: 그 호출의 타이머가 TOOL_WAIT_MS로 걸리고, 지나면 timeout이다.
  // 함정: 소켓의 미리 다시 붙기도 같은 ms로 기다린다(RENEW_RECHECK_MS). 호출 뒤에 걸린 것만 본다.
  const from = r.timers.length;
  const first = call(c, "worker_status", { ref: randomUUID() });
  const sent = await toolCall(r, runId);
  expect(sent.body.input_job_id).toBeNull();
  const timer = r.timers.slice(from).find((t) => t.ms === TOOL_WAIT_MS && !t.done)!;
  expect(timer).toBeDefined();
  timer.fire();
  expect(errorOf(await first)).toBe("timeout");
  // 그 뒤에 온 답은 버린다.
  toolResult(r, sent.body, "{}");
  // 기다리는 동안 연결이 끊긴다.
  const second = call(c, "worker_status", { ref: randomUUID() });
  await toolCall(r, runId);
  r.peer.socket.destroy();
  expect(errorOf(await second)).toBe("supervisor_unavailable");
  // 다시 붙기 전: 보내지 않고 바로 답한다.
  expect(errorOf(await call(c, "worker_status", { ref: randomUUID() }))).toBe("supervisor_unavailable");
  expect(r.peers.flatMap((p) => p.got).filter((e) => actionOf(e) === "tool_call")).toHaveLength(2);
});

test("도구 호출: 거절·상한·실행 없음·멈추는 중은 서로 다른 이름이고 감독에 보내지 않는다", async () => {
  const r = await boot();
  const c = connector(r.relayDir);
  await c.request("initialize", { protocolVersion: "2099-01-01", capabilities: {}, clientInfo: { name: "t", version: "0" } });
  // 시작된 실행이 없으면 도구 소켓이 없다(본체가 아직 뜨지 않았다).
  expect(errorOf(await call(c, "worker_status", { ref: randomUUID() }))).toBe("control_unavailable");
  const runId = await startRun(r);
  expect(runId).toBeDefined();
  // 모르는 도구·객체가 아닌 인자는 MCP 오류(-32602)다.
  expect((await call(c, "shell", {})).error).toMatchObject({ code: -32602 });
  expect((await call(c, "request_reply", "text")).error).toMatchObject({ code: -32602 });
  // 인자가 상한을 넘으면 연결기가 보내지 않고 too_large다.
  expect(errorOf(await call(c, "request_reply", { text: "x".repeat(65_536) }))).toBe("too_large");
  // 멈추는 중: 기다리던 호출은 stopping이다.
  const pending = call(c, "worker_status", { ref: randomUUID() });
  await toolCall(r, runId);
  const stopping = r.stop();
  expect(errorOf(await pending)).toBe("stopping");
  await stopping;
  // 멈춘 뒤에는 도구 소켓이 닫혀 연결기가 붙지 못한다.
  expect(errorOf(await call(c, "worker_status", { ref: randomUUID() }))).toBe("control_unavailable");
  expect(r.peer.got.filter((e) => actionOf(e) === "tool_call")).toHaveLength(1);
});
