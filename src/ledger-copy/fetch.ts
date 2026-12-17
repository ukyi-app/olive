// 장부 사본 작업 쪽 받기(D-266). 감독에 요청 한 줄을 보내고, 머리와 사본 바이트를 받아 작업 폴더의 새 파일 하나에 쓰고 대조한다.
// 바이트 꼴은 wire.ts다.
//
// 대조(모두 맞아야 ok): 받은 바이트 수 = 머리의 bytes(넘치면 그 자리에서 끊는다), sha256 = 머리의 sha256, 파일이 처음 여는 사본의
// 표식(user_version)을 지닌 SQLite이고 최신 미대조 사본 기록이 머리의 snapshotId·ledgerId·takenAt과 같다, quick_check가 ok.
// SQLite 확인은 본체만 읽는 연결(immutable)로 해서 곁 파일을 만들지 않고 표식을 소비하지 않는다.
// 실패하면 이 호출이 만든 파일을 지운다. 사본의 바이트는 결과·오류 글에 싣지 않는다.
import { constants as sqliteOpen, Database } from "bun:sqlite";
import { closeSync, constants as fileOpen, fsyncSync, openSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import type * as tls from "node:tls";
import { latestOpenRecord, SNAPSHOT_UNOPENED } from "../ledger/snapshot.ts";
import { type CopyHeader, type CopyRefusal, cutLine, parseHeader, REQUEST_LINE } from "./wire.ts";

export const SNAPSHOT_FILE = "ledger-snapshot.db";

export type FetchFailure =
  // 감독이 첫 줄로 거절을 보냈다.
  | { readonly kind: "refused"; readonly reason: CopyRefusal }
  // 머리 줄이 꼴에 맞지 않거나 머리 전에 닫혔다.
  | { readonly kind: "protocol"; readonly detail: string }
  // 바이트 수가 머리와 다르다(모자람·넘침), 기한을 넘겼다, 연결 오류.
  | { readonly kind: "transfer"; readonly detail: string }
  // 바이트는 다 받았는데 해시나 SQLite 대조가 맞지 않는다.
  | { readonly kind: "verify"; readonly detail: string }
  // 작업 폴더에 쓰지 못했다.
  | { readonly kind: "io"; readonly detail: string };

export type FetchResult = { readonly ok: true; readonly path: string; readonly header: CopyHeader } | { readonly ok: false; readonly failure: FetchFailure };

export interface FetchOptions {
  // 검증을 마친 감독 연결(transport/tls-client.ts의 connect 결과의 socket).
  readonly socket: tls.TLSSocket;
  // 이 작업만 쓰는 빈 폴더. 그 안에 SNAPSHOT_FILE 하나를 만든다.
  readonly dir: string;
  readonly setTimer: (ms: number, fire: () => void) => () => void;
  // 요청을 보낸 때부터 마지막 바이트까지의 기한.
  readonly waitMs: number;
}

export function fetchSnapshot(options: FetchOptions): Promise<FetchResult> {
  const { socket } = options;
  const path = join(options.dir, SNAPSHOT_FILE);
  return new Promise((resolve) => {
    let buffered = new Uint8Array(0);
    let header: CopyHeader | null = null;
    let fd: number | null = null;
    let received = 0;
    const hasher = new Bun.CryptoHasher("sha256");
    let settled = false;

    const settle = (result: FetchResult) => {
      if (settled) return;
      settled = true;
      cancel();
      socket.destroy();
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // 이미 돌려줄 결과가 있다.
        }
        fd = null;
      }
      if (!result.ok && header !== null) removeQuietly(path);
      resolve(result);
    };
    const fail = (failure: FetchFailure) => settle({ ok: false, failure });
    const cancel = options.setTimer(options.waitMs, () => fail({ kind: "transfer", detail: "기한을 넘겼다" }));

    const take = (bytes: Uint8Array) => {
      if (header === null || fd === null) return;
      if (received + bytes.length > header.bytes) return fail({ kind: "transfer", detail: "머리의 bytes보다 많이 왔다" });
      try {
        for (let offset = 0; offset < bytes.length; ) offset += writeSync(fd, bytes, offset, bytes.length - offset);
      } catch {
        return fail({ kind: "io", detail: "작업 폴더에 쓰지 못했다" });
      }
      hasher.update(bytes);
      received += bytes.length;
    };

    socket.on("data", (chunk: Buffer) => {
      if (settled) return;
      const bytes = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      if (header !== null) return take(bytes);
      const joined = new Uint8Array(buffered.length + bytes.length);
      joined.set(buffered);
      joined.set(bytes, buffered.length);
      buffered = joined;
      const cut = cutLine(buffered);
      if (cut.kind === "more") return;
      if (cut.kind === "too_long") return fail({ kind: "protocol", detail: "머리 줄이 상한을 넘었다" });
      const parsed = parseHeader(cut.line);
      if (parsed === null) return fail({ kind: "protocol", detail: "머리 줄의 꼴이 틀렸다" });
      if (!parsed.ok) return fail({ kind: "refused", reason: parsed.reason });
      try {
        fd = openSync(path, fileOpen.O_CREAT | fileOpen.O_EXCL | fileOpen.O_WRONLY | fileOpen.O_NOFOLLOW, 0o600);
      } catch {
        return fail({ kind: "io", detail: "작업 폴더에 사본 파일을 만들지 못했다" });
      }
      header = parsed.header;
      buffered = new Uint8Array(0);
      take(cut.rest);
    });
    socket.on("error", () => fail({ kind: "transfer", detail: "연결 오류" }));
    socket.on("close", () => {
      if (settled) return;
      if (header === null) return fail({ kind: "protocol", detail: "머리 전에 닫혔다" });
      if (received !== header.bytes) return fail({ kind: "transfer", detail: `${received}/${header.bytes}바이트에서 닫혔다` });
      try {
        fsyncSync(fd!);
        closeSync(fd!);
        fd = null;
      } catch {
        return fail({ kind: "io", detail: "사본 파일을 닫지 못했다" });
      }
      if (hasher.digest("hex") !== header.sha256) return fail({ kind: "verify", detail: "sha256이 머리와 다르다" });
      const problem = checkSnapshotFile(path, header);
      if (problem !== null) return fail({ kind: "verify", detail: problem });
      settle({ ok: true, path, header });
    });

    socket.write(REQUEST_LINE);
  });
}

// 받은 파일이 머리가 말한 그 사본인가. 맞으면 null, 아니면 까닭.
export function checkSnapshotFile(path: string, header: CopyHeader): string | null {
  let db: Database;
  try {
    db = new Database(`file:${path.split("/").map(encodeURIComponent).join("/")}?immutable=1`, sqliteOpen.SQLITE_OPEN_READONLY | sqliteOpen.SQLITE_OPEN_URI);
  } catch {
    return "SQLite로 열리지 않는다";
  }
  try {
    const check = db.query("PRAGMA quick_check").all() as { quick_check: string }[];
    if (check.length !== 1 || check[0]!.quick_check !== "ok") return "quick_check가 ok가 아니다";
    const version = (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
    if (version !== SNAPSHOT_UNOPENED) return "처음 여는 사본의 표식이 없다";
    const record = latestOpenRecord(db);
    if (record === null || record.snapshotId !== header.snapshotId || record.ledgerId !== header.ledgerId || record.takenAt !== header.takenAt) {
      return "사본 기록이 머리와 다르다";
    }
    return null;
  } catch {
    return "사본 기록을 읽지 못했다";
  } finally {
    db.close();
  }
}

function removeQuietly(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // 이미 돌려줄 실패가 있다.
  }
}
