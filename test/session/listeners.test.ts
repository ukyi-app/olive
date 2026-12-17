// D-250 수신점 검사(src/session/listeners.ts)와 그 감시·본체 포트 연결을 두 층으로 본다.
// - 고정 층(어디서나 돈다): 임시 폴더에 쓴 /proc/<pid>/net 꼴의 다섯 표(proc-net-fixture.ts)를 procNet으로 읽힌다.
// - 실제 커널 층: bwrap --unshare-net으로 만든 새 네트워크 namespace의 실제 소켓을 읽고, 그 실제 파일과 고정 표의 꼴을 대조한다.
//   bwrap이 PATH에 없거나 namespace를 만들 수 없으면(이미지의 test 단계가 그렇다) 이 층을 등록하지 않고 이유를 한 줄 찍는다.
//   반드시 돌리려면 OLIVE_REQUIRE_BWRAP=1로 없을 때 실패하게 한다(README "실행기 시험의 실제 프로세스"와 같은 규칙).
// 기대값의 근거: D-250(본체가 여는 수신점은 안 됨), 설계 2.6(10초마다 /proc/net의 tcp·tcp6·udp·udp6·unix를 읽어 제어가 연 경로 소켓 밖이 있으면
// 중계를 끊고 relay_lost로 보고), 커널 /proc/net 꼴(tcp 상태 0A = LISTEN, unix 플래그 0x10000 = __SO_ACCEPTCON).
// 호스트 네트워크에는 다른 수신점이 있어 실제 커널 층은 새 namespace의 /proc/<pid>/net만 읽는다. 도우미는 그 핸들로만 끝낸다.
import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createBodyProcessPort, HC_SERVER_STOP } from "../../src/session/body-port.ts";
import { createListenerCheck, type ListenerKind } from "../../src/session/listeners.ts";
import { watchBody } from "../../src/session/watch.ts";
import { scratch, until } from "../executor/support.ts";
import { fakeHcFiles, installFakes, spawnFakeBody, startOf } from "./fake-body.ts";
import { NET_HEADERS, type NetRow, netLine, rowShape, writeNetDir } from "./proc-net-fixture.ts";

const HELPER = join(import.meta.dir, "listener-helper.ts");
const TABLES = Object.keys(NET_HEADERS) as ListenerKind[];
const cleanups: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const realTimer = (ms: number, fire: () => void) => {
  const handle = setTimeout(fire, ms);
  return () => clearTimeout(handle);
};

const net = (rows: readonly NetRow[]) => writeNetDir(join(scratch("olive-net-"), "net"), rows);

// ---- 고정 층 ----

test("수신점 검사(고정 표): 빈 표는 clear, TCP LISTEN·abstract·뿌리 밖 경로의 유닉스 수신점은 found, 허용 뿌리 아래 경로는 clear다", async () => {
  const root = scratch("olive-listeners-");
  const allowed = join(root, "relay");
  const check = (procNet: string) => createListenerCheck({ procNet, allowedRoots: [allowed] })();

  expect(await check(net([]))).toEqual({ kind: "clear" });
  expect(await check(net([{ kind: "tcp_listen", inode: "64541748" }]))).toEqual({ kind: "found", listener: { kind: "tcp", inode: "64541748" } });
  expect(await check(net([{ kind: "unix_listen", inode: "64538483", path: "@olive-test-1" }]))).toEqual({ kind: "found", listener: { kind: "unix", inode: "64538483" } });
  expect(await check(net([{ kind: "unix_listen", inode: "64540053", path: join(root, "outside.sock") }]))).toEqual({ kind: "found", listener: { kind: "unix", inode: "64540053" } });
  expect(await check(net([{ kind: "unix_listen", inode: "64540054", path: join(allowed, "run", "relay.sock") }]))).toEqual({ kind: "clear" });
  // 허용 뿌리와 앞부분만 같은 이름(relay-x)은 뿌리 아래가 아니다.
  expect(await check(net([{ kind: "unix_listen", inode: "64540055", path: join(root, "relay-x", "a.sock") }]))).toEqual({ kind: "found", listener: { kind: "unix", inode: "64540055" } });
});

