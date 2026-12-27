// 결과 수집: 작업 폴더에서 바뀐 것만 묶음이 되고, 믿을 수 없는 내용은 까닭의 이름을 붙여 통째로 거절한다.
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { chmodSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import * as disk from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUNDLE_MAX_BYTES, CHANGED_FILES_MAX, readBundle } from "../../src/author/bundle.ts";
import { type CollectInput, collectBundle, FOLDER_LIMITS, type FolderLimits, readFolder } from "../../src/author/collect.ts";
import { writeWorkspace } from "../../src/author/workspace.ts";
import { BASE_TREE, baseFiles, COMMIT, editWork, leavesOf, onLook, put, REPOSITORY, RESULT_TREE } from "./sample-repo.ts";

const go = new AbortController().signal;
const MARK = "OUTSIDE-MARK\n";
let root: string;
let work: string;
beforeEach(async () => {
  root = await disk.realpath(await disk.mkdtemp(join(tmpdir(), "olive-collect-")));
  work = join(root, "work");
  const wrote = await writeWorkspace({ folder: work, files: baseFiles(), base_tree: BASE_TREE }, go);
  if (!wrote.ok) throw new Error(wrote.reason);
  put(root, "outside/mark.txt", MARK);
});
afterEach(() => disk.rm(root, { recursive: true, force: true }));

const input = (over: Partial<CollectInput> = {}): CollectInput => ({ folder: work, repository: REPOSITORY, base_commit: COMMIT, base: leavesOf(baseFiles()), title: "제목", body: "본문", ...over });
const collect = (signal: AbortSignal = go, limits: Partial<FolderLimits> = {}) => collectBundle(input(), [], signal, { ...FOLDER_LIMITS, ...limits });
const why = async (...args: Parameters<typeof collect>) => {
  const got = await collect(...args);
  return got.state === "rejected" ? [got.reason, got.path, got.code] : [got.state];
};
const run = (...argv: string[]) => expect(Bun.spawnSync(argv).exitCode).toBe(0);

test("결과 수집: 더함, 바뀜, 지움, 실행 비트, 폴더를 파일로 바꾼 것이 묶음이 되고, 결과 트리가 git과 같다", async () => {
  editWork(work);
  const got = await collect();
  if (got.state !== "collected") throw new Error(got.state);
  const read = readBundle(got.bundle, [], REPOSITORY);
  if (!read.ok) throw new Error(read.reason);
  expect(read.head).toMatchObject({ base_commit: COMMIT, base_tree: BASE_TREE, result_tree: RESULT_TREE, title: "제목", body: "본문" });
  expect(read.head.entries.map(({ change, path, mode }) => [change, path, mode])).toEqual([
    ["modified", "README.md", "100644"],
    ["added", "bin/new.sh", "100755"],
    ["deleted", "docs/a.txt", "100644"],
    ["added", "docs/c.txt", "100644"],
    ["mode_changed", "run.sh", "100644"],
    ["added", "src/empty.txt", "100644"],
    ["added", "src/x", "100644"],
    ["deleted", "src/x/deep.ts", "100644"],
  ]);
  expect(Buffer.from(read.contents.get("README.md")!).toString()).toBe("hello 2\n");
  expect(got.skipped).toEqual({ sandbox_traces: [], empty_folders: 0 });
});

test("결과 수집: 바뀐 것이 없으면 no_changes다. 시각이나 소유자 밖의 권한만 바뀐 것은 변경이 아니다", async () => {
  expect(await collect()).toEqual({ state: "no_changes", skipped: { sandbox_traces: [], empty_folders: 0 } });
  writeFileSync(join(work, "README.md"), "hello\n");
  chmodSync(join(work, "README.md"), 0o675);
  chmodSync(join(work, "run.sh"), 0o700);
  expect(await collect()).toMatchObject({ state: "no_changes" });
});

