// 변경 묶음: 저장소 하나에서 바뀐 파일과 PR의 제목·본문을 담은 바이트 하나. 바이트의 모양과 거절의 표는 bundle.md에 있다.
//
// 작성 컨테이너가 짓고 감독과 현관(homelab-bot)이 읽는다. 읽는 쪽은 바이트를 믿지 않는다. 짓는 쪽도 자기가 만든 머리와 내용을 읽는 쪽과
// 같은 함수(parseHead, readContents, applyEntries)로 검사하므로, 지어진 묶음은 언제나 읽힌다.
import { canonicalJson } from "../contract/v1/index.ts";
import { limits as candidate } from "../contract/v2/index.ts";
import { GIT_SHA, gitBlobSha, gitTreeSha, TreeError, type TreeLeaf } from "./git-object.ts";
import { foldPath, type PathProblem, type PlaceProblem, pathProblem, placeProblems, protectedPaths } from "./paths.ts";
import common from "./protected-paths.json";

export const BUNDLE_FORMAT = "olive-change-bundle/v1";
export const LENGTH_BYTES = 4;
// 묶음은 현관이 받는 후보 하나로 나간다.
export const BUNDLE_MAX_BYTES = candidate.CANDIDATE_MAX_BYTES;
// 봇이 받는 값과 같다(homelab-bot의 src/change-contracts.ts ARTIFACT_LIMITS, PublicMetadataSchema). 글자 수는 UTF-16 단위다.
export const CHANGED_FILES_MAX = 256;
export const TITLE_MAX_CHARS = 256;
export const BODY_MAX_CHARS = 16_000;

export type FileMode = "100644" | "100755";
// added·modified는 새 파일의 mode와 blob이고 내용이 따라온다. mode_changed는 새 mode와 그대로인 blob, deleted는 지운 파일의 mode와 blob이다.
export type BundleEntry =
  | { readonly change: "added" | "modified"; readonly path: string; readonly mode: FileMode; readonly blob: string; readonly size: number }
  | { readonly change: "deleted" | "mode_changed"; readonly path: string; readonly mode: FileMode; readonly blob: string };

export interface BundleHead {
  readonly format: typeof BUNDLE_FORMAT;
  // 대상 저장소. GitHub의 숫자 ID이고 봇의 repoId와 같은 값이다.
  readonly repository: number;
  readonly base_commit: string;
  readonly base_tree: string;
  readonly result_tree: string;
  readonly title: string;
  readonly body: string;
  readonly entries: readonly BundleEntry[];
}
export interface Bundle {
  readonly head: BundleHead;
  // added·modified인 경로마다 하나.
  readonly contents: ReadonlyMap<string, Uint8Array>;
}

export type BundleRejection =
  // 부른 쪽이 준 보호 경로 목록이 틀렸다. 묶음은 보지 않았다.
  | "protected_rule_invalid"
  | "bundle_too_large" | "bundle_truncated" | "trailing_bytes"
  | "head_unreadable" | "head_not_canonical" | "format_unknown" | "head_shape" | "repository_mismatch" | "title_invalid" | "body_invalid"
  | "no_changes" | "too_many_changes" | "entry_shape" | "entry_mode" | "entry_order" | "entry_duplicate"
  | PathProblem | PlaceProblem | "protected_path"
  | "content_mismatch" | "content_binary"
  // 기준 트리를 아는 쪽만 낸다.
  | "base_tree_mismatch" | "base_special_mode" | "base_entry_mismatch" | "result_tree_mismatch";

// path는 경로 규칙을 지난 이름일 때만 있다. 규칙에 걸린 이름은 보이지 않는 글자나 제어 글자를 품을 수 있어 돌려주지 않는다.
// 비밀 검사는 하지 않은 이름이다. 밖으로 낼 때는 path 대신 file과 rule을 쓴다.
export type Rejected = {
  readonly ok: false;
  readonly reason: BundleRejection;
  readonly path: string | null;
  // 묶음의 entries에서 몇 번째인지. 1부터 센다.
  readonly file: number | null;
  // protected_path일 때 걸린 보호 목록의 글자. 묶음에서 온 글이 아니다.
  readonly rule: string | null;
};

