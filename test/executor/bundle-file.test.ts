// 역할이 남긴 결과 묶음의 파일을 읽는 규칙. 실제 파일로 본다. 권한 거절은 흉내 내지 않는다: 이미지의 test 단계는 root로 돈다.
import { expect, spyOn, test } from "bun:test";
import { appendFileSync, linkSync, mkdirSync, readdirSync, readSync, realpathSync, renameSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { BUNDLE_FILE, readBundleFile } from "../../src/executor/bundle-file.ts";
import { rootWorkspace, WORKSPACE_ROOT } from "../../src/executor/workspace.ts";
import { list, readText } from "../files.ts";
import { scratch } from "./support.ts";

const MIB = 1_048_576;
const body = (length: number) => Uint8Array.from({ length }, (_, i) => (i * 131 + (i >> 8)) & 0xff);
// 임시 폴더의 뿌리가 링크인 환경에서도 규칙만 보게 실제 경로로 쓴다.
const folder = () => realpathSync(scratch("olive-bundle-"));
function put(bytes: Uint8Array): string {
  const path = join(folder(), "bundle");
  writeFileSync(path, bytes);
  return path;
}

test("역할 프로그램이 쓰는 자리와 대리가 읽는 자리는 상수 하나다: 경로의 글자는 한 파일에만 있고 두 쪽이 그 상수를 쓴다", async () => {
  const named: string[] = [];
  for (const path of await list("src/**/*.ts")) if ((await readText(path)).includes("olive-author.bundle")) named.push(path);
  expect(named).toEqual(["src/executor/bundle-file.ts"]);
  expect(await readText("src/main/author.ts")).toContain("bundleFile: BUNDLE_FILE,");
  expect(await readText("src/executor/workspace.ts")).toContain("posix.basename(BUNDLE_FILE)");
});

test("묶음 파일의 자리는 대리가 비우는 작업 공간 바로 아래이고, 작업 공간은 자기 루트의 같은 이름을 읽는다", async () => {
  expect(BUNDLE_FILE).toBe("/tmp/olive-author.bundle");
  expect(dirname(BUNDLE_FILE)).toBe(WORKSPACE_ROOT);
  const root = folder();
  const space = rootWorkspace(root, join(root, "no-log"));
  expect(space.bundle()).toBe("none");
  writeFileSync(join(root, "olive-author.bundle"), body(3));
  expect(space.bundle()).toEqual(body(3));
  await space.clear();
  expect(space.bundle()).toBe("none");
});

test("1바이트와 1MiB는 그대로 읽고, 0바이트와 1MiB를 1바이트 넘는 파일은 까닭과 함께 거절한다", () => {
  for (const length of [1, MIB]) {
    const got = readBundleFile(put(body(length)));
    expect(got instanceof Uint8Array && Buffer.compare(got, body(length))).toBe(0);
  }
  expect(readBundleFile(put(body(0)))).toBe("empty");
  expect(readBundleFile(put(body(MIB + 1)))).toBe("too_large");
});

test("파일이 없으면 없음이고, 그 폴더가 없으면 없음이 아니라 거절이다", () => {
  const root = folder();
  expect(readBundleFile(join(root, "bundle"))).toBe("none");
  expect(readBundleFile(join(root, "gone", "bundle"))).toBe("bad_folder");
});

test("링크는 따라가지 않는다: 파일이 링크, 끊긴 링크, 바로 위 폴더가 링크, 더 위의 폴더가 링크", () => {
  const root = folder();
  mkdirSync(join(root, "real", "deep"), { recursive: true });
  writeFileSync(join(root, "real", "deep", "bundle"), body(5));
  expect(readBundleFile(join(root, "real", "deep", "bundle"))).toEqual(body(5));
  symlinkSync(join(root, "real", "deep", "bundle"), join(root, "file-link"));
  symlinkSync(join(root, "nowhere"), join(root, "dangling"));
  expect(readBundleFile(join(root, "file-link"))).toBe("link");
  expect(readBundleFile(join(root, "dangling"))).toBe("link");
  symlinkSync(join(root, "real", "deep"), join(root, "near"));
  expect(readBundleFile(join(root, "near", "bundle"))).toBe("bad_folder");
  symlinkSync(join(root, "real"), join(root, "far"));
  expect(readBundleFile(join(root, "far", "deep", "bundle"))).toBe("bad_folder");
});

test("이름이 둘 이상인 파일과 다른 uid의 파일은 읽지 않는다", () => {
  const path = put(body(5));
  const uid = process.getuid!();
  const spy = spyOn(process as { getuid(): number }, "getuid").mockReturnValue(uid + 1);
  try {
    expect(readBundleFile(path)).toBe("not_own");
  } finally {
    spy.mockRestore();
  }
  linkSync(path, `${path}-2`);
  expect(readBundleFile(path)).toBe("hard_link");
});

test("일반 파일이 아니면 멈추지 않고 거절한다: 쓰는 쪽이 없는 이름 파이프, 장치, 폴더", () => {
  const root = folder();
  expect(Bun.spawnSync(["mkfifo", join(root, "pipe")]).exitCode).toBe(0);
  // 멈추면 이 프로세스가 통째로 멈추므로 자식에서 연다.
  const script = `import { readBundleFile } from ${JSON.stringify(join(import.meta.dir, "../../src/executor/bundle-file.ts"))}; console.log(readBundleFile(${JSON.stringify(join(root, "pipe"))}));`;
  const child = Bun.spawnSync([process.execPath, "-e", script], { timeout: 5_000 });
  expect(child.stdout.toString()).toBe("not_file\n");
  mkdirSync(join(root, "folder"));
  expect(readBundleFile(join(root, "folder"))).toBe("not_file");
  expect(readBundleFile("/dev/null")).toBe("not_file");
});

test("읽는 동안 늘거나 줄어든 파일은 버리고, 조각으로 나뉘어 읽혀도 온전하면 받는다", () => {
  const during = (change: (path: string) => void) => {
    const path = put(body(10_000));
    let calls = 0;
    const read = ((fd: number, into: Uint8Array, at: number, length: number, position: null) => {
      if (++calls === 2) change(path);
      return readSync(fd, into, at, Math.min(length, 4_096), position);
    }) as typeof readSync;
    return readBundleFile(path, read);
  };
  expect(during(() => {})).toEqual(body(10_000));
  expect(during((path) => appendFileSync(path, "x"))).toBe("changed");
  expect(during((path) => truncateSync(path, 5_000))).toBe("changed");
  // 연 뒤에 이름이 다른 파일로 바뀌어도 연 파일을 읽는다.
  expect(during((path) => {
    writeFileSync(`${path}-new`, body(10_000).fill(7));
    renameSync(`${path}-new`, path);
  })).toEqual(body(10_000));
});

test("읽기가 실패하면 없음이 아니라 거절이고, 어느 길로 끝나도 연 것을 모두 닫는다", () => {
  const fails = (() => {
    throw Object.assign(new Error("EIO"), { code: "EIO" });
  }) as unknown as typeof readSync;
  const path = put(body(5));
  const link = join(dirname(path), "link");
  symlinkSync(path, link);
  const open = () => readdirSync("/proc/self/fd").length;
  const before = open();
  for (let i = 0; i < 20; i++) {
    expect(readBundleFile(path, fails)).toBe("unreadable");
    readBundleFile(path);
    readBundleFile(link);
    readBundleFile(join(link, "bundle"));
    readBundleFile(`${path}-none`);
  }
  expect(open()).toBeLessThan(before + 10);
});
