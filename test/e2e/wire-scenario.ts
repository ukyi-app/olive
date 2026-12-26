// 작성 역할이 없는 조립에서 세션 한 번과 진단 한 번을 돌려, 두 실행기의 연결에 오간 틀을 차례대로 표준 출력에 낸다(wire-parity.test.ts가 대조한다).
// 실제: 감독 조립(세션 정책, 실제 현관, 진단 설정), 상호 TLS, 세션 실행기 조립, 작업자 실행기, 저장소와 장부.
// 가짜: 현관(session-world.ts), 본체 포트, 역할 프로그램의 띄우기, 시계와 타이머, 난수(wire-seed.ts).
// 시계는 쪽마다 하나이고 읽을 때마다 1ms 간다. 그래서 시계를 읽는 차례나 수가 달라지면 그 뒤 봉투의 시각이나 바이트가 달라진다.
// 이름이 *.test.ts가 아니라 전체 시험에 들지 않는다. 혼자 돌리는 방법과 기대값을 다시 만드는 방법은 wire-parity.test.ts에 있다.
// 함정: 시각은 여기서만 옮긴다. 옮기기 전에 끝나지 않은 입출력(wire-inflight.ts)이 없고, 아무도 시계를 읽지 않고 틀도 오가지 않을 때까지
// 기다려야 실행마다 같은 열이 나온다. 디스크 쓰기가 끝나기 전에 옮기면 그 뒤의 영수증이 늦은 시각을 달고, 다음 배정 박자가 밀린다.
import { test } from "bun:test";
import { createHash, createPublicKey } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createBriefInbox } from "../../src/executor/brief-inbox.ts";
import { createCredentialInbox } from "../../src/executor/credential-inbox.ts";
import { ExecutorLink } from "../../src/executor/link.ts";
import { createExecutorSocket } from "../../src/executor/socket.ts";
import { ExecutorStore } from "../../src/executor/store.ts";
import { WorkerExecutor } from "../../src/executor/worker.ts";
import { sessionSettingsFromEnv } from "../../src/session/config.ts";
import { settleGeneration } from "../../src/session/generation.ts";
import { startSessionExecutor } from "../../src/session/runtime.ts";
import type { BodyPort, InsertTicket, ToolHandler } from "../../src/session/start.ts";
import { SessionStore } from "../../src/session/store.ts";
import { createTlsClient, type TlsClientOptions } from "../../src/transport/tls-client.ts";
import { FakeCleanup, FakeSpace, scratch } from "../executor/support.ts";
import { executorKey } from "../supervisor/runtime/boot-world.ts";
import { EKU_CLIENT, EKU_SERVER, issue, type Pki, SUPERVISOR_DNS, SUPERVISOR_URI } from "../transport/certs.ts";
import { cleanUp, cleanups, DIAGNOSIS_TARGET, HOST, POLICY, supervisor, world } from "./session-world.ts";
import { movement, tracked, unfinished } from "./wire-inflight.ts";

const PROFILE = "profile-1";
const BASE = 1_800_000_000_000;
const SETTINGS = { programLimitMs: 300_000, assignDeadlineMs: 420_000, runTokens: 200_000, outputTokens: 12_000, queryLimit: 60, requestTokens: 200_000, briefProfile: PROFILE };
const MEMO = { role: "diagnosis", outcome: "completed", summary: "관찰: 파드 하나가 다시 떴다", items: [{ kind: "finding", text: "추정: 메모리 상한" }], refs: [] };
const utf8 = (text: string) => new TextEncoder().encode(text);

// 시계를 읽거나 틀이 오갈 때마다 는다. 멈춰 있고 끝나지 않은 입출력도 없으면 두 쪽이 다 할 일을 마친 것이다.
let activity = 0;

