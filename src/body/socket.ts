// 본체가 소켓을 쓰는 단 한 자리: 제어 컨테이너가 연 경로 유닉스 소켓 셋(본체 init의 자격·중계, MCP 연결기의 도구)에 붙기만 하고 듣지 않는다(J7, D-250).
// 붙은 직후 상대의 uid(SO_PEERCRED)가 제어 uid인지 본다. 자격 소켓에는 그 확인을 지난 뒤 준비 바이트 하나를 보낸다(제어는 그 뒤에만 값을 쓴다). 중계 폴더는 본체에 읽기 전용이라 본체 안의 다른 프로그램이 그 자리에
// 소켓을 만들 수는 없지만, 확인을 두 겹으로 둔다. 상대 pid는 쓰지 않는다: 다른 컨테이너(다른 PID 공간)에서는 0으로 온다.
//
// 함정:
// - 받은 조각(chunk)은 복사한 뒤 0으로 채운다. 자격 값은 부른 쪽이 쓴 뒤 0으로 채운다.
// - 자격 값의 상한은 감독 값 틀의 상한(CREDENTIAL_MAX_BYTES)과 같다. 넘으면 받은 것을 버리고 연결을 닫는다.
// - Bun의 socket.write는 다 쓰지 못하면 쓴 만큼만 돌려준다. 중계는 남은 바이트를 줄에 두고 drain에서 이어 쓴다. 그 줄은 이 프로세스의
//   메모리에만 있어 닫으면 사라진다. 끝낼 때는 close 대신 finish로 상한 안에서 줄을 비운 뒤 닫는다.
import { type PeerCredentials, type PeerOf, peerOfSocket } from "../session/credential-socket.ts";
import { RELAY_PENDING_MAX } from "../session/relay-layout.ts";
import { decodeToolReply, TOOL_REPLY_MAX_BYTES, ToolFrameReader, type ToolReply } from "../session/tool-wire.ts";
import { CREDENTIAL_MAX_BYTES } from "../transport/framing.ts";

type PeerCheck = { readonly kind: "ok" } | { readonly kind: "peer_mismatch"; readonly peer: PeerCredentials } | { readonly kind: "peer_unverified" };

export type CredentialReceipt =
  | { readonly kind: "received"; readonly value: Uint8Array }
  // 붙지 못했다(아직 없거나, 그 사이 제어가 지웠다). 부른 쪽은 다시 찾는다.
  | { readonly kind: "absent" }
  // 붙는 중에 제어가 연결을 끊었다(ECONNRESET). 없음이 아니다: 제어는 한 번만 넘기므로 다시 찾아도 받을 값이 없다.
  | { readonly kind: "reset" }
  | { readonly kind: "peer_mismatch"; readonly peer: PeerCredentials }
  | { readonly kind: "peer_unverified" }
  // 0바이트로 닫혔다(제어가 넘기기를 거절했다).
  | { readonly kind: "empty" }
  | { readonly kind: "too_large" }
  // 다 받기 전에 연결 오류가 났다.
  | { readonly kind: "broken" };

// finish의 끝: 줄을 다 쓰고 닫았다(flushed), 상한이 지나 남은 바이트를 버리고 닫았다(lapsed), 그 전에 이미 닫혀 있었거나 쓰는 중에
// 연결이 끊겼다(closed).
export type RelayFinish = "flushed" | "lapsed" | "closed";

export interface Relay {
  write(bytes: Uint8Array): void;
  // 줄에 남은 바이트를 버리고 바로 닫는다.
  close(): void;
  // 줄에 남은 바이트를 limitMs 안에서 마저 쓴 뒤 닫는다. 상한이 지나면 남은 바이트를 버리고 닫는다.
  finish(limitMs: number, setTimer: (ms: number, fire: () => void) => () => void): Promise<RelayFinish>;
}

export type RelayAttach =
  | { readonly kind: "connected"; readonly relay: Relay }
  | { readonly kind: "absent" }
  | { readonly kind: "peer_mismatch"; readonly peer: PeerCredentials }
  | { readonly kind: "peer_unverified" };

