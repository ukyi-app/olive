// 감독의 입력 원문 요청기(D-232). 신뢰하는 배정자가 고른 입력 하나의 원문을, 그 입력을 접수시킨 현관에 지금 붙은 연결로 조각마다 묻고,
// 받은 조각을 메모리에서만 이어 붙여 장부에 적힌 원문 digest와 B-F05 규칙으로 대조한다. 사본을 두지 않는다: 장부·결과 보관소·로그·
// 예외 메시지에 원문이나 조각을 쓰지 않고, 실패하면 이어 붙이던 바이트를 지운다.
//
// 부르는 쪽이 넘기는 것은 입력 ID와 취소·시한뿐이다. 참조·digest·세션·받는 콜백을 바깥에서 지정하는 길을 두지 않는다: 무엇을 물을지는
// 장부의 근거(frontDoorInputSource)가 정한다.
//
// 함정: 운영 호출처가 아직 없다. 부를 자리는 O09 세션 전달의 주입 직전이고, 그때 인증된 지금 세션과 입력 한 건을 묶고 전달 직전에
// 만료·잊음·세션 교체를 다시 본다. 기동·복원·입력 접수에서 부르지 않는다(test/supervisor/frontdoor/sources.test.ts가 지킨다).
import { isInputContent, limits, type SourceFetch, sourceDigestOf } from "../../contract/v2/index.ts";
import type { FrontDoorInputSource, Read } from "../../ledger/index.ts";
import { FRONT_DOOR_PEER, type FrontDoorLink, type SourcePieceOutcome } from "./link.ts";

// 조립 한 번의 예산(경과 시간). 시작부터 이만큼이 지나면 남은 조각을 묻지 않고 모름으로 끝낸다. 부르는 쪽의 시한이 더 짧으면 그 값을
// 쓴다. 재시도도 이 예산 안에서만 하고, 원문 만료는 이 예산과 따로 장부가 매번 본다(어느 쪽도 다른 쪽을 늘리지 않는다).
export const SOURCE_ASSEMBLY_BUDGET_MS = 30_000;

// 한 위치를 묻는 최대 횟수(첫 묻기 포함). 답이 늦은 위치를 예산 안에서 다시 묻되, 바로 시간 초과를 돌려주는 연결에서 예산이 끝날 때까지
// 돌지 않게 횟수로도 막는다.
export const SOURCE_ATTEMPTS_PER_POSITION = 3;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// 장부 읽기 포트. 장부의 Ledger가 그대로 맞는다.
export interface SourceLedger {
  frontDoorInputSource(query: { sender: string; inputJobId: string }): Read<FrontDoorInputSource | null>;
}

export interface SourceReaderDeps {
  readonly ledger: SourceLedger;
  // 지금 붙은 현관 연결(없으면 undefined). 연결마다 새 FrontDoorLink가 생기므로 부를 때마다 고른다.
  readonly link: () => FrontDoorLink | undefined;
  // 감독의 접수가 지금 열렸는가(접수 문의 값). 던지면 닫힌 것으로 본다.
  readonly intakeOpen: () => boolean;
  // 경과 시간 시계(밀리초, 뒤로 가지 않는다). 조립 예산에만 쓴다. 원문 만료는 장부 시계로 장부가 본다.
  readonly elapsed: () => number;
}

// 모름의 이유. 앞의 셋은 링크의 답 없음 그대로, 나머지는 요청기가 멈춘 이유다. 모두 원문이 없다는 증거가 아니라 다시 물을 수 있다.
export type SourceUnknownCause = "timeout" | "disconnected" | "reply_rejected" | "ledger" | "intake_closed" | "link_changed" | "budget" | "cancelled";
// 받은 조각이 한 원문으로 이어지지 않거나 대조에 지면 그 시도의 바이트를 버린다.
export const SOURCE_FAULTS = ["other_source", "order", "size_mismatch", "overflow", "short_chunk", "too_many_chunks", "digest_mismatch", "content_malformed"] as const;
export type SourceFault = (typeof SOURCE_FAULTS)[number];

