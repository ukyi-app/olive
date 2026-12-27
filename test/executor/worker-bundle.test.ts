// 작업자 실행기가 받은 변경 묶음을 실제 대리의 파일 자리까지 넘기는지, 묶음이 어긋나면 띄우지 않는지. 링크는 실제 유닉스 소켓이고 프로그램과 파일은 가짜다.
import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { chmodSync } from "node:fs";
import { join } from "node:path";
import { encodeAgent } from "../../src/agent/link.ts";
import { listenForAgent } from "../../src/executor/agent-listener.ts";
import { createBriefInbox } from "../../src/executor/brief-inbox.ts";
import { type BundleInbox, createBundleInbox } from "../../src/executor/bundle-inbox.ts";
import type { AgentLinkSession, RemoteAgent } from "../../src/executor/remote-agent.ts";
import { WorkerExecutor } from "../../src/executor/worker.ts";
import { connectUnix, runRoleAgent } from "../../src/main/role-agent.ts";
import { ARTIFACT_PIECE_MAX_BYTES, type ArtifactPiece, createSessionFrameDecoder } from "../../src/transport/framing.ts";
import { FakeLauncher, FakeRuntime, FakeSpace, FakeWorkspace } from "../agent/support.ts";
import { barrier, fromSupervisor, onDiskRun, type Rig, type RigOptions, rig, scratch, sha256, start, until } from "./support.ts";

const MIB = 1_048_576;
const body = (length: number) => Uint8Array.from({ length }, (_, i) => (i * 131 + (i >> 8)) & 0xff);
const BRIEF = new TextEncoder().encode("리뷰 부탁");
const RESULT = { role: "pr_review", outcome: "completed", summary: "끝", items: [], refs: [] };
const stops: (() => void)[] = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

function pieces(runId: string, bytes: Uint8Array, digest = sha256(bytes)): ArtifactPiece[] {
  const out: ArtifactPiece[] = [];
  for (let at = 0; at < bytes.length; at += ARTIFACT_PIECE_MAX_BYTES) out.push({ runId, digest, total: bytes.length, offset: at, bytes: bytes.slice(at, at + ARTIFACT_PIECE_MAX_BYTES) });
  return out;
}

async function world(options: RigOptions = {}) {
  const [briefs, bundles] = [createBriefInbox(), createBundleInbox()];
  const lines: string[] = [];
  const path = join(scratch("olive-agent-link-"), "agent.sock");
  const attach = (remote: RemoteAgent) => {
    const listening = listenForAgent(remote, { path, mode: 0o600, chmod: chmodSync });
    stops.push(() => listening.stop());
  };
  const r = await rig({ role: "pr_review", briefs, bundles, bundleWaitMs: 5_000, exitWaitMs: 1_000, log: (line) => lines.push(line), remote: { attach }, ...options });
  const runtime = new FakeRuntime();
  runtime.t = r.clock.now();
  const [launcher, workspace] = [new FakeLauncher(), new FakeWorkspace()];
  if (options.remote === undefined) {
    const space = new FakeSpace();
    await runRoleAgent({ socketPath: path, runtime, parts: { selfPid: 1, harden: () => true, record: async () => space, launcher, workspace }, connect: connectUnix, connectWaitMs: 1_000, retryMs: 50, monoNow: () => performance.now() });
    await until(() => r.remote!.state().greeted);
  }
  const begin = async (bundle: Uint8Array, claim = { digest: sha256(bundle), length: bundle.length }) => {
    const { runId } = await start(r, { body: { input_digest: sha256(BRIEF), bundle: claim } });
    briefs.offer(r.link.epoch()!, { id: runId, digest: sha256(BRIEF), value: new Uint8Array(BRIEF) });
    return runId;
  };
  const send = (list: readonly ArtifactPiece[]) => {
    for (const piece of list) bundles.offer(r.link.epoch()!, piece);
  };
  return { r, briefs, bundles, lines, launcher, workspace, begin, send };
}
const exitOf = (r: Rig, runId: string) => r.transport.of("receipt_stopped").filter((e) => e.body.run_id === runId).map((e) => e.body.exit);