function side() {
  let at = 0;
  const timers = new Set<{ due: number; fire: () => void }>();
  const read = () => (activity++, ++at);
  return {
    wall: () => BASE + read(),
    mono: read,
    peek: () => BASE + at,
    setTimer(ms: number, fire: () => void) {
      const timer = { due: at + ms, fire };
      timers.add(timer);
      return () => void timers.delete(timer);
    },
    random: { bytes: (length: number) => crypto.getRandomValues(new Uint8Array(length)) },
    // 시각을 옮기고, 그 사이에 기한이 된 타이머를 이른 것부터 부른다. 부른 뒤 새로 건 것은 다음에 본다.
    async advanceTo(target: number) {
      at = Math.max(at, target);
      for (const timer of [...timers].filter((t) => t.due <= at).sort((a, b) => a.due - b.due)) {
        if (!timers.delete(timer)) continue;
        timer.fire();
        await settle();
      }
    },
  };
}

const QUIET_MS = 15;
// 이만큼 움직임 없이 남은 입출력은 오지 않을 것으로 본다. 시각을 옮기지 않고 무엇이 남았는지 말하며 실패한다.
const STUCK_MS = 20_000;
async function settle() {
  const moved = () => activity + movement();
  let since = performance.now();
  for (;;) {
    const seen = moved();
    await Bun.sleep(QUIET_MS);
    if (seen !== moved()) since = performance.now();
    else if (unfinished().length === 0) return;
    else if (performance.now() - since > STUCK_MS) throw new Error(`끝나지 않은 입출력: ${unfinished().join(", ")}`);
  }
}

const clocks = { supervisor: side(), session: side(), diagnosis: side() };
Date.now = clocks.supervisor.peek;

// 세 쪽의 시각을 같은 눈금으로 옮긴다. 조건이 참이 될 때까지 되풀이한다. 눈금은 한 걸음에 시계를 읽는 수보다 넓어야 한다:
// 많이 읽는 쪽이 앞서가면 다른 쪽이 그 봉투를 미래에 낸 것으로 보고 버린다.
let reached = 0;
async function advanceUntil(ready: () => boolean, what: string, stepMs = 100) {
  for (let i = 0; ; i++) {
    await settle();
    if (ready()) return;
    if (i > 400) throw new Error(`${what}이(가) 오지 않았다`);
    reached += stepMs;
    for (const clock of Object.values(clocks)) await clock.advanceTo(reached);
  }
}

type Seen = { from: "supervisor" | "executor"; kind: string; at: number | null; sha256: string };
const wires: Record<"session" | "diagnosis", Seen[]> = { session: [], diagnosis: [] };

// 바이트 열을 틀로 자른다(framing.md의 머리 표). 제품의 디코더를 쓰지 않는다: 두 판의 디코더가 다르다.
function tap(into: Seen[], from: Seen["from"]) {
  let rest = Buffer.alloc(0);
  return (chunk: Uint8Array) => {
    activity++;
    rest = Buffer.concat([rest, chunk]);
    while (rest.length >= 4) {
      const kind = rest[0]!;
      const size = 4 + (kind === 0 ? 0 : 100) + rest.readUIntBE(1, 3);
      if (rest.length < size) return;
      const frame = rest.subarray(0, size);
      rest = rest.subarray(size);
      const header = kind === 0 ? (JSON.parse(frame.subarray(4).toString("utf8")) as { header: { action: string; issued_at: number } }).header : null;
      into.push({ from, kind: header?.action ?? `frame-${kind}`, at: header === null ? null : header.issued_at - BASE, sha256: createHash("sha256").update(frame).digest("hex") });
    }
  };
}

function tapped(into: Seen[]) {
  return (options: TlsClientOptions) => {
    const client = createTlsClient(options);
    return {
      close: () => client.close(),
      async connect(signal?: AbortSignal) {
        const verified = await tracked("TLS 연결", client.connect(signal));
        const sent = tap(into, "executor");
        const write = verified.socket.write.bind(verified.socket) as (...args: unknown[]) => boolean;
        verified.socket.write = ((...args: unknown[]) => (sent(args[0] as Uint8Array), write(...args))) as typeof verified.socket.write;
        verified.socket.on("data", tap(into, "supervisor"));
        return verified;
      },
    };
  };
}

