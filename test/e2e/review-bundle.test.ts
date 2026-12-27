// 변경 묶음 내려보내기의 종단 시험: 가짜 감독(상호 TLS) → 실제 묶음 보내기 → 실제 작업자 실행기 → 실제 유닉스 소켓 → 실제 대리 → 묶음 파일 →
// 자체 리뷰 역할의 실제 차례(가짜 Codex) → 영수증이 든 결과. 가짜와 그 이유:
// - 감독: 장부와 배정이 없다. 시작, 질문, 자격은 시험이 싣고 묶음만 bundle-send.ts가 싣는다.
// - 프로세스 정리: 호스트의 PID 공간에서 돌므로 띄운 자식의 핸들로만 끝내는 가짜를 쓴다. 작업 공간은 /tmp 대신 임시 폴더다.
import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type * as tls from "node:tls";
import { receiptIn } from "../../src/author/result.ts";
import { digestOf, type Envelope } from "../../src/contract/v1/index.ts";
import { parseResult } from "../../src/contract/v1/result.ts";
import { listenForAgent } from "../../src/executor/agent-listener.ts";
import { INPUT_FILE } from "../../src/executor/bundle-file.ts";
import { type RunningExecutor, startExecutor } from "../../src/executor/runtime.ts";
import { ExecutorStore } from "../../src/executor/store.ts";
import { rootWorkspace } from "../../src/executor/workspace.ts";
import { connectUnix, runRoleAgent } from "../../src/main/role-agent.ts";
import { CODEX_VERSION } from "../../src/reviewer/codex-config.ts";
import { REVIEW_BUNDLE_FILE } from "../../src/reviewer/run.ts";
import { type BundleNote, createBundleDesk } from "../../src/supervisor/dispatch/bundle-send.ts";
import type { WriteFrameOptions } from "../../src/supervisor/transport/server.ts";
import { startTlsServer } from "../../src/supervisor/transport/tls-server.ts";
import { artifactFrames } from "../../src/transport/artifact.ts";
import { createFrameDecoder, encodeCredentialFrame, encodeFrame, encodeValueFrame } from "../../src/transport/framing.ts";
import { createTlsClient } from "../../src/transport/tls-client.ts";
import { Clock, executorKeys, FakeCleanup, fromSupervisor, POD_UID, recordingLauncher, scratch, sha256, supervisorKeys, until } from "../executor/support.ts";
import { fakeToken } from "../reviewer/codex-support.ts";
import { answerOf, inputFor, requestOf } from "../reviewer/role-support.ts";
import { FakeRuntime } from "../agent/support.ts";
import { makePki, SUPERVISOR_DNS, SUPERVISOR_URI } from "../transport/certs.ts";

const pki = makePki();
const stops: (() => unknown)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});
const utf8 = (text: string) => new TextEncoder().encode(text);
const framed = (envelope: Envelope) => {
  const made = encodeFrame(utf8(JSON.stringify(envelope)));
  if (!made.ok) throw new Error(made.reason);
  return made.frame;
};
const headed = (made: ReturnType<typeof encodeValueFrame> | ReturnType<typeof encodeCredentialFrame>) => {
  if (!made.ok) throw new Error(made.reason);
  return made.frame;
};
const pem = (key: { export(options: { type: "pkcs8" | "spki"; format: "pem" }): string | Buffer }, type: "pkcs8" | "spki") => String(key.export({ type, format: "pem" }));

const INPUT = inputFor();
const BRIEF = utf8(JSON.stringify(requestOf(INPUT)));

// 자료에서 지문을 읽어 통과라고 답하는 가짜 Codex.
function fakeCodex(): string {
  const bin = join(scratch("olive-fake-codex-"), "codex");
  writeFileSync(bin, `#!${process.execPath}
if (process.argv[2] === "--version") { console.log("codex-cli ${CODEX_VERSION}"); process.exit(0); }
const answer = ${JSON.stringify(answerOf("", "pass"))};
answer.bundle_digest = /^bundle_digest: (.*)$/m.exec(await Bun.stdin.text())[1];
for (const event of [{ type: "thread.started", thread_id: "t" }, { type: "turn.started" }, { type: "item.completed", item: { id: "i", type: "agent_message", text: JSON.stringify(answer) } }, { type: "turn.completed", usage: {} }]) console.log(JSON.stringify(event));
`);
  chmodSync(bin, 0o755);
  return bin;
}

