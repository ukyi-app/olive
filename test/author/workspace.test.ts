// 작업 공간: 트리가 맞을 때만 새 폴더에 쓰고, 그만두면 아무것도 남기지 않는다.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { type ArchiveFile, readArchive } from "../../src/author/archive.ts";
import { gitBlobSha, gitTreeSha } from "../../src/author/git-object.ts";
import { writeWorkspace } from "../../src/author/workspace.ts";
import sample from "./fixtures/archive.json";

const go = new AbortController().signal;
let root: string;
let files: readonly ArchiveFile[];
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "olive-workspace-")));
  const read = await readArchive(Buffer.from(sample.archive, "base64"), sample.commit);
  if (!read.ok) throw new Error(read.reason);
  files = read.files;
});
afterEach(() => rm(root, { recursive: true, force: true }));
const plan = (over: Partial<Parameters<typeof writeWorkspace>[0]> = {}) => ({ folder: join(root, "work"), files, base_tree: sample.tree, ...over });

test("작업 공간: git의 표본을 쓰면 내용과 실행 비트가 그대로이고, 잎과 트리가 git과 같다", async () => {
  const wrote = await writeWorkspace(plan(), go);
  if (!wrote.ok) throw new Error(wrote.reason);
  expect(wrote.tree).toBe(sample.tree);
  const sorted = (leaves: readonly { path: string }[]) => leaves.toSorted((a, b) => (a.path < b.path ? -1 : 1));
  expect(sorted(wrote.leaves)).toEqual(sorted(sample.leaves));
  const found = (await readdir(join(root, "work"), { recursive: true, withFileTypes: true })).filter((entry) => !entry.isDirectory());
  expect(found).toHaveLength(files.length);
  for (const { path, mode, content } of files) {
    const at = join(root, "work", path);
    expect([path, (await lstat(at)).mode.toString(8)]).toEqual([path, mode === "100755" ? "100755" : "100644"]);
    expect(await readFile(at)).toEqual(Buffer.from(content));
  }
});

test("작업 공간: 쓰는 사이에 부른 쪽이 목록과 버퍼를 바꿔도 트리를 센 그 바이트를 쓴다", async () => {
  const mine = files.map((file) => ({ ...file, content: Buffer.from(file.content) }));
  const writing = writeWorkspace(plan({ files: mine }), go);
  for (const file of mine) {
    file.content.fill(0);
    Object.assign(file, { path: `${file.path}.other`, mode: "100755", content: Buffer.from("other") });
  }
  mine.pop();
  expect(await writing).toMatchObject({ ok: true, tree: sample.tree });
  const found = (await readdir(join(root, "work"), { recursive: true, withFileTypes: true })).filter((entry) => !entry.isDirectory());
  const leaves = await Promise.all(found.map(async ({ parentPath, name }) => {
    const at = join(parentPath, name);
    return { path: relative(join(root, "work"), at), mode: (await lstat(at)).mode.toString(8), blob: gitBlobSha(await readFile(at)) };
  }));
  expect(gitTreeSha(leaves)).toBe(sample.tree);
});

test("작업 공간: 트리가 다르면 폴더를 만들지 않는다", async () => {
  const first = (over: Partial<ArchiveFile>) => ({ files: [{ ...files[0]!, ...over }, ...files.slice(1)] });
  for (const over of [{ base_tree: "0".repeat(40) }, { files: files.slice(1) }, first({ mode: "100755" }), first({ content: Buffer.from("other") }), first({ path: "../out" }), first({ path: "/out" })]) {
    expect(await writeWorkspace(plan(over), go)).toEqual({ ok: false, reason: "tree_mismatch", code: null });
  }
  expect(await readdir(root)).toEqual([]);
});

