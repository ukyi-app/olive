// 장부 사본의 R2 올리기·되읽기 대조·보관 지우기(D-204·D-267). 가짜 S3 수신점(fake-s3.ts, SigV4 대조)에 실제 Bun.S3Client로 붙는다.
// 실제 R2에는 닿지 않는다. 작업 한 바퀴(감독 TLS부터)와 진입점 프로세스는 copy.test.ts가 본다.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jobSettingsFromEnv, LEDGER_COPY_ENV } from "../../src/ledger-copy/job.ts";
import { copyKeys, DAY_MS, MANIFEST_PROTOCOL, parseCopyKey, planPrune } from "../../src/ledger-copy/objects.ts";
import { createR2Store, type ObjectStore, r2ConfigOf } from "../../src/ledger-copy/store.ts";
import { pruneCopies, type R2Deps, SINGLE_PUT_MAX_BYTES, uploadCopy } from "../../src/ledger-copy/upload.ts";
import { type CopyHeader, LEDGER_COPY_MAX_BYTES } from "../../src/ledger-copy/wire.ts";
import { type FakeS3, startFakeS3 } from "./fake-s3.ts";

// D-204: 14일치. 차트가 OLIVE_LEDGER_COPY_RETENTION_DAYS="14"로 준다.
const RETENTION_MS = 14 * 86_400_000;
const ID = "0f8fad5b-d9cb-469f-a165-70867728950e";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

const timer = (ms: number, fire: () => void) => {
  const handle = setTimeout(fire, ms);
  return () => clearTimeout(handle);
};

async function fakeS3(): Promise<FakeS3> {
  const fake = await startFakeS3();
  cleanup.push(() => fake.close());
  return fake;
}

const storeFor = (fake: FakeS3, secret = fake.secretAccessKey) => createR2Store({ accessKeyId: fake.accessKeyId, secretAccessKey: secret, endpoint: fake.endpoint, bucket: fake.bucket });

const depsFor = (store: ObjectStore, now = Date.now): R2Deps => ({ store, readBytes: (path) => Bun.file(path).bytes(), now, setTimer: timer });

// 사본 파일 하나와 그 머리. takenAt은 now 그대로라 보관 판정에서 새 사본이다.
function snapshotFile(size = 4_096, takenAt = Date.now()): { path: string; header: CopyHeader; data: Uint8Array } {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "olive-r2-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const data = crypto.getRandomValues(new Uint8Array(size > 65_536 ? 65_536 : size));
  const full = new Uint8Array(size);
  for (let i = 0; i < size; i += data.length) full.set(data.subarray(0, Math.min(data.length, size - i)), i);
  full[size - 1] = 7;
  const path = join(dir, "ledger-snapshot.db");
  writeFileSync(path, full);
  const header = { snapshotId: crypto.randomUUID(), ledgerId: crypto.randomUUID(), takenAt, bytes: size, sha256: new Bun.CryptoHasher("sha256").update(full).digest("hex") };
  return { path, header, data: full };
}

// 이 작업의 꼴로 n일 전(now 기준, 03:30:00 UTC 고정이 아니라 now에서 정확히 뺀 시각) 사본 한 쌍을 버킷에 넣는다.
function seed(fake: FakeS3, takenAt: number, parts: ("copy" | "manifest")[] = ["copy", "manifest"]): string {
  const keys = copyKeys({ takenAt, snapshotId: crypto.randomUUID() })!;
  if (parts.includes("copy")) fake.objects.set(keys.copy, new Uint8Array([1]));
  if (parts.includes("manifest")) fake.objects.set(keys.manifest, new Uint8Array([2]));
  return keys.base;
}

