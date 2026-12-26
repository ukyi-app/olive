// 본체 포트의 제어 쪽 구현(src/session/body-port.ts)을 실제 프로세스(임시 폴더의 가짜 hc·가짜 본체)와 실제 경로 유닉스 소켓으로 본다.
// 기대값의 근거: 설계 2.3의 5~8(core 환경은 PATH·HOME·TMPDIR, 중계 터미널을 자격보다 먼저, 자격은 본체 uid의 연결 하나에 한 번, 준 뒤 소켓을 지움,
// started는 hc가 본 첫 idle 뒤), D-259(중계 소켓은 경로 유닉스 소켓, 상대 uid 대조),
// D-95(자격 값은 디스크·로그·argv·환경에 없음), J3(끝내기는 SIGTERM, 5초 유예 뒤 SIGKILL), 작업 계약 3(실패마다 서로 다른 값).
// 가짜 hc·가짜 본체는 fake-body.ts. 남은 자식은 띄운 pid의 /proc 시작 시각으로만 본다(시험이 그 pid에 신호를 보내지 않는다).
import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RELAY_SOCKET, TOOL_SOCKET } from "../../src/session/relay-layout.ts";
import { callTool } from "../../src/body/socket.ts";
import { encodeToolRequest } from "../../src/session/tool-wire.ts";
import { bodyReadiness, type BodyProcessOptions, createBodyProcessPort, CREDENTIAL_SOCKET, firstIdle, HC_CONNECT, HC_GET, HC_SERVER_STOP, sendOutcome, sendRequest, SERVER_STOP_WAIT_MS } from "../../src/session/body-port.ts";
import { type PeerCredentials, peerOfSocket } from "../../src/session/credential-socket.ts";
import type { BodyLaunch, InsertOutcome, InsertReadiness } from "../../src/session/start.ts";
import { scratch, sha256, until } from "../executor/support.ts";
import { FAKE_IDLE_OSC, type FakeBodyMode, type FakeHc, fakeHcFiles, installFakes, spawnFakeBody, startOf } from "./fake-body.ts";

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

function harness(options: { hc?: FakeHc | "missing"; uid?: number; graceMs?: number; peerOf?: BodyProcessOptions["peerOf"] } = {}) {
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
    pollMs: 50,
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
  const body = (mode: FakeBodyMode = "idle") => {
    const fake = spawnFakeBody(bodyScript, relayDir, mode);
    cleanups.push(fake.kill);
    return fake;
  };
  const launch = (signal = new AbortController().signal): Promise<BodyLaunch> => port.launch({ runId: randomUUID(), credential: secretBytes(), signal });
  const sockets = () => (existsSync(relayDir) ? readdirSync(relayDir).filter((d) => existsSync(join(relayDir, d, CREDENTIAL_SOCKET))) : []);
  // core의 HOME(실행 폴더 하나). 가짜 hc의 기록이 그 아래에 있다.
  const hcHome = () => {
    const runs = existsSync(sessionDir) ? readdirSync(sessionDir) : [];
    return runs.length === 1 ? fakeHcFiles(join(sessionDir, runs[0]!, "home")) : null;
  };
  // 넣기 두 단계를 잇는다: 상태를 읽고 ready면 그 ticket으로 보낸다.
  const put = async (text: string, signal = new AbortController().signal): Promise<InsertReadiness | InsertOutcome> => {
    const read = await port.insert!.read({ signal });
    return read.kind === "ready" ? port.insert!.send({ ticket: read.ticket, text, signal }) : read;
  };
  return { root, relayDir, port, logs, spawned, peers, body, launch, sockets, hcHome, put };
}

const gone = (child: Spawned) => startOf(child.pid) !== child.start;
const relayGone = (pid: number | null | undefined, start: string | null) => pid == null || startOf(pid) !== start;

