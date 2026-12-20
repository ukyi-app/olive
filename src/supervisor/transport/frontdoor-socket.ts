// 감독 쪽 현관 수신의 전송 층. tls-server.ts가 현관 판정을 통과시켜 넘긴 소켓 하나를 현관 연결(../frontdoor/link.ts의 FrontDoorLink)
// 하나에 잇는다. 바이트 틀·소켓·연결 수명은 이 모듈이, 계약(인사·검증·답)은 링크가 맡는다. 같은 포트·인증서 신원으로 가르는 까닭과
// 틀 상한은 계약 v2.md "상한"(MAX_MESSAGE_BYTES, v1과 같음)과 D-66·D-68이다.
//
// 이 모듈이 지키는 것:
// - 틀은 실행기 연결과 같은 ../../transport/framing.ts의 봉투 디코더·인코더다. 크기 상한은 버퍼를 잡기 전에, 중복 키·깊이·UTF-8은
//   해석 전에 자른다. 틀이 거절한 바이트는 링크에 닿지 않고(nonce도 쓰지 않는다) 그 연결을 닫는다. 같은 조각에서 앞서 자른 봉투도 넘기지 않는다.
// - 받은 봉투는 들어온 차례대로 하나씩 receive에 넘긴다. 앞 receive가 끝난 뒤 다음을 넘긴다.
// - 인사의 답을 싣지 못하면(receive가 handshake·replied: false) 링크는 이미 닫혔으므로 소켓을 닫는다.
// - 현관 연결은 하나다(D-66). 인사에 답한 연결이 지금 연결(current)이 되고, 그때 옛 지금 연결을 닫는다. 인사 전 연결은 하나만 둔다:
//   새 연결이 오면 인사 전인 옛 연결을 닫는다. 그래서 소켓은 많아야 둘(지금 연결 하나, 인사 전 하나)이다.
// - 보내기는 봉투 하나를 틀 하나로 만들어 한 번의 write로 넘기고, 로컬 쓰기가 끝나면 풀린다. 줄을 두지 않는다: 스트림이 묶였거나
//   쓰기 대기량에 그 틀을 더한 값이 상한을 넘으면 넘기지 않고 연결을 닫는다(server.ts의 writeFrame과 같은 꼴).
// - 상대 인증서의 만료 정각부터 그 연결을 믿지 않는다. 바이트가 온 때와 tick()의 박자 시각이 만료 정각 이후면 peer_expired로 닫는다.
// - 자기 재료를 바꾸면(retrust) 상대 leaf를 새 신뢰 묶음으로 다시 보고 그 묶음의 발급 기관이 내지 않은 연결을 trust_changed로 닫는다.
//   실행기 연결(server.ts의 reloadMaterial)과 같은 규칙이다.
// - 연결이 닫히면 링크를 close()한다(기다리던 물음은 disconnected로 끝난다). 연결마다 한 번이고, 지금 연결이었으면 current()가 비게 된다.
//
// 타이머를 두지 않는다. 만료 정각 닫기는 부르는 쪽의 tick()이 있어야 일어난다(실행기 연결과 같다). 연결 서버(server.ts)에 frontDoor로 주면
// 그 서버의 tick·reloadMaterial·close가 이 수신의 tick·retrust·close를 부른다.
//
// 함정: 이 수신은 조립(runtime/boot.ts)이 실제 현관을 받았을 때만 만든다. 그 밖에는 현관 인증서의 연결이 identity_mismatch로 거절된다.
// 진입점은 실제 현관을 받는 클러스터 이름의 닫힌 목록에서만 실제 현관을 고른다(main/supervisor.ts). 네임스페이스는 tls-server.ts가 넘기기 전에 배포 값 하나(frontDoorNamespace)와 대조한다. 그래서 다른
// 네임스페이스의 현관 꼴 인증서는 이 수신에 오지 않고, 인사 전 연결을 밀어내지 못한다.
import type * as tls from "node:tls";
import type { Envelope } from "../../contract/v2/index.ts";
import { createFrameDecoder, encodeFrame, type FrameDecoder, type FrameRejectReason } from "../../transport/framing.ts";
import { enableKeepAlive } from "../../transport/keepalive.ts";
import { issuedByTrust, type TrustAnchors } from "../../transport/tls-policy.ts";
import type { FrontDoorLink } from "../frontdoor/link.ts";
import type { CertifiedFrontDoorConnection } from "./tls-server.ts";

