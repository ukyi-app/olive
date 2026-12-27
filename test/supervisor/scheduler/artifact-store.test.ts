// 결과 묶음의 보관소. 실제 폴더에 쓰고, 쓰기 실패와 끊긴 쓰기만 파일 포트로 넣는다.
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { executorName } from "../../../src/contract/v1/index.ts";
import { acceptArtifact, openArtifactStore, type ArtifactStore } from "../../../src/supervisor/scheduler/artifact-store.ts";
import { createFileResultBackend, type FilePort, nodeFilePort } from "../../../src/supervisor/scheduler/result-store-file.ts";
import { id, tempDir } from "../../ledger/helpers.ts";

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
// 따로 정하지 않으면 묶음마다 다른 실행이고 부탁한 입력은 하나다.
const OWNER = id();
const runOf = (bytes: Uint8Array) => sha(bytes).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/, "$1-$2-$3-$4-$5");
const keep = (store: ArtifactStore, bytes: Uint8Array, now = NOW, runId = runOf(bytes), owner = OWNER) => store.keep({ runId, digest: sha(bytes), bytes }, owner, now);
const look = (store: ArtifactStore, bytes: Uint8Array, length = bytes.length, runId = runOf(bytes)) => store.look(runId, { digest: sha(bytes), length });
const read = (store: ArtifactStore, bytes: Uint8Array, runId = runOf(bytes)) => store.read(runId, sha(bytes));
const fault = (code: string) => Object.assign(new Error("disk"), { code });

