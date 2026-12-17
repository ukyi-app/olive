// 세션 실행기 쪽 둘째 듣는 자리(D-259): 중계 폴더의 경로 유닉스 소켓 하나로 본체 init의 중계 연결 하나를 받아 바이트를 잇는다.
// hc 중계 터미널 안에서 도는 중계 프로그램(relay-serve.ts)이 부른다. TCP·abstract 소켓은 쓰지 않는다. 경로는 "/"로 시작해야 하고
// NUL을 담지 못한다(abstract 이름은 NUL로 시작한다).
//
// - 첫 연결 하나만 본다. 그 상대의 uid(SO_PEERCRED)가 본체 uid일 때만 잇는다. 상대 pid는 쓰지 않는다(다른 PID 공간에서는 0으로 온다).
//   상대가 다르거나 확인하지 못하면 아무 바이트도 쓰지 않고 그 결과로 끝난다. 받은 뒤에는 듣기를 멈춰 둘째 연결이 붙지 못한다.
// - 이 파일은 바이트를 해석하지 않는다. 화면 상태(첫 idle)는 hc가 터미널 출력에서 읽는다(body-port.ts).
//
// 함정:
// - 소켓 파일은 bind 때 umask로 권한이 정해지고 chmod는 그 뒤다. 그 틈에 붙은 연결도 상대 uid 확인을 지나야 이어진다.
// - Bun의 socket.write는 다 쓰지 못하면 쓴 만큼만 돌려준다. 남은 바이트는 줄에 두고 drain에서 이어 쓴다.
import { type PeerCredentials, type PeerOf, peerOfSocket } from "./credential-socket.ts";
import { RELAY_PENDING_MAX } from "./relay-layout.ts";

export type RelayEnd =
  // 본체 쪽이 이은 연결을 닫았다(본체 init이 끝났다).
  | { readonly kind: "peer_closed" }
  // 이은 연결이 이쪽 사정으로 끊겼다(쓰기 실패, 상대가 읽지 않아 쌓인 바이트가 상한을 넘음, 소켓 오류).
  | { readonly kind: "closed" }
  | { readonly kind: "peer_mismatch"; readonly peer: PeerCredentials }
  | { readonly kind: "peer_unverified" }
  // 듣지 못했다(경로·권한).
  | { readonly kind: "socket_failed" }
  // 부른 쪽이 close()로 끝냈다.
  | { readonly kind: "stopped" };

export interface RelaySocket {
  readonly done: Promise<RelayEnd>;
  // 본체 쪽으로 보낼 바이트(터미널의 키 입력). 잇기 전에 온 바이트는 버린다.
  write(bytes: Uint8Array): void;
  close(): void;
}

export interface RelaySocketOptions {
  // 절대 경로.
  readonly path: string;
  // 듣기 시작한 뒤 소켓 파일에 줄 권한. 본체 uid가 붙을 수 있어야 한다.
  readonly mode: number;
  // 이을 상대의 uid.
  readonly uid: number;
  chmod(path: string, mode: number): void;
  // 본체 쪽에서 받은 바이트(본체의 화면). 이은 뒤에만 부른다.
  onData(bytes: Uint8Array): void;
  // 상대를 받은 뒤 소켓 파일을 지운다.
  unlink(path: string): void;
  readonly peerOf?: PeerOf;
}

interface Writable {
  write(bytes: Uint8Array): number;
  end(): void;
}

const end = (socket: Writable) => {
  try {
    socket.end();
  } catch {
    // 이미 닫힌 연결
  }
};

export function serveRelay(options: RelaySocketOptions): RelaySocket {
  const path = options.path;
  let settle!: (result: RelayEnd) => void;
  const done = new Promise<RelayEnd>((resolve) => (settle = resolve));
  let settled = false;
  let stopListening: () => void = () => {};
  let served = false;
  let live: Writable | null = null;
  let pending: Uint8Array[] = [];
  let pendingBytes = 0;

  const finish = (result: RelayEnd) => {
    if (settled) return;
    settled = true;
    pending = [];
    pendingBytes = 0;
    const socket = live;
    live = null;
    if (socket !== null) end(socket);
    try {
      stopListening();
    } catch {
      // 이미 멈춘 듣기
    }
    settle(result);
  };
  const flush = () => {
    while (live !== null && pending.length > 0) {
      const head = pending[0]!;
      let wrote: number;
      try {
        wrote = live.write(head);
      } catch {
        wrote = -1;
      }
      if (wrote < 0) return finish({ kind: "closed" });
      pendingBytes -= Math.min(wrote, head.length);
      if (wrote < head.length) {
        pending[0] = head.subarray(wrote);
        return;
      }
      pending.shift();
    }
  };

  if (!path.startsWith("/") || path.includes("\0")) {
    finish({ kind: "socket_failed" });
    return { done, write: () => {}, close: () => {} };
  }
  const peerOf = options.peerOf ?? peerOfSocket;
  try {
    const listener = Bun.listen<undefined>({
      unix: path,
      socket: {
        open: (socket) => {
          if (settled || served) return end(socket);
          served = true;
          // 둘째 연결을 받지 않는다. 이은 연결은 그대로 둔다.
          listener.stop(false);
          try {
            options.unlink(path);
          } catch {
            // 지우지 못해도 듣기는 이미 멈췄다
          }
          const fd = (socket as unknown as { readonly fd?: unknown }).fd;
          const peer = typeof fd === "number" ? peerOf(fd) : null;
          if (peer === null) {
            end(socket);
            return finish({ kind: "peer_unverified" });
          }
          if (peer.uid !== options.uid) {
            end(socket);
            return finish({ kind: "peer_mismatch", peer });
          }
          live = socket;
        },
        data: (socket, chunk) => {
          if (live === socket) options.onData(new Uint8Array(chunk));
        },
        drain: (socket) => {
          if (live === socket) flush();
        },
        close: (socket) => {
          if (live === socket) finish({ kind: "peer_closed" });
        },
        error: (socket) => {
          if (live === socket) finish({ kind: "closed" });
        },
      },
    });
    stopListening = () => listener.stop(true);
  } catch {
    finish({ kind: "socket_failed" });
    return { done, write: () => {}, close: () => {} };
  }
  try {
    options.chmod(path, options.mode);
  } catch {
    finish({ kind: "socket_failed" });
  }
  return {
    done,
    write: (bytes) => {
      if (live === null || bytes.length === 0) return;
      pending.push(new Uint8Array(bytes));
      pendingBytes += bytes.length;
      if (pendingBytes > RELAY_PENDING_MAX) return finish({ kind: "closed" });
      flush();
    },
    close: () => finish({ kind: "stopped" }),
  };
}