test("결과 수집: Claude Code가 맨 위에 남기는 빈 파일과 빈 폴더는 빼고, 뺀 것을 알린다", async () => {
  for (const name of [".env", "package.json", ".gitmodules", ".github", "scripts"]) put(work, name, "", name === "scripts" ? 0o444 : 0o644);
  for (const name of ["node_modules/.bin", ".claude/agents", ".claude/commands"]) mkdirSync(join(work, name), { recursive: true });
  const skipped = { sandbox_traces: [".env", ".github", ".gitmodules", "package.json", "scripts"], empty_folders: 5 };
  expect(await collect()).toEqual({ state: "no_changes", skipped });
  put(work, "README.md", "hello 2\n");
  expect(await collect()).toMatchObject({ state: "collected", skipped });
});

test("결과 수집: 같은 이름이라도 내용이나 실행 비트가 있거나, 맨 위가 아니거나, 기준에 있던 파일이면 변경이다", async () => {
  const changed = async () => {
    const got = await collect();
    if (got.state !== "collected") throw new Error(got.state);
    const read = readBundle(got.bundle, [], REPOSITORY);
    return [read.ok && read.head.entries.map(({ change, path }) => [change, path]), got.skipped.sandbox_traces];
  };
  put(work, "package.json", "{}\n");
  put(work, "yarn.lock", "", 0o755);
  put(work, "src/bunfig.toml", "");
  put(work, "other.json", "");
  expect(await changed()).toEqual([[["added", "other.json"], ["added", "package.json"], ["added", "src/bunfig.toml"], ["added", "yarn.lock"]], []]);

  const base = [...baseFiles(), { path: "scripts", mode: "100644" as const, content: Buffer.from("x\n") }];
  rmSync(work, { recursive: true });
  for (const { path, mode, content } of base) put(work, path, path === "scripts" ? "" : content, mode === "100755" ? 0o755 : 0o644);
  const got = await collectBundle(input({ base: leavesOf(base) }), [], go);
  expect(got).toMatchObject({ state: "collected", skipped: { sandbox_traces: [] } });
});

test("결과 수집: 저장소가 무시하는 폴더에 만든 파일도 변경으로 센다. 조용히 빼지 않는다", async () => {
  put(work, ".gitignore", "node_modules/\n");
  put(work, "node_modules/left-pad/index.js", "x\n");
  const got = await collect();
  if (got.state !== "collected") throw new Error(got.state);
  const read = readBundle(got.bundle, [], REPOSITORY);
  expect(read.ok && read.head.entries.map(({ path }) => path)).toEqual([".gitignore", "node_modules/left-pad/index.js"]);
});

