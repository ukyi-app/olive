// 검증용 소스: 기준 원본과 묶음만으로 지은 폴더가 묶음의 결과 트리와 같고, 다르면 아무것도 남지 않는다.
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, constants, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import * as disk from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectBundle } from "../../src/author/collect.ts";
import { gitTreeSha } from "../../src/author/git-object.ts";
import { checkSource, rebuildSource, type SourcePlan } from "../../src/author/source.ts";
import { writeWorkspace } from "../../src/author/workspace.ts";
import { BASE_TREE, baseFiles, COMMIT, editWork, leavesOf, onLook, put, REPOSITORY, RESULT_TREE } from "./sample-repo.ts";

const go = new AbortController().signal;
let root: string;
let bundle: Uint8Array;
beforeEach(async () => {
  root = await disk.realpath(await disk.mkdtemp(join(tmpdir(), "olive-source-")));
  const work = join(root, "work");
  await writeWorkspace({ folder: work, files: baseFiles(), base_tree: BASE_TREE }, go);
  editWork(work);
  const got = await collectBundle({ folder: work, repository: REPOSITORY, base_commit: COMMIT, base: leavesOf(baseFiles()), title: "제목", body: "본문" }, [], go);
  if (got.state !== "collected") throw new Error(got.state);
  bundle = got.bundle;
  // 다시 짓는 데 작업 폴더를 쓰면 여기서 걸린다.
  rmSync(work, { recursive: true });
});
afterEach(() => disk.rm(root, { recursive: true, force: true }));
const plan = (over: Partial<SourcePlan> = {}): SourcePlan => ({ folder: join(root, "source"), files: baseFiles(), base_tree: BASE_TREE, repository: REPOSITORY, bundle, ...over });
const EXPECTED: readonly (readonly [string, string, number])[] = [
  ["README.md", "hello 2\n", 0o644],
  ["bin/new.sh", "echo new\n", 0o755],
  ["docs/b.txt", "b\n", 0o644],
  ["docs/c.txt", "a\n", 0o644],
  ["run.sh", "#!/bin/sh\n", 0o644],
  ["src/empty.txt", "", 0o644],
  ["src/x", "now a file\n", 0o644],
  ["src/x.ts", "x\n", 0o644],
];
const onDisk = (folder: string) =>
  (readdirSync(folder, { recursive: true }) as string[]).filter((path) => !statSync(join(folder, path)).isDirectory()).sort().map((path) => [path, readFileSync(join(folder, path), "utf8"), statSync(join(folder, path)).mode & 0o777]);

test("소스 다시 짓기: 원본과 묶음만으로 지은 폴더가 git이 낸 결과 트리와 같다", async () => {
  const built = await rebuildSource(plan(), [], go);
  if (!built.ok) throw new Error(built.reason);
  expect([built.tree, gitTreeSha(built.leaves)]).toEqual([RESULT_TREE, RESULT_TREE]);
  expect(built.bundle_digest).toBe(createHash("sha256").update(bundle).digest("hex"));
  expect(onDisk(join(root, "source"))).toEqual(EXPECTED.map((row) => [...row]));
  expect(await checkSource(join(root, "source"), built.leaves, go)).toEqual({ ok: true });
});

test("소스 다시 짓기: 짓는 사이에 부른 쪽이 원본과 묶음의 버퍼를 바꿔도 검사한 바이트를 쓴다", async () => {
  const files = baseFiles();
  const mine = Buffer.from(bundle);
  const building = rebuildSource(plan({ files, bundle: mine }), [], go);
  mine.fill(0);
  for (const { content } of files) content.fill(0);
  expect(await building).toMatchObject({ ok: true, tree: RESULT_TREE });
  expect(onDisk(join(root, "source"))).toEqual(EXPECTED.map((row) => [...row]));
});

test("소스 다시 짓기: 원본이나 묶음이 맞지 않으면 폴더를 만들지 않는다", async () => {
  const [first, ...rest] = baseFiles();
  const broken = Buffer.from(bundle);
  broken[broken.length - 1]! ^= 1;
  const other = { ...first!, content: Buffer.from("other\n") };
  for (const [name, over, protect, reason] of [
    ["다른 기준 트리", { base_tree: "0".repeat(40) }, [], "base_tree_mismatch"],
    ["원본의 다른 내용", { files: [other, ...rest] }, [], "base_tree_mismatch"],
    ["원본에 빠진 파일", { files: rest }, [], "base_tree_mismatch"],
    ["다른 저장소", { repository: REPOSITORY + 1 }, [], "repository_mismatch"],
    ["깨진 묶음", { bundle: broken }, [], "content_mismatch"],
    ["보호 경로", {}, ["bin"], "protected_path"],
  ] as const) {
    const built = await rebuildSource(plan(over), protect, go);
    expect([name, built.ok || built.reason]).toEqual([name, reason]);
    expect(readdirSync(root)).toEqual([]);
  }
});

