// 대리 진입점(src/main/role-agent.ts)의 보장: prepare(non-dumpable → PID 1 → 정리 코어 기록)가 소켓보다 먼저이고, 붙으면 hello를 보내고,
// 소켓이 닫히면 linkClosed로 대리가 끝난다. 붙지 못하면 상한까지 다시 붙고 82로 끝난다. 다 못 쓴 바이트는 drain에서 이어 쓴다.
import { expect, test } from "bun:test";
import { AGENT_EXIT, type AgentParts } from "../../src/agent/agent.ts";
import { AgentDecoder, encodeControl } from "../../src/agent/link.ts";
import { type AgentSocketHandlers, type AgentSocketPort, ROLE_AGENT_EXIT, runRoleAgent } from "../../src/main/role-agent.ts";
import { FakeLauncher, FakeRuntime, FakeSpace, FakeWorkspace, RUN, RUN2, settle, startBytes } from "./support.ts";

const PATH = "/run/olive/link/agent.sock";

function parts(order: string[], over: Partial<AgentParts> = {}): AgentParts {
  return {
    selfPid: 1,
    harden: () => (order.push("harden"), true),
    record: async () => (order.push("record"), new FakeSpace()),
    launcher: new FakeLauncher(),
    workspace: new FakeWorkspace(),
    ...over,
  };
}

// 붙은 소켓 자리. write가 돌려줄 수를 시험이 정한다(기본은 다 씀).
class Port implements AgentSocketPort {
  readonly written: Uint8Array[] = [];
  ended = false;
  // 다음 쓰기마다 쓸 최대 바이트 수. 비면 다 쓴다.
  limits: number[] = [];
  // 앞으로 더 받을 바이트 수. 0이면 쓰기마다 0을 돌려준다.
  room = Number.POSITIVE_INFINITY;
  write(bytes: Uint8Array): number {
    const n = Math.min(bytes.length, this.room, this.limits.length > 0 ? this.limits.shift()! : bytes.length);
    this.room -= n;
    this.written.push(bytes.slice(0, n));
    return n;
  }
  end(): void {
    this.ended = true;
  }
  types(): string[] {
    const decoder = new AgentDecoder();
    return this.written.flatMap((bytes) => decoder.push(bytes)).map((message) => message.type);
  }
}

function connector(order: string[], port: Port, failures = 0) {
  const state = { handlers: null as AgentSocketHandlers | null, attempts: 0 };
  const connect = async (path: string, handlers: AgentSocketHandlers) => {
    order.push(`connect ${path}`);
    state.attempts++;
    if (state.attempts <= failures) throw new Error("ENOENT");
    state.handlers = handlers;
    return port;
  };
  return { connect, state };
}

test("대리 진입점: non-dumpable → PID 1 → 정리 코어 기록 → 소켓에 붙음 → hello. 소켓이 닫히면 75로 끝난다", async () => {
  const order: string[] = [];
  const runtime = new FakeRuntime();
  const port = new Port();
  const { connect, state } = connector(order, port);
  const agent = await runRoleAgent({ socketPath: PATH, runtime, parts: parts(order), connect, connectWaitMs: 1_000, retryMs: 100, monoNow: runtime.now });
  expect(agent).not.toBeNull();
  expect(order).toEqual(["harden", "record", `connect ${PATH}`]);
  expect(port.types()).toEqual(["hello"]);
  expect(runtime.exits).toEqual([]);
  state.handlers!.close();
  await settle();
  expect(runtime.exits).toEqual([AGENT_EXIT.link_closed]);
  expect(port.ended).toBe(true);
});

test("대리 진입점: non-dumpable·PID 1·기록 중 하나라도 실패하면 소켓에 붙지 않고 대리의 코드로 끝난다", async () => {
  const cases: [Partial<AgentParts>, number][] = [
    [{ harden: () => false }, AGENT_EXIT.not_hardened],
    [{ selfPid: 7 }, AGENT_EXIT.not_init],
    [{ record: () => Promise.reject(new Error("baseline_not_clean")) }, AGENT_EXIT.space_unavailable],
  ];
  for (const [over, code] of cases) {
    const order: string[] = [];
    const runtime = new FakeRuntime();
    const { connect, state } = connector(order, new Port());
    expect(await runRoleAgent({ socketPath: PATH, runtime, parts: parts(order, over), connect, connectWaitMs: 1_000, retryMs: 100, monoNow: runtime.now })).toBeNull();
    expect(runtime.exits).toEqual([code]);
    expect(state.attempts).toBe(0);
  }
});

