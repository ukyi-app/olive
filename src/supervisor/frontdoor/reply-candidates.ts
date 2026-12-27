// 감독이 스스로 만든 답 글 후보를 저장·등록해 현관에 내는 내부 연산(D-233). src/에서 부르는 곳은 시험 클러스터의 고정 답 도구(test-reply.ts),
// 대화 도구 request_reply의 처리기 후보(reply-tool.ts), 쓸 계정이 없을 때의 고정 안내(blocked-notice.ts) 셋이다(test/supervisor/frontdoor/outputs.test.ts의 정적 시험).
//
// 받는 것은 넷뿐이다: 입력 job_id(장부가 이 현관이 queued로 확정한, 취소·잊음·만료가 없는 입력 한 건인지 확인한다), 호출 키(생산자와
// UUID), 답 글 텍스트, 목적(purpose, 없으면 answer). 받는 쪽(front-door)은 여기서 고정한다. 원문·인용·채널·webhook·파일 경로·자격은 받지 않는다:
// 보낼 곳은 현관이 그 입력에서 고른다.
//
// 처음 내는 차례:
// 1. B-F04 바이트({"v":1,"text":…})를 한 번 만들고 candidate_digest = SHA-256(그 바이트). 같은 바이트를 보관·해시·조각에 그대로 쓴다.
// 2. 호출 키의 등록을 먼저 찾는다. 있으면 아래 "다시"다.
// 3. 장부로 입력을 확인한다(frontDoorInputSource). 대화 도구의 답이면 같은 세션의 잊음도 본다(peekForgottenBeside, 고정 안내는 뺀다). 등록 기한은 그 입력의 원문 만료다(입력보다 오래 두지 않는다).
// 4. 송신기의 prepare가 새 job_id와 지금의 두 세대를 정한다.
// 5. 결과 보관소에 그 job_id의 자리로 보관한다(storeReply: 배타 생성, 파일·폴더 fsync, 다시 읽어 대조한 뒤에만 참조).
// 6. 송신기가 장부 묶음 쓰기 한 IMMEDIATE 트랜잭션(입력 재검사, 낸 출력·등록·낸 효과) → 접수 문 → 그 등록의 마지막 자격 확인(장부
//    frontDoorSelfCandidateOpen, 장부 시각) → 봉하기·싣기를 한다. 장부가 적지 않았으면
//    싣지 않고, 이 호출이 새로 만든 파일은 장부에 그 자리의 등록이 없음을 다시 읽어 확인한 뒤에만 지운다(확인하지 못하면 기한 정리에 맡긴다).
// 2~6의 장부 쓰기까지 await가 없다: 같은 프로세스에서 같은 호출 키가 그 사이에 끼어 두 번째 job_id를 만들지 못한다.
//
// 다시(호출 키의 등록이 있다): 같은 입력·같은 digest여야 한다(아니면 conflict). 등록의 job_id·두 세대로 같은 본문을 다시 만들어 장부의
// request_digest와 대조하고, 보관된 파일을 대조한다. 세대가 바뀌었거나 입력이 닫혔거나 파일을 줄 수 없으면 내지 않는다. 새 job_id로도
// 내지 않는다(정지·풀기 뒤 옛 답을 새 작업으로 보내지 않는다). 목적은 이번 호출이 아니라 낸 본문의 것이다(issuedPurpose). 그 밖이면 같은 작업을 먼저 묻고(job_lookup), 현관이 모를 때만 같은 조건을
// 다시 확인한 뒤 같은 본문을 다시 싣는다. resume은 글을 받지 않고 등록만으로 이 길을 탄다: 고정 안내는 까닭과 시각이 박자마다 달라져, 글을 새로 지어
// answer로 다시 부르면 conflict가 되고 이미 등록한 글이 현관에 닿지 않는다.
//
// 함정: 답 글 텍스트·바이트를 기록·예외·결과에 싣지 않는다. 결과는 갈래 이름과 송신기의 결과(job_id·digest)뿐이다.
import { createHash } from "node:crypto";
import { digestOf } from "../../contract/v1/index.ts";
import { REPLY_PURPOSES } from "../../contract/v2/index.ts";
import { type FrontDoorReplyCandidate, type FrontDoorSelfCandidateInput, isNoticeKey, type Ledger, REPLY_PRODUCER_KINDS, type ReplyProducerKind, type ReplyReads } from "../../ledger/index.ts";
import { deleteStored, REPLY_MAX_BYTES, type ReplyClosures, readReply, type ResultBackend, storeReply } from "../scheduler/result-store.ts";
import { createFrontDoorOutputs, failsAgain, type OutputAttempt, type OutputDeps, type OutputLedger, type OutputOutcome, type SelfOpen } from "./outputs.ts";