test("본체 포트: core 소켓이 생긴 뒤 중계 터미널을 열고 본체 uid의 연결 하나에 자격을 한 번 넘긴 뒤, hc가 본 첫 idle에 started다. core·hc 명령의 argv·환경·폴더·로그에 자격이 없다", async () => {
  const h = harness();
  const body = h.body();
  const launched = await h.launch();
  expect(launched).toMatchObject({ kind: "started" });
  expect(await body.result).toEqual({ sha: sha256(SECRET), bytes: secretBytes().length });
  // 실제 SO_PEERCRED가 본 상대는 그 가짜 본체 프로세스다(자격 소켓, 이 프로세스에서 본 것만).
  expect(h.peers.map((p) => [p.pid, p.uid])).toEqual([[body.pid, ME]]);
  expect(h.spawned).toHaveLength(1);
  const core = h.spawned[0]!;
  expect(core.start).not.toBeNull();
  expect(gone(core)).toBe(false);

  // hc 명령 차례: serve → 중계 터미널(run, 고정 argv: 이 bun, relay-serve.ts, 중계 소켓, 본체 uid) → get(첫 idle까지).
  const hc = h.hcHome()!;
  const calls = hc.calls();
  const relayRun = calls[1]!;
  expect(calls[0]).toEqual(["serve"]);
  expect(relayRun.slice(0, 6)).toEqual(["run", "--bg", "--name", "body", "--", process.execPath]);
  expect(relayRun[6]!.endsWith("/src/session/relay-serve.ts")).toBe(true);
  expect(relayRun[7]!.startsWith(h.relayDir) && relayRun[7]!.endsWith(`/${RELAY_SOCKET}`)).toBe(true);
  expect(relayRun.slice(8)).toEqual([String(ME)]);
  expect(calls.slice(2).length).toBeGreaterThanOrEqual(1);
  for (const call of calls.slice(2)) expect(call).toEqual([...HC_GET]);
  // hc가 받은 화면은 본체가 중계로 보낸 바이트다.
  expect(hc.screen()).toContain(FAKE_IDLE_OSC);
  expect(h.logs).toContain("본체의 첫 idle을 봤다");

  const environ = readProc(core.pid, "environ").toString().split("\0").filter((e) => e !== "");
  expect(environ.map((e) => e.split("=")[0]).sort()).toEqual(["HC_SESSION", "HOME", "PATH", "TMPDIR", "XDG_RUNTIME_DIR"]);
  expect(environ).toContain("HC_SESSION=olive");
  const home = environ.find((e) => e.startsWith("HOME="))!.slice(5);
  expect(home.startsWith(join(h.root, "sessions"))).toBe(true);
  expect(statSync(home).mode & 0o777).toBe(0o700);
  expect(readProc(core.pid, "environ").includes(SECRET)).toBe(false);
  expect(readProc(core.pid, "cmdline").includes(SECRET)).toBe(false);
  const relayPid = hc.relayPid()!;
  const relayStart = startOf(relayPid);
  expect(readProc(relayPid, "cmdline").includes(SECRET)).toBe(false);
  expect(readProc(relayPid, "environ").includes(SECRET)).toBe(false);
  expect(hits(h.root, SECRET)).toBe(0);
  expect(h.logs.some((line) => line.includes(SECRET))).toBe(false);
  // 준 뒤 자격 소켓 파일을 지운다. 중계 소켓은 상대를 받은 뒤 지운다.
  expect(h.sockets()).toEqual([]);
  expect(existsSync(relayRun[7]!)).toBe(false);

  // 한 번에 하나: 살아 있는 core가 있으면 둘째 launch는 busy이고 띄우지 않는다.
  expect(await h.launch()).toEqual({ kind: "failed", reason: "busy" });
  expect(h.spawned).toHaveLength(1);

  // 멈춤: hc server stop으로 core·holder·중계 프로그램이 함께 끝나고 본체 쪽 중계가 닫힌다. 유예(5초)를 기다리지 않는다.
  // hc 0.1.23은 core에 SIGTERM만 보내면 holder와 중계 프로그램을 남긴다(가짜 hc도 같다).
  const began = Date.now();
  await h.port.stop();
  expect(Date.now() - began).toBeLessThan(2_000);
  expect(gone(core)).toBe(true);
  expect(hc.calls().at(-1)).toEqual([...HC_SERVER_STOP]);
  await until(() => relayGone(relayPid, relayStart));
  await body.exited;
  expect(h.logs.filter((line) => line.startsWith("hc server stop으로 core가 끝나지 않아"))).toEqual([]);
});