interface Endable {
  end(): void;
}

function checkPeer(socket: unknown, uid: number, peerOf: PeerOf): PeerCheck {
  const fd = (socket as { readonly fd?: unknown }).fd;
  const peer = typeof fd === "number" ? peerOf(fd) : null;
  if (peer === null) return { kind: "peer_unverified" };
  return peer.uid === uid ? { kind: "ok" } : { kind: "peer_mismatch", peer };
}

// 준비 바이트. 값은 뜻이 없고, 제어는 이 연결에서 첫 바이트를 받은 뒤에만 자격 값을 쓴다.
const READY = new Uint8Array([0x01]);

// 자격 소켓에 붙지 못한 이유. 소켓이 없거나 듣지 않거나 권한이 아직 없으면 다시 찾는다.
const connectFailure = (error: unknown): CredentialReceipt =>
  (error as { readonly code?: unknown } | null)?.code === "ECONNRESET" ? { kind: "reset" } : { kind: "absent" };

const end = (socket: Endable) => {
  try {
    socket.end();
  } catch {
    // 이미 닫힌 연결
  }
};

// 자격 소켓에 붙어 닫힐 때까지 읽는다(틀 없음, 값 바이트 그대로).
export function receiveCredential(path: string, uid: number, peerOf: PeerOf = peerOfSocket): Promise<CredentialReceipt> {
  return new Promise((resolve) => {
    const chunks: Uint8Array[] = [];
    let size = 0;
    let verdict: CredentialReceipt | null = null;
    let settled = false;
    const settle = (result: CredentialReceipt) => {
      if (settled) return;
      settled = true;
      if (result.kind !== "received") for (const chunk of chunks) chunk.fill(0);
      resolve(result);
    };
    const finish = () => {
      if (verdict !== null) return settle(verdict);
      if (size === 0) return settle({ kind: "empty" });
      const value = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        value.set(chunk, offset);
        offset += chunk.length;
        chunk.fill(0);
      }
      settle({ kind: "received", value });
    };
    Bun.connect<undefined>({
      unix: path,
      socket: {
        open: (socket) => {
          const check = checkPeer(socket, uid, peerOf);
          if (check.kind !== "ok") {
            verdict = check;
            return end(socket);
          }
          let wrote: number;
          try {
            wrote = socket.write(READY);
          } catch {
            wrote = -1;
          }
          if (wrote === READY.length) return;
          verdict = { kind: "broken" };
          end(socket);
        },
        data: (socket, chunk) => {
          if (verdict === null) {
            size += chunk.length;
            if (size > CREDENTIAL_MAX_BYTES) {
              verdict = { kind: "too_large" };
              end(socket);
            } else chunks.push(new Uint8Array(chunk));
          }
          chunk.fill(0);
        },
        close: finish,
        error: () => {
          verdict ??= { kind: "broken" };
          finish();
        },
        connectError: (_socket, error) => settle(connectFailure(error)),
      },
    }).catch((error: unknown) => settle(connectFailure(error)));
  });
}