const FRONT_DOOR = "front-door";
export type ReplyPurpose = (typeof REPLY_PURPOSES)[number];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// 호출 키. test_reply는 시험 고정 답이고 키는 반드시 그 입력 job_id다(입력마다 하나, 장부 판 17도 같은 CHECK). tool은 대화 도구(키 =
// 도구 호출 ID)이거나, 키가 그 입력 job_id면 고정 안내(장부의 isNoticeKey)다.
export interface ReplyCallKey {
  readonly producer: ReplyProducerKind;
  readonly key: string;
}

// assigned: 시험 고정 답의 대기 표식(장부 판 18)이 이미 정한 출력 job_id와 그때의 두 세대. test_reply 호출만 싣는다. 실으면 새 job_id를
// 뽑지 않고, 지금 세대가 표식과 다르면 보관·장부 쓰기 전에 내지 않으며(withheld generation_changed), 호출 키의 등록이 다른 job_id면 conflict다.
export interface ReplyRequest {
  readonly inputJobId: string;
  readonly callKey: ReplyCallKey;
  readonly text: string;
  // 처음 낼 때의 목적. 없으면 answer다.
  readonly purpose?: ReplyPurpose;
  readonly assigned?: ReplyAssigned;
}

export interface ReplyAssigned {
  readonly jobId: string;
  readonly stopGeneration: number;
  readonly executionGeneration: number;
}

// 한 번 부른 결과. 송신기의 결과(OutputOutcome)에 더해:
// - refused: 내지 않았다. invalid_request(꼴), too_large(B-F04 바이트가 REPLY_MAX_BYTES 초과), input_closed(입력이 닫혔거나 이 현관의
//   queued 입력이 아니거나, 대화 도구의 답인데 같은 세션의 말을 잊음), conflict(같은 호출 키에 다른 입력·내용).
// - unknown: 장부·보관소를 읽거나 쓰지 못했다. 싣지 않았다.
// - withheld: 등록된 작업을 다시 내지 않았다(세대가 바뀜, 입력이 닫힘, 보관된 답 글을 줄 수 없음).
export type ReplyOutcome =
  | { readonly kind: "refused"; readonly reason: "invalid_request" | "too_large" | "input_closed" | "conflict" }
  | { readonly kind: "unknown"; readonly stage: "ledger" | "store" }
  | { readonly kind: "withheld"; readonly reason: "generation_changed" | "input_closed" | "stored_unavailable" }
  | OutputOutcome;

export type ReplyLedger = OutputLedger &
  Pick<Ledger, "frontDoorInputSource" | "peekForgottenBeside" | "peekForgottenBesideStrict" | "frontDoorReplyCandidate" | "frontDoorReplyRefRegistered" | "frontDoorSelfCandidateOpen" | "closeExpiredFrontDoorReplies">;

export type ReplyDeps = Omit<OutputDeps, "ledger" | "reads"> & {
  readonly ledger: ReplyLedger;
  // 등록, 입력의 근거, 실행 세대를 읽는 자리. 빠지면 ledger다. 읽기 한 번의 실패로 감독을 끝내면 안 되는 생산자가 장부의 peekReplyReads를 준다.
  readonly reads?: ReplyReads;
  // 결과 보관소의 백엔드(조립의 결과 보관 폴더와 같은 것).
  readonly backend: ResultBackend;
};

export interface ReplyCandidates {
  answer(request: ReplyRequest): Promise<ReplyOutcome>;
  // 이미 등록한 호출만 등록의 바이트 그대로 이어 묻는다. 등록이 없으면 invalid_request이고 새로 내지 않는다.
  resume(callKey: ReplyCallKey): Promise<ReplyOutcome>;
}

