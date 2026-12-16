// 본체 포트의 제어 쪽 구현(src/session/body-port.ts)을 실제 프로세스(임시 폴더의 가짜 hc·가짜 본체)와 실제 경로 유닉스 소켓으로 본다.
// 기대값의 근거: 설계 2.3의 5·6(core 환경은 PATH·HOME·TMPDIR, 자격은 본체 uid의 연결 하나에 한 번, 준 뒤 소켓을 지움, 상한),
// D-95(자격 값은 디스크·로그·argv·환경에 없음), J3(끝내기는 SIGTERM, 5초 유예 뒤 SIGKILL), 작업 계약 3(실패마다 서로 다른 값).
// 가짜 hc·가짜 본체는 fake-body.ts. 남은 자식은 띄운 pid의 /proc 시작 시각으로만 본다(시험이 그 pid에 신호를 보내지 않는다).
import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { type BodyProcessOptions, createBodyProcessPort, CREDENTIAL_SOCKET } from "../../src/session/body-port.ts";
import { type PeerCredentials, peerOfSocket } from "../../src/session/credential-socket.ts";
import type { BodyLaunch } from "../../src/session/start.ts";
import { scratch, sha256, until } from "../executor/support.ts";
import { type FAKE_HC, installFakes, spawnFakeBody, startOf } from "./fake-body.ts";

// 시험용 가짜 자격(진짜 토큰이 아니다). 정확 일치를 찾을 값이다.
const SECRET = `fake-oauth-${randomUUID()}`;
const secretBytes = () => new TextEncoder().encode(SECRET);
const ME = process.getuid!();

const cleanups: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const realTimer = (ms: number, fire: () => void) => {
  const handle = setTimeout(fire, ms);
  return () => clearTimeout(handle);
};

const readProc = (pid: number, name: "cmdline" | "environ") => readFileSync(`/proc/${pid}/${name}`);

function hits(dir: string, value: string): number {
  let count = 0;
  for (const entry of readdirSync(dir, { recursive: true }) as string[]) {
    const path = join(dir, entry);
    const stat = statSync(path, { throwIfNoEntry: false });
    if (stat?.isFile() && readFileSync(path).includes(value)) count++;
  }
  return count;
}

interface Spawned {
  readonly pid: number;
  readonly start: string | null;
}

function harness(options: { hc?: keyof typeof FAKE_HC | "missing"; uid?: number; handoffMs?: number; graceMs?: number; peerOf?: BodyProcessOptions["peerOf"] } = {}) {
  const root = scratch("olive-body-port-");
  const { hcBin, bodyScript } = installFakes(root, options.hc);
  const sessionDir = join(root, "sessions");
  const relayDir = join(root, "relay");
  const logs: string[] = [];
  const spawned: Spawned[] = [];
  const peers: PeerCredentials[] = [];
  const peerOf = options.peerOf ?? peerOfSocket;
  const port = createBodyProcessPort({
    hcBin,
    sessionDir,
    relayDir,
    bodyUid: options.uid ?? ME,
    handoffMs: options.handoffMs ?? 10_000,
    graceMs: options.graceMs ?? 5_000,
    setTimer: realTimer,
    log: (line) => logs.push(line),
    peerOf: (fd) => {
      const peer = peerOf(fd);
      if (peer !== null) peers.push(peer);
      return peer;
    },
    onSpawned: (pid) => spawned.push({ pid, start: startOf(pid) }),
  });
  cleanups.push(() => port.stop());
  // 가짜 본체 하나를 띄운다. 끝나면 찍은 줄을 돌려준다.
  const body = () => {
    const fake = spawnFakeBody(bodyScript, relayDir);
    cleanups.push(fake.kill);
    return fake;
  };
  const launch = (signal = new AbortController().signal): Promise<BodyLaunch> => port.launch({ runId: randomUUID(), credential: secretBytes(), signal });
  const sockets = () => (existsSync(relayDir) ? readdirSync(relayDir).filter((d) => existsSync(join(relayDir, d, CREDENTIAL_SOCKET))) : []);
  return { root, port, logs, spawned, peers, body, launch, sockets };
}

const gone = (child: Spawned) => startOf(child.pid) !== child.start;

