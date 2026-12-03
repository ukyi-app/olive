// 결과 보관소의 감독 답 글 기록(v2 머리, D-233) 시험: 실제 파일 백엔드에서 보관(배타 생성·다시 읽어 대조)·같은 자리 재보관·충돌,
// 작업자 결과와 다른 자리·다른 종류의 충돌을 덮거나 지우지 않음, 조각 읽기의 대조(종류·자리·입력·digest·기한), 작업자 쪽 읽기·목록·
// 고아 정리가 답 글을 작업자 결과로 내거나 지우지 않음, 답 글 정리(닫힌 등록·고아·.partial·등록 없는 임시 사본·자리 검증).
// ID·digest·시각·내용은 이 시험이 지어낸 값이다.
import { expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createFileResultBackend, nodeFilePort } from "../../../src/supervisor/scheduler/result-store-file.ts";
import {
  listStored,
  REPLY_MAX_BYTES,
  type ReplyReadInput,
  readCandidate,
  readReply,
  readStored,
  type ReplySweepInput,
  type ResultBackend,
  storeReply,
  storeResult,
  sweepReplies,
  sweepStored,
} from "../../../src/supervisor/scheduler/result-store.ts";

// 보관소만 보는 시험의 만료 관측 포트: 물은 등록을 모두 닫혔다고 낸다(장부와 잇는 길은 reply-candidates.test.ts가 본다).
const sweepAll = (backend: ResultBackend, input: ReplySweepInput) => sweepReplies(backend, input, { close: (jobIds) => jobIds });
import { tempDir } from "../../ledger/helpers.ts";

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const id = () => randomUUID();
const text = (s: string) => new TextEncoder().encode(s);

function backend(): { backend: ResultBackend; dir: string } {
  const dir = tempDir();
  const made = createFileResultBackend({ dir, maxRecordBytes: 64 * 1024 });
  if (made.status !== "ok") throw new Error("backend");
  return { backend: made.backend, dir };
}

const reply = (over: Partial<Parameters<typeof storeReply>[1]> = {}) => {
  const body = over.body ?? text('{"v":1,"text":"시험 답입니다."}');
  return { outputJobId: id(), inputJobId: id(), digest: sha(body), body, now: NOW, expiresAt: NOW + HOUR, ...over };
};

const readInput = (r: ReturnType<typeof reply>, ref: string, over: Partial<ReplyReadInput> = {}): ReplyReadInput => ({
  ref,
  outputJobId: r.outputJobId,
  inputJobId: r.inputJobId,
  digest: r.digest,
  closesAt: r.expiresAt,
  now: NOW,
  offset: 0,
  length: 32 * 1024,
  maxChunkBytes: 32 * 1024,
  maxContentBytes: 1024 * 1024,
  ...over,
});

test("보관: 닫힌 v2 머리로 한 벌 두고 다시 읽어 맞을 때만 참조를 낸다. 같은 출력·입력·digest·기한이면 같은 참조(created: false), 하나라도 다르면 conflict이고 앞의 것은 그대로다", () => {
  const { backend: b, dir } = backend();
  const r = reply();
  const first = storeReply(b, r);
  expect(first).toMatchObject({ status: "stored", created: true });
  const ref = (first as { ref: string }).ref;
  expect(ref).toMatch(/^results\/[0-9a-f-]{36}$/);
  // 파일 하나, 임시 이름 없음. 머리는 정한 여덟 칸뿐이다.
  expect(readdirSync(dir)).toEqual([ref.slice("results/".length)]);
  const raw = b.read(`result/${ref.slice(8)}`) as { status: "ok"; bytes: Uint8Array };
  const headLength = new DataView(raw.bytes.buffer, raw.bytes.byteOffset, 4).getUint32(0);
  const head = JSON.parse(new TextDecoder().decode(raw.bytes.subarray(4, 4 + headLength)));
  expect(Object.keys(head).sort()).toEqual(["digest", "expires_at", "input_tag", "kind", "output_job_id", "size", "stored_at", "v"]);
  expect(head).toMatchObject({ v: 2, kind: "supervisor_reply", output_job_id: r.outputJobId, digest: r.digest, size: r.body.length, stored_at: NOW, expires_at: NOW + HOUR });
  expect(head.input_tag).toBe(sha(new TextEncoder().encode(`olive/result-store/v2/supervisor-reply-input\u0000${r.inputJobId}`)));

  // 재보관: 늦은 시각이어도 같은 자리·같은 기한(늘리지 않는다).
  expect(storeReply(b, { ...r, now: NOW + 5 })).toEqual({ status: "stored", ref, created: false });
  const other = text('{"v":1,"text":"다른 답"}');
  for (const changed of [{ inputJobId: id() }, { body: other, digest: sha(other) }, { expiresAt: NOW + 2 * HOUR }]) {
    expect(storeReply(b, { ...r, ...changed })).toEqual({ status: "conflict" });
  }
  expect(readReply(b, readInput(r, ref))).toMatchObject({ status: "ok", total: r.body.length });
  expect(readdirSync(dir).length).toBe(1);
});

