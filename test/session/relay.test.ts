// 제어 쪽 중계 수신점(src/session/relay-socket.ts, 중계 프로그램 src/session/relay-serve.ts)과 첫 idle 뒤의 started를 실제 프로세스·실제
// 경로 유닉스 소켓으로 본다. 끝-끝 사례는 실제 본체 포트 + 가짜 hc + 실제 중계 프로그램 + 실제 본체 init 진입점 + 가짜 Claude다.
// 기대값의 근거: D-259(제어 쪽은 경로 유닉스 소켓만 듣고, 첫 상대의 uid를 SO_PEERCRED로 본체 uid와 대조, pid는 쓰지 않음),
// 설계 2.3의 5~8(중계는 고정 터미널 하나의 바이트만 나름, started는 첫 idle 뒤), D-95(자격 값은 디스크·로그·argv·화면에 없음),
// J3(SIGTERM이면 5초 안에 끝남). 시험은 자기가 띄운 진입점에만 그 핸들로 신호를 보내고, 나머지는 pid의 /proc 시작 시각으로만 본다.
import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { installFakeClaude, factsIn } from "../body/fake-claude.ts";
import { createBodyProcessPort } from "../../src/session/body-port.ts";
import { type PeerOf, peerOfSocket } from "../../src/session/credential-socket.ts";
import { RELAY_SOCKET } from "../../src/session/relay-layout.ts";
import { RELAY_EXIT, runRelay } from "../../src/session/relay-serve.ts";
import { type RelaySocket, serveRelay } from "../../src/session/relay-socket.ts";
import { scratch, sha256, until } from "../executor/support.ts";
import { FAKE_IDLE_OSC, fakeHcFiles, installFakes, startOf } from "./fake-body.ts";

const SECRET = `fake-oauth-${randomUUID()}`;
const ME = process.getuid!();
const BODY_ENTRY = join(import.meta.dir, "../../src/main/body-init.ts");

const cleanups: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const realTimer = (ms: number, fire: () => void) => {
  const handle = setTimeout(fire, ms);
  return () => clearTimeout(handle);
};

function hits(dir: string, value: string): number {
  let count = 0;
  for (const entry of readdirSync(dir, { recursive: true }) as string[]) {
    const path = join(dir, entry);
    const stat = statSync(path, { throwIfNoEntry: false });
    if (stat?.isFile() && readFileSync(path).includes(value)) count++;
  }
  return count;
}

// 본체 쪽 흉내: 경로에 붙어 받은 바이트를 모은다.
async function connectBody(path: string) {
  const state = { got: "", closed: false, socket: null as { write(data: string): number; end(): void } | null, refused: false };
  const decoder = new TextDecoder();
  await Bun.connect<undefined>({
    unix: path,
    socket: {
      open: (socket) => {
        state.socket = socket;
      },
      data: (_socket, chunk) => {
        state.got += decoder.decode(chunk, { stream: true });
      },
      close: () => {
        state.closed = true;
      },
      connectError: () => {
        state.refused = true;
      },
    },
  }).catch(() => {
    state.refused = true;
  });
  return state;
}

function relayAt(uid: number, peerOf?: PeerOf) {
  const root = scratch("olive-relay-");
  const path = join(root, RELAY_SOCKET);
  const screen: string[] = [];
  const relay: RelaySocket = serveRelay({ path, mode: 0o600, uid, chmod: chmodSync, unlink: unlinkSync, onData: (bytes) => screen.push(new TextDecoder().decode(bytes)), ...(peerOf === undefined ? {} : { peerOf }) });
  cleanups.push(() => relay.close());
  return { root, path, screen, relay };
}

test("중계 수신점: 본체 uid의 첫 연결 하나와 두 방향 바이트를 잇고, 받은 뒤 소켓 파일을 지워 둘째 연결은 붙지 못한다. 상대가 닫으면 peer_closed다", async () => {
  const r = relayAt(ME);
  expect(statSync(r.path).mode & 0o777).toBe(0o600);
  const body = await connectBody(r.path);
  await until(() => !existsSync(r.path));
  body.socket!.write("screen-bytes");
  await until(() => r.screen.join("") === "screen-bytes");
  r.relay.write(new TextEncoder().encode("key-bytes"));
  await until(() => body.got === "key-bytes");
  const second = await connectBody(r.path);
  expect(second.refused).toBe(true);
  body.socket!.end();
  expect(await r.relay.done).toEqual({ kind: "peer_closed" });
});

test("중계 수신점: 첫 상대의 uid가 본체 uid가 아니거나 확인하지 못하면 아무 바이트도 잇지 않고 그 결과로 끝난다", async () => {
  const mismatch = relayAt(ME + 1);
  const body = await connectBody(mismatch.path);
  body.socket?.write("screen-bytes");
  mismatch.relay.write(new TextEncoder().encode("key-bytes"));
  const end = await mismatch.relay.done;
  expect(end.kind).toBe("peer_mismatch");
  expect(end.kind === "peer_mismatch" ? end.peer.uid : null).toBe(ME);
  await until(() => body.closed);
  expect(body.got).toBe("");
  expect(mismatch.screen).toEqual([]);

  const unverified = relayAt(ME, () => null);
  const other = await connectBody(unverified.path);
  expect(await unverified.relay.done).toEqual({ kind: "peer_unverified" });
  await until(() => other.closed);
  expect(other.got).toBe("");
});

