// 감독 쪽 장부 사본 내주기(D-266). tls-server.ts가 사본 작업 판정을 통과시켜 넘긴 소켓 하나에 장부의 사본 하나를 흘려 보낸다.
// 바이트 꼴은 ../../ledger-copy/wire.ts, 설명은 server.md "장부 사본 내주기"다.
//
// 이 모듈이 지키는 것:
// - 한 번에 하나다. 앞 연결이 끝나기 전에 온 연결에는 busy 머리 한 줄만 보내고 닫는다(장부를 건드리지 않는다).
// - 사본은 디스크에 쓰지 않는다. 장부의 snapshotImage가 메모리로 낸 그림을 보내고, 연결이 끝나면 놓는다. 그래서 감독 쪽에 지울 로컬 사본이 없다.
// - 요청 줄은 requestWaitMs 안에, 사본 전체는 transferWaitMs 안에 끝나야 한다. 넘기면 소켓을 파기한다(느린 상대가 한 자리를 쥐지 않게).
// - 보내기는 쓰기 버퍼가 차면(write가 false) drain까지 기다린다. 그림 전체를 한 번에 쓰기 버퍼로 옮기지 않는다.
// - 기록(observe)에는 식별·크기·해시·막힌 시간·사유만 싣는다. 사본의 바이트는 싣지 않는다.
import type * as tls from "node:tls";
import type { SnapshotImageResult } from "../../ledger/index.ts";
import { type CopyRefusal, cutLine, headerLine, LEDGER_COPY_MAX_BYTES, parseRequest, refusalLine } from "../../ledger-copy/wire.ts";
import type { CertifiedLedgerCopyConnection } from "./tls-server.ts";

const CHUNK = 64 * 1024;

export interface LedgerCopyOptions {
  // 장부의 snapshotImage. 동기다: 부르는 동안 감독의 다른 일은 기다린다(ledger.md "사본"의 "쓰기가 막히는 정도").
  readonly snapshot: (maxBytes: number) => SnapshotImageResult;
  readonly setTimer: (ms: number, fire: () => void) => () => void;
  readonly requestWaitMs: number;
  readonly transferWaitMs: number;
  // 기록용. 던져도 무시한다.
  readonly observe?: (note: LedgerCopyNote) => void;
}

export type LedgerCopyNote =
  | { readonly kind: "sent"; readonly snapshotId: string; readonly bytes: number; readonly sha256: string; readonly blockedMs: number }
  | { readonly kind: "refused"; readonly reason: CopyRefusal }
  // 머리를 보낸 뒤 끝까지 쓰지 못했다(상대가 끊음, 기한, 쓰기 오류, 수신을 닫음).
  | { readonly kind: "aborted"; readonly snapshotId: string; readonly cause: "peer" | "deadline" | "shutdown" }
  // 요청 전에 끊겼거나 수신을 닫은 뒤에 왔다.
  | { readonly kind: "dropped"; readonly cause: "peer" | "stopping" };

export interface LedgerCopyReceiver {
  // tls-server.ts의 onLedgerCopy에 잇는다.
  admit(connection: CertifiedLedgerCopyConnection): void;
  // 진행 중인 연결을 파기하고 뒤에 오는 연결은 열지 않는다. 몇 번 불러도 같다.
  close(): void;
}

export const DEFAULT_REQUEST_WAIT_MS = 10_000;
// 차트의 작업 기한(activeDeadlineSeconds 1800)보다 짧게 둔다. 그 안에 R2 올리기와 대조가 더 남아 있다.
export const DEFAULT_TRANSFER_WAIT_MS = 600_000;

