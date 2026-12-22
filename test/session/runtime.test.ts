// 세션 실행기 조립을 루프백의 실제 상호 TLS 감독 흉내(src/supervisor/transport/tls-server.ts)에 붙여 본다.
// 기대값의 근거: 주체 이름은 계약(principal.ts의 executor/session/<인스턴스>/<저장소 ID>), 다시 붙기 간격은 작업자 실행기와 같은
// 정책(D-197, 최대 15초, src/main/executor.ts의 RECONNECT), 영수증·보고 본문은 계약 파서(감독 쪽 verifyEnvelope),
// 종료 코드는 SESSION_EXIT(94 전체 재시작, 71 rule_missing), 같은 요청의 재수신은 같은 영수증(transport.ts의 규칙 4)이다.
// 같은 저장소 폴더로 조립을 여러 번 돌리며 세대 표식(init이 쓰는 파일)을 바꾸거나 그대로 둔다.
import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type * as tls from "node:tls";
import { type Envelope, parsePrincipal, verifyEnvelope } from "../../src/contract/v1/index.ts";
import { GENERATION_TARGET } from "../../src/main/agent-install.ts";
import { RECONNECT } from "../../src/main/executor.ts";
import { type SessionSettings, sessionSettingsFromEnv } from "../../src/session/config.ts";
import { markerDigest, settleGeneration, startPermitOf } from "../../src/session/generation.ts";
import { type RunningSession, type SessionDeps, SESSION_EXIT, startSessionExecutor } from "../../src/session/runtime.ts";
import { SessionStore } from "../../src/session/store.ts";
import { startTlsServer, type TlsServer } from "../../src/supervisor/transport/tls-server.ts";
import { createFrameDecoder, encodeFrame } from "../../src/transport/framing.ts";
import { createTlsClient } from "../../src/transport/tls-client.ts";
import { makePki, SUPERVISOR_DNS, SUPERVISOR_URI } from "../transport/certs.ts";
import { Clock, fromSupervisor, POD_UID, scratch, sha256, supervisorKeys, until } from "../executor/support.ts";

const pki = makePki();
const leaf = pki.executor();
const signing = generateKeyPairSync("ed25519");
const pemOf = (key: { export(options: { type: "pkcs8" | "spki"; format: "pem" }): string | Buffer }, type: "pkcs8" | "spki") =>
  String(key.export({ type, format: "pem" }));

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

const newMarker = () => sha256(randomUUID());

// 규칙 확인을 마친 저장소(rule_present 보고를 감독이 이미 확인함)와 그 세대의 표식. 연결·재접속 시험의 출발점이다.
async function preparedStore(): Promise<{ dir: string; marker: string }> {
  const dir = scratch("olive-session-");
  const marker = newMarker();
  const store = await SessionStore.open(dir);
  await settleGeneration(store, { marker: newMarker(), podUid: POD_UID, now: Date.now() });
  await settleGeneration(store, { marker, podUid: POD_UID, now: Date.now() });
  await store.ack(store.unacked().map((event) => event.id));
  return { dir, marker };
}

const FILES = new Map([
  ["/olive/signing.pem", pemOf(signing.privateKey, "pkcs8")],
  ["/olive/trust/supervisor-signing.pub", pemOf(supervisorKeys.publicKey, "spki")],
  ["/olive/tls/tls.crt", leaf.pem],
  ["/olive/tls/tls.key", leaf.keyPem],
  ["/olive/trust/ca-bundle.pem", pki.ca.pem],
]);

interface Peer {
  socket: tls.TLSSocket;
  got: Envelope[];
}

interface Timer {
  ms: number;
  fire: () => void;
  done: boolean;
}

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const frame = (value: unknown) => {
  const made = encodeFrame(new TextEncoder().encode(JSON.stringify(value)));
  if (!made.ok) throw new Error(made.reason);
  return made.frame;
};

