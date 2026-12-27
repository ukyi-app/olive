// 역할 컨테이너의 실행 작업 공간(D-154). 루트(/tmp) 전체가 한 실행의 것이다: 대리는 띄우기 전에 비었는지 보고, 정리 때 전부 비운 뒤 다시 센다.
// 종료 메시지 파일도 함께 본다: kubelet이 붙이는 모두가 쓸 수 있는 파일이라 앞 실행의 글이 다음 실행에 남는다.
// 대리 코드(src/agent/)는 node:fs를 쓰지 않는다(test/agent/static.test.ts). 그래서 파일 작업은 이 모듈에 두고 AgentParts로 주입한다.
//
// 함정:
// - 루트는 마운트 지점(emptyDir)이라 지우지 않고 그 아래만 지운다.
// - 심볼릭 링크는 따라가지 않고 링크 자신만 지운다(lstat로 본다). 루트 밖의 파일에 닿지 않는다.
// - 같은 uid가 권한을 뺀 폴더는 모드를 되돌린 뒤 연다. 되돌리지 못한 항목은 남고, 남은 수로 센다.
// - 지우는 동안 쓰는 프로세스가 없어야 한다. 부르는 쪽(대리)이 남은 프로세스 0을 본 뒤에만 부른다.
// - 경로로 지운다. 경로가 PATH_MAX를 넘는 깊은 트리는 그 자리가 남아 0이 나오지 않는다(영수증이 나가지 않는 쪽).
// - 이름은 바이트로 읽고 바이트로 이어 붙인다. Linux 파일명은 바이트열이라 UTF-8이 아닌 이름(다른 인코딩의 아카이브)을
//   문자열로 읽으면 바뀐 이름으로 지우려다 실패하고 원래 항목이 계속 남는다(재시도해도 같아 슬롯이 풀리지 않는다).
import { chmod, lstat, mkdir, readdir, rmdir, truncate, unlink } from "node:fs/promises";
import { posix } from "node:path";
import type { BundleRefusal } from "../agent/link.ts";
import { BUNDLE_FILE, INPUT_FILE, readBundleFile, removeInputFile, writeInputFile } from "./bundle-file.ts";

// 역할 컨테이너에서 쓸 수 있는 볼륨은 이 자리의 role-tmp 하나다. 차트와 CI 경계 표가 이 경로를 고정한다.
export const WORKSPACE_ROOT = "/tmp";
// 쿠버네티스의 terminationMessagePath 기본값. 차트가 다른 경로를 주면 그 파일은 정리되지 않는다.
export const TERMINATION_LOG = "/dev/termination-log";

export interface RunWorkspace {
  // 남은 수: 루트 바로 아래 항목 수에, 종료 메시지 파일이 비지 않았으면 1을 더한 것. 읽지 못하면 던진다.
  entries(): Promise<number>;
  // 루트 아래를 모두 지우고 종료 메시지 파일을 0바이트로 줄인 뒤 남은 수를 센다. 지우다 실패한 항목은 건너뛰고 끝까지 지운다. 세지 못하면 던진다.
  clear(): Promise<number>;
  // cwd가 루트 아래의 하위 폴더면 (중간 폴더까지) 0700으로 만든다. 루트 자신이거나 루트 밖이면 아무것도 하지 않는다. 만들지 못하면 던진다.
  enter(cwd: string): Promise<void>;
  // 루트 바로 아래의 결과 묶음 파일. 비우기 전에 읽는다. 동기인 까닭: 부르는 쪽이 취소를 본 뒤 읽을 때까지 다른 일이 끼지 않는다.
  bundle(): Uint8Array | "none" | BundleRefusal;
  // 역할이 읽을 변경 묶음을 루트 바로 아래의 새 파일로 쓴다. 이미 있거나 쓰지 못하면 던지고, 쓰다 만 파일은 남기지 않는다. 동기인 까닭은 bundle과 같다.
  placeInput(bytes: Uint8Array): void;
  // placeInput이 만든 파일을 지운다. 지우지 못하면 던진다.
  dropInput(): void;
}

// path가 root 자신이거나 그 아래인가. ".."·"."·겹친 "/"가 든 경로는 정규형이 아니라 거절한다(문자열 앞부분만 보고 루트 밖으로 나가지 않게).
export function insideWorkspace(path: string, root: string = WORKSPACE_ROOT): boolean {
  if (!path.startsWith("/") || path.includes("\0") || posix.normalize(path) !== path) return false;
  return path === root || path.startsWith(`${root}/`);
}

export function rootWorkspace(root: string = WORKSPACE_ROOT, terminationLog: string = TERMINATION_LOG): RunWorkspace {
  const top = Buffer.from(root);
  const entries = async () => (await names(top)).length + (await written(terminationLog));
  return {
    entries,
    clear: async () => {
      for (const name of await names(top)) await removeTree(child(top, name)).catch(() => {});
      // 크기가 0이어도 줄인다: 크기를 그대로 두고 디스크 자리만 잡은 파일은 크기로 보이지 않고, 줄여야 그 자리가 풀린다.
      if ((await logSize(terminationLog)) !== null) await truncate(terminationLog, 0).catch(() => {});
      return entries();
    },
    enter: async (cwd) => {
      if (cwd === root || !insideWorkspace(cwd, root)) return;
      await mkdir(cwd, { recursive: true, mode: 0o700 });
    },
    bundle: () => readBundleFile(posix.join(root, posix.basename(BUNDLE_FILE))),
    placeInput: (bytes) => writeInputFile(posix.join(root, posix.basename(INPUT_FILE)), bytes),
    dropInput: () => removeInputFile(posix.join(root, posix.basename(INPUT_FILE))),
  };
}

// 종료 메시지 파일에 글이 있으면 1, 비었으면 0. 파일이 없으면 0이다: kubelet 밖(로컬 시험, 다른 런타임)에는 없고, 역할 uid는 /dev에 파일을
// 만들지 못해 남길 자리가 없다.
// 함정: 블록 수는 보지 않는다. 빈 파일에도 블록을 세는 파일시스템이 있어(ext4의 inode 밖 확장 속성, ZFS) 그런 노드에서는 0이 나오지 않아
// 대리가 역할 프로그램을 띄우지 못한다.
async function written(path: string): Promise<number> {
  return ((await logSize(path)) ?? 0) === 0 ? 0 : 1;
}

// 종료 메시지 파일의 크기. 파일이 없으면 null이다. 없음이 아닌 오류와 일반 파일이 아닌 것은 모름이라 던진다.
async function logSize(path: string): Promise<number | null> {
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (info === null) return null;
  if (!info.isFile()) throw new Error("termination_log_not_file");
  return info.size;
}

const names = (dir: Buffer) => readdir(dir, { encoding: "buffer" });

const SLASH = Buffer.from("/");
const child = (dir: Buffer, name: Buffer) => Buffer.concat([dir, SLASH, name]);

async function removeTree(path: Buffer): Promise<void> {
  const info = await lstat(path);
  if (!info.isDirectory()) return unlink(path);
  if ((info.mode & 0o700) !== 0o700) await chmod(path, 0o700);
  for (const name of await names(path)) await removeTree(child(path, name)).catch(() => {});
  await rmdir(path);
}
