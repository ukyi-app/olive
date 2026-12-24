// 제어가 다시 뜬 뒤 접수만 됐거나 시작된 세션 실행(src/session/start.ts의 recover, 조립은 src/session/runtime.ts)을 실제 파일 저장소로 본다.
// 기대값의 근거: 작업 계약 (다)와 설계 2.6·D-52(띄우지 못하면 report_session_broken(main_exited)을 내고 감독의 session_stop을 기다린다),
// 설계 2.6의 중계 끊김(제어가 다시 뜨면 core와 중계 터미널이 앞 프로세스와 함께 끝나 시작된 실행은 relay_lost),
// 설계 2.7 불변 조건 4(한 세대에 띄우기는 한 번: 다시 띄우지 않는다), store.ts의 계약 파서(보고 본문).
// 앞 세대에 접수만 된 실행은 감독이 발행 + 211초에 정지를 내고 다음 세대가 인수하므로 이 세대는 보고하지 않는다.
// 앞 세대에 시작된 실행은 그런 시한이 없어 이 세대가 보고해야 감독이 정지를 낸다. 계약(report.ts)은 보고의 표식을 깨진 세대에 묶으므로 기대 표식은 그 실행의 것이다.
import { expect, test } from "bun:test";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { GENERATION_TARGET } from "../../src/main/agent-install.ts";
import { createCredentialInbox } from "../../src/executor/credential-inbox.ts";
import { sessionSettingsFromEnv } from "../../src/session/config.ts";
import { markerDigest, settleGeneration } from "../../src/session/generation.ts";
import { SESSION_EXIT, startSessionExecutor } from "../../src/session/runtime.ts";
import { type BodyLaunch, SessionStarter } from "../../src/session/start.ts";
import { type NewSessionEvent, type SessionEvent, SessionStore } from "../../src/session/store.ts";
import { POD_UID, scratch, sha256, supervisorKeys } from "../executor/support.ts";
import { SUPERVISOR_DNS, SUPERVISOR_URI } from "../transport/certs.ts";

const hang = { launch: ({ signal }: { signal: AbortSignal }) => new Promise<BodyLaunch>((resolve) => signal.addEventListener("abort", () => resolve({ kind: "failed", reason: "aborted" }))) };

// 규칙 확인을 마친 저장소와 그 세대의 표식.
async function prepared() {
  const dir = scratch("olive-session-recover-");
  const marker = sha256(randomUUID());
  const store = await SessionStore.open(dir);
  await settleGeneration(store, { marker: sha256(randomUUID()), podUid: POD_UID, now: Date.now() });
  await settleGeneration(store, { marker, podUid: POD_UID, now: Date.now() });
  await store.ack(store.unacked().map((event) => event.id));
  return { dir, marker, store };
}

// 앞 프로세스가 남긴 접수 기록(접수 영수증과 한 commit). started·stop을 주면 그 상태의 실행이다.
async function accepted(store: SessionStore, marker: string, extra: { started?: boolean; stopped?: boolean; takenOver?: boolean; reported?: boolean } = {}) {
  const runId = randomUUID();
  const receiptId = randomUUID();
  const event: NewSessionEvent = {
    id: receiptId,
    action: "receipt_accepted",
    run_id: runId,
    run_generation: 4,
    body: { receipt_id: receiptId, run_id: runId, instruction_request_id: randomUUID(), instruction: "session_start" },
  };
  const start = {
    request_id: (event.body as { instruction_request_id: string }).instruction_request_id,
    digest: sha256("body"),
    marker_digest: markerDigest(marker),
    credential_digest: sha256("credential"),
    receipt_id: receiptId,
    started_receipt_id: extra.started === true ? randomUUID() : null,
    broken_report_id: extra.reported === true ? randomUUID() : null,
  };
  const stops = extra.stopped === true ? [{ request_id: randomUUID(), digest: sha256("stop"), reason: "session_broken" as const, receipt_id: randomUUID(), marker_digest: markerDigest(marker) }] : [];
  expect(await store.commit((doc) => ({ doc: { ...doc, runs: [...doc.runs, { run_id: runId, run_generation: 4, stops, takeover_receipt_id: extra.takenOver === true ? randomUUID() : null, start }] }, events: [event] }))).toBe(true);
  return runId;
}

function starter(store: SessionStore, marker: string) {
  const sent: SessionEvent[] = [];
  const logs: string[] = [];
  const made = new SessionStarter({
    store,
    markerDigest: markerDigest(marker),
    policyRevision: "policy-r1",
    profileRevision: "session-profile-r1",
    bodyPort: hang,
    credentials: createCredentialInbox({ epoch: () => null }),
    timing: { credentialWaitMs: 30_000, bodyStartWaitMs: 120_000 },
    setTimer: () => () => {},
    now: () => 1_800_000_000_000,
    log: (line) => logs.push(line),
    epoch: () => null,
    send: (event) => sent.push(event),
  });
  return { made, sent, logs };
}