test("작업 공간: 이미 있는 자리에는 쓰지 않고, 있던 것을 지우지도 않는다", async () => {
  for (const name of ["outside", "empty"]) await mkdir(join(root, name));
  for (const name of ["full/keep", "file"]) await Bun.write(join(root, name), "keep");
  await symlink(join(root, "outside"), join(root, "link"));
  await symlink(join(root, "nowhere"), join(root, "dangling"));
  for (const name of ["empty", "full", "file", "link", "dangling"]) {
    expect([name, await writeWorkspace(plan({ folder: join(root, name) }), go)]).toEqual([name, { ok: false, reason: "folder_exists", code: "EEXIST" }]);
  }
  expect((await readdir(root, { recursive: true })).sort()).toEqual(["dangling", "empty", "file", "full", "full/keep", "link", "outside"]);
});

test("작업 공간: 부모가 없거나 심볼릭 링크를 지나거나, 자리가 절대 경로로 정리되지 않았으면 거절한다", async () => {
  await mkdir(join(root, "real"));
  await symlink(join(root, "real"), join(root, "link"));
  const why = async (folder: string) => {
    const wrote = await writeWorkspace(plan({ folder }), go);
    return wrote.ok ? "ok" : [wrote.reason, wrote.code];
  };
  expect(await why(join(root, "none/work"))).toEqual(["parent_unusable", "ENOENT"]);
  expect(await why(join(root, "link/work"))).toEqual(["parent_unusable", null]);
  for (const folder of ["work", `${root}/real/../work`, `${root}/work/`, "/", ""]) expect([folder, await why(folder)]).toEqual([folder, ["folder_invalid", null]]);
  expect(await readdir(join(root, "real"))).toEqual([]);
});

test("작업 공간: 쓰다가 막히거나 취소되면 만든 폴더를 지운다", async () => {
  // 이름 하나가 파일 시스템의 상한(255바이트)을 넘는다. 트리에는 둘 수 있어 쓸 때에야 막힌다.
  const long = [...files, { path: "z".repeat(300), mode: "100644" as const, content: Buffer.from("") }];
  const base_tree = gitTreeSha(long.map(({ path, mode, content }) => ({ path, mode, blob: gitBlobSha(content) })));
  expect(await writeWorkspace(plan({ files: long, base_tree }), go)).toEqual({ ok: false, reason: "write_failed", code: "ENAMETOOLONG" });
  expect(await readdir(root)).toEqual([]);

  expect(await writeWorkspace(plan(), AbortSignal.abort())).toEqual({ ok: false, reason: "cancelled", code: null });
  const cancel = new AbortController();
  const cancelled = beforeThird(cancel.signal, () => {
    // 취소 뒤에 더 쓰려 하면 막혀서 write_failed가 된다.
    for (const { path } of files.slice(2)) mkdirSync(join(root, "work", path), { recursive: true });
    cancel.abort();
  });
  expect(await writeWorkspace(plan(), cancelled)).toEqual({ ok: false, reason: "cancelled", code: null });
  expect(await readdir(root)).toEqual([]);
});

test("작업 공간: 만든 폴더를 지우지 못하면 그렇다고 답한다", async () => {
  await mkdir(join(root, "parent"));
  // 쓰는 사이에 부모를 다른 데로 옮기고 그 자리에 파일을 둔다. 권한으로 막으면 root로 도는 시험에서 막히지 않는다.
  const swapping = beforeThird(new AbortController().signal, () => {
    renameSync(join(root, "parent"), join(root, "moved"));
    writeFileSync(join(root, "parent"), "");
  });
  expect(await writeWorkspace(plan({ folder: join(root, "parent/work") }), swapping)).toEqual({ ok: false, reason: "cleanup_failed", code: "ENOTDIR" });
  expect((await readdir(join(root, "moved/work"))).length).toBeGreaterThan(0);
});

// 파일마다 쓰기 전에 취소를 본다. 셋째 파일의 차례에서 한 번 부르므로 앞의 둘은 이미 쓰였다.
function beforeThird(signal: AbortSignal, act: () => void): AbortSignal {
  let looks = 0;
  const { get } = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "aborted")!;
  return Object.defineProperty(signal, "aborted", { get: () => {
    if (++looks === 3) act();
    return get!.call(signal) as boolean;
  } });
}