test("본체 포트: 자격을 넘겼어도 hc가 첫 idle을 보기 전에는 started가 아니다. 중단이면 aborted이고 core·중계 프로그램이 남지 않는다", async () => {
  const h = harness();
  const body = h.body("quiet");
  const controller = new AbortController();
  let settled: BodyLaunch | null = null;
  const launching = h.launch(controller.signal).then((r) => (settled = r));
  expect(await body.result).toEqual({ sha: sha256(SECRET), bytes: secretBytes().length });
  await until(() => (h.hcHome()?.calls().filter((c) => c[0] === "get").length ?? 0) >= 3);
  expect(settled).toBeNull();
  const relayPid = h.hcHome()!.relayPid()!;
  const relayStart = startOf(relayPid);
  controller.abort();
  expect(await launching).toEqual({ kind: "failed", reason: "aborted" });
  expect(gone(h.spawned[0]!)).toBe(true);
  expect(h.hcHome()!.calls().at(-1)).toEqual([...HC_SERVER_STOP]);
  await until(() => relayGone(relayPid, relayStart));
  await body.exited;
  expect(h.logs).not.toContain("본체의 첫 idle을 봤다");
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

test("본체 포트: 본체가 붙지 않으면 부른 쪽이 끊을 때까지 기다리고 aborted, core를 끝내고 소켓 파일을 지운다", async () => {
  const h = harness();
  const controller = new AbortController();
  const launching = h.launch(controller.signal);
  await until(() => h.sockets().length === 1);
  controller.abort();
  expect(await launching).toEqual({ kind: "failed", reason: "aborted" });
  expect(gone(h.spawned[0]!)).toBe(true);
  expect(h.sockets()).toEqual([]);
});

test("본체 포트: hc가 중계 터미널을 띄우지 못하면 relay_failed이고 자격 소켓을 열지 않는다", async () => {
  const h = harness({ hc: "norun" });
  expect(await h.launch()).toEqual({ kind: "failed", reason: "relay_failed" });
  expect(gone(h.spawned[0]!)).toBe(true);
  expect(h.sockets()).toEqual([]);
  // 실패 뒤 core 끝내기는 core 소켓이 생긴 뒤라 hc server stop부터다.
  expect(h.hcHome()!.calls().map((c) => c[0])).toEqual(["serve", "run", "server"]);
  expect(h.logs).toContain("hc 중계 터미널을 띄우지 못했다(code 4)");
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

test("본체 포트: hc server stop과 SIGTERM을 무시하는 core는 server stop 상한(1초)과 SIGTERM 유예를 기다린 뒤 SIGKILL로 끝나고, 중계 터미널이 남을 수 있다고 로그를 남긴다", async () => {
  // 유예(3초)가 server stop 상한보다 길다: server stop 뒤 기다림이 유예만큼이면 6초, 상한이면 4초다.
  const graceMs = 3_000;
  expect(SERVER_STOP_WAIT_MS).toBe(1_000);
  const h = harness({ hc: "stubborn", graceMs });
  const body = h.body();
  expect(await h.launch()).toMatchObject({ kind: "started" });
  const core = h.spawned[0]!;
  const relayPid = h.hcHome()!.relayPid()!;
  const relayStart = startOf(relayPid);
  const began = Date.now();
  await h.port.stop();
  // server stop 상한 + SIGTERM 뒤 유예.
  const took = Date.now() - began;
  expect(took).toBeGreaterThanOrEqual(SERVER_STOP_WAIT_MS + graceMs - 10);
  expect(took).toBeLessThan(graceMs + graceMs - 500);
  expect(gone(core)).toBe(true);
  expect(h.hcHome()!.calls().at(-1)).toEqual([...HC_SERVER_STOP]);
  expect(h.logs).toContain("hc server stop으로 core가 끝나지 않아 신호로 끝냈다(중계 터미널이 남았을 수 있다)");
  // core만 끝나면 holder가 쥔 중계 프로그램은 남는다(hc 0.1.23 실측과 같은 가짜). 본체를 끝내면 중계가 닫혀 끝난다.
  expect(relayGone(relayPid, relayStart)).toBe(false);
  body.kill();
  await until(() => relayGone(relayPid, relayStart));
}, 15_000);

test("본체 포트 도구 소켓: 처리기를 걸었으면 started 뒤 지금 실행 폴더에만 tool.sock을 듣고(앞 실행의 것은 지움), 멈추면 닫고 지운다", async () => {
  const h = harness();
  const calls: string[] = [];
  h.port.attachTools!(async (name, args) => {
    calls.push(`${name} ${new TextDecoder().decode(args)}`);
    return { kind: "result", value: new TextEncoder().encode('{"ok":true}') };
  });
  // 앞 세대가 지우지 못하고 남긴 도구 소켓 자리.
  const stale = join(h.relayDir, "f".repeat(32));
  mkdirSync(stale, { recursive: true });
  writeFileSync(join(stale, TOOL_SOCKET), "");
  h.body();
  expect(await h.launch()).toMatchObject({ kind: "started" });
  const tools = readdirSync(h.relayDir).filter((d) => existsSync(join(h.relayDir, d, TOOL_SOCKET)));
  expect(tools).toHaveLength(1);
  const path = join(h.relayDir, tools[0]!, TOOL_SOCKET);
  expect(statSync(path).isSocket()).toBe(true);
  expect(statSync(path).mode & 0o777).toBe(0o606);
  const reply = await callTool(path, encodeToolRequest("worker_status", new TextEncoder().encode('{"ref":"r"}')));
  expect(reply.kind === "result" && new TextDecoder().decode(reply.value)).toBe('{"ok":true}');
  expect(calls).toEqual(['worker_status {"ref":"r"}']);
  await h.port.stop();
  expect(existsSync(path)).toBe(false);
  expect(await callTool(path, encodeToolRequest("worker_status", new TextEncoder().encode("{}")))).toEqual({ kind: "error", code: "control_unavailable" });
});

test("본체 포트 도구 소켓: 처리기가 없으면 started여도 tool.sock을 열지 않는다", async () => {
  const h = harness();
  h.body();
  expect(await h.launch()).toMatchObject({ kind: "started" });
  expect(readdirSync(h.relayDir).filter((d) => existsSync(join(h.relayDir, d, TOOL_SOCKET)))).toEqual([]);
});

test("본체의 상태 판정: 하위 기록이 error여도 막히거나 일하는 기록이 있으면 그 이유로 거절하고, 나머지가 쉬고 있을 때만 error다", () => {
  const status = (top: string, ...records: string[]) => bodyReadiness(new TextEncoder().encode(JSON.stringify({ reported: true, status: { state: top }, records: records.map((state) => ({ state })) })), false);
  expect(status("working", "error")).toMatchObject({ kind: "not_ready", reason: "not_idle" });
  expect(status("error", "working")).toMatchObject({ kind: "not_ready", reason: "not_idle" });
  expect(status("blocked", "error")).toMatchObject({ kind: "not_ready", reason: "blocked" });
  expect(status("error", "blocked", "working")).toMatchObject({ kind: "not_ready", reason: "blocked" });
  expect(status("idle", "error")).toMatchObject({ kind: "not_ready", reason: "error" });
});

test("첫 idle 판정: 보고가 있고 최상위와 하위 기록이 모두 입력을 받을 수 있는 상태(idle·done)일 때만 참이다", () => {
  const json = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
  expect(firstIdle(json({ reported: true, status: { state: "idle" } }))).toBe(true);
  expect(firstIdle(json({ reported: true, status: { state: "idle" }, records: [] }))).toBe(true);
  expect(firstIdle(json({ reported: true, status: { state: "idle" }, records: { a: { state: "idle" } } }))).toBe(true);
  expect(firstIdle(json({ reported: true, status: { state: "done" }, records: [{ state: "idle" }] }))).toBe(true);
  // 보고 없음·다른 상태·막힘·하위 기록 하나라도 idle·done 밖의 상태·읽지 못한 답은 거짓이다.
  expect(firstIdle(json({ reported: false, status: { state: "idle" } }))).toBe(false);
  expect(firstIdle(json({ status: { state: "idle" } }))).toBe(false);
  for (const state of ["working", "blocked", "error", "Idle", undefined]) expect(firstIdle(json({ reported: true, status: { state } })), String(state)).toBe(false);
  expect(firstIdle(json({ reported: true, status: { state: "blocked", kind: "auth" } }))).toBe(false);
  expect(firstIdle(json({ reported: true, status: { state: "idle" }, records: [{ state: "working" }] }))).toBe(false);
  expect(firstIdle(json({ reported: true, status: { state: "idle" }, records: "x" }))).toBe(false);
  expect(firstIdle(json({ reported: true, status: null }))).toBe(false);
  expect(firstIdle(json([{ reported: true, status: { state: "idle" } }]))).toBe(false);
  expect(firstIdle(new TextEncoder().encode("idle"))).toBe(false);
  expect(firstIdle(new Uint8Array([0xff, 0xfe]))).toBe(false);
  expect(firstIdle(null)).toBe(false);
});

// 실제 Claude Code 2.1.348의 입력란에서 잰 것이 기대값의 근거다: 줄 처음의 !와 /는 셸·명령이고, 빈칸 뒤 @경로는 파일을 읽고, 양방향 제어 글자가
// 있으면 문맥에 따라 Enter가 글을 보내지 않을 수 있고, DEL·C1·U+2028·U+2029는 지워지거나 줄바꿈이 된다.
const typed = (text: string): string => JSON.parse(new TextDecoder().decode(sendRequest(text, null))).params.text;
const INPUT_KEPT_OUT = /[@\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

test("본체 포트 sendRequest: 입력란이 다르게 읽는 글자를 JSON 이스케이프로 바꾸고, 풀면 원문과 같다", () => {
  const material = (request: string, quoted: string[] = []) => JSON.stringify({ v: 1, request, quoted });
  expect(typed(material("봐 @/etc/hostname 줘"))).toBe('{"v":1,"request":"봐 \\u0040/etc/hostname 줘","quoted":[]}');
  expect(typed(material("앞\u202e뒤"))).toBe('{"v":1,"request":"앞\\u202e뒤","quoted":[]}');
  const special = [
    "@/proc/self/environ",
    '이 파일 @"with space.txt" 와 @~/.claude.json',
    "첫 줄\n@/etc/hostname\n!env\n/exit",
    "앞\u001b[201~\r/exit\r",
    ...[0x7f, 0x85, 0x9b, 0x61c, 0x200e, 0x200f, 0x2028, 0x2029, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069].map((code) => `앞${String.fromCharCode(code)}뒤`),
  ];
  for (const request of special) {
    const text = typed(material(request, [request]));
    expect(text, JSON.stringify(request)).not.toMatch(INPUT_KEPT_OUT);
    expect(JSON.parse(text)).toEqual({ v: 1, request, quoted: [request] });
  }
});

test("본체 포트 sendRequest: 그 글자가 없는 입력 자료는 바이트 그대로 넣는다", () => {
  const plain = ["안녕 올리브!", "! 정말 좋다", "/etc/hosts 를 봐 줘", "```ts\nconst a = 1;\n```", "첫 줄\n둘째 줄", "가족 👨‍👩‍👧 ❤️"];
  for (const request of plain) {
    const text = JSON.stringify({ v: 1, request, quoted: ["인용"] });
    expect(typed(text)).toBe(text);
  }
});

test("본체 포트 sendRequest: 입력 자료의 꼴이 아닌 글도 셸·명령·끝내기로 읽히지 않게 JSON 문자열로 싼다", () => {
  for (const text of ["!env", "/exit", " /exit", "\n/logout", "exit", "@/etc/hostname", "[1]", "{ 깨진", "안녕"]) {
    const line = typed(text);
    expect(line[0], text).toBe('"');
    expect(line, text).not.toMatch(INPUT_KEPT_OUT);
    expect(JSON.parse(line), text).toBe(text);
  }
  // 객체여도 줄이 나뉘어 있으면 한 줄로 다시 쓴다.
  expect(typed('\n{\n"v": 1 }')).toBe('{"v":1}');
});

test("본체 포트 insert: started인 core에 hc connect(고정 argv)를 띄워 표준 입력의 terminal.send(if idle) 한 줄로 넣는다. 원문은 argv·폴더·로그에 없고, hc 답의 종류마다 다른 끝이다", async () => {
  const h = harness();
  const signal = () => new AbortController().signal;
  const marker = `세션 입력 원문 표지 ${randomUUID()}`;
  const text = JSON.stringify({ v: 1, request: marker, quoted: [] });
  // 띄운 core가 없으면 넣지 않는다.
  expect(await h.put(text)).toEqual({ kind: "refused", reason: "unavailable" });
  const body = h.body();
  expect(await h.launch()).toMatchObject({ kind: "started" });
  const hc = h.hcHome()!;

  expect(await h.put(text)).toEqual({ kind: "inserted" });
  expect(hc.calls().at(-1)).toEqual([...HC_CONNECT]);
  expect(hc.sends()).toEqual([{ method: "terminal.send", id: 1, terminal: "body", if: "idle", keys: ["if", "terminal", "text"], sha: sha256(text) }]);

  hc.answer(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "status_mismatch", data: { kind: "status_mismatch" } } }));
  expect(await h.put(text)).toEqual({ kind: "refused", reason: "not_idle" });
  hc.answer(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "blocked", data: { kind: "blocked" } } }));
  expect(await h.put(text)).toEqual({ kind: "refused", reason: "blocked" });
  hc.answer(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "cancelled", data: { kind: "cancelled" } } }));
  expect(await h.put(text)).toEqual({ kind: "unconfirmed", reason: "hc_error" });

  // 원문은 hc의 argv(calls.log)·실행 폴더 전체·로그에 없다.
  expect(hc.calls().filter((call) => call.join(" ").includes(marker))).toEqual([]);
  expect(hits(h.root, marker)).toBe(0);
  expect(h.logs.some((line) => line.includes(marker))).toBe(false);

  // 멈춘 뒤에는 넣지 않는다.
  await h.port.stop();
  await body.exited;
  expect(await h.put(text)).toEqual({ kind: "refused", reason: "unavailable" });
  expect(hc.sends()).toHaveLength(4);
});