// 감독 흉내에 붙은 세션 실행기. hangUp이면 감독 흉내가 받은 연결을 곧바로 끊는다. refuse면 첫 봉투를 받은 뒤 끊는다: 등록표에 없는
// 실행기의 맞춤 요청을 감독 검증이 unknown_sender로 거절하고 그 연결을 닫는 것(transport/connections.ts의 close)과 실행기가 보는 끝이 같다.
// 타이머는 시험이 부를 때만 돈다(가짜 시계).
// dir·marker를 주지 않으면 규칙 확인을 마친 새 저장소다. 기동이 붙기 전에 끝나면(94·71 등) started.ok가 false다.
async function launch(options: { hangUp?: boolean; refuse?: boolean; dir?: string; marker?: string } = {}) {
  const prepared = options.dir === undefined ? await preparedStore() : { dir: options.dir, marker: options.marker! };
  const supervisorLeaf = pki.supervisor();
  const peers: Peer[] = [];
  const server: TlsServer = await startTlsServer({
    host: "127.0.0.1",
    port: 0,
    material: { certificatePem: supervisorLeaf.pem, privateKeyPem: supervisorLeaf.keyPem, trustBundlePem: pki.ca.pem },
    now: Date.now,
    onConnection: (c) => {
      const decoder = createFrameDecoder();
      const peer: Peer = { socket: c.socket, got: [] };
      c.socket.on("data", (chunk: Uint8Array) => {
        for (const e of decoder.push(chunk).envelopes) peer.got.push(e.value as Envelope);
        if (options.refuse && peer.got.length > 0) c.socket.destroy();
      });
      peers.push(peer);
      if (options.hangUp) c.socket.destroy();
    },
  });
  const parsed = sessionSettingsFromEnv({ ...ENV, OLIVE_SUPERVISOR_ADDR: `127.0.0.1:${server.port}` });
  if (!parsed.ok) throw new Error(parsed.name);
  // tick 간격을 다시 붙기 간격과 겹치지 않는 값으로 둔다(시험이 다시 붙기 타이머를 ms로 고른다).
  const settings: SessionSettings = { ...parsed.settings, storeDir: prepared.dir, timing: { ...parsed.settings.timing, tickMs: 60_001 } };
  const timers: Timer[] = [];
  const logs: string[] = [];
  let store: SessionStore | undefined;
  const deps: SessionDeps = {
    readText: async (path) => {
      const text = path === GENERATION_TARGET ? prepared.marker : FILES.get(path);
      if (text === undefined) throw new Error("ENOENT");
      return text;
    },
    openStore: async (dir, now) => (store = await SessionStore.open(dir, { now })),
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
  };
  const started = await startSessionExecutor(settings, deps);
  cleanups.push(() => server.close());
  if (started.ok) cleanups.push(() => started.running.stop());
  return { started, server, peers, timers, logs, settings, dir: prepared.dir, marker: prepared.marker, store: () => store! };
}

async function boot(options: { hangUp?: boolean; refuse?: boolean; dir?: string; marker?: string } = {}) {
  const r = await launch(options);
  if (!r.started.ok) throw new Error(r.started.reason);
  const running: RunningSession = r.started.running;
  return { ...r, running };
}

const retries = (logs: string[]) => logs.flatMap((line) => /^감독 소켓: retry_scheduled\((\d+)ms\)$/.exec(line)?.[1] ?? []).map(Number);

// 맞춤 답을 보내고 인사를 기다린다.
async function syncAndGreet(peer: Peer, name: string, clock: Clock) {
  await until(() => peer.got.some((e) => e.header.action === "stop_sync_request"));
  const request = peer.got.find((e) => e.header.action === "stop_sync_request")!;
  peer.socket.write(frame(fromSupervisor(clock, name, "stop_sync_reply", { challenge: (request.body as { challenge: string }).challenge }, { stop_generation: 0 })));
  await until(() => peer.got.some((e) => e.header.action === "hello"));
  return peer.got.find((e) => e.header.action === "hello")!;
}

test("세션 실행기: 감독에 먼저 붙어 맞춤 요청과 인사를 executor/session/<인스턴스>/<저장소 ID> 주체로 서명해 보낸다", async () => {
  const r = await boot();
  await until(() => r.peers.length === 1);
  const peer = r.peers[0]!;
  const hello = await syncAndGreet(peer, r.running.peer.name, new Clock(Date.now()));
  const expected = `executor/session/session/${r.store().storageId}`;
  expect(peer.got.map((e) => e.header.action)).toEqual(["stop_sync_request", "hello"]);
  for (const envelope of peer.got) {
    expect(envelope.header.sender).toBe(expected);
    expect(parsePrincipal(envelope.header.sender)).toEqual({ kind: "session_executor", instance: "session", storage: r.store().storageId });
  }
  // 감독 쪽 검증 규칙으로 서명을 본다: 실행기 공개 키로 맞고, 다른 키로는 거절된다.
  const context = (key: typeof signing.publicKey) => ({
    now: Date.now(),
    expectedRecipient: "supervisor",
    publicKeyFor: (sender: string) => (sender === expected ? key : undefined),
    stopGeneration: 0,
    stopSyncChallenge: null,
    runGeneration: () => undefined,
    nonces: { consume: () => true },
  });
  const verified = await verifyEnvelope(hello, context(signing.publicKey));
  expect(verified.ok && verified.action).toBe("hello");
  expect(verified.ok && verified.body).toEqual({ profile_revision: "session-profile-r1", policy_revision: "policy-r1", runs: [], unacked_ids: [] });
  const forged = await verifyEnvelope(hello, context(generateKeyPairSync("ed25519").publicKey));
  expect(forged.ok).toBe(false);
  expect(r.running.link.live()).toBe(true);
});