export function createLedgerCopyReceiver(options: LedgerCopyOptions): LedgerCopyReceiver {
  for (const ms of [options.requestWaitMs, options.transferWaitMs]) {
    if (!Number.isSafeInteger(ms) || ms <= 0) throw new TypeError("기한은 양의 정수(ms)다");
  }
  let active: tls.TLSSocket | null = null;
  let stopping = false;

  const note = (value: LedgerCopyNote) => {
    try {
      options.observe?.(value);
    } catch {
      // 기록 실패는 연결에 영향을 주지 않는다.
    }
  };

  function serve(socket: tls.TLSSocket): void {
    active = socket;
    let buffered = new Uint8Array(0);
    let phase: "request" | "sending" | "done" = "request";
    let sentId: string | null = null;
    let cancel = options.setTimer(options.requestWaitMs, () => expire());

    const finish = () => {
      if (phase === "done") return;
      phase = "done";
      cancel();
      if (active === socket) active = null;
    };
    const refuse = (reason: CopyRefusal) => {
      finish();
      note({ kind: "refused", reason });
      socket.end(refusalLine(reason));
    };
    function expire(): void {
      if (phase === "request") return refuse("bad_request");
      if (phase === "sending") {
        finish();
        note({ kind: "aborted", snapshotId: sentId!, cause: "deadline" });
        socket.destroy();
      }
    }

    socket.on("error", () => socket.destroy());
    socket.on("close", () => {
      if (phase === "request") note({ kind: "dropped", cause: "peer" });
      else if (phase === "sending") note({ kind: "aborted", snapshotId: sentId!, cause: stopping ? "shutdown" : "peer" });
      finish();
    });
    socket.on("data", (chunk: Buffer) => {
      if (phase !== "request") return;
      const joined = new Uint8Array(buffered.length + chunk.length);
      joined.set(buffered);
      joined.set(chunk, buffered.length);
      buffered = joined;
      const cut = cutLine(buffered);
      if (cut.kind === "more") return;
      if (cut.kind === "too_long" || cut.rest.length !== 0 || !parseRequest(cut.line)) return refuse("bad_request");
      void send();
    });

    async function send(): Promise<void> {
      let made: SnapshotImageResult;
      try {
        made = options.snapshot(LEDGER_COPY_MAX_BYTES);
      } catch {
        return refuse("io");
      }
      if (!made.ok) return refuse(made.reason === "target_exists" || made.reason === "target_refused" ? "io" : made.reason);
      phase = "sending";
      sentId = made.snapshotId;
      cancel();
      cancel = options.setTimer(options.transferWaitMs, () => expire());
      const { snapshotId, ledgerId, takenAt, bytes, sha256, blockedMs } = made;
      let image: Uint8Array | null = made.image;
      try {
        if (!(await write(headerLine({ snapshotId, ledgerId, takenAt, bytes, sha256 })))) return;
        for (let offset = 0; offset < bytes; offset += CHUNK) {
          if (!(await write(image.subarray(offset, Math.min(offset + CHUNK, bytes))))) return;
        }
      } finally {
        image = null;
      }
      if (phase !== "sending") return;
      finish();
      note({ kind: "sent", snapshotId, bytes, sha256, blockedMs });
      socket.end();
    }

    // 쓰기 버퍼가 차면 drain까지 기다린다. 그 사이 닫히거나 기한이 지나면 false.
    function write(bytes: Uint8Array): Promise<boolean> {
      if (phase !== "sending" || socket.destroyed) return Promise.resolve(false);
      if (socket.write(bytes)) return Promise.resolve(true);
      return new Promise((resolve) => {
        const done = (ok: boolean) => {
          socket.off("drain", onDrain);
          socket.off("close", onClose);
          resolve(ok && phase === "sending");
        };
        const onDrain = () => done(true);
        const onClose = () => done(false);
        socket.on("drain", onDrain);
        socket.on("close", onClose);
      });
    }
  }

  return {
    admit(connection) {
      const socket = connection.socket;
      if (stopping) {
        socket.destroy();
        return note({ kind: "dropped", cause: "stopping" });
      }
      if (active !== null) {
        socket.on("error", () => socket.destroy());
        note({ kind: "refused", reason: "busy" });
        socket.end(refusalLine("busy"));
        return;
      }
      serve(socket);
    },
    close() {
      stopping = true;
      active?.destroy();
    },
  };
}
