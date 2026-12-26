// 본체 포트 시험의 가짜 실행 파일: 가짜 hc(core·중계 터미널·상태 자리)와 가짜 본체 init. 둘 다 시험 임시 폴더에 쓰고 이 bun으로 돈다.
// 가짜 hc는 이 bun을 shebang으로 쓰는 스크립트다(셸은 PWD를 더해 넘긴 환경을 그대로 보여 주지 않는다).
//
// 가짜 hc의 명령(실제 hc 0.1.23의 꼴 중 body-port.ts가 쓰는 다섯만):
// - serve: 오래 산다. 뜬 지 0.2초 뒤 core 소켓을 듣는다. $HOME/fake-hc/run.json(중계 터미널 요청)이 생기면 holder(hold)를 따로 띄운다.
//   실제 hc처럼 터미널은 core가 아니라 holder가 쥔다: core가 끝나도(SIGTERM, die) holder와 그 프로그램은 남는다
//   (실측, README "본체 포트(제어 쪽)"). server stop을 받으면 holder에게 끊기를 알리고 holder가 끝난 뒤 끝난다.
//   시험이 $HOME/fake-hc/die를 만들면 serve만 스스로 끝난다(core 끝남, holder는 남음).
// - hold: holder. run.json의 argv를 표준 입출력 파이프로 띄운다. 그 프로그램의 출력을 screen.log에 쌓고(hc의 화면 상태 자리), FAKE_IDLE_OSC를
//   FAKE_WORKING_OSC·FAKE_DONE_OSC·FAKE_BLOCKED_OSC·FAKE_ERROR_OSC를 보면 state.json을 그 상태 보고로 바꾼다(화면에서 마지막에 본 것). 띄운 프로그램의 pid는 relay.pid.
//   프로그램이 끝나면 holder도 끝난다.
//   close-terminal을 보면 프로그램의 표준 입력을 닫고(hc가 터미널을 닫음), server stop의 끊기를 보면 표준 입력을 닫고 SIGHUP을 띄운 핸들로 보낸다.
//   남은 holder가 시험 프로세스보다 오래 살지 않게 120초 뒤에는 프로그램을 SIGKILL로 끝내고 끝난다.
// - run --bg --name body -- <argv...>: core 소켓이 없으면 5, 있으면 run.json을 쓰고 0으로 끝난다. holder는 0.2초 뒤 그 프로그램을 띄운다.
// - get body --json: state.json을 찍는다. 없으면 1이다. hold-get 파일이 있으면 get-held를 만들고 그 파일이 지워질 때까지 답하지 않는다
//   (상태 읽기의 await 사이를 시험이 붙든다).
// - server stop: core 소켓이 없으면 {"stopped":false}로 0(실제 hc처럼 core를 새로 띄우지 않는다). 있으면 server-stop을 쓰고 core 소켓이
//   사라질 때까지(3초까지) 기다린 뒤 {"stopped":true}로 0이다.
// - connect: 표준 입력의 첫 줄(JSON-RPC 요청)을 읽어 방법·터미널·if·칸 이름과 글의 SHA-256만 sends.log에 남기고(글은 남기지 않는다),
//   send-answer.json이 있으면 그 줄을 답한다. 없으면 실제 hc 0.1.23처럼 state.json의 상태로 가른다: if가 있고 상태가 그 값과 다르면
//   status_mismatch, 상태가 blocked이고 force가 없으면 blocked, 그 밖은 result(status는 그 상태)다. 받은 글을 터미널에 넣지는 않는다.
//   모드 deliver만 받은 글을 inject-* 파일로 holder에 넘기고, holder가 글 + CR을 중계 터미널 프로그램의 표준 입력에 쓴다(실제 hc가 터미널에
//   글을 치고 Enter를 누르는 자리).
//   hold-connect 파일이 있으면 sends.log에 남기고(deliver면 글을 넘긴 뒤) 그 파일이 지워질 때까지 답하지 않는다(넣기가 끝나지 않은 사이를 시험이 붙든다).
// - 모드 stubborn의 serve는 SIGTERM과 server stop을 모두 무시한다(멈춘 core).
// 명령마다 argv를 calls.log에 한 줄 JSON으로 남긴다(holder 자신은 남기지 않는다).
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CREDENTIAL_SOCKET, RELAY_SOCKET } from "../../src/session/relay-layout.ts";

