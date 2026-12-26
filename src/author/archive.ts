// 압축본(tar.gz)의 해석. GitHub가 커밋 하나로 내는 꼴(git archive)만 받고, 하나라도 어긋나면 통째로 거절한다. 디스크에 쓰지 않는다.
// 받는 꼴과 거절의 표는 source.md에 있다.
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import type { FileMode } from "./bundle.ts";
import { type PathProblem, type PlaceProblem, pathProblem, placeProblems } from "./paths.ts";

export interface ArchiveLimits {
  // 파일과 폴더의 수.
  readonly names: number;
  readonly fileBytes: number;
  // 푼 tar 전체. 머리와 채움까지 센다.
  readonly tarBytes: number;
  // 푼 크기 / 압축본 크기. 푼 크기가 RATIO_FREE_BYTES를 넘을 때만 본다.
  readonly ratio: number;
}
export const ARCHIVE_LIMITS: ArchiveLimits = { names: 5_000, fileBytes: 8 * 1024 * 1024, tarBytes: 64 * 1024 * 1024, ratio: 100 };
// 작은 저장소는 tar의 빈 채움 때문에 비율이 크다.
export const RATIO_FREE_BYTES = 1024 * 1024;

export interface ArchiveFile {
  readonly path: string;
  readonly mode: FileMode;
  // 푼 버퍼를 가리킨다.
  readonly content: Uint8Array;
}

export type ArchiveRejection =
  | "archive_unreadable" | "tar_too_large" | "ratio_too_high" | "too_many_names" | "file_too_large"
  | "header_invalid" | "tar_truncated" | "trailing_bytes"
  | "global_header_invalid" | "commit_mismatch" | "pax_unsupported"
  | "link" | "special_file" | "entry_unsupported" | "mode_unsupported"
  | "top_folder_invalid" | "duplicate_name" | "parent_missing"
  // 하위 모듈이거나, 안의 파일이 모두 export-ignore로 빠졌다. 압축본만으로는 가르지 못한다.
  | "empty_folder"
  | "path_not_utf8" | PathProblem | PlaceProblem;

// path에는 경로 규칙을 지난 이름만 싣는다.
export type ArchiveRead = { readonly ok: true; readonly files: readonly ArchiveFile[] } | { readonly ok: false; readonly reason: ArchiveRejection; readonly path: string | null };

class Refusal extends Error {
  constructor(readonly reason: ArchiveRejection, readonly path: string | null = null) {
    super(reason);
  }
}

export async function readArchive(archive: Uint8Array, commit: string, limits: ArchiveLimits = ARCHIVE_LIMITS): Promise<ArchiveRead> {
  try {
    return { ok: true, files: readTar(await unzip(archive, limits), commit, limits) };
  } catch (error) {
    if (error instanceof Refusal) return { ok: false, reason: error.reason, path: error.path };
    throw error;
  }
}

async function unzip(archive: Uint8Array, limits: ArchiveLimits): Promise<Buffer> {
  const byRatio = Math.max(archive.byteLength * limits.ratio, RATIO_FREE_BYTES);
  try {
    // 상한에서 풀기를 멈춘다. 다 푼 뒤에 재면 압축 폭탄이 이미 메모리를 쓴 다음이다.
    return await promisify(gunzip)(archive, { maxOutputLength: Math.min(limits.tarBytes, byRatio) });
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code === "ERR_BUFFER_TOO_LARGE") throw new Refusal(byRatio < limits.tarBytes ? "ratio_too_high" : "tar_too_large");
    if (typeof code === "string" && code.startsWith("Z_")) throw new Refusal("archive_unreadable");
    throw error;
  }
}

const BLOCK = 512;
const MODES: Readonly<Record<string, FileMode>> = { "0000664\0": "100644", "0000775\0": "100755" };