test("r2 이름: UTC 시각(밀리초까지 고정 폭)-snapshotId에 .db·.json이고, 이름의 사전 순이 시각 순이다", () => {
  expect(copyKeys({ takenAt: Date.UTC(2026, 11, 17, 18, 30, 0, 7), snapshotId: ID })).toEqual({
    base: `ledger/20261217T183000.007Z-${ID}`,
    copy: `ledger/20261217T183000.007Z-${ID}.db`,
    manifest: `ledger/20261217T183000.007Z-${ID}.json`,
  });
  // 같은 날 다시 돌린 사본은 시각과 snapshotId가 달라 앞 사본의 이름을 덮지 않는다.
  const first = copyKeys({ takenAt: Date.UTC(2026, 11, 17, 3, 30), snapshotId: crypto.randomUUID() })!;
  const again = copyKeys({ takenAt: Date.UTC(2026, 11, 17, 3, 31), snapshotId: crypto.randomUUID() })!;
  expect(new Set([first.copy, first.manifest, again.copy, again.manifest]).size).toBe(4);
  const times = [Date.UTC(2026, 0, 1), Date.UTC(2026, 11, 31, 23, 59, 59, 999), Date.UTC(2025, 11, 31), Date.UTC(2026, 11, 17, 3, 30, 0, 1), Date.UTC(2026, 11, 17, 3, 30)];
  const names = times.map((takenAt) => copyKeys({ takenAt, snapshotId: ID })!.copy);
  expect([...names].sort()).toEqual([...times].sort((a, b) => a - b).map((takenAt) => copyKeys({ takenAt, snapshotId: ID })!.copy));
  for (const takenAt of times) expect(parseCopyKey(copyKeys({ takenAt, snapshotId: ID })!.manifest)).toMatchObject({ kind: "manifest", takenAt });
});

test("r2 이름: 접두사·확장자·날짜·대소문자가 다른 키는 이 작업의 것이 아니다", () => {
  const stamp = "20261217T183000.123Z";
  const foreign = [
    `other/${stamp}-${ID}.db`,
    `ledger/sub/${stamp}-${ID}.db`,
    `${stamp}-${ID}.db`,
    `LEDGER/${stamp}-${ID}.db`,
    `ledger/${stamp}-${ID}.db.bak`,
    `ledger/${stamp}-${ID}.sha256`,
    `ledger/${stamp}-${ID}.db `,
    `ledger/20261317T183000.123Z-${ID}.db`,
    `ledger/20261231T243000.123Z-${ID}.db`,
    `ledger/20261217T183000Z-${ID}.db`,
    `ledger/${stamp}-${ID.toUpperCase()}.db`,
    `ledger/${stamp}-not-a-uuid.db`,
    "ledger/notes.txt",
  ];
  expect(foreign.map(parseCopyKey)).toEqual(foreign.map(() => null));
});

test("r2 지울 대상: 14일 넘은 사본·짝 없는 객체만 짝 기록 먼저 지우고, 14일 이하·이번 사본·다른 꼴은 남긴다", () => {
  const now = Date.UTC(2026, 11, 17, 18, 30, 30);
  const base = (takenAt: number) => copyKeys({ takenAt, snapshotId: ID })!.base;
  const pair = (takenAt: number) => [`${base(takenAt)}.db`, `${base(takenAt)}.json`];
  const days = Array.from({ length: 21 }, (_, n) => now - 30_000 - n * DAY_MS);
  const exactly14 = now - RETENTION_MS;
  const orphanCopy = now - 16 * DAY_MS;
  const orphanManifest = now - 18 * DAY_MS;
  const youngOrphan = now - 2 * DAY_MS + 5;
  const foreign = ["ledger/notes.txt", `other/${base(now - 30 * DAY_MS).slice("ledger/".length)}.db`, `ledger/old/${base(now - 30 * DAY_MS).slice(7)}.db`];
  const keys = [...days.flatMap(pair), ...pair(exactly14), `${base(orphanCopy)}.db`, `${base(orphanManifest)}.json`, `${base(youngOrphan)}.db`, ...foreign];
  const plan = planPrune(keys.reverse(), { now, retentionMs: RETENTION_MS, keep: base(days[0]!) });
  // days[14]은 14일 + 30초 전이라 지우고, 정확히 14일 전은 남긴다.
  const doomed = [days[20]!, days[19]!, orphanManifest, days[18]!, days[17]!, orphanCopy, days[16]!, days[15]!, days[14]!].sort((a, b) => a - b);
  expect(plan.groups).toEqual(
    doomed.map((t) => (t === orphanCopy ? [`${base(t)}.db`] : t === orphanManifest ? [`${base(t)}.json`] : [`${base(t)}.json`, `${base(t)}.db`])),
  );
  // 남는 것: days[0..13] 열넷, 정확히 14일 전 하나, 2일 전의 짝 없는 .db 하나.
  expect(plan.kept).toBe(16);
});

