// 역할 컨테이너의 묶음이 대리의 링크를 지나 작업자의 결과와 감독으로 가는 전송까지 닿는지, 받지 못한 묶음이 성공으로 보이지 않는지.
// 판이 섞인 둘(칸을 모르는 앞 판의 대리, 묶음을 청하지 않는 앞 판의 제어)도 여기서 본다.
import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { encodeAgent } from "../../src/agent/link.ts";
import { listenForAgent } from "../../src/executor/agent-listener.ts";
import type { AgentLinkSession, RemoteAgent } from "../../src/executor/remote-agent.ts";
import { type ConnectAgentSocket, connectUnix, runRoleAgent } from "../../src/main/role-agent.ts";
import { artifactFrames, sha256Hex } from "../../src/transport/artifact.ts";
import { createFrameDecoder, createMixedFrameDecoder } from "../../src/transport/framing.ts";
import { FakeLauncher, FakeRuntime, FakeSpace, FakeWorkspace, settle, startBytes } from "../agent/support.ts";
import { fromSupervisor, type Rig, type RigOptions, rig, scratch, start, until } from "./support.ts";

const MIB = 1_048_576;
const body = (length: number) => Uint8Array.from({ length }, (_, i) => (i * 131 + (i >> 8)) & 0xff);
const RESULT = { role: "code_author", outcome: "completed", summary: "끝", items: [], refs: [] };
const NO_BYTES = { role: "code_author", outcome: "failed", summary: "역할 프로그램의 결과 묶음을 맡지 못해 바이트가 없다", items: [], refs: [] };
const bytesOf = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const originals = (r: Rig) => (existsSync(join(r.dir, "artifacts")) ? readdirSync(join(r.dir, "artifacts")) : []);
const reportOf = (r: Rig) => r.transport.of("report_result").at(-1)?.body.result;

const stops: (() => void)[] = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

const author = (options: RigOptions = {}) => rig({ role: "code_author", carries: true, exitWaitMs: 1_000, remote: {}, ...options });

// 실제 대리 핵심과 그 진입점의 실제 유닉스 소켓을 붙인 작업자. 파일과 정리 코어와 프로그램만 가짜다.
async function realAgent(options: RigOptions = {}, connect: ConnectAgentSocket = connectUnix) {
  const path = join(scratch("olive-agent-link-"), "agent.sock");
  const lines: string[] = [];
  const attach = (remote: RemoteAgent) => {
    const listening = listenForAgent(remote, { path, mode: 0o600, chmod: chmodSync });
    stops.push(() => listening.stop());
  };
  const r = await author({ log: (line) => lines.push(line), ...options, remote: { ...options.remote, attach } });
  const runtime = new FakeRuntime();
  runtime.t = r.clock.now();
  const [space, launcher, workspace] = [new FakeSpace(), new FakeLauncher(), new FakeWorkspace()];
  const parts = { selfPid: 1, harden: () => true, record: async () => space, launcher, workspace };
  await runRoleAgent({ socketPath: path, runtime, parts, connect, connectWaitMs: 1_000, retryMs: 50, monoNow: () => performance.now() });
  await until(() => r.remote!.state().greeted);
  const run = async (stdout: unknown = RESULT) => {
    const { runId } = await start(r);
    await until(() => launcher.calls.length === 1);
    launcher.finish(0, bytesOf(stdout));
    return runId;
  };
  return { r, runtime, space, launcher, workspace, lines, run };
}

test("묶음: 역할이 남긴 1바이트와 1MiB가 실제 소켓을 지나 결과의 참조와 원본이 되고, 대리는 비우기 전에 읽는다", async () => {
  for (const length of [1, MIB]) {
    const { r, workspace, runtime, run } = await realAgent();
    workspace.bundleFile = body(length);
    await run();
    await until(() => reportOf(r) !== undefined);
    expect(reportOf(r)).toEqual({ ...RESULT, refs: [{ kind: "artifact", ref: `bytes:${length}`, digest: sha256Hex(body(length)) }] } as never);
    expect(originals(r)).toHaveLength(1);
    expect(workspace.bundleReads).toEqual([0]);
    expect(r.remote!.state()).toMatchObject({ phase: "idle", distrusted: null });
    expect(runtime.exits).toEqual([]);
  }
});

