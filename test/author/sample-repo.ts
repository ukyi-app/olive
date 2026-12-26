// 결과 수집과 소스 다시 짓기의 시험이 함께 쓰는 작은 저장소. 두 트리는 진짜 git(add -A, write-tree)이 같은 파일에서 낸 값이다.
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ArchiveFile } from "../../src/author/archive.ts";
import type { FileMode } from "../../src/author/bundle.ts";
import { gitBlobSha } from "../../src/author/git-object.ts";

export const BASE_TREE = "0a25fa6f7f48c23c7c63f6e905125e55ca2e03f9";
export const RESULT_TREE = "22cf002546ddc24c6a3e15bf02ca9e24b345b2ff";
export const REPOSITORY = 42;
export const COMMIT = "c".repeat(40);

const file = (path: string, text: string, mode: FileMode = "100644"): ArchiveFile => ({ path, mode, content: Buffer.from(text) });
export const baseFiles = (): ArchiveFile[] => [
  file("README.md", "hello\n"),
  file("docs/a.txt", "a\n"),
  file("docs/b.txt", "b\n"),
  file("run.sh", "#!/bin/sh\n", "100755"),
  file("src/x.ts", "x\n"),
  file("src/x/deep.ts", "deep\n"),
];
export const leavesOf = (files: readonly ArchiveFile[]) => files.map(({ path, mode, content }) => ({ path, mode, blob: gitBlobSha(content) }));

export function put(folder: string, path: string, content: string | Uint8Array, mode = 0o644): void {
  mkdirSync(dirname(join(folder, path)), { recursive: true });
  writeFileSync(join(folder, path), content);
  chmodSync(join(folder, path), mode);
}

// 고치기, 실행 비트, 옮기기, 폴더를 파일로 바꾸기, 더하기, 빈 파일.
export function editWork(folder: string): void {
  put(folder, "README.md", "hello 2\n");
  chmodSync(join(folder, "run.sh"), 0o644);
  rmSync(join(folder, "docs/a.txt"));
  put(folder, "docs/c.txt", "a\n");
  rmSync(join(folder, "src/x"), { recursive: true });
  put(folder, "src/x", "now a file\n");
  put(folder, "bin/new.sh", "echo new\n", 0o755);
  put(folder, "src/empty.txt", "");
}

// 신호를 at번째로 볼 때 act를 한 번 부른다. 훑기와 쓰기는 이름마다 취소를 보므로, 그 사이에 폴더를 바꿀 수 있다.
export function onLook(at: number, act: () => void): AbortSignal {
  let looks = 0;
  const { signal } = new AbortController();
  return Object.defineProperty(signal, "aborted", { get: () => {
    if (++looks === at) act();
    return false;
  } });
}