test("보관 거절: 꼴, 빈 본문, 기한이 now 이하, digest 불일치, 상한(16,384바이트는 받고 +1은 too_large)", () => {
  const { backend: b } = backend();
  expect(REPLY_MAX_BYTES).toBe(16_384);
  const max = new Uint8Array(REPLY_MAX_BYTES).fill(0x61);
  expect(storeReply(b, reply({ body: max, digest: sha(max) }))).toMatchObject({ status: "stored" });
  const over = new Uint8Array(REPLY_MAX_BYTES + 1).fill(0x61);
  expect(storeReply(b, reply({ body: over, digest: sha(over) }))).toEqual({ status: "rejected", reason: "too_large" });
  expect(storeReply(b, reply({ digest: "0".repeat(64) }))).toEqual({ status: "rejected", reason: "digest_mismatch" });
  expect(storeReply(b, reply({ expiresAt: NOW }))).toEqual({ status: "rejected", reason: "invalid_input" });
  expect(storeReply(b, reply({ outputJobId: "x" }))).toEqual({ status: "rejected", reason: "invalid_input" });
  expect(storeReply(b, { ...reply(), body: new Uint8Array(0), digest: sha(new Uint8Array(0)) })).toEqual({ status: "rejected", reason: "invalid_input" });
  expect(storeReply(b, { ...reply(), path: "/tmp/x" } as never)).toEqual({ status: "rejected", reason: "invalid_input" });
});

test("자리: 같은 UUID라도 작업자 결과(실행 ID)와 답 글(출력 job_id)은 다른 도메인의 자리다. 작업자 결과가 있는 자리에 답 글을 넣으면 conflict이고 덮거나 지우지 않는다", () => {
  const { backend: b } = backend();
  const shared = id();
  const worker = text("작업자 결과");
  const kept = storeResult(b, { runId: shared, owner: id(), digest: sha(worker), body: worker, now: NOW });
  const r = reply({ outputJobId: shared });
  const mine = storeReply(b, r);
  expect(kept.status).toBe("stored");
  expect(mine.status).toBe("stored");
  expect((mine as { ref: string }).ref).not.toBe((kept as { ref: string }).ref);

  // 다른 종류가 답 글 자리에 있다(작업자 결과의 바이트를 그 키로 옮겨 놓음): conflict, 그 바이트는 그대로다.
  const target = reply();
  const probe = backend();
  const probeStored = storeReply(probe.backend, target) as { ref: string };
  const workerBytes = (b.read(`result/${(kept as { ref: string }).ref.slice(8)}`) as { bytes: Uint8Array }).bytes;
  const key = `result/${probeStored.ref.slice(8)}`;
  expect(probe.backend.remove(key).status).toBe("removed");
  expect(probe.backend.putNew(key, workerBytes).status).toBe("stored");
  expect(storeReply(probe.backend, target)).toEqual({ status: "conflict" });
  expect(probe.backend.read(key)).toEqual({ status: "ok", bytes: workerBytes });
  // 읽기는 그 자리의 머리가 답 글이 아니라서 손상이다(내주지 않는다).
  expect(readReply(probe.backend, readInput(target, probeStored.ref))).toEqual({ status: "corrupt" });
});

