// 메모의 파일. 결과 폴더 아래 하위 폴더 하나에 실행마다 파일 하나다(배운 문장의 파일도 openSubfolder를 함께 쓴다, learned/files.ts).
// 쓰기는 result-store-file.ts의 백엔드를 그대로 쓴다(다 쓰인 파일만 이름을 얻는다). 폴더는 처음 담을 때 만든다: 끈 감독은 결과 폴더에 아무것도 더하지 않는다. 감독의 시작은 여기서 멈추지 않는다.
import { lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { MEMO_MAX_BYTES } from "../../ledger/index.ts";
import type { BackendRead } from "../scheduler/result-store.ts";
import type { FileBackendAnswer, FileBackendOptions, FileResultBackend } from "../scheduler/result-store-file.ts";

export const MEMO_DIR = "memos";
const PREFIX = "result/";

// 이름마다 파일 하나인 하위 폴더. 이름은 UUID다.
export interface SubfolderFiles {
  // 참이면 이 바이트가 디스크에 있다. 거짓이면 모른다: 남은 파일은 색인에 없으므로 정리가 지운다.
  put(name: string, bytes: Uint8Array): boolean;
  read(name: string): BackendRead;
  // 참이면 없음을 확인했다. 쓰다 끊긴 임시 파일도 함께 지운다.
  remove(name: string): boolean;
  // 파일이 있는 이름 전부(쓰다 끊긴 것도). null이면 모른다.
  list(): readonly string[] | null;
}

export type MemoFiles = SubfolderFiles;

type CreateBackend = (options: FileBackendOptions) => FileBackendAnswer;

export const openMemoFiles = (resultDir: string, create: CreateBackend): MemoFiles => openSubfolder(resultDir, MEMO_DIR, MEMO_MAX_BYTES, create);

export function openSubfolder(resultDir: string, folderName: string, maxRecordBytes: number, create: CreateBackend): SubfolderFiles {
  const dir = join(resultDir, folderName);

  const open = (path: string): FileResultBackend | null => {
    const made = create({ dir: path, maxRecordBytes });
    return made.status === "ok" ? made.backend : null;
  };
  // null이면 모른다. 결과 폴더 자체를 볼 수 없는 것은 "없음"이 아니다: 볼륨이 빠졌을 때 색인의 줄을 지우면 파일만 남는다.
  function folder(): FileResultBackend | "absent" | null {
    try {
      if (!lstatSync(resultDir).isDirectory()) return null;
    } catch {
      return null;
    }
    try {
      lstatSync(dir);
    } catch (error) {
      return (error as { code?: unknown }).code === "ENOENT" ? "absent" : null;
    }
    return open(dir);
  }
  function made(): FileResultBackend | null {
    try {
      mkdirSync(dir, { mode: 0o700 });
    } catch (error) {
      if ((error as { code?: unknown }).code !== "EEXIST") return null;
    }
    // 폴더의 이름이 디스크에 남지 않으면 안의 파일도 함께 사라진다.
    if (open(resultDir)?.sync().status !== "ok") return null;
    const backend = folder();
    return backend === "absent" ? null : backend;
  }

  return {
    put(name, bytes) {
      const backend = made();
      if (backend === null) return false;
      const key = PREFIX + name;
      const first = backend.putNew(key, bytes);
      if (first.status !== "exists") return first.status === "stored";
      // 색인에 적기 전에 끊긴 앞의 담기가 남긴 파일이다. 그 뒤 규칙이 바뀌었으면 바이트가 다를 수 있다.
      const held = backend.read(key);
      if (held.status === "ok" && Buffer.compare(held.bytes, bytes) === 0) return true;
      return backend.remove(key).status !== "unknown" && backend.putNew(key, bytes).status === "stored";
    },
    read(name) {
      const backend = folder();
      if (backend === null) return { status: "unknown" };
      return backend === "absent" ? { status: "absent" } : backend.read(PREFIX + name);
    },
    remove(name) {
      const backend = folder();
      return backend !== null && (backend === "absent" || backend.remove(PREFIX + name).status !== "unknown");
    },
    list() {
      const backend = folder();
      if (backend === null) return null;
      if (backend === "absent") return [];
      const [keys, pending] = [backend.keys(PREFIX), backend.pendingKeys(PREFIX)];
      if (keys.status !== "ok" || pending.status !== "ok") return null;
      return [...new Set([...keys.keys, ...pending.keys])].map((key) => key.slice(PREFIX.length));
    },
  };
}
