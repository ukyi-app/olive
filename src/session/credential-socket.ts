// 세션 실행기가 듣는 단 한 자리(J7): 중계 폴더의 경로 유닉스 소켓 하나로 본체 컨테이너의 init에게 자격 값을 한 번 넘긴다(설계 2.3의 6).
// TCP·abstract 소켓은 쓰지 않는다. 경로는 "/"로 시작해야 하고 NUL을 담지 못한다(abstract 이름은 NUL로 시작한다).
//
// - 첫 연결 하나만 본다. 그 상대의 uid(SO_PEERCRED)가 본체 uid이고 상대가 준비 바이트(아무 바이트)를 보낸 뒤에만 값을 다 쓰고 닫는다. 상대가 다르거나 확인하지 못하면 값을 쓰지 않고
//   그 결과로 끝난다(다음 연결을 기다리지 않는다: 파드 안에서 본체 밖의 연결은 그 자체로 이상하다). 둘째 연결부터는 곧바로 닫는다.
// - 값 배열은 부른 쪽 소유다. 이 파일은 사본을 만들지 않고 쓰다 만 자리(offset)만 쥔다. 끝나면 듣기를 멈추고 배열을 놓는다.
// - 기다림 상한·중단은 부른 쪽이 close()로 건다(body-port.ts가 start.ts의 bodyStartWaitMs signal에 맞춰). 준비 바이트가 오지 않는 연결도 그 상한으로 끝난다.
//
// 함정:
// - 소켓 파일은 bind 때 umask로 권한이 정해지고 chmod는 그 뒤다. 그 틈에 붙은 연결도 상대 uid 확인을 지나야 값을 받는다.
// - 경로에 파일이 이미 있으면 듣지 못한다(지우지 않는다). 소켓 파일을 지우는 일은 부른 쪽이 한다.
// - Bun의 socket.write는 다 쓰지 못하면 쓴 만큼만 돌려준다. 나머지는 drain에서 이어 쓴다.
// - 값을 쓰고 곧바로 닫으면, 본체 쪽 Bun이 연결 완료를 아직 처리하지 않았을 때 받은 바이트를 버리고 ECONNRESET을 낸다(커널은 값을
//   전한다). 준비 바이트는 본체가 연결 완료를 처리했다는 표시라서, 그 뒤에 쓰고 닫으면 이 경합이 없다.
// - SO_PEERCRED는 Bun이 내주지 않아 libc의 getsockopt를 bun:ffi로 부른다(glibc 이름 libc.so.6). 열지 못하면 확인하지 못한 것으로 본다.
import { dlopen, FFIType, ptr } from "bun:ffi";

export interface PeerCredentials {
  readonly pid: number;
  readonly uid: number;
  readonly gid: number;
}

// 연결 소켓의 fd에서 상대의 자격을 읽는다. 읽지 못하면 null이다.
export type PeerOf = (fd: number) => PeerCredentials | null;

export type HandOff =
  | { readonly kind: "delivered"; readonly peer: PeerCredentials }
  | { readonly kind: "peer_mismatch"; readonly peer: PeerCredentials }
  | { readonly kind: "peer_unverified" }
  // 값을 다 쓰기 전에 상대가 닫았다.
  | { readonly kind: "peer_closed" }
  // 듣지 못했거나(경로·권한) 쓰기가 실패했다.
  | { readonly kind: "socket_failed" }
  // 부른 쪽이 close()로 끝냈다.
  | { readonly kind: "closed" };

export interface CredentialSocket {
  readonly done: Promise<HandOff>;
  close(): void;
}

export interface CredentialSocketOptions {
  // 절대 경로.
  readonly path: string;
  // 듣기 시작한 뒤 소켓 파일에 줄 권한. 본체 uid가 붙을 수 있어야 한다.
  readonly mode: number;
  // 값을 받을 상대의 uid.
  readonly uid: number;
  readonly value: Uint8Array;
  chmod(path: string, mode: number): void;
  readonly peerOf?: PeerOf;
}