// 실제로 낼 수 있는 연결과 문. 던지면 아니다.
export function replyReady(deps: Pick<ReplyDeps, "current" | "gate">): boolean {
  try {
    const link = deps.current();
    if (link === undefined || link.handshake() !== "agreed") return false;
    return deps.gate.intakeOpen() === true && Number.isSafeInteger(deps.gate.stopGeneration());
  } catch {
    return false;
  }
}

// 이 프로세스에서 그 작업을 더 볼 필요가 없는 결과. 현관이 확정했거나, 내부 연산이 영구히 내지 않는 결과다. 송신기 결과의 영구 실패는
// 송신기의 다시 내기 규칙과 같은 판정(outputs.ts의 failsAgain)을 쓴다. 그 밖(모름, 싣지 못함, 현관이 받았지만 아직 확정 전)은 나중에
// 같은 job_id로 다시 본다.
export function replyFinished(outcome: ReplyOutcome): boolean {
  if (outcome.kind === "answered") return outcome.status.state === "confirmed";
  if (outcome.kind === "refused" || outcome.kind === "withheld") return true;
  if (outcome.kind === "unknown") return false;
  return failsAgain(outcome);
}

// 기록에 남길 결과의 갈래 이름. 글도 job_id도 없다.
export function replyReason(outcome: ReplyOutcome): string {
  if (outcome.kind === "answered") return outcome.status.state;
  if (outcome.kind === "unanswered") return outcome.cause;
  return outcome.kind === "unknown" ? outcome.stage : outcome.reason;
}

// 답 글 정리(sweepReplies)의 만료 관측 포트를 장부에 잇는다. 장부가 답하지 못하면(모름·시계 무효) null이다. 판정 시각은 장부 시각이다.
export function ledgerReplyClosures(ledger: Pick<Ledger, "closeExpiredFrontDoorReplies">): ReplyClosures {
  return {
    close(jobIds) {
      const read = ledger.closeExpiredFrontDoorReplies({ recipient: FRONT_DOOR, jobIds });
      return read.known ? read.value : null;
    },
  };
}

// B-F04 답 글 내용 v1의 바이트. 빈 글과 짝 없는 서로게이트는 null이다(B-F04는 유니코드 스칼라 한 개 이상).
// 문자열 이스케이프는 JSON.stringify 그대로이고 정규화·trim을 하지 않는다.
export function replyContent(text: unknown): Uint8Array | null {
  if (typeof text !== "string" || text.length === 0 || /\p{Cs}/u.test(text)) return null;
  return new TextEncoder().encode(`{"v":1,"text":${JSON.stringify(text)}}`);
}

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const onlyKeys = (value: Record<string, unknown>, keys: readonly string[]) => Object.keys(value).every((key) => keys.includes(key));

export const isReplyPurpose = (value: unknown): value is ReplyPurpose => (REPLY_PURPOSES as readonly unknown[]).includes(value);

function parse(request: unknown): { inputJobId: string; producer: ReplyProducerKind; key: string; text: string; purpose: ReplyPurpose; assigned: ReplyAssigned | null } | null {
  if (!isPlainObject(request) || !onlyKeys(request, ["inputJobId", "callKey", "text", "purpose", "assigned"])) return null;
  const { inputJobId, callKey, text, purpose = "answer" } = request;
  if (!isReplyPurpose(purpose)) return null;
  if (typeof inputJobId !== "string" || !UUID.test(inputJobId) || typeof text !== "string") return null;
  if (!isPlainObject(callKey) || !onlyKeys(callKey, ["producer", "key"])) return null;
  const { producer, key } = callKey;
  if (!(REPLY_PRODUCER_KINDS as readonly unknown[]).includes(producer) || typeof key !== "string" || !UUID.test(key)) return null;
  if (producer === "test_reply" && key !== inputJobId) return null;
  let assigned: ReplyAssigned | null = null;
  if (request.assigned !== undefined) {
    const given = request.assigned;
    if (producer !== "test_reply" || !isPlainObject(given) || !onlyKeys(given, ["jobId", "stopGeneration", "executionGeneration"])) return null;
    const { jobId, stopGeneration, executionGeneration } = given;
    if (typeof jobId !== "string" || !UUID.test(jobId) || jobId === inputJobId) return null;
    if (!Number.isSafeInteger(stopGeneration) || (stopGeneration as number) < 0 || !Number.isSafeInteger(executionGeneration) || (executionGeneration as number) < 1) return null;
    assigned = { jobId, stopGeneration: stopGeneration as number, executionGeneration: executionGeneration as number };
  }
  return { inputJobId, producer: producer as ReplyProducerKind, key, text, purpose, assigned };
}