class Refusal extends Error {
  readonly path: string | null;
  readonly file: number | null;
  // at은 entries에서의 자리이고 0부터 센다.
  constructor(readonly reason: BundleRejection, path: string | null = null, at: number | null = null, readonly rule: string | null = null) {
    super(reason);
    this.path = path !== null && pathProblem(path) === null ? path : null;
    this.file = at === null ? null : at + 1;
  }
}

function settle<T extends object>(run: () => T): ({ readonly ok: true } & T) | Rejected {
  try {
    return { ok: true, ...run() };
  } catch (error) {
    if (error instanceof Refusal) return { ok: false, reason: error.reason, path: error.path, file: error.file, rule: error.rule };
    throw error;
  }
}

// ---- 읽기 ----

// 믿지 않는 바이트를 읽는다. 기준 트리와의 대조는 하지 않으므로, 트리를 아는 쪽은 applyBundle까지 불러야 한다.
// 공통 보호 경로는 늘 보고, protect는 대상 저장소에만 더하는 보호 경로다. repository는 부른 쪽이 기대하는 저장소의 ID다.
// cardPaths면 봇이 확인 카드로 물을 보호 경로는 거절하지 않는다(paths.ts).
export function readBundle(bytes: Uint8Array, protect: readonly string[], repository: number, cardPaths = false): ({ readonly ok: true } & Bundle) | Rejected {
  return settle(() => {
    const isProtected = protectedOrRefuse(protect, cardPaths);
    if (bytes.byteLength > BUNDLE_MAX_BYTES) throw new Refusal("bundle_too_large");
    const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (buffer.length < LENGTH_BYTES) throw new Refusal("bundle_truncated");
    const headEnd = LENGTH_BYTES + buffer.readUInt32BE(0);
    if (headEnd > buffer.length) throw new Refusal("bundle_truncated");
    const head = parseHead(decodeHead(buffer.subarray(LENGTH_BYTES, headEnd)));
    if (head.repository !== repository) throw new Refusal("repository_mismatch");
    // 자리의 충돌은 경로의 칸마다 기억을 쓰므로, 길이와 내용이 맞는 묶음에서만 본다.
    const contents = readContents(head, buffer.subarray(headEnd));
    refuseProtected(head, protect, isProtected);
    refuseBaseConflicts(head.entries);
    refuseClashes(head.entries, head.entries.filter(({ change }) => change !== "deleted").map(({ path }) => path));
    return { head, contents };
  });
}

function decodeHead(bytes: Buffer): unknown {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch {
    throw new Refusal("head_unreadable");
  }
  // 같은 키 두 번, 다른 이스케이프, 빈칸, 칸의 순서가 모두 여기서 걸린다. 같은 뜻의 머리는 바이트가 하나뿐이다.
  let canonical: string | null = null;
  try {
    canonical = canonicalJson(value);
  } catch {}
  if (canonical === null || !bytes.equals(Buffer.from(canonical))) throw new Refusal("head_not_canonical");
  return value;
}

type Fields = Readonly<Record<string, unknown>>;
const isFields = (value: unknown): value is Fields => typeof value === "object" && value !== null && !Array.isArray(value);
const hasExactly = (fields: Fields, names: readonly string[]) => Object.keys(fields).length === names.length && names.every((name) => Object.hasOwn(fields, name));
const isSha = (value: unknown): value is string => typeof value === "string" && GIT_SHA.test(value);
const isText = (value: unknown, max: number, allowed: RegExp): value is string => typeof value === "string" && value.length >= 1 && value.length <= max && value.isWellFormed() && allowed.test(value);