function readTar(tar: Buffer, commit: string, limits: ArchiveLimits): ArchiveFile[] {
  const files: ArchiveFile[] = [];
  const [names, folders, empty] = [new Set<string>(), new Set<string>(), new Set<string>()];
  let top: string | null = null;
  let longName: Buffer | null = null;
  let at = 0;
  for (let index = 0; ; index++) {
    if (at + BLOCK > tar.length) throw new Refusal("tar_truncated");
    const header = tar.subarray(at, at + BLOCK);
    if (isZero(header)) break;
    checkHeader(header);
    const size = octal(header, 124, 12);
    const type = String.fromCharCode(header[156]!);
    const data = tar.subarray(at + BLOCK, at + BLOCK + size);
    // 내용이 모자라면 at이 끝을 넘어 다음 차례의 첫 줄에서 걸린다.
    at += BLOCK + Math.ceil(size / BLOCK) * BLOCK;

    if ((index === 0) !== (type === "g")) throw new Refusal("global_header_invalid");
    if (type === "g") {
      checkGlobal(data, commit);
      continue;
    }
    if (type === "x") {
      if (longName !== null) throw new Refusal("pax_unsupported");
      longName = readLongName(data);
      continue;
    }
    if (type === "1" || type === "2") throw new Refusal("link");
    if (type === "3" || type === "4" || type === "6") throw new Refusal("special_file");
    if (type !== "0" && type !== "5") throw new Refusal("entry_unsupported");

    const isFolder = type === "5";
    const name = utf8(longName ?? headerName(header));
    longName = null;
    if (isFolder && (!name.endsWith("/") || size !== 0)) throw new Refusal("header_invalid");
    const full = isFolder ? name.slice(0, -1) : name;
    if (top === null) {
      if (!isFolder || pathProblem(full) !== null || full.includes("/")) throw new Refusal("top_folder_invalid");
      top = full;
      continue;
    }
    if (!full.startsWith(`${top}/`)) throw new Refusal("top_folder_invalid");
    if (names.size >= limits.names) throw new Refusal("too_many_names");
    const path = full.slice(top.length + 1);
    const problem = pathProblem(path);
    if (problem !== null) throw new Refusal(problem);
    if (names.has(path)) throw new Refusal("duplicate_name", path);
    names.add(path);
    // git은 폴더를 그 안의 것보다 먼저 적는다. 파일을 폴더로 쓰는 이름도 여기서 걸린다.
    const parent = path.slice(0, Math.max(path.lastIndexOf("/"), 0));
    if (parent !== "" && !folders.has(parent)) throw new Refusal("parent_missing", path);
    empty.delete(parent);
    if (isFolder) {
      for (const set of [folders, empty]) set.add(path);
      continue;
    }
    if (size > limits.fileBytes) throw new Refusal("file_too_large", path);
    const mode = MODES[header.toString("latin1", 100, 108)];
    if (mode === undefined) throw new Refusal("mode_unsupported", path);
    files.push({ path, mode, content: data });
  }
  if (top === null) throw new Refusal("top_folder_invalid");
  if (longName !== null) throw new Refusal("pax_unsupported");
  if (!isZero(tar.subarray(at))) throw new Refusal("trailing_bytes");
  // tar의 끝은 0 블록 둘이다. 하나뿐이면 뒤가 잘렸을 수 있다.
  if (tar.length - at < 2 * BLOCK) throw new Refusal("tar_truncated");
  for (const path of empty) throw new Refusal("empty_folder", path);
  // 빈 폴더가 없으므로 파일의 경로만 봐도 모든 폴더를 본다.
  const problemOf = placeProblems(files.map(({ path }) => path));
  for (const { path } of files) {
    const problem = problemOf(path);
    if (problem !== null) throw new Refusal(problem, path);
  }
  return files;
}

function isZero(bytes: Uint8Array): boolean {
  for (let at = 0; at < bytes.length; at++) if (bytes[at] !== 0) return false;
  return true;
}

function checkHeader(header: Buffer): void {
  let sum = 0;
  // 합의 칸(148~155)은 빈칸으로 치고 센다.
  for (let at = 0; at < BLOCK; at++) sum += at >= 148 && at < 156 ? 32 : header[at]!;
  if (octal(header, 148, 8) !== sum || header.toString("latin1", 257, 265) !== "ustar\x0000") throw new Refusal("header_invalid");
}

function octal(header: Buffer, from: number, length: number): number {
  const text = header.toString("latin1", from, from + length);
  if (!/^[0-7]+\0$/.test(text)) throw new Refusal("header_invalid");
  return Number.parseInt(text, 8);
}

function headerName(header: Buffer): Buffer {
  const [prefix, name] = [field(header, 345, 155), field(header, 0, 100)];
  return prefix.length === 0 ? name : Buffer.concat([prefix, Buffer.from("/"), name]);
}

function field(header: Buffer, from: number, length: number): Buffer {
  const bytes = header.subarray(from, from + length);
  const end = bytes.indexOf(0);
  return end < 0 ? bytes : bytes.subarray(0, end);
}

function utf8(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Refusal("path_not_utf8");
  }
}

// 전역 머리는 뒤의 모든 이름을 바꿀 수 있다. GitHub는 커밋만 적으므로 그 바이트만 받는다.
function checkGlobal(data: Buffer, commit: string): void {
  const found = /^52 comment=([0-9a-f]{40})\n$/.exec(data.toString("latin1"))?.[1];
  if (found === undefined) throw new Refusal("global_header_invalid");
  if (found !== commit) throw new Refusal("commit_mismatch");
}

// 파일 하나에 걸리는 머리. git은 이름이 길 때만 쓰고 path 하나를 적는다. 긴 링크의 linkpath도 여기서 걸린다.
function readLongName(data: Buffer): Buffer {
  const start = `${data.length} path=`;
  if (data.toString("latin1", 0, start.length) !== start || data.at(-1) !== 10) throw new Refusal("pax_unsupported");
  return data.subarray(start.length, -1);
}