test("묶음: 파일이 없으면 역할의 결과가 그대로 나가고, 규칙에 어긋나면 까닭을 남기고 바이트 없는 실패가 된다", async () => {
  const none = await realAgent();
  await none.run();
  await until(() => reportOf(none.r) !== undefined);
  expect(reportOf(none.r)).toEqual(RESULT as never);
  expect(none.lines).toEqual([]);
  for (const reason of ["link", "too_large", "changed"] as const) {
    const { r, workspace, lines, run } = await realAgent();
    workspace.bundleFile = reason;
    await run();
    await until(() => reportOf(r) !== undefined);
    expect(reportOf(r)).toEqual(NO_BYTES as never);
    expect(lines).toEqual([expect.stringMatching(new RegExp(`^결과 묶음: 맡지 못했다 report=[0-9a-f-]{36} reason=${reason}$`))]);
    expect(originals(r)).toEqual([]);
  }
});

test("묶음: 받지 못했어도 역할이 스스로 실패나 되물음이라고 한 결과는 그대로 나간다(까닭은 기록에 남는다)", async () => {
  for (const outcome of ["failed", "needs_input"]) {
    const own = { ...RESULT, outcome, summary: "역할이 적은 까닭" };
    const { r, workspace, lines, run } = await realAgent();
    workspace.bundleFile = "hard_link";
    await run(own);
    await until(() => reportOf(r) !== undefined);
    expect(reportOf(r)).toEqual(own as never);
    expect(lines).toHaveLength(1);
  }
});

test("묶음: 취소와 겹치면 대리가 읽지 않고, 결과도 원본도 남지 않는다", async () => {
  const { r, space, launcher, workspace } = await realAgent();
  workspace.bundleFile = body(9);
  const { runId } = await start(r);
  await until(() => launcher.calls.length === 1);
  let release!: () => void;
  space.countGate = new Promise<void>((resolve) => (release = resolve));
  launcher.finish(0, bytesOf(RESULT));
  await until(() => space.countCalls === 2);
  await r.connection.receive(fromSupervisor(r.clock, r.worker.name, "task_cancel", { run_id: runId, reason: "requested" }, { stop_generation: 0, run_generation: 1 }));
  await until(() => space.terminations > 0);
  release();
  await r.worker.idle();
  expect(workspace.bundleReads).toEqual([]);
  expect(r.transport.of("receipt_stopped")[0]!.body).toMatchObject({ exit: "cancelled", remaining_processes: 0 });
  expect([r.transport.of("report_result").length, originals(r)]).toEqual([0, []]);
});

test("묶음: 올리는 도중 링크가 끊기면 받은 조각을 쓰지 않고 그 실행은 모름이다", async () => {
  let session: AgentLinkSession | null = null;
  const r = await author({ remote: { attach: (remote) => {
    session = remote.connect({ write: () => {}, close: () => {} });
    session!.receive(encodeAgent({ type: "hello" }));
  } } });
  const { runId } = await start(r);
  await until(() => r.remote!.state().phase === "starting");
  session!.receive(encodeAgent({ type: "spawned", run_id: runId }));
  const [first] = artifactFrames(runId, sha256Hex(body(MIB)), body(MIB));
  session!.receive(first!);
  session!.closed();
  await r.worker.idle();
  expect(r.remote!.state().distrusted).toBe("link_lost_mid_run");
  expect(r.store.run(runId)!.state).toBe("unknown_running");
  expect([r.transport.of("report_result").length, originals(r)]).toEqual([0, []]);
});

// 앞 판의 대리: start의 칸이 정확히 이것일 때만 받고, 아니면 말없이 끊는다.
const OLD_START = ["argv", "credential_digest", "credential_env", "cwd", "deadline_at", "env", "lease_until", "output_bytes", "program", "run_id", "type", "v"];
test("섞인 판: 묶음을 청하는 제어와 칸을 모르는 대리는 프로그램을 띄우지 않고 잠긴다. 청하지 않는 제어의 start는 그 대리가 그대로 받는다", async () => {
  for (const carries of [true, false]) {
    let session: AgentLinkSession | null = null;
    const taken: boolean[] = [];
    const decoder = createMixedFrameDecoder();
    const attach = (remote: RemoteAgent) => {
      session = remote.connect({
        write: (bytes) => {
          for (const frame of decoder.push(new Uint8Array(bytes)).frames) {
            if (frame.kind !== "envelope") continue;
            const message = frame.envelope.value as Record<string, unknown>;
            if (message.type !== "start") continue;
            taken.push(Object.keys(message).sort().join() === OLD_START.join());
            if (!taken.at(-1)) queueMicrotask(() => session!.closed());
          }
        },
        close: () => {},
      });
      session!.receive(encodeAgent({ type: "hello" }));
    };
    const r = await author({ carries, exitWaitMs: 100, remote: { attach } });
    const { runId } = await start(r);
    await r.worker.idle();
    expect(taken).toEqual([!carries]);
    expect(r.transport.of("receipt_started")).toHaveLength(0);
    expect(r.transport.of("report_result")).toHaveLength(0);
    if (carries) expect([r.remote!.state().distrusted, r.store.run(runId)!.state]).toEqual(["link_lost_mid_run", "unknown_running"]);
    else expect(r.remote!.state().distrusted).toBeNull();
  }
});

