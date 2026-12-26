// 시나리오 프로세스가 시작했지만 아직 끝나지 않은 입출력(파일 작업, TLS로 보냈지만 상대가 아직 읽지 못한 바이트)을 센다.
// wire-scenario.ts의 settle은 이것이 하나도 없을 때만 시각을 옮긴다. 실제 시간으로 잰 조용함만으로는 할 일을 마친 것과
// 디스크나 CPU의 차례를 기다리는 것을 가르지 못한다.
// 함정: 제품 모듈은 읽힐 때 node:fs/promises의 함수를 붙잡으므로, 그보다 먼저 읽혀야 한다(wire-seed.ts가 bun --preload에서 읽는다).
// 함정: 여기서 세지 않는 비동기 입출력(콜백 꼴의 node:fs, Bun.file, 자식 프로세스)이 시나리오에 들면 그 약속을 tracked로 감싼다.
import { createRequire, syncBuiltinESMExports } from "node:module";
import { Duplex } from "node:stream";
import { TLSSocket } from "node:tls";

type Method = (this: unknown, ...args: unknown[]) => unknown;

let moves = 0;
const running = new Map<symbol, string>();
const unread = new Map<string, number>();

// 입출력이 시작되거나 끝날 때마다 는다.
export const movement = (): number => moves;
export const unfinished = (): string[] => [...running.values(), ...[...unread].filter(([, bytes]) => bytes !== 0).map(([ports, bytes]) => `TLS ${ports} ${bytes}바이트`)];

export function tracked<T>(what: string, work: Promise<T>): Promise<T> {
  const id = Symbol();
  const end = () => {
    moves++;
    running.delete(id);
  };
  moves++;
  running.set(id, what);
  work.then(end, end);
  return work;
}

function trackAll(target: object, label: string) {
  for (const [name, { value }] of Object.entries(Object.getOwnPropertyDescriptors(target)) as [string, PropertyDescriptor][]) {
    if (typeof value !== "function" || name === "constructor") continue;
    const original = value as Method;
    (target as Record<string, unknown>)[name] = function (this: unknown, ...args: unknown[]) {
      const result = original.apply(this, args);
      return result instanceof Promise ? tracked(`${label}.${name}`, result) : result;
    };
  }
}

const files = createRequire(import.meta.url)("node:fs/promises") as typeof import("node:fs/promises");
const probe = await files.open("/dev/null");
trackAll(Object.getPrototypeOf(probe) as object, "FileHandle");
await probe.close();
trackAll(files, "fs");
syncBuiltinESMExports();

// 연결의 두 끝이 모두 이 프로세스에 있다. 한 연결의 양쪽 끝은 포트 둘이 같으므로 보낸 바이트와 읽은 바이트를 그 이름으로 맞춘다.
const portsOf = new WeakMap<TLSSocket, string>();
const closed = new Set<string>();
function moved(socket: TLSSocket, bytes: number) {
  let ports = portsOf.get(socket);
  if (ports === undefined) {
    const name = [socket.localPort, socket.remotePort].sort().join("-");
    portsOf.set(socket, (ports = name));
    // 닫힌 연결에 남은 바이트는 아무도 읽지 않는다.
    socket.once("close", () => {
      closed.add(name);
      unread.delete(name);
    });
  }
  moves++;
  if (!closed.has(ports)) unread.set(ports, (unread.get(ports) ?? 0) + bytes);
}
// 함정: Bun의 연결하는 쪽 소켓은 write를 Duplex.prototype에서 제 칸으로 옮겨 적어 TLSSocket.prototype의 write를 지나지 않는다. 그래서 Duplex에서 센다.
const stream = Duplex.prototype as unknown as { write: Method; push: Method };
const { write, push } = stream;
stream.write = function (this: unknown, ...args: unknown[]) {
  if (this instanceof TLSSocket) moved(this, Buffer.byteLength(args[0] as string | Uint8Array));
  return write.apply(this, args);
};
stream.push = function (this: unknown, ...args: unknown[]) {
  if (this instanceof TLSSocket && args[0] !== null) moved(this, -Buffer.byteLength(args[0] as Uint8Array));
  return push.apply(this, args);
};
