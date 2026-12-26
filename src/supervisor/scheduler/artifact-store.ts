// 결과 묶음의 보관소. 바이트는 결과 폴더 아래 하위 폴더 하나에 지문마다 파일 하나로 둔다. 파일 쓰기는 result-store-file.ts의 백엔드를 그대로
// 쓴다(다 쓰인 파일만 이름을 얻는다). 규칙과 표는 artifact-store.md.
// 묶음의 안은 해석하지 않고 비밀 검사도 하지 않는다. 밖으로 내보내는 쪽이 검사한다.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { parsePrincipal } from "../../contract/v1/index.ts";
import { type Ledger, SOURCE_RETENTION_MS } from "../../ledger/index.ts";
import { ARTIFACT_MAX_BYTES, type ArtifactClaim, sha256Hex } from "../../transport/artifact.ts";
import type { FileBackendAnswer, FileBackendOptions, FileResultBackend } from "./result-store-file.ts";

export const ARTIFACT_DIR = "artifacts";
export const ARTIFACT_STORE_MAX_COUNT = 128;
export const ARTIFACT_STORE_MAX_BYTES = 64 * 1024 * 1024;
// 부탁 원문이 살아 있을 수 있는 가장 긴 시간과 같다. 그 뒤에는 이 묶음을 쓸 입력이 없다.
export const ARTIFACT_RETENTION_MS = SOURCE_RETENTION_MS;
// 보관한 지 이만큼 지난 묶음이 다시 오면 시각을 새로 적는다. 다른 실행이 같은 묶음을 냈을 때 곧 지워질 것을 가리키지 않게 한다.
const REFRESH_AFTER_MS = ARTIFACT_RETENTION_MS / 2;

// 파일 하나 = 보관 시각 8바이트(부호 없는 정수, big-endian) + 묶음.
const HEAD = 8;

export const ARTIFACT_KEEP_REFUSALS = [
  // 낸 쪽이 작성 역할의 실행기가 아니다.
  "artifact_role_refused",
  // 장부에 없는 실행이거나 다른 실행기의 실행이다.
  "artifact_run_refused",
  "artifact_run_unknown",
  // 개수나 전체 크기의 상한이다. 있던 묶음을 밀어내지 않는다.
  "artifact_store_full",
  // 디스크에 쓰지 못했거나 썼는지 모른다.
  "artifact_store_failed",
] as const;
export type ArtifactKeepRefusal = (typeof ARTIFACT_KEEP_REFUSALS)[number];

export interface ArtifactStore {
  // null이면 디스크에 있다. 같은 묶음을 다시 넣으면 새로 쓰지 않는다.
  keep(digest: string, bytes: Uint8Array, now: number): Extract<ArtifactKeepRefusal, "artifact_store_full" | "artifact_store_failed"> | null;
  look(claim: ArtifactClaim): "kept" | "missing" | "length_mismatch" | "unknown";
  // 지문을 다시 확인한 바이트만 낸다.
  read(digest: string): { readonly status: "ok"; readonly bytes: Uint8Array } | { readonly status: "missing" | "unknown" };
  // 기한이 지난 것을 지운다. held는 읽지 못해 남긴 것이다.
  sweep(now: number): { readonly deleted: readonly string[]; readonly failed: readonly string[]; readonly held: readonly string[] };
}

interface Entry {
  readonly size: number;
  // null이면 파일은 있는데 읽지 못했다. 자리는 차지하지만 내주지도 지우지도 않는다.
  readonly storedAt: number | null;
}

const keyOf = (digest: string): string => `result/${digest.slice(0, 8)}-${digest.slice(8, 12)}-${digest.slice(12, 16)}-${digest.slice(16, 20)}-${digest.slice(20, 32)}`;

