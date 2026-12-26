// 압축본의 해석: 진짜 git이 낸 압축본을 git과 같은 트리로 읽고, 그 꼴에서 벗어난 것은 까닭의 이름으로 거절한다.
import { expect, test } from "bun:test";
import { ARCHIVE_LIMITS, type ArchiveLimits, readArchive } from "../../src/author/archive.ts";
import { gitBlobSha } from "../../src/author/git-object.ts";
import { root } from "../files.ts";
import sample from "./fixtures/archive.json";
import { COMMIT, type Entry, file, folder, gz, pax, START, tarOf, TOP } from "./tar.ts";

const why = async (archive: Uint8Array, limits: Partial<ArchiveLimits> = {}) => {
  const read = await readArchive(archive, COMMIT, { ...ARCHIVE_LIMITS, ...limits });
  return read.ok ? "ok" : read.path === null ? read.reason : `${read.reason} ${read.path}`;
};
const of = (...entries: Entry[]) => gz([...START, ...entries]);

test("압축본: git archive가 낸 표본에서 git ls-tree와 같은 경로, mode, blob을 읽는다", async () => {
  const read = await readArchive(Buffer.from(sample.archive, "base64"), sample.commit);
  if (!read.ok) throw new Error(read.reason);
  const leaves = read.files.map(({ path, mode, content }) => ({ path, mode, blob: gitBlobSha(content) }));
  const byPath = (a: { path: string }, b: { path: string }) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path));
  expect(leaves.sort(byPath)).toEqual(sample.leaves.sort(byPath) as typeof leaves);
});

test("압축본: 손으로 지은 GitHub 꼴을 받는다. 아래 거절의 대조군이다", async () => {
  const name = `${TOP}/d/${"n".repeat(120)}`;
  const read = await readArchive(of(folder("d"), file("d/run", "a", { mode: "0000775" }), pax("x", ["path", name]), file("ignored", "long"), { name: "p", prefix: `${TOP}/d`, data: "" }), COMMIT);
  expect(read).toEqual({
    ok: true,
    files: [
      { path: "d/run", mode: "100755", content: Buffer.from("a") },
      { path: `d/${"n".repeat(120)}`, mode: "100644", content: Buffer.from("long") },
      { path: "d/p", mode: "100644", content: Buffer.from("") },
    ],
  });
});