// 저장소와 표식으로 세션 실행기 조립을 띄우는 함수. 감독에 붙는 단계 직전에 멈춘다.
function assembly(dir: string, marker: string) {
  const signing = generateKeyPairSync("ed25519");
  const files = new Map<string, string>([
    ["/olive/signing.pem", String(signing.privateKey.export({ type: "pkcs8", format: "pem" }))],
    ["/olive/trust/supervisor-signing.pub", String(supervisorKeys.publicKey.export({ type: "spki", format: "pem" }))],
    ["/olive/tls/tls.crt", "cert"],
    ["/olive/tls/tls.key", "key"],
    ["/olive/trust/ca-bundle.pem", "ca"],
    [GENERATION_TARGET, marker],
  ]);
  const parsed = sessionSettingsFromEnv({
    OLIVE_INSTANCE: "session",
    OLIVE_POLICY_REVISION: "policy-r1",
    OLIVE_PROFILE_REVISION: "session-profile-r1",
    OLIVE_SUPERVISOR_ADDR: "127.0.0.1:1",
    OLIVE_SUPERVISOR_SERVER_NAME: SUPERVISOR_DNS,
    OLIVE_SUPERVISOR_URI: SUPERVISOR_URI,
    OLIVE_STORE_DIR: dir,
    OLIVE_TLS_DIR: "/olive/tls",
    OLIVE_TRUST_DIR: "/olive/trust",
    OLIVE_SIGNING_KEY_FILE: "/olive/signing.pem",
    OLIVE_POD_UID: POD_UID,
  });
  if (!parsed.ok) throw new Error(parsed.name);
  const deps = (io?: { writeDurable: () => Promise<void> }) => ({
    readText: async (path: string) => {
      const text = files.get(path);
      if (text === undefined) throw new Error("ENOENT");
      return text;
    },
    openStore: (dir: string, now: () => number) => SessionStore.open(dir, { now, ...(io === undefined ? {} : { io }) } as never),
    // 감독에 붙는 단계 직전에 멈춘다. recover는 그 앞에서 돈다.
    createTlsClient: () => {
      throw new Error("tls_stop_here");
    },
    wallNow: Date.now,
    monoNow: () => performance.now(),
    setTimer: () => () => {},
    random: () => 0,
    log: () => {},
    bodyPort: hang,
  });
  return (io?: { writeDurable: () => Promise<void> }) => startSessionExecutor(parsed.settings, deps(io));
}

const brokenFor = (store: SessionStore, runId: string) => store.outboxAll().filter((e) => e.action === "report_session_broken" && e.run_id === runId);

test("다시 뜬 제어: 지금 세대에 접수만 된 실행에 report_session_broken(main_exited), 시작된 실행에 relay_lost를 적고, 정지를 받은 실행·앞 세대에 접수만 된 실행과 두 번째 부름에는 내지 않는다", async () => {
  const p = await prepared();
  const stale = await accepted(p.store, p.marker);
  const started = await accepted(p.store, p.marker, { started: true });
  const otherMarker = sha256(randomUUID());
  const previous = await accepted(p.store, otherMarker);
  // 같은 세대에는 정지가 적힌 실행이 있으면 정지 뒤 재시작이 남은 것이라 기동이 94로 끝난다. 정지는 다른 저장소에서 본다.
  const q = await prepared();
  const stoppedRun = await accepted(q.store, q.marker, { stopped: true });

  const s = starter(p.store, p.marker);
  expect(await s.made.recover()).toBe(2);
  const reports = brokenFor(p.store, stale);
  expect(reports).toHaveLength(1);
  const report = reports[0]!;
  expect(report.body).toEqual({ report_id: report.id, run_id: stale, cause: "main_exited", generation_marker_digest: markerDigest(p.marker), observed_at: 1_800_000_000_000 });
  expect(report.run_generation).toBe(4);
  expect(report.acked).toBe(false);
  expect(p.store.run(stale)!.start!.broken_report_id).toBe(report.id);
  const lost = brokenFor(p.store, started);
  expect(lost).toHaveLength(1);
  expect(lost[0]!.body).toEqual({ report_id: lost[0]!.id, run_id: started, cause: "relay_lost", generation_marker_digest: markerDigest(p.marker), observed_at: 1_800_000_000_000 });
  expect(p.store.run(started)!.start!.broken_report_id).toBe(lost[0]!.id);
  expect(s.sent.map((e) => e.id).sort()).toEqual([report.id, lost[0]!.id].sort());
  expect(brokenFor(p.store, previous)).toEqual([]);
  // 다시 띄우지 않는다: 같은 세대에는 접수한 실행이 남아 있어 새 시작은 busy다.
  expect(s.made.held().map((run) => run.run_id).sort()).toEqual([stale, started].sort());

  // 다시 불러도(또 다시 떠도) 더 내지 않는다.
  const again = starter(await SessionStore.open(p.dir), p.marker);
  expect(await again.made.recover()).toBe(0);
  expect(brokenFor(p.store, stale)).toHaveLength(1);
  expect(brokenFor(p.store, started)).toHaveLength(1);

  const t = starter(q.store, q.marker);
  expect(await t.made.recover()).toBe(0);
  expect(brokenFor(q.store, stoppedRun)).toEqual([]);
});