// 봉투 하나를 그 소켓에 싣는 포트. 로컬 쓰기가 오류 없이 끝나면 풀리고, 싣지 못했으면(닫힘, 대기량 초과, 쓰기 오류, 틀을 못 만듦) 거절된다.
export type FrontDoorSend = (envelope: Envelope) => Promise<void>;

export interface FrontDoorSocketOptions {
  // 소켓 하나마다 한 번 불러 그 연결의 링크를 만든다. send는 그 소켓에만 싣는다. 던지면 그 소켓을 닫는다.
  readonly createLink: (send: FrontDoorSend) => FrontDoorLink;
  // 바이트가 온 시각과 박자 시각(상대 인증서의 만료 비교)에 쓴다. 던지거나 유한한 수가 아니면 그 연결을 clock_failed로 닫는다.
  // 함정: 연결 서버(server.ts)에 frontDoor로 주면 박자 시각은 그 서버의 clock 값으로 온다. 이 clock이 그 서버의 clock과 같은
  // 시계가 아니면 바이트가 온 때와 박자의 만료 판정이 어긋난다. 같은 시계를 주는 것은 조립의 일이다(코드로 막지 않는다).
  readonly clock: () => number;
  // 쓰기 대기량(writableLength)에 보낼 틀을 더한 값의 상한(바이트, 정각 포함 허용). 1부터 Number.MAX_SAFE_INTEGER까지의 정수.
  readonly maxPendingWriteBytes: number;
  // 기록용. 던져도 무시한다.
  readonly observe?: (note: FrontDoorNote) => void;
}

export const FRONT_DOOR_CLOSE_CAUSES = [
  // 상대가 끊었거나 소켓 오류로 닫혔다.
  "peer",
  // 바이트 틀이 거절했다(사유는 note의 frame).
  "frame",
  // 인사의 답을 싣지 못했다. 링크는 이미 닫혔다.
  "handshake_unreplied",
  // 새 연결이 인사에 답받아 지금 연결이 됐거나, 인사 전인 연결에 새 연결이 왔다.
  "superseded",
  // receive가 던졌다. 링크의 처리 결과를 모른다.
  "receive_failed",
  // 보내려는 때 스트림이 묶였거나 대기량에 그 틀을 더하면 상한을 넘었다. 넘기지 않았다.
  "send_backlog",
  // write가 던졌거나 로컬 쓰기가 오류로 끝났다.
  "send_failed",
  // 시계가 던졌거나 유한한 수가 아니다.
  "clock_failed",
  // 상대(현관) 인증서의 만료 정각이 지났다.
  "peer_expired",
  // 자기 재료를 바꾼 새 신뢰 묶음에 상대 leaf를 낸 발급 기관이 없다.
  "trust_changed",
  // 수신을 닫는다.
  "shutdown",
] as const;
export type FrontDoorCloseCause = (typeof FRONT_DOOR_CLOSE_CAUSES)[number];

export type FrontDoorNote =
  | { readonly kind: "opened"; readonly connection: number }
  // 인사에 답해 지금 연결이 됐다.
  | { readonly kind: "current"; readonly connection: number }
  | { readonly kind: "closed"; readonly connection: number; readonly cause: FrontDoorCloseCause; readonly frame?: FrameRejectReason }
  // 링크에 열지 않고 닫았다: keepalive를 켜지 못함, 넘겨받은 때 이미 만료 정각 이후, 시계 실패, 링크를 만들지 못함, 수신을 닫은 뒤.
  | { readonly kind: "refused"; readonly reason: "keepalive_failed" | "expired" | "clock_failed" | "link_failed" | "stopping" };