// [이름, 만드는 일, 기대하는 거절].
const BAD: readonly (readonly [string, () => void, readonly (string | null)[]])[] = [
  ["밖의 파일로 가는 심볼릭 링크", () => symlinkSync(join(root, "outside/mark.txt"), join(work, "link")), ["symlink", "link", null]],
  ["밖의 폴더로 가는 심볼릭 링크", () => symlinkSync(join(root, "outside"), join(work, "docs/link")), ["symlink", "docs/link", null]],
  ["있던 폴더를 밖의 폴더로 바꾼 링크", () => { rmSync(join(work, "docs"), { recursive: true }); symlinkSync(join(root, "outside"), join(work, "docs")); }, ["symlink", "docs", null]],
  ["끊어진 심볼릭 링크", () => symlinkSync("nowhere", join(work, "link")), ["symlink", "link", null]],
  ["빼는 이름의 심볼릭 링크", () => symlinkSync("/dev/null", join(work, ".env")), ["symlink", ".env", null]],
  ["밖의 파일의 하드 링크", () => linkSync(join(root, "outside/mark.txt"), join(work, "hard")), ["hard_link", "hard", null]],
  ["안의 파일끼리의 하드 링크", () => linkSync(join(work, "README.md"), join(work, "z")), ["hard_link", "README.md", null]],
  ["FIFO", () => run("mkfifo", join(work, "pipe")), ["special_file", "pipe", null]],
  ["빼는 이름의 FIFO", () => run("mkfifo", join(work, ".env")), ["special_file", ".env", null]],
  [".git 폴더", () => put(work, ".git/config", "[core]\n"), ["path_git_alias", null, null]],
  ["빈 .git 폴더", () => mkdirSync(join(work, ".git")), ["path_git_alias", null, null]],
  ["아래의 .GIT 파일", () => put(work, "src/.GIT", ""), ["path_git_alias", null, null]],
  ["역빗금", () => put(work, "a\\b", ""), ["path_invalid", null, null]],
  ["줄바꿈이 든 폴더", () => mkdirSync(join(work, "a\nb")), ["path_invalid", null, null]],
  ["보이지 않는 글자", () => put(work, "a\u200bb", ""), ["path_noncanonical", null, null]],
  ["윈도우의 장치 이름", () => put(work, "aux.txt", ""), ["path_windows", null, null]],
  ["UTF-8이 아닌 이름", () => writeFileSync(Buffer.concat([Buffer.from(`${work}/`), Buffer.from([0xff, 0x41])]), ""), ["path_not_utf8", null, null]],
  ["깊은 폴더", () => mkdirSync(join(work, "d/".repeat(300)), { recursive: true }), ["path_invalid", null, null]],
  ["대소문자만 다른 이름", () => put(work, "readme.md", "x\n"), ["path_collision", "readme.md", null]],
  ["보호 경로", () => put(work, "docs/AGENTS.md", "x\n"), ["protected_path", "docs/AGENTS.md", null]],
  ["바이너리", () => put(work, "raw.bin", new Uint8Array([0, 1])), ["content_binary", "raw.bin", null]],
  ["LFS 포인터", () => put(work, "big.bin", "version https://git-lfs.github.com/spec/v1\noid sha256:0\n"), ["lfs_pointer", "big.bin", null]],
  ["아주 큰 빈 구멍 파일", () => { put(work, "huge", ""); truncateSync(join(work, "huge"), 2 ** 40); }, ["file_too_large", "huge", null]],
  ["묶음에 들지 못하는 파일", () => put(work, "large", "x".repeat(BUNDLE_MAX_BYTES + 1)), ["bundle_too_large", "large", null]],
  ["모이면 묶음에 들지 못하는 파일들", () => { for (const name of ["l1", "l2"]) put(work, name, "x".repeat(BUNDLE_MAX_BYTES / 2 + 1)); }, ["bundle_too_large", "l2", null]],
  ["바뀐 파일이 너무 많으면 나머지를 보지 않음", () => { for (let at = 0; at <= CHANGED_FILES_MAX; at++) put(work, `n/${at}`, ""); symlinkSync("nowhere", join(work, "z")); }, ["too_many_changes", null, null]],
];
for (const [name, make, expected] of BAD) {
  test(`결과 수집: 거절한다: ${name}`, async () => {
    make();
    const before = statSync(join(root, "outside/mark.txt"));
    expect(await why()).toEqual([...expected]);
    expect(readFileSync(join(root, "outside/mark.txt"), "utf8")).toBe(MARK);
    const after = statSync(join(root, "outside/mark.txt"));
    expect([after.mtimeMs, after.ctimeMs, after.mode]).toEqual([before.mtimeMs, before.ctimeMs, before.mode]);
    expect(readdirSync(root).sort()).toEqual(["outside", "work"]);
  });
}

test("결과 수집: 묶음을 짓다 거절하면 몇 번째 파일인지와 걸린 보호 규칙을 주고, 폴더를 읽다 거절하면 둘 다 없다", async () => {
  const place = async () => {
    const got = await collect();
    return got.state === "rejected" ? [got.reason, got.file, got.rule] : [got.state];
  };
  put(work, "README.md", "hello 2\n");
  put(work, "docs/AGENTS.md", "x\n");
  put(work, "z.txt", "x\n");
  expect(await place()).toEqual(["protected_path", 2, "agents.md"]);
  rmSync(join(work, "docs/AGENTS.md"));
  put(work, "z.txt", new Uint8Array([0, 1]));
  expect(await place()).toEqual(["content_binary", 2, null]);
  symlinkSync("nowhere", join(work, "link"));
  expect(await place()).toEqual(["symlink", null, null]);
});

