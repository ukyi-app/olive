// 역할이 남긴 결과 묶음의 파일 하나를 읽고, 역할에게 줄 변경 묶음의 파일 하나를 쓰고 지운다. 대리 코드는 node:fs를 쓰지 않아
// (test/agent/static.test.ts) 여기 두고 RunWorkspace로 주입한다.
// 파일은 모델과 같은 uid가 쓴 믿지 않는 것이다. 여는 순간부터 닫을 때까지 같은 파일 서술자만 보고, 경로를 다시 풀지 않는다.
//
// 함정:
// - O_NOFOLLOW는 경로의 마지막 이름만 막는다. 그래서 폴더를 "/"부터 하나씩 열고, 다음 이름은 방금 연 폴더의 서술자 아래에서 연다
//   (/proc/self/fd/<번호>/<이름>은 openat과 같다). realpath로 먼저 견주면 견준 뒤에 바뀐 폴더를 놓친다.
// - O_NONBLOCK이 없으면 쓰는 쪽이 없는 이름 파이프를 여는 데서 대리가 멈춘다.
// - 부르는 쪽이 남은 프로세스 0을 본 뒤에만 부른다. 길이가 같은 채 내용만 바뀐 파일은 여기서 가르지 못한다.
import { closeSync, constants, fstatSync, openSync, readSync, unlinkSync, writeSync } from "node:fs";
import type { BundleRefusal } from "../agent/link.ts";
import { ARTIFACT_MAX_BYTES } from "../transport/artifact.ts";

// 역할 프로그램(src/main/author.ts)이 쓰고 대리가 읽는 자리. 대리가 실행마다 비우는 작업 공간의 바로 아래여야 한다. 작성 샌드박스는 모델에게 이
// 폴더의 쓰기를 막는다. 사본을 두지 않는다: 두 자리가 갈라지면 통과한 묶음이 "없음"으로 읽힌다.
export const BUNDLE_FILE = "/tmp/olive-author.bundle";

// 자체 리뷰 역할이 읽을 변경 묶음의 자리. 읽는 쪽(src/reviewer/run.ts의 REVIEW_BUNDLE_FILE)과 같아야 한다. 가져오지 않는 까닭: 대리의 실행
// 파일에 리뷰 역할의 코드가 모두 딸려 온다. 둘이 갈라지면 test/e2e/review-bundle.test.ts가 걸린다.
export const INPUT_FILE = "/tmp/olive-review.bundle";

const FOLDER = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const FILE = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const NEW_FILE = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;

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

// 새 파일로만 쓴다. 이름이 이미 있으면(링크 포함) 건드리지 않고 던진다. 쓰다 실패하면 만든 파일을 지우고 던진다. 동기인 까닭: 쓰는 사이
// 취소나 정리가 끼지 않는다. write는 쓰기가 실패하거나 덜 쓰는 경우를 시험이 만드는 자리다.
export function writeInputFile(path: string, bytes: Uint8Array, write: typeof writeSync = writeSync): void {
  inFolder(path, (entry) => {
    const fd = openSync(entry, NEW_FILE, 0o600);
    try {
      for (let at = 0; at < bytes.length; ) {
        const wrote = write(fd, bytes, at, bytes.length - at);
        if (wrote <= 0) throw new Error("short_write");
        at += wrote;
      }
    } catch (error) {
      unlinkSync(entry);
      throw error;
    } finally {
      closeSync(fd);
    }
  });
}

export function removeInputFile(path: string): void {
  inFolder(path, unlinkSync);
}

// 폴더를 하나씩 연 서술자 아래의 이름으로 일한다.
function inFolder(path: string, work: (entry: string) => void): void {
  const names = path.split("/").slice(1);
  const name = names.pop()!;
  const folder = openFolder(names);
  try {
    work(`/proc/self/fd/${folder}/${name}`);
  } finally {
    closeSync(folder);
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