async function world() {
  const peers: { socket: tls.TLSSocket; got: Envelope[] }[] = [];
  const leaf = pki.supervisor();
  const server = await startTlsServer({
    host: "127.0.0.1", port: 0, material: { certificatePem: leaf.pem, privateKeyPem: leaf.keyPem, trustBundlePem: pki.ca.pem }, now: Date.now,
    onConnection: ({ socket }) => {
      const peer = { socket, got: [] as Envelope[] };
      const decoder = createFrameDecoder();
      socket.on("data", (chunk: Uint8Array) => {
        for (const { value } of decoder.push(chunk).envelopes) {
          const envelope = value as Envelope;
          peer.got.push(envelope);
          // 붙을 때마다 정지 세대를 맞춰 준다.
          if (envelope.header.action === "stop_sync_request") socket.write(framed(fromSupervisor(clock(), running.worker.name, "stop_sync_reply", { challenge: (envelope.body as { challenge: string }).challenge }, { stop_generation: 0 })));
        }
      });
      socket.on("error", () => {});
      peers.push(peer);
    },
  });
  stops.push(() => server.close());
  const clock = () => new Clock(Date.now());

  const root = realpathSync(scratch("olive-review-root-"));
  const own = pki.executor();
  const files: Record<string, string> = {
    profile: JSON.stringify({
      role: "pr_review", revision: "review-r1", program: process.execPath,
      argv: [join(import.meta.dir, "fake-reviewer.ts"), fakeCodex(), join(root, "state"), join(root, "olive-review.bundle"), scratch("olive-review-empty-")],
      cwd: join(root, "work"), env: { LANG: "C.UTF-8", HOME: join(root, "home") }, credentialEnv: "OLIVE_REVIEWER_TOKEN", stdin: "brief", inputFile: "bundle",
    }),
    signingKey: pem(executorKeys.privateKey, "pkcs8"), supervisorKey: pem(supervisorKeys.publicKey, "spki"), certificate: own.pem, privateKey: own.keyPem, trustBundle: pki.ca.pem,
  };
  const cleanup = new FakeCleanup();
  const launcher = recordingLauncher(cleanup);
  const workspace = rootWorkspace(root, join(root, "..", "olive-no-log"));
  // 쓴 순간의 파일을 적는다. 정리가 지우기 전에 본다.
  const placed: { mode: number; same: boolean; spawned: number }[] = [];
  const placeInput = workspace.placeInput;
  workspace.placeInput = (bytes) => {
    placeInput(bytes);
    const path = join(root, "olive-review.bundle");
    placed.push({ mode: statSync(path).mode & 0o777, same: Buffer.compare(readFileSync(path), INPUT.bundle) === 0, spawned: launcher.spawned });
  };
  const agentRuntime = Object.assign(new FakeRuntime(), { now: Date.now, setTimer: (ms: number, fire: () => void) => { const timer = setTimeout(fire, ms); return () => clearTimeout(timer); } });
  const lines: string[] = [];
  const agentSocket = join(scratch("olive-review-link-"), "agent.sock");
  let store: ExecutorStore | undefined;
  const result = await startExecutor(
    {
      role: "pr_review", instance: "worker-1", policyRevision: "policy-r1", supervisor: { address: "127.0.0.1", port: server.port, serverName: SUPERVISOR_DNS, uri: SUPERVISOR_URI },
      storeDir: scratch(), agentSocket, generationMarker: "/olive/generation/marker", podUid: POD_UID, files: Object.fromEntries(Object.keys(files).map((name) => [name, name])) as never,
      timing: { replyWaitMs: 5_000, helloWaitMs: 5_000, helloPollMs: 20, tickMs: 200, stopWaitMs: 2_000, settleWaitMs: 1_500 },
      reconnect: { initialDelayMs: 50, maxDelayMs: 200, multiplier: 2, jitterRatio: 0 }, receive: { maxQueuedBytes: 1_048_576 },
    },
    {
      readText: async (path) => files[path]!,
      openStore: async (dir, now) => (store = await ExecutorStore.open(dir, { now })),
      listenAgent: (remote) => {
        const listening = listenForAgent(remote, { path: agentSocket, mode: 0o600, chmod: chmodSync });
        void runRoleAgent({ socketPath: agentSocket, runtime: agentRuntime, parts: { selfPid: 1, harden: () => true, record: async () => cleanup, launcher, workspace }, connect: connectUnix, connectWaitMs: 2_000, retryMs: 20, monoNow: () => performance.now() });
        return listening;
      },
      createTlsClient, wallNow: Date.now, monoNow: () => performance.now(),
      setTimer: (ms, fire) => { const timer = setTimeout(fire, ms); return () => clearTimeout(timer); },
      random: () => 0, log: (line) => lines.push(line),
    },
  );
  if (!result.ok) throw new Error(result.reason);
  const running: RunningExecutor = result.running;
  stops.push(() => running.stop());
  await until(() => peers.some((peer) => peer.got.some((e) => e.header.action === "hello")));

  const peer = peers[0]!;
  const events = (action: string) => peers.flatMap((each) => each.got).filter((e) => e.header.action === action);
  const token = utf8(fakeToken());
  // 시작을 보내고 접수 영수증을 받아 질문과 자격을 싣는다. 묶음은 부르는 시험이 싣는다.
  const begin = async (claim: { digest: string; length: number }) => {
    const runId = randomUUID();
    const deadline = Date.now() + 600_000;
    peer.socket.write(framed(fromSupervisor(clock(), running.worker.name, "task_start", {
      run_id: runId, role: "pr_review", profile_revision: "review-r1", policy_revision: "policy-r1", snapshot_digest: claim.digest, input_digest: sha256(BRIEF), deadline_at: deadline, budget_tokens: 1_000,
      credential: { account: "main", method: "subscription", revision: "cred-1", digest: sha256(token) }, bundle: claim,
    }, { stop_generation: 0, run_generation: 1 })));
    await until(() => events("receipt_accepted").length === 1);
    peer.socket.write(headed(encodeValueFrame(runId, sha256(BRIEF), BRIEF)));
    peer.socket.write(headed(encodeCredentialFrame(runId, sha256(token), token)));
    const row = {
      runId, role: "pr_review", kind: "worker", state: "preparing", executorId: running.worker.name, snapshotDigest: claim.digest, acceptedReceiptId: "r", stopReceiptId: null, cleanedReceiptId: null, resultDigest: null,
      deadlineAt: deadline, credential: { account: "main", method: "subscription", revision: "cred-1", digest: sha256(token) },
    };
    return { runId, row, accepted: events("receipt_accepted")[0]! };
  };
  const finalize = (runId: string, result: unknown) =>
    peer.socket.write(framed(fromSupervisor(clock(), running.worker.name, "result_finalize", { run_id: runId, outcome: "succeeded", result_digest: digestOf(result), stored_at: Date.now() }, { stop_generation: 0, run_generation: 1 })));
  return { finalize, root, peer, running, launcher, placed, lines, events, begin, state: (runId: string) => store!.run(runId)?.state, runtime: agentRuntime };
}

