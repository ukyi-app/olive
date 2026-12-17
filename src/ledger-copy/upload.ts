// 받고 대조한 장부 사본을 R2에 올려 되읽어 대조하고(uploadCopy), 그 뒤에만 보관 기간이 지난 사본을 지운다(pruneCopies). D-204·D-267.
// 이름 꼴과 지울 대상 판정은 objects.ts, R2에 닿는 포트는 store.ts다.
//
// 올리기 차례: 작업 폴더의 사본을 다시 읽어 머리와 대조 → 사본 PUT → 되읽어 크기·sha256 대조 → 짝 기록 PUT → 되읽어 대조.
// 대조가 끝나기 전에는 ok가 아니다. 실패하면 이번 실행이 PUT을 시도한 키(이번 snapshotId의 이름뿐)를 짝 기록, 사본 차례로 지운다.
// 지우기는 올리기가 ok일 때만 부르고, 그 실패는 올리기 결과를 바꾸지 않는다(호출자가 종료 코드로 가른다).
import { type CopyKeys, copyKeys, manifestBytes, OBJECT_PREFIX, planPrune } from "./objects.ts";
import type { ObjectStore, StoreFailure, StoreResult } from "./store.ts";
import { type CopyHeader, LEDGER_COPY_MAX_BYTES } from "./wire.ts";

// R2의 PUT 한 번 상한(5GiB)보다 사본 상한(LEDGER_COPY_MAX_BYTES, 128MiB)이 작아 사본은 늘 PUT 한 번에 든다.
// 상한을 올려 이 값을 넘기면 올리기 전에 too_large로 멈춘다(multipart로 넘어가지 않는다).
export const SINGLE_PUT_MAX_BYTES = 5 * 1024 * 1024 * 1024;

// 실패 뒤 이번 키를 지우는 데 주는 시간. 올리기 기한을 넘겨 실패했어도 지우기는 따로 기다린다.
const CLEANUP_WAIT_MS = 60_000;

export interface R2Deps {
  readonly store: ObjectStore;
  readonly readBytes: (path: string) => Promise<Uint8Array>;
  readonly now: () => number;
  readonly setTimer: (ms: number, fire: () => void) => () => void;
}

export type UploadStep = "read_source" | "put_copy" | "verify_copy" | "put_manifest" | "verify_manifest";
// mismatch: 되읽은 크기·sha256이 다르다. source_mismatch: 작업 폴더의 사본이 대조한 머리와 다르다. io: 작업 폴더를 읽지 못했다.
// name: 머리의 시각으로 이름을 만들 수 없다. too_large: PUT 한 번 상한을 넘는다.
export type UploadReason = StoreFailure | "mismatch" | "source_mismatch" | "io" | "name" | "too_large";
// none: PUT을 시도하기 전에 멈췄다. removed: 이번 키를 지웠다. failed: 이번 키를 지우지 못했다(짝 기록이 없어 온전한 사본으로 보이지 않는다).
export type UploadCleanup = "none" | "removed" | "failed";

export type UploadOutcome =
  | { readonly ok: true; readonly keys: CopyKeys }
  | { readonly ok: false; readonly step: UploadStep; readonly reason: UploadReason; readonly cleanup: UploadCleanup };

function within<T>(deps: R2Deps, deadlineAt: number, run: () => Promise<StoreResult<T>>): Promise<StoreResult<T>> {
  const left = deadlineAt - deps.now();
  if (left <= 0) return Promise.resolve({ ok: false, failure: "timeout" });
  return new Promise((resolve) => {
    const cancel = deps.setTimer(left, () => resolve({ ok: false, failure: "timeout" }));
    run().then((result) => {
      cancel();
      resolve(result);
    });
  });
}

const sha256Of = (data: Uint8Array): string => new Bun.CryptoHasher("sha256").update(data).digest("hex");