function parseHead(value: unknown): BundleHead {
  if (!isFields(value)) throw new Refusal("head_shape");
  if (typeof value.format === "string" && value.format !== BUNDLE_FORMAT) throw new Refusal("format_unknown");
  const { format, repository, base_commit, base_tree, result_tree, title, body, entries } = value;
  if (!hasExactly(value, ["format", "repository", "base_commit", "base_tree", "result_tree", "title", "body", "entries"]) || format !== BUNDLE_FORMAT) throw new Refusal("head_shape");
  if (typeof repository !== "number" || !Number.isSafeInteger(repository) || repository < 1) throw new Refusal("head_shape");
  if (!isSha(base_commit) || !isSha(base_tree) || !isSha(result_tree) || !Array.isArray(entries)) throw new Refusal("head_shape");
  if (!isText(title, TITLE_MAX_CHARS, /^\P{Cc}+$/u)) throw new Refusal("title_invalid");
  if (!isText(body, BODY_MAX_CHARS, /^[\P{Cc}\n\t]+$/u)) throw new Refusal("body_invalid");
  if (entries.length === 0) throw new Refusal("no_changes");
  if (entries.length > CHANGED_FILES_MAX) throw new Refusal("too_many_changes");
  return { format, repository, base_commit, base_tree, result_tree, title, body, entries: parseEntries(entries) };
}

function parseEntries(values: readonly unknown[]): BundleEntry[] {
  const entries = values.map(parseEntry);
  for (const [at, { path }] of entries.entries()) {
    const order = at === 0 ? -1 : comparePaths(entries[at - 1]!.path, path);
    if (order >= 0) throw new Refusal(order === 0 ? "entry_duplicate" : "entry_order", path, at);
  }
  return entries;
}

function parseEntry(value: unknown, at: number): BundleEntry {
  if (!isFields(value)) throw new Refusal("entry_shape", null, at);
  const { change, path, mode, blob, size } = value;
  if (typeof path !== "string" || typeof mode !== "string" || !isSha(blob)) throw new Refusal("entry_shape", null, at);
  const problem = pathProblem(path);
  if (problem !== null) throw new Refusal(problem, null, at);
  if (mode !== "100644" && mode !== "100755") throw new Refusal("entry_mode", path, at);
  if ((change === "deleted" || change === "mode_changed") && hasExactly(value, ["change", "path", "mode", "blob"])) return { change, path, mode, blob };
  if ((change === "added" || change === "modified") && hasExactly(value, ["change", "path", "mode", "blob", "size"]) && Number.isSafeInteger(size) && (size as number) >= 0) {
    return { change, path, mode, blob, size: size as number };
  }
  throw new Refusal("entry_shape", path, at);
}

const comparePaths = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));

// 기준에 함께 있을 수 없는 파일들을 지우거나 고쳤다고 적은 목록을 거절한다. 접지 않고 견준다: 접으면 같아지는 이름은 기준에 함께 있을 수 있고 지워서 고친다.
function refuseBaseConflicts(entries: readonly BundleEntry[]): void {
  const inBase = new Map(entries.flatMap(({ change, path }, at) => (change === "added" ? [] : [[path, at]])));
  for (const path of inBase.keys()) {
    for (let at = path.indexOf("/"); at !== -1; at = path.indexOf("/", at + 1)) if (inBase.has(path.slice(0, at))) throw new Refusal("file_directory_conflict", path.slice(0, at), inBase.get(path.slice(0, at)));
  }
}

// 결과 트리에서 부딪히는 자리. 지운 파일은 결과에 없어, 파일을 지우고 그 자리에 폴더를 두는 변경은 부딪히지 않는다.
function refuseClashes(entries: readonly BundleEntry[], resultPaths: Iterable<string>): void {
  const problemOf = placeProblems(resultPaths);
  for (const [at, { change, path }] of entries.entries()) {
    const problem = change === "deleted" ? null : problemOf(path);
    if (problem !== null) throw new Refusal(problem, path, at);
  }
}

