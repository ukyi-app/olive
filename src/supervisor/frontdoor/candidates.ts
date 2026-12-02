// 현관의 후보 내용 조회(candidate_fetch)에 줄 조각: link.ts 후보 포트(FrontDoorCandidates)의 장부·결과 보관소 구현이다.
// 판정(D-80)은 두 출처의 자격으로 나눈다. 묻는 현관 + digest로 먼저 자체 갈래, 줄 수 없으면 작업자 갈래를 본다.
// - 자체 갈래(D-233, 장부 frontDoorSelfCandidate): 감독이 만든 답 글의 등록과 바로 그 낸 출력, 입력의 원 현관 queued·미취소·미잊음,
//   min(등록 기한, 입력의 원문 만료) 전, 낸 출력의 두 세대 = 지금 세대일 때만 결과 보관소의 v2 기록(readReply)을 준다. 조립의 접수 문
//   (IntakeGate)이 열려 있고 그 정지 세대가 같아야 한다. 기한은 정각부터 닫힌다.
// - 작업자 갈래(장부 frontDoorCandidateRef): 이 현관에 낸 출력(자체 등록이 달린 출력 제외)의 후보 digest와 같은 digest의 결과 보고 자리.
//   보관 기한은 새로 정하지 않는다(D-80 미정): 결과 보관소에 남아 있는 동안만 주고, 보관소의 지우기가 지우면 unavailable이다. 그래서
//   판정 포트(ReadGate)는 보관된 것을 늘 읽을 수 있다고 답한다.
// 낸 적 없음, 보관 자리가 장부에 없음, 기한 지남·잊음·취소, 보관소에서 지워짐은 모두 unavailable 한 값이다(v2.md "줄 수 없음": 갈래를
// 나누면 짧은 글을 추측해 해시로 묻는 쪽이 그 글의 존재를 안다).
// 답하지 않음(undefined): 장부·시계·보관소를 읽지 못함(모름), 기록 손상, 묻기 상한을 넘음. 현관에는 시간 초과(모름)라 같은 묻기를 다시 낸다.
// 함정: 내용 바이트와 digest를 기록·예외에 싣지 않는다. observe는 갈래 이름만 받는다.
import { type CandidatePiece, limits } from "../../contract/v2/index.ts";
import type { Ledger } from "../../ledger/index.ts";
import { type CandidateAnswer, type ReadGate, readCandidate, readReply, type ResultBackend } from "../scheduler/result-store.ts";
import type { IntakeGate } from "./effects.ts";
import type { FrontDoorCandidates } from "./link.ts";

// 묻기 남용의 상한(구현 값). 감독 프로세스 전체에서 이 창 안에 받은 묻기가 상한에 닿으면 창이 지날 때까지 답하지 않는다. 연결마다
// 두지 않는다: 연결마다 두면 다시 붙을 때마다 상한이 새로 찬다. 128은 1MiB 후보(32조각) 넷을 1분에 받는 양이다.
export const CANDIDATE_FETCH_WINDOW_MS = 60_000;
export const CANDIDATE_FETCH_MAX_PER_WINDOW = 128;

const FRONT_DOOR = "front-door";

export type CandidateLedger = Pick<Ledger, "frontDoorCandidateRef" | "frontDoorSelfCandidate">;

// 기록용 갈래. limited: 상한을 넘어 답하지 않음. unknown: 장부·보관소를 읽지 못함(손상 포함). 내용·digest는 싣지 않는다.
export type CandidateNote = { readonly kind: "limited" } | { readonly kind: "unknown"; readonly cause: "ledger" | "store" | "corrupt" | "clock" };

export interface CandidateDeps {
  readonly ledger: CandidateLedger;
  readonly backend: ResultBackend;
  // 조립의 접수 문(runtime/boot.ts의 intake와 같은 객체). 자체 갈래는 열려 있고 정지 세대가 낸 출력의 것과 같을 때만 준다.
  readonly gate: IntakeGate;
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
  // 자체 갈래. null이면 이 갈래로는 줄 수 없음(작업자 갈래를 본다), "unknown"이면 답하지 않는다.
  const selfPiece = (candidateDigest: string, offset: number): CandidateAnswer | null | "ledger" | "clock" => {
    const found = deps.ledger.frontDoorSelfCandidate({ recipient: FRONT_DOOR, candidateDigest });
    if (!found.known) return found.reason === "clock_unavailable" ? "clock" : "ledger";
    if (found.value === null) return null;
    const self = found.value;
    let open: boolean;
    try {
      open = deps.gate.intakeOpen() === true && deps.gate.stopGeneration() === self.stopGeneration;
    } catch {
      open = false;
    }
    if (!open) return { status: "unavailable" };
    return readReply(deps.backend, {
      ref: self.ref,
      outputJobId: self.jobId,
      inputJobId: self.inputJobId,
      digest: candidateDigest,
      closesAt: self.closesAt,
      now: self.checkedAt,
      offset,
      length: limits.CANDIDATE_CHUNK_MAX_BYTES,
      maxChunkBytes: limits.CANDIDATE_CHUNK_MAX_BYTES,
      maxContentBytes: limits.CANDIDATE_MAX_BYTES,
    });
  };
  return {
    piece(candidateDigest: string, offset: number): CandidatePiece | undefined {
      if (!admit()) return undefined;
      const self = selfPiece(candidateDigest, offset);
      if (self === "ledger" || self === "clock") {
        note({ kind: "unknown", cause: self });
        return undefined;
      }
      if (self !== null && self.status === "ok") return { state: "chunk", total: self.total, chunk_b64url: Buffer.from(self.bytes).toString("base64url") };
      if (self !== null && self.status === "invalid") return { state: "unavailable" };
      if (self !== null && self.status !== "unavailable") {
        note({ kind: "unknown", cause: self.status === "corrupt" ? "corrupt" : "store" });
        return undefined;
      }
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