interface ReplyFields {
  readonly inputJobId: string;
  readonly candidateDigest: string;
  readonly jobId: string;
  readonly stopGeneration: number;
  readonly executionGeneration: number;
}

// 정상 생성자가 만드는 답 글 출력 본문의 request_digest. 입력·목적·digest와 job_id·두 세대만으로 다시 만든다. 만들지 못하면 null이다.
export function replyRequestDigest(fields: ReplyFields, purpose: ReplyPurpose = "answer"): string | null {
  try {
    return digestOf(replyBody(fields, purpose));
  } catch {
    return null;
  }
}

// 장부에 적힌 request_digest(requestDigest)로 낸 본문의 목적. 후보 조회와 다시 내기는 이것으로 등록의 입력이 실제로 낸 본문의 입력과 같은지도 본다:
// 어느 목적의 본문과도 다르면 null이고 그 등록을 근거로 쓰지 않는다.
// 함정: 장부에는 목적의 칸이 없다. 시작 알림을 내는 스위치의 지금 값으로 정하면, 끈 뒤에 이미 낸 시작 알림의 내용을 주지 못한다.
export function issuedPurpose(fields: ReplyFields, requestDigest: string): ReplyPurpose | null {
  return REPLY_PURPOSES.find((purpose) => replyRequestDigest(fields, purpose) === requestDigest) ?? null;
}

function replyBody(fields: ReplyFields, purpose: ReplyPurpose) {
  return {
    input_job_id: fields.inputJobId,
    purpose,
    candidate_digest: fields.candidateDigest,
    job_id: fields.jobId,
    stop_generation: fields.stopGeneration,
    execution_generation: fields.executionGeneration,
  };
}