test("수신점 검사(고정 표): 묶인 UDP는 같은 inode가 연이은 두 검사에 보일 때만 found다", async () => {
  const dir = net([{ kind: "udp_bound", inode: "64543789" }]);
  const check = createListenerCheck({ procNet: dir, allowedRoots: [] });
  expect(await check()).toEqual({ kind: "clear" });
  expect(await check()).toEqual({ kind: "found", listener: { kind: "udp", inode: "64543789" } });

  // 검사 사이에 inode가 바뀌면(잠깐 연 소켓이 닫히고 다른 것이 열림) 두 번째도 clear다.
  const changing = net([{ kind: "udp_bound", inode: "100" }]);
  const other = createListenerCheck({ procNet: changing, allowedRoots: [] });
  expect(await other()).toEqual({ kind: "clear" });
  writeNetDir(changing, [{ kind: "udp_bound", inode: "101" }]);
  expect(await other()).toEqual({ kind: "clear" });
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

test("깨짐 감시(고정 표): 수신점을 찾으면 relay_lost(listener_found)이고 멈춘 뒤에는 더 보지 않는다", async () => {
  const watch = watchBody({
    coreExited: new Promise(() => {}),
    endFile: "/nonexistent/relay.end",
    pollMs: 20,
    setTimer: realTimer,
    listeners: { check: createListenerCheck({ procNet: net([{ kind: "tcp_listen", inode: "64541748" }]), allowedRoots: [] }), everyMs: 20 },
  });
  expect(await watch.broken).toEqual({ cause: "relay_lost", reason: "listener_found", detail: "tcp inode 64541748" });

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

test("본체 포트(고정 표): 시작된 실행 동안 파드 네트워크에 수신점이 생기면 relay_lost(listener_found)이고 core를 끝내 중계 터미널을 끊는다", async () => {
  const root = scratch("olive-listeners-port-");
  const { hcBin, bodyScript } = installFakes(root);
  const sessionDir = join(root, "sessions");
  const relayDir = join(root, "relay");
  // 수신점 검사가 읽을 표: 처음에는 비어 있다. 시작된 뒤 제어의 뿌리 밖 경로에 유닉스 수신점이 생긴다(본체가 수신점을 연 변형).
  const procNet = net([]);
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
    listeners: { procNet, everyMs: 50 },
  });
  cleanups.push(() => port.stop());
  const body = spawnFakeBody(bodyScript, relayDir);
  cleanups.push(body.kill);
  const launched = await port.launch({ runId: randomUUID(), credential: new TextEncoder().encode("fake-credential"), signal: new AbortController().signal });
  if (launched.kind !== "started" || launched.broken === undefined) throw new Error("not started");
  let early: unknown = "pending";
  void launched.broken.then((value) => (early = value));
  await Bun.sleep(200);
  // 빈 표를 여러 번 읽는 동안에는 풀리지 않는다.
  expect(early).toBe("pending");
  writeNetDir(procNet, [{ kind: "unix_listen", inode: "64540053", path: join(root, "late.sock") }]);
  const hc = fakeHcFiles(join(sessionDir, readdirSync(sessionDir)[0]!, "home"));
  const relayPid = hc.relayPid()!;
  const relayStart = startOf(relayPid);
  expect(await launched.broken).toEqual({ cause: "relay_lost", reason: "listener_found", detail: "unix inode 64540053" });
  await until(() => startOf(cores[0]!.pid) !== cores[0]!.start);
  // 중계 터미널이 실제로 끊긴다: hc server stop으로 중계 프로그램이 끝나고 본체 쪽 중계가 닫힌다(core에 SIGTERM만 보내면 남는다).
  expect(hc.calls().at(-1)).toEqual([...HC_SERVER_STOP]);
  await until(() => startOf(relayPid) !== relayStart);
  await body.exited;
  expect(logs.filter((line) => line.startsWith("hc server stop으로 core가 끝나지 않아"))).toEqual([]);
  expect(logs.some((line) => line.startsWith("제어가 열지 않은 수신점 때문에 중계 터미널을 끊는다(listener_found, unix inode 64540053"))).toBe(true);
  expect(readdirSync(sessionDir)).toHaveLength(1);
});

// ---- 실제 커널 층(bwrap 안) ----

const BWRAP_NET = ["bwrap", "--unshare-net", "--unshare-user", "--dev-bind", "/", "/", "--"];
function namespaceProblem(): string | null {
  if (Bun.which("bwrap") === null) return "PATH에 bwrap 없음";
  const result = spawnSync(BWRAP_NET[0]!, [...BWRAP_NET.slice(1), process.execPath, "--version"], { encoding: "utf8", timeout: 10_000 });
  if (result.status !== 0) return `bwrap 네트워크 namespace 생성 실패(status ${String(result.status)})`;
  return null;
}
const problem = namespaceProblem();

// 새 네트워크 namespace 안의 도우미 하나. 돌려준 net은 그 namespace의 /proc/<pid>/net이다.
// 끝내기는 stdin을 닫는 것이다(listener-helper.ts). 도우미가 끝나면 bwrap도 끝난다.
async function netns(mode: "none" | "tcp" | "udp" | "unix" | "abstract", path?: string) {
  const child = Bun.spawn([...BWRAP_NET, process.execPath, HELPER, mode, ...(path === undefined ? [] : [path])], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  });
  cleanups.push(() => {
    void child.stdin.end();
    return child.exited;
  });
  const reader = child.stdout.getReader();
  let text = "";
  while (!text.includes("\n")) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`helper ended: ${text}`);
    text += new TextDecoder().decode(value);
  }
  reader.releaseLock();
  const pid = Number(/^ready (\d+)/.exec(text)![1]);
  return { net: `/proc/${pid}/net` };
}

