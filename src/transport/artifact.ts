// 변경 묶음(작성 역할이 만든 바이트)의 나르기 규칙. 묶음의 안은 해석하지 않는다. 올리는 길(역할의 결과)과 내리는 길(리뷰의 입력)이 같은
// 조각 틀을 쓴다. 내리는 쪽은 서명된 시작 지시가 말한 묶음 하나만 받으므로 ExpectedArtifact로 잇는다.
// - 서명된 결과에는 묶음의 지문과 길이만 싣는다(artifactRef). 바이트는 결과 조각 틀로 결과보다 먼저 간다.
// - 조각은 위치 0부터 빈틈없이 차례대로 온다. 하나라도 어긋나면 그 묶음을 버리고, 다시 보내기는 늘 위치 0부터다(이어받기는 없다).
import { createHash } from "node:crypto";
import type { Result } from "../contract/v1/index.ts";
import { limits as candidate } from "../contract/v2/index.ts";
import { ARTIFACT_PIECE_HEAD_BYTES, ARTIFACT_PIECE_MAX_BYTES, type ArtifactPiece, CREDENTIAL_HEAD_BYTES, encodeArtifactFrame, FRAME_PREFIX_BYTES } from "./framing.ts";

// 게시할 후보의 상한과 같은 값이다. 이보다 큰 묶음은 날라도 게시할 수 없다.
export const ARTIFACT_MAX_BYTES = candidate.CANDIDATE_MAX_BYTES;
// 가장 큰 묶음 하나의 조각 틀 전부. 조각을 한 번에 쓰는 링크의 두 끝이 소켓이 받지 못한 나머지를 이만큼 더 쥔다.
export const ARTIFACT_FRAMES_MAX_BYTES =
  ARTIFACT_MAX_BYTES + Math.ceil(ARTIFACT_MAX_BYTES / ARTIFACT_PIECE_MAX_BYTES) * (FRAME_PREFIX_BYTES + CREDENTIAL_HEAD_BYTES + ARTIFACT_PIECE_HEAD_BYTES);

export const sha256Hex = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

type Ref = Result["refs"][number];
export interface ArtifactClaim {
  readonly digest: string;
  readonly length: number;
}

const LENGTH = /^bytes:([1-9][0-9]{0,6})$/;

// 계약의 참조에는 길이 칸이 없어 ref 글에 싣는다. 만드는 쪽과 읽는 쪽이 이 두 함수만 쓴다.
export function artifactRef(claim: ArtifactClaim): Ref {
  return { kind: "artifact", ref: `bytes:${claim.length}`, digest: claim.digest };
}

// 결과가 가리키는 묶음. 없으면 null, 둘 이상이거나 이 꼴이 아니면 "invalid"다.
export function artifactClaim(refs: readonly Ref[]): ArtifactClaim | null | "invalid" {
  const found = refs.filter((ref) => ref.kind === "artifact");
  if (found.length === 0) return null;
  const length = Number(LENGTH.exec(found[0]!.ref)?.[1] ?? 0);
  const digest = found[0]!.digest;
  if (found.length > 1 || length < 1 || length > ARTIFACT_MAX_BYTES || typeof digest !== "string") return "invalid";
  return { digest, length };
}

export function* artifactFrames(runId: string, digest: string, bytes: Uint8Array): Generator<Uint8Array> {
  for (let offset = 0; offset < bytes.length; offset += ARTIFACT_PIECE_MAX_BYTES) {
    const made = encodeArtifactFrame({ runId, digest, total: bytes.length, offset, bytes: bytes.subarray(offset, offset + ARTIFACT_PIECE_MAX_BYTES) });
    if (!made.ok) throw new Error(made.reason);
    yield made.frame;
  }
}

export const ARTIFACT_REJECT_REASONS = [
  // 앞 조각을 건너뛰었다(빠짐, 순서 바뀜, 첫 조각 없음).
  "artifact_out_of_order",
  // 이미 받은 위치의 조각이 다시 왔다. 위치 0만 예외로 처음부터 다시 보내기다.
  "artifact_repeated",
  // 전체 길이가 ARTIFACT_MAX_BYTES를 넘거나, 조각이 전체 길이를 넘는다.
  "artifact_overflow",
  // 조각이 말하는 전체 길이가 첫 조각과 다르거나 0이다.
  "artifact_length_mismatch",
  // 끝나지 않은 묶음 사이에 다른 실행이나 다른 지문의 조각이 끼었다.
  "artifact_interleaved",
  // 다 받은 바이트의 SHA-256이 조각이 말한 지문과 다르다.
  "artifact_digest_mismatch",
] as const;
export type ArtifactRejectReason = (typeof ARTIFACT_REJECT_REASONS)[number];

