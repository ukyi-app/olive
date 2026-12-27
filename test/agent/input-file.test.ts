// 변경 묶음을 내려받는 start: 링크의 디코더가 온전한 묶음만 내는지, 대리가 그것을 파일로 쓴 뒤에만 띄우고 띄우지 않으면 지우는지.
import { expect, test } from "bun:test";
import { AGENT_EXIT, RoleAgent } from "../../src/agent/agent.ts";
import { ControlDecoder, encodeControl, LinkError } from "../../src/agent/link.ts";
import { LaunchFailed } from "../../src/executor/launcher.ts";
import { artifactFrames, sha256Hex } from "../../src/transport/artifact.ts";
import { bundleStart, FakeLauncher, FakeRuntime, FakeSpace, FakeWorkspace, RUN, RUN2, settle, startBytes, startMessage, Wire } from "./support.ts";

const MIB = 1_048_576;
const PIECE = 32_768;
const body = (length: number) => Uint8Array.from({ length }, (_, i) => (i * 131 + (i >> 8)) & 0xff);
const concat = (...parts: Uint8Array[]) => new Uint8Array(Buffer.concat(parts));
const same = (a: Uint8Array | null | undefined, b: Uint8Array) => a instanceof Uint8Array && Buffer.compare(a, b) === 0;
const renew = encodeControl({ type: "renew", run_id: RUN, lease_until: 1_800_000_020_000 });

async function agent() {
  const [runtime, space, launcher, workspace, wire] = [new FakeRuntime(), new FakeSpace(), new FakeLauncher(), new FakeWorkspace(), new Wire()];
  const role = await RoleAgent.prepare(runtime, { selfPid: 1, harden: () => true, record: async () => space, launcher, workspace });
  role!.attach(wire);
  return { role: role!, runtime, space, launcher, workspace, wire };
}

test("링크: 묶음이 딸린 start는 마지막 조각까지 온 뒤에 나오고, 1바이트와 1MiB가 같은 바이트다. 칸이 없는 start에는 묶음 자리가 없다", () => {
  for (const length of [1, MIB]) {
    const decoder = new ControlDecoder();
    const frames = bundleStart(body(length));
    for (const frame of frames.slice(0, -1)) expect(decoder.push(frame)).toEqual([]);
    const [start] = decoder.push(frames.at(-1)!);
    if (start?.type !== "start") throw new Error("start");
    expect(same(start.inputFile?.take(), body(length))).toBe(true);
    expect(start.inputFile?.take()).toBeNull();
    expect(Bun.inspect(start)).toContain("[input_file]");
  }
  const [plain] = new ControlDecoder().push(startBytes());
  expect(plain?.type === "start" && (Object.hasOwn(plain, "input_file") || Object.hasOwn(plain, "inputFile"))).toBe(false);
});

test("링크: 조각이 어긋나거나, 차례가 아니거나, 알리지 않은 조각이면 start를 내지 않고 끊는다", () => {
  const bytes = body(PIECE * 2 + 5);
  const [head, stdin, a, b, c] = bundleStart(bytes) as [Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array];
  const digest = sha256Hex(bytes);
  const other = [...artifactFrames(RUN2, digest, bytes)][0]!;
  const changed = new Uint8Array(c);
  changed[changed.length - 1]! ^= 1;
  const cases: [string, Uint8Array, string][] = [
    ["다른 실행", concat(head, stdin, other), "link_input_file_mismatch"],
    ["빠진 조각", concat(head, stdin, a, c), "link_input_file_mismatch"],
    ["다시 처음부터", concat(head, stdin, a, a), "link_input_file_mismatch"],
    ["지문이 다른 바이트", concat(head, stdin, a, b, changed), "link_input_file_mismatch"],
    ["stdin보다 먼저", concat(head, a), "link_out_of_order"],
    ["조각 사이의 다른 말", concat(head, stdin, a, renew), "link_out_of_order"],
    ["다 온 뒤 하나 더", concat(head, stdin, a, b, c, a), "link_out_of_order"],
    ["알리지 않은 조각", concat(startBytes(), a), "link_out_of_order"],
  ];
  for (const [name, chunk, code] of cases) {
    let seen = "ok";
    const decoder = new ControlDecoder();
    try {
      decoder.push(chunk);
    } catch (error) {
      seen = error instanceof LinkError ? error.code : "other";
    }
    expect([name, seen]).toEqual([name, code]);
  }
});

