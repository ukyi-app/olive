// 변경 묶음의 짓기와 읽기. 고정 표본(fixtures/bundles.json)의 바이트와 SHA는 제품 코드가 아니라 다른 구현과 진짜 git이 냈다.
import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyBundle, buildBundle, BUNDLE_MAX_BYTES, type BundleHead, type BundleInput, type FileMode, readBundle } from "../../src/author/bundle.ts";
import { gitBlobSha, gitTreeSha, TreeError, type TreeLeaf } from "../../src/author/git-object.ts";
import { canonicalJson } from "../../src/contract/v1/index.ts";
import common from "../../src/author/protected-paths.json";
import { readText } from "../files.ts";
import { ALWAYS, CARD, handBundle, inputOf } from "./card-cases.ts";
import { HOMELAB_SMOKE } from "../../src/author/request.ts";

interface Sample {
  name: string;
  bytes_b64: string;
  sha256: string;
  expect: string;
  repository: number;
  base_tree: string;
  result_tree: string;
  title: string;
  body: string;
  changes: { path: string; file: { mode: FileMode; text: string } | null }[];
  contents: [path: string, text: string][];
}
const FIXTURE = JSON.parse(await readText("test/author/fixtures/bundles.json")) as {
  repository: number;
  base: TreeLeaf[];
  samples: Sample[];
  git: { blobs: { text: string; blob: string }[]; trees: { name: string; leaves: TreeLeaf[]; tree: string }[] };
};
const BOT = JSON.parse(await readText("test/author/fixtures/bot-verdicts.json")) as { blobs: { text: string; blob: string }[]; trees: { name: string; tree: string }[] };

const REPOSITORY = FIXTURE.repository;
const text = (value: string) => Buffer.from(value);
const leaf = (path: string, content = "x\n", mode = "100644"): TreeLeaf => ({ path, mode, blob: gitBlobSha(text(content)) });
const file = (path: string, content = "새 글\n", mode: FileMode = "100644") => ({ path, file: { mode, content: text(content) } });
const gone = (path: string) => ({ path, file: null });
const BASE = [leaf("README.md"), leaf("src/a.ts"), leaf("src/b.ts"), leaf("run", "#!/bin/sh\n", "100755")];
const input = (changes: BundleInput["changes"], over: Partial<BundleInput> = {}): BundleInput => ({ repository: REPOSITORY, base_commit: "c".repeat(40), base: BASE, changes, title: "fix: 고친다", body: "## Summary\n끝", ...over });

const built = (changes: BundleInput["changes"], over: Partial<BundleInput> = {}): Uint8Array => {
  const result = buildBundle(input(changes, over), []);
  if (!result.ok) throw new Error(`짓지 못했다: ${result.reason} ${result.path}`);
  return result.bytes;
};
const buildFault = (changes: BundleInput["changes"], over: Partial<BundleInput> = {}, protect: string[] = []) => {
  const result = buildBundle(input(changes, over), protect);
  return result.ok ? "ok" : [result.reason, result.path];
};
const readFault = (bytes: Uint8Array, protect: string[] = []) => {
  const result = readBundle(bytes, protect, REPOSITORY);
  return result.ok ? "ok" : [result.reason, result.path];
};
const pack = (head: string | Uint8Array, content: Uint8Array = Buffer.alloc(0)): Buffer => {
  const bytes = Buffer.from(head as string);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes, content]);
};
const parts = (bytes: Uint8Array) => {
  const buffer = Buffer.from(bytes);
  const end = 4 + buffer.readUInt32BE(0);
  return { head: JSON.parse(buffer.subarray(4, end).toString()) as BundleHead, content: buffer.subarray(end) };
};
// 올바른 묶음의 머리나 내용을 바꿔 다시 싼다. 짓는 쪽의 검사를 지나지 않은 바이트다.
const GOOD = built([file("src/a.ts", "하나\n"), file("src/c.ts", "둘\n"), gone("src/b.ts")]);
const forged = (change: (head: any) => unknown, content = parts(GOOD).content) => {
  const { head } = parts(GOOD);
  return pack(canonicalJson(change(head) ?? head), content);
};
const forgedEntry = (over: object) => forged((head) => ({ ...head, entries: [{ ...head.entries[0], ...over }, ...head.entries.slice(1)] }));