// 운영자가 kubectl logs로 읽어 등록표 줄의 storage 칸에 넣는 기동 기록 줄(README "저장소 ID 기록 줄"). 등록표에 넣기 전의 실행기는
// 감독이 거절하므로, 거절이 되풀이되어도 줄은 감독에 붙기 전에 한 번만 나와야 한다. 기대 값은 저장소 폴더의 storage-id 파일에서 읽는다.
test("세션 실행기: 등록표에 없어 감독이 맞춤 요청마다 연결을 닫아도 store_opened storage=<저장소 ID>가 감독 소켓 기록보다 먼저 한 번만 나온다", async () => {
  const r = await boot({ refuse: true });
  for (let attempt = 1; attempt <= 3; attempt++) {
    await until(() => r.peers.length === attempt && r.peers[attempt - 1]!.socket.destroyed && retries(r.logs).length === attempt);
    r.timers.findLast((t) => !t.done && t.ms === retries(r.logs)[attempt - 1])!.fire();
  }
  await until(() => r.peers.length === 4);
  expect(r.peers.every((peer) => peer.got.length > 0 && peer.got[0]!.header.action === "stop_sync_request")).toBe(true);
  const id = readFileSync(join(r.dir, "storage-id"), "utf8").trim();
  expect(r.logs.filter((line) => line.includes("store_opened"))).toEqual([`store_opened storage=${id}`]);
  expect(r.logs.indexOf(`store_opened storage=${id}`)).toBeLessThan(r.logs.findIndex((line) => line.startsWith("감독 소켓:")));
  expect(parsePrincipal(r.peers[0]!.got[0]!.header.sender)).toEqual({ kind: "session_executor", instance: "session", storage: id });
});

test("세션 실행기: 맞추기 전에 끊기면 다시 붙기 간격이 1초에서 두 배씩 자라 15초에서 멈추고, 간격마다 다시 붙는다(가짜 시계)", async () => {
  const r = await boot({ hangUp: true });
  expect(r.settings.reconnect).toBe(RECONNECT);
  for (let attempt = 1; attempt <= 6; attempt++) {
    await until(() => retries(r.logs).length >= attempt);
    const delay = retries(r.logs)[attempt - 1]!;
    const timer = r.timers.findLast((t) => !t.done && t.ms === delay)!;
    expect(timer).toBeDefined();
    timer.done = true;
    timer.fire();
    await until(() => r.peers.length === attempt + 1);
  }
  // 마지막으로 연 연결도 곧 끊겨 일곱째 간격이 잡힐 수 있다. 처음 여섯과 상한만 본다.
  expect(retries(r.logs).slice(0, 6)).toEqual([1_000, 2_000, 4_000, 8_000, 15_000, 15_000]);
  expect(Math.max(...retries(r.logs))).toBe(15_000);
});

test("세션 실행기: 맞춘 연결이 끊기면 1초 뒤(15초 안) 다시 붙어 새 맞춤 요청부터 다시 한다(가짜 시계)", async () => {
  const r = await boot();
  await until(() => r.peers.length === 1);
  await syncAndGreet(r.peers[0]!, r.running.peer.name, new Clock(Date.now()));
  r.peers[0]!.socket.destroy();
  await until(() => retries(r.logs).length === 1);
  const delay = retries(r.logs)[0]!;
  expect(delay).toBe(1_000);
  expect(delay).toBeLessThanOrEqual(15_000);
  expect(r.running.link.live()).toBe(false);
  r.timers.findLast((t) => !t.done && t.ms === delay)!.fire();
  await until(() => r.peers.length === 2);
  await syncAndGreet(r.peers[1]!, r.running.peer.name, new Clock(Date.now()));
  expect(r.peers[1]!.got.map((e) => e.header.action)).toEqual(["stop_sync_request", "hello"]);
});

