// D-250(본체가 여는 수신점은 안 됨)의 제어 쪽 검사(설계 2.6·2.10). 파드의 컨테이너는 네트워크 namespace를 함께 쓰므로 제어 컨테이너의
// /proc/self/net이 본체가 연 소켓도 보여 준다. 시작된 실행 동안 깨짐 감시(watch.ts)가 주기마다 부른다.
//
// 수신점으로 보는 것:
// - tcp·tcp6: 상태 0A(LISTEN)인 줄. 하나라도 있으면 found다(제어 쪽은 TCP를 듣지 않는다, AGENTS.md).
// - unix: 플래그에 __SO_ACCEPTCON(0x10000)이 있는 줄(listen을 부른 소켓). 경로가 허용 뿌리(제어 쪽 실행 폴더·중계 폴더) 아래면 제어가 연 것
//   (core 소켓, 중계·자격·도구 소켓)이라 넘긴다. abstract 이름(@)·이름 없음·뿌리 밖 경로는 found다. 경로는 묶은 쪽의 mount namespace의
//   글자다: 본체에는 중계 폴더가 읽기 전용으로 붙고 실행 폴더는 붙지 않아, 본체가 그 뿌리 아래에 소켓을 묶을 수 없다는 것이 전제다.
// - udp·udp6: 상태 07이고 지역 포트가 0이 아닌 줄(묶였고 상대가 정해지지 않은 소켓). 이름 풀이가 잠깐 여는 소켓과 가르려고 같은 inode가
//   연이은 두 검사에 모두 보일 때만 found다.
// tcp6·udp6 파일이 없으면(IPv6가 꺼진 커널) 빈 표로 본다. 그 밖에 읽지 못하면 unverified다(확인하지 못한 채 넘기지 않는다).
import { readFile } from "node:fs/promises";
import { join } from "node:path";

export const PROC_NET = "/proc/self/net";
// 검사 간격(설계 2.6의 10초).
export const LISTENER_SCAN_MS = 10_000;

export type ListenerKind = "tcp" | "tcp6" | "udp" | "udp6" | "unix";

export interface Listener {
  readonly kind: ListenerKind;
  readonly inode: string;
}

export type ListenerVerdict =
  | { readonly kind: "clear" }
  | { readonly kind: "found"; readonly listener: Listener }
  // 표를 읽지 못했거나 꼴이 틀렸다.
  | { readonly kind: "unverified"; readonly table: ListenerKind };

const ACCEPTCON = 0x10000;

// /proc/net/tcp·udp 꼴: 머리 한 줄 뒤 "sl local rem st ... inode" 칸. 꼴이 틀린 줄이 있으면 null이다.
function inetRows(text: string): { local: string; state: string; inode: string }[] | null {
  const rows = [];
  for (const line of text.split("\n").slice(1)) {
    if (line.trim() === "") continue;
    const cols = line.trim().split(/\s+/);
    if (cols.length < 10 || !/^[0-9A-F]+:[0-9A-F]{4}$/.test(cols[1]!) || !/^[0-9A-F]{2}$/.test(cols[3]!) || !/^\d+$/.test(cols[9]!)) return null;
    rows.push({ local: cols[1]!, state: cols[3]!, inode: cols[9]! });
  }
  return rows;
}

// /proc/net/unix 꼴: 머리 한 줄 뒤 "Num RefCount Protocol Flags Type St Inode [Path]". 꼴이 틀린 줄이 있으면 null이다.
function unixRows(text: string): { flags: number; inode: string; path: string | null }[] | null {
  const rows = [];
  for (const line of text.split("\n").slice(1)) {
    if (line.trim() === "") continue;
    const cols = line.trim().split(/\s+/);
    if (cols.length < 7 || !/^[0-9A-Fa-f]+$/.test(cols[3]!) || !/^\d+$/.test(cols[6]!)) return null;
    rows.push({ flags: Number.parseInt(cols[3]!, 16), inode: cols[6]!, path: cols.length > 7 ? cols.slice(7).join(" ") : null });
  }
  return rows;
}

export interface ListenerCheckOptions {
  // 읽을 net 폴더(기본 /proc/self/net). 시험은 다른 namespace의 /proc/<pid>/net을 준다.
  readonly procNet: string;
  // 제어가 소켓을 묶는 뿌리(절대 경로). 그 아래 경로의 unix 수신점은 넘긴다.
  readonly allowedRoots: readonly string[];
  readonly read?: (path: string) => Promise<string>;
}

// 검사 하나를 돌려준다. udp의 연이은 관찰을 기억하므로 실행마다 하나씩 만든다.
export function createListenerCheck(options: ListenerCheckOptions): () => Promise<ListenerVerdict> {
  const read = options.read ?? ((path: string) => readFile(path, "utf8"));
  const roots = options.allowedRoots.map((root) => (root.endsWith("/") ? root : `${root}/`));
  let seenUdp = new Set<string>();
  const table = async (kind: ListenerKind): Promise<string | null | "missing"> => {
    try {
      return await read(join(options.procNet, kind));
    } catch (error) {
      if ((kind === "tcp6" || kind === "udp6") && (error as { code?: string } | null)?.code === "ENOENT") return "missing";
      return null;
    }
  };
  return async () => {
    const udpNow = new Set<string>();
    let found: Listener | null = null;
    for (const kind of ["tcp", "tcp6", "udp", "udp6"] as const) {
      const text = await table(kind);
      if (text === "missing") continue;
      const rows = text === null ? null : inetRows(text);
      if (rows === null) return { kind: "unverified", table: kind };
      for (const row of rows) {
        if (kind.startsWith("tcp") && row.state === "0A") found ??= { kind, inode: row.inode };
        if (kind.startsWith("udp") && row.state === "07" && !row.local.endsWith(":0000")) {
          udpNow.add(`${kind}:${row.inode}`);
          if (seenUdp.has(`${kind}:${row.inode}`)) found ??= { kind, inode: row.inode };
        }
      }
    }
    seenUdp = udpNow;
    const text = await table("unix");
    const rows = text === null || text === "missing" ? null : unixRows(text);
    if (rows === null) return { kind: "unverified", table: "unix" };
    for (const row of rows) {
      if ((row.flags & ACCEPTCON) === 0) continue;
      const allowed = row.path !== null && row.path.startsWith("/") && roots.some((root) => row.path!.startsWith(root));
      if (!allowed) found ??= { kind: "unix", inode: row.inode };
    }
    return found === null ? { kind: "clear" } : { kind: "found", listener: found };
  };
}