test("고정 표본: 같은 입력으로 같은 바이트를 짓고, 읽어서 기준에 얹으면 git이 낸 결과 트리다", () => {
  const good = FIXTURE.samples.filter((sample) => sample.expect === "ok");
  expect(good.length).toBeGreaterThan(0);
  for (const { name, bytes_b64, sha256, repository, base_tree, result_tree, title, body, changes, contents } of good) {
    const bytes = Buffer.from(bytes_b64, "base64");
    expect([name, createHash("sha256").update(bytes).digest("hex")]).toEqual([name, sha256]);
    const result = buildBundle({ repository, base_commit: "c0".repeat(20), base: FIXTURE.base, title, body, changes: changes.map(({ path, file }) => ({ path, file: file && { mode: file.mode, content: text(file.text) } })) }, []);
    expect([name, result.ok && Buffer.from(result.bytes).toString("base64")]).toEqual([name, bytes_b64]);
    const bundle = readBundle(bytes, [], repository);
    if (!bundle.ok) throw new Error(`${name}: ${bundle.reason}`);
    expect([bundle.head.repository, bundle.head.title, bundle.head.body, bundle.head.base_tree, bundle.head.result_tree]).toEqual([repository, title, body, base_tree, result_tree]);
    expect([name, [...bundle.contents].map(([path, content]) => [path, Buffer.from(content).toString()])]).toEqual([name, contents]);
    const applied = applyBundle(bundle, FIXTURE.base);
    expect([name, applied.ok && gitTreeSha(applied.leaves)]).toEqual([name, result_tree]);
  }
});

test("고정 표본: 거절해야 하는 바이트는 적힌 까닭으로 거절한다", () => {
  expect(new Set(FIXTURE.samples.map(({ sha256 }) => sha256)).size).toBe(FIXTURE.samples.length - 1); // "기대한 저장소가 아님"만 받는 표본과 같은 바이트다.
  const refused = FIXTURE.samples.filter((sample) => sample.expect !== "ok");
  expect(refused.length).toBeGreaterThan(0);
  for (const { name, bytes_b64, expect: reason } of refused) expect([name, readBundle(Buffer.from(bytes_b64, "base64"), [], REPOSITORY)]).toEqual([name, expect.objectContaining({ ok: false, reason })]);
});