// 시험 안의 약속: 가짜 Claude·가짜 본체가 내고 가짜 hc가 그 상태로 읽는 바이트. 실제 OSC 7501의 꼴은 hc가 읽고 olive는 hc get의 답만 본다.
// 실제 Claude Code의 순서: 뜨면 idle, 입력을 받으면 working, 턴을 마치면 done이고 다음 입력까지 done 그대로다(Claude Code 2.1.339·hc 0.1.23 실측).
export const FAKE_IDLE_OSC = "\u001b]7501;idle\u0007";
export const FAKE_WORKING_OSC = "\u001b]7501;working\u0007";
export const FAKE_DONE_OSC = "\u001b]7501;done\u0007";
// API 오류로 턴을 마치면 done 대신 인증·계정 오류는 blocked, 나머지는 error다(Claude Code 2.1.358·hc 0.1.23 실측).
export const FAKE_BLOCKED_OSC = "\u001b]7501;blocked\u0007";
export const FAKE_ERROR_OSC = "\u001b]7501;error\u0007";

export type FakeHc = "idle" | "stubborn" | "quits" | "norun" | "deliver";

const fakeHc = (mode: FakeHc) => `#!${process.execPath}
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
const MARKS = [["idle", "${FAKE_IDLE_OSC}"], ["working", "${FAKE_WORKING_OSC}"], ["done", "${FAKE_DONE_OSC}"], ["blocked", "${FAKE_BLOCKED_OSC}"], ["error", "${FAKE_ERROR_OSC}"]];
const dir = process.env.HOME + "/fake-hc";
mkdirSync(dir, { recursive: true });
// 상태 보고는 같은 폴더의 임시 파일에 다 쓴 뒤 rename으로 바꾼다. 다른 프로세스(get·connect·시험)가 쓰는 도중의 JSON을 읽지 않게 한다.
const putState = (value) => {
  const tmp = dir + "/state-" + process.pid + ".tmp";
  writeFileSync(tmp, JSON.stringify(value));
  renameSync(tmp, dir + "/state.json");
};
const [cmd, ...rest] = process.argv.slice(2);
if (cmd !== "hold") appendFileSync(dir + "/calls.log", JSON.stringify([cmd, ...rest]) + "\\n");
const coreSocket = process.env.XDG_RUNTIME_DIR + "/herdr-core/" + process.env.HC_SESSION + ".sock";
if (cmd === "serve") {
  ${mode === "quits" ? "process.exit(3);" : ""}
  ${mode === "stubborn" ? 'process.on("SIGTERM", () => {});' : ""}
  // core 소켓 자리(실제 hc와 같은 <XDG_RUNTIME_DIR>/herdr-core/<HC_SESSION>.sock). 붙는 것은 없다. 늦게 뜨는 core를 흉내 낸다.
  await Bun.sleep(200);
  mkdirSync(process.env.XDG_RUNTIME_DIR + "/herdr-core", { recursive: true });
  Bun.listen({ unix: coreSocket, socket: { data: () => {} } });
  let holder = false;
  let stopping = false;
  setInterval(async () => {
    if (existsSync(dir + "/die")) process.exit(0);
    if (${mode === "stubborn" ? "false && " : ""}!stopping && existsSync(dir + "/server-stop")) {
      stopping = true;
      rmSync(dir + "/server-stop");
      if (holder) {
        writeFileSync(dir + "/hangup", "");
        for (let i = 0; i < 150 && !existsSync(dir + "/holder.end"); i++) await Bun.sleep(20);
      }
      try { unlinkSync(coreSocket); } catch {}
      process.exit(0);
    }
    if (holder || !existsSync(dir + "/run.json")) return;
    holder = true;
    renameSync(dir + "/run.json", dir + "/hold.json");
    putState({ reported: false, status: null });
    Bun.spawn([process.execPath, process.argv[1], "hold"], { stdin: "ignore", stdout: "ignore", stderr: "ignore", env: process.env }).unref();
  }, 20);
} else if (cmd === "hold") {
  const argv = JSON.parse(readFileSync(dir + "/hold.json", "utf8"));
  rmSync(dir + "/hold.json");
  // 터미널 프로그램이 늦게 뜨는 것을 흉내 낸다(중계 소켓은 run이 끝난 뒤에 생긴다).
  await Bun.sleep(200);
  const child = Bun.spawn(argv, { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  writeFileSync(dir + "/relay.pid", String(child.pid));
  void child.exited.then(() => {
    writeFileSync(dir + "/holder.end", "");
    process.exit(0);
  });
  setTimeout(() => child.kill("SIGKILL"), 120_000).unref();
  setInterval(() => {
    if (existsSync(dir + "/close-terminal")) {
      rmSync(dir + "/close-terminal");
      child.stdin.end();
    }
    if (existsSync(dir + "/hangup")) {
      rmSync(dir + "/hangup");
      child.stdin.end();
      child.kill("SIGHUP");
    }
    ${mode === "deliver" ? `for (const name of readdirSync(dir).filter((n) => n.startsWith("inject-")).sort()) {
      const text = readFileSync(dir + "/" + name, "utf8");
      rmSync(dir + "/" + name);
      child.stdin.write(text + "\\r");
      child.stdin.flush();
    }` : ""}
  }, 20);
  let screen = "";
  const decoder = new TextDecoder();
  for await (const chunk of child.stdout) {
    appendFileSync(dir + "/screen.log", chunk);
    screen += decoder.decode(chunk, { stream: true });
    let last = null;
    for (const [state, mark] of MARKS) {
      const at = screen.lastIndexOf(mark);
      if (at >= 0 && (last === null || at > last.at)) last = { state, at };
    }
    if (last !== null) putState({ reported: true, status: { state: last.state }, records: [] });
  }
} else if (cmd === "run") {
  ${mode === "norun" ? "process.exit(4);" : ""}
  // core 소켓이 없으면 실제 hc는 core를 따로 띄울 수 있다. 가짜는 그 자리에서 5로 끝난다.
  if (!existsSync(coreSocket)) process.exit(5);
  if (rest[0] !== "--bg" || rest[1] !== "--name" || rest[2] !== "body" || rest[3] !== "--") process.exit(2);
  writeFileSync(dir + "/run.tmp", JSON.stringify(rest.slice(4)));
  renameSync(dir + "/run.tmp", dir + "/run.json");
} else if (cmd === "server") {
  if (rest.join(" ") !== "stop") process.exit(2);
  if (!existsSync(coreSocket)) {
    process.stdout.write(JSON.stringify({ stopped: false }) + "\\n");
    process.exit(0);
  }
  writeFileSync(dir + "/server-stop", "");
  for (let i = 0; i < 150 && existsSync(coreSocket); i++) await Bun.sleep(20);
  process.stdout.write(JSON.stringify({ stopped: !existsSync(coreSocket) }) + "\\n");
} else if (cmd === "connect") {
  if (rest.length !== 0) process.exit(2);
  const { createHash } = await import("node:crypto");
  const request = JSON.parse((await new Response(Bun.stdin.stream()).text()).split("\\n")[0]);
  const params = request.params ?? {};
  appendFileSync(dir + "/sends.log", JSON.stringify({ method: request.method, id: request.id, terminal: params.terminal, if: params.if, keys: Object.keys(params).sort(), sha: createHash("sha256").update(String(params.text)).digest("hex") }) + "\\n");
  if (existsSync(dir + "/send-answer.json")) {
    process.stdout.write(readFileSync(dir + "/send-answer.json", "utf8").trim() + "\\n");
    process.exit(0);
  }
  let state = null;
  try { state = JSON.parse(readFileSync(dir + "/state.json", "utf8")).status?.state ?? null; } catch {}
  const refuse = (kind, message) => {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code: -32000, message, data: { kind, hint: "nothing was typed" } } }) + "\\n");
    process.exit(0);
  };
  if (params.if != null && state !== params.if) refuse("status_mismatch", "body is " + state + ", not " + params.if);
  if (state === "blocked" && params.force !== true) refuse("blocked", "body is blocked");
  ${mode === "deliver" ? 'writeFileSync(dir + "/inject.tmp", String(params.text)); renameSync(dir + "/inject.tmp", dir + "/inject-" + Date.now() + "-" + process.pid);' : ""}
  while (existsSync(dir + "/hold-connect")) await Bun.sleep(20);
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { turn: 1, status: state, started: true } }) + "\\n");
} else if (cmd === "get") {
  if (existsSync(dir + "/hold-get")) {
    writeFileSync(dir + "/get-held", "");
    while (existsSync(dir + "/hold-get")) await Bun.sleep(20);
  }
  if (rest.join(" ") !== "body --json" || !existsSync(dir + "/state.json")) process.exit(1);
  process.stdout.write(readFileSync(dir + "/state.json"));
} else process.exit(2);
`;

