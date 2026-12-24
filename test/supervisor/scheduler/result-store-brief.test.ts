// 결과 보관소의 작업 질문 기록(v3 머리) 시험: 실제 파일 백엔드에서 보관·같은 질문의 재보관·다른 질문과 다른 종류를 덮지 않음, 읽기의 갈래
// (없음·바뀜·기한 지남·모름), 다른 종류의 읽기·정리가 질문을 건드리지 않음, 기한 정리(끝난 입력의 질문, 확인하지 못한 기록, 임시 사본, 폴더 fsync 실패).
// 기대하는 digest는 node:crypto로 질문 글의 UTF-8 바이트에서 따로 계산한다. ID·시각·글은 이 시험이 지어낸 값이다.
import { expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { VALUE_MAX_BYTES } from "../../../src/contract/session-io/index.ts";
import { createFileResultBackend, nodeFilePort } from "../../../src/supervisor/scheduler/result-store-file.ts";
import {
  BRIEF_MAX_BYTES,
  type BriefStoreInput,
  briefPlace,
  listStored,
  readBrief,
  readStored,
  type ResultBackend,
  storeBrief,
  storeReply,
  storeResult,
  sweepBriefs,
  sweepReplies,
  sweepStored,
} from "../../../src/supervisor/scheduler/result-store.ts";
import { tempDir } from "../../ledger/helpers.ts";

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const sha = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const text = (s: string) => new TextEncoder().encode(s);
const QUESTION = "파드가 재시작을 반복하는 원인을 찾는다";

function store(files = nodeFilePort): { backend: ResultBackend; dir: string } {
  const dir = tempDir();
  const made = createFileResultBackend({ dir, maxRecordBytes: 20_480, files });
  if (made.status !== "ok") throw new Error("backend");
  return { backend: made.backend, dir };
}

const brief = (over: Partial<BriefStoreInput> = {}): BriefStoreInput => ({
  owner: randomUUID(),
  retryKey: "start_worker:x:diagnose",
  body: text(QUESTION),
  now: NOW,
  expiresAt: NOW + 168 * HOUR,
  ...over,
});
function stored(backend: ResultBackend, input: BriefStoreInput) {
  const answer = storeBrief(backend, input);
  if (answer.status !== "stored") throw new Error(JSON.stringify(answer));
  return answer;
}
const fileOf = (dir: string, ref: string) => join(dir, ref.slice("results/".length));
const none = { ended: () => ({ known: true as const, value: [] }) };
const swept = (over = {}) => ({ status: "ok" as const, deleted: [], failed: [], unverified: [], endings: "applied" as const, ...over });

test("질문 보관: 참조와 질문 바이트의 digest를 내고 같은 바이트로 읽힌다. 같은 질문은 늦게 다시 넣어도 한 벌이고 처음 기한 그대로다", () => {
  const { backend, dir } = store();
  const input = brief();
  const first = stored(backend, input);
  expect(first).toEqual({ status: "stored", ref: first.ref, digest: sha(QUESTION), expiresAt: NOW + 168 * HOUR, created: true });
  expect(first.ref).toMatch(/^results\/[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  expect(briefPlace({ owner: input.owner, retryKey: input.retryKey, body: input.body })).toEqual({ ref: first.ref, digest: first.digest });
  const read = readBrief(backend, { ref: first.ref, owner: input.owner, digest: first.digest, now: NOW });
  if (read.status !== "ok") throw new Error(read.status);
  expect(new TextDecoder().decode(read.bytes)).toBe(QUESTION);
  expect({ digest: read.digest, expiresAt: read.expiresAt }).toEqual({ digest: sha(QUESTION), expiresAt: NOW + 168 * HOUR });

  expect(storeBrief(backend, { ...input, now: NOW + HOUR, expiresAt: NOW + 169 * HOUR })).toEqual({ ...first, created: false });
  expect(readdirSync(dir)).toEqual([first.ref.slice("results/".length)]);
  // 소유자와 재시도 키는 원래 값으로 남지 않는다.
  const raw = readFileSync(fileOf(dir, first.ref), "utf8");
  expect(raw).not.toContain(input.owner);
  expect(raw).not.toContain(input.retryKey);
});

test("질문 보관: 같은 키의 다른 질문, 다른 키나 다른 소유자의 같은 질문은 서로 다른 자리라 앞의 질문을 덮지 않는다", () => {
  const { backend } = store();
  const input = brief();
  const others = [input, { ...input, body: text("다른 질문") }, { ...input, retryKey: "start_worker:x:rebut" }, { ...input, owner: randomUUID() }];
  const answers = others.map((each) => stored(backend, each));
  expect(new Set(answers.map((a) => a.ref)).size).toBe(4);
  others.forEach((each, i) => {
    const a = answers[i]!;
    expect(readBrief(backend, { ref: a.ref, owner: each.owner, digest: a.digest, now: NOW })).toMatchObject({ status: "ok", bytes: each.body });
  });
});

test("질문 보관 거절: 꼴, 빈 글, 상한(16,384바이트는 받고 +1은 too_large), 이미 기한이 지난 자리. 상한은 값 틀 하나에 든다", () => {
  const { backend, dir } = store();
  expect(BRIEF_MAX_BYTES).toBe(16_384);
  expect(BRIEF_MAX_BYTES).toBeLessThanOrEqual(VALUE_MAX_BYTES);
  expect(storeBrief(backend, brief({ body: new Uint8Array(BRIEF_MAX_BYTES + 1).fill(0x61) }))).toEqual({ status: "rejected", reason: "too_large" });
  for (const bad of [{ owner: "x" }, { retryKey: "" }, { retryKey: "a b" }, { retryKey: "x".repeat(201) }, { body: new Uint8Array(0) }, { now: -1 }, { expiresAt: NOW }, { extra: 1 }]) {
    expect(storeBrief(backend, { ...brief(), ...bad } as BriefStoreInput), JSON.stringify(bad)).toEqual({ status: "rejected", reason: "invalid_input" });
  }
  expect(readdirSync(dir)).toEqual([]);
  expect(storeBrief(backend, brief({ body: new Uint8Array(BRIEF_MAX_BYTES).fill(0x61) }))).toMatchObject({ status: "stored" });
  const input = brief({ expiresAt: NOW + HOUR });
  stored(backend, input);
  expect(storeBrief(backend, { ...input, now: NOW + HOUR, expiresAt: NOW + 2 * HOUR })).toEqual({ status: "rejected", reason: "expired" });
});

test("질문 보관: 넣기 장애와 넣은 뒤 다르게 읽히는 자리는 참조 없는 unknown이고, 다른 종류가 있는 자리는 conflict이며 그 바이트를 바꾸지 않는다", () => {
  const { backend, dir } = store();
  const input = brief();
  expect(storeBrief({ ...wrap(backend), putNew: () => ({ status: "unknown" }) }, input)).toEqual({ status: "unknown" });
  expect(storeBrief({ ...wrap(backend), read: () => ({ status: "unknown" }) }, input)).toEqual({ status: "unknown" });
  expect(readdirSync(dir)).toEqual([]);

  const body = text("작업자 결과");
  const worker = storeResult(backend, { runId: randomUUID(), owner: randomUUID(), digest: sha(body), body, now: NOW });
  if (worker.status !== "stored") throw new Error("worker");
  const place = briefPlace({ owner: input.owner, retryKey: input.retryKey, body: input.body })!;
  renameSync(fileOf(dir, worker.ref), fileOf(dir, place.ref));
  const before = readFileSync(fileOf(dir, place.ref));
  expect(storeBrief(backend, input)).toEqual({ status: "conflict" });
  expect(readFileSync(fileOf(dir, place.ref)).equals(before)).toBe(true);
});

// 파일 백엔드의 메서드를 하나씩 바꿔 끼울 수 있는 사본.
function wrap(backend: ResultBackend): ResultBackend {
  return {
    putNew: (key, bytes) => backend.putNew(key, bytes),
    read: (key) => backend.read(key),
    readRange: (key, offset, length) => backend.readRange(key, offset, length),
    remove: (key) => backend.remove(key),
    has: (key) => backend.has(key),
    keys: (prefix) => backend.keys(prefix),
    pendingKeys: (prefix) => backend.pendingKeys!(prefix),
    readPendingRange: (key, offset, length) => backend.readPendingRange!(key, offset, length),
    sync: () => backend.sync!(),
  };
}

test("질문 읽기: 남의 것·없는 것·다른 종류는 absent, 바뀐 바이트와 다른 digest는 corrupt, 꼴은 invalid, 장애는 unknown이다", () => {
  const { backend, dir } = store();
  const input = brief();
  const a = stored(backend, input);
  const query = { ref: a.ref, owner: input.owner, digest: a.digest, now: NOW };
  expect(readBrief(backend, { ...query, owner: randomUUID() })).toEqual({ status: "absent" });
  expect(readBrief(backend, { ...query, ref: `results/${randomUUID()}` })).toEqual({ status: "absent" });
  expect(readBrief(backend, { ...query, digest: sha("다른 질문") })).toEqual({ status: "corrupt" });
  for (const bad of [{ ref: `inbox/${randomUUID()}` }, { ref: "../x" }, { owner: "x" }, { digest: "latest" }, { now: -1 }]) {
    expect(readBrief(backend, { ...query, ...bad }), JSON.stringify(bad)).toEqual({ status: "invalid" });
  }
  expect(readBrief({ ...wrap(backend), read: () => ({ status: "unknown" }) }, query)).toEqual({ status: "unknown" });
  const body = text("작업자 결과");
  const worker = storeResult(backend, { runId: randomUUID(), owner: input.owner, digest: sha(body), body, now: NOW });
  if (worker.status !== "stored") throw new Error("worker");
  expect(readBrief(backend, { ...query, ref: worker.ref, digest: sha(body) })).toEqual({ status: "absent" });

  const path = fileOf(dir, a.ref);
  const good = readFileSync(path);
  const flipped = Uint8Array.from(good);
  flipped[flipped.length - 1]! ^= 1;
  for (const [name, bytes] of [["끝 바이트를 바꿈", flipped], ["끝을 자름", good.subarray(0, good.length - 1)], ["뒤에 더함", Buffer.concat([good, Buffer.from("!")])]] as const) {
    writeFileSync(path, bytes);
    expect(readBrief(backend, query), name).toEqual({ status: "corrupt" });
    expect(storeBrief(backend, input), name).toEqual({ status: "unknown" });
    expect(readFileSync(path).equals(Buffer.from(bytes)), name).toBe(true);
  }
  // 온전한 다른 질문의 기록을 이 자리로 옮겨도 이 질문으로 읽히지 않는다.
  const other = stored(backend, { ...input, body: text("다른 질문") });
  writeFileSync(path, readFileSync(fileOf(dir, other.ref)));
  expect(readBrief(backend, { ...query, digest: other.digest })).toEqual({ status: "corrupt" });
  writeFileSync(path, good);
  expect(readBrief(backend, query)).toMatchObject({ status: "ok" });
});

test("다른 종류의 읽기와 정리: 작업자 결과 읽기는 질문을 없는 것으로 답하고, 목록은 brief로 따로 내며, 두 정리는 질문을 지우지 않는다", () => {
  const { backend, dir } = store();
  const input = brief({ expiresAt: NOW + 1 });
  const a = stored(backend, input);
  const gate = { readable: () => ({ known: true as const, value: true }) };
  expect(readStored({ backend, gate }, { ref: a.ref, owner: input.owner, digest: a.digest })).toEqual({ status: "absent" });
  expect(listStored(backend)).toEqual({ status: "ok", entries: [{ ref: a.ref, state: "brief", storedAt: NOW, expiresAt: NOW + 1 }] });
  expect(sweepStored(backend, { keep: [], before: NOW + 1_000 * HOUR })).toEqual({ status: "ok", deleted: [], failed: [], unverified: [] });
  expect(sweepReplies(backend, { registered: [], now: NOW + 1_000 * HOUR, orphanBefore: NOW + 1_000 * HOUR }, { close: (ids) => ids })).toEqual({ status: "ok", deleted: [], failed: [], mismatched: [] });
  expect(existsSync(fileOf(dir, a.ref))).toBe(true);
});

test("질문 읽기: 기한 정각부터 파일이 남아 있어도 바이트 없이 expired다. 남의 것은 기한이 지나도 absent다", () => {
  const { backend, dir } = store();
  const input = brief({ expiresAt: NOW + HOUR });
  const a = stored(backend, input);
  const read = (now: number, owner = input.owner) => readBrief(backend, { ref: a.ref, owner, digest: a.digest, now });
  expect(read(NOW + HOUR - 1)).toMatchObject({ status: "ok" });
  expect(read(NOW + HOUR)).toEqual({ status: "expired" });
  expect(read(NOW + HOUR, randomUUID())).toEqual({ status: "absent" });
  expect(existsSync(fileOf(dir, a.ref))).toBe(true);
});

test("질문 정리: 기한 정각부터 지우고 1밀리초 전에는 남긴다. 끝난 입력의 질문은 기한 전에도 지우며, 작업자 결과와 답 글은 그대로다", () => {
  const { backend, dir } = store();
  const due = stored(backend, brief({ expiresAt: NOW + HOUR }));
  const early = stored(backend, brief({ expiresAt: NOW + HOUR + 1 }));
  const forgotten = brief();
  const second = stored(backend, { ...forgotten, retryKey: "start_worker:x:rebut" });
  const first = stored(backend, forgotten);
  const body = text("작업자 결과");
  const owner = forgotten.owner;
  const worker = storeResult(backend, { runId: randomUUID(), owner, digest: sha(body), body, now: NOW });
  const reply = storeReply(backend, { outputJobId: randomUUID(), inputJobId: owner, digest: sha(body), body, now: NOW, expiresAt: NOW + 1 });
  if (worker.status !== "stored" || reply.status !== "stored") throw new Error("준비");
  const asked: number[] = [];
  const endings = { ended: (now: number) => (asked.push(now), { known: true as const, value: [randomUUID(), owner] }) };
  expect(sweepBriefs(backend, { now: NOW + HOUR }, none)).toEqual(swept({ deleted: [due.ref] }));
  expect(sweepBriefs(backend, { now: NOW + HOUR }, endings)).toEqual(swept({ deleted: [first.ref, second.ref].sort() }));
  expect(asked).toEqual([NOW + HOUR]);
  expect(readdirSync(dir).sort()).toEqual([early.ref, worker.ref, reply.ref].map((ref) => ref.slice(8)).sort());
});

test("질문 정리: 끝난 입력을 모르면(모름·던짐·꼴 밖) 그렇다고 알리고, 기한이 지난 질문은 그래도 지운다", () => {
  const broken = [
    () => ({ known: false }),
    () => ({ known: true, value: "all" }),
    () => ({ known: true, value: ["x"] }),
    () => {
      throw new Error("장부");
    },
  ];
  for (const ended of broken) {
    const { backend, dir } = store();
    const due = stored(backend, brief({ expiresAt: NOW + HOUR }));
    const early = stored(backend, brief({ expiresAt: NOW + HOUR + 1 }));
    expect(sweepBriefs(backend, { now: NOW + HOUR }, { ended } as never), String(ended)).toEqual(swept({ deleted: [due.ref], endings: "unknown" }));
    expect(readdirSync(dir)).toEqual([early.ref.slice(8)]);
  }
});

test("질문 정리: 폴더를 내리지 못하거나 목록을 못 읽으면 unknown이고 아무것도 지우지 않는다. 지웠는지 확인하지 못하면 failed다", () => {
  const { backend, dir } = store();
  const a = stored(backend, brief({ expiresAt: NOW + 1 }));
  const now = NOW + HOUR;
  expect(sweepBriefs({ ...wrap(backend), sync: () => ({ status: "unknown" }) }, { now }, none)).toEqual({ status: "unknown" });
  expect(sweepBriefs({ ...wrap(backend), keys: () => ({ status: "unknown" }) }, { now }, none)).toEqual({ status: "unknown" });
  expect(sweepBriefs(backend, { now: -1 }, none)).toEqual({ status: "invalid" });
  expect(readdirSync(dir)).toHaveLength(1);
  expect(sweepBriefs({ ...wrap(backend), remove: () => ({ status: "unknown" }) }, { now }, none)).toEqual(swept({ failed: [a.ref] }));
  expect(sweepBriefs(backend, { now }, none)).toEqual(swept({ deleted: [a.ref] }));
});

const pend = (dir: string, ref: string) => renameSync(fileOf(dir, ref), join(dir, `.${ref.slice(8)}.partial`));

test("질문 정리: 최종 이름을 붙이기 전에 끊긴 임시 사본도 기한이 지났거나 입력이 끝났으면 지우고, 기한 전과 다른 종류의 임시 사본은 남긴다", () => {
  const { backend, dir } = store();
  const due = stored(backend, brief({ expiresAt: NOW + 1 }));
  const early = stored(backend, brief({ expiresAt: NOW + HOUR }));
  const forgotten = brief({ expiresAt: NOW + HOUR });
  const gone = stored(backend, forgotten);
  const body = text("작업자 결과");
  const worker = storeResult(backend, { runId: randomUUID(), owner: randomUUID(), digest: sha(body), body, now: NOW });
  const reply = storeReply(backend, { outputJobId: randomUUID(), inputJobId: randomUUID(), digest: sha(body), body, now: NOW, expiresAt: NOW + 1 });
  if (worker.status !== "stored" || reply.status !== "stored") throw new Error("준비");
  for (const ref of [due.ref, early.ref, gone.ref, worker.ref, reply.ref]) pend(dir, ref);
  const answer = sweepBriefs(backend, { now: NOW + 1 }, { ended: () => ({ known: true, value: [forgotten.owner] }) });
  expect(answer).toEqual(swept({ deleted: expect.arrayContaining([due.ref, gone.ref]) as never }));
  expect(readdirSync(dir).sort()).toEqual([early.ref, worker.ref, reply.ref].map((ref) => `.${ref.slice(8)}.partial`).sort());
});

test("질문 정리: 머리를 못 읽은 기록, 머리가 손상된 기록, 머리 전에 끊긴 임시 사본은 지우지 않고 unverified로 알린다", () => {
  const { backend, dir } = store();
  const now = NOW + 1_000 * HOUR;
  const unread = stored(backend, brief());
  const damaged = stored(backend, brief());
  const cut = stored(backend, brief());
  const unreadPending = stored(backend, brief());
  writeFileSync(fileOf(dir, damaged.ref), readFileSync(fileOf(dir, damaged.ref)).subarray(0, 40));
  writeFileSync(fileOf(dir, cut.ref), readFileSync(fileOf(dir, cut.ref)).subarray(0, 40));
  pend(dir, cut.ref);
  pend(dir, unreadPending.ref);
  const keyOf = (ref: string) => ref.replace("results/", "result/");
  const failing: ResultBackend = {
    ...wrap(backend),
    readRange: (key, offset, length) => (key === keyOf(unread.ref) ? { status: "unknown" } : backend.readRange(key, offset, length)),
    readPendingRange: (key, offset, length) => (key === keyOf(unreadPending.ref) ? { status: "unknown" } : backend.readPendingRange!(key, offset, length)),
  };
  const answer = sweepBriefs(failing, { now }, none);
  if (answer.status !== "ok") throw new Error(answer.status);
  expect({ ...answer, unverified: [...answer.unverified].sort() }).toEqual(swept({ unverified: [unread.ref, damaged.ref, cut.ref, unreadPending.ref].sort() }));
  expect(readdirSync(dir)).toHaveLength(4);
});