test("중계 수신점: 상대 경로·NUL이 든 경로는 듣지 않고 socket_failed다. 중계 프로그램은 인자가 틀리면 2다", async () => {
  for (const path of ["relative/relay.sock", "/tmp/a\0b/relay.sock"]) {
    const relay = serveRelay({ path, mode: 0o600, uid: ME, chmod: chmodSync, unlink: unlinkSync, onData: () => {} });
    expect(await relay.done, path).toEqual({ kind: "socket_failed" });
  }
  for (const argv of [[], ["/tmp/x/relay.sock"], ["relative/relay.sock", "10002"], ["/tmp/x/other.sock", "10002"], ["/tmp/x/relay.sock", "-1"], ["/tmp/x/relay.sock", "10002", "x"]]) {
    expect(await runRelay(argv), JSON.stringify(argv)).toBe(RELAY_EXIT.usage);
  }
});

test("첫 idle: 실제 본체 init이 자격을 받고 중계에 붙어 띄운 Claude가 idle을 낸 뒤에만 started다. 자격은 어디에도 없고, 멈추면 core·중계 프로그램·본체 init·Claude가 남지 않는다", async () => {
  const root = scratch("olive-first-idle-");
  const { hcBin } = installFakes(root);
  const claudeBin = installFakeClaude(root, "osc");
  const relayDir = join(root, "relay");
  const bodyDir = join(root, "body");
  const sessionDir = join(root, "sessions");
  const logs: string[] = [];
  const cores: { pid: number; start: string | null }[] = [];
  const port = createBodyProcessPort({
    hcBin,
    sessionDir,
    relayDir,
    bodyUid: ME,
    pollMs: 50,
    graceMs: 5_000,
    setTimer: realTimer,
    log: (line) => logs.push(line),
    peerOf: peerOfSocket,
    onSpawned: (pid) => cores.push({ pid, start: startOf(pid) }),
  });
  cleanups.push(() => port.stop());
  const entry = Bun.spawn([process.execPath, BODY_ENTRY, relayDir, bodyDir, claudeBin, String(ME)], { stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH ?? "" } });
  cleanups.push(() => {
    if (entry.exitCode === null && entry.signalCode === null) entry.kill("SIGKILL");
  });
  const entryOutput = Promise.all([new Response(entry.stdout).text(), new Response(entry.stderr).text()]);

  const launched = await port.launch({ runId: randomUUID(), credential: new TextEncoder().encode(SECRET), signal: new AbortController().signal });
  expect(launched).toMatchObject({ kind: "started" });
  const hc = fakeHcFiles(join(sessionDir, readdirSync(sessionDir)[0]!, "home"));
  // hc가 받은 화면은 Claude가 PTY에 낸 바이트다: 받은 자격 환경의 SHA-256이 보낸 값과 같고, idle 바이트가 그 뒤에 있다.
  const screen = hc.screen();
  const facts = factsIn(screen)!;
  expect(facts.tty).toBe(true);
  expect(facts.sha).toBe(sha256(SECRET));
  expect(screen.indexOf(FAKE_IDLE_OSC)).toBeGreaterThan(screen.indexOf('{"ready":true'));
  expect(logs).toContain("본체의 첫 idle을 봤다");
  const relayPid = hc.relayPid()!;
  const relay = { pid: relayPid, start: startOf(relayPid) };
  const claude = { pid: facts.pid, start: startOf(facts.pid) };
  expect(claude.start).not.toBeNull();
  // 자격 정확 일치: 임시 폴더 전체(hc 화면·상태, 중계 폴더, 두 실행 폴더), 로그, core·중계 프로그램·본체 init의 argv·환경.
  expect(hits(root, SECRET)).toBe(0);
  expect(logs.some((line) => line.includes(SECRET))).toBe(false);
  for (const pid of [cores[0]!.pid, relayPid, entry.pid]) {
    for (const name of ["cmdline", "environ"] as const) expect(readFileSync(`/proc/${pid}/${name}`).includes(SECRET), `${pid} ${name}`).toBe(false);
  }

  // 제어 쪽을 멈추면 core와 중계 프로그램이 끝나고 본체 쪽 중계가 닫힌다. 본체 init은 Claude를 살려 둔다(끊김 보고는 SE4).
  await port.stop();
  await until(() => startOf(cores[0]!.pid) !== cores[0]!.start && startOf(relay.pid) !== relay.start);
  expect(entry.exitCode).toBeNull();
  expect(startOf(claude.pid)).toBe(claude.start);
  const began = Date.now();
  entry.kill("SIGTERM");
  expect(await entry.exited).toBe(0);
  expect(Date.now() - began).toBeLessThan(5_000);
  await until(() => startOf(claude.pid) !== claude.start);
  const [, stderr] = await entryOutput;
  expect(stderr).toContain("중계가 닫혔다");
  expect(stderr.includes(SECRET)).toBe(false);
}, 20_000);