// 가짜 본체 init: 중계 폴더에서 자격 소켓을 찾아 붙어 준비 바이트 하나를 보내고, 닫힐 때까지 읽은 바이트의 SHA-256과 길이를 한 줄 찍는다(값은 찍지 않는다).
// 모드 idle은 그 뒤 같은 실행 폴더의 중계 소켓에 붙어 FAKE_IDLE_OSC를 쓰고, quiet는 붙기만 한다. 둘 다 중계가 닫히면 끝난다. take는 곧 끝난다.
const FAKE_BODY = `
import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
const relay = process.argv[2];
const mode = process.argv[3];
let path;
for (let i = 0; i < 1000 && path === undefined; i++) {
  try { for (const d of readdirSync(relay)) if (existsSync(join(relay, d, "${CREDENTIAL_SOCKET}"))) path = join(relay, d, "${CREDENTIAL_SOCKET}"); } catch {}
  if (path === undefined) await Bun.sleep(10);
}
const chunks = [];
await new Promise((resolve) => Bun.connect({ unix: path, socket: { open: (s) => { s.write(new Uint8Array([1])); }, data: (_s, c) => { chunks.push(new Uint8Array(c)); }, close: resolve, error: resolve } }).catch(resolve));
const all = Buffer.concat(chunks);
console.log(JSON.stringify({ sha: createHash("sha256").update(all).digest("hex"), bytes: all.length }));
if (mode !== "take") {
  const done = () => process.exit(0);
  await Bun.connect({ unix: join(dirname(path), "${RELAY_SOCKET}"), socket: { open: (s) => { if (mode === "idle") s.write("${FAKE_IDLE_OSC}"); }, data: () => {}, close: done, error: done, connectError: done } }).catch(done);
  setInterval(() => {}, 60_000);
}
`;