test("대리 진입점: 제어가 아직 듣지 않으면 retryMs마다 다시 붙고, 붙으면 hello를 보낸다", async () => {
  const order: string[] = [];
  const runtime = new FakeRuntime();
  const port = new Port();
  const { connect, state } = connector(order, port, 2);
  const running = runRoleAgent({ socketPath: PATH, runtime, parts: parts(order), connect, connectWaitMs: 1_000, retryMs: 100, monoNow: runtime.now });
  await settle();
  expect(state.attempts).toBe(1);
  runtime.advance(100);
  await settle();
  runtime.advance(100);
  expect(await running).not.toBeNull();
  expect(state.attempts).toBe(3);
  expect(port.types()).toEqual(["hello"]);
});

test("대리 진입점: 정리 코어 기록(prepare)이 붙기 상한 안에 돌아오지 않으면 82로 끝나고 소켓에 붙지 않는다", async () => {
  const order: string[] = [];
  const runtime = new FakeRuntime();
  const port = new Port();
  const { connect, state } = connector(order, port);
  const stalled = parts(order, { record: () => new Promise<never>(() => {}) });
  const running = runRoleAgent({ socketPath: PATH, runtime, parts: stalled, connect, connectWaitMs: 250, retryMs: 100, monoNow: runtime.now });
  await settle();
  runtime.advance(249);
  await settle();
  expect(runtime.exits).toEqual([]);
  runtime.advance(1);
  expect(await running).toBeNull();
  expect(runtime.exits).toEqual([ROLE_AGENT_EXIT.unreachable]);
  expect(state.attempts).toBe(0);
  expect(port.written).toEqual([]);
});

test("대리 진입점: 정리 코어 기록의 결과는 받아들이는 때의 시각으로 판정한다: 기한 전 실패는 80, 정각·정각 뒤 실패는 상한 타이머보다 먼저 와도 82, 상한이 먼저 82로 끝낸 뒤의 늦은 실패는 종료를 더하지 않는다", async () => {
  const LIMIT = 60_000;
  for (const finishMs of [LIMIT - 1, LIMIT, LIMIT + 1]) {
    const order: string[] = [];
    const runtime = new FakeRuntime();
    const port = new Port();
    const { connect, state } = connector(order, port);
    const io = Promise.withResolvers<FakeSpace>();
    const base = runtime.t;
    const running = runRoleAgent({ socketPath: PATH, runtime, parts: parts(order, { record: () => io.promise }), connect, connectWaitMs: LIMIT, retryMs: 500, monoNow: () => runtime.t - base });
    // 타이머를 부르지 않고 시계만 옮긴다: 기록 실패가 상한 타이머의 콜백보다 먼저 처리된다.
    runtime.t = base + finishMs;
    io.reject(new Error("EIO"));
    expect(await running).toBeNull();
    expect(runtime.exits, String(finishMs)).toEqual([finishMs < LIMIT ? AGENT_EXIT.space_unavailable : ROLE_AGENT_EXIT.unreachable]);
    expect(state.attempts).toBe(0);
  }
  const order: string[] = [];
  const runtime = new FakeRuntime();
  const port = new Port();
  const { connect, state } = connector(order, port);
  const io = Promise.withResolvers<FakeSpace>();
  const running = runRoleAgent({ socketPath: PATH, runtime, parts: parts(order, { record: () => io.promise }), connect, connectWaitMs: LIMIT, retryMs: 500, monoNow: runtime.now });
  await settle();
  runtime.advance(LIMIT);
  expect(await running).toBeNull();
  io.reject(new Error("EIO"));
  await settle();
  expect(runtime.exits).toEqual([ROLE_AGENT_EXIT.unreachable]);
  expect(state.attempts).toBe(0);
});

test("대리 진입점: 상한 안에 붙지 못하면 82로 끝나고 hello를 보내지 않는다", async () => {
  const order: string[] = [];
  const runtime = new FakeRuntime();
  const port = new Port();
  const { connect, state } = connector(order, port, Number.POSITIVE_INFINITY);
  const running = runRoleAgent({ socketPath: PATH, runtime, parts: parts(order), connect, connectWaitMs: 250, retryMs: 100, monoNow: runtime.now });
  for (let i = 0; i < 5; i++) {
    await settle();
    runtime.advance(100);
  }
  expect(await running).toBeNull();
  expect(runtime.exits).toEqual([ROLE_AGENT_EXIT.unreachable]);
  // 0ms·100ms·200ms에 붙어 보고, 300ms는 상한(250ms)을 넘어 시도하지 않는다.
  expect(state.attempts).toBe(3);
  expect(port.written).toEqual([]);
});

