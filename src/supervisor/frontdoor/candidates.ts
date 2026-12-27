// 현관의 후보 내용 조회(candidate_fetch)에 줄 조각: link.ts 후보 포트(FrontDoorCandidates)의 장부·결과 보관소 구현이다.
// 판정(D-80)은 세 출처의 자격으로 나눈다. 묻는 현관 + digest로 먼저 자체 갈래, 줄 수 없으면 작업자 갈래, 그래도 없으면 게시 갈래를 본다.
// - 자체 갈래(D-233, 장부 frontDoorSelfCandidate): 감독이 만든 답 글의 등록과 바로 그 낸 출력, 입력의 원 현관 queued·미취소·미잊음,
//   min(등록 기한, 입력의 원문 만료) 전, 닫힘 관측 없음, 낸 출력의 두 세대 = 지금 세대, 낸 본문 = 등록 입력으로 다시 만든 본문일 때만
//   결과 보관소의 v2 기록(readReply)을 준다. 조립의 접수 문(IntakeGate)이 열려 있고 그 정지 세대가 같아야 한다. 기한은 정각부터 닫히고,
//   조각을 읽은 뒤 같은 판정을 한 번 더 하며, 그 판정이 쓴 기한(closesAt)을 조각과 함께 링크에 넘긴다. 링크는 봉하기 직전에 읽은
//   issued_at이 그 기한 이상이면 싣지 않는다(마지막 판정이 걸린 시간도 기한 안에 든다). 그 issued_at이 유효하면 링크가 조각의 expired를
//   불러 이 모듈이 그 등록의 닫힘을 장부에 적은 뒤 같은 묻기를 다시 판정한다(다음 등록, 작업자 갈래, 없으면 unavailable).
// - 작업자 갈래(장부 frontDoorCandidateRef): 이 현관에 낸 출력(자체 등록이 달린 출력 제외)의 후보 digest와 같은 digest의 결과 보고 자리.
//   보관 기한은 새로 정하지 않는다(D-80 미정): 결과 보관소에 남아 있는 동안만 주고, 보관소의 지우기가 지우면 unavailable이다. 그래서
//   판정 포트(ReadGate)는 보관된 것을 늘 읽을 수 있다고 답한다.
// - 게시 갈래(장부의 게시 줄, artifacts나 reviews가 있을 때만): 이 현관에 낸 publication_candidate의 종류·작업·실행·입력·내용·두 세대가 그 줄에서 다시 지은 본문의
//   지문과 같고, 확정 전이고, 두 세대가 지금 세대이고, 맡긴 입력을 취소하거나 잊지 않았을 때만 그 종류의 바이트를 준다. 변경 묶음이면 입력의 만료는 막지
//   않는다: 후보는 싣기 전에 장부에 먼저 적히고(실제로 실렸는지는 여기서 가르지 않는다), 만료는 원문을 두는 시간이 끝난 것이지 관리자가 거둔 것이
//   아니다. 끝은 보관소의 기한이 정한다: 정리가 아직 지우지 않았어도 정각부터 주지 않고, 읽은 뒤와 봉하기 직전에 본다. 시각을 모르면 답하지 않는다.
//   PR 리뷰의 내용은 보관한 결과와 부탁에서 다시 지으므로 끝이 그 둘과 세션의 기한 가운데 가장 이른 것이다. 손상도 만료처럼 줄 수 없음이다.
//   변경 묶음의 손상은 다르다: 보관소가 그 파일을 지운 뒤에만 줄 수 없음이고, 지우지 못하면 답하지 않는다. 리뷰의 결과와 부탁은 본체의 답과 정리도 읽는 기록이라 묻기가 지우지 않는다.
//   함정: 접수 문이 닫혀 있으면 unavailable이 아니라 답하지 않음이다. 재시작 중의 잠깐 닫힘을 unavailable로 답하면 현관이 not_posted로 확정하고,
//   확정된 작성 실행은 다시 올릴 수 없다. 정지로 닫힌 것이면 다시 열릴 때 세대가 달라 unavailable이 된다.
// 낸 적 없음, 보관 자리가 장부에 없음, 기한 지남·잊음·취소, 보관소에서 지워짐은 모두 unavailable 한 값이다(v2.md "줄 수 없음": 갈래를
// 나누면 짧은 글을 추측해 해시로 묻는 쪽이 그 글의 존재를 안다).
// 다른 입력의 온전한 기록도 unavailable이다(그 입력으로는 줄 수 없음).
// 답하지 않음(undefined): 장부·시계·보관소·접수 문을 읽지 못함(모름), 답 글과 작업자 결과의 기록 손상, 묻기 상한을 넘음. 현관에는
// 시간 초과(모름)라 같은 묻기를 다시 낸다.
// 아직 열지 않음(unopened): 접수 문만 남았는데 다시 뜬 감독이 접수를 한 번도 열지 않았다. 링크가 그 묻기를 들고 있다가 접수가 처음 열릴 때
// again으로 처음부터 다시 판정한다. 현관의 발송은 한 줄이라 답이 없으면 시한까지 다음 답을 고르지 못한다. 내용은 미리 읽지 않는다.
// 함정: 내용 바이트와 digest를 기록·예외에 싣지 않는다. observe는 갈래 이름만 받는다.
import { candidatePieceOf, type CandidatePiece, limits } from "../../contract/v2/index.ts";
import type { FrontDoorSelfCandidate, Ledger, Publication } from "../../ledger/index.ts";
import type { ArtifactStore } from "../scheduler/artifact-store.ts";
import { type CandidateAnswer, type ReadGate, readCandidate, readReply, type ResultBackend } from "../scheduler/result-store.ts";
import type { IntakeGate } from "./effects.ts";
import type { CandidateReply, CandidateUnopened, FrontDoorCandidates } from "./link.ts";
import { issuedPublication, type PublicationKind, WITHDRAWN_ONLY_AT } from "./publication-output.ts";
import { issuedPurpose } from "./reply-candidates.ts";