export function createReplyCandidates(deps: ReplyDeps): ReplyCandidates {
  const reads = deps.reads ?? deps.ledger;
  // 송신 경계의 마지막 확인: 장부에 적힌 그 등록이 지금 장부 시각으로도 열려 있고 같은 자리·입력인가.
  // 열려 있으면 그 확인이 판정에 쓴 기한을 낸다: 링크가 봉하기 직전에 읽은 시각과 대조한다.
  const selfOpen = (attempt: OutputAttempt): SelfOpen => {
    const self = attempt.self;
    if (self === undefined) return { state: "closed" };
    const read = deps.ledger.frontDoorSelfCandidateOpen({ recipient: FRONT_DOOR, jobId: attempt.job.job_id });
    if (!read.known) return { state: "unknown" };
    return read.value !== null && read.value.ref === self.storedRef && read.value.inputJobId === self.inputJobId ? { state: "open", closesAt: read.value.closesAt } : { state: "closed" };
  };
  // 링크가 봉하기 직전에 본 만료의 닫힘을 장부에 적는다. 적혔다고 읽힐 때만 true다.
  const selfExpired = (attempt: OutputAttempt, observedAt: number): boolean => {
    const read = deps.ledger.closeExpiredFrontDoorReplies({ recipient: FRONT_DOOR, jobIds: [attempt.job.job_id], observedAt });
    return read.known && read.value.includes(attempt.job.job_id);
  };
  const outputs = createFrontDoorOutputs({ ledger: deps.ledger, reads, gate: deps.gate, current: deps.current, now: deps.now, random: deps.random, selfOpen, selfExpired });

  // 장부의 입력 확인. null이면 닫힘(근거 없음), "unknown"이면 모름. 대화 도구의 답에는 같은 세션의 잊은 말이 옮겨져 있을 수 있다. 등록도 같은 것을
  // 거절하지만 그 거절은 부른 쪽에 모름으로 가므로, 닫혔다고 답하려면 여기서 먼저 봐야 한다. 그 읽기에 실패하면 잊은 말이 없는 것으로 보고 이어 간다.
  // 고정 안내에는 세션의 말이 없어 장부와 똑같이 보지 않는다.
  function activeInput(inputJobId: string, producer: ReplyProducerKind, key: string): { expiresAt: number; checkedAt: number } | null | "unknown" {
    try {
      const read = reads.frontDoorInputSource({ sender: FRONT_DOOR, inputJobId });
      if (!read.known) return "unknown";
      if (read.value === null) return null;
      if (producer === "tool" && !isNoticeKey(producer, key, inputJobId)) {
        const forgotten = deps.ledger.peekForgottenBeside({ requestId: inputJobId });
        if (forgotten.known && forgotten.value) return null;
      }
      return { expiresAt: read.value.expiresAt, checkedAt: read.value.checkedAt };
    } catch {
      return "unknown";
    }
  }

  // 등록된 작업을 지금 다시 내도 되는가: 같은 두 세대, 열린 입력, 대조되는 보관 파일. null이면 내도 된다.
  function stillValid(found: FrontDoorReplyCandidate): Extract<ReplyOutcome, { kind: "withheld" | "unknown" }> | null {
    let stop: number | null;
    let epoch: ReturnType<OutputLedger["runEpoch"]>;
    try {
      stop = deps.gate.stopGeneration();
      epoch = reads.runEpoch();
    } catch {
      return { kind: "unknown", stage: "ledger" };
    }
    // 정지 세대를 읽지 못한 것(null)은 세대가 바뀐 것이 아니다. 바뀜으로 보면 다시 낼 수 있는 답 글을 영구히 거둔다.
    if (!epoch.known || !Number.isSafeInteger(stop)) return { kind: "unknown", stage: "ledger" };
    if (stop !== found.stopGeneration || epoch.value !== found.executionGeneration) return { kind: "withheld", reason: "generation_changed" };
    let open: ReturnType<ReplyLedger["frontDoorSelfCandidateOpen"]>;
    try {
      open = deps.ledger.frontDoorSelfCandidateOpen({ recipient: FRONT_DOOR, jobId: found.jobId });
    } catch {
      return { kind: "unknown", stage: "ledger" };
    }
    if (!open.known) return { kind: "unknown", stage: "ledger" };
    if (open.value === null || open.value.ref !== found.storedRef) return { kind: "withheld", reason: "input_closed" };
    const check = readReply(deps.backend, {
      ref: found.storedRef,
      outputJobId: found.jobId,
      inputJobId: found.inputJobId,
      digest: found.candidateDigest,
      closesAt: open.value.closesAt,
      now: open.value.checkedAt,
      offset: 0,
      length: REPLY_MAX_BYTES,
      maxChunkBytes: REPLY_MAX_BYTES,
      maxContentBytes: REPLY_MAX_BYTES,
    });
    if (check.status === "ok") return null;
    if (check.status === "unavailable") return { kind: "withheld", reason: "stored_unavailable" };
    return { kind: "unknown", stage: "store" };
  }

  async function again(found: FrontDoorReplyCandidate, inputJobId: string, digest: string, assigned: ReplyAssigned | null): Promise<ReplyOutcome> {
    if (found.inputJobId !== inputJobId || found.candidateDigest !== digest) return { kind: "refused", reason: "conflict" };
    if (assigned !== null && found.jobId !== assigned.jobId) return { kind: "refused", reason: "conflict" };
    const fields = { inputJobId, candidateDigest: digest, jobId: found.jobId, stopGeneration: found.stopGeneration, executionGeneration: found.executionGeneration };
    // 장부에 적은 원 요청과 다시 만든 본문이 다르면 같은 작업이 아니다. 다른 본문을 같은 job_id로 싣지 않는다.
    const purpose = issuedPurpose(fields, found.requestDigest);
    if (purpose === null) return { kind: "unknown", stage: "ledger" };
    const self: FrontDoorSelfCandidateInput = {
      inputJobId,
      storedRef: found.storedRef,
      expiresAt: found.expiresAt,
      producerKind: found.producerKind,
      dedupeKey: found.dedupeKey,
    };
    const attempt: OutputAttempt = {
      job: { job_id: found.jobId, action: "reply_candidate", request_digest: found.requestDigest },
      body: replyBody(fields, purpose),
      stopGeneration: found.stopGeneration,
      executionGeneration: found.executionGeneration,
      self,
    };
    const before = stillValid(found);
    if (before !== null) return before;
    const asked = await outputs.lookup(attempt);
    if (asked.kind !== "answered" || asked.status.state !== "unknown") return asked;
    // 묻는 사이 정지·취소·잊기·만료가 왔을 수 있다. 싣기 직전에 같은 조건을 다시 본다.
    const now = stillValid(found);
    return now !== null ? now : outputs.resend(attempt);
  }

  // 장부가 적지 않은 출력의 파일. 어느 호출의 등록도 그 저장 참조를 가리키지 않는다고 읽힐 때만 지운다(못 읽으면 남겨 기한 정리에
  // 맡긴다). 함정: 이 호출의 키로만 찾으면, 같은 자리를 재사용해 등록한 다른 호출의 파일을 지운다.
  function dropOrphan(ref: string): void {
    try {
      const read = reads.frontDoorReplyRefRegistered({ storedRef: ref });
      if (read.known && read.value === false) deleteStored(deps.backend, ref);
    } catch {
      // 남긴다.
    }
  }

  function registered(callKey: ReplyCallKey): FrontDoorReplyCandidate | null | "unknown" {
    try {
      const read = reads.frontDoorReplyCandidate({ producerKind: callKey.producer, dedupeKey: callKey.key });
      return read.known ? read.value : "unknown";
    } catch {
      return "unknown";
    }
  }

  return {
    async resume(callKey: ReplyCallKey): Promise<ReplyOutcome> {
      const found = registered(callKey);
      if (found === "unknown") return { kind: "unknown", stage: "ledger" };
      return found === null ? { kind: "refused", reason: "invalid_request" } : again(found, found.inputJobId, found.candidateDigest, null);
    },
    async answer(request: ReplyRequest): Promise<ReplyOutcome> {
      const parsed = parse(request);
      const bytes = parsed === null ? null : replyContent(parsed.text);
      if (parsed === null || bytes === null) return { kind: "refused", reason: "invalid_request" };
      if (bytes.length > REPLY_MAX_BYTES) return { kind: "refused", reason: "too_large" };
      const digest = sha256(bytes);
      const { inputJobId, producer, key, purpose, assigned } = parsed;

      const found = registered({ producer, key });
      if (found === "unknown") return { kind: "unknown", stage: "ledger" };
      if (found !== null) return again(found, inputJobId, digest, assigned);

      const input = activeInput(inputJobId, producer, key);
      if (input === "unknown") return { kind: "unknown", stage: "ledger" };
      if (input === null) return { kind: "refused", reason: "input_closed" };
      const draft = { action: "reply_candidate", fields: { input_job_id: inputJobId, purpose, candidate_digest: digest } } as const;
      const prepared = assigned === null ? outputs.prepare(draft) : outputs.prepare(draft, assigned.jobId);
      if ("kind" in prepared) return prepared;
      // 표식의 세대와 지금 세대가 다르면(정지·풀기 뒤) 옛 표식의 답을 새 세대의 작업으로 내지 않는다. 보관·장부 쓰기 전이다.
      if (assigned !== null && (prepared.stopGeneration !== assigned.stopGeneration || prepared.executionGeneration !== assigned.executionGeneration)) {
        return { kind: "withheld", reason: "generation_changed" };
      }
      const stored = storeReply(deps.backend, { outputJobId: prepared.job.job_id, inputJobId, digest, body: bytes, now: input.checkedAt, expiresAt: input.expiresAt });
      if (stored.status !== "stored") return { kind: "unknown", stage: "store" };
      // resend는 장부 묶음 쓰기까지 기다림 없이 한다(위 2~6).
      const outcome = await outputs.resend({ ...prepared, self: { inputJobId, storedRef: stored.ref, expiresAt: input.expiresAt, producerKind: producer, dedupeKey: key } });
      if (outcome.kind === "not_recorded" && stored.created) dropOrphan(stored.ref);
      return outcome;
    },
  };
}