test("새 세대: 앞 세대에 시작된 실행에 그 실행의 표식으로 report_session_broken(main_exited)을 한 번 적고, 접수만 됨·정지 받음·인수됨·이미 보고함에는 내지 않는다", async () => {
  const p = await prepared();
  const before = sha256(randomUUID());
  const started = await accepted(p.store, before, { started: true });
  const others = [
    await accepted(p.store, before),
    await accepted(p.store, before, { started: true, stopped: true }),
    await accepted(p.store, before, { started: true, stopped: true, takenOver: true }),
    await accepted(p.store, before, { started: true, takenOver: true }),
    await accepted(p.store, before, { started: true, reported: true }),
  ];

  const s = starter(p.store, p.marker);
  expect(await s.made.recover()).toBe(1);
  const reports = brokenFor(p.store, started);
  expect(reports).toHaveLength(1);
  const report = reports[0]!;
  expect(report.body).toEqual({ report_id: report.id, run_id: started, cause: "main_exited", generation_marker_digest: markerDigest(before), observed_at: 1_800_000_000_000 });
  expect(report.run_generation).toBe(4);
  expect(p.store.run(started)!.start!.broken_report_id).toBe(report.id);
  expect(s.sent.map((e) => e.id)).toEqual([report.id]);
  for (const other of others) expect(brokenFor(p.store, other)).toEqual([]);
  // 지금 세대가 쥔 실행이 아니다: 인사에 싣지 않는다.
  expect(s.made.held()).toEqual([]);

  // 같은 세대로 다시 떠도, 또 다른 세대로 떠도 더 내지 않는다.
  for (const marker of [p.marker, sha256(randomUUID())]) expect(await starter(await SessionStore.open(p.dir), marker).made.recover()).toBe(0);
  expect(brokenFor(await SessionStore.open(p.dir), started)).toHaveLength(1);
});

test("다시 뜬 제어: 보고를 적지 못하면 recover는 null이고, 조립은 감독에 붙기 전에 저장소 장애(83)로 끝난다. 적으면 붙기 전에 outbox에 있다", async () => {
  const p = await prepared();
  const stale = await accepted(p.store, p.marker);
  const failing = await SessionStore.open(p.dir, { io: { writeDurable: async () => Promise.reject(new Error("EIO")) } } as never);
  expect(await starter(failing, p.marker).made.recover()).toBeNull();
  expect(brokenFor(await SessionStore.open(p.dir), stale)).toEqual([]);

  const boot = assembly(p.dir, p.marker);
  const unsaved = await boot({ writeDurable: async () => Promise.reject(new Error("EIO")) });
  expect(unsaved).toEqual({ ok: false, step: "peer", code: SESSION_EXIT.store, reason: "recover_unsaved" });
  const reached = await boot();
  expect(reached).toMatchObject({ ok: false, step: "tls" });
  expect(brokenFor(await SessionStore.open(p.dir), stale)).toHaveLength(1);
});

test("새 세대: 규칙 확인이 rule_missing인 기동은 앞 세대에 시작된 실행을 보고하지 않고, rule_present인 기동은 붙기 전에 적는다", async () => {
  for (const outcome of ["rule_missing", "rule_present"] as const) {
    const dir = scratch("olive-session-recover-rule-");
    const first = sha256(randomUUID());
    const marker = outcome === "rule_missing" ? first : sha256(randomUUID());
    const store = await SessionStore.open(dir);
    const started = await accepted(store, sha256(randomUUID()), { started: true });
    expect(await settleGeneration(store, { marker: first, podUid: POD_UID, now: Date.now() })).toEqual({ kind: "restart", reason: "rule_probe" });

    expect(await assembly(dir, marker)()).toMatchObject({ ok: false, step: "tls" });
    const after = await SessionStore.open(dir);
    expect(after.rule()!.outcome).toBe(outcome);
    expect(brokenFor(after, started)).toHaveLength(outcome === "rule_missing" ? 0 : 1);
  }
});
