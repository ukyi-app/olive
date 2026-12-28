// 보호 파일 다섯 자리(짓기, 시험 앞, 리뷰, 결과 읽기, 게시 판정)의 시험이 함께 쓰는 변경과, 짓는 쪽의 판정을 거치지 않고 손으로 지은 묶음.
import type { ArchiveFile } from "../../src/author/archive.ts";
import { BUNDLE_FORMAT, type BundleInput } from "../../src/author/bundle.ts";
import { gitBlobSha, gitTreeSha, type TreeLeaf } from "../../src/author/git-object.ts";
import { HOMELAB_SMOKE } from "../../src/author/request.ts";
import { canonicalJson } from "../../src/contract/v1/index.ts";

export const COMMIT = "c".repeat(40);
const file = (path: string, text: string): ArchiveFile => ({ path, mode: "100644", content: Buffer.from(text) });
export const FILES = [file(".github/w.yaml", "w\n"), file("AGENTS.md", "규칙\n"), file("README.md", "hello\n"), file("docs/CLAUDE.md", "규칙\n")];
const leafOf = ({ path, mode, content }: ArchiveFile): TreeLeaf => ({ path, mode, blob: gitBlobSha(content) });
export const LEAVES = FILES.map(leafOf);
export const TREE = gitTreeSha(LEAVES);

// 경로와 새 글. null이면 지운 파일이다.
export type Edit = Readonly<Record<string, string | null>>;
// 봇이 확인 카드로 묻는 변경.
export const CARD: readonly (readonly [name: string, edit: Edit])[] = [
  ["고치기", { "AGENTS.md": "새 규칙\n" }],
  ["폴더 안", { "docs/CLAUDE.md": "새 규칙\n" }],
  ["대소문자", { "src/agents.MD": "새 규칙\n" }],
  ["지우기", { "AGENTS.md": null }],
  ["옮기기", { "AGENTS.md": null, "docs/rules.md": "규칙\n" }],
];
// 카드를 켜도 거절하는 변경. 뒤의 글자는 켰을 때와 껐을 때 처음 걸리는 목록의 글자다.
export const ALWAYS: readonly (readonly [name: string, edit: Edit, rule: string, offRule: string])[] = [
  ["CI", { ".github/w.yaml": "x\n" }, ".github", ".github"],
  ["카드 파일과 CI를 함께", { "AGENTS.md": "새 규칙\n", ".github/x": "x\n" }, ".github", ".github"],
  ["두 목록에 모두 걸리는 이름", { ".claude/CLAUDE.md": "x\n" }, ".claude", ".claude"],
  ["카드 파일 뒤에 오는 패키지 설정", { "AGENTS.md": "새 규칙\n", "src/.npmrc": "x\n" }, ".npmrc", "agents.md"],
];

export const inputOf = (edit: Edit, cardPaths?: boolean): BundleInput => ({
  repository: HOMELAB_SMOKE, base_commit: COMMIT, base: LEAVES, title: "docs: 규칙을 고친다", body: "왜\n",
  changes: Object.entries(edit).map(([path, text]) => ({ path, file: text === null ? null : { mode: "100644", content: Buffer.from(text) } })),
  ...(cardPaths === undefined ? {} : { cardPaths }),
});

export function handBundle(edit: Edit): { readonly bytes: Uint8Array; readonly result_tree: string; readonly paths: readonly string[] } {
  const after = new Map(LEAVES.map((leaf) => [leaf.path, leaf]));
  const paths = Object.keys(edit).toSorted((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  const entries = paths.map((path) => {
    const old = after.get(path);
    const text = edit[path]!;
    if (text === null) return after.delete(path), { change: "deleted", ...old! };
    const leaf = leafOf(file(path, text));
    after.set(path, leaf);
    return { change: old === undefined ? "added" : "modified", ...leaf, size: Buffer.byteLength(text) };
  });
  const result_tree = gitTreeSha([...after.values()]);
  const head = Buffer.from(canonicalJson({ format: BUNDLE_FORMAT, repository: HOMELAB_SMOKE, base_commit: COMMIT, base_tree: TREE, result_tree, title: "docs: 규칙을 고친다", body: "왜\n", entries }));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(head.length);
  return { bytes: new Uint8Array(Buffer.concat([length, head, ...paths.map((path) => Buffer.from(edit[path] ?? ""))])), result_tree, paths };
}