test("역할이 읽는 자리와 대리가 쓰는 자리는 글자까지 같다", () => {
  expect(INPUT_FILE as string).toBe(REVIEW_BUNDLE_FILE);
});

test("보관한 묶음이 실행기와 대리를 지나 역할의 파일이 되고, 그 묶음의 통과 영수증이 결과로 돌아온다", async () => {
  const w = await world();
  const notes: BundleNote[] = [];
  let row: object | null = null;
  const desk = createBundleDesk({
    isPullRun: () => false,
    server: {
      writeFrame: (_connection: number, _principal: string, frame: Uint8Array, options: WriteFrameOptions) => {
        const stop = options.lastCheck();
        if (stop !== null) return { kind: "not_written", reason: "refused", refusal: stop };
        w.peer.socket.write(frame, (error) => options.settled(error ? "failed" : "flushed"));
        return { kind: "written" };
      },
    } as never,
    ledger: { getRun: () => ({ known: true, value: row }) } as never,
    gate: { stopGeneration: () => 0, intakeOpen: () => true },
    clock: { now: Date.now },
    read: () => ({ status: "ok", bytes: new Uint8Array(INPUT.bundle) }),
    observe: (note) => notes.push(note),
  });
  const made = desk.claim({ runId: randomUUID(), digest: INPUT.bundle_digest });
  if (made.kind !== "ready") throw new Error(made.reason);
  const run = await w.begin(made.claim);
  row = run.row;
  const { header, body } = run.accepted;
  await desk.onReceipt({ connection: 1, verified: { ok: true, action: "receipt_accepted", header, body } } as never, { outcome: "ack", action: "receipt_accepted", id: (body as { receipt_id: string }).receipt_id } as never);
  expect(notes).toEqual([{ kind: "written", connection: 1, runId: run.runId }]);
  await until(() => w.events("report_result").length > 0, 15_000);
  const result = parseResult((w.events("report_result")[0]!.body as { result: unknown }).result, "result");
  expect([result.role, result.outcome, result.items.some(({ text }) => text === "verdict: pass"), receiptIn(result) !== null]).toEqual(["pr_review", "completed", true, true]);
  expect(w.placed).toEqual([{ mode: 0o600, same: true, spawned: 0 }]);
  expect(w.launcher.spawned).toBe(1);
  // 감독이 결과를 보관했다고 알린 뒤에 작업 공간을 비운다.
  w.finalize(run.runId, result);
  await until(() => w.events("receipt_cleaned").length > 0);
  expect([readdirSync(w.root), w.runtime.exits]).toEqual([[], []]);
}, 30_000);

