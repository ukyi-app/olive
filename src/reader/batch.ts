// 원문 묶음: 격리 읽기 작업자에게 넘기는 남의 글과 그 출처. 모양과 거절의 표는 reader.md에 있다.
import { createHash } from "node:crypto";
import { digestOf } from "../contract/v1/index.ts";
import { FRAME_MAX_BODY_BYTES } from "../transport/framing.ts";
import { decodeJson, fieldsOf, listOf, matching, oneOf, positive, type Rejected, settle, type ShapeReason } from "./strict.ts";

export const BATCH_FORMAT = "olive-reader-batch/v1";
// 엄격한 해석기가 한 번에 읽는 상한이다.
export const BATCH_MAX_BYTES = FRAME_MAX_BODY_BYTES;
export const SOURCES_MAX = 16;

export const SOURCE_KINDS = ["pull_request", "pull_request_diff", "comment", "repository_file", "web_page", "repository_issue"] as const;
// 관리자가 쓴 글도 여기서는 자료다. 승인은 현관이 확인한 관리자의 말에서만 생긴다.
export const AUTHORS = ["admin", "collaborator", "other", "unknown"] as const;

export type Place =
  // GitHub의 숫자 ID와 커밋. 이름은 바뀔 수 있어 적지 않는다.
  | { readonly repository: number; readonly commit: string }
  // repository_issue와 그 댓글. 이슈의 글은 어느 커밋에도 있지 않다.
  | { readonly repository: number; readonly issue: number }
  // web_page만. 주소 글자는 남이 고른 글이라 해시만 싣는다.
  | { readonly address_sha256: string };

export interface CollectedSource {
  readonly kind: (typeof SOURCE_KINDS)[number];
  readonly place: Place;
  // 수집기가 글을 받았을 때 잰, text의 UTF-8 바이트의 SHA-256.
  readonly sha256: string;
  // epoch 밀리초.
  readonly fetched_at: number;
  readonly author: (typeof AUTHORS)[number];
  readonly text: string;
}
export interface Source extends CollectedSource {
  readonly ref: string;
}
export interface Batch {
  readonly format: typeof BATCH_FORMAT;
  // 묶음마다 새 UUID. 같은 값을 다시 쓰면 앞 묶음의 결과가 이 묶음에서도 통할 수 있다.
  readonly id: string;
  readonly sources: readonly Source[];
}

export type BatchReason = ShapeReason | "source_count" | "source_text" | "hash_mismatch" | "ref_mismatch";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const SOURCE_FIELDS = ["kind", "place", "sha256", "fetched_at", "author", "text"] as const;

type Refuse = (reason: BatchReason) => never;

// 수집기가 모은 글에 참조를 매겨 묶음과 그 바이트를 만든다.
export function makeBatch(id: string, sources: readonly CollectedSource[]): { readonly ok: true; readonly batch: Batch; readonly bytes: Uint8Array } | Rejected<BatchReason> {
  return settle((refuse: Refuse) => {
    const batch = assemble(id, sources, refuse);
    const bytes = new TextEncoder().encode(JSON.stringify(batch));
    return bytes.length > BATCH_MAX_BYTES ? refuse("too_large") : { batch, bytes };
  });
}

export function readBatch(bytes: Uint8Array): { readonly ok: true; readonly batch: Batch } | Rejected<BatchReason> {
  return settle((refuse: Refuse) => {
    const { format, id, sources } = fieldsOf(decodeJson(bytes, BATCH_MAX_BYTES), ["format", "id", "sources"]);
    oneOf(format, [BATCH_FORMAT]);
    const received = listOf(sources).map((source) => {
      const { ref, ...collected } = fieldsOf(source, ["ref", ...SOURCE_FIELDS]);
      return { ref, collected };
    });
    const batch = assemble(id, received.map(({ collected }) => collected), refuse);
    if (batch.sources.some(({ ref }, at) => ref !== received[at]!.ref)) return refuse("ref_mismatch");
    return { batch };
  });
}

function assemble(id: unknown, sources: readonly unknown[], refuse: Refuse): Batch {
  const batchId = matching(id, UUID);
  if (sources.length < 1 || sources.length > SOURCES_MAX) return refuse("source_count");
  return {
    format: BATCH_FORMAT,
    id: batchId,
    // sources.map은 배열의 빈 자리를 검사하지 않고 건너뛴다.
    sources: Array.from(sources, (raw, at) => {
      const source = sourceOf(raw, refuse);
      const { text, ...origin } = source;
      // 묶음의 ID를 넣어 다른 묶음의 참조와 겹치지 않게 한다. 차례만 적은 이름(1, 2)이면 다른 묶음의 결과도 통한다.
      return { ref: `src_${digestOf([batchId, at, origin]).slice(0, 16)}`, ...source };
    }),
  };
}

function sourceOf(raw: unknown, refuse: Refuse): CollectedSource {
  const { kind: rawKind, place, sha256, fetched_at, author, text } = fieldsOf(raw, SOURCE_FIELDS);
  const kind = oneOf(rawKind, SOURCE_KINDS);
  // 짝 없는 서로게이트는 UTF-8로 옮길 때 다른 글자가 되어 해시가 그 글을 가리키지 못한다.
  if (typeof text !== "string" || !text.isWellFormed()) return refuse("source_text");
  if (createHash("sha256").update(text).digest("hex") !== sha256) return refuse("hash_mismatch");
  return { kind, place: placeOf(kind, place), sha256, fetched_at: positive(fetched_at), author: oneOf(author, AUTHORS), text };
}

function placeOf(kind: CollectedSource["kind"], place: unknown): Place {
  if (kind === "web_page") return { address_sha256: matching(fieldsOf(place, ["address_sha256"]).address_sha256, SHA256) };
  if (kind === "repository_issue" || (kind === "comment" && typeof place === "object" && place !== null && Object.hasOwn(place, "issue"))) {
    const { repository, issue } = fieldsOf(place, ["repository", "issue"]);
    return { repository: positive(repository), issue: positive(issue) };
  }
  const { repository, commit } = fieldsOf(place, ["repository", "commit"]);
  return { repository: positive(repository), commit: matching(commit, COMMIT) };
}

// 결과가 말하는 줄. 작업자에게 줄 번호를 붙여 보여 줄 때도 이 함수로 나눠야 번호가 맞는다.
// 끝의 줄바꿈은 마지막 줄의 끝이고 새 줄이 아니다.
export function linesOf(text: string): readonly string[] {
  const lines = text.split("\n");
  return lines.at(-1) === "" ? lines.slice(0, -1) : lines;
}