test("읽기: 종류·자리·digest가 등록과 다르면 corrupt, 온전한 기록이 다른 입력의 것이면 unavailable, 기한(등록과 머리 중 이른 쪽)은 정각부터 unavailable, 파일이 없으면 unavailable, 백엔드 장애는 unknown", () => {
  const { backend: b, dir } = backend();
  const r = reply();
  const ref = (storeReply(b, r) as { ref: string }).ref;
  expect(readReply(b, readInput(r, ref, { now: NOW + HOUR - 1 }))).toMatchObject({ status: "ok" });
  expect(readReply(b, readInput(r, ref, { now: NOW + HOUR }))).toEqual({ status: "unavailable" });
  // 등록이 더 일찍 닫힌다(입력의 원문 만료가 당겨짐).
  expect(readReply(b, readInput(r, ref, { closesAt: NOW + 10, now: NOW + 9 }))).toMatchObject({ status: "ok" });
  expect(readReply(b, readInput(r, ref, { closesAt: NOW + 10, now: NOW + 10 }))).toEqual({ status: "unavailable" });
  // 등록이 머리보다 늦게 닫혀도 머리의 기한에서 닫힌다.
  expect(readReply(b, readInput(r, ref, { closesAt: NOW + 2 * HOUR, now: NOW + HOUR }))).toEqual({ status: "unavailable" });
  expect(readReply(b, readInput(r, ref, { inputJobId: id() }))).toEqual({ status: "unavailable" });
  expect(readReply(b, readInput(r, ref, { digest: "a".repeat(64) }))).toEqual({ status: "corrupt" });
  expect(readReply(b, readInput(r, ref, { outputJobId: id() }))).toEqual({ status: "corrupt" });
  expect(readReply(b, readInput(r, ref, { offset: r.body.length }))).toEqual({ status: "invalid" });
  expect(readReply(b, readInput(r, ref, { offset: 3 }))).toEqual({ status: "ok", total: r.body.length, offset: 3, bytes: r.body.slice(3) });
  const broken: ResultBackend = { ...b, read: () => ({ status: "unknown" }) };
  expect(readReply(broken, readInput(r, ref))).toEqual({ status: "unknown" });
  // 본문 한 바이트를 바꾼다(머리는 그대로).
  const file = join(dir, ref.slice(8));
  const bytes = (b.read(`result/${ref.slice(8)}`) as { bytes: Uint8Array }).bytes.slice();
  bytes[bytes.length - 1] ^= 1;
  expect(b.remove(`result/${ref.slice(8)}`).status).toBe("removed");
  writeFileSync(file, bytes);
  expect(readReply(b, readInput(r, ref))).toEqual({ status: "corrupt" });
  expect(b.remove(`result/${ref.slice(8)}`).status).toBe("removed");
  expect(readReply(b, readInput(r, ref))).toEqual({ status: "unavailable" });
});

test("작업자 쪽: readStored·readCandidate는 답 글을 작업자 결과로 내지 않고, listStored는 reply로 따로 내며, sweepStored는 답 글을 지우지도 사람이 볼 것으로 세지도 않는다", () => {
  const { backend: b } = backend();
  const r = reply();
  const ref = (storeReply(b, r) as { ref: string }).ref;
  expect(readStored({ backend: b, gate: { readable: () => ({ known: true, value: true }) } }, { ref, owner: r.inputJobId, digest: r.digest })).toEqual({ status: "absent" });
  const worker = readCandidate(
    { backend: b, gate: { readable: () => ({ known: true, value: true }) }, candidates: { candidate: () => ({ known: true, value: { ref } }) } },
    { digest: r.digest, offset: 0, length: 1024, maxChunkBytes: 1024, maxContentBytes: 4096 },
  );
  expect(worker.status).not.toBe("ok");
  expect(listStored(b)).toEqual({ status: "ok", entries: [{ ref, state: "reply", outputJobId: r.outputJobId, storedAt: NOW, expiresAt: NOW + HOUR }] });
  expect(sweepStored(b, { keep: [], before: NOW + 10 * HOUR })).toEqual({ status: "ok", deleted: [], failed: [], unverified: [] });
  expect(listStored(b)).toMatchObject({ status: "ok", entries: [{ ref }] });
});

// 장부 보존 목록 한 줄과 같은 꼴(frontDoorReplyRetention).
const row = (r: ReturnType<typeof reply>, ref: string, closesAt: number, closed = false) => ({ ref, jobId: r.outputJobId, inputJobId: r.inputJobId, closesAt, closed });

