// 리뷰 자료와 결과의 시험이 함께 쓰는 작은 변경과, 자료의 글만 보고 앞뒤를 다시 만드는 읽개. 읽개는 제품 코드를 쓰지 않는다.
import { createHash } from "node:crypto";
import type { ArchiveFile } from "../../src/author/archive.ts";
import { BUNDLE_FORMAT, buildBundle, type BundleHead, type FileMode, readBundle } from "../../src/author/bundle.ts";
import { gitBlobSha, gitTreeSha } from "../../src/author/git-object.ts";
import { canonicalJson } from "../../src/contract/v1/index.ts";
import { makeMaterial, type Material, type MaterialInput } from "../../src/reviewer/material.ts";

export const REPOSITORY = 42;
export const COMMIT = "c".repeat(40);
export const VERIFIED = "unit test";
export const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
export const encode = (value: unknown) => new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value));

type Content = string | Uint8Array;
export const file = (path: string, content: Content, mode: FileMode = "100644"): ArchiveFile => ({ path, mode, content: Buffer.from(content as string) });
export interface Change {
  readonly path: string;
  readonly to: Content | null;
  readonly mode?: FileMode;
}

export function inputOf(files: readonly ArchiveFile[], changes: readonly Change[], more: { title?: string; body?: string; request?: string; repository?: number } = {}): MaterialInput {
  const { repository = REPOSITORY } = more;
  const base = files.map(({ path, mode, content }) => ({ path, mode, blob: gitBlobSha(content) }));
  const built = buildBundle({
    repository, base_commit: COMMIT, base, title: more.title ?? "fix: 고친다", body: more.body ?? "왜 고치는지\n",
    changes: changes.map(({ path, to, mode }) => ({ path, file: to === null ? null : { mode: mode ?? "100644", content: Buffer.from(to as string) } })),
  }, []);
  if (!built.ok) throw new Error(`묶음: ${built.reason} ${built.path}`);
  return { repository, base_commit: COMMIT, base_tree: gitTreeSha(base), bundle_digest: sha256(built.bytes), request: more.request ?? "덧셈을 고쳐 줘", verified: VERIFIED, files, bundle: built.bytes };
}
// 내용은 그대로 두고 실행 비트만 바꾼 묶음을 손으로 짓는다. buildBundle은 이진 파일이면 거절하지만 읽는 쪽은 받는다.
export function flippedInput(files: readonly ArchiveFile[], paths: readonly string[]): MaterialInput {
  const base = files.map(({ path, mode, content }) => ({ path, mode, blob: gitBlobSha(content) }));
  const result = base.map((leaf) => (paths.includes(leaf.path) ? { ...leaf, mode: leaf.mode === "100644" ? "100755" : "100644" } as const : leaf));
  const entries = result.filter(({ path }) => paths.includes(path)).map((leaf) => ({ change: "mode_changed", ...leaf }));
  const base_tree = gitTreeSha(base);
  const head = Buffer.from(canonicalJson({ format: BUNDLE_FORMAT, repository: REPOSITORY, base_commit: COMMIT, base_tree, result_tree: gitTreeSha(result), title: "fix: 실행 비트", body: "왜\n", entries }));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(head.length);
  const bundle = new Uint8Array(Buffer.concat([length, head]));
  return { repository: REPOSITORY, base_commit: COMMIT, base_tree, bundle_digest: sha256(bundle), request: "실행 비트를 바꿔 줘", verified: VERIFIED, files, bundle };
}
export function materialOf(input: MaterialInput): Material {
  const made = makeMaterial(input, []);
  if (!made.ok) throw new Error(`자료: ${made.reason}`);
  return made.material;
}
export function headOf(bundle: Uint8Array): BundleHead {
  const read = readBundle(bundle, [], REPOSITORY);
  if (!read.ok) throw new Error(read.reason);
  return read.head;
}
export const textOf = (material: Material) => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(material.bytes);

// 자료의 머리부터 끝까지를 "=== 이름 ===" 줄로 나눈다.
export function sectionsOf(material: Material): Map<string, string[]> {
  const lines = textOf(material).split("\n");
  const sections = new Map<string, string[]>();
  let current: string[] = [];
  for (const line of lines.slice(lines.findIndex((text) => text.startsWith("=== 자료 시작 ")))) {
    const name = /^=== (.+) ===$/.exec(line)?.[1];
    if (name === undefined) current.push(line);
    else sections.set(name, (current = []));
  }
  return sections;
}
const written = (mark: string): string => (mark.startsWith("|") ? mark.slice(1) : (JSON.parse(mark) as string));
const NO_EOL = "\\ 끝 개행 없음";
export const quotedOf = (lines: readonly string[]) => lines.map((line, at) => (line === NO_EOL ? "" : written(line) + (lines[at + 1] === NO_EOL ? "" : "\n"))).join("");

// 파일 하나의 덩어리들을 기준 글에 얹는다. 지운 줄과 그대로인 줄이 기준과 다르면 던진다.
export function patched(before: string, section: readonly string[]): string {
  const old = before.split(/(?<=\n)/).filter((line) => line !== "");
  const out: string[] = [];
  let taken = 0;
  for (const [at, line] of section.entries()) {
    const row = /^(?: (?<same>\d+) (?<kept>\d+)|-(?<gone>\d+)|\+(?<fresh>\d+))(?<mark>[|"].*)$/.exec(line)?.groups;
    if (row === undefined) {
      if (!/^@@ old (없음|\d+-\d+) new (없음|\d+-\d+) @@$|^\\ 끝 개행 없음$|^빈 파일이다\.$|^$/.test(line)) throw new Error(`모르는 줄: ${line}`);
      continue;
    }
    const text = written(row.mark!) + (section[at + 1] === NO_EOL ? "" : "\n");
    const from = row.same ?? row.gone;
    if (from !== undefined) {
      while (taken < Number(from) - 1) out.push(old[taken++]!);
      if (taken !== Number(from) - 1 || old[taken++] !== text) throw new Error(`기준과 다른 줄: ${line}`);
    }
    if (row.gone !== undefined) continue;
    out.push(text);
    if (out.length !== Number(row.kept ?? row.fresh)) throw new Error(`새 번호가 틀린 줄: ${line}`);
  }
  return [...out, ...old.slice(taken)].join("");
}
