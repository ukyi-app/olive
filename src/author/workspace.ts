// 압축본에서 읽은 파일을 새 작업 폴더에 쓴다. 트리가 받은 기준 트리와 같을 때만 쓰고, 도중에 그만두면 만든 폴더를 지운다.
import { constants } from "node:fs";
import { mkdir, open, realpath, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { ArchiveFile } from "./archive.ts";
import { gitBlobSha, gitTreeSha, TreeError, type TreeLeaf } from "./git-object.ts";

export interface WorkspacePlan {
  // 새로 만들 폴더의 절대 경로. 부모는 이미 있어야 하고 심볼릭 링크를 지나지 않아야 한다.
  readonly folder: string;
  readonly files: readonly ArchiveFile[];
  readonly base_tree: string;
}

export type WorkspaceRejection =
  // 아래 넷은 아무것도 만들지 않았다.
  | "tree_mismatch" | "folder_invalid" | "parent_unusable" | "folder_exists"
  // 만든 것을 지웠다.
  | "write_failed" | "cancelled"
  // 만든 것을 지우지 못했다. 폴더에 원본의 일부가 남아 있다.
  | "cleanup_failed";

// code는 파일 시스템의 오류 코드(ENOSPC 따위)다.
export type WorkspaceRejected = { readonly ok: false; readonly reason: WorkspaceRejection; readonly code: string | null };
const rejected = (reason: WorkspaceRejection, error?: unknown): WorkspaceRejected => {
  const code = (error as { code?: unknown } | undefined)?.code;
  return { ok: false, reason, code: typeof code === "string" ? code : null };
};

export async function writeWorkspace({ folder, files: given, base_tree }: WorkspacePlan, signal: AbortSignal): Promise<{ readonly ok: true; readonly leaves: readonly TreeLeaf[]; readonly tree: string } | WorkspaceRejected> {
  // 쓰는 동안 부른 쪽이 버퍼를 다시 쓰면 트리와 다른 바이트가 디스크에 남는다. 첫 await 전에 뜬 사본만 세고 쓴다.
  const files = given.map(({ path, mode, content }) => ({ path, mode, content: Buffer.from(content) }));
  const leaves = files.map(({ path, mode, content }) => ({ path, mode, blob: gitBlobSha(content) }));
  const tree = treeOf(leaves);
  if (tree === null || tree !== base_tree) return rejected("tree_mismatch");

  if (resolve(folder) !== folder || dirname(folder) === folder) return rejected("folder_invalid");
  try {
    if ((await realpath(dirname(folder))) !== dirname(folder)) return rejected("parent_unusable");
  } catch (error) {
    return rejected("parent_unusable", error);
  }
  try {
    // 이미 있으면 빈 폴더든 끊어진 심볼릭 링크든 EEXIST다.
    await mkdir(folder);
  } catch (error) {
    return rejected((error as { code?: unknown }).code === "EEXIST" ? "folder_exists" : "parent_unusable", error);
  }

  try {
    await writeFiles(folder, files, signal);
    if (!signal.aborted) return { ok: true, leaves, tree };
  } catch (error) {
    return (await remove(folder)) ?? rejected("write_failed", error);
  }
  return (await remove(folder)) ?? rejected("cancelled");
}

// 절대 경로와 ..이 든 이름은 트리에 둘 수 없어 여기서 걸린다.
function treeOf(leaves: readonly TreeLeaf[]): string | null {
  try {
    return gitTreeSha(leaves);
  } catch (error) {
    if (error instanceof TreeError) return null;
    throw error;
  }
}

async function writeFiles(folder: string, files: readonly ArchiveFile[], signal: AbortSignal): Promise<void> {
  const made = new Set([folder]);
  const make = async (path: string): Promise<void> => {
    if (made.has(path)) return;
    await make(dirname(path));
    // recursive를 주면 그 자리에 이미 있는 심볼릭 링크를 폴더로 받아들인다.
    await mkdir(path);
    made.add(path);
  };
  for (const { path, mode, content } of files) {
    if (signal.aborted) return;
    const target = join(folder, path);
    await make(dirname(target));
    const file = await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW);
    try {
      await file.writeFile(content);
      // umask와 상관없이 실행 비트를 남긴다.
      await file.chmod(mode === "100755" ? 0o755 : 0o644);
    } finally {
      await file.close();
    }
  }
}

export async function remove(folder: string): Promise<WorkspaceRejected | null> {
  try {
    await rm(folder, { recursive: true, force: true });
    return null;
  } catch (error) {
    return rejected("cleanup_failed", error);
  }
}