test("r2 지울 대상: 모든 사본이 14일보다 오래돼도 짝 기록이 있는 가장 새 사본과 이번 사본은 남는다", () => {
  const now = Date.UTC(2026, 11, 17, 18, 30);
  const old = [40, 30, 20].map((d) => copyKeys({ takenAt: now - d * DAY_MS, snapshotId: crypto.randomUUID() })!);
  const newerOrphan = copyKeys({ takenAt: now - 15 * DAY_MS, snapshotId: crypto.randomUUID() })!;
  const keys = [...old.flatMap((k) => [k.copy, k.manifest]), newerOrphan.copy];
  const plan = planPrune(keys, { now, retentionMs: RETENTION_MS, keep: old[0]!.base });
  // 이번 사본(old[0])과 짝이 있는 가장 새 사본(old[2], 20일 전)은 남고, 짝 없는 더 새 .db는 가장 새 사본으로 세지 않는다.
  expect(plan.groups).toEqual([[old[1]!.manifest, old[1]!.copy], [newerOrphan.copy]]);
  expect(plan.kept).toBe(2);
});

test("r2 올리기: 사본·짝 기록을 PUT 한 번씩(multipart 없음) 올리고 되읽어 대조한 뒤, 14일 넘은 이 꼴의 객체만 지운다", async () => {
  const fake = await fakeS3();
  // 5MiB(Bun의 기본 partSize)를 넘는 크기. Bun.file을 넘기면 이 크기에서 multipart로 간다.
  const { path, header, data } = snapshotFile(24 * 1024 * 1024);
  const now = header.takenAt;
  const young = seed(fake, now - 13 * DAY_MS);
  const old = seed(fake, now - 15 * DAY_MS);
  const ancient = seed(fake, now - 40 * DAY_MS);
  const foreign = ["ledger/keep-me.db", "backups/20261101T000000.000Z-0f8fad5b-d9cb-469f-a165-70867728950e.db"];
  for (const key of foreign) fake.objects.set(key, new Uint8Array([9]));
  // 목록이 여러 쪽(continuation token)으로 나뉘어도 끝까지 읽는다.
  fake.pageSize = 3;
  const deps = depsFor(storeFor(fake), () => now);

  const uploaded = await uploadCopy(deps, path, header, now + 60_000);
  expect(uploaded).toEqual({ ok: true, keys: copyKeys(header)! });
  const keys = copyKeys(header)!;
  expect(fake.objects.get(keys.copy)).toEqual(data);
  expect(JSON.parse(new TextDecoder().decode(fake.objects.get(keys.manifest)))).toEqual({ protocol: MANIFEST_PROTOCOL, ...header });

  const pruned = await pruneCopies(deps, keys, RETENTION_MS, now + 60_000);
  expect(pruned).toEqual({ ok: true, deleted: 4, kept: 2 });
  expect([...fake.objects.keys()].sort()).toEqual([...foreign, keys.copy, keys.manifest, `${young}.db`, `${young}.json`].sort());
  expect([old, ancient].some((base) => [...fake.objects.keys()].some((key) => key.startsWith(base)))).toBe(false);

  // 가짜 수신점은 서명이 맞는 요청만 저장하므로 위 객체들이 서명 대조를 지난 증거다. 서명이 맞은 올리기는 이번 두 키의 PUT 한 번씩이고,
  // 서명과 상관없이 질의가 붙은 PUT·POST(multipart)는 하나도 없다.
  expect(fake.requests.filter((r) => r.signed && r.method !== "GET" && r.method !== "DELETE").map((r) => [r.method, r.key, r.query])).toEqual([
    ["PUT", keys.copy, ""],
    ["PUT", keys.manifest, ""],
  ]);
  expect(fake.requests.filter((r) => r.method === "POST" || (r.method === "PUT" && r.query !== ""))).toEqual([]);
  // 지우기는 대조가 끝난 뒤에만 왔다.
  const firstDelete = fake.requests.findIndex((r) => r.method === "DELETE");
  const lastVerify = fake.requests.findLastIndex((r) => r.method === "GET" && r.key === keys.manifest);
  expect(firstDelete).toBeGreaterThan(lastVerify);
});