// complete만 원문이다. bytes는 부른 쪽이 쓰고 버린다(이 모듈은 사본을 두지 않는다).
// unavailable: 현관이 확정한 "줄 수 없음". no_source: 장부에 지금 유효한 근거가 없다(모르는 입력, refused, 판 16 전 입력, 취소, 만료 정각
// 이후, 잊기로 당겨진 만료). 모름(unknown)과 거절(rejected)에는 바이트가 없다.
export type SourceRead =
  | { readonly kind: "complete"; readonly bytes: Uint8Array }
  | { readonly kind: "unavailable" }
  | { readonly kind: "no_source" }
  | { readonly kind: "unknown"; readonly cause: SourceUnknownCause }
  | { readonly kind: "rejected"; readonly fault: SourceFault };

export interface SourceReadOptions {
  // 부른 쪽의 취소.
  readonly signal?: AbortSignal;
  // 부른 쪽의 시한(지금부터 밀리초). SOURCE_ASSEMBLY_BUDGET_MS보다 길면 그 값이다.
  readonly deadlineMs?: number;
}

export interface SourceReader {
  read(inputJobId: string, options?: SourceReadOptions): Promise<SourceRead>;
}

const unknown = (cause: SourceUnknownCause): SourceRead => ({ kind: "unknown", cause });
const rejected = (fault: SourceFault): SourceRead => ({ kind: "rejected", fault });