// 이미지 빌드의 시험 단계에는 git이 없어 적어 둔 값과 대조한다. git이 있는 곳에서는 적어 둔 값이 지금의 git과 같은지도 본다.
test("blob과 트리의 식별자는 진짜 git, 봇과 같다", () => {
  const { blobs, trees } = FIXTURE.git;
  expect(blobs.map(({ text: value }) => gitBlobSha(text(value)))).toEqual(blobs.map(({ blob }) => blob));
  expect(trees.map(({ leaves }) => gitTreeSha(leaves.toReversed()))).toEqual(trees.map(({ tree }) => tree));
  expect([BOT.blobs, BOT.trees]).toEqual([blobs, trees.map(({ name, tree }) => ({ name, tree }))]);
  const git = Bun.which("git");
  if (git === null) return;
  const dir = mkdtempSync(join(tmpdir(), "olive-author-git-"));
  try {
    const run = (args: string[], stdin = "", index = "index") => {
      const result = Bun.spawnSync([git, ...args], { stdin: text(stdin), env: { GIT_DIR: join(dir, "git"), GIT_INDEX_FILE: join(dir, index), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
      if (result.exitCode !== 0) throw new Error(`git ${args[0]}: ${result.stderr}`);
      return result.stdout.toString().trim();
    };
    run(["init", "-q", "--bare"]);
    for (const { text: value, blob } of blobs) expect(run(["hash-object", "-w", "--stdin"], value)).toBe(blob);
    for (const [at, { leaves, tree }] of trees.entries()) {
      run(["update-index", "-z", "--index-info"], leaves.map(({ path, mode, blob }) => `${mode} ${blob}\t${path}\0`).join(""), `i${at}`);
      expect(run(["write-tree", "--missing-ok"], "", `i${at}`)).toBe(tree);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("트리를 만들 수 없는 잎의 목록은 순서와 상관없이 던진다", () => {
  for (const leaves of [[leaf("a"), leaf("a/b")], [leaf("a"), leaf("a")], [leaf("a//b")], [leaf("")], [leaf("a/..")], [leaf("a\0b")], [{ ...leaf("a"), mode: "100664" }], [{ ...leaf("a"), blob: "abc" }], [leaf("a\ud800")], [leaf("a/".repeat(2048) + "z")]]) {
    expect(() => gitTreeSha(leaves)).toThrow(TreeError);
    expect(() => gitTreeSha(leaves.toReversed())).toThrow(TreeError);
  }
  expect(() => gitTreeSha([leaf("a/".repeat(2047) + "z")])).not.toThrow();
});

test("바이트의 길이와 머리의 표기", () => {
  expect(readFault(GOOD)).toBe("ok");
  // 다른 버퍼의 가운데를 가리키는 조각도 같은 묶음이다.
  expect(readFault(Buffer.concat([Buffer.alloc(7), GOOD]).subarray(7))).toBe("ok");
  const { head, content } = parts(GOOD);
  const json = canonicalJson(head);
  expect(readFault(new Uint8Array())).toEqual(["bundle_truncated", null]);
  expect(readFault(GOOD.subarray(0, 3))).toEqual(["bundle_truncated", null]);
  expect(readFault(GOOD.subarray(0, 40))).toEqual(["bundle_truncated", null]);
  expect(readFault(Buffer.from([0xff, 0xff, 0xff, 0xff, 0x7b]))).toEqual(["bundle_truncated", null]);
  expect(readFault(GOOD.subarray(0, -1))).toEqual(["bundle_truncated", "src/c.ts"]);
  expect(readFault(Buffer.concat([GOOD, Buffer.from([0])]))).toEqual(["trailing_bytes", null]);
  for (const bad of ["", "{", `${json}x`, "\ufeff" + json]) expect(readFault(pack(bad, content))).toEqual(["head_unreadable", null]);
  expect(readFault(pack(Buffer.concat([Buffer.from('"'), Buffer.from([0xff]), Buffer.from('"')])))).toEqual(["head_unreadable", null]);
  const spellings = [
    ` ${json}`,
    JSON.stringify(head, Object.keys(head).reverse()),
    json.replace('"title":', '"title":"가짜","title":'),
    json.replace("fix", "\\u0066ix"),
    json.replace(/"size":(\d+)/, '"size":$1.0'),
    json.replace(/"size":(\d+)/, '"size":-0'),
    json.replace(/"repository":(\d+)/, '"repository":9007199254740992'),
    json.replace(/"title":"[^"]*"/, '"title":"\\ud800"'),
    "[".repeat(200) + "]".repeat(200),
  ];
  for (const bad of spellings) expect([bad.slice(0, 40), readFault(pack(bad, content))]).toEqual([bad.slice(0, 40), ["head_not_canonical", null]]);
});

test("머리의 칸과 제목, 본문", () => {
  for (const bad of ["null", "[]", '"x"', "{}"]) expect([bad, readFault(pack(bad))]).toEqual([bad, ["head_shape", null]]);
  expect(readFault(forged((head) => ({ ...head, format: "olive-change-bundle/v2", more: 1 })))).toEqual(["format_unknown", null]);
  for (const over of [{ more: 1 }, { base_commit: "main" }, { base_tree: "A".repeat(40) }, { result_tree: "a".repeat(64) }, { entries: {} }, { format: 1 }, { repository: 0 }, { repository: -1 }, { repository: "7" }]) expect([over, readFault(forged((head) => ({ ...head, ...over })))]).toEqual([over, ["head_shape", null]]);
  expect(readFault(forged(({ body, ...head }) => head))).toEqual(["head_shape", null]);
  for (const title of ["", "두\n줄", "a\u0085", 1, "x".repeat(257)]) expect([title, readFault(forged((head) => ({ ...head, title })))]).toEqual([title, ["title_invalid", null]]);
  for (const body of ["", "a\rb", "a\x1b[0m", null, "x".repeat(16_001)]) expect([body, readFault(forged((head) => ({ ...head, body })))]).toEqual([body, ["body_invalid", null]]);
  expect(readFault(forged((head) => ({ ...head, title: "x".repeat(256), body: "\n\t".repeat(8_000) })))).toBe("ok");
});

test("목록의 항목: 칸, mode, 차례, 중복, 자리의 충돌", () => {
  expect(readFault(forged((head) => ({ ...head, entries: [] }), Buffer.alloc(0)))).toEqual(["no_changes", null]);
  for (const over of [{ change: "unchanged" }, { change: "deleted" }, { size: -1 }, { size: "1" }, { more: 1 }]) expect([over, readFault(forgedEntry(over))]).toEqual([over, ["entry_shape", "src/a.ts"]]);
  for (const over of [{ blob: "x" }, { path: 1 }, { mode: 644 }]) expect([over, readFault(forgedEntry(over))]).toEqual([over, ["entry_shape", null]]);
  // 심볼릭 링크, 하위 모듈, 폴더, git이 쓰지 않는 권한.
  for (const mode of ["120000", "160000", "040000", "100664", "100777"]) expect([mode, readFault(forgedEntry({ mode }))]).toEqual([mode, ["entry_mode", "src/a.ts"]]);
  // 규칙에 걸린 경로는 글을 돌려주지 않는다.
  expect(readFault(forgedEntry({ path: "src/\u202ea" }))).toEqual(["path_noncanonical", null]);
  expect(readFault(forgedEntry({ path: "src/.git/hooks/x" }))).toEqual(["path_git_alias", null]);
  expect(readFault(forged((head) => ({ ...head, entries: head.entries.toReversed() })))).toEqual(["entry_order", "src/b.ts"]);
  expect(readFault(forged((head) => ({ ...head, entries: [head.entries[0], head.entries[0]] })))).toEqual(["entry_duplicate", "src/a.ts"]);
  // UTF-16 차례(이모지가 먼저)가 아니라 UTF-8 바이트 차례다.
  expect(parts(built([file("\u{1f600}"), file("\uff21")])).head.entries.map(({ path }) => path)).toEqual(["\uff21", "\u{1f600}"]);
  const paths = (...entries: [string, string][]) =>
    readFault(forged((head) => ({ ...head, entries: entries.map(([change, path]) => ({ change, path, mode: "100644", blob: gitBlobSha(text("")), ...(change === "added" && { size: 0 }) })) }), Buffer.alloc(0)));
  expect(paths(["added", "a"], ["added", "a/b"])).toEqual(["file_directory_conflict", "a"]);
  expect(paths(["deleted", "a"], ["deleted", "a/b"])).toEqual(["file_directory_conflict", "a"]);
  expect(paths(["deleted", "a"], ["added", "a/b"])).toBe("ok");
  expect(paths(["added", "A"], ["added", "a"])).toEqual(["path_collision", "A"]);
  expect(paths(["added", "Docs/x"], ["added", "docs/y"])).toEqual(["path_collision", "Docs/x"]);
  // 이미 부딪혀 있던 이름을 지워 고치는 변경과 대소문자만 바꾸는 옮김은 받는다.
  expect(paths(["deleted", "A"], ["deleted", "a"])).toBe("ok");
  expect(paths(["added", "A"], ["deleted", "a"])).toBe("ok");
  // 접으면 같아지는 이름이 섞여도, 기준에 파일과 폴더로 함께 있을 수 없는 이름은 걸린다.
  expect(paths(["deleted", "A"], ["deleted", "a"], ["deleted", "a/b"])).toEqual(["file_directory_conflict", "a"]);
  // 내용의 길이를 먼저 본다. 자리의 충돌은 경로의 칸마다 기억을 쓴다.
  expect(readFault(forged((head) => ({ ...head, entries: ["a", "a/b"].map((path) => ({ ...head.entries[0], change: "added", path })) }), Buffer.alloc(0)))).toEqual(["bundle_truncated", "a"]);
});

test("내용: blob과 다른 바이트와 글이 아닌 바이트", () => {
  const { content } = parts(GOOD);
  const other = Buffer.from(content);
  other[0] = 0x41;
  expect(readFault(forged((head) => head, other))).toEqual(["content_mismatch", "src/a.ts"]);
  // 길이의 합은 같고 경계만 옮겼다.
  const [first, second] = parts(GOOD).head.entries.filter((entry) => "size" in entry);
  const moved = forged((head) => ({ ...head, entries: head.entries.map((entry: any) => (entry.path === first!.path ? { ...entry, size: entry.size + 1 } : entry.path === second!.path ? { ...entry, size: entry.size - 1 } : entry)) }));
  expect(readFault(moved)).toEqual(["content_mismatch", "src/a.ts"]);
  for (const bytes of [Buffer.from([0x61, 0x00]), Buffer.from([0xff, 0xfe]), Buffer.from([0xed, 0xa0, 0x80])]) {
    const binary = forged((head) => ({ ...head, entries: [{ change: "added", path: "a", mode: "100644", blob: gitBlobSha(bytes), size: bytes.length }] }), bytes);
    expect(readFault(binary)).toEqual(["content_binary", "a"]);
    expect(buildFault([{ path: "a", file: { mode: "100644", content: bytes } }])).toEqual(["content_binary", "a"]);
  }
});

test("상한 1MiB: 꼭 맞으면 짓고 읽고, 한 바이트 넘으면 둘 다 거절한다", () => {
  const room = BUNDLE_MAX_BYTES - built([file("a", "")]).length;
  // 내용의 길이를 적는 숫자만큼 머리가 는다.
  const size = room - (String(room).length - 1);
  const full = built([file("a", "x".repeat(size))]);
  expect([full.length, readFault(full)]).toEqual([1_048_576, "ok"]);
  const concat = spyOn(Buffer, "concat");
  try {
    expect(buildFault([file("a", "x".repeat(size + 1))])).toEqual(["bundle_too_large", null]);
    // 넘는 묶음은 이어 붙이기 전에 거절한다.
    expect(Math.max(...concat.mock.results.map(({ value }) => (value as Buffer).length))).toBeLessThan(BUNDLE_MAX_BYTES);
  } finally {
    concat.mockRestore();
  }
  expect(readFault(Buffer.concat([full, Buffer.from("x")]))).toEqual(["bundle_too_large", null]);
});

test("바뀐 파일은 256개까지다", () => {
  const files = (count: number) => Array.from({ length: count }, (_, at) => file(`f${at}`, ""));
  expect(readFault(built(files(256)))).toBe("ok");
  expect(buildFault(files(257))).toEqual(["too_many_changes", null]);
  expect(readFault(forged((head) => ({ ...head, entries: Array(257).fill(0) })))).toEqual(["too_many_changes", null]);
});

test("보호 경로: 더하기, 고치기, 지우기, 옮기기가 모두 걸리고 목록은 저장소마다 더한다", () => {
  const base = [...BASE, leaf("AGENTS.md"), leaf("infra/main.tf")];
  for (const changes of [[file("src/.GitHub/x.yaml")], [file("AGENTS.md")], [file("AGENTS.md", "x\n", "100755")], [gone("AGENTS.md")], [gone("AGENTS.md"), file("docs/a.md", "x\n")]]) expect(buildFault(changes, { base })[0]).toBe("protected_path");
  const bytes = built([gone("infra/main.tf"), file("src/a.ts")], { base });
  expect(readFault(bytes)).toBe("ok");
  expect(readFault(bytes, ["infra"])).toEqual(["protected_path", "infra/main.tf"]);
  expect(buildFault([gone("infra/main.tf")], { base }, ["infra"])).toEqual(["protected_path", "infra/main.tf"]);
  // 읽는 쪽은 짓는 쪽이 목록을 몰랐던 묶음에서도 고치기와 실행 비트를 막는다.
  for (const change of [file("infra/main.tf"), file("infra/main.tf", "x\n", "100755")]) expect(readFault(built([change], { base }), ["infra"])).toEqual(["protected_path", "infra/main.tf"]);
  expect(readFault(bytes, ["infra/"])).toEqual(["protected_rule_invalid", null]);
  expect(buildFault([file("a")], {}, ["infra/**"])).toEqual(["protected_rule_invalid", null]);
});

test("거절: 걸린 항목이 entries에서 몇 번째인지 1부터 센다", () => {
  const added = (path: string, over: object = {}) => ({ change: "added", path, mode: "100644", blob: gitBlobSha(text("")), size: 0, ...over });
  const removed = (path: string) => ({ change: "deleted", path, mode: "100644", blob: gitBlobSha(text("")) });
  const fault = (entries: readonly unknown[], content = "") => {
    const result = readBundle(forged((head) => ({ ...head, entries }), text(content)), [], REPOSITORY);
    return result.ok ? "ok" : [result.reason, result.file, result.rule];
  };
  for (const [entries, expected] of [
    [[added("a"), 0], ["entry_shape", 2, null]],
    [[added("a"), added("b", { blob: "x" })], ["entry_shape", 2, null]],
    [[added("a"), added("b", { more: 1 })], ["entry_shape", 2, null]],
    [[added("a"), added("b", { mode: "120000" })], ["entry_mode", 2, null]],
    [[added("a"), added("b\\c")], ["path_invalid", 2, null]],
    [[added("b"), added("a")], ["entry_order", 2, null]],
    [[added("a"), added("a")], ["entry_duplicate", 2, null]],
    [[added("a"), added("b", { size: 1 })], ["bundle_truncated", 2, null]],
    [[added("a"), added("b", { blob: "d".repeat(40) })], ["content_mismatch", 2, null]],
    [[added("a"), removed("b"), removed("b/c")], ["file_directory_conflict", 2, null]],
    [[added("0"), added("A"), added("a")], ["path_collision", 2, null]],
  ] as const) expect([entries, fault(entries)]).toEqual([entries, [...expected]]);
  // 한 항목의 탓이 아니면 없다.
  expect(fault([added("a")], "x")).toEqual(["trailing_bytes", null, null]);
});

test("보호 경로: 몇 번째 파일이 목록의 어느 글자에 걸렸는지 준다", () => {
  const caught = (path: string, protect: string[] = []) => {
    const result = buildBundle(input([file("0"), file(path)]), protect);
    return result.ok ? "ok" : [result.reason, result.file, result.rule];
  };
  // 막는 판정은 paths.ts가 하고 글자는 여기서 따로 찾는다. 목록에 새 꼴이 늘었는데 글자를 못 찾으면 여기서 null이 된다.
  for (const folder of common.folders) expect([folder, caught(`src/${folder.toUpperCase()}/x`)]).toEqual([folder, ["protected_path", 2, folder]]);
  for (const name of common.files) expect([name, caught(`src/${name.toUpperCase()}`)]).toEqual([name, ["protected_path", 2, name]]);
  const samples = [".gitleaks.toml", ".env.local", "my.pem", "service-account-1.json", "secret.yaml"];
  expect(samples.map((name) => caught(`src/${name}`))).toEqual(common.file_patterns.map((pattern) => ["protected_path", 2, pattern]));
  // 더한 목록은 접은 글자가 아니라 적힌 그대로 준다.
  expect(caught("tools/ci/x", ["infra", "Tools/CI"])).toEqual(["protected_path", 2, "Tools/CI"]);
});

test("확인 카드로 물을 파일: 켜지 않으면 짓기와 읽기가 모두 거절하고, 켜면 늘 막는 이름이 하나라도 든 묶음만 거절한다", () => {
  const ends = (edit: (typeof CARD)[number][1], cardPaths?: boolean) =>
    [buildBundle(inputOf(edit, cardPaths), []), readBundle(handBundle(edit).bytes, [], HOMELAB_SMOKE, cardPaths)].map((end) => (end.ok ? "ok" : [end.reason, end.rule]));
  for (const [name, edit] of CARD) {
    const rule = Object.keys(edit).some((path) => path.toLowerCase().endsWith("claude.md")) ? "claude.md" : "agents.md";
    for (const off of [undefined, false]) expect([name, off, ends(edit, off)]).toEqual([name, off, Array(2).fill(["protected_path", rule])]);
    expect([name, ends(edit, true)]).toEqual([name, ["ok", "ok"]]);
    const built = buildBundle(inputOf(edit, true), []);
    expect([name, built.ok && Buffer.compare(built.bytes, handBundle(edit).bytes)]).toEqual([name, 0]);
  }
  for (const [name, edit, rule, offRule] of ALWAYS) for (const on of [false, true]) expect([name, on, ends(edit, on)]).toEqual([name, on, Array(2).fill(["protected_path", on ? rule : offRule])]);
  for (const name of common.card_files) expect([name, ends({ [`src/${name.toUpperCase()}`]: "x\n" })[1], ends({ [`src/${name.toUpperCase()}`]: "x\n" }, true)[1]]).toEqual([name, ["protected_path", name], "ok"]);
});

test("확인 카드로 물을 파일: 켜도 다른 검사는 그대로다", () => {
  const entry = (over: object) => ({ change: "added", path: "docs/AGENTS.md", mode: "100644", blob: gitBlobSha(text("")), size: 0, ...over });
  const fault = (...entries: object[]) => {
    const result = readBundle(forged((head) => ({ ...head, entries }), text("")), [], REPOSITORY, true);
    return result.ok ? "ok" : result.reason;
  };
  expect(fault(entry({}))).toBe("ok");
  expect([fault(entry({ mode: "120000" })), fault(entry({ path: "docs/../AGENTS.md" })), fault(entry({ path: "docs/AGENTS.md " })), fault(entry({}), entry({ path: "docs/agents.md" }))]).toEqual(["entry_mode", "path_invalid", "path_windows", "path_collision"]);
  expect(buildBundle(inputOf({ "AGENTS.md": "a\0b" }, true), [])).toMatchObject({ ok: false, reason: "content_binary" });
});

test("기준 트리와 대조: 다른 기준, 특별한 mode, 거짓 항목, 거짓 결과 트리", () => {
  const apply = (bytes: Uint8Array, base: readonly TreeLeaf[] = BASE) => {
    const bundle = readBundle(bytes, [], REPOSITORY);
    if (!bundle.ok) return ["읽기", bundle.reason];
    const result = applyBundle(bundle, base);
    return result.ok ? result.leaves.map(({ path }) => path).sort() : [result.reason, result.path];
  };
  expect(apply(GOOD)).toEqual(["README.md", "run", "src/a.ts", "src/c.ts"]);
  expect(apply(GOOD, BASE.slice(1))).toEqual(["base_tree_mismatch", null]);
  expect(apply(GOOD, [...BASE, BASE[0]!])).toEqual(["base_tree_mismatch", null]);
  // 이름 없는 예외로 끝나지 않는다.
  expect(apply(GOOD, [...BASE, leaf("a/".repeat(20_000) + "z")])).toEqual(["base_tree_mismatch", null]);
  expect(apply(GOOD, [...BASE, leaf("link", "x", "120000")])).toEqual(["base_special_mode", "link"]);
  expect(apply(forged((head) => ({ ...head, result_tree: "d".repeat(40) })))).toEqual(["result_tree_mismatch", null]);
  const lie = (change: string, path: string, over: object = {}) =>
    apply(forged((head) => ({ ...head, entries: [{ change, path, mode: "100644", blob: leaf(path).blob, ...(["added", "modified"].includes(change) && { size: 2 }), ...over }] }), ["added", "modified"].includes(change) ? text("x\n") : Buffer.alloc(0)));
  // 있는 파일을 더했다, 내용이 같은데 고쳤다, 없는 파일을 고쳤다, 없는 파일을 지웠다, 지운 파일의 mode가 다르다, 바뀌지 않은 mode를 바꿨다, mode와 함께 내용도 바뀌었다.
  for (const [change, path, over] of [["added", "src/a.ts"], ["modified", "src/a.ts"], ["modified", "none"], ["deleted", "none"], ["deleted", "src/a.ts", { mode: "100755" }], ["deleted", "src/a.ts", { blob: "d".repeat(40) }], ["mode_changed", "src/a.ts"], ["mode_changed", "none"], ["mode_changed", "src/a.ts", { mode: "100755", blob: "d".repeat(40) }]] as const) {
    expect([change, path, lie(change, path, over)]).toEqual([change, path, ["base_entry_mismatch", path]]);
  }
  // 묶음만 봐서는 모르고 기준을 알아야 보이는 충돌.
  expect(lie("added", "src/A.ts")).toEqual(["path_collision", "src/A.ts"]);
  expect(lie("added", "src")).toEqual(["file_directory_conflict", "src"]);
  expect(lie("added", "run/x")).toEqual(["file_directory_conflict", "run/x"]);
});

test("짓기: 바뀌지 않은 파일은 빼고, 지을 수 없는 까닭은 읽기와 같은 이름이다", () => {
  expect(parts(built([file("src/a.ts", "x\n"), file("run", "#!/bin/sh\n", "100644"), file("README.md", "y\n", "100755")])).head.entries.map(({ change, path }) => [change, path])).toEqual([["modified", "README.md"], ["mode_changed", "run"]]);
  expect(buildFault([])).toEqual(["no_changes", null]);
  expect(buildFault([file("src/a.ts", "x\n")])).toEqual(["no_changes", null]);
  expect(buildFault([gone("none")])).toEqual(["base_entry_mismatch", "none"]);
  expect(buildFault([gone("no\u202ene")])).toEqual(["base_entry_mismatch", null]);
  expect(buildFault([file("a"), gone("src/a.ts"), file("a")])).toEqual(["entry_duplicate", "a"]);
  expect(buildFault([file("src/a.ts", "x\n"), file("src/a.ts")])).toEqual(["entry_duplicate", "src/a.ts"]);
  expect(buildFault([file("src/A.ts")])).toEqual(["path_collision", "src/A.ts"]);
  expect(buildFault([file("src/a.ts/x")])).toEqual(["file_directory_conflict", "src/a.ts/x"]);
  // 바뀌지 않은 파일의 이름은 경로 규칙을 지나지 않는다. 접으면 a/b/c가 되는 이름도 봇처럼 a와 부딪힌다.
  expect(buildFault([file("a")], { base: [leaf("a\uff0fb/c")] })).toEqual(["file_directory_conflict", "a"]);
  expect(buildFault([file("Docs/c")], { base: [leaf("Docs/a\uff0fb")] })).toBe("ok");
  // 실행 비트만 바뀐 파일의 바이트는 묶음에 없어, 짓는 쪽만 볼 수 있다.
  expect(buildFault([file("img", "a\0", "100755")], { base: [leaf("img", "a\0")] })).toEqual(["content_binary", "img"]);
  expect(buildFault([file("a\ud800")])).toEqual(["path_invalid", null]);
  expect(buildFault([file("a")], { title: "a\nb" })).toEqual(["title_invalid", null]);
  expect(buildFault([file("a")], { body: "\ud800" })).toEqual(["body_invalid", null]);
  expect(buildFault([file("a")], { base_commit: "main" })).toEqual(["head_shape", null]);
  expect(buildFault([file("a")], { base: [...BASE, leaf("sub", "x", "160000")] })).toEqual(["base_special_mode", "sub"]);
  expect(buildFault([file("a")], { base: [...BASE, leaf("run/x")] })).toEqual(["base_tree_mismatch", null]);
});