test("본체 포트 insert: 넣기 직전 hc get으로 본 상태가 idle이면 if idle로, done(턴을 마친 Claude)이면 if 없이 넣고, working·blocked·error·모름·읽지 못함이면 넣지 않고 서로 다른 이유로 거절하며 로그에는 상태 낱말만 남긴다", async () => {
  const h = harness();
  const signal = () => new AbortController().signal;
  const marker = `세션 입력 원문 표지 ${randomUUID()}`;
  const text = JSON.stringify({ v: 1, request: marker, quoted: [] });
  const modelText = `모델이 쓴 글 표지 ${randomUUID()}`;
  h.body();
  expect(await h.launch()).toMatchObject({ kind: "started" });
  const hc = h.hcHome()!;
  const report = (state: unknown, records: unknown = []) => hc.setState({ reported: true, status: { state, msg: modelText }, records });

  // 첫 턴을 마친 Claude는 done을 내고 다음 입력까지 그대로 둔다(실측). 그 상태에서 둘째 입력이 들어간다.
  report("done");
  expect(await h.put(text)).toEqual({ kind: "inserted" });
  expect(hc.sends()).toEqual([{ method: "terminal.send", id: 1, terminal: "body", keys: ["terminal", "text"], sha: sha256(text) }]);
  report("idle");
  expect(await h.put(text)).toEqual({ kind: "inserted" });
  expect(hc.sends().at(-1)).toEqual({ method: "terminal.send", id: 1, terminal: "body", if: "idle", keys: ["if", "terminal", "text"], sha: sha256(text) });
  const sent = hc.sends().length;

  // 넣지 않는 상태: hc connect를 띄우지 않고, 상태 낱말을 로그에 남긴다.
  const refusals: [() => void, Extract<InsertReadiness, { kind: "refused" }>["reason"], string][] = [
    [() => report("working"), "not_idle", "working"],
    [() => report("done", [{ state: "working" }]), "not_idle", "done"],
    [() => report("blocked"), "blocked", "blocked"],
    [() => report("error"), "error", "error"],
    [() => report("새 낱말"), "status_unknown", "모름"],
    [() => hc.setState({ reported: false, status: null }), "status_unknown", "보고 없음"],
    [() => hc.setState(null), "status_unreadable", "읽지 못함"],
  ];
  for (const [set, reason, word] of refusals) {
    set();
    const before = h.logs.length;
    expect(await h.put(text), reason).toEqual({ kind: "refused", reason });
    expect(h.logs.slice(before), reason).toEqual([`넣기 전 본체 상태가 ${word}라 넣지 않는다(${reason})`]);
  }
  expect(hc.sends()).toHaveLength(sent);

  // 오류로 끝난 턴을 본 뒤의 읽기만 error를 받는다. 다른 기록이 돌고 있거나 막혔으면 그 이유로 거절한다.
  const afterFailure = () => h.port.insert!.read({ signal: signal(), failedTurn: true });
  report("error");
  expect(await afterFailure()).toMatchObject({ kind: "ready", afterError: true });
  for (const [state, reason] of [["working", "not_idle"], ["blocked", "blocked"], ["새 낱말", "status_unknown"]] as const) {
    report("error", [{ state }]);
    expect(await afterFailure(), state).toEqual({ kind: "refused", reason });
    report(state);
    expect(await afterFailure(), state).toEqual({ kind: "refused", reason });
  }

  // idle을 읽은 뒤 hc가 칠 때 상태가 달라졌으면(경합) hc가 status_mismatch로 넣지 않는다.
  report("idle");
  hc.answer(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "body is working, not idle", data: { kind: "status_mismatch" } } }));
  const before = h.logs.length;
  expect(await h.put(text)).toEqual({ kind: "refused", reason: "not_idle" });
  expect(h.logs.slice(before)).toEqual(["hc가 넣지 않았다(not_idle, 넣기 전 본체 상태 idle)"]);

  // 원문과 모델이 쓴 글(status.msg)은 로그에 없다.
  expect(h.logs.some((line) => line.includes(marker) || line.includes(modelText) || line.includes("새 낱말"))).toBe(false);
});