test("결과 수집: 기준에 있던 LFS 포인터의 실행 비트만 바꾼 것은 받는다", async () => {
  const pointer = Buffer.from("version https://git-lfs.github.com/spec/v1\noid sha256:0\n");
  put(work, "big.bin", pointer, 0o755);
  const got = await collectBundle(input({ base: leavesOf([...baseFiles(), { path: "big.bin", mode: "100644", content: pointer }]) }), [], go);
  if (got.state !== "collected") throw new Error(JSON.stringify(got));
  const read = readBundle(got.bundle, [], REPOSITORY);
  expect(read.ok && read.head.entries.map(({ change, path }) => [change, path])).toEqual([["mode_changed", "big.bin"]]);
});

test("결과 수집: 유닉스 소켓을 거절한다", async () => {
  using server = Bun.listen({ unix: join(work, "sock"), socket: { data() {} } });
  expect(server).toBeDefined();
  expect(await why()).toEqual(["special_file", "sock", null]);
});

test("결과 수집: 수, 한 폴더의 목록, 파일 하나, 합계, 시간의 상한에서 멈춘다. 상한과 같으면 된다", async () => {
  // 이름 아홉: 파일 여섯과 폴더 셋(docs, src, src/x). 내용은 모두 27바이트다.
  expect(await why(go, { names: 9 })).toEqual(["no_changes"]);
  expect(await why(go, { names: 8 })).toEqual(["too_many_names", null, null]);
  expect(await why(go, { fileBytes: 10 })).toEqual(["no_changes"]);
  expect(await why(go, { fileBytes: 9 })).toEqual(["file_too_large", "run.sh", null]);
  expect(await why(go, { totalBytes: 27 })).toEqual(["no_changes"]);
  expect(await why(go, { totalBytes: 26 })).toEqual(["folder_too_large", "src/x.ts", null]);
  expect(await why(go, { listingBytes: 0 })).toEqual(["too_many_names", null, null]);
  expect(await why(go, { deadlineMs: -1 })).toEqual(["timed_out", null, null]);
  expect(await why(AbortSignal.abort())).toEqual(["cancelled", null, null]);
});

test("결과 수집: 없는 폴더, 파일, 심볼릭 링크를 지나는 자리는 folder_unusable이다", async () => {
  symlinkSync(work, join(root, "link"));
  const at = async (folder: string) => {
    const got = await collectBundle(input({ folder }), [], go);
    return got.state === "rejected" ? [got.reason, got.code] : got.state;
  };
  expect(await at(join(root, "none"))).toEqual(["folder_unusable", "ENOENT"]);
  expect(await at(join(work, "README.md"))).toEqual(["folder_unusable", "ENOTDIR"]);
  expect(await at(join(root, "link"))).toEqual(["folder_unusable", null]);
  expect(await at(join(root, "link/docs"))).toEqual(["folder_unusable", null]);
});

// 첫 파일(README.md)을 받은 뒤에 폴더를 바꾸고 끝까지 훑는다.
async function readWhile(act: () => void, after = "README.md"): Promise<unknown> {
  const seen: string[] = [];
  try {
    for await (const { path, file } of readFolder(work, go, FOLDER_LIMITS)) {
      seen.push(file?.content.toString() ?? "");
      if (path === after) act();
    }
  } catch (error) {
    expect(seen).not.toContain(MARK);
    const { reason, path } = error as { reason: string; path: string | null };
    return [reason, path];
  }
  return "ok";
}

