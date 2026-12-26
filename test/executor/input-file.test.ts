// 역할에게 줄 변경 묶음의 파일을 쓰고 지우는 규칙. 실제 파일로 본다.
import { expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { BUNDLE_FILE, INPUT_FILE, removeInputFile, writeInputFile } from "../../src/executor/bundle-file.ts";
import { rootWorkspace, WORKSPACE_ROOT } from "../../src/executor/workspace.ts";
import { scratch } from "./support.ts";

const MIB = 1_048_576;
const body = (length: number) => Uint8Array.from({ length }, (_, i) => (i * 131 + (i >> 8)) & 0xff);
const folder = () => realpathSync(scratch("olive-input-"));

test("자리는 대리가 비우는 작업 공간 바로 아래이고 작성 묶음의 자리와 다르다. 작업 공간은 자기 루트의 같은 이름에 쓰고, 지우고, 비운다", async () => {
  expect([dirname(INPUT_FILE), (INPUT_FILE as string) === BUNDLE_FILE]).toEqual([WORKSPACE_ROOT, false]);
  const root = folder();
  const path = join(root, "olive-review.bundle");
  const space = rootWorkspace(root, join(root, "no-log"));
  space.placeInput(body(3));
  expect(new Uint8Array(readFileSync(path))).toEqual(body(3));
  // 쓴 파일은 다음 실행이 보는 남은 수에 든다.
  expect(await space.entries()).toBe(1);
  space.dropInput();
  expect(await space.entries()).toBe(0);
  space.placeInput(body(3));
  expect(await space.clear()).toBe(0);
});

test("1MiB를 0600의 일반 파일로 그대로 쓴다. 한 번에 덜 써도 끝까지 이어 쓴다", () => {
  for (const write of [undefined, ((fd: number, bytes: Uint8Array, at: number, length: number) => writeSync(fd, bytes, at, Math.min(length, 400_000))) as typeof writeSync]) {
    const path = join(folder(), "in");
    writeInputFile(path, body(MIB), write);
    const info = lstatSync(path);
    expect([info.isFile(), info.mode & 0o777, info.nlink]).toEqual([true, 0o600, 1]);
    expect(Buffer.compare(readFileSync(path), body(MIB))).toBe(0);
  }
});

test("이미 있는 이름에는 쓰지 않고 그대로 둔다: 파일, 링크, 끊긴 링크. 폴더가 링크여도 쓰지 않는다", () => {
  const root = folder();
  const target = join(root, "target");
  writeFileSync(target, "그대로");
  symlinkSync(target, join(root, "link"));
  symlinkSync(join(root, "gone"), join(root, "dangling"));
  mkdirSync(join(root, "real"));
  symlinkSync(join(root, "real"), join(root, "near"));
  for (const name of ["target", "link", "dangling", "near/in"]) expect(() => writeInputFile(join(root, name), body(3)), name).toThrow();
  expect(readFileSync(target, "utf8")).toBe("그대로");
  expect([existsSync(join(root, "gone")), existsSync(join(root, "real", "in"))]).toEqual([false, false]);
  expect(lstatSync(join(root, "link")).isSymbolicLink()).toBe(true);
});

test("쓰다 실패하면 쓰다 만 파일을 남기지 않고 던진다. 지울 것이 없으면 지우기가 던진다", () => {
  const path = join(folder(), "in");
  let calls = 0;
  const failing = ((fd: number, bytes: Uint8Array, at: number) => {
    if (calls++ > 0) throw new Error("ENOSPC");
    return writeSync(fd, bytes, at, 10);
  }) as typeof writeSync;
  expect(() => writeInputFile(path, body(100), failing)).toThrow("ENOSPC");
  expect([calls, existsSync(path)]).toEqual([2, false]);
  expect(() => removeInputFile(path)).toThrow();
});
