// 현관의 후보 내용 조회(candidate_fetch)에 줄 조각: link.ts 후보 포트(FrontDoorCandidates)의 장부·결과 보관소 구현이다.
// 판정(D-80): 이 현관에 낸 출력의 후보 digest(장부 frontDoorCandidateRef)만 내용을 준다. 낸 적 없음, 그 digest의 보관 자리가 장부에 없음,
// 보관소에서 지워짐은 모두 unavailable 한 값이다(v2.md "줄 수 없음": 갈래를 나누면 짧은 글을 추측해 해시로 묻는 쪽이 그 글의 존재를 안다).
// 보관 기한은 새로 정하지 않는다(D-80 미정): 결과 보관소에 남아 있는 동안만 주고, 보관소의 지우기(잊기·만료 집행, 고아 정리)가 지우면
// unavailable이다. 그래서 판정 포트(ReadGate)는 보관된 것을 늘 읽을 수 있다고 답한다.
// 답하지 않음(undefined): 장부·보관소를 읽지 못함(모름), 기록 손상, 묻기 상한을 넘음. 현관에는 시간 초과(모름)라 같은 묻기를 다시 낸다.
// 함정: 내용 바이트와 digest를 기록·예외에 싣지 않는다. observe는 갈래 이름만 받는다.
import { type CandidatePiece, limits } from "../../contract/v2/index.ts";
import type { Ledger } from "../../ledger/index.ts";
import { type ReadGate, readCandidate, type ResultBackend } from "../scheduler/result-store.ts";
import type { FrontDoorCandidates } from "./link.ts";

// 묻기 남용의 상한(구현 값). 감독 프로세스 전체에서 이 창 안에 받은 묻기가 상한에 닿으면 창이 지날 때까지 답하지 않는다. 연결마다
// 두지 않는다: 연결마다 두면 다시 붙을 때마다 상한이 새로 찬다. 128은 1MiB 후보(32조각) 넷을 1분에 받는 양이다.
export const CANDIDATE_FETCH_WINDOW_MS = 60_000;
export const CANDIDATE_FETCH_MAX_PER_WINDOW = 128;

const FRONT_DOOR = "front-door";

export type CandidateLedger = Pick<Ledger, "frontDoorCandidateRef">;

// 기록용 갈래. limited: 상한을 넘어 답하지 않음. unknown: 장부·보관소를 읽지 못함(손상 포함). 내용·digest는 싣지 않는다.
export type CandidateNote = { readonly kind: "limited" } | { readonly kind: "unknown"; readonly cause: "ledger" | "store" | "corrupt" | "clock" };

export interface CandidateDeps {
  readonly ledger: CandidateLedger;
  readonly backend: ResultBackend;
  // 장부 시계(Unix epoch 밀리초). 묻기 상한의 창을 잰다.
  readonly now: () => number;
  readonly observe?: (note: CandidateNote) => void;
}

const STORED_IS_READABLE: ReadGate = { readable: () => ({ known: true, value: true }) };

export function ledgerCandidates(deps: CandidateDeps): FrontDoorCandidates {
  // 창 안에서 받은 묻기의 시각(오름차순). 길이는 상한을 넘지 않는다.
  const asked: number[] = [];
  const note = (value: CandidateNote) => {
    try {
      deps.observe?.(value);
    } catch {
      // 기록 실패는 답에 영향을 주지 않는다.
    }
  };
  const admit = (): boolean => {
    let at: number;
    try {
      at = deps.now();
    } catch {
      at = Number.NaN;
    }
    if (!Number.isSafeInteger(at)) {
      note({ kind: "unknown", cause: "clock" });
      return false;
    }
    while (asked.length > 0 && (asked[0] as number) <= at - CANDIDATE_FETCH_WINDOW_MS) asked.shift();
    if (asked.length >= CANDIDATE_FETCH_MAX_PER_WINDOW) {
      note({ kind: "limited" });
      return false;
    }
    asked.push(at);
    return true;
  };
  return {
    piece(candidateDigest: string, offset: number): CandidatePiece | undefined {
      if (!admit()) return undefined;
      let ledgerUnknown = false;
      const answer = readCandidate(
        {
          backend: deps.backend,
          gate: STORED_IS_READABLE,
          candidates: {
            candidate: (digest) => {
              const read = deps.ledger.frontDoorCandidateRef({ recipient: FRONT_DOOR, candidateDigest: digest });
              if (!read.known) ledgerUnknown = true;
              return read.known ? { known: true, value: read.value } : read;
            },
          },
        },
        {
          digest: candidateDigest,
          offset,
          length: limits.CANDIDATE_CHUNK_MAX_BYTES,
          maxChunkBytes: limits.CANDIDATE_CHUNK_MAX_BYTES,
          maxContentBytes: limits.CANDIDATE_MAX_BYTES,
        },
      );
      if (answer.status === "ok") {
        return { state: "chunk", total: answer.total, chunk_b64url: Buffer.from(answer.bytes).toString("base64url") };
      }
      // invalid는 물은 위치가 내용 밖이다(계약 해석기가 digest·위치의 꼴은 이미 보았다). 낸 후보라도 그 위치의 조각은 없으므로 줄 수 없음이다.
      if (answer.status === "unavailable" || answer.status === "invalid") return { state: "unavailable" };
      note({ kind: "unknown", cause: answer.status === "corrupt" ? "corrupt" : ledgerUnknown ? "ledger" : "store" });
      return undefined;
    },
  };
}