test("묶음: 1바이트와 1MiB가 실제 소켓을 지나 역할 컨테이너의 파일이 된 뒤에 프로그램이 뜨고 영수증이 나간다", async () => {
  for (const length of [1, MIB]) {
    const w = await world();
    const runId = await w.begin(body(length));
    const sent = pieces(runId, body(length));
    w.send(sent.slice(0, -1));
    await Bun.sleep(20);
    expect([w.workspace.placed, w.launcher.calls.length]).toEqual([0, 0]);
    w.send(sent.slice(-1));
    await until(() => w.launcher.calls.length === 1);
    expect(w.workspace.input !== null && Buffer.compare(w.workspace.input, body(length))).toBe(0);
    // 우편함에 넘긴 조각은 그 자리에서 지워진다.
    expect(sent.every((piece) => piece.bytes.every((byte) => byte === 0))).toBe(true);
    w.launcher.finish(0, new TextEncoder().encode(JSON.stringify(RESULT)));
    await until(() => exitOf(w.r, runId).length === 1);
    expect(exitOf(w.r, runId)).toEqual(["completed"]);
    expect(w.r.remote!.state()).toMatchObject({ phase: "idle", distrusted: null });
  }
});

const BYTES = body(ARTIFACT_PIECE_MAX_BYTES * 2 + 5);
const BAD: [string, string, (w: Awaited<ReturnType<typeof world>>, runId: string) => void][] = [
  ["바이트가 지문과 다르면", "bundle_mismatch", (w, id) => w.send(pieces(id, body(BYTES.length).fill(7, 9, 10), sha256(BYTES)))],
  ["다른 묶음이면", "bundle_mismatch", (w, id) => w.send(pieces(id, body(9)))],
  ["길이가 지시와 다르면", "bundle_mismatch", (w, id) => w.send(pieces(id, BYTES).map((piece) => ({ ...piece, total: BYTES.length + 1 })))],
  ["조각이 빠지면", "bundle_mismatch", (w, id) => w.send(pieces(id, BYTES).filter((_, i) => i !== 1))],
  ["처음부터 다시 오면", "bundle_mismatch", (w, id) => w.send([...pieces(id, BYTES).slice(0, 1), ...pieces(id, BYTES)])],
  ["다른 실행의 조각이면", "bundle_wrong_run", (w) => w.send(pieces(randomUUID(), BYTES))],
  ["오다 말면", "bundle_missing", (w, id) => w.send(pieces(id, BYTES).slice(0, 2))],
  ["받는 도중 연결이 끝나면", "bundle_connection_closed", (w, id) => (w.send(pieces(id, BYTES).slice(0, 2)), w.bundles.dropEpoch(w.r.link.epoch()!))],
];
for (const [name, reason, act] of BAD) {
  test(`묶음 거절: ${name} 자격을 꺼내지도 띄우지도 않고 failed로 끝나, 다음 실행을 받는다`, async () => {
    const w = await world({ bundleWaitMs: 80 });
    const runId = await w.begin(BYTES);
    act(w, runId);
    await w.r.worker.idle();
    expect([w.launcher.calls.length, w.workspace.placed, w.r.credentials.calls, exitOf(w.r, runId)]).toEqual([0, 0, [], ["failed"]]);
    expect(w.lines).toEqual([`묶음 없이 띄우지 않는다 run=${runId} reason=${reason}`]);
    expect(onDiskRun(w.r.dir, runId).state).toBe("not_started");
    const next = await w.begin(BYTES);
    w.send(pieces(next, BYTES));
    await until(() => w.launcher.calls.length === 1);
  });
}

test("묶음 거절: 다 받은 뒤 자격을 기다리는 사이 조각이 더 오면, 자격이 끝내 오지 않아도 그 자리에서 끝나고 다음 실행을 받는다", async () => {
  const w = await world();
  const hold = barrier();
  w.r.credentials.before = hold.pass;
  const runId = await w.begin(BYTES);
  w.send(pieces(runId, BYTES));
  await hold.entered;
  w.send(pieces(runId, BYTES).slice(0, 1));
  // 자격은 아직 풀지 않았다.
  await w.r.worker.idle();
  expect([w.launcher.calls.length, exitOf(w.r, runId)]).toEqual([0, ["failed"]]);
  expect(w.lines).toEqual([`묶음 없이 띄우지 않는다 run=${runId} reason=bundle_duplicate`]);
  w.r.credentials.before = async () => {};
  const next = await w.begin(BYTES);
  w.send(pieces(next, BYTES));
  await until(() => w.launcher.calls.length === 1);
  hold.open();
});