test("r2 올리기: 자격이 거절되면 auth로 끝나고 객체가 생기지 않는다", async () => {
  const fake = await fakeS3();
  const { path, header } = snapshotFile();
  const outcome = await uploadCopy(depsFor(storeFor(fake, "wrong-secret")), path, header, Date.now() + 60_000);
  // 이번 키 지우기도 같은 자격이라 거절된다(failed). 그래도 객체가 없으니 남은 것은 없다.
  expect(outcome).toEqual({ ok: false, step: "put_copy", reason: "auth", cleanup: "failed" });
  expect([...fake.objects.keys()]).toEqual([]);
  expect(fake.requests.some((r) => r.signed)).toBe(false);
});

test("r2 올리기: 올리는 중에 연결이 끊기면 network로 끝나고 이번 키를 지워 사본이 남지 않는다", async () => {
  const fake = await fakeS3();
  const { path, header } = snapshotFile(1024 * 1024);
  const keys = copyKeys(header)!;
  fake.fault = (r) => (r.method === "PUT" && r.key === keys.copy ? { kind: "drop" } : undefined);
  const outcome = await uploadCopy(depsFor(storeFor(fake)), path, header, Date.now() + 60_000);
  expect(outcome).toEqual({ ok: false, step: "put_copy", reason: "network", cleanup: "removed" });
  expect([...fake.objects.keys()]).toEqual([]);
  expect(fake.requests.filter((r) => r.method === "DELETE").map((r) => r.key)).toEqual([keys.copy]);
});

test("r2 올리기: 되읽은 사본·짝 기록이 올린 것과 다르면 mismatch로 끝나고 이번 키를 모두 지운다", async () => {
  for (const which of ["copy", "manifest"] as const) {
    const fake = await fakeS3();
    const { path, header } = snapshotFile();
    const keys = copyKeys(header)!;
    fake.fault = (r) => (r.method === "PUT" && r.key === keys[which] ? { kind: "corrupt" } : undefined);
    const outcome = await uploadCopy(depsFor(storeFor(fake)), path, header, Date.now() + 60_000);
    expect([which, outcome]).toEqual([which, { ok: false, step: which === "copy" ? "verify_copy" : "verify_manifest", reason: "mismatch", cleanup: "removed" }]);
    expect([which, [...fake.objects.keys()]]).toEqual([which, []]);
  }
});

test("r2 올리기: 작업 폴더의 사본이 대조한 머리와 다르면 R2에 닿기 전에 source_mismatch로 끝난다", async () => {
  const fake = await fakeS3();
  const { path, header } = snapshotFile();
  const outcome = await uploadCopy(depsFor(storeFor(fake)), path, { ...header, sha256: "0".repeat(64) }, Date.now() + 60_000);
  expect(outcome).toEqual({ ok: false, step: "read_source", reason: "source_mismatch", cleanup: "none" });
  expect(fake.requests).toEqual([]);
});