const GLOBAL = START[0]!;
const ROOT = START[1]!;
const REFUSED: readonly (readonly [string, () => Uint8Array, string])[] = [
  ["심볼릭 링크", () => of(file("l", "", { type: "2" })), "link"],
  ["긴 심볼릭 링크", () => of(pax("x", ["linkpath", "y".repeat(120)]), file("l", "", { type: "2" })), "pax_unsupported"],
  ["하드 링크", () => of(file("l", "", { type: "1" })), "link"],
  ["글자 장치", () => of(file("l", "", { type: "3" })), "special_file"], ["블록 장치", () => of(file("l", "", { type: "4" })), "special_file"], ["FIFO", () => of(file("l", "", { type: "6" })), "special_file"],
  ["GNU 긴 이름", () => of(file("l", "", { type: "L" })), "entry_unsupported"],
  ["하위 모듈이나 빈 폴더", () => of(folder("a"), folder("a/sub"), file("b")), "empty_folder a/sub"],
  ["이름을 바꾸는 전역 머리", () => gz([pax("g", ["comment", COMMIT], ["path", "evil"]), ROOT, file("a")]), "global_header_invalid"], ["둘째 전역 머리", () => of(pax("g", ["path", "evil"]), file("a")), "global_header_invalid"],
  ["전역 머리가 없음", () => gz([ROOT, file("a")]), "global_header_invalid"],
  ["다른 커밋", () => gz([pax("g", ["comment", "d".repeat(40)]), ROOT, file("a")]), "commit_mismatch"],
  ["같은 전역 머리가 둘", () => of(GLOBAL, file("a")), "global_header_invalid"],
  ["크기를 바꾸는 머리", () => of(pax("x", ["size", "1"]), file("a")), "pax_unsupported"],
  ["이름 뒤에 다른 칸이 붙은 머리", () => of(pax("x", ["path", `${TOP}/b`], ["size", "1"]), file("a")), "pax_unsupported"],
  ["걸릴 파일이 없는 머리", () => of(file("a"), pax("x", ["path", `${TOP}/b`])), "pax_unsupported"],
  ["줄바꿈으로 끝나지 않는 머리", () => of({ name: "pax", type: "x", data: `18 path=${TOP}/bX` }, file("a")), "pax_unsupported"],
  ["머리가 둘", () => of(pax("x", ["path", `${TOP}/b`]), pax("x", ["path", `${TOP}/c`]), file("a")), "pax_unsupported"],
  ["맨 위 폴더가 둘", () => of(file("a"), { name: "other/", type: "5" }), "top_folder_invalid"],
  ["이름의 앞만 같은 맨 위 폴더", () => of({ name: `${TOP}x/a`, data: "" }), "top_folder_invalid"],
  ["BOM으로 시작하는 이름", () => of({ name: `\ufeff${TOP}/a` }), "top_folder_invalid"],
  ["맨 위가 ..", () => gz([GLOBAL, { name: "../", type: "5" }]), "top_folder_invalid"], ["맨 위가 두 겹", () => gz([GLOBAL, { name: "a/b/", type: "5" }]), "top_folder_invalid"],
  ["맨 위가 파일", () => gz([GLOBAL, { name: "a" }]), "top_folder_invalid"], ["맨 위 폴더가 없음", () => gz([GLOBAL]), "top_folder_invalid"],
  ["같은 파일이 둘", () => of(file("a"), file("a")), "duplicate_name a"], ["같은 폴더가 둘", () => of(folder("a"), file("a/x"), folder("a")), "duplicate_name a"], ["파일과 폴더가 같은 이름", () => of(file("a"), folder("a")), "duplicate_name a"],
  ["파일 아래의 파일", () => of(file("a"), file("a/b")), "parent_missing a/b"],
  ["대소문자만 다른 폴더", () => of(folder("Docs"), folder("docs"), file("Docs/a"), file("docs/b")), "path_collision Docs/a"],
  ["밖으로 나가는 이름", () => of(file("../a")), "path_invalid"], ["절대 경로", () => of(pax("x", ["path", "/etc/a"]), file("a")), "top_folder_invalid"],
  [".git", () => of(folder(".git"), file(".git/config")), "path_git_alias"], ["윈도우 장치 이름", () => of(file("nul.txt")), "path_windows"],
  ["보이지 않는 글자", () => of(file("\u200ba")), "path_noncanonical"], ["UTF-8이 아닌 이름", () => of({ name: Buffer.concat([Buffer.from(`${TOP}/`), Buffer.of(0xff)]) }), "path_not_utf8"],
  ["setuid", () => of(file("a", "", { mode: "0004775" })), "mode_unsupported a"], ["NUL로 끝나지 않는 mode", () => of(file("a", "", { mode: "00006640" })), "mode_unsupported a"],
  ["합이 틀린 머리", () => of(file("a", "", { checksum: 1 })), "header_invalid"], ["ustar가 아닌 머리", () => of(file("a", "", { magic: "ustar  \0" })), "header_invalid"],
  ["8진수가 아닌 크기", () => of(file("a", "", { size: "0000000000z" })), "header_invalid"], ["빗금 없이 끝나는 폴더", () => of(folder("ab"), file("ab/x"), file("a", "", { type: "5" })), "header_invalid"], ["크기가 있는 폴더", () => of({ ...folder("a"), data: "x" }), "header_invalid"],
  ["적힌 크기보다 짧음", () => of(file("a", "x", { size: "00000100000" })), "tar_truncated"],
  ["끝 표시가 없음", () => gz([...START, file("a")], Buffer.alloc(0)), "tar_truncated"], ["끝 표시가 한 블록뿐", () => gz([...START, file("a")], Buffer.alloc(512)), "tar_truncated"],
  ["끝 뒤에 남는 바이트", () => gz([...START, file("a")], Buffer.from(`${"\0".repeat(1024)}x`)), "trailing_bytes"],
  ["gzip이 아님", () => tarOf(START), "archive_unreadable"], ["중간에 끊긴 gzip", () => of(file("a")).subarray(0, 60), "archive_unreadable"], ["빈 응답", () => new Uint8Array(), "archive_unreadable"],
];
test.each(REFUSED)("압축본: %s은(는) 거절한다", async (_, archive, expected) => {
  expect(await why(archive())).toBe(expected);
});

test("압축본: 상한은 꼭 맞으면 받고 하나 넘으면 까닭을 갈라 거절한다", async () => {
  const names = of(folder("a"), file("a/1"), file("a/2"));
  expect([await why(names, { names: 3 }), await why(names, { names: 2 })]).toEqual(["ok", "too_many_names"]);
  const big = of(file("a", "12345"));
  expect([await why(big, { fileBytes: 5 }), await why(big, { fileBytes: 4 })]).toEqual(["ok", "file_too_large a"]);
  const tarBytes = tarOf([...START, file("a", "12345")]).length;
  expect([await why(big, { tarBytes }), await why(big, { tarBytes: tarBytes - 1 })]).toEqual(["ok", "tar_too_large"]);
});

test("압축본: 많이 눌린 것은 1MiB까지 받고, 넘으면 비율로 거절한다. 크기가 커도 비율이 낮으면 받는다", async () => {
  const zeros = (bytes: number) => of(file("a", new Uint8Array(bytes)));
  expect(await why(zeros(900_000))).toBe("ok");
  expect(await why(zeros(3_000_000))).toBe("ratio_too_high");
  expect(await why(of(file("a", crypto.getRandomValues(new Uint8Array(65_536))), ...Array.from({ length: 40 }, (_, at) => file(`b${at}`, new Uint8Array(65_536)))))).toBe("ok");
});

test("압축본: 압축 폭탄은 상한까지만 푼다", () => {
  const child = Bun.spawnSync([process.execPath, "test/author/bomb.ts"], { cwd: root, stdin: Bun.gzipSync(new Uint8Array(512 * 1024 * 1024)) });
  expect([child.exitCode, child.stderr.toString()]).toEqual([0, ""]);
  const { reason, grownMiB } = JSON.parse(child.stdout.toString()) as { reason: string; grownMiB: number };
  expect(reason).toBe("ratio_too_high");
  // 상한은 64MiB다. 끝까지 풀면 512MiB를 넘는다.
  expect(grownMiB).toBeLessThan(256);
});
