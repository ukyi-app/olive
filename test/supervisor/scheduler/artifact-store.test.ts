// 결과 묶음의 보관소. 실제 폴더에 쓰고, 쓰기 실패와 끊긴 쓰기만 파일 포트로 넣는다.
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { executorName } from "../../../src/contract/v1/index.ts";
import { acceptArtifact, openArtifactStore, type ArtifactStore } from "../../../src/supervisor/scheduler/artifact-store.ts";
import { createFileResultBackend, type FilePort, nodeFilePort } from "../../../src/supervisor/scheduler/result-store-file.ts";
import { tempDir } from "../../ledger/helpers.ts";

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const MIB = 1_048_576;
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const body = (seed: number, length = 100) => Uint8Array.from({ length }, (_, i) => (i < 4 ? (seed >> (i * 8)) & 0xff : (i * 31) & 0xff));
const same = (a: Uint8Array, b: Uint8Array) => Buffer.compare(a, b) === 0;

function open(parent: string, files: FilePort = nodeFilePort): ArtifactStore {
  const made = openArtifactStore(parent, (options) => createFileResultBackend({ ...options, files }));
  if (!made.ok) throw new Error(made.reason);
  return made.store;
}
const names = (parent: string) => readdirSync(join(parent, "artifacts"));
const keep = (store: ArtifactStore, bytes: Uint8Array, now = NOW) => store.keep(sha(bytes), bytes, now);
const look = (store: ArtifactStore, bytes: Uint8Array, length = bytes.length) => store.look({ digest: sha(bytes), length });

test("1MiB 묶음을 0700 폴더에 보관하고, 다시 뜬 뒤에도 같은 바이트를 낸다", () => {
  const dir = tempDir();
  const bytes = body(1, MIB);
  expect(keep(open(dir), bytes)).toBeNull();
  expect(lstatSync(join(dir, "artifacts")).mode & 0o777).toBe(0o700);
  const again = open(dir);
  expect(look(again, bytes)).toBe("kept");
  const read = again.read(sha(bytes));
  expect(read.status === "ok" && same(read.bytes, bytes)).toBe(true);
  expect(again.read("0".repeat(64))).toEqual({ status: "missing" });
});

test("같은 묶음은 몇 번을 받아도 파일이 하나이고 다시 쓰지 않는다. 길이가 다른 주장과 없는 묶음은 구별된다", () => {
  const dir = tempDir();
  const store = open(dir);
  const bytes = body(1);
  keep(store, bytes);
  const before = lstatSync(join(dir, "artifacts", names(dir)[0]!), { bigint: true });
  expect(keep(store, bytes, NOW + HOUR)).toBeNull();
  expect(names(dir)).toHaveLength(1);
  expect(lstatSync(join(dir, "artifacts", names(dir)[0]!), { bigint: true }).ino).toBe(before.ino);
  expect([look(store, bytes), look(store, bytes, 99), look(store, body(2))]).toEqual(["kept", "length_mismatch", "missing"]);
});

test("개수 상한(128개)과 전체 크기 상한(64MiB)을 넘으면 있던 것을 밀어내지 않고 거절하며, 이미 있는 묶음은 여전히 받는다", () => {
  const count = open(tempDir());
  for (let i = 0; i < 128; i++) expect(keep(count, body(i))).toBeNull();
  expect(keep(count, body(999))).toBe("artifact_store_full");
  expect([look(count, body(0)), look(count, body(999)), keep(count, body(0))]).toEqual(["kept", "missing", null]);
  const dir = tempDir();
  const size = open(dir);
  for (let i = 0; i < 64; i++) expect(keep(size, body(i, MIB))).toBeNull();
  // 다시 떠도 있던 크기를 센다.
  for (const store of [size, open(dir)]) expect(keep(store, body(999, 1))).toBe("artifact_store_full");
}, 60_000);

test("기한(168시간) 정각에 지우고 1밀리초 전에는 남긴다. 기한의 절반이 지난 뒤 다시 온 묶음은 그때부터 다시 센다", () => {
  const dir = tempDir();
  const store = open(dir);
  const old = body(1);
  const renewed = body(2);
  keep(store, old);
  keep(store, renewed);
  expect(keep(store, old, NOW + 84 * HOUR - 1)).toBeNull();
  expect(keep(store, renewed, NOW + 84 * HOUR)).toBeNull();
  expect(store.sweep(NOW + 168 * HOUR - 1)).toEqual({ deleted: [], failed: [], held: [] });
  expect(store.sweep(NOW + 168 * HOUR).deleted).toHaveLength(1);
  expect([look(store, old), look(store, renewed)]).toEqual(["missing", "kept"]);
  expect(names(dir)).toHaveLength(1);
  expect(open(dir).sweep(NOW + 252 * HOUR).deleted).toHaveLength(1);
  expect(names(dir)).toEqual([]);
});