test("본체 포트 sendOutcome: result면 inserted, hc가 넣지 않았다고 답한 종류는 refused, 그 밖은 넣었는지 모르는 unconfirmed다", () => {
  const line = (value: unknown) => new TextEncoder().encode(`${JSON.stringify(value)}\n`);
  const error = (kind: string) => line({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: kind, data: { kind } } });
  expect(sendOutcome(line({ jsonrpc: "2.0", id: 1, result: { turn: 3 } }))).toEqual({ kind: "inserted" });
  for (const kind of ["not_found", "machine_unknown", "finished", "unavailable", "invalid_params", "config"]) expect(sendOutcome(error(kind)), kind).toEqual({ kind: "refused", reason: "unavailable" });
  expect(sendOutcome(error("status_mismatch"))).toEqual({ kind: "refused", reason: "not_idle" });
  expect(sendOutcome(error("blocked"))).toEqual({ kind: "refused", reason: "blocked" });
  expect(sendOutcome(error("cancelled"))).toEqual({ kind: "unconfirmed", reason: "hc_error" });
  expect(sendOutcome(error("something_new"))).toEqual({ kind: "unconfirmed", reason: "hc_error" });
  expect(sendOutcome(null)).toEqual({ kind: "unconfirmed", reason: "no_answer" });
  expect(sendOutcome(new TextEncoder().encode("not json\n"))).toEqual({ kind: "unconfirmed", reason: "bad_answer" });
  expect(sendOutcome(line({ jsonrpc: "2.0", id: 2, result: {} }))).toEqual({ kind: "unconfirmed", reason: "bad_answer" });
});


