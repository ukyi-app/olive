// D-250 수신점 검사(src/session/listeners.ts)와 그 감시·본체 포트 연결을 실제 네트워크 namespace(bwrap --unshare-net)의 실제 소켓으로 본다.
// 기대값의 근거: D-250(본체가 여는 수신점은 안 됨), 설계 2.6(10초마다 /proc/net의 tcp·tcp6·udp·udp6·unix를 읽어 제어가 연 경로 소켓 밖이 있으면
// 중계를 끊고 relay_lost로 보고), 커널 /proc/net 꼴(tcp 상태 0A = LISTEN, unix 플래그 0x10000 = __SO_ACCEPTCON).
// 호스트 네트워크에는 다른 수신점이 있어 시험은 새 namespace의 /proc/<pid>/net만 읽는다. 도우미는 그 핸들로만 끝낸다.
import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createBodyProcessPort } from "../../src/session/body-port.ts";
import { createListenerCheck } from "../../src/session/listeners.ts";
import { watchBody } from "../../src/session/watch.ts";
import { scratch, until } from "../executor/support.ts";
import { installFakes, spawnFakeBody, startOf } from "./fake-body.ts";

const HELPER = join(import.meta.dir, "listener-helper.ts");
const cleanups: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const realTimer = (ms: number, fire: () => void) => {
  const handle = setTimeout(fire, ms);
  return () => clearTimeout(handle);
};

// 새 네트워크 namespace 안의 도우미 하나. 돌려준 net은 그 namespace의 /proc/<pid>/net이다.
async function netns(mode: "none" | "tcp" | "udp" | "unix" | "abstract", path?: string) {
  const child = Bun.spawn(["bwrap", "--unshare-net", "--unshare-user", "--dev-bind", "/", "/", "--", process.execPath, HELPER, mode, ...(path === undefined ? [] : [path])], {
    stdout: "pipe",
    stderr: "ignore",
  });
  cleanups.push(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    return child.exited;
  });
  const reader = child.stdout.getReader();
  let text = "";
  while (!text.includes("\n")) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`helper ended: ${text}`);
    text += new TextDecoder().decode(value);
  }
  const pid = Number(/^ready (\d+)/.exec(text)![1]);
  return { net: `/proc/${pid}/net` };
}

test("수신점 검사: 빈 namespace는 clear, TCP LISTEN·abstract·뿌리 밖 경로의 유닉스 수신점은 found, 허용 뿌리 아래 경로는 clear다", async () => {
  const root = scratch("olive-listeners-");
  const allowed = join(root, "relay");
  mkdirSync(join(allowed, "run"), { recursive: true });
  const check = (net: string) => createListenerCheck({ procNet: net, allowedRoots: [allowed] })();

  expect(await check((await netns("none")).net)).toEqual({ kind: "clear" });
  expect(await check((await netns("tcp")).net)).toMatchObject({ kind: "found", listener: { kind: "tcp" } });
  expect(await check((await netns("abstract")).net)).toMatchObject({ kind: "found", listener: { kind: "unix" } });
  expect(await check((await netns("unix", join(root, "outside.sock"))).net)).toMatchObject({ kind: "found", listener: { kind: "unix" } });
  expect(await check((await netns("unix", join(allowed, "run", "relay.sock"))).net)).toEqual({ kind: "clear" });
  // 허용 뿌리와 앞부분만 같은 이름(relay-x)은 뿌리 아래가 아니다.
  mkdirSync(join(root, "relay-x"));
  expect(await check((await netns("unix", join(root, "relay-x", "a.sock"))).net)).toMatchObject({ kind: "found", listener: { kind: "unix" } });
});

test("수신점 검사: 묶인 UDP는 같은 inode가 연이은 두 검사에 보일 때만 found다", async () => {
  const { net } = await netns("udp");
  const check = createListenerCheck({ procNet: net, allowedRoots: [] });
  expect(await check()).toEqual({ kind: "clear" });
  expect(await check()).toMatchObject({ kind: "found", listener: { kind: "udp" } });
});

