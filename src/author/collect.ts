// 작성 모델이 고친 작업 폴더를 훑어, 기준과 다른 파일로 변경 묶음을 짓는다. 폴더의 내용은 믿지 않는다. 규칙과 거절의 표는 collect.md에 있다.
import { constants } from "node:fs";
import { type FileHandle, lstat, open, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { ARCHIVE_LIMITS } from "./archive.ts";
import { BUNDLE_MAX_BYTES, type BundleInput, type BundleRejection, buildBundle, CHANGED_FILES_MAX, type FileMode } from "./bundle.ts";
import { gitBlobSha } from "./git-object.ts";
import { type PathProblem, pathProblem } from "./paths.ts";

// ---- 폴더 훑기 ----

export interface FolderLimits {
  // 파일과 폴더의 수.
  readonly names: number;
  // 폴더 하나의 st_size. Bun은 폴더의 이름을 한 번에 모두 읽어, 읽기 전에 막을 값은 이것뿐이다.
  readonly listingBytes: number;
  readonly fileBytes: number;
  readonly totalBytes: number;
  readonly deadlineMs: number;
}
export const FOLDER_LIMITS: FolderLimits = {
  // 기준 원본이 상한까지 찼을 때도 바뀐 파일과 새 폴더가 들 자리를 둔다.
  names: 2 * ARCHIVE_LIMITS.names,
  listingBytes: 8 * 1024 * 1024,
  fileBytes: ARCHIVE_LIMITS.fileBytes,
  // 바뀌지 않은 파일은 원본의 상한 안이고 바뀐 파일은 묶음의 상한 안이다. 이 합을 넘는 폴더는 묶음이 될 수 없다.
  totalBytes: ARCHIVE_LIMITS.tarBytes + BUNDLE_MAX_BYTES,
  deadlineMs: 60_000,
};

export type FolderRejection =
  | "folder_unusable" | "symlink" | "hard_link" | "special_file" | "path_not_utf8" | PathProblem
  | "too_many_names" | "file_too_large" | "folder_too_large"
  | "changed_while_reading" | "unreadable" | "timed_out" | "cancelled";

// path는 경로 규칙을 지난 이름일 때만 있다. code는 파일 시스템의 오류 코드다.
export class FolderRefusal extends Error {
  constructor(readonly reason: FolderRejection, readonly path: string | null = null, readonly code: string | null = null) {
    super(reason);
  }
}

export interface Found {
  readonly path: string;
  // null이면 안에 파일이 하나도 없는 폴더다. git의 트리에는 이런 폴더가 없다.
  readonly file: { readonly mode: FileMode; readonly content: Buffer } | null;
}

const FOLDER_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
// 이름을 본 뒤 FIFO로 바뀌었어도 O_NONBLOCK이면 여는 데서 멈추지 않는다.
const FILE_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

// 파일마다 한 번만 읽어 그 바이트를 낸다. 끝까지 돌아야 훑는 사이에 바뀐 것을 알 수 있다: 도중에 낸 것은 끝나기 전에 쓰지 않는다.
export async function* readFolder(folder: string, signal: AbortSignal, limits: FolderLimits): AsyncGenerator<Found, void, void> {
  const deadline = performance.now() + limits.deadlineMs;
  const stamps: { readonly path: string; readonly stamp: string }[] = [];
  let names = 0;
  let total = 0;
  const refuseStopped = () => {
    if (signal.aborted) throw new FolderRefusal("cancelled");
    if (performance.now() > deadline) throw new FolderRefusal("timed_out");
  };

  // 안에 파일이 있었는지 돌려준다.
  async function* walk(parent: FileHandle, prefix: string): AsyncGenerator<Found, boolean, void> {
    let holdsFile = false;
    for (const name of await namesIn(parent, prefix, limits)) {
      refuseStopped();
      if (++names > limits.names) throw new FolderRefusal("too_many_names");
      const path = `${prefix}${name}`;
      const problem = pathProblem(path);
      if (problem !== null) throw new FolderRefusal(problem);
      // 열어 둔 폴더에서 이름을 찾는다. 위의 폴더가 그 사이 심볼릭 링크로 바뀌어도 밖으로 나가지 않는다.
      const at = `/proc/self/fd/${parent.fd}/${name}`;
      const info = await touch(path, () => lstat(at, { bigint: true }));
      if (info.isSymbolicLink()) throw new FolderRefusal("symlink", path);
      const isFolder = info.isDirectory();
      if (!isFolder && !info.isFile()) throw new FolderRefusal("special_file", path);
      // 다른 이름이 작업 폴더 밖에 있을 수 있다.
      if (!isFolder && info.nlink !== 1n) throw new FolderRefusal("hard_link", path);
      const size = Number(info.size);
      if (!isFolder && size > limits.fileBytes) throw new FolderRefusal("file_too_large", path);
      if (!isFolder && (total += size) > limits.totalBytes) throw new FolderRefusal("folder_too_large", path);

      const stamp = stampOf(info);
      stamps.push({ path, stamp });
      const handle = await touch(path, () => open(at, isFolder ? FOLDER_FLAGS : FILE_FLAGS));
      try {
        if (stampOf(await touch(path, () => handle.stat({ bigint: true }))) !== stamp) throw new FolderRefusal("changed_while_reading", path);
        if (isFolder) {
          if (yield* walk(handle, `${path}/`)) holdsFile = true;
          else yield { path, file: null };
        } else {
          holdsFile = true;
          const content = await touch(path, () => readUpTo(handle, size));
          // git은 소유자의 실행 비트만 본다.
          yield { path, file: { mode: (info.mode & 0o100n) === 0n ? "100644" : "100755", content } };
        }
      } finally {
        await touch(path, () => handle.close());
      }
    }
    return holdsFile;
  }

  const real = await realpath(folder).catch((error) => {
    throw new FolderRefusal("folder_unusable", null, codeOf(error));
  });
  if (real !== folder) throw new FolderRefusal("folder_unusable");
  const root = await open(folder, FOLDER_FLAGS).catch((error) => {
    throw new FolderRefusal("folder_unusable", null, codeOf(error));
  });
  try {
    stamps.push({ path: "", stamp: stampOf(await touch("", () => root.stat({ bigint: true }))) });
    yield* walk(root, "");
  } finally {
    await touch("", () => root.close());
  }
  // 폴더의 시각은 안의 이름이 늘거나 줄면 바뀐다. 앞에서 읽은 파일을 뒤에서 고친 것도, 뒤늦게 더한 파일도 여기서 걸린다.
  for (const { path, stamp } of stamps) {
    refuseStopped();
    if (stampOf(await touch(path, () => lstat(join(folder, path), { bigint: true }))) !== stamp) throw new FolderRefusal("changed_while_reading", path === "" ? null : path);
  }
}

type Stat = Record<"dev" | "ino" | "mode" | "nlink" | "size" | "mtimeNs" | "ctimeNs", bigint>;
const stampOf = ({ dev, ino, mode, nlink, size, mtimeNs, ctimeNs }: Stat): string => [dev, ino, mode, nlink, size, mtimeNs, ctimeNs].join(":");

const codeOf = (error: unknown): string | null => {
  const code = (error as { code?: unknown } | undefined)?.code;
  return typeof code === "string" ? code : null;
};

// 이름을 본 뒤 사라지거나 종류가 바뀌면 나는 코드.
const MOVED: ReadonlySet<string | null> = new Set(["ENOENT", "ELOOP", "ENOTDIR", "ENXIO"]);
// path가 빈 글이면 훑는 폴더 자신이다.
async function touch<T>(path: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    const code = codeOf(error);
    if (code === null) throw error;
    throw new FolderRefusal(MOVED.has(code) ? "changed_while_reading" : "unreadable", path === "" ? null : path, code);
  }
}