export interface FrontDoorReceiver {
  // tls-server.ts의 onFrontDoor에 잇는다.
  admit(connection: CertifiedFrontDoorConnection): void;
  // 인사에 답한 지금 연결의 링크. 없으면 undefined다(복원 포트의 current로 쓴다).
  current(): FrontDoorLink | undefined;
  // 박자. at이 null이거나 유한한 수가 아니면(시계를 읽지 못함) 모든 연결을 clock_failed로, 아니면 만료 정각이 지난 연결을 peer_expired로 닫는다.
  tick(at: number | null): void;
  // 새 신뢰 묶음으로 맺은 연결을 다시 본다. 닫은 연결의 수를 돌려준다.
  retrust(trust: TrustAnchors): number;
  // 모든 연결을 shutdown으로 닫고, 뒤에 넘겨받는 소켓은 열지 않는다. 몇 번 불러도 같다.
  close(): void;
}

interface Conn {
  readonly id: number;
  readonly socket: tls.TLSSocket;
  readonly decoder: FrameDecoder;
  readonly queue: unknown[];
  readonly peerNotAfter: number;
  readonly peerCertificate: Uint8Array;
  // 로컬 쓰기의 끝을 기다리는 보내기. 닫히면 모두 거절한다.
  readonly writes: Set<(error: Error | null) => void>;
  link: FrontDoorLink | null;
  busy: boolean;
  dead: boolean;
}