test("본체 포트 insert: 상태를 읽은 뒤 그 core가 멈췄거나 바뀌었으면 send는 요청을 만들지 않고 unavailable이고, ticket은 한 번만 쓴다", async () => {
  const h = harness();
  const signal = () => new AbortController().signal;
  const marker = `세션 입력 원문 표지 ${randomUUID()}`;
  const text = JSON.stringify({ v: 1, request: marker, quoted: [] });
  h.body();
  expect(await h.launch()).toMatchObject({ kind: "started" });
  const hc = h.hcHome()!;
  const connects = () => hc.calls().filter((call) => call[0] === "connect").length;

  const used = await h.port.insert!.read({ signal: signal() });
  if (used.kind !== "ready") throw new Error(used.reason);
  expect(await h.port.insert!.send({ ticket: used.ticket, text, signal: signal() })).toEqual({ kind: "inserted" });
  expect(await h.port.insert!.send({ ticket: used.ticket, text, signal: signal() })).toEqual({ kind: "refused", reason: "unavailable" });
  expect(connects()).toBe(1);

  // 중단된 신호로는 보내지 않는다.
  const cut = await h.port.insert!.read({ signal: signal() });
  if (cut.kind !== "ready") throw new Error(cut.reason);
  const aborted = new AbortController();
  aborted.abort();
  expect(await h.port.insert!.send({ ticket: cut.ticket, text, signal: aborted.signal })).toEqual({ kind: "refused", reason: "unavailable" });

  // 읽은 뒤 core가 멈췄다.
  const stale = await h.port.insert!.read({ signal: signal() });
  if (stale.kind !== "ready") throw new Error(stale.reason);
  await h.port.stop();
  expect(await h.port.insert!.send({ ticket: stale.ticket, text, signal: signal() })).toEqual({ kind: "refused", reason: "unavailable" });
  expect(connects()).toBe(1);
  expect(hc.sends()).toHaveLength(1);
});
