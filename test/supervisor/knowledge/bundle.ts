// 지식 글 묶음과 그 조각. 바이트의 모양은 src/contract/v2.md "지식 글 조회"를 보고 손으로 적었고, 읽는 쪽(src/supervisor/knowledge/knowledge.ts)의 함수를 쓰지 않는다.
import { createHash } from "node:crypto";
import type { KnowledgePiece } from "../../../src/contract/v2/index.ts";

export const CHUNK = 32_768;
export const commitOf = (seed: string): string => createHash("sha1").update(seed).digest("hex");
export type Page = readonly [path: string, text: string];

export const bundleBytes = (commit: string, pages: readonly Page[], leftOut: readonly Page[] = []): Uint8Array =>
  new TextEncoder().encode(JSON.stringify({ v: 1, commit, files: pages.map(([path, text]) => ({ path, text })), left_out: leftOut.map(([path, reason]) => ({ path, reason })) }));

export const pieceOf = (commit: string, bytes: Uint8Array, offset: number): KnowledgePiece => ({
  state: "chunk",
  commit,
  bundle_digest: createHash("sha256").update(bytes).digest("hex"),
  total: bytes.length,
  chunk_b64url: Buffer.from(bytes.subarray(offset, offset + CHUNK)).toString("base64url"),
});

// 상한 바로 안의 묶음: 파일 64개, 262,144바이트, 그중 글 하나는 9,000자다. 글 하나의 길이로 크기를 맞춘다.
export function fullPages(commit: string): readonly Page[] {
  const pages = (last: number): Page[] => [
    ["INDEX.md", "# 색인"],
    ["lessons/00.md", `긴글 ${"b".repeat(8_997)}`],
    ...Array.from({ length: 62 }, (_, n): Page => [`runbooks/${String(n).padStart(2, "0")}.md`, "a".repeat(n === 61 ? last : 4_050)]),
  ];
  return pages(262_144 - bundleBytes(commit, pages(0)).length);
}