// 묻기 남용의 상한(구현 값). 감독 프로세스 전체에서 이 창 안에 받은 묻기가 상한에 닿으면 창이 지날 때까지 답하지 않는다. 연결마다
// 두지 않는다: 연결마다 두면 다시 붙을 때마다 상한이 새로 찬다. 128은 1MiB 후보(32조각) 넷을 1분에 받는 양이다.
export const CANDIDATE_FETCH_WINDOW_MS = 60_000;
export const CANDIDATE_FETCH_MAX_PER_WINDOW = 128;

const FRONT_DOOR = "front-door";

export type CandidateLedger = Pick<
  Ledger,
  | "frontDoorCandidateRef"
  | "frontDoorSelfCandidate"
  | "frontDoorSelfCandidateOpen"
  | "closeExpiredFrontDoorReplies"
  | "publications"
  | "frontDoorSentOutput"
  | "frontDoorSentJob"
  | "getRun"
  | "inputSource"
  | "runEpoch"
>;

// 접수 문이 던지는 값: 이 감독이 접수를 아직 한 번도 열지 않았다. 다른 판정 불능과 달리 열리면 답할 수 있다.
export class IntakeUnopened extends Error {
  constructor() {
    super("intake_unopened");
    this.name = "IntakeUnopened";
  }
}

// 후보 조회의 접수 문. onOpened는 접수가 처음 열릴 때 fire를 한 번 부르게 맡긴다. 돌려준 함수는 취소다. 없으면 들고 있지 않는다.
export interface CandidateGate extends IntakeGate {
  onOpened?(fire: () => void): () => void;
}

// 접수 문 읽기. IntakeUnopened는 unopened다. 그 밖에 던지거나, 열려 있는데 정지 세대를 읽지 못하면(null) null(판정 불능)이다: 닫힘이나
// 세대 어긋남으로 바꾸면 줄 수 있는 후보를 unavailable로 확정한다. 닫힌 문은 세대를 보지 않는다.
function gateOf(gate: IntakeGate): { open: false } | { open: true; stop: number } | "unopened" | null {
  try {
    if (gate.intakeOpen() !== true) return { open: false };
    const stop = gate.stopGeneration();
    return Number.isSafeInteger(stop) ? { open: true, stop: stop as number } : null;
  } catch (error) {
    return error instanceof IntakeUnopened ? "unopened" : null;
  }
}