test("묶음의 상한: 이벤트 루프가 밀려 상한 뒤에 처리된 묶음은 타이머보다 먼저 와도 쓰지 않는다", async () => {
  const w = await world({ bundleWaitMs: 200 });
  const asked = Promise.withResolvers<void>();
  const take = w.bundles.take;
  w.bundles.take = (runId) => {
    asked.resolve();
    return take(runId);
  };
  const runId = await w.begin(BYTES);
  await asked.promise;
  const from = performance.now();
  while (performance.now() - from < 250);
  w.send(pieces(runId, BYTES));
  await w.r.worker.idle();
  expect([w.launcher.calls.length, w.r.credentials.calls, exitOf(w.r, runId)]).toEqual([0, [], ["failed"]]);
});

test("묶음을 받는 중의 취소: 기다림 상한을 채우지 않고 cancelled로 끝나며, 뒤에 온 조각으로 띄우지 않는다", async () => {
  const w = await world({ bundleWaitMs: 20_000 });
  const runId = await w.begin(BYTES);
  w.send(pieces(runId, BYTES).slice(0, 2));
  const from = performance.now();
  await w.r.connection.receive(fromSupervisor(w.r.clock, w.r.worker.name, "task_cancel", { run_id: runId, reason: "requested" }, { stop_generation: 0, run_generation: 1 }));
  await w.r.worker.idle();
  expect(performance.now() - from).toBeLessThan(3_000);
  w.send(pieces(runId, BYTES).slice(2));
  await w.r.worker.idle();
  expect([w.launcher.calls.length, w.workspace.placed, exitOf(w.r, runId)]).toEqual([0, 0, ["cancelled"]]);
});

test("우편함: 다른 연결의 조각은 보지 않고, 어긋난 뒤에는 맞는 묶음이 와도 풀리지 않는다. 버리는 바이트는 0이 된다", async () => {
  const inbox: BundleInbox = createBundleInbox();
  const runId = randomUUID();
  inbox.expect(runId, { digest: sha256(BYTES), length: BYTES.length }, 2);
  for (const piece of pieces(runId, BYTES)) inbox.offer(1, piece);
  expect(inbox.refusal(runId)).toBeNull();
  for (const piece of pieces(runId, BYTES)) inbox.offer(2, piece);
  const held = (await inbox.take(runId))!;
  expect(Buffer.compare(held, BYTES)).toBe(0);
  inbox.forget(runId);
  expect(held.every((byte) => byte === 0)).toBe(true);

  inbox.expect(runId, { digest: sha256(BYTES), length: BYTES.length }, 2);
  inbox.offer(2, pieces(runId, BYTES)[1]!);
  for (const piece of pieces(runId, BYTES)) inbox.offer(2, piece);
  expect([await inbox.take(runId), inbox.refusal(runId)]).toEqual([null, "bundle_mismatch"]);
});

test("프로필과 지시가 어긋나면 접수하지 않는다: 묶음을 받지 않는 리뷰 실행기, 우편함이 없는 실행기", async () => {
  const r = await rig({ role: "pr_review", briefs: createBriefInbox() });
  const { runId } = await start(r, { body: { input_digest: sha256(BRIEF), bundle: { digest: sha256(BYTES), length: BYTES.length } } });
  await r.worker.idle();
  expect([r.launcher.spawned, r.transport.of("receipt_accepted").length, r.store.run(runId)]).toEqual([0, 0, undefined] as never);
  const w = await world();
  const options = (w.r.worker as unknown as { options: ConstructorParameters<typeof WorkerExecutor>[0] }).options;
  expect(() => new WorkerExecutor({ ...options, bundles: undefined })).toThrow("bundle_source_missing");
});

const PULL = { body: { input_digest: sha256(BRIEF), subject: "pull_request" } } as const;