export async function uploadCopy(deps: R2Deps, path: string, header: CopyHeader, deadlineAt: number): Promise<UploadOutcome> {
  const keys = copyKeys(header);
  if (keys === null) return { ok: false, step: "read_source", reason: "name", cleanup: "none" };
  if (header.bytes > SINGLE_PUT_MAX_BYTES || header.bytes > LEDGER_COPY_MAX_BYTES) return { ok: false, step: "read_source", reason: "too_large", cleanup: "none" };
  let data: Uint8Array;
  try {
    data = await deps.readBytes(path);
  } catch {
    return { ok: false, step: "read_source", reason: "io", cleanup: "none" };
  }
  if (data.length !== header.bytes || sha256Of(data) !== header.sha256) return { ok: false, step: "read_source", reason: "source_mismatch", cleanup: "none" };

  const manifest = manifestBytes(header);
  const objects = [
    { key: keys.copy, data, sha256: header.sha256, put: "put_copy", verify: "verify_copy" },
    { key: keys.manifest, data: manifest, sha256: sha256Of(manifest), put: "put_manifest", verify: "verify_manifest" },
  ] as const;
  const attempted: string[] = [];
  for (const object of objects) {
    attempted.push(object.key);
    const put = await within(deps, deadlineAt, () => deps.store.put(object.key, object.data));
    if (!put.ok) return failed(object.put, put.failure);
    const read = await within(deps, deadlineAt, () => deps.store.digest(object.key, object.data.length));
    if (!read.ok) return failed(object.verify, read.failure);
    if (read.value.bytes !== object.data.length || read.value.sha256 !== object.sha256) return failed(object.verify, "mismatch");
  }
  return { ok: true, keys };

  async function failed(step: UploadStep, reason: UploadReason): Promise<UploadOutcome> {
    const until = deps.now() + CLEANUP_WAIT_MS;
    let cleanup: UploadCleanup = "removed";
    for (const key of attempted.reverse()) {
      const removed = await within(deps, until, () => deps.store.remove(key));
      if (!removed.ok) cleanup = "failed";
    }
    return { ok: false, step, reason, cleanup };
  }
}

export type PruneOutcome =
  | { readonly ok: true; readonly deleted: number; readonly kept: number }
  // list: 목록을 읽지 못했거나(reason은 StoreFailure) 방금 올린 사본이 목록에 없다(missing_new). 이때는 아무것도 지우지 않는다.
  // delete: 지우기 일부가 실패했다(reason은 첫 실패). deleted·failed는 객체 수다.
  | { readonly ok: false; readonly step: "list" | "delete"; readonly reason: StoreFailure | "missing_new"; readonly deleted: number; readonly failed: number };

export async function pruneCopies(deps: R2Deps, keys: CopyKeys, retentionMs: number, deadlineAt: number): Promise<PruneOutcome> {
  const listed = await within(deps, deadlineAt, () => deps.store.list(OBJECT_PREFIX));
  if (!listed.ok) return { ok: false, step: "list", reason: listed.failure, deleted: 0, failed: 0 };
  // 방금 대조한 사본이 목록에 없으면 다른 곳을 보고 있는 것이다. 그 목록으로는 가장 새 사본을 가를 수 없다.
  if (!listed.value.includes(keys.copy) || !listed.value.includes(keys.manifest)) return { ok: false, step: "list", reason: "missing_new", deleted: 0, failed: 0 };
  const plan = planPrune(listed.value, { now: deps.now(), retentionMs, keep: keys.base });
  let deleted = 0;
  let failed = 0;
  let first: StoreFailure | null = null;
  for (const group of plan.groups) {
    for (const [index, key] of group.entries()) {
      const removed = await within(deps, deadlineAt, () => deps.store.remove(key));
      if (removed.ok) {
        deleted += 1;
        continue;
      }
      first ??= removed.failure;
      // 짝 기록을 지우지 못했으면 그 사본도 남긴다(짝 기록만 남아 사본이 없는 이름이 생기지 않게).
      failed += group.length - index;
      break;
    }
  }
  if (first !== null) return { ok: false, step: "delete", reason: first, deleted, failed };
  return { ok: true, deleted, kept: plan.kept };
}