// 기록용 갈래. limited: 상한을 넘어 답하지 않음. unopened: 접수를 아직 열지 않음. unknown: 장부·보관소·접수 문을 읽지 못함(손상 포함).
// 내용·digest는 싣지 않는다.
export type CandidateNote = { readonly kind: "limited" | "unopened" } | { readonly kind: "unknown"; readonly cause: "ledger" | "store" | "corrupt" | "clock" | "gate" };

// 게시 후보의 바이트를 읽는 곳. expiresAt은 그 바이트를 줄 수 있는 끝이다(정각부터 주지 않는다). 지문이 다른 바이트는 missing이어야 한다.
export interface PublicationBytes {
  read(runId: string, digest: string): { readonly status: "ok"; readonly bytes: Uint8Array; readonly expiresAt: number } | { readonly status: "missing" | "unknown" };
}

export interface CandidateDeps {
  readonly ledger: CandidateLedger;
  readonly backend: ResultBackend;
  // 작성 실행의 변경 묶음과 공개 PR 리뷰의 내용. 둘 다 없으면 게시 갈래를 보지 않는다(장부도 더 읽지 않는다).
  readonly artifacts?: Pick<ArtifactStore, "read">;
  readonly reviews?: PublicationBytes;
  // 조립의 접수 문(runtime/boot.ts의 candidateIntake). 자체 갈래는 열려 있고 정지 세대가 낸 출력의 것과 같을 때만 준다. 닫힘은 false,
  // 아직 한 번도 열지 않음은 IntakeUnopened를, 그 밖의 판정 불능은 다른 값을 던져야 한다. 둘을 false로 주면 줄 수 있는 후보를 unavailable로
  // 확정한다.
  readonly gate: CandidateGate;
  // 장부 시계(Unix epoch 밀리초). 묻기 상한의 창을 잰다.
  readonly now: () => number;
  readonly observe?: (note: CandidateNote) => void;
}

const STORED_IS_READABLE: ReadGate = { readable: () => ({ known: true, value: true }) };

// 다시 판정한 답에는 들고 있을 묻기가 없다. 그때도 열리지 않았으면 답하지 않는다.
const answered = (found: CandidateReply | "unopened" | undefined): CandidateReply | undefined => (found === "unopened" ? undefined : found);