function protectedOrRefuse(protect: readonly string[], cardPaths: boolean): (path: string) => boolean {
  const isProtected = protectedPaths(protect, cardPaths);
  if (isProtected === null) throw new Refusal("protected_rule_invalid");
  return isProtected;
}

function refuseProtected({ entries }: BundleHead, protect: readonly string[], isProtected: (path: string) => boolean): void {
  for (const [at, { path }] of entries.entries()) if (isProtected(path)) throw new Refusal("protected_path", path, at, ruleOf(path, protect));
}

// 걸린 보호 목록의 글자. 막을지는 protectedPaths가 정하고 여기서는 알릴 글만 찾는다. 경로에서 잘라 내지 않는다: 이름에 든 비밀이 섞인다.
function ruleOf(path: string, protect: readonly string[]): string | null {
  const names = foldPath(path).split("/");
  const file = names.at(-1)!;
  return common.folders.find((name) => names.includes(name)) ?? [...common.files, ...common.card_files].find((name) => name === file)
    ?? common.file_patterns.find((pattern) => new RegExp(pattern).test(file)) ?? protect.find((rule) => protectedPaths([rule])?.(path)) ?? null;
}

function readContents(head: BundleHead, content: Buffer): Map<string, Uint8Array> {
  const contents = new Map<string, Uint8Array>();
  let from = 0;
  for (const [at, entry] of head.entries.entries()) {
    if (!("size" in entry)) continue;
    const to = from + entry.size;
    if (to > content.length) throw new Refusal("bundle_truncated", entry.path, at);
    contents.set(entry.path, content.subarray(from, to));
    from = to;
  }
  if (from !== content.length) throw new Refusal("trailing_bytes");
  for (const [at, { path, blob }] of head.entries.entries()) {
    const bytes = contents.get(path);
    if (bytes === undefined) continue;
    if (gitBlobSha(bytes) !== blob) throw new Refusal("content_mismatch", path, at);
    if (!isTextFile(bytes)) throw new Refusal("content_binary", path, at);
  }
  return contents;
}