if (problem !== null) {
  console.warn(`수신점 검사의 실제 커널 층 시험을 돌리지 않았다(고정 층만 돈다): ${problem}`);
  if (process.env.OLIVE_REQUIRE_BWRAP === "1") {
    test("수신점 검사(실제 커널): bwrap을 써야 한다(OLIVE_REQUIRE_BWRAP=1)", () => {
      expect(problem).toBeNull();
    });
  }
} else {
  test("수신점 검사(실제 커널): 빈 namespace는 clear, TCP LISTEN·abstract·뿌리 밖 경로의 유닉스 수신점은 found, 허용 뿌리 아래 경로는 clear다", async () => {
    const root = scratch("olive-listeners-");
    const allowed = join(root, "relay");
    mkdirSync(join(allowed, "run"), { recursive: true });
    const check = (procNet: string) => createListenerCheck({ procNet, allowedRoots: [allowed] })();

    expect(await check((await netns("none")).net)).toEqual({ kind: "clear" });
    expect(await check((await netns("tcp")).net)).toMatchObject({ kind: "found", listener: { kind: "tcp" } });
    expect(await check((await netns("abstract")).net)).toMatchObject({ kind: "found", listener: { kind: "unix" } });
    expect(await check((await netns("unix", join(root, "outside.sock"))).net)).toMatchObject({ kind: "found", listener: { kind: "unix" } });
    expect(await check((await netns("unix", join(allowed, "run", "relay.sock"))).net)).toEqual({ kind: "clear" });
    mkdirSync(join(root, "relay-x"));
    expect(await check((await netns("unix", join(root, "relay-x", "a.sock"))).net)).toMatchObject({ kind: "found", listener: { kind: "unix" } });
  });

  test("수신점 검사(실제 커널): 묶인 UDP는 같은 inode가 연이은 두 검사에 보일 때만 found다", async () => {
    const { net: procNet } = await netns("udp");
    const check = createListenerCheck({ procNet, allowedRoots: [] });
    expect(await check()).toEqual({ kind: "clear" });
    expect(await check()).toMatchObject({ kind: "found", listener: { kind: "udp" } });
  });

  test("고정 표(실제 커널): 다섯 표의 머리 줄과 수신점 줄의 꼴이 커널이 낸 실제 파일과 같다", async () => {
    const root = scratch("olive-listeners-shape-");
    const cases: { mode: "none" | "tcp" | "udp" | "unix" | "abstract"; path?: string; row?: NetRow }[] = [
      { mode: "none" },
      { mode: "tcp", row: { kind: "tcp_listen", inode: "1" } },
      { mode: "udp", row: { kind: "udp_bound", inode: "1" } },
      { mode: "unix", path: join(root, "a.sock"), row: { kind: "unix_listen", inode: "1", path: join(root, "a.sock") } },
      { mode: "abstract", row: { kind: "unix_listen", inode: "1", path: "@olive-test-1" } },
    ];
    for (const c of cases) {
      const { net: procNet } = await netns(c.mode, c.path);
      const fixed = c.row === undefined ? null : netLine(c.row);
      for (const table of TABLES) {
        const [head, ...rows] = readFileSync(join(procNet, table), "utf8").split("\n").filter((line) => line !== "");
        expect(head, `${c.mode}/${table}`).toBe(NET_HEADERS[table]);
        const expected = fixed?.table === table ? [rowShape(table, fixed.line)] : [];
        expect(rows.map((row) => rowShape(table, row)), `${c.mode}/${table}`).toEqual(expected);
        // tcp·udp 줄은 커널이 정한 폭까지 공백으로 채운다. unix 줄은 채우지 않아 폭이 inode·경로 길이를 따른다.
        if (fixed?.table === table && table !== "unix") expect(rows[0]!.length, `${c.mode}/${table} 폭`).toBe(fixed.line.length);
      }
    }
  });
}