async function namesIn(folder: FileHandle, prefix: string, limits: FolderLimits): Promise<string[]> {
  const path = prefix.slice(0, -1);
  if ((await touch(path, () => folder.stat())).size > limits.listingBytes) throw new FolderRefusal("too_many_names", path === "" ? null : path);
  // 글로 받으면 UTF-8이 아닌 이름이 다른 이름으로 바뀐다.
  const names = await touch(path, () => readdir(`/proc/self/fd/${folder.fd}`, { encoding: "buffer" }));
  if (names.length > limits.names) throw new FolderRefusal("too_many_names", path === "" ? null : path);
  try {
    const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    return names.sort(Buffer.compare).map((name) => utf8.decode(name));
  } catch {
    throw new FolderRefusal("path_not_utf8");
  }
}

// 읽는 사이에 파일이 커져도 처음 본 크기까지만 읽는다.
async function readUpTo(handle: FileHandle, size: number): Promise<Buffer> {
  const buffer = Buffer.alloc(size);
  let length = 0;
  while (length < size) {
    const { bytesRead } = await handle.read(buffer, length, size - length, length);
    if (bytesRead === 0) break;
    length += bytesRead;
  }
  return buffer.subarray(0, length);
}

// ---- 변경 묶음 ----

// Claude Code가 모델의 뜻과 상관없이 작업 폴더의 맨 위에 남기는 빈 파일. CLAUDE_VERSION에서 잰 것이라 판을 올리면 다시 잰다(collect.md "빼는 것").
const TRACES: ReadonlySet<string> = new Set([
  // 늘 남는다.
  "package.json", "package-lock.json", "yarn.lock", "pnpm-lock.yaml", ".npmrc", ".yarnrc", ".yarnrc.yml", "bunfig.toml", ".gitmodules",
  ".env", ".env.local", ".env.development", ".env.development.local", ".env.test", ".env.test.local", ".env.production", ".env.production.local",
  // SIGKILL로 끝나면 남는다. 폴더의 이름도 빈 파일로 남는다.
  ".gitconfig", ".bashrc", ".bash_profile", ".zshrc", ".zprofile", ".profile", ".ripgreprc", ".mcp.json", ".vscode", ".idea", ".github", "scripts",
]);
// 저장소의 LFS 규칙에 걸리는 자리면 받는 쪽에서 다른 내용으로 풀린다. 검증한 글과 받는 글이 갈린다.
const LFS_POINTER = "version https://git-lfs.github.com/spec/";

