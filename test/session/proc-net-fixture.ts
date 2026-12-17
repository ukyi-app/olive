// 수신점 검사 시험의 고정 net 폴더: /proc/<pid>/net의 tcp·tcp6·udp·udp6·unix를 임시 폴더에 쓴다.
// 머리 줄과 줄 꼴은 리눅스 커널이 낸 실제 파일(bwrap --unshare-net의 새 namespace에서 listener-helper.ts가 연 소켓)을 옮긴 것이다.
// tcp 줄은 149자, udp 줄은 127자까지 공백으로 채운다(커널이 그 폭으로 채운다). 실제 파일과 같은 꼴인지는
// listeners.test.ts의 실제 커널 층 시험이 머리 줄과 줄 꼴(rowShape)을 대조해 본다.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ListenerKind } from "../../src/session/listeners.ts";

export const NET_HEADERS: Record<ListenerKind, string> = {
  tcp: "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode".padEnd(149),
  tcp6: "  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
  udp: "   sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode ref pointer drops".padEnd(127),
  udp6: "  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode ref pointer drops",
  unix: "Num       RefCount Protocol Flags    Type St Inode Path",
};

// 127.0.0.1의 TCP LISTEN(상태 0A), 127.0.0.1에 묶인 UDP(상태 07, 지역 포트 ≠ 0), listen을 부른 유닉스 스트림 소켓(플래그 00010000).
export type NetRow =
  | { readonly kind: "tcp_listen"; readonly inode: string }
  | { readonly kind: "udp_bound"; readonly inode: string }
  | { readonly kind: "unix_listen"; readonly inode: string; readonly path: string };

export function netLine(row: NetRow): { table: ListenerKind; line: string } {
  if (row.kind === "tcp_listen") {
    return { table: "tcp", line: `   0: 0100007F:B6AD 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 ${row.inode} 1 0000000000000000 100 0 0 10 0`.padEnd(149) };
  }
  if (row.kind === "udp_bound") {
    return { table: "udp", line: ` 2723: 0100007F:822A 00000000:0000 07 00000000:00000000 00:00000000 00000000  1000        0 ${row.inode} 2 0000000000000000 0`.padEnd(127) };
  }
  return { table: "unix", line: `0000000000000000: 00000002 00000000 00010000 0001 01 ${row.inode} ${row.path}` };
}

// dir에 다섯 표를 (다시) 쓰고 dir을 돌려준다. rows에 없는 표는 머리 줄만 있다.
export function writeNetDir(dir: string, rows: readonly NetRow[]): string {
  mkdirSync(dir, { recursive: true });
  for (const table of Object.keys(NET_HEADERS) as ListenerKind[]) {
    const lines = [NET_HEADERS[table], ...rows.map(netLine).filter((l) => l.table === table).map((l) => l.line)];
    writeFileSync(join(dir, table), `${lines.join("\n")}\n`);
  }
  return dir;
}

// 줄 꼴: 칸 수와 칸마다의 글자 꼴(16진 숫자는 h). 값이 실행마다 다른 칸(번호·uid·inode·참조 수·경로)은 *로 둔다.
export function rowShape(table: ListenerKind, line: string): string[] {
  const cols = line.trim().split(/\s+/);
  const varying = table === "unix" ? [6, 7] : table.startsWith("tcp") ? [0, 7, 9] : [0, 7, 9, 10];
  return cols.map((col, i) => (varying.includes(i) ? "*" : col.replace(/[0-9A-F]/g, "h")));
}