test("세션 실행기: 서명이 맞는 session_start를 받아도 기록만 하고 영수증·보고를 내지 않는다", async () => {
  const r = await boot();
  await until(() => r.peers.length === 1);
  const peer = r.peers[0]!;
  const clock = new Clock(Date.now());
  const name = r.running.peer.name;
  await syncAndGreet(peer, name, clock);
  const runId = randomUUID();
  const start = fromSupervisor(
    clock,
    name,
    "session_start",
    {
      run_id: runId,
      generation_marker_digest: sha256("marker"),
      takeover_receipt_id: null,
      rule_check_id: randomUUID(),
      profile_revision: "session-profile-r1",
      policy_revision: "policy-r1",
      handoff_digest: null,
      credential: { account: "main", method: "subscription", revision: "account-r1", digest: sha256("credential") },
    },
    { stop_generation: 0, run_generation: 1 },
  );
  peer.socket.write(frame(start));
  await until(() => r.logs.some((line) => line.startsWith("지시를 받았고 처리하지 않는다(session_start")));
  expect(r.logs).toContain(`지시를 받았고 처리하지 않는다(session_start, 요청 ${start.header.request_id})`);
  // 처리 뒤에 보낼 것이 있었다면 같은 차례 안에 나갔다. 한 번 더 왕복할 시간을 두고 본다.
  await Bun.sleep(200);
  expect(peer.got.map((e) => e.header.action)).toEqual(["stop_sync_request", "hello"]);
  // 저장소에는 출발점의 규칙 확인 보고 하나(확인됨)뿐이다.
  expect(r.store().outboxAll().map((event) => event.action)).toEqual(["report_rule_check"]);
  expect(r.store().unacked()).toEqual([]);
  expect(r.running.link.live()).toBe(true);
});

// 감독 쪽 규칙으로 실행기가 낸 봉투를 검증한다(실행기 공개 키, 감독이 아는 실행의 세대).
function asSupervisor(name: string, envelope: Envelope, runs: Record<string, number> = {}) {
  return verifyEnvelope(envelope, {
    now: Date.now(),
    expectedRecipient: "supervisor",
    publicKeyFor: (sender: string) => (sender === name ? signing.publicKey : undefined),
    stopGeneration: 0,
    stopSyncChallenge: null,
    runGeneration: (runId: string) => runs[runId],
    nonces: { consume: () => true },
  });
}

const after = (peer: Peer, action: string, from = 0) => peer.got.slice(from).filter((e) => e.header.action === action);

test("세션 실행기: 같은 저장소로 두 번 기동하며 표식을 바꾸면 첫 기동은 붙지 않고 94, 둘째 기동이 rule_present 보고를 보낸다", async () => {
  const dir = scratch("olive-session-");
  const [m1, m2] = [newMarker(), newMarker()];
  const first = await launch({ dir, marker: m1 });
  expect(first.started).toMatchObject({ ok: false, step: "generation", code: SESSION_EXIT.restart_all, reason: "rule_probe" });
  expect(SESSION_EXIT.restart_all).toBe(94);
  expect(first.peers).toHaveLength(0);

  const r = await boot({ dir, marker: m2 });
  await until(() => r.peers.length === 1);
  const peer = r.peers[0]!;
  const hello = await syncAndGreet(peer, r.running.peer.name, new Clock(Date.now()));
  await until(() => after(peer, "report_rule_check").length === 1);
  const report = after(peer, "report_rule_check")[0]!;
  const verified = await asSupervisor(r.running.peer.name, report);
  expect(verified.ok).toBe(true);
  const body = verified.ok ? (verified.body as Record<string, unknown>) : {};
  expect(body).toMatchObject({ outcome: "rule_present", first_marker_digest: markerDigest(m1), restarted_marker_digest: markerDigest(m2), start_permit_id: startPermitOf(m2) });
  expect(report.header.run_generation).toBe(0);
  expect((hello.body as { unacked_ids: string[] }).unacked_ids).toEqual([body.report_id as string]);
});

