// 본체 init이 PID 1로서 물려받은 고아를 거둔다. 커널은 부모를 잃은 후손을 PID 1에 붙이고, 끝난 뒤에는 PID 1이 기다릴(wait) 때까지
// 좀비(Z)로 남긴다. Bun은 자기가 띄운 자식(Claude)만 기다린다.
//
// - 거두는 것: /proc에서 상태가 Z이고 부모가 이 프로세스인 항목 가운데 지킬 pid(Claude)가 아닌 것만, 그 pid를 지정한 waitpid(WNOHANG).
//   waitpid(-1)은 쓰지 않는다: Claude의 종료 상태를 Bun보다 먼저 가져가면 Claude의 종료 코드를 잃는다.
// - 지킬 pid는 띄운 직후 같은 차례에서 더한다(init.ts의 onSpawned). 훑기는 처음부터 끝까지 동기라 그 사이에 끼지 않는다.
// - 진입점은 자기가 PID 1일 때만 켠다. 그 밖(시험·로컬)에서 이 프로세스의 자식은 다른 누가 기다리는 것이라 건드리지 않는다.
// - 훑기는 SIGCHLD마다 한 번이다. 겹친 SIGCHLD는 하나로 올 수 있지만 훑기가 그때의 좀비를 모두 본다.
// - 함정: libc 이름은 "libc.so.6"이다. glibc와 musl(본체 이미지의 Alpine) 둘 다 이 이름으로 열린다(Bun 1.4.5 실측).
//   glibc의 "libc.so"는 링커 스크립트라 열리지 않는다.
import { dlopen, FFIType } from "bun:ffi";
import { readdirSync, readFileSync } from "node:fs";

export interface ProcEntry {
  readonly pid: number;
  readonly ppid: number;
  // /proc/<pid>/stat의 셋째 칸(R·S·D·Z·T 등).
  readonly state: string;
}

// /proc/<pid>/stat 한 줄. 둘째 칸(comm)은 괄호 안에 공백·괄호를 담을 수 있어 마지막 ")" 뒤에서 상태와 부모를 읽는다(proc(5)).
export function parseStat(text: string): ProcEntry | null {
  const open = text.indexOf(" (");
  const close = text.lastIndexOf(")");
  if (open < 1 || close < open) return null;
  const pid = Number(text.slice(0, open));
  const [state, ppid] = text.slice(close + 2).split(" ");
  if (!Number.isSafeInteger(pid) || pid < 1 || state === undefined || state.length !== 1 || ppid === undefined || !/^[0-9]+$/.test(ppid)) return null;
  return { pid, ppid: Number(ppid), state };
}

// 거둘 pid: 좀비이고, 부모가 self이고, 지킬 pid가 아닌 것.
export function orphanZombies(entries: readonly ProcEntry[], self: number, keep: ReadonlySet<number>): number[] {
  return entries.filter((entry) => entry.state === "Z" && entry.ppid === self && !keep.has(entry.pid)).map((entry) => entry.pid);
}

export type ReapSweep =
  | { readonly kind: "swept"; readonly reaped: number; readonly failed: number }
  // /proc 목록을 읽지 못했다.
  | { readonly kind: "proc_unreadable" };

export interface ReaperPorts {
  readonly self: number;
  // /proc의 프로세스들. 목록을 읽지 못하면 null이다.
  readonly listProc: () => ProcEntry[] | null;
  // waitpid(pid, WNOHANG): 거뒀으면 pid, 아직이면 0, 실패면 -1.
  readonly waitpid: (pid: number) => number;
}

export interface Reaper {
  keep(pid: number): void;
  sweep(): ReapSweep;
}

export function createReaper(ports: ReaperPorts): Reaper {
  const keep = new Set<number>();
  return {
    keep: (pid) => void keep.add(pid),
    sweep: () => {
      const entries = ports.listProc();
      if (entries === null) return { kind: "proc_unreadable" };
      let reaped = 0;
      let failed = 0;
      for (const pid of orphanZombies(entries, ports.self, keep)) {
        if (ports.waitpid(pid) === pid) reaped++;
        else failed++;
      }
      return { kind: "swept", reaped, failed };
    },
  };
}

function listProc(): ProcEntry[] | null {
  let names: string[];
  try {
    names = readdirSync("/proc");
  } catch {
    return null;
  }
  const entries: ProcEntry[] = [];
  for (const name of names) {
    if (!/^[1-9][0-9]*$/.test(name)) continue;
    let text: string;
    try {
      text = readFileSync(`/proc/${name}/stat`, "latin1");
    } catch {
      // 그 사이 거둬진 프로세스
      continue;
    }
    const entry = parseStat(text);
    if (entry !== null) entries.push(entry);
  }
  return entries;
}

const WNOHANG = 1;

function libcWaitpid(): ((pid: number) => number) | null {
  try {
    const libc = dlopen("libc.so.6", { waitpid: { args: [FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 } });
    const status = new Int32Array(1);
    return (pid) => libc.symbols.waitpid(pid, status, WNOHANG);
  } catch {
    return null;
  }
}

export type ReaperStart =
  | { readonly ok: true; readonly reaper: Reaper }
  // PID 1이 아니다(켜지 않는다).
  | { readonly ok: false; readonly reason: "not_pid1" }
  // libc의 waitpid를 열지 못했다.
  | { readonly ok: false; readonly reason: "libc_unavailable" };

// 진입점이 부른다. PID 1이면 SIGCHLD마다 훑는다. 거둔 수·실패는 log로만 알린다(본체 init의 차례와 종료 코드는 바꾸지 않는다).
export function startReaper(pid: number, log: (line: string) => void): ReaperStart {
  if (pid !== 1) return { ok: false, reason: "not_pid1" };
  const waitpid = libcWaitpid();
  if (waitpid === null) return { ok: false, reason: "libc_unavailable" };
  const reaper = createReaper({ self: pid, listProc, waitpid });
  process.on("SIGCHLD", () => {
    const swept = reaper.sweep();
    if (swept.kind === "proc_unreadable") log("/proc을 읽지 못해 고아를 거두지 못했다");
    else if (swept.failed > 0) log(`고아 ${swept.failed}개를 거두지 못했다`);
  });
  return { ok: true, reaper };
}
