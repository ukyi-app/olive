// 본체 포트 시험의 가짜 실행 파일: 가짜 hc(core·중계 터미널·상태 자리)와 가짜 본체 init. 둘 다 시험 임시 폴더에 쓰고 이 bun으로 돈다.
// 가짜 hc는 이 bun을 shebang으로 쓰는 스크립트다(셸은 PWD를 더해 넘긴 환경을 그대로 보여 주지 않는다).
//
// 가짜 hc의 명령(실제 hc 0.1.23의 꼴 중 body-port.ts가 쓰는 셋만):
// - serve: 오래 산다. 뜬 지 0.2초 뒤 core 소켓을 듣는다. $HOME/fake-hc/run.json(중계 터미널 요청)이 생기면 그 argv를 표준 입출력 파이프로 띄운다. 그 프로그램의 출력을
//   screen.log에 쌓고(hc의 화면 상태 자리), FAKE_IDLE_OSC를 보면 state.json을 idle 보고로 바꾼다. 띄운 프로그램의 pid는 relay.pid.
//   serve가 끝나면 파이프가 닫혀 중계 프로그램은 표준 입력의 끝을 보고 끝난다.
//   시험이 $HOME/fake-hc/die를 만들면 serve가 스스로 끝나고(core 끝남), close-terminal을 만들면 띄운 프로그램의 표준 입력을 닫는다(hc가 터미널을 닫음).
// - run --bg --name body -- <argv...>: core 소켓이 없으면 5, 있으면 run.json을 쓰고 0으로 끝난다. serve는 0.2초 뒤 그 프로그램을 띄운다.
// - get body --json: state.json을 찍는다. 없으면 1이다.
// - connect: 표준 입력의 첫 줄(JSON-RPC 요청)을 읽어 방법·터미널·if·칸 이름과 글의 SHA-256만 sends.log에 남기고(글은 남기지 않는다),
//   send-answer.json이 있으면 그 줄을, 없으면 result 한 줄을 답한다. 받은 글을 터미널에 넣지는 않는다. 모드 deliver만 그 글을 inject-* 파일로
//   serve에 넘기고, serve가 글 + CR을 중계 터미널 프로그램의 표준 입력에 쓴다(실제 hc가 터미널에 글을 치고 Enter를 누르는 자리).
//   deliver에서 hold-connect 파일이 있으면 글을 넘긴 뒤 그 파일이 지워질 때까지 답하지 않는다(넣기가 끝나지 않은 사이를 시험이 붙든다).
// 명령마다 argv를 calls.log에 한 줄 JSON으로 남긴다.
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CREDENTIAL_SOCKET, RELAY_SOCKET } from "../../src/session/relay-layout.ts";

// 시험 안의 약속: 가짜 Claude·가짜 본체가 내고 가짜 hc가 idle로 읽는 바이트. 실제 OSC 7501의 꼴은 hc가 읽고 olive는 hc get의 답만 본다.
export const FAKE_IDLE_OSC = "\u001b]7501;idle\u0007";

export type FakeHc = "idle" | "stubborn" | "quits" | "norun" | "deliver";

