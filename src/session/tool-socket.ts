// 세션 실행기 쪽 셋째 듣는 자리: 중계 폴더의 경로 유닉스 소켓 하나로 본체의 MCP 연결기(src/body/mcp.ts)가 보내는 도구 호출을 받는다
// (설계 2.5). TCP·abstract 소켓은 쓰지 않는다. 경로는 "/"로 시작해야 하고 NUL을 담지 못한다(abstract 이름은 NUL로 시작한다).
//
// - 연결 하나에 호출 하나다(틀은 tool-wire.ts). 연결마다 상대의 uid(SO_PEERCRED)가 본체 uid일 때만 요청을 읽는다. 상대 pid는 쓰지 않는다.
//   다르거나 확인하지 못하면 아무 바이트도 쓰지 않고 닫는다. 자격·중계 소켓과 달리 첫 연결 뒤에도 계속 듣는다: Claude는 도구를 여러 번 부른다.
// - 요청을 다 받은 뒤에만 답을 쓰고, 답을 다 쓴 뒤 상대가 닫기를 기다린다(LINGER_MS 뒤에는 이쪽이 닫는다).
// - 상대가 답 전에 닫으면 그 호출의 signal을 끊는다(부른 쪽이 기다림을 거둔다).
// - 인자 바이트는 onCall에 넘긴 뒤 이 파일이 쥐지 않는다. 받은 조각은 0으로 채운다.
//
// 함정:
// - 소켓 파일은 bind 때 umask로 권한이 정해지고 chmod는 그 뒤다. 그 틈에 붙은 연결도 상대 uid 확인을 지나야 읽힌다.
// - 경로에 파일이 이미 있으면 듣지 못한다(지우지 않는다). 소켓 파일을 지우는 일은 부른 쪽이 한다.
import { type PeerOf, peerOfSocket } from "./credential-socket.ts";
import { encodeToolReply, decodeToolRequest, type ToolReply, ToolFrameReader, TOOL_REQUEST_MAX_BYTES } from "./tool-wire.ts";

// 답을 다 쓴 뒤 상대가 닫기를 기다리는 상한.
export const LINGER_MS = 5_000;

export type ToolSocketEnd = { readonly kind: "closed" } | { readonly kind: "socket_failed" };

export interface ToolSocket {
  readonly done: Promise<ToolSocketEnd>;
  close(): void;
}

export interface ToolSocketOptions {
  // 절대 경로.
  readonly path: string;
  // 듣기 시작한 뒤 소켓 파일에 줄 권한. 본체 uid가 붙을 수 있어야 한다.
  readonly mode: number;
  // 호출을 받을 상대의 uid.
  readonly uid: number;
  chmod(path: string, mode: number): void;
  onCall(name: string, args: Uint8Array, signal: AbortSignal): Promise<ToolReply>;
  // 받지 않은 연결의 사유 이름(상대 uid). 값은 넘기지 않는다.
  onRefused?(reason: "peer_mismatch" | "peer_unverified" | "bad_frame"): void;
  readonly setTimer: (ms: number, fire: () => void) => () => void;
  readonly peerOf?: PeerOf;
}

interface Writable {
  write(bytes: Uint8Array): number;
  end(): void;
}

interface Call {
  readonly socket: Writable;
  readonly reader: ToolFrameReader;
  readonly controller: AbortController;
  // 요청 틀을 다 받았다. 그 뒤에 온 바이트는 읽지 않는다.
  requested: boolean;
  // 아직 쓰지 못한 답 바이트. null이면 답 전이다.
  pending: Uint8Array | null;
  cancelLinger: () => void;
}

const end = (socket: Writable) => {
  try {
    socket.end();
  } catch {
    // 이미 닫힌 연결
  }
};

export function serveTools(options: ToolSocketOptions): ToolSocket {
  const path = options.path;
  let settle!: (result: ToolSocketEnd) => void;
  const done = new Promise<ToolSocketEnd>((resolve) => (settle = resolve));
  let settled = false;
  let stopListening: () => void = () => {};
  const calls = new Map<Writable, Call>();

  const forget = (call: Call) => {
    if (calls.get(call.socket) !== call) return;
    calls.delete(call.socket);
    call.controller.abort();
    call.reader.wipe();
    call.cancelLinger();
  };
  const finish = (result: ToolSocketEnd) => {
    if (settled) return;
    settled = true;
    for (const call of [...calls.values()]) {
      forget(call);
      end(call.socket);
    }
    try {
      stopListening();
    } catch {
      // 이미 멈춘 듣기
    }
    settle(result);
  };
  const flush = (call: Call) => {
    const bytes = call.pending;
    if (bytes === null || calls.get(call.socket) !== call) return;
    let wrote: number;
    try {
      wrote = call.socket.write(bytes);
    } catch {
      wrote = -1;
    }
    if (wrote < 0) {
      forget(call);
      return end(call.socket);
    }
    if (wrote < bytes.length) {
      call.pending = bytes.subarray(wrote);
      return;
    }
    call.pending = new Uint8Array(0);
    call.cancelLinger = options.setTimer(LINGER_MS, () => {
      forget(call);
      end(call.socket);
    });
  };
  const answer = (call: Call, reply: ToolReply) => {
    if (calls.get(call.socket) !== call || call.pending !== null) return;
    call.pending = encodeToolReply(reply);
    if (reply.kind === "result") reply.value.fill(0);
    flush(call);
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
          if (settled) return end(socket);
          const fd = (socket as unknown as { readonly fd?: unknown }).fd;
          const peer = typeof fd === "number" ? peerOf(fd) : null;
          if (peer === null || peer.uid !== options.uid) {
            options.onRefused?.(peer === null ? "peer_unverified" : "peer_mismatch");
            return end(socket);
          }
          calls.set(socket, { socket, reader: new ToolFrameReader(TOOL_REQUEST_MAX_BYTES), controller: new AbortController(), requested: false, pending: null, cancelLinger: () => {} });
        },
        data: (socket, chunk) => {
          try {
            const call = calls.get(socket);
            if (call === undefined || call.requested) return;
            const got = call.reader.push(chunk);
            if (got === null) return;
            call.requested = true;
            if (got === "too_large") return answer(call, { kind: "error", code: "too_large" });
            if (got === "invalid") return answer(call, { kind: "error", code: "bad_arguments" });
            const request = decodeToolRequest(got);
            if (request === null) {
              got.fill(0);
              options.onRefused?.("bad_frame");
              return answer(call, { kind: "error", code: "bad_arguments" });
            }
            options.onCall(request.name, request.args, call.controller.signal).then(
              (reply) => answer(call, reply),
              () => answer(call, { kind: "error", code: "supervisor_unavailable" }),
            );
          } finally {
            chunk.fill(0);
          }
        },
        drain: (socket) => {
          const call = calls.get(socket);
          if (call !== undefined) flush(call);
        },
        close: (socket) => {
          const call = calls.get(socket);
          if (call !== undefined) forget(call);
        },
        error: (socket) => {
          const call = calls.get(socket);
          if (call !== undefined) forget(call);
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