test("폴더 훑기: 읽는 사이에 바뀐 것을 알아챈다", async () => {
  expect(await readWhile(() => {})).toBe("ok");
  const at = (path: string) => join(work, path);
  // 마지막 칸은 받는 경로다. rename은 커널의 시각 한 칸 안이면 폴더의 시각을 그대로 둘 수 있어, 폴더(null)와 바뀐 파일 가운데 어느 쪽이 먼저 걸릴지는 정해지지 않는다. 둘 다 바뀐 것이 맞다.
  for (const [name, act, paths] of [
    ["읽은 파일의 내용", () => writeFileSync(at("README.md"), "HELLO\n"), ["README.md"]],
    ["읽은 파일의 실행 비트", () => chmodSync(at("README.md"), 0o755), ["README.md"]],
    ["읽은 파일을 같은 내용의 다른 파일로", () => { put(root, "same", "hello\n"); renameSync(join(root, "same"), at("README.md")); }, [null, "README.md"]],
    ["지나간 자리에 더한 파일", () => put(work, "A.txt", ""), [null]],
    ["아직 읽지 않은 파일을 지움", () => rmSync(at("run.sh")), ["run.sh"]],
  ] as const) {
    expect(paths.map((path): unknown => [name, ["changed_while_reading", path]])).toContainEqual([name, await readWhile(act)]);
    rmSync(work, { recursive: true });
    await writeWorkspace({ folder: work, files: baseFiles(), base_tree: BASE_TREE }, go);
  }
});

test("폴더 훑기: 안을 읽는 사이에 폴더를 밖으로 가는 링크로 바꿔도 밖의 파일을 읽지 않는다", async () => {
  put(root, "outside/b.txt", MARK);
  const swap = () => {
    renameSync(join(work, "docs"), join(root, "moved"));
    symlinkSync(join(root, "outside"), join(work, "docs"));
  };
  expect(await readWhile(swap, "docs/a.txt")).toEqual(["changed_while_reading", null]);
});

test("폴더 훑기: 종류를 본 뒤 여는 사이에 바뀐 것을 따라가거나 읽지 않는다", async () => {
  const lstat = disk.lstat;
  for (const [name, target, swap, code] of [
    ["파일을 밖으로 가는 링크로", "README.md", (at: string) => symlinkSync(join(root, "outside/mark.txt"), at), "ELOOP"],
    ["파일을 FIFO로", "README.md", (at: string) => run("mkfifo", at), null],
    ["파일을 다른 파일로", "README.md", (at: string) => writeFileSync(at, MARK), null],
    ["폴더를 밖으로 가는 링크로", "docs", (at: string) => symlinkSync(join(root, "outside"), at), "ENOTDIR"],
  ] as const) {
    let swapped = false;
    const spy = spyOn(disk, "lstat").mockImplementation((async (path: string, options: { bigint: true }) => {
      const info = await lstat(path, options);
      if (!swapped && path.endsWith(`/${target}`)) {
        swapped = true;
        rmSync(join(work, target), { recursive: true });
        swap(join(work, target));
      }
      return info;
    }) as unknown as typeof disk.lstat);
    const seen: string[] = [];
    try {
      const reading = (async () => { for await (const { path } of readFolder(work, go, FOLDER_LIMITS)) seen.push(path); })();
      expect([name, await reading.catch(({ reason, path, code }) => [reason, path, code])]).toEqual([name, ["changed_while_reading", target, code]]);
    } finally {
      spy.mockRestore();
    }
    expect([name, swapped, seen.filter((path) => path.startsWith(target))]).toEqual([name, true, []]);
    rmSync(work, { recursive: true });
    await writeWorkspace({ folder: work, files: baseFiles(), base_tree: BASE_TREE }, go);
  }
});

test("결과 수집: 읽은 뒤에 바뀐 파일이 있으면 묶음을 내지 않는다", async () => {
  editWork(work);
  // 이름의 차례는 README.md, bin, bin/new.sh다. 셋째를 볼 때 README.md는 이미 읽었다.
  expect(await why(onLook(3, () => writeFileSync(join(work, "README.md"), "hello 3\n")))).toEqual(["changed_while_reading", "README.md", null]);
});

test("결과 수집: 훑는 사이에 부른 쪽이 기준을 고쳐도 처음 받은 기준과 견준다", async () => {
  editWork(work);
  const mine = input();
  const collecting = collectBundle(mine, [], go);
  (mine.base as unknown[]).length = 0;
  const got = await collecting;
  if (got.state !== "collected") throw new Error(got.state);
  expect(readBundle(got.bundle, [], REPOSITORY)).toMatchObject({ ok: true, head: { base_tree: BASE_TREE, result_tree: RESULT_TREE } });
});