export interface CollectInput extends Omit<BundleInput, "changes"> {
  // 작업 폴더의 절대 경로. 심볼릭 링크를 지나지 않아야 한다.
  readonly folder: string;
}
// 변경으로 세지 않은 것.
export interface Skipped {
  readonly sandbox_traces: readonly string[];
  readonly empty_folders: number;
}
export type CollectRejection = FolderRejection | BundleRejection | "lfs_pointer";
export type Collected =
  | { readonly state: "collected"; readonly bundle: Uint8Array; readonly skipped: Skipped }
  | { readonly state: "no_changes"; readonly skipped: Skipped }
  | ({ readonly state: "rejected"; readonly reason: CollectRejection } & Place);
interface Place {
  // 모델이 지었을 수 있고 비밀 검사를 하지 않은 이름이다. 밖으로 낼 때는 file과 rule을 쓴다.
  readonly path: string | null;
  // 아래 둘은 묶음을 짓다 거절했을 때만 있다. 뜻은 bundle.ts의 Rejected와 같다.
  readonly file: number | null;
  readonly rule: string | null;
  readonly code: string | null;
}

const rejected = (reason: CollectRejection, place: Partial<Place> = {}): Collected => ({ state: "rejected", reason, path: null, file: null, rule: null, code: null, ...place });

// 작성 모델의 프로세스가 하나도 남지 않은 것을 확인한 뒤에 부른다.
export async function collectBundle(input: CollectInput, protect: readonly string[], signal: AbortSignal, limits: FolderLimits = FOLDER_LIMITS): Promise<Collected> {
  // 훑는 동안 부른 쪽이 기준을 고치면 견준 기준과 묶음에 적힌 기준이 갈린다.
  const { folder, ...rest } = structuredClone(input);
  const base = new Map(rest.base.map((leaf) => [leaf.path, leaf]));
  const gone = new Set(base.keys());
  const changes: BundleInput["changes"][number][] = [];
  const sandbox_traces: string[] = [];
  let empty_folders = 0;
  let bytes = 0;
  try {
    for await (const { path, file } of readFolder(folder, signal, limits)) {
      if (file === null) {
        empty_folders++;
        continue;
      }
      gone.delete(path);
      const before = base.get(path);
      if (before === undefined && TRACES.has(path) && file.content.length === 0 && file.mode === "100644") {
        sandbox_traces.push(path);
        continue;
      }
      if (before?.blob !== gitBlobSha(file.content)) {
        if ((bytes += file.content.length) > BUNDLE_MAX_BYTES) return rejected("bundle_too_large", { path });
        if (file.content.toString("latin1", 0, LFS_POINTER.length) === LFS_POINTER) return rejected("lfs_pointer", { path });
      } else if (before.mode === file.mode) continue;
      if (changes.length === CHANGED_FILES_MAX) return rejected("too_many_changes");
      changes.push({ path, file });
    }
  } catch (error) {
    if (error instanceof FolderRefusal) return rejected(error.reason, { path: error.path, code: error.code });
    throw error;
  }
  for (const path of gone) changes.push({ path, file: null });
  const skipped = { sandbox_traces, empty_folders };
  if (changes.length === 0) return { state: "no_changes", skipped };
  const built = buildBundle({ ...rest, changes }, protect);
  return built.ok ? { state: "collected", bundle: built.bytes, skipped } : rejected(built.reason, { path: built.path, file: built.file, rule: built.rule });
}