test("수신점 검사: 표를 읽지 못하거나 꼴이 틀리면 unverified, IPv6 표가 없으면 빈 표로 본다", async () => {
  const empty = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n";
  const unixHead = "Num       RefCount Protocol Flags    Type St Inode Path\n";
  const tables = (over: Record<string, string | Error>) => async (path: string) => {
    const name = path.split("/").at(-1)!;
    const value = over[name] ?? (name === "unix" ? unixHead : empty);
    if (value instanceof Error) throw value;
    return value;
  };
  const enoent = Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  const run = (over: Record<string, string | Error>) => createListenerCheck({ procNet: "/x", allowedRoots: [], read: tables(over) })();
  expect(await run({})).toEqual({ kind: "clear" });
  expect(await run({ tcp6: enoent, udp6: enoent })).toEqual({ kind: "clear" });
  expect(await run({ tcp: enoent })).toEqual({ kind: "unverified", table: "tcp" });
  expect(await run({ unix: new Error("EACCES") })).toEqual({ kind: "unverified", table: "unix" });
  expect(await run({ tcp: `${empty}garbage line\n` })).toEqual({ kind: "unverified", table: "tcp" });
  expect(await run({ unix: `${unixHead}0000: 00000002\n` })).toEqual({ kind: "unverified", table: "unix" });
});

test("깨짐 감시: 수신점을 찾으면 relay_lost(listener_found)이고 멈춘 뒤에는 더 보지 않는다", async () => {
  const { net } = await netns("tcp");
  const watch = watchBody({
    coreExited: new Promise(() => {}),
    endFile: "/nonexistent/relay.end",
    pollMs: 20,
    setTimer: realTimer,
    listeners: { check: createListenerCheck({ procNet: net, allowedRoots: [] }), everyMs: 20 },
  });
  expect(await watch.broken).toMatchObject({ cause: "relay_lost", reason: "listener_found" });

  let checks = 0;
  const quiet = watchBody({
    coreExited: new Promise(() => {}),
    endFile: "/nonexistent/relay.end",
    pollMs: 20,
    setTimer: realTimer,
    listeners: { check: async () => (checks++, { kind: "clear" }), everyMs: 5 },
  });
  await until(() => checks >= 2);
  quiet.cancel();
  expect(await quiet.broken).toBeNull();
  const seen = checks;
  await Bun.sleep(50);
  expect(checks).toBeLessThanOrEqual(seen + 1);
});

test("본체 포트: 시작된 실행 동안 파드 네트워크에 수신점이 생기면 relay_lost(listener_found)이고 core를 끝내 중계 터미널을 끊는다", async () => {
  const root = scratch("olive-listeners-port-");
  const { hcBin, bodyScript } = installFakes(root);
  const sessionDir = join(root, "sessions");
  const relayDir = join(root, "relay");
  // 수신점 검사가 읽을 namespace: 제어의 뿌리 밖 경로에 유닉스 수신점이 있다(본체가 수신점을 연 변형).
  const ns = await netns("unix", join(root, "late.sock"));
  const cores: { pid: number; start: string | null }[] = [];
  const logs: string[] = [];
  const port = createBodyProcessPort({
    hcBin,
    sessionDir,
    relayDir,
    bodyUid: process.getuid!(),
    pollMs: 50,
    graceMs: 5_000,
    setTimer: realTimer,
    log: (line) => logs.push(line),
    onSpawned: (pid) => cores.push({ pid, start: startOf(pid) }),
    listeners: { procNet: ns.net, everyMs: 50 },
  });
  cleanups.push(() => port.stop());
  const body = spawnFakeBody(bodyScript, relayDir);
  cleanups.push(body.kill);
  const launched = await port.launch({ runId: randomUUID(), credential: new TextEncoder().encode("fake-credential"), signal: new AbortController().signal });
  if (launched.kind !== "started" || launched.broken === undefined) throw new Error("not started");
  expect(await launched.broken).toMatchObject({ cause: "relay_lost", reason: "listener_found", detail: expect.stringMatching(/^unix inode \d+$/) });
  await until(() => startOf(cores[0]!.pid) !== cores[0]!.start);
  expect(logs.some((line) => line.startsWith("제어가 열지 않은 수신점 때문에 중계 터미널을 끊는다(listener_found, unix inode "))).toBe(true);
  expect(readdirSync(sessionDir)).toHaveLength(1);
});