// TLS 라이브러리는 프로세스의 실제 시계로 기간을 보고 제품은 넘긴 시계로 본다. 둘 다 들어가게 넓게 잡는다.
function widePki(): Pki {
  const window = { notBefore: new Date("2020-01-01T00:00:00Z"), notAfter: new Date("2049-01-01T00:00:00Z") };
  const ca = issue({ subject: "olive-internal-ca-g1", ca: true, ...window });
  return {
    ca,
    supervisor: (over = {}) => issue({ subject: "supervisor", issuer: ca, ...window, ekus: [EKU_SERVER], uris: [SUPERVISOR_URI], dns: [SUPERVISOR_DNS], ...over }),
    executor: (over = {}) => issue({ subject: "executor", issuer: ca, ...window, ekus: [EKU_CLIENT], ...over }),
  };
}

test("세션 한 번과 진단 한 번", async () => {
  const w = world(widePki());
  const podUid = crypto.randomUUID();
  // 새 파드의 첫 기동은 규칙 확인용 재시작으로 끝난다. 그 기동이 남기는 저장소를 만든다.
  const first = await SessionStore.open(w.dirs.store, { now: clocks.session.wall });
  await settleGeneration(first, { marker: "a".repeat(64), podUid, now: clocks.session.wall() });
  writeFileSync(w.marker, "b".repeat(64));
  const workerStore = await ExecutorStore.open(scratch(), { now: clocks.diagnosis.wall });
  const workerKey = executorKey();
  const sup = await supervisor(w, first.storageId, { settings: SETTINGS, worker: { storeId: workerStore.storageId, publicKeyRaw: workerKey.raw } }, undefined, clocks.supervisor);

  // 진단 실행기. 역할 프로그램은 시나리오가 끝내라고 할 때 끝난다.
  let finish = () => {};
  const ended = new Promise<void>((resolve) => (finish = resolve));
  let spawned = 0;
  const briefs = createBriefInbox();
  let link: ExecutorLink | null = null;
  const credentials = createCredentialInbox({ epoch: () => link?.epoch() ?? null });
  const worker = new WorkerExecutor({
    instance: "1",
    profile: { role: "diagnosis", revision: PROFILE, program: process.execPath, argv: [], cwd: scratch(), env: { LANG: "C.UTF-8" }, credentialEnv: "CLAUDE_CODE_OAUTH_TOKEN", stdin: "brief" },
    policyRevision: POLICY,
    store: workerStore,
    signingKey: workerKey.privateKey,
    supervisorKey: createPublicKey(w.keys.v1.publicKey.export({ type: "spki", format: "pem" }).toString()),
    credentials,
    briefs,
    cleanup: new FakeCleanup(),
    space: new FakeSpace(),
    launcher: {
      async run(_plan, _signal, hooks) {
        spawned++;
        hooks.spawned({ pid: 1, exited: ended, signal: () => {} });
        await ended;
        hooks.exited?.();
        return { exit: { code: 0, signal: null }, stdout: utf8(JSON.stringify(MEMO)), overflow: false };
      },
    },
    podUid,
    now: clocks.diagnosis.wall,
  });
  link = new ExecutorLink(worker, { now: clocks.diagnosis.wall });
  const leaf = w.pki.executor({ uris: [`spiffe://olive.internal/ns/${DIAGNOSIS_TARGET.namespace}/executor/${DIAGNOSIS_TARGET.target}`] });
  const timer = { set: (fire: () => void, ms: number) => clocks.diagnosis.setTimer(ms, fire), clear: (cancel: unknown) => (cancel as () => void)() };
  const made = createExecutorSocket({
    client: tapped(wires.diagnosis)({ address: HOST, port: sup.port, supervisorDnsName: SUPERVISOR_DNS, supervisorUri: SUPERVISOR_URI, material: { certificatePem: leaf.pem, privateKeyPem: leaf.keyPem, trustBundlePem: w.pki.ca.pem }, now: clocks.diagnosis.wall }) as ReturnType<typeof createTlsClient>,
    link,
    inbox: credentials,
    briefs,
    policy: { initialDelayMs: 50, maxDelayMs: 200, multiplier: 2, jitterRatio: 0 },
    receive: { maxQueuedBytes: 262_144 },
    timer,
    random: () => 0,
    expiry: { now: clocks.diagnosis.wall, timer },
  });
  if (!made.ok) throw new Error(made.reason);
  cleanups.push(() => made.socket.stop());
  made.socket.start();
  const tick = () => {
    link!.tick();
    worker.tick();
    clocks.diagnosis.setTimer(1_000, tick);
  };
  tick();
  await advanceUntil(() => wires.diagnosis.some((frame) => frame.kind === "hello"), "진단 실행기의 인사");

  // 세션 실행기. 본체는 곧 뜨고 받은 입력을 그대로 받으며, 도구는 시나리오가 부른다.
  const parsed = sessionSettingsFromEnv({
    OLIVE_INSTANCE: "0", OLIVE_POLICY_REVISION: POLICY, OLIVE_PROFILE_REVISION: PROFILE, OLIVE_SUPERVISOR_ADDR: `${HOST}:${sup.port}`, OLIVE_SUPERVISOR_SERVER_NAME: SUPERVISOR_DNS, OLIVE_SUPERVISOR_URI: SUPERVISOR_URI,
    OLIVE_STORE_DIR: w.dirs.store, OLIVE_TLS_DIR: w.dirs.tls, OLIVE_TRUST_DIR: w.dirs.trust, OLIVE_SIGNING_KEY_FILE: w.signingKey, OLIVE_POD_UID: podUid,
  });
  if (!parsed.ok) throw new Error(parsed.name);
  let call: ToolHandler | null = null;
  const inserted: string[] = [];
  const bodyPort: BodyPort = {
    launch: async () => ({ kind: "started" }),
    insert: {
      read: async () => ({ kind: "ready", ticket: {} as InsertTicket }),
      send: async ({ text }) => (inserted.push(text), { kind: "inserted" }),
    },
    attachTools: (handler) => void (call = handler),
  };
  const started = await startSessionExecutor(
    { ...parsed.settings, generationMarker: w.marker },
    {
      readText: (path) => tracked("Bun.file", Bun.file(path).text()),
      openStore: (dir, now) => SessionStore.open(dir, { now }),
      createTlsClient: tapped(wires.session),
      wallNow: clocks.session.wall,
      monoNow: clocks.session.mono,
      setTimer: clocks.session.setTimer,
      random: () => 0,
      log: () => {},
      bodyPort,
    },
  );
  if (!started.ok) throw new Error(`${started.step} ${started.reason}`);
  cleanups.push(() => started.running.stop());

  async function tool(name: string, args: unknown): Promise<Record<string, unknown>> {
    let answer: Record<string, unknown> | null = null;
    void call!(name, utf8(JSON.stringify(args)), new AbortController().signal).then((reply) => (answer = reply.kind === "result" ? (JSON.parse(new TextDecoder().decode(reply.value)) as Record<string, unknown>) : { error: reply.code }));
    await advanceUntil(() => answer !== null, `${name}의 답`);
    return answer!;
  }

  const answers: unknown[] = [];
  await advanceUntil(() => sup.log.all().some((e) => e.event === "session_input" && e.fields.reason === "no_pending_input"), "running이 된 세션");
  const submitted = sup.front.submit([]);
  await advanceUntil(() => inserted.length === 1, "본체에 들어간 입력");
  await submitted;
  const asked = await tool("start_worker", { role: "diagnosis", task: { purpose: "diagnose", brief: "파드가 왜 다시 떴는지 찾는다" } });
  answers.push(asked.outcome);
  await advanceUntil(() => wires.diagnosis.some((frame) => frame.kind === "receipt_started"), "진단의 시작");
  // 도는 동안의 임대 연장까지 본다.
  await advanceUntil(() => wires.diagnosis.filter((frame) => frame.kind === "run_renew").length > 0, "임대 연장", 1_000);
  finish();
  await advanceUntil(() => wires.diagnosis.some((frame) => frame.kind === "report_result"), "진단의 결과");
  for (;;) {
    const result = await tool("worker_result", { ref: asked.ref });
    if (result.outcome === "ok") {
      answers.push(result);
      break;
    }
    if (answers.push(result.reason) > 60) throw new Error(`결과가 나오지 않았다: ${JSON.stringify(result)}`);
  }
  answers.push((await tool("request_reply", { text: "답" })).outcome);
  await settle();
  await cleanUp();
  writeFileSync(process.env.OLIVE_WIRE_OUT!, JSON.stringify({ spawned, answers, wires }));
}, 60_000);