test("세션 실행기: 표식이 그대로면 rule_missing을 보내고 감독의 ack 뒤 71로 끝나며, 다시 기동하면 붙지 않고 71이다", async () => {
  const dir = scratch("olive-session-");
  const m1 = newMarker();
  expect((await launch({ dir, marker: m1 })).started).toMatchObject({ ok: false, code: 94 });
  const r = await boot({ dir, marker: m1 });
  await until(() => r.peers.length === 1);
  const peer = r.peers[0]!;
  const clock = new Clock(Date.now());
  const name = r.running.peer.name;
  await syncAndGreet(peer, name, clock);
  await until(() => after(peer, "report_rule_check").length === 1);
  const report = after(peer, "report_rule_check")[0]!;
  const verified = await asSupervisor(name, report);
  expect(verified.ok && verified.body).toMatchObject({ outcome: "rule_missing", first_marker_digest: markerDigest(m1), restarted_marker_digest: null, start_permit_id: null });
  let ended: number | null = null;
  void r.running.done.then((code) => (ended = code));
  await Bun.sleep(100);
  expect(ended).toBeNull();
  const reportId = (report.body as { report_id: string }).report_id;
  peer.socket.write(frame(fromSupervisor(clock, name, "ack", { ids: [reportId] }, { stop_generation: 0 })));
  expect(await r.running.done).toBe(SESSION_EXIT.rule_missing);
  expect(SESSION_EXIT.rule_missing).toBe(71);

  const again = await launch({ dir, marker: m1 });
  expect(again.started).toMatchObject({ ok: false, step: "generation", code: 71 });
  expect(again.peers).toHaveLength(0);
});

// 모르는 실행의 session_stop을 받아 94로 끝난 저장소를 만든다(세대 m2). 돌려준 값으로 다음 세대를 띄운다.
async function stoppedUnknownRun() {
  const r = await boot();
  await until(() => r.peers.length === 1);
  const peer = r.peers[0]!;
  const clock = new Clock(Date.now());
  const name = r.running.peer.name;
  await syncAndGreet(peer, name, clock);
  const runId = randomUUID();
  const stop = fromSupervisor(clock, name, "session_stop", { run_id: runId, reason: "session_broken" }, { stop_generation: 0, run_generation: 3 });
  peer.socket.write(frame(stop));
  const code = await r.running.done;
  return { r, peer, name, runId, stop, code };
}

test("세션 실행기: 모르는 실행의 session_stop에 접수 영수증을 내고 94로 끝나며, 같은 표식으로는 다시 94, 새 표식의 세대가 그 실행을 인수한다", async () => {
  const { r, peer, name, runId, stop, code } = await stoppedUnknownRun();
  expect(code).toBe(94);
  await until(() => after(peer, "receipt_accepted").length === 1);
  const accepted = after(peer, "receipt_accepted")[0]!;
  const acceptedOk = await asSupervisor(name, accepted, { [runId]: 3 });
  expect(acceptedOk.ok && acceptedOk.body).toEqual({
    receipt_id: (accepted.body as { receipt_id: string }).receipt_id,
    run_id: runId,
    instruction_request_id: stop.header.request_id,
    instruction: "session_stop",
  });
  expect(accepted.header.run_generation).toBe(3);

  // 표식이 그대로면(제어만 다시 뜸) 정지 뒤의 전체 재시작이 없었다.
  const same = await launch({ dir: r.dir, marker: r.marker });
  expect(same.started).toMatchObject({ ok: false, step: "generation", code: 94, reason: "stop_unrestarted" });
  expect(same.peers).toHaveLength(0);

  const m3 = newMarker();
  const next = await boot({ dir: r.dir, marker: m3 });
  await until(() => next.peers.length === 1);
  const peer2 = next.peers[0]!;
  const clock = new Clock(Date.now());
  const hello = await syncAndGreet(peer2, name, clock);
  await until(() => after(peer2, "receipt_session_takeover").length === 1 && after(peer2, "receipt_accepted").length === 1);
  const takeover = after(peer2, "receipt_session_takeover")[0]!;
  const verified = await asSupervisor(name, takeover, { [runId]: 3 });
  const takeoverId = (takeover.body as { receipt_id: string }).receipt_id;
  expect(verified.ok && verified.body).toEqual({
    receipt_id: takeoverId,
    previous_run_id: runId,
    new_generation_marker_digest: markerDigest(m3),
    start_permit_id: startPermitOf(m3),
    taken_over_at: (takeover.body as { taken_over_at: number }).taken_over_at,
  });
  expect(takeover.header.run_generation).toBe(3);
  const acceptedId = (accepted.body as { receipt_id: string }).receipt_id;
  // 같은 파드 안의 교체 세대: 인수와 함께 이 세대의 표식을 실은 rule_present 하나를 낸다(감독이 교체에 쓰는 확인).
  await until(() => after(peer2, "report_rule_check").length === 1);
  const check = after(peer2, "report_rule_check")[0]!;
  const checkOk = await asSupervisor(name, check);
  const ruleId = (check.body as { report_id: string }).report_id;
  expect(checkOk.ok && checkOk.body).toMatchObject({ outcome: "rule_present", first_marker_digest: markerDigest(r.marker), restarted_marker_digest: markerDigest(m3), start_permit_id: startPermitOf(m3) });
  // 다시 보낸 접수 영수증은 같은 본문이고, 인사의 unacked_ids는 순번 차례(접수 → 규칙 확인 → 인수)다.
  expect(after(peer2, "receipt_accepted")[0]!.body).toEqual(accepted.body);
  expect((hello.body as { unacked_ids: string[] }).unacked_ids).toEqual([acceptedId, ruleId, takeoverId]);

  // 감독이 접수만 확인하고 끊긴다: 다시 붙은 연결은 확인되지 않은 규칙 확인과 인수만 다시 보낸다.
  peer2.socket.write(frame(fromSupervisor(clock, name, "ack", { ids: [acceptedId] }, { stop_generation: 0 })));
  await until(() => next.store().event(acceptedId)?.acked === true);
  peer2.socket.destroy();
  await until(() => retries(next.logs).length === 1);
  next.timers.findLast((t) => !t.done && t.ms === retries(next.logs)[0])!.fire();
  await until(() => next.peers.length === 2);
  const peer3 = next.peers[1]!;
  const hello3 = await syncAndGreet(peer3, name, new Clock(Date.now()));
  expect((hello3.body as { unacked_ids: string[] }).unacked_ids).toEqual([ruleId, takeoverId]);
  await until(() => after(peer3, "receipt_session_takeover").length === 1);
  await Bun.sleep(100);
  expect(peer3.got.map((e) => e.header.action)).toEqual(["stop_sync_request", "hello", "report_rule_check", "receipt_session_takeover"]);
  expect(after(peer3, "report_rule_check")[0]!.body).toEqual(check.body);
  expect(after(peer3, "receipt_session_takeover")[0]!.body).toEqual(takeover.body);
  expect(next.store().outboxAll().filter((e) => e.action === "receipt_session_takeover")).toHaveLength(1);
});

