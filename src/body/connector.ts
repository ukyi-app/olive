// Claude의 MCP 연결기를 지켜본다. 연결기가 한 번 죽으면 Claude Code는 새로 띄우더라도 다음 턴부터 답 도구를 쓰지 못한다(2.1.348 실측).
// 그 세션은 사람에게 답할 길이 없으므로 본체 init이 Claude를 끝내고, 제어의 깨짐 보고를 거쳐 새 세션이 열린다.
//
// - 찾기: Claude의 자식 가운데 argv[0]이 연결기 경로인 살아 있는 프로세스. 처음 본 하나를 끝까지 따라가고 뒤에 뜬 것은 보지 않는다.
// - 알아보기: pid와 시작 시각. 같은 pid를 다른 프로세스가 다시 받아도 살아 있다고 보지 않는다.
// - 헛판정은 멀쩡한 세션을 끝내고 다시 띄운 세션에서 되풀이된다. 그래서 /proc이 분명히 "없다"고 답한 것만 사라짐으로 보고, 읽기 오류와
//   모르는 꼴은 아무것도 정하지 않고 다음 차례에 다시 본다.
// - 멈췄지만 죽지 않은 연결기는 알아채지 못한다.
import { readdirSync, readFileSync } from "node:fs";
import { CONNECTOR_PATH, type CONNECTOR_WATCH } from "./config.ts";
import { parseStat } from "./reap.ts";

export interface Connector {
  readonly pid: number;
  // /proc/<pid>/stat의 스물두째 칸(부팅 뒤 시작 시각).
  readonly start: string;
}

// 실패는 Node의 오류(code 있음)로 던진다.
export interface ProcReader {
  // /proc 바로 아래 이름들.
  names(): readonly string[];
  stat(pid: number | "self"): string;
  cmdline(pid: number): string;
}

export type ConnectorFind = { readonly kind: "found"; readonly connector: Connector } | { readonly kind: "none" } | { readonly kind: "unknown" };
export type ConnectorLook = "alive" | "gone" | "unknown";

const realProc: ProcReader = {
  names: () => readdirSync("/proc"),
  stat: (pid) => readFileSync(`/proc/${pid}/stat`, "latin1"),
  cmdline: (pid) => readFileSync(`/proc/${pid}/cmdline`, "utf8"),
};

type Read = { readonly kind: "text"; readonly text: string } | { readonly kind: "absent" } | { readonly kind: "failed" };

// 끝난 프로세스는 여는 때 ENOENT, 읽는 때 ESRCH다.
function read(take: () => string): Read {
  try {
    return { kind: "text", text: take() };
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    return { kind: code === "ENOENT" || code === "ESRCH" ? "absent" : "failed" };
  }
}

interface Seen {
  readonly ppid: number;
  readonly ended: boolean;
  readonly start: string;
}

function parse(text: string): Seen | null {
  const entry = parseStat(text);
  // 마지막 ")" 뒤의 첫 칸이 셋째 칸(상태)이다.
  const start = text.slice(text.lastIndexOf(")") + 2).split(" ")[19];
  if (entry === null || start === undefined || !/^[0-9]+$/.test(start)) return null;
  return { ppid: entry.ppid, ended: entry.state === "Z" || entry.state === "X", start };
}

export function findConnector(parent: number, proc: ProcReader = realProc): ConnectorFind {
  let names: readonly string[];
  try {
    names = proc.names();
  } catch {
    return { kind: "unknown" };
  }
  let unclear = false;
  for (const name of names) {
    if (!/^[1-9][0-9]*$/.test(name)) continue;
    const pid = Number(name);
    const stat = read(() => proc.stat(pid));
    if (stat.kind === "absent") continue;
    const seen = stat.kind === "text" ? parse(stat.text) : null;
    if (seen === null) {
      unclear = true;
      continue;
    }
    if (seen.ppid !== parent || seen.ended) continue;
    const cmdline = read(() => proc.cmdline(pid));
    if (cmdline.kind === "failed") unclear = true;
    if (cmdline.kind === "text" && cmdline.text.split("\0")[0] === CONNECTOR_PATH) return { kind: "found", connector: { pid, start: seen.start } };
  }
  return { kind: unclear ? "unknown" : "none" };
}

export function lookAtConnector(connector: Connector, proc: ProcReader = realProc): ConnectorLook {
  const stat = read(() => proc.stat(connector.pid));
  // /proc 자체를 볼 수 없어도 ENOENT다. 자기 자신이 보일 때만 없다고 믿는다.
  if (stat.kind === "absent") return read(() => proc.stat("self")).kind === "text" ? "gone" : "unknown";
  const seen = stat.kind === "text" ? parse(stat.text) : null;
  if (seen === null) return "unknown";
  return seen.ended || seen.start !== connector.start ? "gone" : "alive";
}

export type ConnectorLost = { readonly kind: "gone"; readonly pid: number } | { readonly kind: "never_seen" };

export interface ConnectorWatchOptions {
  readonly find: () => ConnectorFind;
  readonly look: (connector: Connector) => ConnectorLook;
  readonly timing: { readonly [K in keyof typeof CONNECTOR_WATCH]: number };
  readonly setTimer: (ms: number, fire: () => void) => () => void;
  readonly log: (line: string) => void;
}

export interface ConnectorWatch {
  // 처음 본 연결기가 사라지고 settleMs가 지났거나(gone), 한 번도 보지 못한 채 상한에 닿으면(never_seen) 한 번 풀린다.
  readonly lost: Promise<ConnectorLost>;
  // 부른 뒤에는 lost가 풀리지 않는다.
  cancel(): void;
}

export function watchConnector(options: ConnectorWatchOptions): ConnectorWatch {
  const { find, look, timing, setTimer, log } = options;
  let resolve!: (lost: ConnectorLost) => void;
  const lost = new Promise<ConnectorLost>((done) => (resolve = done));
  let cancelTimer = () => {};
  let blind = false;
  const unknown = () => {
    if (!blind) log("/proc을 읽지 못해 MCP 연결기가 살아 있는지 모른다. 다시 본다");
    blind = true;
  };
  // 상한은 시계가 아니라 "없음"을 확인한 횟수로 센다. 못 읽은 차례와 본체 init이 멈춰 있던 시간이 들지 않는다.
  let missingMs = 0;
  const seek = () => {
    const found = find();
    if (found.kind === "found") {
      log(`MCP 연결기를 찾았다(pid ${found.connector.pid})`);
      return follow(found.connector);
    }
    if (found.kind === "unknown") unknown();
    else missingMs += timing.findEveryMs;
    if (missingMs >= timing.findLimitMs) return resolve({ kind: "never_seen" });
    cancelTimer = setTimer(timing.findEveryMs, seek);
  };
  const follow = (connector: Connector) => {
    cancelTimer = setTimer(timing.watchEveryMs, () => {
      const state = look(connector);
      if (state === "gone") {
        cancelTimer = setTimer(timing.settleMs, () => resolve({ kind: "gone", pid: connector.pid }));
        return;
      }
      if (state === "unknown") unknown();
      follow(connector);
    });
  };
  cancelTimer = setTimer(timing.findEveryMs, seek);
  return { lost, cancel: () => cancelTimer() };
}