export function createFrontDoorReceiver(options: FrontDoorSocketOptions): FrontDoorReceiver {
  const limit = options.maxPendingWriteBytes;
  if (!Number.isSafeInteger(limit) || limit <= 0) throw new TypeError("maxPendingWriteBytes는 양의 정수다");
  const { createLink, clock, observe } = options;
  const conns = new Map<number, Conn>();
  let active: Conn | null = null;
  let stopping = false;
  let nextId = 1;

  const note = (value: FrontDoorNote) => {
    try {
      observe?.(value);
    } catch {
      // 기록 실패는 연결에 영향을 주지 않는다.
    }
  };

  // NaN은 만료 비교가 늘 참이라 시계 고장이 만료로 남지 않게 거른다.
  const now = (): number | null => {
    try {
      const at = clock();
      return Number.isFinite(at) ? at : null;
    } catch {
      return null;
    }
  };

  function shut(conn: Conn, cause: FrontDoorCloseCause, frame?: FrameRejectReason): void {
    if (conn.dead) return;
    conn.dead = true;
    conn.queue.length = 0;
    conns.delete(conn.id);
    if (active === conn) active = null;
    const writes = [...conn.writes];
    conn.writes.clear();
    conn.socket.destroy();
    try {
      conn.link?.close();
    } catch {
      // 링크의 닫기가 던져도 이 연결은 이미 닫혔다.
    }
    note(frame === undefined ? { kind: "closed", connection: conn.id, cause } : { kind: "closed", connection: conn.id, cause, frame });
    for (const settle of writes) settle(new Error("closed"));
  }

  function send(conn: Conn, envelope: Envelope): Promise<void> {
    if (conn.dead) return Promise.reject(new Error("closed"));
    let frame: Uint8Array;
    try {
      const encoded = encodeFrame(new TextEncoder().encode(JSON.stringify(envelope)));
      if (!encoded.ok) return Promise.reject(new Error(encoded.reason));
      frame = encoded.frame;
    } catch (error) {
      return Promise.reject(error);
    }
    const socket = conn.socket;
    if (socket.destroyed || !socket.writable) return Promise.reject(new Error("closed"));
    if (socket.writableCorked !== 0 || socket.writableLength + frame.byteLength > limit) {
      shut(conn, "send_backlog");
      return Promise.reject(new Error("send_backlog"));
    }
    return new Promise<void>((resolve, reject) => {
      let done = false;
      const settle = (error: Error | null) => {
        if (done) return;
        done = true;
        conn.writes.delete(settle);
        if (error === null) resolve();
        else reject(error);
      };
      conn.writes.add(settle);
      try {
        // 반환값(false는 버퍼가 찼다는 뜻)으로 가르지 않고 완료 콜백과 닫힘으로만 끝을 안다.
        socket.write(frame, (error) => {
          if (error) {
            settle(error);
            shut(conn, "send_failed");
          } else settle(conn.dead ? new Error("closed") : null);
        });
      } catch (error) {
        settle(error instanceof Error ? error : new Error("send_failed"));
        shut(conn, "send_failed");
      }
    });
  }

  function receive(conn: Conn, chunk: Buffer): void {
    if (conn.dead) return;
    const at = now();
    if (at === null) return shut(conn, "clock_failed");
    // 만료 정각 이후에 온 바이트는 틀로 자르지 않는다(링크에도 nonce에도 닿지 않는다).
    if (!(at < conn.peerNotAfter)) return shut(conn, "peer_expired");
    const step = conn.decoder.push(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
    if (step.rejected !== null) return shut(conn, "frame", step.rejected);
    for (const envelope of step.envelopes) conn.queue.push(envelope.value);
    void pump(conn);
  }

  async function pump(conn: Conn): Promise<void> {
    if (conn.busy) return;
    conn.busy = true;
    try {
      while (!conn.dead && conn.queue.length > 0) {
        const value = conn.queue.shift();
        let inbound: Awaited<ReturnType<FrontDoorLink["receive"]>>;
        try {
          inbound = await conn.link!.receive(value);
        } catch {
          return shut(conn, "receive_failed");
        }
        if (inbound.kind !== "handshake" || conn.dead) continue;
        if (!inbound.replied) return shut(conn, "handshake_unreplied");
        const previous = active;
        active = conn;
        if (previous !== null && previous !== conn) shut(previous, "superseded");
        note({ kind: "current", connection: conn.id });
      }
    } finally {
      conn.busy = false;
    }
  }

  function admit(connection: CertifiedFrontDoorConnection): void {
    const socket = connection.socket;
    if (stopping) {
      socket.destroy();
      return note({ kind: "refused", reason: "stopping" });
    }
    // keepalive가 없으면 조용히 사라진 현관의 연결이 지금 연결로 남는다. 실행기 연결(server.ts)과 같은 자리·같은 값이다.
    if (!enableKeepAlive(socket)) {
      socket.destroy();
      return note({ kind: "refused", reason: "keepalive_failed" });
    }
    const at = now();
    if (at === null) {
      socket.destroy();
      return note({ kind: "refused", reason: "clock_failed" });
    }
    if (!(at < connection.peerNotAfter)) {
      socket.destroy();
      return note({ kind: "refused", reason: "expired" });
    }
    const conn: Conn = {
      id: nextId++,
      socket,
      decoder: createFrameDecoder(),
      queue: [],
      peerNotAfter: connection.peerNotAfter,
      peerCertificate: connection.peerCertificate,
      writes: new Set(),
      link: null,
      busy: false,
      dead: false,
    };
    try {
      conn.link = createLink((envelope) => send(conn, envelope));
    } catch {
      socket.destroy();
      return note({ kind: "refused", reason: "link_failed" });
    }
    // 인사 전인 옛 연결은 새 연결에 밀려 닫힌다. 지금 연결은 새 연결이 인사에 답받을 때 닫힌다.
    for (const other of [...conns.values()]) if (other !== active) shut(other, "superseded");
    conns.set(conn.id, conn);
    note({ kind: "opened", connection: conn.id });
    // 상대가 보내기만 끝낸 반쪽 닫힘(end)도 그 자리에서 닫는다(server.ts와 같다).
    socket.on("end", () => shut(conn, "peer"));
    socket.on("close", () => shut(conn, "peer"));
    socket.on("data", (chunk: Buffer) => receive(conn, chunk));
    if (socket.destroyed) shut(conn, "peer");
  }

  return {
    admit,
    current: () => (active !== null && !active.dead ? (active.link ?? undefined) : undefined),
    tick(at) {
      const valid = at !== null && Number.isFinite(at);
      for (const conn of [...conns.values()]) {
        if (!valid) shut(conn, "clock_failed");
        else if (!(at < conn.peerNotAfter)) shut(conn, "peer_expired");
      }
    },
    retrust(trust) {
      let closed = 0;
      for (const conn of [...conns.values()]) {
        if (conn.dead || issuedByTrust(conn.peerCertificate, trust)) continue;
        shut(conn, "trust_changed");
        closed += 1;
      }
      return closed;
    },
    close() {
      stopping = true;
      for (const conn of [...conns.values()]) shut(conn, "shutdown");
    },
  };
}