// root 아래에 가짜 hc(없음이면 만들지 않음)와 가짜 본체 스크립트를 쓴다.
export function installFakes(root: string, hc: FakeHc | "missing" = "idle") {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  const hcBin = join(bin, "hc");
  if (hc !== "missing") {
    writeFileSync(hcBin, fakeHc(hc));
    chmodSync(hcBin, 0o755);
  }
  const bodyScript = join(root, "body.mjs");
  writeFileSync(bodyScript, FAKE_BODY);
  return { hcBin, bodyScript };
}

export type FakeBodyMode = "idle" | "quiet" | "take";

// 가짜 본체 하나를 띄운다. result는 찍은 첫 줄이다. 시험은 이 핸들로만 그 자식을 끝낸다.
export function spawnFakeBody(bodyScript: string, relayDir: string, mode: FakeBodyMode = "idle") {
  const child = Bun.spawn([process.execPath, bodyScript, relayDir, mode], { stdout: "pipe", stderr: "ignore" });
  const firstLine = (async () => {
    let text = "";
    const decoder = new TextDecoder();
    for await (const chunk of child.stdout) {
      text += decoder.decode(chunk, { stream: true });
      if (text.includes("\n")) break;
    }
    return JSON.parse(text.split("\n")[0]!) as { sha: string; bytes: number };
  })();
  return {
    pid: child.pid,
    start: startOf(child.pid),
    // 끝난 자식에는 보내지 않는다(회수된 번호를 받은 다른 프로세스가 맞지 않는다).
    kill: () => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    },
    exited: child.exited,
    result: firstLine,
  };
}