test("대리 진입점: 다 못 쓴 바이트는 사본으로 쥐었다가 drain에서 차례대로 이어 쓴다", async () => {
  const order: string[] = [];
  const runtime = new FakeRuntime();
  const port = new Port();
  // hello 틀의 앞 3바이트만 쓰이고 나머지는 drain을 기다린다.
  port.limits = [3, 0];
  const { connect, state } = connector(order, port);
  await runRoleAgent({ socketPath: PATH, runtime, parts: parts(order), connect, connectWaitMs: 1_000, retryMs: 100, monoNow: runtime.now });
  expect(port.types()).toEqual([]);
  state.handlers!.drain();
  expect(port.types()).toEqual([]);
  state.handlers!.drain();
  expect(port.types()).toEqual(["hello"]);
  expect(runtime.exits).toEqual([]);
});

const MIB = 1_048_576;
// 1MiB 묶음의 조각 틀 전부: 32KiB 조각 32개와, 틀마다 접두 4 + 실행 ID 36 + 지문 64 + 조각 머리 8바이트.
const BUNDLE_FRAMES = MIB + 32 * 112;
const BUNDLE = Uint8Array.from({ length: MIB }, (_, i) => (i * 131 + (i >> 8)) & 0xff);

// 붙은 대리에서 실행 하나를 끝까지 보낸다. 소켓은 hello와 spawned를 받은 뒤로 room만큼만 더 받는다.
// 가짜 띄우기는 출력 상한을 지키지 않으므로, 실제 실행이 낼 수 없는 긴 stdout으로 큐를 상한까지 채울 수 있다.
async function carrying() {
  const runtime = new FakeRuntime();
  const port = new Port();
  const { connect, state } = connector([], port);
  const [launcher, workspace] = [new FakeLauncher(), new FakeWorkspace()];
  workspace.bundleFile = BUNDLE;
  const agent = (await runRoleAgent({ socketPath: PATH, runtime, parts: parts([], { launcher, workspace }), connect, connectWaitMs: 1_000, retryMs: 100, monoNow: runtime.now }))!;
  const run = async (runId: string, artifact: boolean, stdout: Uint8Array, room: number) => {
    agent.receive(startBytes({ run_id: runId, output_bytes: 65_536, ...(artifact ? { artifact: true } : {}) }));
    await settle();
    const call = launcher.calls.at(-1)!;
    call.hooks.spawned({ pid: 7, exited: Promise.resolve(), signal: () => {} });
    port.room = room;
    const before = port.written.length;
    call.resolve({ exit: { code: 0, signal: null }, stdout: stdout.slice(), overflow: false });
    await settle();
    return port.written.slice(before).reduce((sum, bytes) => sum + bytes.length, 0);
  };
  const drain = (room: number) => {
    port.room = room;
    state.handlers!.drain();
  };
  return { agent, runtime, port, run, drain };
}

test("대리 진입점: 소켓이 하나도 받지 않는 동안 출력 64KiB와 묶음 1MiB를 써도 끊지 않고, drain에서 exited까지 그대로 잇는다", async () => {
  const { agent, runtime, port, run, drain } = await carrying();
  const stdout = BUNDLE.slice(7, 7 + 65_536);
  expect(await run(RUN, true, stdout, 0)).toBe(0);
  expect(runtime.exits).toEqual([]);
  // 조금만 빠진 큐에는 아직 조각이 있다. 그때 온 끝내기 요청의 답도 그 뒤에 선다.
  drain(1);
  agent.receive(encodeControl({ type: "terminate", seq: 1 }));
  await settle();
  expect(runtime.exits).toEqual([]);
  drain(500_000);
  drain(Number.POSITIVE_INFINITY);
  const decoder = new AgentDecoder(65_536, true);
  const messages = port.written.flatMap((bytes) => decoder.push(bytes));
  expect(messages.map((message) => message.type)).toEqual(["hello", "spawned", "output", "output", "exited", "terminated"]);
  const output = messages.flatMap((message) => (message.type === "output" ? [Buffer.from(message.data, "base64")] : []));
  expect(Buffer.concat(output).equals(stdout)).toBe(true);
  const exited = messages[4] as { artifact?: unknown; bundle?: Uint8Array };
  expect(exited.artifact).toBe("sent");
  expect(Buffer.from(exited.bundle!).equals(BUNDLE)).toBe(true);
  expect(runtime.exits).toEqual([]);
});

