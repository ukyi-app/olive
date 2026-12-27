// 결과 묶음의 보관소. 바이트는 결과 폴더 아래 하위 폴더 하나에 실행마다 파일 하나로 둔다. 파일 쓰기는 result-store-file.ts의 백엔드를 그대로
// 쓴다(다 쓰인 파일만 이름을 얻는다). 규칙과 표는 artifact-store.md.
// 묶음의 안은 해석하지 않고 비밀 검사도 하지 않는다. 밖으로 내보내는 쪽이 검사한다.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { parsePrincipal } from "../../contract/v1/index.ts";
import { type Ledger, SOURCE_RETENTION_MS } from "../../ledger/index.ts";
import { ARTIFACT_MAX_BYTES, type ArtifactClaim, sha256Hex } from "../../transport/artifact.ts";
import { ownerTagOf } from "./result-store.ts";
import type { FileBackendAnswer, FileBackendOptions, FileResultBackend } from "./result-store-file.ts";

export const ARTIFACT_DIR = "artifacts";
export const ARTIFACT_STORE_MAX_COUNT = 128;
export const ARTIFACT_STORE_MAX_BYTES = 64 * 1024 * 1024;
// 부탁 원문이 살아 있을 수 있는 가장 긴 시간과 같다. 그 뒤에는 이 묶음을 쓸 입력이 없다. 입력이 먼저 끝나면 그때 지운다. 입력이 끝난 뒤에도
// 남기는 묶음(sweep의 spared)이 있어도 이 기한은 넘기지 않는다.
export const ARTIFACT_RETENTION_MS = SOURCE_RETENTION_MS;

// 파일 하나 = 보관 시각 8바이트(부호 없는 정수, big-endian) + 그 실행을 부탁한 입력의 표식 32바이트 + 묶음의 지문 32바이트 + 묶음.
const HEAD = 72;

export const ARTIFACT_KEEP_REFUSALS = [
  // 낸 쪽이 작성 역할의 실행기가 아니다.
  "artifact_role_refused",
  // 장부에 없는 실행이거나, 다른 실행기의 실행이거나, 부탁한 입력이 없는 실행이다.
  "artifact_run_refused",
  "artifact_run_unknown",
  // 그 실행의 다른 묶음이 이미 있다. 앞의 것은 그대로다.
  "artifact_run_conflict",
  // 개수나 전체 크기의 상한이다. 있던 묶음을 밀어내지 않는다.
  "artifact_store_full",
  // 디스크에 쓰지 못했거나 썼는지 모른다.
  "artifact_store_failed",
] as const;
export type ArtifactKeepRefusal = (typeof ARTIFACT_KEEP_REFUSALS)[number];

export interface ArtifactStore {
  // null이면 디스크에 있다. 같은 실행의 같은 묶음을 다시 넣으면 새로 쓰지 않는다. owner는 그 실행을 부탁한 입력이다.
  keep(artifact: { readonly runId: string; readonly digest: string; readonly bytes: Uint8Array }, owner: string, now: number): ArtifactKeepRefusal | null;
  // kept는 그 지문과 길이의 바이트를 지금 읽어 확인했고 폴더까지 디스크에 내렸다는 뜻이다.
  look(runId: string, claim: ArtifactClaim): "kept" | "missing" | "length_mismatch" | "unknown";
  // expiresAt은 보관 기한이다(정각부터 끝). 정리가 아직 지우지 않은 묶음도 읽히므로, 밖으로 내보내는 쪽이 자기 시계와 견준다.
  read(runId: string, digest: string): { readonly status: "ok"; readonly bytes: Uint8Array; readonly expiresAt: number } | { readonly status: "missing" | "unknown" };
  // 부탁한 입력이 owners에 있는 실행. 읽지 못해 누구의 것인지 모르는 실행도 넣는다.
  runsOf(owners: readonly string[]): readonly string[];
  // 부탁한 입력이 ended에 있거나 기한이 지난 것을 지우고, 쓰다 끊긴 임시 파일을 치운다. spared의 실행은 입력이 끝나도 기한까지 둔다. held는 읽지
  // 못해 남긴 것이다.
  sweep(now: number, ended: readonly string[], spared?: readonly string[]): { readonly deleted: readonly string[]; readonly failed: readonly string[]; readonly held: readonly string[] };
}

interface Entry {
  readonly size: number;
  // null이면 파일은 있는데 읽지 못했다. 자리는 차지하지만 내주지도 지우지도 않는다.
  readonly head: { readonly storedAt: number; readonly owner: string } | null;
}

