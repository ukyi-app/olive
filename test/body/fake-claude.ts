// 본체 init 시험의 가짜 Claude: 시험 임시 폴더에 쓰는 스크립트이고 이 bun을 shebang으로 쓴다.
// 뜨면 한 줄 JSON(PTY 여부, pid, 부모 pid, 받은 자격 환경의 SHA-256, 환경 이름, 출구 프록시 환경의 값, argv, 작업 폴더, 뜬 순간 HOME의
// .claude.json 내용(없거나 읽지 못하면 null))을 찍는다. 자격 값은 찍지 않는다.
// 그 뒤 표준 입력의 줄마다 "got:<줄>"을 찍는다. osc는 첫 줄 뒤 가짜 hc가 idle로 읽는 바이트(FAKE_IDLE_OSC)를 낸다.
// flood는 첫 줄 뒤 "#" FLOOD_BYTES개와 FLOOD_END 줄을 동기로 다 쓴 뒤 5로 끝난다(끝날 때 중계에 남은 화면).
// orphan은 뜨자마자 0.2초 뒤 끝나는 손자(sleep)를 떼어 놓고(부모 sh가 먼저 끝난다) 그 pid를 첫 줄의 orphan에 싣는다.
// 줄 "check"에는 그 손자의 /proc 상태 글자(없으면 gone)를 "orphan:<글자>"로, 줄 "quit"에는 5로 끝난다.
// connector는 실제 Claude Code처럼 MCP 연결기를 자식으로 하나 띄우고(argv[0]만 연결기 경로인 sh, 표준 입력이 닫히면 끝난다) "connector:<pid>"를 찍는다.
// 줄 "kill"에는 연결기를 SIGKILL로 끝내고, "swap"에는 새 연결기를 띄운 뒤 처음 것을 끝내고, "leave"에는 연결기를 끝낸 0.2초 뒤 자신도 5로 끝난다
// (실제 Claude Code도 스스로 끝날 때 연결기를 먼저 끝낸다). 끝내기는 모두 띄운 핸들로 한다.
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONNECTOR_PATH } from "../../src/body/config.ts";
import { CREDENTIAL_ENV, PROXY_ENV } from "../../src/claude/env.ts";
import { FAKE_IDLE_OSC } from "../session/fake-body.ts";

export type FakeClaude = "idle" | "osc" | "stubborn" | "quits" | "flood" | "orphan" | "connector";

export const FLOOD_BYTES = 1024 * 1024;
export const FLOOD_END = "flood-end";

const flood = `
const fs = await import("node:fs");
const put = (bytes) => {
  for (let offset = 0; offset < bytes.length; ) {
    try {
      offset += fs.writeSync(1, bytes, offset);
    } catch (error) {
      if (error.code !== "EAGAIN") throw error;
      Bun.sleepSync(1);
    }
  }
};
put(new Uint8Array(${FLOOD_BYTES}).fill(0x23));
put(new TextEncoder().encode("\\n${FLOOD_END}\\n"));
process.exit(5);
`;

const orphanStart = `
const spawned = Bun.spawnSync(["/bin/sh", "-c", "sleep 0.2 >/dev/null 2>&1 </dev/null & echo $!"]);
const orphan = Number(new TextDecoder().decode(spawned.stdout).trim());
`;

const orphanLoop = `
const { readFileSync } = await import("node:fs");
const stateOf = (pid) => {
  try {
    const stat = readFileSync("/proc/" + pid + "/stat", "latin1");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0];
  } catch {
    return "gone";
  }
};
for await (const line of console) {
  if (line === "quit") process.exit(5);
  if (line === "check") process.stdout.write("orphan:" + stateOf(orphan) + "\\n");
}
`;

const connectorLoop = `
const connect = () => {
  const child = Bun.spawn({ cmd: ["/bin/sh", "-c", "read line"], argv0: "${CONNECTOR_PATH}", stdio: ["pipe", "ignore", "ignore"] });
  process.stdout.write("connector:" + child.pid + "\\n");
  return child;
};
const connector = connect();
for await (const line of console) {
  if (line === "swap") connect();
  if (line === "kill" || line === "swap" || line === "leave") connector.kill("SIGKILL");
  if (line === "leave") setTimeout(() => process.exit(5), 200);
}
`;

const tail = (mode: FakeClaude) => {
  if (mode === "quits") return "process.exit(5);";
  if (mode === "flood") return flood;
  if (mode === "orphan") return orphanLoop;
  if (mode === "connector") return connectorLoop;
  return 'for await (const line of console) process.stdout.write("got:" + line + "\\n");';
};

const script = (mode: FakeClaude) => `#!${process.execPath}
import { createHash } from "node:crypto";
${mode === "stubborn" ? 'process.on("SIGTERM", () => {});' : ""}
${mode === "orphan" ? orphanStart : "const orphan = null;"}
const token = process.env.${CREDENTIAL_ENV} ?? "";
let state = null;
try {
  state = JSON.parse((await import("node:fs")).readFileSync((process.env.HOME ?? "") + "/.claude.json", "utf8"));
} catch {}
const facts = { ready: true, tty: process.stdin.isTTY === true, pid: process.pid, ppid: process.ppid, sha: createHash("sha256").update(token).digest("hex"), keys: Object.keys(process.env).sort(), proxy: process.env.${PROXY_ENV} ?? null, argv: process.argv.slice(2), cwd: process.cwd(), orphan, state };
process.stdout.write(JSON.stringify(facts) + "\\n");
${mode === "osc" ? `process.stdout.write(${JSON.stringify(FAKE_IDLE_OSC)});` : ""}
${tail(mode)}
`;

export function installFakeClaude(root: string, mode: FakeClaude): string {
  const path = join(root, `claude-${mode}`);
  writeFileSync(path, script(mode));
  chmodSync(path, 0o755);
  return path;
}

export interface Facts {
  readonly ready: true;
  readonly tty: boolean;
  readonly pid: number;
  readonly ppid: number;
  readonly sha: string;
  readonly keys: string[];
  readonly proxy: string | null;
  readonly argv: string[];
  readonly cwd: string;
  readonly orphan: number | null;
  readonly state: unknown;
}

// 중계로 받은 화면에서 가짜 Claude의 첫 줄을 꺼낸다. 아직 없으면 null이다.
export function factsIn(screen: string): Facts | null {
  const line = /\{"ready":true.*?\}(?=\r?\n)/.exec(screen)?.[0];
  return line === undefined ? null : (JSON.parse(line) as Facts);
}