test("링크: input_file의 꼴이 틀린 start는 만들지도 받지도 않는다", () => {
  const digest = "a".repeat(64);
  expect(() => encodeControl(startMessage({ input_file: { digest, length: MIB } }))).not.toThrow();
  for (const bad of [{ digest, length: 0 }, { digest, length: MIB + 1 }, { digest: "A".repeat(64), length: 1 }, { digest }, { digest, length: 1, path: "/tmp/x" }, null]) {
    expect(() => encodeControl(startMessage({ input_file: bad as never }))).toThrow(LinkError);
  }
});

test("대리: 온전한 묶음을 파일로 쓴 뒤에 띄우고, 정리에서 비운다. 받은 바이트는 끝나면 0이고 launcher에는 넘기지 않는다", async () => {
  const { role, launcher, workspace, wire } = await agent();
  const bytes = body(PIECE + 3);
  const frames = bundleStart(bytes);
  for (const frame of frames.slice(0, -1)) role.receive(frame);
  await settle();
  expect([workspace.placed, launcher.calls.length]).toEqual([0, 0]);
  role.receive(frames.at(-1)!);
  await settle();
  expect([workspace.placed, launcher.calls.length, same(workspace.input, bytes)]).toEqual([1, 1, true]);
  expect(Object.hasOwn(launcher.calls[0]!.hooks, "inputFile")).toBe(false);
  launcher.finish(0, new Uint8Array());
  await settle();
  expect(wire.types()).toEqual(["hello", "spawned", "exited"]);
});

test("대리: 받는 도중 링크가 끊기거나 조각이 어긋나면 파일을 쓰지 않고 프로그램도 띄우지 않는다", async () => {
  for (const [end, code] of [["closed", AGENT_EXIT.link_closed], ["bad", AGENT_EXIT.protocol]] as const) {
    const { role, runtime, launcher, workspace } = await agent();
    const [head, stdin, first] = bundleStart(body(PIECE * 2)) as [Uint8Array, Uint8Array, Uint8Array];
    role.receive(concat(head, stdin, first));
    if (end === "closed") role.linkClosed();
    else role.receive(first);
    await settle();
    expect([end, workspace.placed, launcher.calls.length, runtime.exits[0]]).toEqual([end, 0, 0, code]);
  }
});

test("대리: 작업 공간이 비지 않았으면 쓰지 않는다. 쓰지 못하면 띄우지 않고, 쓰는 사이 기한이 지나거나 띄우기에 실패하면 지운다", async () => {
  const bytes = body(9);
  const dirty = await agent();
  dirty.workspace.entryCounts = [1];
  for (const frame of bundleStart(bytes)) dirty.role.receive(frame);
  await settle();
  expect([dirty.workspace.placed, dirty.launcher.calls.length]).toEqual([0, 0]);

  const unwritable = await agent();
  unwritable.workspace.onPlace = () => {
    throw new Error("ENOSPC");
  };
  for (const frame of bundleStart(bytes)) unwritable.role.receive(frame);
  await settle();
  expect(unwritable.launcher.calls.length).toBe(0);
  expect(unwritable.wire.messages().at(-1)).toMatchObject({ type: "not_spawned", reason: "spawn_failed" });

  const late = await agent();
  late.workspace.onPlace = () => void (late.runtime.t += 31_000);
  for (const frame of bundleStart(bytes)) late.role.receive(frame);
  await settle();
  expect([late.workspace.placed, late.workspace.input, late.launcher.calls.length]).toEqual([1, null, 0]);
  expect(late.wire.types().at(-1)).toBe("not_spawned");

  const broken = await agent();
  for (const frame of bundleStart(bytes)) broken.role.receive(frame);
  await settle();
  expect(same(broken.workspace.input, bytes)).toBe(true);
  broken.launcher.calls[0]!.reject(new LaunchFailed("spawn_failed"));
  await settle();
  expect(broken.workspace.input).toBeNull();
  expect(broken.wire.types().at(-1)).toBe("not_spawned");
});