// 사람과 리뷰가 글로 읽을 수 있는 변경만 받는다.
function isTextFile(bytes: Uint8Array): boolean {
  if (bytes.includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

// ---- 기준 트리와 대조 ----

// 기준 트리의 잎 전부에 묶음을 얹어 결과 트리의 잎을 돌려준다. 잎이 하나라도 빠지거나 다르면 base_tree_mismatch다.
export function applyBundle(bundle: Bundle, base: readonly TreeLeaf[]): { readonly ok: true; readonly leaves: readonly TreeLeaf[] } | Rejected {
  return settle(() => {
    if (baseTreeOf(base) !== bundle.head.base_tree) throw new Refusal("base_tree_mismatch");
    const { leaves, tree } = applyEntries(bundle.head.entries, base);
    if (tree !== bundle.head.result_tree) throw new Refusal("result_tree_mismatch");
    return { leaves };
  });
}

function baseTreeOf(base: readonly TreeLeaf[]): string {
  // 바뀌지 않은 심볼릭 링크도 검증 단계가 원본 밖을 읽는 길이 된다. 그런 저장소는 통째로 받지 않는다.
  for (const { path, mode } of base) if (mode !== "100644" && mode !== "100755") throw new Refusal("base_special_mode", path);
  try {
    return gitTreeSha(base);
  } catch (error) {
    if (error instanceof TreeError) throw new Refusal("base_tree_mismatch");
    throw error;
  }
}

function applyEntries(entries: readonly BundleEntry[], base: readonly TreeLeaf[]): { leaves: TreeLeaf[]; tree: string } {
  const files = new Map(base.map((leaf) => [leaf.path, leaf]));
  for (const [at, { change, path, mode, blob }] of entries.entries()) {
    const old = files.get(path);
    const fits =
      change === "added" ? old === undefined
      : change === "modified" ? old !== undefined && old.blob !== blob
      : change === "deleted" ? old !== undefined && old.blob === blob && old.mode === mode
      : old !== undefined && old.blob === blob && old.mode !== mode;
    if (!fits) throw new Refusal("base_entry_mismatch", path, at);
    if (change === "deleted") files.delete(path);
    else files.set(path, { path, mode, blob });
  }
  refuseClashes(entries, files.keys());
  const leaves = [...files.values()];
  return { leaves, tree: gitTreeSha(leaves) };
}

// ---- 짓기 ----

export interface BundleInput {
  readonly repository: number;
  readonly base_commit: string;
  // 기준 트리의 잎 전부.
  readonly base: readonly TreeLeaf[];
  // file이 null이면 지운 파일이다. 기준과 같은 파일은 묶음에 넣지 않는다.
  readonly changes: readonly { readonly path: string; readonly file: { readonly mode: FileMode; readonly content: Uint8Array } | null }[];
  readonly title: string;
  readonly body: string;
  // readBundle의 cardPaths와 같다. 없으면 거절한다.
  readonly cardPaths?: boolean;
}

export function buildBundle(input: BundleInput, protect: readonly string[]): { readonly ok: true; readonly bytes: Uint8Array } | Rejected {
  return settle(() => {
    const isProtected = protectedOrRefuse(protect, input.cardPaths === true);
    const base_tree = baseTreeOf(input.base);
    const old = new Map(input.base.map((leaf) => [leaf.path, leaf]));
    const changes = input.changes.toSorted((a, b) => comparePaths(a.path, b.path));
    const entries: unknown[] = [];
    const content: Uint8Array[] = [];
    for (const [at, { path, file }] of changes.entries()) {
      // 기준과 같은 쪽이 아래에서 빠지면 parseHead는 둘이었던 것을 모른다.
      if (at > 0 && changes[at - 1]!.path === path) throw new Refusal("entry_duplicate", path);
      const before = old.get(path);
      if (file === null) {
        if (before === undefined) throw new Refusal("base_entry_mismatch", path);
        entries.push({ change: "deleted", path, mode: before.mode, blob: before.blob });
        continue;
      }
      const { mode } = file;
      const blob = gitBlobSha(file.content);
      if (before?.blob !== blob) {
        entries.push({ change: before === undefined ? "added" : "modified", path, mode, blob, size: file.content.byteLength });
        content.push(file.content);
      } else if (before.mode !== mode) {
        // 실행 비트만 바뀐 파일의 바이트는 묶음에 없어 읽는 쪽이 보지 못한다.
        if (!isTextFile(file.content)) throw new Refusal("content_binary", path);
        entries.push({ change: "mode_changed", path, mode, blob });
      }
    }
    // 결과 트리는 경로를 검사한 뒤에야 셀 수 있어, 그때까지 기준 트리를 자리에 둔다.
    const draft = parseHead({ format: BUNDLE_FORMAT, repository: input.repository, base_commit: input.base_commit, base_tree, result_tree: base_tree, title: input.title, body: input.body, entries });
    refuseProtected(draft, protect, isProtected);
    const head = Buffer.from(canonicalJson({ ...draft, result_tree: applyEntries(draft.entries, input.base).tree }));
    const length = Buffer.alloc(LENGTH_BYTES);
    length.writeUInt32BE(head.length);
    if (content.reduce((sum, { byteLength }) => sum + byteLength, LENGTH_BYTES + head.length) > BUNDLE_MAX_BYTES) throw new Refusal("bundle_too_large");
    const bytes = Buffer.concat([length, head, ...content]);
    readContents(draft, bytes.subarray(LENGTH_BYTES + head.length));
    return { bytes };
  });
}