export function ledgerCandidates(deps: CandidateDeps): FrontDoorCandidates {
  const sources: readonly (readonly [PublicationKind, Pick<ArtifactStore, "read"> | PublicationBytes])[] = [
    ...(deps.artifacts === undefined ? [] : [["pull_request", deps.artifacts] as const]),
    ...(deps.reviews === undefined ? [] : [["pull_request_review", deps.reviews] as const]),
  ];
  // 창 안에서 받은 묻기의 시각(오름차순). 길이는 상한을 넘지 않는다.
  const asked: number[] = [];
  const note = (value: CandidateNote) => {
    try {
      deps.observe?.(value);
    } catch {
      // 기록 실패는 답에 영향을 주지 않는다.
    }
  };
  const readNow = (): number | null => {
    try {
      const at = deps.now();
      return Number.isSafeInteger(at) ? at : null;
    } catch {
      return null;
    }
  };
  const admit = (): boolean => {
    const at = readNow();
    if (at === null) {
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
  // 자체 갈래 하나의 마지막 확인(송신 경계). 조각을 읽은 뒤 같은 등록을 장부 시각으로 다시 판정하고 접수 문을 다시 본다. 묻기 상한을
  // 다시 세지 않는다. 이 확인과 링크의 봉하기·소켓 쓰기 사이에는 기다림이 없다(link.ts의 조회 답은 piece를 부른 뒤 바로 봉해 싣는다).
  // 열려 있으면 그 판정이 쓴 기한(closesAt)을 낸다.
  const stillOpen = (self: FrontDoorSelfCandidate): number | false | "ledger" | "clock" | "gate" | "unopened" => {
    const again = deps.ledger.frontDoorSelfCandidateOpen({ recipient: FRONT_DOOR, jobId: self.jobId });
    if (!again.known) return again.reason === "clock_unavailable" ? "clock" : "ledger";
    if (again.value === null || again.value.ref !== self.ref || again.value.inputJobId !== self.inputJobId) return false;
    const gate = gateOf(deps.gate);
    if (gate === null) return "gate";
    if (gate === "unopened") return gate;
    return gate.open && gate.stop === again.value.stopGeneration ? again.value.closesAt : false;
  };
  // 링크가 봉하기 직전에 유효한 시각(observedAt)으로 이 등록의 기한이 지났음을 봤다. 닫힘을 장부에 커밋했다고 읽힐 때만 true다.
  const expire = (jobId: string, observedAt: number): boolean => {
    const read = deps.ledger.closeExpiredFrontDoorReplies({ recipient: FRONT_DOOR, jobIds: [jobId], observedAt });
    return read.known && read.value.includes(jobId);
  };
  // 자체 갈래. null이면 이 갈래로는 줄 수 없음(작업자 갈래를 본다), 문자열이면 답하지 않는다(그 갈래의 모름).
  // 같은 digest의 등록이 여럿이면 늦게 닫히는 차례로 본다. 한 등록으로 줄 수 없음(파일 없음, 다른 입력의 기록, 기한, 낸 본문의 입력이
  // 등록과 다름, 접수 닫힘)이면 다음 등록을 본다. 손상·장애는 다음으로 넘어가지 않고 답하지 않는다.
  const selfPiece = (candidateDigest: string, offset: number): { answer: CandidateAnswer; closesAt: number | null; jobId: string } | null | "ledger" | "clock" | "gate" | "unopened" => {
    const found = deps.ledger.frontDoorSelfCandidate({ recipient: FRONT_DOOR, candidateDigest });
    if (!found.known) return found.reason === "clock_unavailable" ? "clock" : "ledger";
    if (found.value.length === 0) return null;
    const gate = gateOf(deps.gate);
    if (gate === null) return "gate";
    if (gate === "unopened") return gate;
    for (const self of found.value) {
      if (!gate.open || gate.stop !== self.stopGeneration) continue;
      // 낸 효과 줄의 본문이 이 등록의 입력으로 정상 생성자가 만든 본문이어야 한다. 다르면 다른 입력의 출력에 붙은 등록이다.
      const fields = { inputJobId: self.inputJobId, candidateDigest, jobId: self.jobId, stopGeneration: self.stopGeneration, executionGeneration: self.executionGeneration };
      if (issuedPurpose(fields, self.requestDigest) === null) continue;
      const answer = readReply(deps.backend, {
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
      if (answer.status === "unavailable") continue;
      if (answer.status !== "ok") return { answer, closesAt: null, jobId: self.jobId };
      const open = stillOpen(self);
      if (typeof open === "number") return { answer, closesAt: open, jobId: self.jobId };
      if (open !== false) return open;
    }
    return null;
  };
  // 줄 하나가 낸 후보의 본문과 그 종류의 바이트를 읽는 곳. 종류는 줄에 없어 본문의 지문이 맞는 것으로 정한다.
  const issuedFrom = (row: Publication, runId: string, owner: string) => {
    for (const [kind, source] of sources) {
      const issued = issuedPublication(deps.ledger, row, runId, owner, kind);
      if (issued === "unknown") return "unknown";
      if (issued !== null) return { issued, source };
    }
    return null;
  };
  // 게시 갈래. null이면 줄 수 없음, 문자열이면 답하지 않는다(그 갈래의 모름). 두 실행이 같은 내용을 냈으면 줄이 둘이고, 하나라도 자격이 있으면 준다.
  // seenAt은 링크가 이미 본 시각이다. 다시 읽은 시계가 그보다 이르면 이것을 쓴다.
  const publicationPiece = (candidateDigest: string, offset: number, seenAt = 0): CandidateReply | null | "ledger" | "store" | "gate" | "clock" | "unopened" => {
    const { ledger } = deps;
    const listed = ledger.publications();
    if (!listed.known) return "ledger";
    // 한 줄의 보관소를 읽지 못해도 같은 내용을 낸 다른 줄로 줄 수 있다. 끝까지 없을 때만 모름이다: 없음으로 답하면 현관이 그 게시를 올리지 않음으로 확정한다.
    let isStoreUnread = false;
    for (const row of listed.value) {
      if (row.candidateDigest !== candidateDigest || row.runId === null || row.state === "confirmed") continue;
      const run = ledger.getRun(row.runId);
      if (!run.known) return "ledger";
      const owner = run.value?.inputRequestId ?? null;
      if (owner === null) continue;
      const from = issuedFrom(row, row.runId, owner);
      if (from === "unknown") return "ledger";
      if (from === null) continue;
      const { issued, source } = from;
      const input = ledger.inputSource({ requestId: owner, now: WITHDRAWN_ONLY_AT });
      const epoch = ledger.runEpoch();
      if (!input.known || !epoch.known) return "ledger";
      if (input.value === null || input.value.ended) continue;
      const gate = gateOf(deps.gate);
      if (gate === "unopened") return gate;
      if (gate === null || !gate.open) return "gate";
      if (gate.stop !== issued.stopGeneration || epoch.value !== issued.executionGeneration) continue;
      const stored = source.read(row.runId, candidateDigest);
      if (stored.status !== "ok") {
        if (stored.status === "unknown") isStoreUnread = true;
        continue;
      }
      const at = readNow();
      if (at === null) return "clock";
      if (Math.max(at, seenAt) >= stored.expiresAt) continue;
      if (offset >= stored.bytes.length) return null;
      return {
        ...candidatePieceOf(stored.bytes, offset),
        closesAt: stored.expiresAt,
        expired: (observedAt) => answered(publicationReply(candidateDigest, offset, observedAt)),
      };
    }
    return isStoreUnread ? "store" : null;
  };
  const publicationReply = (candidateDigest: string, offset: number, seenAt?: number): CandidateReply | "unopened" | undefined => {
    const found = publicationPiece(candidateDigest, offset, seenAt);
    if (found === "unopened") return found;
    if (typeof found !== "string") return found ?? { state: "unavailable" };
    note({ kind: "unknown", cause: found });
    return undefined;
  };
  // 묻기 하나의 판정(묻기 상한은 부르는 쪽이 센다). 자체 갈래의 조각에는 링크가 기한 경과를 봤을 때 부를 다시 판정(expired)을 단다:
  // 닫힘을 커밋한 뒤 같은 판정을 다시 해 다른 등록이나 작업자 갈래, 없으면 unavailable을 낸다. 커밋하지 못하면 답하지 않는다.
  const decide = (candidateDigest: string, offset: number): CandidateReply | "unopened" | undefined => {
    const found = selfPiece(candidateDigest, offset);
    if (found === "unopened") return found;
    if (found === "ledger" || found === "clock" || found === "gate") {
      note({ kind: "unknown", cause: found });
      return undefined;
    }
    const self = found === null ? null : found.answer;
    if (found !== null && found.answer.status === "ok" && found.closesAt !== null) {
      const jobId = found.jobId;
      return {
        state: "chunk",
        total: found.answer.total,
        chunk_b64url: Buffer.from(found.answer.bytes).toString("base64url"),
        closesAt: found.closesAt,
        expired: (observedAt) => {
          if (!expire(jobId, observedAt)) {
            note({ kind: "unknown", cause: "ledger" });
            return undefined;
          }
          return answered(decide(candidateDigest, offset));
        },
      };
    }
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
    if (answer.status === "unavailable" && sources.length > 0) return publicationReply(candidateDigest, offset);
    // invalid는 물은 위치가 내용 밖이다(계약 해석기가 digest·위치의 꼴은 이미 보았다). 낸 후보라도 그 위치의 조각은 없으므로 줄 수 없음이다.
    if (answer.status === "unavailable" || answer.status === "invalid") return { state: "unavailable" };
    note({ kind: "unknown", cause: answer.status === "corrupt" ? "corrupt" : ledgerUnknown ? "ledger" : "store" });
    return undefined;
  };
  return {
    piece(candidateDigest: string, offset: number): CandidateReply | CandidateUnopened | undefined {
      if (!admit()) return undefined;
      const found = decide(candidateDigest, offset);
      if (found !== "unopened") return found;
      note({ kind: "unopened" });
      if (deps.gate.onOpened === undefined) return undefined;
      return {
        state: "unopened",
        onOpened: (fire) => deps.gate.onOpened?.(fire) ?? (() => {}),
        // 묻기 상한은 받을 때 이미 셌다.
        again: () => answered(decide(candidateDigest, offset)),
      };
    },
  };
}