export function openArtifactStore(resultDir: string, create: (options: FileBackendOptions) => FileBackendAnswer): { readonly ok: true; readonly store: ArtifactStore } | { readonly ok: false; readonly reason: string } {
  const dir = join(resultDir, ARTIFACT_DIR);
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if ((error as { code?: unknown }).code !== "EEXIST") return { ok: false, reason: "mkdir" };
  }
  const made = create({ dir, maxRecordBytes: HEAD + ARTIFACT_MAX_BYTES });
  if (made.status !== "ok") return { ok: false, reason: made.reason };
  const backend: FileResultBackend = made.backend;
  const pending = backend.pendingKeys("result/");
  const listed = backend.keys("result/");
  if (pending.status !== "ok" || listed.status !== "ok") return { ok: false, reason: "list" };

  const entries = new Map<string, Entry>();
  // 파일을 읽어 색인을 맞추고, 온전하면 묶음을 낸다. 지문이 이름과 다른 파일은 쓸 수 없으므로 지운다.
  function load(key: string): Uint8Array | "missing" | "unknown" {
    const read = backend.read(key);
    if (read.status === "absent") {
      entries.delete(key);
      return "missing";
    }
    if (read.status !== "ok") {
      entries.set(key, { size: ARTIFACT_MAX_BYTES, storedAt: null });
      return "unknown";
    }
    const bytes = read.bytes.subarray(HEAD);
    if (bytes.length === 0 || keyOf(sha256Hex(bytes)) !== key) return drop(key) ? "missing" : "unknown";
    entries.set(key, { size: bytes.length, storedAt: Number(new DataView(read.bytes.buffer, read.bytes.byteOffset, HEAD).getBigUint64(0, false)) });
    return bytes;
  }
  function drop(key: string): boolean {
    const removed = backend.remove(key).status !== "unknown";
    if (removed) entries.delete(key);
    else entries.set(key, { size: ARTIFACT_MAX_BYTES, storedAt: null });
    return removed;
  }
  for (const key of listed.keys) load(key);
  // 쓰다 끊긴 임시 파일. 다 쓴 파일이 함께 있으면 임시 이름만 지운다(있는 키에 넣기는 덮지 않고 임시 이름을 치운다).
  for (const key of pending.keys) {
    if (entries.has(key)) backend.putNew(key, new Uint8Array(0));
    else backend.remove(key);
  }

  return {
    ok: true,
    store: {
      keep(digest, bytes, now) {
        const key = keyOf(digest);
        if (entries.has(key)) {
          const held = load(key);
          if (held === "unknown") return "artifact_store_failed";
          const storedAt = entries.get(key)?.storedAt ?? null;
          // 앞선 넣기가 폴더를 디스크에 내리지 못하고 끝났을 수 있어 다시 내린 뒤에만 있다고 답한다.
          if (storedAt !== null && now - storedAt < REFRESH_AFTER_MS) return backend.sync().status === "ok" ? null : "artifact_store_failed";
          // 지우고 쓰는 사이에 꺼져도 보낸 쪽이 받은 확인을 얻지 못해 같은 바이트를 다시 보낸다.
          if (held !== "missing" && !drop(key)) return "artifact_store_failed";
        }
        let total = bytes.length;
        for (const entry of entries.values()) total += entry.size;
        if (entries.size >= ARTIFACT_STORE_MAX_COUNT || total > ARTIFACT_STORE_MAX_BYTES) return "artifact_store_full";
        const record = new Uint8Array(HEAD + bytes.length);
        new DataView(record.buffer).setBigUint64(0, BigInt(now), false);
        record.set(bytes, HEAD);
        const put = backend.putNew(key, record);
        if (put.status === "stored") {
          entries.set(key, { size: bytes.length, storedAt: now });
          return null;
        }
        // 이름은 붙었는데 디스크에 내려갔는지 모를 수 있다. 있는 파일은 색인에 넣어 상한에 들게 한다.
        load(key);
        return "artifact_store_failed";
      },
      look({ digest, length }) {
        const entry = entries.get(keyOf(digest));
        if (entry === undefined) return "missing";
        if (entry.storedAt === null) return "unknown";
        const present = backend.has(keyOf(digest)).status;
        if (present !== "present") return present === "absent" ? "missing" : "unknown";
        return entry.size === length ? "kept" : "length_mismatch";
      },
      read(digest) {
        const bytes = load(keyOf(digest));
        return typeof bytes === "string" ? { status: bytes } : { status: "ok", bytes };
      },
      sweep(now) {
        const deleted: string[] = [];
        const failed: string[] = [];
        const held: string[] = [];
        for (const key of [...entries.keys()]) {
          if (entries.get(key)?.storedAt === null) load(key);
          const storedAt = entries.get(key)?.storedAt;
          if (storedAt === undefined) continue;
          if (storedAt === null) held.push(key);
          else if (now - storedAt >= ARTIFACT_RETENTION_MS) (drop(key) ? deleted : failed).push(key);
        }
        return { deleted, failed, held };
      },
    },
  };
}

// 연결에서 다 이은 묶음을 받는다. 낸 쪽은 연결의 주체이고 묶음이 말하는 실행은 장부에서 그 주체의 것이어야 한다.
export function acceptArtifact(
  ports: { readonly store: ArtifactStore; readonly ledger: Pick<Ledger, "getRun"> },
  from: string,
  artifact: { readonly runId: string; readonly digest: string; readonly bytes: Uint8Array },
  now: number,
): ArtifactKeepRefusal | null {
  if (!isAuthor(from)) return "artifact_role_refused";
  const run = ports.ledger.getRun(artifact.runId);
  if (!run.known) return "artifact_run_unknown";
  if (run.value === null || run.value.executorId !== from) return "artifact_run_refused";
  return ports.store.keep(artifact.digest, artifact.bytes, now);
}

// 결과 묶음을 낼 수 있는 역할은 이 하나다.
export function isAuthor(principal: string): boolean {
  const parsed = parsePrincipal(principal);
  return parsed?.kind === "worker_executor" && parsed.role === "code_author";
}