// linux의 SOL_SOCKET·SO_PEERCRED(x86_64·arm64)와 struct ucred{pid_t, uid_t, gid_t}의 크기.
const SOL_SOCKET = 1;
const SO_PEERCRED = 17;
const UCRED_BYTES = 12;

let getsockopt: ((fd: number, level: number, name: number, value: number, length: number) => number) | null | undefined;

export const peerOfSocket: PeerOf = (fd) => {
  if (getsockopt === undefined) {
    try {
      const lib = dlopen("libc.so.6", { getsockopt: { args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 } });
      getsockopt = (a, b, c, d, e) => lib.symbols.getsockopt(a, b, c, d as never, e as never);
    } catch {
      getsockopt = null;
    }
  }
  if (getsockopt === null) return null;
  const out = new Uint8Array(UCRED_BYTES);
  const length = new Uint32Array([UCRED_BYTES]);
  if (getsockopt(fd, SOL_SOCKET, SO_PEERCRED, ptr(out), ptr(length)) !== 0 || length[0] !== UCRED_BYTES) return null;
  const view = new DataView(out.buffer);
  return { pid: view.getInt32(0, true), uid: view.getUint32(4, true), gid: view.getUint32(8, true) };
};

interface Writable {
  write(bytes: Uint8Array): number;
  end(): void;
}

export function offerCredential(options: CredentialSocketOptions): CredentialSocket {
  const path = options.path;
  let settle!: (result: HandOff) => void;
  const done = new Promise<HandOff>((resolve) => (settle = resolve));
  let settled = false;
  let stopListening: () => void = () => {};
  let value: Uint8Array | null = options.value;
  let offset = 0;
  let served = false;
  let ready = false;
  let target: { readonly socket: Writable; readonly peer: PeerCredentials } | null = null;

  const finish = (result: HandOff) => {
    if (settled) return;
    settled = true;
    value = null;
    target = null;
    try {
      stopListening();
    } catch {
      // 이미 멈춘 듣기
    }
    settle(result);
  };
  const end = (socket: Writable) => {
    try {
      socket.end();
    } catch {
      // 이미 닫힌 연결
    }
  };
  const pump = () => {
    const current = target;
    if (current === null || value === null || !ready) return;
    while (offset < value.length) {
      let wrote: number;
      try {
        wrote = current.socket.write(value.subarray(offset));
      } catch {
        wrote = -1;
      }
      if (wrote < 0) {
        end(current.socket);
        return finish({ kind: "socket_failed" });
      }
      if (wrote === 0) return;
      offset += wrote;
    }
    // 끝을 먼저 정한다: end()는 같은 자리에서 close 처리기를 부를 수 있고, 그것이 다 쓴 연결을 peer_closed로 끝내면 안 된다.
    finish({ kind: "delivered", peer: current.peer });
    end(current.socket);
  };

  if (!path.startsWith("/") || path.includes("\0")) {
    finish({ kind: "socket_failed" });
    return { done, close: () => {} };
  }
  const peerOf = options.peerOf ?? peerOfSocket;
  try {
    const listener = Bun.listen<undefined>({
      unix: path,
      socket: {
        open: (socket) => {
          if (settled || served) return end(socket);
          served = true;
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
          target = { socket, peer };
          pump();
        },
        data: (socket, chunk) => {
          chunk.fill(0);
          if (target?.socket !== socket || ready) return;
          ready = true;
          pump();
        },
        drain: (socket) => {
          if (target?.socket === socket) pump();
        },
        close: (socket) => {
          if (target?.socket === socket) finish({ kind: "peer_closed" });
        },
        error: (socket) => {
          if (target?.socket === socket) finish({ kind: "peer_closed" });
        },
      },
    });
    stopListening = () => listener.stop(true);
  } catch {
    finish({ kind: "socket_failed" });
    return { done, close: () => {} };
  }
  try {
    options.chmod(path, options.mode);
  } catch {
    finish({ kind: "socket_failed" });
  }
  return { done, close: () => finish({ kind: "closed" }) };
}