// 중계 소켓에 붙는다. 받은 바이트는 onData로, 닫힘은 onClose로 한 번 알린다.
export function attachRelay(path: string, uid: number, handlers: { onData(bytes: Uint8Array): void; onClose(): void }, peerOf: PeerOf = peerOfSocket): Promise<RelayAttach> {
  return new Promise((resolve) => {
    let settled = false;
    const settle = (result: RelayAttach) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let live: { write(bytes: Uint8Array): number; end(): void } | null = null;
    let pending: Uint8Array[] = [];
    let pendingBytes = 0;
    let closed = false;
    // finish가 기다리는 동안만 있다.
    let settleFinish: ((result: RelayFinish) => void) | null = null;
    const close = () => {
      if (closed) return;
      closed = true;
      pending = [];
      pendingBytes = 0;
      if (live !== null) end(live);
      live = null;
      handlers.onClose();
      settleFinish?.("closed");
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
        if (wrote < 0) return close();
        pendingBytes -= Math.min(wrote, head.length);
        if (wrote < head.length) {
          pending[0] = head.subarray(wrote);
          return;
        }
        pending.shift();
      }
      if (pending.length === 0) settleFinish?.("flushed");
    };
    // 중계에 아직 쓰지 못한 바이트가 RELAY_PENDING_MAX를 넘으면 중계를 닫는다(Claude는 살려 둔다).
    const relay: Relay = {
      write: (bytes) => {
        if (closed || bytes.length === 0) return;
        pending.push(new Uint8Array(bytes));
        pendingBytes += bytes.length;
        if (pendingBytes > RELAY_PENDING_MAX) return close();
        flush();
      },
      close,
      finish: (limitMs, setTimer) => {
        if (closed) return Promise.resolve<RelayFinish>("closed");
        return new Promise<RelayFinish>((resolve) => {
          let cancel: () => void = () => {};
          settleFinish = (result) => {
            settleFinish = null;
            cancel();
            close();
            resolve(result);
          };
          cancel = setTimer(limitMs, () => settleFinish?.("lapsed"));
          flush();
        });
      },
    };
    Bun.connect<undefined>({
      unix: path,
      socket: {
        open: (socket) => {
          const check = checkPeer(socket, uid, peerOf);
          if (check.kind !== "ok") {
            end(socket);
            return settle(check);
          }
          live = socket;
          settle({ kind: "connected", relay });
        },
        data: (_socket, chunk) => {
          if (!closed) handlers.onData(new Uint8Array(chunk));
        },
        drain: () => flush(),
        close: () => {
          if (live !== null) close();
        },
        error: () => {
          if (live !== null) close();
        },
        connectError: () => settle({ kind: "absent" }),
      },
    }).catch(() => settle({ kind: "absent" }));
  });
}

// 도구 소켓에 붙어 요청 틀 하나를 쓰고 답 틀 하나를 읽은 뒤 닫는다(차례는 src/session/tool-wire.ts). 붙지 못했거나 답 전에 닫히면
// control_unavailable, 답 틀이 틀리면 bad_result다. 요청 배열은 다 쓴 뒤 0으로 채운다.
// 상대 uid는 보지 않는다: 연결기는 인자·환경 없이 떠서 제어 uid를 모른다. 중계 폴더는 제어 소유이고 본체에 읽기 전용이라 본체 안의
// 프로그램은 그 자리에 소켓을 만들 수 없다. 이 연결로 나가는 것은 도구 호출의 인자와 턴 보고(턴의 식별자와 오류 이름)뿐이고 자격은 없다.
export function callTool(path: string, request: Uint8Array): Promise<ToolReply> {
  return new Promise((resolve) => {
    const reader = new ToolFrameReader(TOOL_REPLY_MAX_BYTES);
    let offset = 0;
    let settled = false;
    const settle = (reply: ToolReply) => {
      if (settled) return;
      settled = true;
      reader.wipe();
      request.fill(0);
      resolve(reply);
    };
    const unavailable = () => settle({ kind: "error", code: "control_unavailable" });
    const flush = (socket: { write(bytes: Uint8Array): number; end(): void }) => {
      while (offset < request.length) {
        let wrote: number;
        try {
          wrote = socket.write(request.subarray(offset));
        } catch {
          wrote = -1;
        }
        if (wrote < 0) {
          end(socket);
          return unavailable();
        }
        if (wrote === 0) return;
        offset += wrote;
      }
    };
    Bun.connect<undefined>({
      unix: path,
      socket: {
        open: (socket) => flush(socket),
        data: (socket, chunk) => {
          const got = settled ? null : reader.push(chunk);
          chunk.fill(0);
          if (got === null) return;
          const reply = typeof got === "string" ? null : decodeToolReply(got);
          // 답을 다 읽었으니 이쪽이 닫는다(제어는 이 닫힘을 기다린다). 끝을 먼저 정한다: end()는 같은 자리에서 close 처리기를 부를 수 있다.
          settle(reply ?? { kind: "error", code: "bad_result" });
          end(socket);
        },
        drain: (socket) => flush(socket),
        close: unavailable,
        error: unavailable,
        connectError: unavailable,
      },
    }).catch(unavailable);
  });
}