test("대리 진입점: 쥐는 양은 묶음을 청하지 않은 실행이면 1MiB까지, 청한 실행이면 거기에 묶음의 틀만큼 더이고, 1바이트라도 넘으면 75로 끝난다", async () => {
  const stdout = BUNDLE.slice(0, 1_000_000);
  for (const [artifact, held] of [[false, MIB], [true, MIB + BUNDLE_FRAMES]] as const) {
    const total = await (await carrying()).run(RUN, artifact, stdout, Number.POSITIVE_INFINITY);
    for (const [over, exits] of [[0, []], [1, [AGENT_EXIT.link_closed]]] as const) {
      const { runtime, port, run } = await carrying();
      await run(RUN, artifact, stdout, total - held - over);
      expect(runtime.exits, `artifact=${artifact} over=${over}`).toEqual([...exits]);
      expect(port.ended).toBe(over === 1);
    }
  }
});

test("대리 진입점: 묶음이 다 나가 큐가 비면 다음 실행의 상한은 다시 1MiB다", async () => {
  const stdout = BUNDLE.slice(0, 1_000_000);
  const total = await (await carrying()).run(RUN, false, stdout, Number.POSITIVE_INFINITY);
  for (const [over, exits] of [[0, []], [1, [AGENT_EXIT.link_closed]]] as const) {
    const { agent, runtime, run, drain } = await carrying();
    await run(RUN, true, new Uint8Array(65_536), 0);
    drain(Number.POSITIVE_INFINITY);
    agent.receive(encodeControl({ type: "count", seq: 1 }));
    await settle();
    await run(RUN2, false, stdout, total - MIB - over);
    expect(runtime.exits, `over=${over}`).toEqual([...exits]);
  }
});

test("대리 진입점: 받은 조각은 대리에 넘긴 뒤 0으로 채운다. 계약 밖의 바이트면 대리가 77로 끝난다", async () => {
  const order: string[] = [];
  const runtime = new FakeRuntime();
  const { connect, state } = connector(order, new Port());
  await runRoleAgent({ socketPath: PATH, runtime, parts: parts(order), connect, connectWaitMs: 1_000, retryMs: 100, monoNow: runtime.now });
  const chunk = new Uint8Array([0, 0, 0, 2, 0x7b, 0x7d]);
  state.handlers!.data(chunk);
  expect([...chunk]).toEqual([0, 0, 0, 0, 0, 0]);
  await settle();
  expect(runtime.exits).toEqual([AGENT_EXIT.protocol]);
});

test("대리 진입점: 붙는 중인 연결이 상한을 넘기면 기다리지 않고 82로 끝나고, 늦게 돌아온 포트는 hello 없이 닫는다", async () => {
  const order: string[] = [];
  const runtime = new FakeRuntime();
  const port = new Port();
  let finish!: (port: AgentSocketPort) => void;
  let late: AgentSocketHandlers | null = null;
  const connect = (path: string, handlers: AgentSocketHandlers) => {
    order.push(`connect ${path}`);
    late = handlers;
    return new Promise<AgentSocketPort>((resolve) => (finish = resolve));
  };
  const running = runRoleAgent({ socketPath: PATH, runtime, parts: parts(order), connect, connectWaitMs: 1_000, retryMs: 100, monoNow: runtime.now });
  await settle();
  runtime.advance(1_000);
  await settle();
  expect(runtime.exits).toEqual([ROLE_AGENT_EXIT.unreachable]);
  runtime.advance(50);
  finish(port);
  expect(await running).toBeNull();
  await settle();
  expect(port.ended).toBe(true);
  expect(port.written).toEqual([]);
  // 버린 연결을 닫을 때의 닫힘은 대리의 링크 끊김(75)이 되지 않는다.
  late!.close();
  await settle();
  expect(runtime.exits).toEqual([ROLE_AGENT_EXIT.unreachable]);
});

test("대리 진입점: 다시 붙기 타이머가 상한 뒤에 늦게 깨면 더 붙지 않고 82로 끝난다(경과는 단조 시계로 잰다)", async () => {
  const order: string[] = [];
  const runtime = new FakeRuntime();
  const port = new Port();
  const { connect, state } = connector(order, port, 1);
  // 벽시계와 따로 가는 단조 시계: 벽시계가 뒤로 가도 경과가 줄지 않는다.
  let mono = 0;
  const running = runRoleAgent({ socketPath: PATH, runtime, parts: parts(order), connect, connectWaitMs: 250, retryMs: 100, monoNow: () => mono });
  await settle();
  expect(state.attempts).toBe(1);
  runtime.t -= 10_000;
  mono = 300;
  runtime.advance(10_100);
  expect(await running).toBeNull();
  expect(state.attempts).toBe(1);
  expect(runtime.exits).toEqual([ROLE_AGENT_EXIT.unreachable]);
  expect(port.written).toEqual([]);
});