// 가짜 hc의 기록(시험이 읽는다). core의 HOME 아래 fake-hc 폴더.
export function fakeHcFiles(home: string) {
  const dir = join(home, "fake-hc");
  const read = (name: string) => {
    try {
      return readFileSync(join(dir, name), "utf8");
    } catch {
      return null;
    }
  };
  return {
    dir,
    calls: () => (read("calls.log") ?? "").split("\n").filter((l) => l !== "").map((l) => JSON.parse(l) as string[]),
    relayPid: () => {
      const pid = read("relay.pid");
      return pid === null ? null : Number(pid);
    },
    screen: () => read("screen.log") ?? "",
    sends: () => (read("sends.log") ?? "").split("\n").filter((l) => l !== "").map((l) => JSON.parse(l) as Record<string, unknown>),
    answer: (line: string) => writeFileSync(join(dir, "send-answer.json"), line),
    // hc get이 찍는 상태 보고(가짜 holder가 다음 화면 바이트를 받으면 덮어쓴다). null이면 지워 hc get이 1로 끝나게 한다.
    // 가짜 hc와 같이 임시 파일에 쓴 뒤 rename으로 바꾼다(읽는 쪽이 반쯤 쓴 JSON을 보지 않는다).
    setState: (value: unknown) => {
      if (value === null) return rmSync(join(dir, "state.json"), { force: true });
      const tmp = join(dir, `state-test-${process.pid}.tmp`);
      writeFileSync(tmp, JSON.stringify(value));
      renameSync(tmp, join(dir, "state.json"));
    },
    state: () => {
      const text = read("state.json");
      return text === null ? null : (JSON.parse(text) as { reported?: boolean; status?: { state?: string } | null });
    },
    // 다음 hc get이 답하기 전에 멈추게 한다. getHeld는 그 get이 멈춘 자리에 왔는지, releaseGet은 풀기다.
    holdGet: () => {
      rmSync(join(dir, "get-held"), { force: true });
      writeFileSync(join(dir, "hold-get"), "");
    },
    getHeld: () => existsSync(join(dir, "get-held")),
    releaseGet: () => rmSync(join(dir, "hold-get"), { force: true }),
    // 다음 hc connect들이 요청을 sends.log에 남긴 뒤 답하기 전에 멈추게 한다. releaseConnect가 푼다.
    holdConnect: () => writeFileSync(join(dir, "hold-connect"), ""),
    releaseConnect: () => rmSync(join(dir, "hold-connect"), { force: true }),
    // core(serve)가 스스로 끝나게 한다.
    die: () => writeFileSync(join(dir, "die"), ""),
    // core가 띄운 중계 터미널 프로그램의 표준 입력을 닫는다.
    closeTerminal: () => writeFileSync(join(dir, "close-terminal"), ""),
  };
}

// /proc/<pid>/stat의 시작 시각(22번째 칸). 없으면 null이다. 같은 pid를 받은 다른 프로세스와 가른다.
export function startOf(pid: number): string | null {
  try {
    return readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]!.split(" ")[19]!;
  } catch {
    return null;
  }
}