test("1MiB 묶음을 0700 폴더에 보관하고, 다시 뜬 뒤에도 같은 바이트를 낸다", () => {
  const dir = tempDir();
  const bytes = body(1, MIB);
  expect(keep(open(dir), bytes)).toBeNull();
  expect(lstatSync(join(dir, "artifacts")).mode & 0o777).toBe(0o700);
  const again = open(dir);
  expect(look(again, bytes)).toBe("kept");
  const found = read(again, bytes);
  expect(found.status === "ok" && same(found.bytes, bytes)).toBe(true);
  expect(read(again, body(2))).toEqual({ status: "missing" });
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

test("기한(168시간) 정각에 지우고 1밀리초 전에는 남긴다. 다시 떠도 같다", () => {
  const dir = tempDir();
  const store = open(dir);
  keep(store, body(1));
  keep(store, body(2), NOW + 1);
  expect(store.sweep(NOW + 168 * HOUR - 1, [])).toEqual({ deleted: [], failed: [], held: [] });
  expect(store.sweep(NOW + 168 * HOUR, []).deleted).toEqual([`result/${runOf(body(1))}`]);
  expect([look(store, body(1)), look(store, body(2))]).toEqual(["missing", "kept"]);
  expect(open(dir).sweep(NOW + 168 * HOUR + 1, []).deleted).toHaveLength(1);
  expect(names(dir)).toEqual([]);
});

test("부탁한 입력이 끝나면 기한 전에도 지운다. 같은 바이트를 두 실행이 냈으면 끝난 쪽만 지우고, 둘 다 끝나야 남지 않는다", () => {
  const dir = tempDir();
  const bytes = body(1);
  const runs = [id(), id()] as const;
  const owners = [id(), id()] as const;
  const first = open(dir);
  for (const i of [0, 1] as const) expect(keep(first, bytes, NOW, runs[i], owners[i])).toBeNull();
  const store = open(dir);
  expect(store.sweep(NOW, [id()]).deleted).toEqual([]);
  expect(store.sweep(NOW, [owners[0]]).deleted).toEqual([`result/${runs[0]}`]);
  expect([look(store, bytes, 100, runs[0]), look(store, bytes, 100, runs[1])]).toEqual(["missing", "kept"]);
  expect(store.sweep(NOW, owners).deleted).toEqual([`result/${runs[1]}`]);
  expect(names(dir)).toEqual([]);
});

test("보관한 지 오래된 같은 묶음이 다시 왔을 때 새로 쓰지 못해도 앞 파일이 남는다", () => {
  const dir = tempDir();
  const disk = { full: false };
  const store = open(dir, {
    ...nodeFilePort,
    write(...args) {
      if (disk.full) throw fault("ENOSPC");
      return nodeFilePort.write(...args);
    },
  });
  const bytes = body(1);
  keep(store, bytes);
  disk.full = true;
  keep(store, bytes, NOW + 84 * HOUR);
  expect([look(store, bytes), look(open(dir), bytes)]).toEqual(["kept", "kept"]);
});

test("지문 64자와 실제 길이가 모두 맞아야 있다고 하고 내준다. 맞지 않는 요청이 멀쩡한 파일을 지우지 않는다", () => {
  const dir = tempDir();
  const bytes = body(1);
  keep(open(dir), bytes);
  const wrong = sha(bytes).slice(0, 32) + "0".repeat(32);
  for (const store of [open(dir), open(dir)]) {
    expect([store.look(runOf(bytes), { digest: wrong, length: 100 }), store.read(runOf(bytes), wrong).status]).toEqual(["missing", "missing"]);
    expect([look(store, bytes), read(store, bytes).status]).toEqual(["kept", "ok"]);
  }
  // 색인을 만든 뒤 잘린 파일은 색인의 길이만 보면 온전해 보인다.
  const store = open(dir);
  const at = join(dir, "artifacts", names(dir)[0]!);
  writeFileSync(at, readFileSync(at).subarray(0, 90));
  expect(look(store, bytes)).toBe("missing");
});

test("한 실행이 다른 묶음을 또 내면 받지 않고 앞의 것을 그대로 둔다", () => {
  const dir = tempDir();
  const store = open(dir);
  const run = id();
  expect(keep(store, body(1), NOW, run)).toBeNull();
  expect(keep(store, body(2), NOW, run)).toBe("artifact_run_conflict");
  expect([look(store, body(1), 100, run), look(store, body(2), 100, run)]).toEqual(["kept", "missing"]);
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
  const disk = { broken: false };
  const store = open(dir, {
    ...nodeFilePort,
    fsync(fd) {
      if (disk.broken && nodeFilePort.fstat(fd).kind === "directory") throw Object.assign(new Error("disk"), { code: "EIO" });
      nodeFilePort.fsync(fd);
    },
  });
  const bytes = body(1);
  disk.broken = true;
  expect([keep(store, bytes), look(store, bytes), keep(store, bytes)]).toEqual(["artifact_store_failed", "unknown", "artifact_store_failed"]);
  // 이름은 보인다. 그래도 받았다고 하면 보낸 쪽이 원본을 지운다.
  expect(names(dir)).toHaveLength(1);
  disk.broken = false;
  expect([look(store, bytes), keep(store, bytes)]).toEqual(["kept", null]);
  expect(names(dir)).toHaveLength(1);
});

test("받지 못했다고 답한 묶음도 이름이 보이면, 다시 묻지 않아도 입력이 끝날 때 지운다", () => {
  const dir = tempDir();
  const disk = { broken: false };
  const store = open(dir, {
    ...nodeFilePort,
    fsync(fd) {
      if (disk.broken && nodeFilePort.fstat(fd).kind === "directory") throw fault("EIO");
      nodeFilePort.fsync(fd);
    },
  });
  disk.broken = true;
  expect(keep(store, body(1))).toBe("artifact_store_failed");
  expect(names(dir)).toHaveLength(1);
  disk.broken = false;
  expect(store.sweep(NOW, [OWNER]).deleted).toHaveLength(1);
  expect(names(dir)).toEqual([]);
});

test("다시 떠서 읽은 묶음도 폴더를 내리지 못하면 있다고 하지 않는다", () => {
  const dir = tempDir();
  const bytes = body(1);
  keep(open(dir), bytes);
  const disk = { broken: false };
  const store = open(dir, {
    ...nodeFilePort,
    fsync(fd) {
      if (disk.broken) throw fault("EIO");
      nodeFilePort.fsync(fd);
    },
  });
  disk.broken = true;
  expect(look(store, bytes)).toBe("unknown");
});

test("처음 만든 폴더의 이름을 결과 폴더에 내리지 못하면 열지 않는다. 다시 열 때는 폴더가 이미 있어도 내린다", () => {
  const dir = tempDir();
  const fds = new Map<number, string>();
  const broken = { dir };
  const files: FilePort = {
    ...nodeFilePort,
    open(path, flags, mode) {
      const fd = nodeFilePort.open(path, flags, mode);
      fds.set(fd, path);
      return fd;
    },
    fsync(fd) {
      if (fds.get(fd) === broken.dir) throw fault("EIO");
      nodeFilePort.fsync(fd);
    },
  };
  const create = (options: Parameters<typeof createFileResultBackend>[0]) => createFileResultBackend({ ...options, files });
  for (const _ of [1, 2]) expect(openArtifactStore(dir, create)).toEqual({ ok: false, reason: "sync" });
  broken.dir = "";
  expect(openArtifactStore(dir, create).ok).toBe(true);
});

test("뜰 때 못 지운 임시 파일은 다음 정리가 다시 지우고, 그때도 남으면 못 지웠다고 알린다. 다 쓴 파일은 그대로다", () => {
  const dir = tempDir();
  const whole = body(1);
  keep(open(dir), whole);
  const at = (run: string) => join(dir, "artifacts", `.${run}.partial`);
  const stray = id();
  for (const run of [stray, runOf(whole)]) writeFileSync(at(run), "x");
  const disk = { broken: true };
  const store = open(dir, {
    ...nodeFilePort,
    unlink(path) {
      if (disk.broken) throw fault("EIO");
      nodeFilePort.unlink(path);
    },
  });
  expect(store.sweep(NOW, []).failed.toSorted()).toEqual([stray, runOf(whole)].map((run) => `result/${run}`).sort());
  disk.broken = false;
  expect(store.sweep(NOW, [])).toEqual({ deleted: [], failed: [], held: [] });
  expect(names(dir)).toEqual([runOf(whole)]);
  expect(look(store, whole)).toBe("kept");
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
  writeFileSync(at(brokenName), readFileSync(at(brokenName)).subarray(0, 90));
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
  expect([look(store, bytes), read(store, bytes).status, keep(store, bytes)]).toEqual(["unknown", "unknown", "artifact_store_failed"]);
  expect(store.sweep(NOW + 1_000 * HOUR, [OWNER])).toMatchObject({ deleted: [], held: [expect.any(String)] });
  // 누구의 것인지 모르므로 어느 입력으로 물어도 든다.
  expect(store.runsOf([])).toEqual([runOf(bytes)]);
  disk.broken = false;
  // 다시 읽히면 소유자를 알므로 남의 입력으로 물은 목록에서 빠진다.
  expect([store.runsOf([]), store.runsOf([OWNER])]).toEqual([[], [runOf(bytes)]]);
  expect(store.sweep(NOW, [])).toEqual({ deleted: [], failed: [], held: [] });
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
  const mine = { known: true, value: { runId: run, executorId: author, inputRequestId: OWNER } };
  const reader = executorName("diagnosis", "0", "store-a");
  expect(accept(reader, { known: true, value: { runId: run, executorId: reader, inputRequestId: OWNER } })).toBe("artifact_role_refused");
  expect(accept(executorName("session", "0", "store-a"), mine)).toBe("artifact_role_refused");
  expect(accept(executorName("code_author", "1", "store-b"), mine)).toBe("artifact_run_refused");
  expect(accept(author, { known: true, value: null })).toBe("artifact_run_refused");
  expect(accept(author, { known: true, value: { ...mine.value, inputRequestId: null } })).toBe("artifact_run_refused");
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