export function createSourceReader(deps: SourceReaderDeps): SourceReader {
  // 장부의 지금 근거. 부를 때마다 읽는다: 잊기가 같은 참조의 만료를 당기므로 앞서 읽은 만료를 쓰면 잊은 원문을 받아 쓴다.
  function evidence(inputJobId: string): FrontDoorInputSource | SourceRead {
    let read: Read<FrontDoorInputSource | null>;
    try {
      read = deps.ledger.frontDoorInputSource({ sender: FRONT_DOOR_PEER, inputJobId });
    } catch {
      return unknown("ledger");
    }
    if (!read.known) return unknown("ledger");
    return read.value === null ? { kind: "no_source" } : read.value;
  }
  const isEvidence = (value: FrontDoorInputSource | SourceRead): value is FrontDoorInputSource => !Object.hasOwn(value, "kind");

  function intakeOpen(): boolean {
    try {
      return deps.intakeOpen() === true;
    } catch {
      return false;
    }
  }

  return {
    async read(inputJobId, options = {}) {
      if (typeof inputJobId !== "string" || !UUID.test(inputJobId)) throw new TypeError("입력 ID가 소문자 UUID가 아니다");
      const start = deps.elapsed();
      const deadline = options.deadlineMs === undefined ? SOURCE_ASSEMBLY_BUDGET_MS : Math.min(SOURCE_ASSEMBLY_BUDGET_MS, options.deadlineMs);
      const end = start + deadline;
      const signal = options.signal;

      // 시작할 때 근거·연결을 고정한다. 정지 뒤 풀림이나 재접속은 다른 시도다: 연결이 바뀌면 이 시도를 끝내고 다음 시도가 0부터 다시 묻는다.
      const pinned = evidence(inputJobId);
      if (!isEvidence(pinned)) return pinned;
      const link = deps.link();
      if (link === undefined || link.handshake() !== "agreed") return unknown("disconnected");
      if (!intakeOpen()) return unknown("intake_closed");

      const parts: Uint8Array[] = [];
      const wipe = () => {
        for (const part of parts) part.fill(0);
        parts.length = 0;
      };
      const discard = (result: SourceRead): SourceRead => {
        wipe();
        return result;
      };
      // 다음 조각을 묻기 직전과 모든 await 뒤에 본다. 닫힌 접수에서 도착한 바이트는 쓰지 않는다.
      const recheck = (): SourceRead | null => {
        if (signal?.aborted === true) return unknown("cancelled");
        if (deps.elapsed() >= end) return unknown("budget");
        if (deps.link() !== link || link.handshake() !== "agreed") return unknown("link_changed");
        if (!intakeOpen()) return unknown("intake_closed");
        const now = evidence(inputJobId);
        if (!isEvidence(now)) return now;
        if (now.ref !== pinned.ref || now.digest !== pinned.digest) return { kind: "no_source" };
        return null;
      };

      let offset = 0;
      let total: number | null = null;
      let positions = 0;
      let attempts = 0;
      for (;;) {
        const before = recheck();
        if (before !== null) return discard(before);
        // 서로 다른 위치는 SOURCE_MAX_CHUNKS개까지다. 같은 위치의 재시도는 새 위치로 세지 않는다.
        if (positions >= limits.SOURCE_MAX_CHUNKS) return discard(rejected("too_many_chunks"));
        attempts += 1;
        const asked: SourceFetch = { input_job_id: inputJobId, source_ref: pinned.ref, source_digest: pinned.digest, offset };
        let outcome: SourcePieceOutcome;
        try {
          outcome = await link.fetchSourcePiece(asked, { waitMs: Math.max(1, Math.floor(end - deps.elapsed())), signal });
        } catch {
          return discard(unknown("disconnected"));
        }
        const after = recheck();
        if (after !== null) return discard(after);
        if (!outcome.answered) {
          // 늦은 답은 새 묻기에 맞지 않는다(새 요청 ID). 같은 연결·같은 위치로 예산 안에서 다시 묻는다.
          if (outcome.cause === "timeout" && attempts < SOURCE_ATTEMPTS_PER_POSITION) continue;
          return discard(unknown(outcome.cause));
        }
        const reply = outcome.reply;
        if (reply.input_job_id !== asked.input_job_id || reply.source_ref !== asked.source_ref || reply.source_digest !== asked.source_digest) return discard(rejected("other_source"));
        if (reply.offset !== offset) return discard(rejected("order"));
        if (reply.piece.state === "unavailable") return discard({ kind: "unavailable" });
        positions += 1;
        const piece = reply.piece;
        if (!Number.isSafeInteger(piece.total) || piece.total < 1 || piece.total > limits.SOURCE_MAX_BYTES || (total !== null && piece.total !== total)) return discard(rejected("size_mismatch"));
        total = piece.total;
        const bytes = new Uint8Array(Buffer.from(piece.chunk_b64url, "base64url"));
        if (bytes.length < 1 || bytes.length > limits.SOURCE_CHUNK_MAX_BYTES || offset + bytes.length > total) {
          bytes.fill(0);
          return discard(rejected("overflow"));
        }
        if (offset + bytes.length < total && bytes.length !== limits.SOURCE_CHUNK_MAX_BYTES) {
          bytes.fill(0);
          return discard(rejected("short_chunk"));
        }
        parts.push(bytes);
        offset += bytes.length;
        attempts = 0;
        if (offset === total) break;
      }

      const joined = new Uint8Array(offset);
      let at = 0;
      for (const part of parts) {
        joined.set(part, at);
        at += part.length;
      }
      wipe();
      const drop = (result: SourceRead): SourceRead => {
        joined.fill(0);
        return result;
      };
      // 지문부터 대조하고(다시 직렬화한 바이트로 맞추지 않는다), 그다음 B-F05 규칙이다.
      if (sourceDigestOf(joined) !== pinned.digest) return drop(rejected("digest_mismatch"));
      if (!isInputContent(joined)) return drop(rejected("content_malformed"));
      // 다 모은 뒤 장부의 지금 기한·취소·잊음과 연결·접수를 다시 본다. 만료 정각이면 여기서 버린다.
      const last = recheck();
      if (last !== null) return drop(last);
      return { kind: "complete", bytes: joined };
    },
  };
}