test("소스 다시 짓기: 이미 있는 폴더에는 짓지 않고, 있던 것을 지우지도 않는다", async () => {
  put(root, "source/keep", "keep");
  expect(await rebuildSource(plan(), [], go)).toEqual({ ok: false, reason: "folder_exists", path: null, code: "EEXIST" });
  expect(readdirSync(join(root, "source"))).toEqual(["keep"]);
});

test("소스 다시 짓기: 쓴 폴더가 결과 트리와 다르거나 취소되면 지운다", async () => {
  // 셋째 파일을 쓰기 직전에 다른 파일을 끼운다.
  expect(await rebuildSource(plan(), [], onLook(3, () => put(root, "source/extra", "")))).toEqual({ ok: false, reason: "source_changed", path: "extra", code: null });
  expect(readdirSync(root)).toEqual([]);
  expect(await rebuildSource(plan(), [], AbortSignal.abort())).toMatchObject({ ok: false, reason: "cancelled" });
  expect(readdirSync(root)).toEqual([]);
});

test.each(["stat", "close"] as const)("소스 다시 짓기: 다시 재는 동안 폴더나 파일의 %s가 입출력 오류를 내면 거절하고 지은 것을 지운다", async (method) => {
  const open = disk.open;
  // 폴더는 연 뒤에 한 번, 이름을 읽기 전에 한 번 더 stat을 본다. nth는 몇 번째 부름이 실패하는가다.
  const cases = [["/source", null, 1], ["/docs", "docs", 1], ["/README.md", "README.md", 1], ...(method === "stat" ? [["/source", null, 2], ["/docs", "docs", 2]] as const : [])] as const;
  for (const [target, path, nth] of cases) {
    let broke = 0;
    const spy = spyOn(disk, "open").mockImplementation((async (at: string, flags: number | string, mode?: number) => {
      const handle = await open(at, flags, mode);
      // 쓰는 쪽도 같은 파일을 연다. 읽으려고 연 것만 고장 낸다.
      if (!at.endsWith(target) || typeof flags !== "number" || (flags & constants.O_CREAT) !== 0) return handle;
      const real = handle[method].bind(handle) as () => Promise<unknown>;
      let calls = 0;
      return Object.defineProperty(handle, method, { value: async (...args: never[]) => {
        const got = await (real as (...all: never[]) => Promise<unknown>)(...args);
        if (++calls !== nth) return got;
        broke++;
        throw Object.assign(new Error("EIO"), { code: "EIO" });
      } });
    }) as unknown as typeof disk.open);
    try {
      expect([target, nth, await rebuildSource(plan(), [], go)]).toEqual([target, nth, { ok: false, reason: "unreadable", path, code: "EIO" }]);
    } finally {
      spy.mockRestore();
    }
    expect([broke > 0, readdirSync(root)]).toEqual([true, []]);
  }
});

test("소스 다시 짓기: 지우지 못하면 cleanup_failed다", async () => {
  mkdirSync(join(root, "parent"));
  // 파일 여덟을 다 쓴 뒤의 첫 확인에서 부모를 옮기고 그 자리에 파일을 둔다.
  const signal = onLook(10, () => {
    renameSync(join(root, "parent"), join(root, "moved"));
    writeFileSync(join(root, "parent"), "");
  });
  expect(await rebuildSource(plan({ folder: join(root, "parent/source") }), [], signal)).toMatchObject({ ok: false, reason: "cleanup_failed", code: "ENOTDIR" });
});

test("소스 재기: 검증 뒤에 하나라도 바뀌었으면 알아챈다", async () => {
  const source = join(root, "source");
  const at = (path: string) => join(source, path);
  for (const [name, act, reason, path] of [
    ["내용", () => writeFileSync(at("README.md"), "HELLO 2\n"), "source_changed", "README.md"],
    ["실행 비트", () => chmodSync(at("run.sh"), 0o755), "source_changed", "run.sh"],
    ["더한 파일", () => put(source, "docs/new", ""), "source_changed", "docs/new"],
    ["더한 빈 파일(Claude Code의 흔적 이름)", () => put(source, "package.json", ""), "source_changed", "package.json"],
    ["더한 빈 폴더", () => mkdirSync(at("node_modules")), "source_changed", "node_modules"],
    ["지운 파일", () => rmSync(at("docs/b.txt")), "source_changed", "docs/b.txt"],
    ["내용이 같은 링크", () => { renameSync(at("README.md"), join(root, "out")); symlinkSync(join(root, "out"), at("README.md")); }, "symlink", "README.md"],
    ["하드 링크", () => linkSync(at("README.md"), join(root, "out")), "hard_link", "README.md"],
    [".git", () => mkdirSync(at(".git")), "path_git_alias", null],
    ["폴더째 사라짐", () => rmSync(source, { recursive: true }), "folder_unusable", null],
  ] as const) {
    const built = await rebuildSource(plan(), [], go);
    if (!built.ok) throw new Error(built.reason);
    act();
    const checked = await checkSource(source, built.leaves, go);
    expect([name, checked.ok || [checked.reason, checked.path]]).toEqual([name, [reason, path]]);
    for (const left of readdirSync(root)) rmSync(join(root, left), { recursive: true });
  }
});