test("r2 올리기: 기한 안에 답이 없으면 timeout으로 끝난다", async () => {
  const { path, header } = snapshotFile();
  const removed: string[] = [];
  const hanging: ObjectStore = {
    put: () => new Promise(() => {}),
    digest: () => new Promise(() => {}),
    list: () => new Promise(() => {}),
    remove: async (key) => {
      removed.push(key);
      return { ok: true, value: null };
    },
  };
  const outcome = await uploadCopy(depsFor(hanging), path, header, Date.now() + 50);
  expect(outcome).toEqual({ ok: false, step: "put_copy", reason: "timeout", cleanup: "removed" });
  expect(removed).toEqual([copyKeys(header)!.copy]);
  expect(await pruneCopies(depsFor(hanging), copyKeys(header)!, RETENTION_MS, Date.now() + 50)).toEqual({ ok: false, step: "list", reason: "timeout", deleted: 0, failed: 0 });
});

test("r2 지우기: 목록이 실패하거나 방금 올린 사본이 목록에 없으면 아무것도 지우지 않는다", async () => {
  const fake = await fakeS3();
  const { path, header } = snapshotFile();
  const now = header.takenAt;
  const old = seed(fake, now - 30 * DAY_MS);
  const deps = depsFor(storeFor(fake), () => now);
  expect((await uploadCopy(deps, path, header, now + 60_000)).ok).toBe(true);
  const keys = copyKeys(header)!;
  fake.fault = (r) => (r.method === "GET" && r.key === null ? { kind: "error", status: 500, code: "InternalError" } : undefined);
  expect(await pruneCopies(deps, keys, RETENTION_MS, now + 60_000)).toEqual({ ok: false, step: "list", reason: "other", deleted: 0, failed: 0 });
  fake.fault = () => undefined;
  const real = storeFor(fake);
  const blind: ObjectStore = { ...real, list: async (prefix) => {
    const listed = await real.list(prefix);
    return listed.ok ? { ok: true, value: listed.value.filter((key) => !key.startsWith(keys.base)) } : listed;
  } };
  expect(await pruneCopies({ ...deps, store: blind }, keys, RETENTION_MS, now + 60_000)).toEqual({ ok: false, step: "list", reason: "missing_new", deleted: 0, failed: 0 });
  expect(fake.requests.some((r) => r.method === "DELETE")).toBe(false);
  expect(fake.objects.has(`${old}.db`) && fake.objects.has(`${old}.json`)).toBe(true);
});

test("r2 지우기: 일부 지우기가 실패해도 나머지를 지우고, 짝 기록을 못 지운 사본은 사본도 남긴다", async () => {
  const fake = await fakeS3();
  const { path, header } = snapshotFile();
  const now = header.takenAt;
  const [a, b, c] = [20, 25, 30].map((d) => seed(fake, now - d * DAY_MS));
  const deps = depsFor(storeFor(fake), () => now);
  expect((await uploadCopy(deps, path, header, now + 60_000)).ok).toBe(true);
  fake.fault = (r) => (r.method === "DELETE" && r.key === `${b}.json` ? { kind: "error", status: 500, code: "InternalError" } : undefined);
  expect(await pruneCopies(deps, copyKeys(header)!, RETENTION_MS, now + 60_000)).toEqual({ ok: false, step: "delete", reason: "other", deleted: 4, failed: 2 });
  const left = [...fake.objects.keys()];
  expect(left.filter((key) => key.startsWith(b!)).sort()).toEqual([`${b}.db`, `${b}.json`]);
  expect(left.some((key) => key.startsWith(a!) || key.startsWith(c!))).toBe(false);
  expect(fake.requests.some((r) => r.method === "DELETE" && r.key === `${b}.db`)).toBe(false);
});