const fakeHc = (mode: FakeHc) => `#!${process.execPath}
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
const IDLE = "${FAKE_IDLE_OSC}";
const dir = process.env.HOME + "/fake-hc";
mkdirSync(dir, { recursive: true });
const [cmd, ...rest] = process.argv.slice(2);
appendFileSync(dir + "/calls.log", JSON.stringify([cmd, ...rest]) + "\\n");
if (cmd === "serve") {
  ${mode === "quits" ? "process.exit(3);" : ""}
  ${mode === "stubborn" ? 'process.on("SIGTERM", () => {});' : ""}
  // core 소켓 자리(실제 hc와 같은 <XDG_RUNTIME_DIR>/herdr-core/<HC_SESSION>.sock). 붙는 것은 없다. 늦게 뜨는 core를 흉내 낸다.
  await Bun.sleep(200);
  mkdirSync(process.env.XDG_RUNTIME_DIR + "/herdr-core", { recursive: true });
  Bun.listen({ unix: process.env.XDG_RUNTIME_DIR + "/herdr-core/" + process.env.HC_SESSION + ".sock", socket: { data: () => {} } });
  let child = null;
  setInterval(() => {
    if (existsSync(dir + "/die")) process.exit(0);
    if (child !== null && child !== true && existsSync(dir + "/close-terminal")) {
      rmSync(dir + "/close-terminal");
      child.stdin.end();
    }
  }, 20);
  setInterval(async () => {
    const req = dir + "/run.json";
    if (child !== null || !existsSync(req)) return;
    const argv = JSON.parse(readFileSync(req, "utf8"));
    rmSync(req);
    writeFileSync(dir + "/state.json", JSON.stringify({ reported: false, status: null }));
    // 터미널 프로그램이 늦게 뜨는 것을 흉내 낸다(중계 소켓은 run이 끝난 뒤에 생긴다).
    child = true;
    await Bun.sleep(200);
    child = Bun.spawn(argv, { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
    writeFileSync(dir + "/relay.pid", String(child.pid));
    (async () => {
      let screen = "";
      const decoder = new TextDecoder();
      for await (const chunk of child.stdout) {
        appendFileSync(dir + "/screen.log", chunk);
        screen += decoder.decode(chunk, { stream: true });
        if (screen.includes(IDLE)) writeFileSync(dir + "/state.json", JSON.stringify({ reported: true, status: { state: "idle" }, records: [] }));
      }
    })();
  }, 20);
  ${mode === "deliver" ? `setInterval(() => {
    if (child === null || child === true) return;
    for (const name of readdirSync(dir).filter((n) => n.startsWith("inject-")).sort()) {
      const text = readFileSync(dir + "/" + name, "utf8");
      rmSync(dir + "/" + name);
      child.stdin.write(text + "\\r");
      child.stdin.flush();
    }
  }, 20);` : ""}
} else if (cmd === "run") {
  ${mode === "norun" ? "process.exit(4);" : ""}
  // core 소켓이 없으면 실제 hc는 core를 따로 띄울 수 있다. 가짜는 그 자리에서 5로 끝난다.
  if (!existsSync(process.env.XDG_RUNTIME_DIR + "/herdr-core/" + process.env.HC_SESSION + ".sock")) process.exit(5);
  if (rest[0] !== "--bg" || rest[1] !== "--name" || rest[2] !== "body" || rest[3] !== "--") process.exit(2);
  writeFileSync(dir + "/run.tmp", JSON.stringify(rest.slice(4)));
  renameSync(dir + "/run.tmp", dir + "/run.json");
} else if (cmd === "connect") {
  if (rest.length !== 0) process.exit(2);
  const { createHash } = await import("node:crypto");
  const request = JSON.parse((await new Response(Bun.stdin.stream()).text()).split("\\n")[0]);
  const params = request.params ?? {};
  appendFileSync(dir + "/sends.log", JSON.stringify({ method: request.method, id: request.id, terminal: params.terminal, if: params.if, keys: Object.keys(params).sort(), sha: createHash("sha256").update(String(params.text)).digest("hex") }) + "\\n");
  ${mode === "deliver" ? 'writeFileSync(dir + "/inject.tmp", String(params.text)); renameSync(dir + "/inject.tmp", dir + "/inject-" + Date.now() + "-" + process.pid); while (existsSync(dir + "/hold-connect")) await Bun.sleep(20);' : ""}
  const answer = existsSync(dir + "/send-answer.json") ? readFileSync(dir + "/send-answer.json", "utf8") : JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { turn: 1, status: "idle", started: true } });
  process.stdout.write(answer.trim() + "\\n");
} else if (cmd === "get") {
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