test("세션 실행기: 같은 요청 ID·같은 본문의 session_stop을 다시 받으면 같은 접수 영수증을 다시 내고 재시작하지 않는다. 다른 본문이면 영수증이 없다", async () => {
  const { r, name, runId, stop, peer } = await stoppedUnknownRun();
  await until(() => after(peer, "receipt_accepted").length === 1);
  const firstReceipt = after(peer, "receipt_accepted")[0]!;
  const next = await boot({ dir: r.dir, marker: newMarker() });
  await until(() => next.peers.length === 1);
  const peer2 = next.peers[0]!;
  const clock = new Clock(Date.now());
  await syncAndGreet(peer2, name, clock);
  await until(() => after(peer2, "receipt_session_takeover").length === 1);
  const mark = peer2.got.length;
  let ended: number | null = null;
  void next.running.done.then((code) => (ended = code));

  // 감독의 재전송: 같은 요청 ID·같은 본문, 새 nonce·새 시각.
  const resent = fromSupervisor(clock, name, "session_stop", { run_id: runId, reason: "session_broken" }, { stop_generation: 0, run_generation: 3, request_id: stop.header.request_id });
  peer2.socket.write(frame(resent));
  await until(() => after(peer2, "receipt_accepted", mark).length === 1);
  expect(after(peer2, "receipt_accepted", mark)[0]!.body).toEqual(firstReceipt.body);

  // 같은 요청 ID에 다른 본문: 영수증 없이 기록만.
  const conflicting = fromSupervisor(clock, name, "session_stop", { run_id: runId, reason: "daily_rotation" }, { stop_generation: 0, run_generation: 3, request_id: stop.header.request_id });
  peer2.socket.write(frame(conflicting));
  await until(() => next.logs.some((line) => line.startsWith("같은 요청 ID에 다른 본문의 session_stop")));
  await Bun.sleep(200);
  expect(after(peer2, "receipt_accepted", mark)).toHaveLength(1);
  expect(ended).toBeNull();
  expect(next.running.link.live()).toBe(true);
  expect(next.store().run(runId)?.stops).toHaveLength(1);
  expect(next.store().outboxAll().filter((e) => e.action === "receipt_accepted")).toHaveLength(1);
});