test("답 글 정리: 닫힌 등록(기한·닫힘 표식)은 키와 그 .partial을 지우고 폴더를 내린 뒤 없음을 확인한다. 유효한 등록은 남기고, 등록 없는 답 글은 유예 전이거나 머리 기한이 지난 것만 지운다. 작업자 결과는 건드리지 않는다", () => {
  const { backend: b, dir } = backend();
  const open = reply();
  const expired = reply({ expiresAt: NOW + 10 });
  const forgotten = reply();
  const orphanOld = reply({ now: NOW - HOUR });
  const orphanFresh = reply();
  const ghost = reply();
  const refs = Object.fromEntries(
    Object.entries({ open, expired, forgotten, orphanOld, orphanFresh, ghost }).map(([name, r]) => [name, (storeReply(b, r) as { ref: string }).ref]),
  ) as Record<string, string>;
  const worker = text("작업자");
  const workerRef = (storeResult(b, { runId: id(), owner: id(), digest: sha(worker), body: worker, now: NOW - 2 * HOUR }) as { ref: string }).ref;
  // 등록됐지만 키가 이미 없고 임시 이름만 남은 자리(끊긴 넣기의 찌꺼기).
  renameSync(join(dir, refs.ghost!.slice(8)), join(dir, `.${refs.ghost!.slice(8)}.partial`));
  // 닫힌 등록의 키에도 임시 이름이 남아 있다.
  writeFileSync(join(dir, `.${refs.expired!.slice(8)}.partial`), "x");
  const answer = sweepAll(b, {
    registered: [row(open, refs.open!, NOW + HOUR), row(expired, refs.expired!, NOW + 10), row(forgotten, refs.forgotten!, NOW + HOUR, true), row(ghost, refs.ghost!, NOW + 1)],
    now: NOW + 10,
    orphanBefore: NOW - 1,
  });
  expect(answer).toMatchObject({ status: "ok", failed: [], mismatched: [] });
  // 키가 없던 닫힌 등록(ghost)은 임시 이름만 지우고 답에 싣지 않는다(백엔드의 지우기는 그 둘을 가르지 않는다).
  expect([...(answer as unknown as { deleted: string[] }).deleted].sort()).toEqual([refs.expired!, refs.forgotten!, refs.orphanOld!].sort());
  const left = readdirSync(dir).sort();
  expect(left).toEqual([refs.open!.slice(8), refs.orphanFresh!.slice(8), workerRef.slice(8)].sort());
  expect(existsSync(join(dir, `.${refs.ghost!.slice(8)}.partial`))).toBe(false);
  // 다시 돌려도 지울 것이 없다(이미 없는 닫힌 등록은 답에 싣지 않는다).
  expect(sweepAll(b, { registered: [row(expired, refs.expired!, NOW)], now: NOW + 10, orphanBefore: NOW - 1 })).toEqual({ status: "ok", deleted: [], failed: [], mismatched: [] });
  // 지우기를 확인하지 못하면 failed로 남긴다.
  const stuck: ResultBackend = { ...b, has: () => ({ status: "present" }) };
  expect(sweepAll(stuck, { registered: [row(open, refs.open!, NOW)], now: NOW + 10, orphanBefore: 0 })).toEqual({ status: "ok", deleted: [], failed: [refs.open!], mismatched: [] });
  // 목록을 못 읽으면 아무것도 지우지 않는다.
  expect(sweepAll({ ...b, keys: () => ({ status: "unknown" }) }, { registered: [], now: NOW, orphanBefore: NOW })).toEqual({ status: "unknown" });
  for (const bad of [{ ...row(open, "x", 1) }, { ...row(open, refs.open!, 1), jobId: "x" }, { ref: refs.open!, closesAt: 1, forgotten: false }, { ...row(open, refs.open!, 1), extra: 1 }]) {
    expect(sweepAll(b, { registered: [bad as never], now: NOW, orphanBefore: NOW })).toEqual({ status: "invalid" });
  }
});

test("답 글 정리: 최종 이름을 붙이기 전에 끊긴 넣기(온전한 v2 머리의 임시 사본만 있고 등록 없음)는 머리 기한이 지나면 지운다. 기한 전·작업자 임시 사본·해석 못 하는 임시 사본은 남긴다", () => {
  const { backend: b, dir } = backend();
  const pending = reply({ expiresAt: NOW + 10 });
  const fresh = reply({ expiresAt: NOW + HOUR });
  const toPartial = (ref: string) => renameSync(join(dir, ref.slice(8)), join(dir, `.${ref.slice(8)}.partial`));
  const pendingRef = (storeReply(b, pending) as { ref: string }).ref;
  const freshRef = (storeReply(b, fresh) as { ref: string }).ref;
  const worker = text("작업자");
  const workerRef = (storeResult(b, { runId: id(), owner: id(), digest: sha(worker), body: worker, now: NOW - 2 * HOUR }) as { ref: string }).ref;
  for (const ref of [pendingRef, freshRef, workerRef]) toPartial(ref);
  writeFileSync(join(dir, `.${id()}.partial`), "x");
  expect(listStored(b)).toEqual({ status: "ok", entries: [] });
  const answer = sweepAll(b, { registered: [], now: NOW + 10, orphanBefore: NOW - HOUR });
  expect(answer).toEqual({ status: "ok", deleted: [pendingRef], failed: [], mismatched: [] });
  expect(existsSync(join(dir, `.${pendingRef.slice(8)}.partial`))).toBe(false);
  expect(readdirSync(dir).filter((name) => name.endsWith(".partial")).length).toBe(3);
  // 기한이 지나면 남은 답 글 임시 사본도 지운다(작업자·해석 못 하는 것은 그대로).
  expect(sweepAll(b, { registered: [], now: NOW + HOUR, orphanBefore: NOW - HOUR })).toEqual({ status: "ok", deleted: [freshRef], failed: [], mismatched: [] });
  expect(readdirSync(dir).filter((name) => name.endsWith(".partial")).length).toBe(2);
});