export type ArtifactStep =
  | { readonly kind: "more" }
  // 이미 거절한 묶음의 남은 조각이다. 까닭은 거절할 때 한 번만 낸다.
  | { readonly kind: "skipped" }
  | { readonly kind: "rejected"; readonly reason: ArtifactRejectReason }
  | { readonly kind: "done"; readonly runId: string; readonly digest: string; readonly bytes: Uint8Array };

// 지문과 길이를 미리 아는 묶음 하나를 받는다. 처음부터 다시 받기는 없다: 하나라도 어긋나면 끝까지 거절이다. 버퍼는 맞는 첫 조각이 왔을 때
// 약속한 길이로 한 번 잡는다.
export class ExpectedArtifact {
  readonly #runId: string;
  readonly #claim: ArtifactClaim;
  #bytes: Uint8Array | null = null;
  #filled = 0;
  #over = false;

  constructor(runId: string, claim: ArtifactClaim) {
    this.#runId = runId;
    this.#claim = claim;
  }

  // 다 왔고 지문이 맞으면 그 바이트(소유는 받은 쪽), 더 와야 하면 "more", 어긋났으면 "refused"다.
  push(piece: ArtifactPiece): Uint8Array | "more" | "refused" {
    const { digest, length } = this.#claim;
    const fits = piece.runId === this.#runId && piece.digest === digest && piece.total === length && piece.offset === this.#filled && piece.offset + piece.bytes.length <= length;
    if (this.#over || !fits || length > ARTIFACT_MAX_BYTES) return this.#refuse();
    this.#bytes ??= new Uint8Array(length);
    this.#bytes.set(piece.bytes, piece.offset);
    this.#filled += piece.bytes.length;
    if (this.#filled < length) return "more";
    if (sha256Hex(this.#bytes) !== digest) return this.#refuse();
    const bytes = this.#bytes;
    this.#bytes = null;
    this.#over = true;
    return bytes;
  }

  discard(): void {
    this.#refuse();
  }

  #refuse(): "refused" {
    this.#bytes?.fill(0);
    this.#bytes = null;
    this.#over = true;
    return "refused";
  }
}

// 연결 하나의 조각을 잇는다. 쥐는 바이트는 묶음 하나(ARTIFACT_MAX_BYTES)까지다.
export class ArtifactAssembler {
  #open: { readonly first: ArtifactPiece; readonly bytes: Uint8Array; filled: number } | null = null;
  #refused = false;

  push(piece: ArtifactPiece): ArtifactStep {
    if (piece.offset === 0) {
      this.#open = null;
      this.#refused = false;
      if (piece.total === 0) return this.#reject("artifact_length_mismatch");
      if (piece.total > ARTIFACT_MAX_BYTES) return this.#reject("artifact_overflow");
      this.#open = { first: piece, bytes: new Uint8Array(piece.total), filled: 0 };
    }
    if (this.#refused) return { kind: "skipped" };
    const open = this.#open;
    if (open === null) return this.#reject("artifact_out_of_order");
    if (piece.runId !== open.first.runId || piece.digest !== open.first.digest) return this.#reject("artifact_interleaved");
    if (piece.total !== open.first.total) return this.#reject("artifact_length_mismatch");
    if (piece.offset < open.filled) return this.#reject("artifact_repeated");
    if (piece.offset > open.filled) return this.#reject("artifact_out_of_order");
    if (piece.offset + piece.bytes.length > piece.total) return this.#reject("artifact_overflow");
    open.bytes.set(piece.bytes, piece.offset);
    open.filled += piece.bytes.length;
    if (open.filled < piece.total) return { kind: "more" };
    this.#open = null;
    if (sha256Hex(open.bytes) !== piece.digest) return this.#reject("artifact_digest_mismatch");
    return { kind: "done", runId: piece.runId, digest: piece.digest, bytes: open.bytes };
  }

  #reject(reason: ArtifactRejectReason): ArtifactStep {
    this.#open = null;
    this.#refused = true;
    return { kind: "rejected", reason };
  }
}