test("본체 포트: 본체 uid의 연결 하나에 자격을 한 번 넘기고 started다. core의 argv·환경·폴더·로그에 자격이 없고 환경은 PATH·HOME·TMPDIR뿐이다", async () => {
  const h = harness();
  const body = h.body();
  const launched = await h.launch();
  expect(launched).toEqual({ kind: "started" });
  expect(await body.result).toEqual({ sha: sha256(SECRET), bytes: secretBytes().length });
  // 실제 SO_PEERCRED가 본 상대는 그 가짜 본체 프로세스다.
  expect(h.peers.map((p) => [p.pid, p.uid])).toEqual([[body.pid, ME]]);
  expect(h.spawned).toHaveLength(1);
  const core = h.spawned[0]!;
  expect(core.start).not.toBeNull();
  expect(gone(core)).toBe(false);

  const environ = readProc(core.pid, "environ").toString().split("\0").filter((e) => e !== "");
  expect(environ.map((e) => e.split("=")[0]).sort()).toEqual(["HOME", "PATH", "TMPDIR"]);
  const home = environ.find((e) => e.startsWith("HOME="))!.slice(5);
  expect(home.startsWith(join(h.root, "sessions"))).toBe(true);
  expect(statSync(home).mode & 0o777).toBe(0o700);
  expect(readProc(core.pid, "environ").includes(SECRET)).toBe(false);
  expect(readProc(core.pid, "cmdline").includes(SECRET)).toBe(false);
  expect(hits(h.root, SECRET)).toBe(0);
  expect(h.logs.some((line) => line.includes(SECRET))).toBe(false);
  // 준 뒤 소켓 파일을 지운다.
  expect(h.sockets()).toEqual([]);

  // 한 번에 하나: 살아 있는 core가 있으면 둘째 launch는 busy이고 띄우지 않는다.
  expect(await h.launch()).toEqual({ kind: "failed", reason: "busy" });
  expect(h.spawned).toHaveLength(1);

  // 멈춤: SIGTERM에 끝나는 core는 유예(5초)를 기다리지 않는다.
  const began = Date.now();
  await h.port.stop();
  expect(Date.now() - began).toBeLessThan(2_000);
  expect(gone(core)).toBe(true);
});

test("본체 포트: 첫 상대의 uid가 본체 uid가 아니면 값을 쓰지 않고 peer_mismatch, core를 끝낸다", async () => {
  const h = harness({ uid: ME + 1 });
  const body = h.body();
  expect(await h.launch()).toEqual({ kind: "failed", reason: "peer_mismatch" });
  expect(await body.result).toEqual({ sha: sha256(""), bytes: 0 });
  expect(h.peers.map((p) => p.pid)).toEqual([body.pid]);
  expect(gone(h.spawned[0]!)).toBe(true);
  expect(h.sockets()).toEqual([]);
  expect(h.logs).toContain(`자격 소켓의 상대가 본체가 아니다(pid ${body.pid}, uid ${ME})`);
});

test("본체 포트: 상대를 확인하지 못하면 값을 쓰지 않고 peer_unverified다", async () => {
  const h = harness({ peerOf: () => null });
  const body = h.body();
  expect(await h.launch()).toEqual({ kind: "failed", reason: "peer_unverified" });
  expect((await body.result).bytes).toBe(0);
  expect(gone(h.spawned[0]!)).toBe(true);
});

test("본체 포트: 본체가 상한 안에 붙지 않으면 handoff_timeout, core를 끝내고 소켓 파일을 지운다", async () => {
  const h = harness({ handoffMs: 300 });
  expect(await h.launch()).toEqual({ kind: "failed", reason: "handoff_timeout" });
  expect(gone(h.spawned[0]!)).toBe(true);
  expect(h.sockets()).toEqual([]);
});

test("본체 포트: core가 값을 넘기기 전에 끝나면 child_exited다", async () => {
  const h = harness({ hc: "quits" });
  expect(await h.launch()).toEqual({ kind: "failed", reason: "child_exited" });
  expect(gone(h.spawned[0]!)).toBe(true);
  expect(h.sockets()).toEqual([]);
});

test("본체 포트: 실행 파일이 없으면 spawn_failed이고 소켓을 열지 않는다", async () => {
  const h = harness({ hc: "missing" });
  expect(await h.launch()).toEqual({ kind: "failed", reason: "spawn_failed" });
  expect(h.spawned).toEqual([]);
  expect(h.sockets()).toEqual([]);
});

test("본체 포트: 중단 신호면 aborted, core를 끝낸다. 이미 끊긴 신호면 띄우지 않는다", async () => {
  const h = harness();
  const aborted = new AbortController();
  aborted.abort();
  expect(await h.launch(aborted.signal)).toEqual({ kind: "failed", reason: "aborted" });
  expect(h.spawned).toEqual([]);
  const controller = new AbortController();
  const launching = h.launch(controller.signal);
  await until(() => h.spawned.length === 1);
  controller.abort();
  expect(await launching).toEqual({ kind: "failed", reason: "aborted" });
  expect(gone(h.spawned[0]!)).toBe(true);
});

test("본체 포트: SIGTERM을 무시하는 core는 유예 뒤 SIGKILL로 끝난다", async () => {
  const h = harness({ hc: "stubborn", graceMs: 400 });
  h.body();
  expect(await h.launch()).toEqual({ kind: "started" });
  const core = h.spawned[0]!;
  const began = Date.now();
  await h.port.stop();
  expect(Date.now() - began).toBeGreaterThanOrEqual(390);
  expect(gone(core)).toBe(true);
});