test("답 글 정리의 자리 검증: 닫힌 등록의 자리가 작업자 결과를 가리키거나 다른 출력의 답 글이면 지우지 않고 mismatched로 알린다", () => {
  const { backend: b, dir } = backend();
  const worker = text("작업자 결과");
  const workerRef = (storeResult(b, { runId: id(), owner: id(), digest: sha(worker), body: worker, now: NOW }) as { ref: string }).ref;
  const mine = reply();
  const mineRef = (storeReply(b, mine) as { ref: string }).ref;
  const other = reply();
  const otherRef = (storeReply(b, other) as { ref: string }).ref;
  const answer = sweepAll(b, {
    registered: [row(mine, workerRef, NOW, true), row(mine, otherRef, NOW, true), { ...row(other, mineRef, NOW, true) }],
    now: NOW + 1,
    orphanBefore: 0,
  });
  expect(answer).toEqual({ status: "ok", deleted: [], failed: [], mismatched: [workerRef, otherRef, mineRef].sort() });
  expect(readdirSync(dir).sort()).toEqual([workerRef.slice(8), mineRef.slice(8), otherRef.slice(8)].sort());
});

test("답 글 정리: 등록 없는 만료 파일을 지운 뒤 폴더 fsync가 실패하면 failed이고, 다음 정리는 시작할 때 폴더를 다시 내린다. 내리지 못하면 unknown이다", () => {
  let syncs = 0;
  let failing = 0;
  const dir = tempDir();
  const made = createFileResultBackend({
    dir,
    maxRecordBytes: 64 * 1024,
    files: {
      ...nodeFilePort,
      fsync(fd) {
        syncs += 1;
        if (failing > 0) {
          failing -= 1;
          throw new Error("시험 fsync 실패");
        }
        nodeFilePort.fsync(fd);
      },
    },
  });
  if (made.status !== "ok") throw new Error("backend");
  const b = made.backend;
  const stored = storeReply(b, reply({ expiresAt: NOW + 1 }));
  if (stored.status !== "stored") throw new Error("보관 실패");
  const args = { registered: [], now: NOW + 1, orphanBefore: 0 };
  // 시작할 때의 내리기는 지나고, 지운 뒤의 내리기 하나만 실패한다.
  const first = sweepAll(b, args);
  expect(first).toMatchObject({ status: "ok" });
  expect(readdirSync(dir)).toEqual([]);
  syncs = 0;
  failing = 1;
  expect(sweepAll(b, args)).toEqual({ status: "unknown" });
  expect(syncs).toBe(1);
  syncs = 0;
  expect(sweepAll(b, args)).toEqual({ status: "ok", deleted: [], failed: [], mismatched: [] });
  expect(syncs).toBeGreaterThanOrEqual(1);
});

test("답 글 정리: 지운 뒤 폴더 fsync가 실패한 다음 정리는 성공을 내기 전에 폴더를 내린다", () => {
  let syncs = 0;
  let failNext = false;
  const dir = tempDir();
  const made = createFileResultBackend({
    dir,
    maxRecordBytes: 64 * 1024,
    files: {
      ...nodeFilePort,
      fsync(fd) {
        syncs += 1;
        if (failNext) {
          failNext = false;
          throw new Error("시험 fsync 실패");
        }
        nodeFilePort.fsync(fd);
      },
    },
  });
  if (made.status !== "ok") throw new Error("backend");
  const b = made.backend;
  const stored = storeReply(b, reply({ expiresAt: NOW + 1 }));
  if (stored.status !== "stored") throw new Error("보관 실패");
  const args = { registered: [], now: NOW + 1, orphanBefore: 0 };
  // 첫 정리: 시작의 내리기는 지나고, 지운 뒤의 내리기가 실패한다.
  const realSync = b.sync;
  b.sync = () => {
    const answer = realSync();
    failNext = true;
    return answer;
  };
  expect(sweepAll(b, args)).toEqual({ status: "ok", deleted: [], failed: [stored.ref], mismatched: [] });
  b.sync = realSync;
  expect(readdirSync(dir)).toEqual([]);
  syncs = 0;
  expect(sweepAll(b, args)).toEqual({ status: "ok", deleted: [], failed: [], mismatched: [] });
  expect(syncs).toBe(1);
});
