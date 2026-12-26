// 역할이 남긴 결과 묶음의 파일 하나를 읽는다. 대리 코드는 node:fs를 쓰지 않아(test/agent/static.test.ts) 여기 두고 RunWorkspace.bundle로 주입한다.
// 파일은 모델과 같은 uid가 쓴 믿지 않는 것이다. 여는 순간부터 닫을 때까지 같은 파일 서술자만 보고, 경로를 다시 풀지 않는다.
//
// 함정:
// - O_NOFOLLOW는 경로의 마지막 이름만 막는다. 그래서 폴더를 "/"부터 하나씩 열고, 다음 이름은 방금 연 폴더의 서술자 아래에서 연다
//   (/proc/self/fd/<번호>/<이름>은 openat과 같다). realpath로 먼저 견주면 견준 뒤에 바뀐 폴더를 놓친다.
// - O_NONBLOCK이 없으면 쓰는 쪽이 없는 이름 파이프를 여는 데서 대리가 멈춘다.
// - 부르는 쪽이 남은 프로세스 0을 본 뒤에만 부른다. 길이가 같은 채 내용만 바뀐 파일은 여기서 가르지 못한다.
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import type { BundleRefusal } from "../agent/link.ts";
import { ARTIFACT_MAX_BYTES } from "../transport/artifact.ts";

// 역할 프로그램(src/main/author.ts)이 쓰고 대리가 읽는 자리. 대리가 실행마다 비우는 작업 공간의 바로 아래여야 한다. 작성 샌드박스는 모델에게 이
// 폴더의 쓰기를 막는다. 사본을 두지 않는다: 두 자리가 갈라지면 통과한 묶음이 "없음"으로 읽힌다.
export const BUNDLE_FILE = "/tmp/olive-author.bundle";

const FOLDER = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const FILE = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

// "none"은 파일이 없다는 뜻이다(역할이 묶음 없이 끝난 정상 경우). read는 읽는 동안 파일이 바뀌는 경우를 시험이 만드는 자리다.
export function readBundleFile(path: string, read: typeof readSync = readSync): Uint8Array | "none" | BundleRefusal {
  const names = path.split("/").slice(1);
  const name = names.pop()!;
  let folder: number;
  try {
    folder = openFolder(names);
  } catch {
    return "bad_folder";
  }
  let fd: number;
  try {
    fd = openSync(`/proc/self/fd/${folder}/${name}`, FILE);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    return code === "ENOENT" ? "none" : code === "ELOOP" ? "link" : "unreadable";
  } finally {
    closeSync(folder);
  }
  try {
    return readOpened(fd, read);
  } catch {
    return "unreadable";
  } finally {
    closeSync(fd);
  }
}

function openFolder(names: readonly string[]): number {
  let folder = openSync("/", FOLDER);
  for (const name of names) {
    const parent = folder;
    try {
      folder = openSync(`/proc/self/fd/${parent}/${name}`, FOLDER);
    } finally {
      closeSync(parent);
    }
  }
  return folder;
}

function readOpened(fd: number, read: typeof readSync): Uint8Array | BundleRefusal {
  const info = fstatSync(fd);
  if (!info.isFile()) return "not_file";
  if (info.uid !== process.getuid!()) return "not_own";
  if (info.nlink !== 1) return "hard_link";
  if (info.size < 1) return "empty";
  if (info.size > ARTIFACT_MAX_BYTES) return "too_large";
  // 한 바이트를 더 잡아 잰 뒤에 늘어난 파일도 길이로 드러난다.
  const bytes = new Uint8Array(info.size + 1);
  let filled = 0;
  for (let got = -1; got !== 0; filled += got) got = read(fd, bytes, filled, bytes.length - filled, null);
  return filled === info.size ? bytes.subarray(0, filled) : "changed";
}