test("r2 자격 값: https origin만 받고 앞뒤 공백을 뗀다. 경로·질의·사용자 정보·평문 http·가운데 공백은 거절한다", () => {
  const ok = { accessKeyId: "AK\n", secretAccessKey: " s3cr3t ", endpoint: "https://acct.r2.cloudflarestorage.com\n" };
  expect(r2ConfigOf(ok, "bkt")).toEqual({ accessKeyId: "AK", secretAccessKey: "s3cr3t", endpoint: "https://acct.r2.cloudflarestorage.com", bucket: "bkt" });
  const bad = [
    { ...ok, endpoint: "http://acct.r2.cloudflarestorage.com" },
    { ...ok, endpoint: "https://acct.r2.cloudflarestorage.com/bkt" },
    { ...ok, endpoint: "https://acct.r2.cloudflarestorage.com?x=1" },
    { ...ok, endpoint: "https://u:p@acct.r2.cloudflarestorage.com" },
    { ...ok, endpoint: "http://localhost:9000" },
    { ...ok, endpoint: "acct.r2.cloudflarestorage.com" },
    { ...ok, accessKeyId: "" },
    { ...ok, secretAccessKey: "a b" },
    { ...ok, secretAccessKey: "a\u0000b" },
  ];
  expect(bad.map((values) => r2ConfigOf(values, "bkt"))).toEqual(bad.map(() => null));
});

test("r2 환경: 차트가 주는 이름 셋(자격 폴더·버킷·보관 일수)을 읽고, 꼴이 틀리면 그 이름을 invalid로 돌려준다", () => {
  // 차트(homelab platform/olive/templates/ledger-copy.yaml)의 env 이름과 값 꼴.
  const env: Record<string, string> = {
    OLIVE_SUPERVISOR_ADDR: "10.0.0.1:8443",
    OLIVE_SUPERVISOR_SERVER_NAME: "supervisor.olive",
    OLIVE_SUPERVISOR_URI: "spiffe://olive.internal/ns/olive-control/supervisor",
    OLIVE_TLS_DIR: "/var/run/olive/tls",
    OLIVE_TRUST_DIR: "/var/run/olive/trust",
    OLIVE_LEDGER_COPY_R2_DIR: "/var/run/olive/r2",
    OLIVE_LEDGER_COPY_BUCKET: "homelab-olive-ledger",
    OLIVE_LEDGER_COPY_RETENTION_DAYS: "14",
  };
  expect<string[]>([...LEDGER_COPY_ENV].sort()).toEqual(Object.keys(env).sort());
  const parsed = jobSettingsFromEnv(env);
  expect(parsed.ok && parsed.settings.r2).toEqual({
    files: { accessKeyId: "/var/run/olive/r2/R2_ACCESS_KEY_ID", secretAccessKey: "/var/run/olive/r2/R2_SECRET_ACCESS_KEY", endpoint: "/var/run/olive/r2/R2_ENDPOINT" },
    bucket: "homelab-olive-ledger",
    retentionMs: RETENTION_MS,
  });
  const cases: [string, string][] = [
    ["OLIVE_LEDGER_COPY_R2_DIR", "r2"],
    ["OLIVE_LEDGER_COPY_BUCKET", "Homelab_Ledger"],
    ["OLIVE_LEDGER_COPY_BUCKET", "ab"],
    ["OLIVE_LEDGER_COPY_RETENTION_DAYS", "0"],
    ["OLIVE_LEDGER_COPY_RETENTION_DAYS", "14d"],
    ["OLIVE_LEDGER_COPY_RETENTION_DAYS", "-1"],
    ["OLIVE_LEDGER_COPY_RETENTION_DAYS", "014"],
  ];
  for (const [name, value] of cases) expect([name, value, jobSettingsFromEnv({ ...env, [name]: value })]).toEqual([name, value, { ok: false, name, problem: "invalid" }]);
  for (const name of ["OLIVE_LEDGER_COPY_R2_DIR", "OLIVE_LEDGER_COPY_BUCKET", "OLIVE_LEDGER_COPY_RETENTION_DAYS"]) {
    expect(jobSettingsFromEnv({ ...env, [name]: "" })).toEqual({ ok: false, name, problem: "missing" });
  }
});

test("r2 상한: 사본 상한이 R2의 PUT 한 번 상한(5GiB) 안이다", () => {
  expect(SINGLE_PUT_MAX_BYTES).toBe(5 * 1024 ** 3);
  expect(LEDGER_COPY_MAX_BYTES).toBeLessThanOrEqual(SINGLE_PUT_MAX_BYTES);
});