// 앞 판의 제어는 프로필의 칸은 알지만 링크로 청할 줄 모른다. 대리는 청하지 않은 파일을 보지 않으므로 여기서는 드러나지 않는다: 받는 쪽이
// 영수증 있는 성공에 묶음 참조가 없는 것을 잃은 묶음으로 읽어야 한다(agent.md "섞인 판").
test("섞인 판: 묶음을 청하지 않는 제어와 새 대리는 전과 같이 돌고, 결과에는 묶음 참조가 없다", async () => {
  const { r, workspace, run } = await realAgent({ remote: { artifact: false } });
  workspace.bundleFile = body(9);
  await run();
  await until(() => reportOf(r) !== undefined);
  expect(workspace.bundleReads).toEqual([]);
  expect(reportOf(r)).toEqual(RESULT as never);
  expect(r.remote!.state()).toMatchObject({ phase: "idle", distrusted: null });
});

test("진단 역할은 파일이 있어도 전과 같은 링크 바이트를 쓴다: 조각도 새 칸도 없다", async () => {
  const sent: Uint8Array[] = [];
  const spying: ConnectAgentSocket = async (path, handlers) => {
    const port = await connectUnix(path, handlers);
    return { ...port, write: (bytes) => (sent.push(bytes.slice()), port.write(bytes)) };
  };
  const { r, workspace, run } = await realAgent({ role: "diagnosis", carries: false }, spying);
  workspace.bundleFile = body(9);
  await run({ ...RESULT, role: "diagnosis" });
  await until(() => reportOf(r) !== undefined);
  const decoder = createFrameDecoder();
  const messages = sent.flatMap((bytes) => decoder.push(bytes).envelopes.map(({ value }) => value as Record<string, unknown>));
  expect(messages.map((message) => message.type)).toEqual(["hello", "spawned", "output", "exited", "terminated", "counted"]);
  expect(Object.keys(messages[3]!).sort()).toEqual(["code", "overflow", "run_id", "signal", "stdout_bytes", "type", "v"]);
});

// 대리는 묶음을 한 번에 쓴다. 진입점이 쥘 수 있는 양(1MiB)을 넘으면 링크를 끊으므로, 출력 상한까지 찬 실행의 1MiB도 그 안에 들어야 한다.
test("묶음: 제어가 읽지 않는 동안 출력 64KiB와 묶음 1MiB를 한 번에 써도 대리가 끊지 않는다", async () => {
  const runtime = new FakeRuntime();
  const [space, launcher, workspace] = [new FakeSpace(), new FakeLauncher(), new FakeWorkspace()];
  workspace.bundleFile = body(MIB);
  // 리눅스 유닉스 소켓의 기본 송신 버퍼가 받는 양이다. 그 뒤로는 하나도 받지 않는다.
  let room = 212_992;
  const connect: ConnectAgentSocket = async () => ({ write: (bytes) => { const n = Math.min(room, bytes.length); room -= n; return n; }, end: () => {} });
  const agent = await runRoleAgent({ socketPath: "/x", runtime, parts: { selfPid: 1, harden: () => true, record: async () => space, launcher, workspace }, connect, connectWaitMs: 1_000, retryMs: 50, monoNow: runtime.now });
  agent!.receive(startBytes({ artifact: true, output_bytes: 65_536 }));
  await settle();
  launcher.finish(0, new Uint8Array(65_536));
  await settle();
  expect(workspace.bundleReads).toHaveLength(1);
  expect(runtime.exits).toEqual([]);
});