test("쓰지 못하면 까닭을 내고 파일을 남기지 않으며, 디스크가 돌아오면 같은 묶음을 받는다", () => {
  const dir = tempDir();
  const disk = { full: true };
  const store = open(dir, {
    ...nodeFilePort,
    write(fd, bytes, offset, length) {
      if (disk.full && offset > 0) throw Object.assign(new Error("disk"), { code: "ENOSPC" });
      return nodeFilePort.write(fd, bytes, offset, length);
    },
  });
  const bytes = body(1, MIB);
  expect(keep(store, bytes)).toBe("artifact_store_failed");
  expect([look(store, bytes), names(dir)]).toEqual(["missing", []]);
  disk.full = false;
  expect([keep(store, bytes), look(store, bytes)]).toEqual([null, "kept"]);
});

test("폴더를 디스크에 내리지 못하면 있다고 답하지 않는다. 다시 온 묶음은 내린 뒤에만 받는다", () => {
  const dir = tempDir();
  const disk = { broken: true };
  const store = open(dir, {
    ...nodeFilePort,
    fsync(fd) {
      if (disk.broken && nodeFilePort.fstat(fd).kind === "directory") throw Object.assign(new Error("disk"), { code: "EIO" });
      nodeFilePort.fsync(fd);
    },
  });
  const bytes = body(1);
  expect([keep(store, bytes), keep(store, bytes)]).toEqual(["artifact_store_failed", "artifact_store_failed"]);
  disk.broken = false;
  expect(keep(store, bytes)).toBeNull();
  expect(names(dir)).toHaveLength(1);
});

test("쓰다 끊긴 임시 파일과 내용이 지문과 다른 파일은 다시 뜰 때 지우고, 온전한 파일은 임시 이름만 치운다", () => {
  const dir = tempDir();
  const store = open(dir);
  const whole = body(1);
  const broken = body(2);
  keep(store, whole);
  const wholeName = names(dir)[0]!;
  keep(store, broken);
  const brokenName = names(dir).find((name) => name !== wholeName)!;
  const at = (name: string) => join(dir, "artifacts", name);
  writeFileSync(at(brokenName), readFileSync(at(brokenName)).subarray(0, 50));
  writeFileSync(at(`.${wholeName}.partial`), "x");
  writeFileSync(at(".00000000-0000-0000-0000-000000000000.partial"), "x");
  const again = open(dir);
  expect(names(dir)).toEqual([wholeName]);
  expect([look(again, whole), look(again, broken), keep(again, broken)]).toEqual(["kept", "missing", null]);
});

test("읽지 못하는 파일은 있다고도 없다고도 하지 않고 지우지 않으며, 다시 읽히면 그대로 쓴다", () => {
  const dir = tempDir();
  const bytes = body(1);
  keep(open(dir), bytes);
  const disk = { broken: true };
  const store = open(dir, {
    ...nodeFilePort,
    read(...args) {
      if (disk.broken) throw Object.assign(new Error("disk"), { code: "EIO" });
      return nodeFilePort.read(...args);
    },
  });
  expect([look(store, bytes), store.read(sha(bytes)).status, keep(store, bytes)]).toEqual(["unknown", "unknown", "artifact_store_failed"]);
  expect(store.sweep(NOW + 1_000 * HOUR)).toMatchObject({ deleted: [], held: [expect.any(String)] });
  disk.broken = false;
  expect(store.sweep(NOW)).toEqual({ deleted: [], failed: [], held: [] });
  expect(look(store, bytes)).toBe("kept");
});

test("작성 역할의 실행기가 자기 실행의 묶음을 냈을 때만 보관한다", () => {
  const dir = tempDir();
  const store = open(dir);
  const author = executorName("code_author", "0", "store-a");
  const run = "44444444-4444-4444-8444-444444444444";
  const bytes = body(1);
  const accept = (from: string, value: unknown) =>
    acceptArtifact({ store, ledger: { getRun: () => value as never } }, from, { runId: run, digest: sha(bytes), bytes }, NOW);
  const mine = { known: true, value: { runId: run, executorId: author } };
  const reader = executorName("diagnosis", "0", "store-a");
  expect(accept(reader, { known: true, value: { runId: run, executorId: reader } })).toBe("artifact_role_refused");
  expect(accept(executorName("session", "0", "store-a"), mine)).toBe("artifact_role_refused");
  expect(accept(executorName("code_author", "1", "store-b"), mine)).toBe("artifact_run_refused");
  expect(accept(author, { known: true, value: null })).toBe("artifact_run_refused");
  expect(accept(author, { known: false })).toBe("artifact_run_unknown");
  expect(names(dir)).toEqual([]);
  expect(accept(author, mine)).toBeNull();
  expect(names(dir)).toHaveLength(1);
});

test("폴더를 만들지 못하거나 링크·파일이 그 자리에 있으면 열지 않는다", () => {
  const dir = tempDir();
  writeFileSync(join(dir, "artifacts"), "x");
  const create = (options: Parameters<typeof createFileResultBackend>[0]) => createFileResultBackend(options);
  expect(openArtifactStore(dir, create)).toEqual({ ok: false, reason: "not_dir" });
  expect(openArtifactStore(join(dir, "없는 폴더"), create)).toEqual({ ok: false, reason: "mkdir" });
  expect(existsSync(join(dir, "없는 폴더"))).toBe(false);
});
