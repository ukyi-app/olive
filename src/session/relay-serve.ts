// hc 중계 터미널의 프로그램(설계 2.1·2.3의 5): 제어 쪽 hc core가 터미널 하나에서 띄운다(body-port.ts의 HC_RELAY).
// 인자 <중계 소켓 경로> <본체 uid>. 환경을 읽지 않는다. 터미널(표준 입출력)과 중계 소켓(relay-socket.ts)의 바이트를 그대로 잇는다.
// 이 프로그램은 화면 상태를 내지 않는다: hc가 이 터미널에서 본 상태(OSC 7501)는 본체가 낸 바이트에서만 온다.
//
// - 표준 입력이 닫히면(hc가 터미널을 닫음) 중계를 닫고 끝난다. SIGTERM·SIGHUP도 같다(hc kill에 relay.end는 stopped, 실측).
// - 함정: 터미널은 core(hc serve)가 아니라 holder(herdr-core hold)가 쥔다. core만 끝나면(SIGTERM·죽음) 이 프로그램은 holder와 함께 남아
//   본체의 중계 연결을 쥐고 있다(hc 0.1.23 실측). 제어 쪽은 hc server stop으로 끝낸다(body-port.ts의 endCore).
// - 끝날 때 중계 소켓과 같은 폴더에 relay.end(끝의 이름)를 남긴다(제어 쪽 깨짐 감시 watch.ts가 읽는다). 남기지 못해도 종료 코드는 같다.
// - 종료 코드: 0 이은 연결이 닫혔거나 터미널이 닫힘, 1 상대가 본체가 아님·확인 못 함·듣지 못함, 2 인자가 틀림.
// - 함정: 터미널이 줄 편집·에코를 하면 본체 쪽 PTY와 겹친다. 표준 입력이 터미널이면 날 바이트 모드로 둔다.
import { chmodSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { RELAY_END, RELAY_SOCKET } from "./relay-layout.ts";
import { type RelayEnd, serveRelay } from "./relay-socket.ts";

// 중계 소켓 파일의 권한: 본체 uid는 제어와 그룹을 나누지 않아 기타 권한으로 붙는다. 누가 이어지는지는 상대 uid 확인이 가른다.
const RELAY_SOCKET_MODE = 0o606;
const UID = /^(0|[1-9][0-9]{0,9})$/;

export const RELAY_EXIT = { closed: 0, refused: 1, usage: 2 } as const;

export function relayExit(end: RelayEnd): number {
  return end.kind === "peer_closed" || end.kind === "closed" || end.kind === "stopped" ? RELAY_EXIT.closed : RELAY_EXIT.refused;
}

// 끝의 이름을 임시 파일에 쓰고 rename한다(감시가 반쯤 쓴 파일을 읽지 않는다).
export function writeRelayEnd(socketPath: string, end: RelayEnd): boolean {
  const target = join(dirname(socketPath), RELAY_END);
  try {
    writeFileSync(`${target}.tmp`, `${JSON.stringify({ end: end.kind })}\n`, { mode: 0o644 });
    renameSync(`${target}.tmp`, target);
    return true;
  } catch {
    return false;
  }
}

export async function runRelay(argv: readonly string[]): Promise<number> {
  const [path, uid] = argv;
  if (argv.length !== 2 || !isAbsolute(path!) || !path!.endsWith(`/${RELAY_SOCKET}`) || !UID.test(uid!)) return RELAY_EXIT.usage;
  const relay = serveRelay({
    path: path!,
    mode: RELAY_SOCKET_MODE,
    uid: Number(uid),
    chmod: chmodSync,
    unlink: unlinkSync,
    onData: (bytes) => process.stdout.write(bytes),
  });
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  process.stdin.on("data", (chunk: Uint8Array) => relay.write(chunk));
  process.stdin.on("end", () => relay.close());
  process.stdin.on("error", () => relay.close());
  for (const signal of ["SIGTERM", "SIGHUP"] as const) process.on(signal, () => relay.close());
  const end = await relay.done;
  writeRelayEnd(path!, end);
  process.stderr.write(`olive relay: ${end.kind}\n`);
  return relayExit(end);
}

if (import.meta.main) process.exit(await runRelay(Bun.argv.slice(2)));