const MIB = 1_048_576;
const huge = new Uint8Array(MIB + 1).fill(3);
const pieces = (runId: string, bytes: Uint8Array, digest = sha256(bytes)) => [...artifactFrames(runId, digest, bytes)];
const REFUSED: [string, { digest: string; length: number }, string, (w: Awaited<ReturnType<typeof world>>, runId: string) => void][] = [
  ["지문이 틀린 묶음", { digest: sha256("다른 묶음"), length: INPUT.bundle.length }, "bundle_mismatch", (w, id) => {
    for (const piece of pieces(id, INPUT.bundle, sha256("다른 묶음"))) w.peer.socket.write(piece);
  }],
  ["1MiB를 넘는 묶음", { digest: sha256(huge), length: MIB }, "bundle_mismatch", (w, id) => {
    for (const piece of pieces(id, huge)) w.peer.socket.write(piece);
  }],
  ["받는 도중 끊긴 연결", { digest: sha256(huge.subarray(1)), length: MIB }, "bundle_connection_closed", (w, id) => {
    w.peer.socket.write(pieces(id, huge.slice(1))[0]!, () => w.peer.socket.destroy());
  }],
];
for (const [name, claim, reason, act] of REFUSED) {
  test(`${name}이면 파일을 쓰지 않고 프로그램도 뜨지 않으며, 실행은 failed로 끝나 자리가 풀린다`, async () => {
    const w = await world();
    const { runId } = await w.begin(claim);
    act(w, runId);
    await until(() => w.events("receipt_stopped").length > 0, 10_000);
    expect(w.events("receipt_stopped")[0]!.body).toMatchObject({ run_id: runId, exit: "failed", remaining_processes: 0 });
    expect([w.launcher.spawned, w.placed, existsSync(join(w.root, "olive-review.bundle")), w.state(runId)]).toEqual([0, [], false, "not_started"]);
    expect(w.lines.filter((line) => line.startsWith("묶음 없이"))).toEqual([`묶음 없이 띄우지 않는다 run=${runId} reason=${reason}`]);
  }, 30_000);
}