const PREFIX = "result/";
const UNREAD: Entry = { size: ARTIFACT_MAX_BYTES, head: null };
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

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
  // 폴더의 이름이 결과 폴더에 남지 않으면 안의 묶음도 함께 사라진다. 앞 프로세스가 내렸는지 모르므로 폴더가 있었어도 내린다.
  const parent = create({ dir: resultDir, maxRecordBytes: HEAD });
  if (parent.status !== "ok" || parent.backend.sync().status !== "ok") return { ok: false, reason: "sync" };
  const listed = backend.keys(PREFIX);
  if (listed.status !== "ok") return { ok: false, reason: "list" };

  const entries = new Map<string, Entry>();
  // 파일을 읽어 색인을 맞추고, 온전하면 묶음과 그 지문을 낸다. 바이트가 자기 머리의 지문과 다른 파일은 쓸 수 없으므로 지운다. 부르는 쪽이 찾는
  // 지문과 다른 것은 손상이 아니라 다른 묶음이다.
  function load(key: string): { readonly digest: string; readonly bytes: Uint8Array; readonly expiresAt: number } | "missing" | "unknown" {
    const read = backend.read(key);
    if (read.status === "absent") {
      entries.delete(key);
      return "missing";
    }
    if (read.status !== "ok") {
      entries.set(key, UNREAD);
      return "unknown";
    }
    const bytes = read.bytes.subarray(HEAD);
    const digest = hex(read.bytes.subarray(40, HEAD));
    if (bytes.length === 0 || sha256Hex(bytes) !== digest) return drop(key) ? "missing" : "unknown";
    const storedAt = Number(new DataView(read.bytes.buffer, read.bytes.byteOffset, HEAD).getBigUint64(0, false));
    entries.set(key, { size: bytes.length, head: { storedAt, owner: hex(read.bytes.subarray(8, 40)) } });
    return { digest, bytes, expiresAt: storedAt + ARTIFACT_RETENTION_MS };
  }
  function drop(key: string): boolean {
    const removed = backend.remove(key).status !== "unknown";
    if (removed) entries.delete(key);
    else entries.set(key, UNREAD);
    return removed;
  }
  // 앞선 넣기가 폴더를 디스크에 내리지 못하고 끝났을 수 있어, 있다는 답은 다시 내린 뒤에만 한다. 그 답이 보낸 쪽의 원본을 지운다.
  const synced = () => backend.sync().status === "ok";
  // 쓰다 끊긴 임시 파일을 치우고 남은 것을 낸다. 다 쓴 파일이 함께 있으면 임시 이름만 지운다(있는 키에 넣기는 덮지 않고 임시 이름을 치운다).
  function tidy(): readonly string[] {
    const strays = () => {
      const pending = backend.pendingKeys(PREFIX);
      return pending.status === "ok" ? pending.keys : [];
    };
    for (const key of strays()) {
      if (entries.has(key)) backend.putNew(key, new Uint8Array(0));
      else backend.remove(key);
    }
    return strays();
  }
  for (const key of listed.keys) load(key);
  tidy();

  return {
    ok: true,
    store: {
      keep({ runId, digest, bytes }, owner, now) {
        const key = PREFIX + runId;
        const held = load(key);
        if (held === "unknown") return "artifact_store_failed";
        if (held !== "missing") return held.digest !== digest ? "artifact_run_conflict" : synced() ? null : "artifact_store_failed";
        let total = bytes.length;
        for (const entry of entries.values()) total += entry.size;
        if (entries.size >= ARTIFACT_STORE_MAX_COUNT || total > ARTIFACT_STORE_MAX_BYTES) return "artifact_store_full";
        const record = Buffer.alloc(HEAD + bytes.length);
        record.writeBigUInt64BE(BigInt(now), 0);
        record.write(ownerTagOf(owner) + digest, 8, "hex");
        record.set(bytes, HEAD);
        const put = backend.putNew(key, record);
        // 이름은 붙었는데 디스크에 내려갔는지 모를 수 있다. 그래도 있는 파일은 색인에 넣어 상한에 들게 한다.
        load(key);
        return put.status === "stored" ? null : "artifact_store_failed";
      },
      look(runId, { digest, length }) {
        const held = load(PREFIX + runId);
        if (typeof held === "string") return held;
        if (held.digest !== digest) return "missing";
        if (held.bytes.length !== length) return "length_mismatch";
        return synced() ? "kept" : "unknown";
      },
      read(runId, digest) {
        const held = load(PREFIX + runId);
        if (typeof held === "string") return { status: held };
        return held.digest === digest ? { status: "ok", bytes: held.bytes, expiresAt: held.expiresAt } : { status: "missing" };
      },
      runsOf(owners) {
        const tags = new Set(owners.map(ownerTagOf));
        // 뜰 때 읽지 못한 묶음은 누구의 것인지 모른다. 다시 읽어 알게 된 것은 그 소유자로만 고른다.
        for (const [key, { head }] of [...entries]) if (head === null) load(key);
        return [...entries].filter(([, { head }]) => head === null || tags.has(head.owner)).map(([key]) => key.slice(PREFIX.length));
      },
      sweep(now, ended, spared = []) {
        const owners = new Set(ended.map(ownerTagOf));
        const kept = new Set(spared.map((runId) => PREFIX + runId));
        const deleted: string[] = [];
        const failed: string[] = [];
        const held: string[] = [];
        for (const key of [...entries.keys()]) {
          if (entries.get(key)?.head === null) load(key);
          const head = entries.get(key)?.head;
          if (head === undefined) continue;
          if (head === null) held.push(key);
          else if ((owners.has(head.owner) && !kept.has(key)) || now - head.storedAt >= ARTIFACT_RETENTION_MS) (drop(key) ? deleted : failed).push(key);
        }
        return { deleted, failed: [...failed, ...tidy()], held };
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
  if (run.value === null || run.value.executorId !== from || run.value.inputRequestId === null) return "artifact_run_refused";
  return ports.store.keep(artifact, run.value.inputRequestId, now);
}

// 결과 묶음을 낼 수 있는 역할은 이 하나다.
export function isAuthor(principal: string): boolean {
  const parsed = parsePrincipal(principal);
  return parsed?.kind === "worker_executor" && parsed.role === "code_author";
}
