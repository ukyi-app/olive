// 검증용 소스: 기준 원본과 변경 묶음만으로 새 폴더에 짓는다. 작성 모델의 작업 폴더는 보지 않는다. 설명은 collect.md에 있다.
import { createHash } from "node:crypto";
import type { ArchiveFile } from "./archive.ts";
import { applyBundle, type BundleRejection, type FileMode, readBundle } from "./bundle.ts";
import { FOLDER_LIMITS, type FolderLimits, FolderRefusal, type FolderRejection, readFolder } from "./collect.ts";
import { gitBlobSha, type TreeLeaf } from "./git-object.ts";
import { remove, type WorkspaceRejection, writeWorkspace } from "./workspace.ts";

export interface SourcePlan {
  // writeWorkspace의 folder와 같은 조건이다.
  readonly folder: string;
  // 기준 원본의 파일 전부. 작성 모델이 닿지 못한 자리에서 온 것이어야 한다.
  readonly files: readonly ArchiveFile[];
  // 부른 쪽이 원 요청에서 아는 값. 묶음에서 읽어 넘기지 않는다.
  readonly base_tree: string;
  readonly repository: number;
  readonly bundle: Uint8Array;
  // readBundle의 cardPaths와 같다. 없으면 거절한다.
  readonly cardPaths?: boolean;
}

// source_changed: 적힌 잎과 다른 파일, 모자란 파일, 더 있는 파일, 빈 폴더가 있다.
export type SourceRejection = BundleRejection | WorkspaceRejection | FolderRejection | "source_changed";
export type SourceRejected = { readonly ok: false; readonly reason: SourceRejection; readonly path: string | null; readonly code: string | null };
export interface RebuiltSource {
  readonly ok: true;
  // checkSource에 다시 줄 잎.
  readonly leaves: readonly TreeLeaf[];
  readonly tree: string;
  // 이 소스를 지은 묶음 바이트의 SHA-256.
  readonly bundle_digest: string;
}

const rejected = (reason: SourceRejection, path: string | null = null, code: string | null = null): SourceRejected => ({ ok: false, reason, path, code });

// 첫 await는 writeWorkspace가 바이트를 복사한 뒤에 온다. 그래서 부른 쪽이 버퍼를 다시 써도 digest, 검사한 묶음, 쓰는 바이트가 갈리지 않는다.
export async function rebuildSource({ folder, files, base_tree, repository, bundle, cardPaths }: SourcePlan, protect: readonly string[], signal: AbortSignal, limits: FolderLimits = FOLDER_LIMITS): Promise<RebuiltSource | SourceRejected> {
  const bundle_digest = createHash("sha256").update(bundle).digest("hex");
  const read = readBundle(bundle, protect, repository, cardPaths);
  if (!read.ok) return rejected(read.reason, read.path);
  if (read.head.base_tree !== base_tree) return rejected("base_tree_mismatch");
  const applied = applyBundle(read, files.map(({ path, mode, content }) => ({ path, mode, blob: gitBlobSha(content) })));
  if (!applied.ok) return rejected(applied.reason, applied.path);

  const originals = new Map(files.map(({ path, content }) => [path, content]));
  const result = applied.leaves.map(({ path, mode }) => ({ path, mode: mode as FileMode, content: read.contents.get(path) ?? originals.get(path)! }));
  const wrote = await writeWorkspace({ folder, files: result, base_tree: read.head.result_tree }, signal);
  if (!wrote.ok) return rejected(wrote.reason, null, wrote.code);
  const checked = await checkSource(folder, wrote.leaves, signal, limits);
  if (checked.ok) return { ok: true, leaves: wrote.leaves, tree: wrote.tree, bundle_digest };
  const left = await remove(folder);
  return left === null ? checked : rejected(left.reason, null, left.code);
}

// 폴더가 잎과 정확히 같은지 다시 잰다. ok가 아니면 같다고 확인하지 못한 것이다.
export async function checkSource(folder: string, leaves: readonly TreeLeaf[], signal: AbortSignal, limits: FolderLimits = FOLDER_LIMITS): Promise<{ readonly ok: true } | SourceRejected> {
  const left = new Map(leaves.map((leaf) => [leaf.path, leaf]));
  try {
    for await (const { path, file } of readFolder(folder, signal, limits)) {
      const leaf = left.get(path);
      if (file === null || leaf?.mode !== file.mode || leaf.blob !== gitBlobSha(file.content)) return rejected("source_changed", path);
      left.delete(path);
    }
  } catch (error) {
    if (error instanceof FolderRefusal) return rejected(error.reason, error.path, error.code);
    throw error;
  }
  const [missing] = left.keys();
  return missing === undefined ? { ok: true } : rejected("source_changed", missing);
}