test("bundle_or_pull_request 프로필의 실행기 하나가 두 리뷰를 받는다: PR 리뷰는 묶음을 기다리지 않고 파일 없이 뜨고, 자체 리뷰는 묶음이 와야 뜬다", async () => {
  const w = await world({ inputFile: "bundle_or_pull_request" });
  const { runId } = await start(w.r, PULL);
  w.briefs.offer(w.r.link.epoch()!, { id: runId, digest: sha256(BRIEF), value: new Uint8Array(BRIEF) });
  await until(() => w.launcher.calls.length === 1);
  expect([w.workspace.placed, w.workspace.input]).toEqual([0, null]);
  w.launcher.finish(0, new TextEncoder().encode(JSON.stringify(RESULT)));
  await until(() => exitOf(w.r, runId).length === 1);
  expect(exitOf(w.r, runId)).toEqual(["completed"]);

  const self = await world({ inputFile: "bundle_or_pull_request", bundleWaitMs: 50 });
  const without = await self.begin(BYTES);
  await until(() => exitOf(self.r, without).length === 1);
  expect([exitOf(self.r, without), self.launcher.calls.length, self.lines.some((line) => line.includes("묶음 없이 띄우지 않는다"))]).toEqual([["failed"], 0, true]);
});

test("PR 리뷰를 받는다고 적지 않은 프로필의 실행기는 그 시작을 접수한 뒤 띄우지 않고 까닭을 남기며 바로 닫는다", async () => {
  const w = await world();
  const { runId } = await start(w.r, PULL);
  await until(() => exitOf(w.r, runId).length === 1 || w.r.credentials.calls.length > 0 || w.launcher.calls.length > 0);
  expect([exitOf(w.r, runId), w.r.transport.of("receipt_started").length, w.launcher.calls.length, w.r.credentials.calls.length]).toEqual([["failed"], 0, 0, 0]);
  expect(w.lines).toContain(`PR 리뷰를 띄우지 않는다 run=${runId} reason=pull_request_not_in_profile`);
  // 묶음을 아예 받지 않는 리뷰 프로필도 같다.
  const lines: string[] = [];
  const bare = await rig({ role: "pr_review", briefs: createBriefInbox(), log: (line) => lines.push(line) });
  const other = await start(bare, PULL);
  await bare.worker.idle();
  expect([exitOf(bare, other.runId), bare.launcher.spawned, lines.filter((line) => line.includes("pull_request_not_in_profile")).length]).toEqual([["failed"], 0, 1]);
});

test("섞인 판: 묶음을 모르는 앞 판의 대리는 start를 거절하고 끝나, 프로그램이 뜨지 않고 그 실행이 잠긴다", async () => {
  // 앞 판이 아는 칸. 모르는 칸이 있으면 그 대리는 말없이 끊는다.
  const known = new Set(["argv", "artifact", "credential_digest", "credential_env", "cwd", "deadline_at", "env", "lease_until", "output_bytes", "program", "run_id", "stdin_digest", "type", "v"]);
  let session: AgentLinkSession | null = null;
  const refused: string[][] = [];
  const decoder = createSessionFrameDecoder({ credential: true });
  const attach = (remote: RemoteAgent) => {
    session = remote.connect({
      write: (bytes) => {
        for (const frame of decoder.push(new Uint8Array(bytes)).frames) {
          if (frame.kind !== "envelope") continue;
          const unknown = Object.keys(frame.envelope.value as object).filter((key) => !known.has(key));
          if (unknown.length > 0) refused.push(unknown), queueMicrotask(() => session!.closed());
        }
      },
      close: () => {},
    });
    session!.receive(encodeAgent({ type: "hello" }));
  };
  const w = await world({ exitWaitMs: 100, remote: { attach } });
  const runId = await w.begin(BYTES);
  w.send(pieces(runId, BYTES));
  await w.r.worker.idle();
  expect(refused).toEqual([["input_file"]]);
  expect([w.r.transport.of("receipt_started").length, w.r.transport.of("report_result").length]).toEqual([0, 0]);
  expect([w.r.remote!.state().distrusted, w.r.store.run(runId)!.state]).toEqual(["link_lost_mid_run", "unknown_running"]);
});
