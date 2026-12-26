// git의 blob과 tree 식별자(SHA-1)를 내용에서 계산한다. git을 띄우지 않고, 남이 적어 준 SHA를 믿지 않으려고 둔다.
import { createHash } from "node:crypto";

// git이 트리에 적는 잎의 종류: 일반 파일, 실행 파일, 심볼릭 링크, 하위 모듈.
export const LEAF_MODES = ["100644", "100755", "120000", "160000"] as const;
export interface TreeLeaf {
  readonly path: string;
  readonly mode: string;
  readonly blob: string;
}

export const GIT_SHA = /^[0-9a-f]{40}$/;

// 잎의 목록으로 트리를 만들 수 없다. git이 거절하거나 다른 뜻으로 읽을 목록이다.
export class TreeError extends Error {}
// git이 따라 들어가는 깊이의 기본값(core.maxTreeDepth). folderSha는 깊이만큼 자기를 부른다.
const TREE_MAX_DEPTH = 2048;

const objectSha = (type: "blob" | "tree", body: Uint8Array): string => createHash("sha1").update(`${type} ${body.byteLength}\0`).update(body).digest("hex");

export const gitBlobSha = (content: Uint8Array): string => objectSha("blob", content);

type Folder = Map<string, TreeLeaf | Folder>;

// 잎의 순서는 결과를 바꾸지 않는다. 잎이 없으면 git의 빈 트리다.
export function gitTreeSha(leaves: Iterable<TreeLeaf>): string {
  const top: Folder = new Map();
  for (const leaf of leaves) {
    const names = leaf.path.split("/");
    // 이름 속의 NUL은 트리 바이트에서 다음 줄을 꾸미고, 틀린 SHA는 Buffer.from이 조용히 잘라 읽는다.
    if (!leaf.path.isWellFormed() || leaf.path.includes("\0") || names.length > TREE_MAX_DEPTH || names.some((name) => name === "" || name === "." || name === "..")) throw new TreeError("leaf_invalid");
    if (!(LEAF_MODES as readonly string[]).includes(leaf.mode) || !GIT_SHA.test(leaf.blob)) throw new TreeError("leaf_invalid");
    let folder = top;
    for (const name of names.slice(0, -1)) {
      const next = folder.get(name) ?? new Map();
      if (!(next instanceof Map)) throw new TreeError("leaf_conflict");
      folder.set(name, next);
      folder = next;
    }
    const name = names.at(-1)!;
    if (folder.has(name)) throw new TreeError("leaf_conflict");
    folder.set(name, leaf);
  }
  return folderSha(top);
}

function folderSha(folder: Folder): string {
  const rows = [...folder].map(([name, child]) => {
    const isFolder = child instanceof Map;
    const sha = isFolder ? folderSha(child) : child.blob;
    return {
      // git은 폴더를 `이름/`으로 놓고 바이트로 견준다: a.b, a/, a0의 차례다.
      order: Buffer.from(isFolder ? `${name}/` : name),
      bytes: Buffer.concat([Buffer.from(`${isFolder ? "40000" : child.mode} ${name}\0`), Buffer.from(sha, "hex")]),
    };
  });
  rows.sort((a, b) => Buffer.compare(a.order, b.order));
  return objectSha("tree", Buffer.concat(rows.map((row) => row.bytes)));
}
