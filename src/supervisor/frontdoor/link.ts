// 감독 쪽 현관 연결 하나의 olive-control/v2 상태: 인사, 이 연결에서 보내고 기다리는 요청, 받는 봉투의 검증 문맥.
// 계약 모듈(src/contract/v2/)은 상태를 갖지 않으므로 그 문맥을 연결마다 여기서 든다(v2.md "구현이 지킬 것").
//
// 이 모듈이 하는 것: 현관의 인사에 답하고 연결의 인사 상태를 정한다. 복원에 필요한 두 가지를 현관에 묻는다(권위 정지 기록,
// 작업 결과). 현관의 조회 둘(job_lookup, execution_generation_lookup)에는 장부 읽기 포트(answers)의 값으로 답한다.
// 검증된 현관의 효과는 처리기 포트(effects)에 넘기고, 돌려받은 작업 결과를 바로 답(job_status)으로 싣는다. 처리기가 던지면 답하지
// 않는다(현관에는 모름). 효과를 적용하고 작업 기록을 쓰는 것은 처리기(effects.ts)의 일이다. 후보 내용 조회(candidate_fetch)에는 후보 포트
// (candidates)의 조각으로, 배운 문장 묶음의 조회(learned_fetch)에는 그 포트(learned)의 조각으로 답한다. 감독의 출력 효과 하나를 싣고 그 바로 답을 기다리는 길(sendOutput)을 송신기(outputs.ts)에 준다.
// 입력 원문의 조각 하나를 묻고 그 답을 기다리는 길(fetchSourcePiece)을 원문 요청기(sources.ts)에 준다. 받은 조각은 기록하지 않는다.
// 저장소 하나의 기준 커밋과 트리를 묻는 길(lookupRepositoryBase)을 기준 조회(repository-base.ts)에 준다.
// 리뷰할 PR의 두 커밋과 트리를 묻는 길(lookupPullRequest)을 PR 고정 조회(pull-request.ts)에 준다.
// 병합된 지식 글의 조각 하나를 묻는 길(fetchKnowledgePiece)을 부르는 쪽에 준다. 받은 조각은 기록하지 않는다.
// 하지 않는 것: 바이트 틀(크기 상한·중복 키)과 TLS, 재접속, 키의 출처(D-68 미정). 키와 서명은 포트로 받는다.
import type { KeyObject } from "node:crypto";
import {
  afterHandshake,
  type BaseLookup,
  type BaseReply,
  type CandidateFetch,
  type CandidatePiece,
  CONTRACT,
  type Envelope,
  FRONTDOOR_CONTRACT,
  type GenerationAuthorities,
  type HandshakeState,
  type JobRef,
  type JobStatus,
  type KnowledgeChunkReply,
  type KnowledgeFetch,
  type KnowledgePiece,
  type LearnedFetch,
  type LearnedPiece,
  type LookupOutcome,
  limits,
  type NoAnswerCause,
  type NonceStore,
  type PinnedPull,
  publicationLookupOf,
  type PullLookup,
  type PullReply,
  type RejectReason,
  type RepositoryBase,
  type SealInput,
  type SourceChunkReply,
  type SourceFetch,
  type SourcePiece,
  type StopRecord,
  type StopRecordOutcome,
  type VerifyContext,
} from "../../contract/v2/index.ts";
import type { PeerContractAnswer } from "../../ledger/index.ts";
import type { Random } from "../dispatch/ports.ts";
import type { AnswerLearned } from "../learned/bundle.ts";
import type { FrontPeers } from "../runtime/peers.ts";
import type { FrontDoorRecoveryQueries, PublicationReply, StopLedgerReply } from "./recovery.ts";

// 현관의 이웃 이름. 복원기의 필수 이웃 목록과 같은 이름이다(test-double.ts의 TEST_FRONT_DOOR_PEERS[0]).
export const FRONT_DOOR_PEER = "front-door";

const NONCE_BYTES = 16;

// 현관의 조회에 줄 값. 던지면 모름으로 본다.
export interface FrontDoorAnswers {
  // 현관이 낸 작업 하나의 결과(계약의 JobStatus). 같은 job_id에 동작이나 request_digest가 다르게 기록돼 있으면 confirmed가 아니어야 한다.
  jobStatus(job: JobRef): JobStatus;
  // 장부의 지금 실행 세대(run_epoch). 모르면 undefined이고 감독은 답하지 않는다(계약에 모름의 답이 없다).
  executionGeneration(): number | undefined;
}

// 검증을 지난 현관의 효과 하나. body는 계약 해석기의 값, job은 검증기가 원본에서 읽은 작업(본문의 job_id, 동작, 봉투의 body_digest)이다.
export interface VerifiedEffect {
  readonly action: string;
  readonly body: unknown;
  readonly job: JobRef;
}

// 현관의 효과 처리기. 검증된 효과 하나를 처리하고 그 작업의 결과(계약의 JobStatus)를 돌려준다. 던지면 그 효과에 답하지 않는다(현관에는
// 모름이고, 같은 본문의 재전달이나 job_lookup으로 다시 묻는다). 장부에 잇는 구현은 effects.ts의 ledgerEffects다.
export interface FrontDoorEffects {
  apply(effect: VerifiedEffect): JobStatus | Promise<JobStatus>;
}

// 후보 내용 조회의 조각. 이 현관에 낸 후보만 내용을 주고, 낸 적 없음·모름·지움은 모두 { state: "unavailable" } 한 값이다(v2.md "줄 수
// 없음"). undefined는 답하지 않음이다(보관소 장애, 묻기 상한): 현관에는 시간 초과(모름)라 같은 묻기를 다시 낸다. 던져도 같다.
// 장부·결과 보관소에 잇는 구현은 candidates.ts의 ledgerCandidates다.
// closesAt이 있는 조각(감독이 만든 답 글)은 그 시각부터 닫힌다: 봉투를 봉하기 직전에 읽은 issued_at이 closesAt 이상이면 그 조각을 싣지
// 않는다. 마지막 장부 확인과 봉하기 사이에 흐른 시간이 기한 안에 들게 하는 자리다. 그때 링크는 expired(issued_at)를 부른다: 후보 포트가
// 그 등록의 닫힘을 장부에 커밋한 뒤 같은 묻기를 다시 판정한 답을 낸다(다른 등록·작업자 결과가 없으면 unavailable). 커밋하지 못했으면
// undefined이고 답하지 않는다. issued_at을 읽지 못하면(시계 무효) 만료를 확정할 수 없으므로 답하지 않는다.
export interface FrontDoorCandidates {
  piece(candidateDigest: string, offset: number): CandidateReply | undefined;
}

export type CandidateReply = CandidatePiece & { readonly closesAt?: number; readonly expired?: (observedAt: number) => CandidateReply | undefined };

// 실을 본문의 기한(closesAt)이 봉하기 직전에 유효한 시계로 읽은 시각(observedAt)으로 이미 지났고, 그 닫힘을 장부에 커밋했다. 싣지 않았다.
export class SendDeadlinePassed extends Error {
  readonly observedAt: number;
  constructor(observedAt: number) {
    super("send_deadline_passed");
    this.name = "SendDeadlinePassed";
    this.observedAt = observedAt;
  }
}

// 기한이 있는 본문을 싣지 않았고 그 기한이 지났는지는 확정하지 못했다(봉하기 직전의 시계가 무효, 또는 본 만료의 닫힘을 커밋하지 못함).
// 다시 해 볼 수 있다.
export class SendDeadlineUnknown extends Error {
  constructor() {
    super("send_deadline_unknown");
    this.name = "SendDeadlineUnknown";
  }
}

// 싣기의 선택 값. closesAt이 있으면 봉투의 issued_at이 그보다 앞설 때만 싣는다. 유효한 issued_at이 closesAt 이상이면 expire(issued_at)로
// 그 닫힘을 커밋한다. true(커밋함)일 때만 SendDeadlinePassed이고, 아니면(없음·false·던짐) SendDeadlineUnknown이다.
export interface SendOptions {
  readonly closesAt?: number;
  readonly expire?: (observedAt: number) => boolean;
}

// 한 조회의 답에서 만료를 보고 다시 판정하는 횟수의 상한. 한 번마다 등록 하나가 닫히므로 보통 같은 digest의 등록 수에서 끝난다.
const EXPIRED_ROUNDS_MAX = 16;

export interface FrontDoorLinkDeps {
  // 장부 시계(Unix epoch 밀리초). 받는 봉투의 시한 대조와 보내는 봉투의 issued_at에 쓴다.
  readonly now: () => number;
  // 현관의 효과 서명 공개 키. 어디서 얻는지(D-68 미정)는 이 포트를 만드는 쪽이 정한다. undefined면 현관의 모든 봉투가 unknown_sender다.
  readonly frontDoorKey: () => KeyObject | undefined;
  // 감독의 키로 봉한다. 구현은 FRONTDOOR_CONTRACT.seal(input, 감독 개인 키) 그대로여야 한다. 키 재료는 이 포트의 구현만 쥔다.
  readonly seal: (input: SealInput) => Envelope;
  // CSPRNG. 요청 ID와 nonce가 여기서 온다.
  readonly random: Random;
  // 감독의 정책 판 번호(D-108). 인사에서 현관의 값과 글자 그대로 비교한다.
  readonly policyRevision: string;
  // 받는 순간의 접수와 세대 권위 값. 계약이 효과의 접수·세대를 이 값으로 대조한다. 모르면 { known: false }로 준다(지어내지 않는다).
  readonly authority: () => { readonly intakeOpen: boolean; readonly generations: GenerationAuthorities };
  // 받은 nonce. 연결마다 두지 않고 감독 전체가 하나를 함께 쓴다: 연결마다 두면 잡아 둔 봉투를 새 연결에서 시한 안에 되풀이할 수 있다.
  // 함정: 되풀이 막기는 감독 프로세스 안에서만이다(createNonceBook). 재시작 뒤 시한 안의 되풀이는 처리기가 job_id로 가른다.
  readonly nonces: NonceStore;
  // 봉투 하나를 이 연결에 싣는다. 던지거나 거절하면 실리지 않은 것으로 본다.
  readonly send: (envelope: Envelope) => void | Promise<void>;
  // 현관의 조회에 줄 값. 장부를 읽는 구현은 answers.ts의 ledgerAnswers다.
  readonly answers: FrontDoorAnswers;
  // 현관의 효과 처리기. 장부에 잇는 구현은 effects.ts의 ledgerEffects다.
  readonly effects: FrontDoorEffects;
  // 후보 내용 조회에 줄 조각. 없으면 그 조회는 unhandled다(답하지 않는다).
  readonly candidates?: FrontDoorCandidates;
  // 배운 문장 묶음의 물음에 줄 조각(learned/bundle.ts). 없으면 그 조회는 unhandled다(답하지 않는다). 묻기 상한은 그 포트가 센다.
  readonly learned?: AnswerLearned;
  // ms 뒤에 fire를 한 번 부른다. 돌려준 함수는 취소다.
  readonly setTimer: (ms: number, fire: () => void) => () => void;
  // 보낸 요청 하나의 답을 기다리는 시간. 지나면 그 물음은 timeout(모름)이다.
  readonly replyWaitMs: number;
}

// 원문 조각 하나를 물은 결과(fetchSourcePiece). 답을 받지 못했으면(시간 초과·취소, 끊김) 원문이 없다는 뜻이 아니다. 답은 계약이 물은
// 네 칸과 대조한 뒤의 값이다.
export type SourcePieceOutcome = { readonly answered: true; readonly reply: SourceChunkReply } | { readonly answered: false; readonly cause: NoAnswerCause };

// 원문·기준·PR·지식 글 묻기 하나의 기다림. waitMs는 이 묻기만의 상한이고 replyWaitMs보다 길게 기다리지 않는다(남은 조립 예산을 넘기지 않게 부르는 쪽이
// 줄인다). signal이 취소되면 기다림을 지우고 timeout(모름)으로 끝낸다.
export interface SourceFetchOptions {
  readonly waitMs?: number;
  readonly signal?: AbortSignal;
}

// 저장소의 기준을 물은 결과(lookupRepositoryBase). 답을 받지 못한 것은 현관이 정한 unavailable이 아니라 모름이다.
export type RepositoryBaseOutcome = { readonly answered: true; readonly base: RepositoryBase } | { readonly answered: false; readonly cause: NoAnswerCause };

// PR 하나의 두 커밋을 물은 결과(lookupPullRequest). 답을 받지 못한 것은 현관이 정한 unavailable이 아니라 모름이다.
export type PullRequestOutcome = { readonly answered: true; readonly pull: PinnedPull } | { readonly answered: false; readonly cause: NoAnswerCause };

// 지식 글의 조각 하나를 물은 결과(fetchKnowledgePiece). 답을 받지 못한 것은 현관이 정한 unavailable이 아니라 모름이다.
export type KnowledgePieceOutcome = { readonly answered: true; readonly piece: KnowledgePiece } | { readonly answered: false; readonly cause: NoAnswerCause };

// 받은 봉투 하나를 어떻게 했는가.
// - rejected: 계약이 거절했다. 답하지 않는다(v2에는 거절 메시지가 없다).
// - handshake: 인사를 받아 연결의 상태를 정했다. replied는 답 봉투를 실었는가. replied: false면 이 연결은 이미 닫혔다(close()와 같다):
//   답을 받지 못한 현관은 감독의 묻기를 handshake_required로 버리므로, 붙은 채 두면 이웃 행은 "붙음"인데 묻기는 늘 모름이 된다.
//   전송 연결은 이 모듈이 쥐지 않으므로 조립이 닫는다.
// - answered: 이 연결에서 기다리던 요청의 답이었다.
// - late: 답으로 검증됐지만 검증을 마치기 전에 그 기다림이 끝났다(시간 초과·닫힘). 버린다.
// - replied: 현관의 조회(job_lookup·execution_generation_lookup·candidate_fetch·learned_fetch)였다. sent는 답 봉투를 실었는가. false면(실행 세대를
//   모름, 후보나 배운 문장의 포트가 답하지 않음, 봉하기·싣기 실패, 그 사이 닫힘) 현관에는 답 없음(모름)이다. 내용과 digest는 싣지 않는다(기록에
//   남지 않게).
// - effect: 현관의 효과였다. status는 처리기가 돌려준 결과이고, null이면 처리하지 못했다(처리기가 던짐, 그 사이 닫힘). sent는 그 결과를
//   job_status로 실었는가. status가 null이거나 sent가 false면 현관에는 답 없음(모름)이다.
// - unhandled: 받아도 되는 봉투지만 이 연결에 처리기가 없다(후보 포트 없는 연결의 후보 내용 조회, 배우기를 끈 감독의 배운 문장 조회). 답하지
//   않는다.
// - closed: 닫힌 연결이라 검증하지 않았다(nonce를 쓰지 않는다).
// - failed: 검증하다 예외가 났다(nonce 저장소 등). 받지 않은 것으로 본다.
export type Inbound =
  | { readonly kind: "rejected"; readonly reason: RejectReason }
  | { readonly kind: "handshake"; readonly state: Exclude<HandshakeState, "none">; readonly replied: boolean }
  | { readonly kind: "answered"; readonly action: string }
  | { readonly kind: "replied"; readonly action: string; readonly sent: boolean }
  | { readonly kind: "late"; readonly action: string }
  | { readonly kind: "effect"; readonly action: string; readonly job: JobRef; readonly status: JobStatus | null; readonly sent: boolean }
  | { readonly kind: "unhandled"; readonly action: string; readonly job: JobRef | null }
  | { readonly kind: "closed" }
  | { readonly kind: "failed" };

export interface FrontDoorLink {
  // 받은 봉투 하나. 들어온 차례대로 하나씩 처리한다(인사를 받아들이기 전에는 다른 봉투를 처리하지 않는다).
  // raw는 바이트 틀이 해석한 JSON 값이어야 한다(접근자·Proxy가 없는 일반 데이터).
  receive(raw: unknown): Promise<Inbound>;
  handshake(): HandshakeState;
  // 현관의 권위 정지 기록을 한 번 묻는다. 답을 받지 못하면 answered: false이고, 그것은 "기록 없음"이 아니다.
  readStopRecord(): Promise<StopRecordOutcome>;
  // 감독이 낸 효과 작업의 결과를 한 번 묻는다. job.action은 감독이 낼 수 있는 효과여야 한다(아니면 계약의 SealError를 던진다).
  lookupJob(job: JobRef): Promise<LookupOutcome>;
  // 감독의 출력 효과 하나(job.action, 본문 body)를 싣고 그 바로 답(job_status)을 기다린다. 결과는 lookupJob과 같은 꼴이다. 정책이 맞는
  // 연결(agreed)에서만 싣는다(출력 효과는 정책이 어긋난 연결에서 받지 않는다). 봉한 봉투의 body_digest가 job.request_digest와 다르면
  // 싣지 않는다: 장부에 적은 작업과 다른 본문을 내지 않는다. 실리지 않은 것은 disconnected다. 계약이 봉하기를 거절하면 던진다.
  // options.closesAt이 있으면 봉하기 직전에 읽은 issued_at이 그 전일 때만 싣는다. 유효한 시각으로 기한이 지났고 options.expire가 그 닫힘을
  // 커밋했으면 SendDeadlinePassed, 시계가 무효이거나 커밋하지 못했으면 SendDeadlineUnknown을 던진다(둘 다 실리지 않음).
  sendOutput(job: JobRef, body: unknown, options?: SendOptions): Promise<LookupOutcome>;
  // 입력 원문의 조각 하나를 현관에 묻는다(source_fetch, D-232). 정책이 맞는 연결(agreed)에서만 싣고, 아니면 disconnected다. 기다림에는
  // 물은 네 칸의 얼린 사본을 적어, 계약이 답의 네 칸을 그 사본과 대조한다(다른 입력·참조·지문·위치의 답과 묻지 않은 답은 reply_mismatch로
  // 거절되어 이 기다림을 끝내지 않는다). 이 연결이 닫히면 기다림은 disconnected로 끝나고 다른 연결의 답은 이 기다림에 닿지 않는다.
  // 원문을 이어 붙이고 digest를 대조하는 것은 부르는 쪽(sources.ts)의 일이다. 이 모듈은 받은 조각을 기록하지 않는다.
  fetchSourcePiece(asked: SourceFetch, options?: SourceFetchOptions): Promise<SourcePieceOutcome>;
  // 저장소 하나의 기준(기본 브랜치 끝의 커밋과 그 트리)을 현관에 묻는다(base_lookup). 정책이 맞는 연결(agreed)에서만 싣고, 아니면
  // disconnected다. 다른 저장소를 되풀이한 답은 계약이 reply_mismatch로 거절해 이 기다림을 끝내지 않는다. 저장소 이름의 꼴이 틀리면
  // 계약의 SealError를 던진다. 이 묻기를 모르는 현관은 봉투를 버리기만 하므로 결과는 timeout이다.
  lookupRepositoryBase(repository: string, options?: SourceFetchOptions): Promise<RepositoryBaseOutcome>;
  // 열린 PR 하나의 두 커밋(머리, 대상 브랜치와 갈라진 커밋)과 그 트리를 현관에 묻는다(pull_lookup). 싣는 조건, 다른 저장소나 번호의 답,
  // 틀린 꼴, 이 묻기를 모르는 현관은 lookupRepositoryBase와 같다.
  lookupPullRequest(repository: string, number: number, options?: SourceFetchOptions): Promise<PullRequestOutcome>;
  // 병합된 지식 글 묶음의 조각 하나를 현관에 묻는다(knowledge_fetch). 첫 묻기는 commit이 null이고 위치가 0이며, 다음 묻기는 첫 답의
  // commit으로 앞 조각의 끝을 묻는다. 싣는 조건, 다른 커밋이나 위치를 되풀이한 답, 틀린 꼴, 이 묻기를 모르는 현관은
  // lookupRepositoryBase와 같다. 조각을 이어 붙이고 digest를 대조하는 것은 부르는 쪽(knowledge/knowledge.ts)의 일이다.
  fetchKnowledgePiece(asked: KnowledgeFetch, options?: SourceFetchOptions): Promise<KnowledgePieceOutcome>;
  // 복원 2단계의 현관 이웃 행. 인사 전이나 닫힌 뒤에는 undefined(모름)다.
  peerRow(): PeerContractAnswer | undefined;
  // 연결이 끝났다. 기다리던 물음은 모두 disconnected로 끝나고, 이 뒤에 받은 봉투는 검증하지 않는다.
  close(): void;
}

// 지식 글을 읽는 쪽이 받는 길. 다른 조회와 효과를 보낼 수 없게 이 하나만 넘긴다.
export type KnowledgeLink = Pick<FrontDoorLink, "fetchKnowledgePiece">;

// 조회 하나에 실을 답. closesAt·expired는 후보 조각의 기한과 그 기한이 지났을 때의 다시 판정이다(본문에 싣지 않는다).
interface QueryAnswer {
  readonly action: string;
  readonly body: unknown;
  readonly closesAt?: number;
  readonly expired?: (observedAt: number) => QueryAnswer | undefined;
}

// 봉하기 직전에 유효한 시각(observedAt)으로 기한이 지났음을 봤다. 이 모듈 안에서만 쓰고, 닫힘을 커밋한 뒤에 밖으로 내는 값으로 바꾼다.
class PastDeadline extends Error {
  readonly observedAt: number;
  constructor(observedAt: number) {
    super("past_deadline");
    this.observedAt = observedAt;
  }
}

interface Pending {
  readonly awaited: { readonly action: string; readonly job: JobRef | null; readonly body?: unknown };
  readonly settle: (outcome: { answered: true; body: unknown } | { answered: false; cause: NoAnswerCause }) => void;
}

const hex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

// 소문자 UUID(v4 표기). 지어낸 ID로 대신하지 않는다: 난수를 얻지 못하면 던진다.
function requestIdFrom(random: Random): string {
  const raw = random.bytes(16);
  if (!(raw instanceof Uint8Array) || raw.length !== 16) throw new Error("random_unavailable");
  const b = Uint8Array.from(raw);
  b[6] = ((b[6] as number) & 0x0f) | 0x40;
  b[8] = ((b[8] as number) & 0x3f) | 0x80;
  const h = hex(b);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function nonceFrom(random: Random): string {
  const bytes = random.bytes(NONCE_BYTES);
  if (!(bytes instanceof Uint8Array) || bytes.length !== NONCE_BYTES) throw new Error("random_unavailable");
  return hex(bytes);
}

// 권위 값을 읽지 못하면 닫힌 쪽(접수 닫힘, 세대 모름)으로 검증한다. 효과가 거절될 뿐 인사와 조회는 그대로 된다.
const CLOSED_AUTHORITY = { intakeOpen: false, generations: { stop: { known: false }, execution: { known: false } } } as const;

export function createFrontDoorLink(deps: FrontDoorLinkDeps): FrontDoorLink {
  if (!Number.isSafeInteger(deps.replyWaitMs) || deps.replyWaitMs <= 0) throw new TypeError("replyWaitMs는 양의 정수다");
  if (typeof deps.policyRevision !== "string" || deps.policyRevision === "") throw new TypeError("policyRevision이 비었다");

  let state: HandshakeState = "none";
  let closed = false;
  const pending = new Map<string, Pending>();
  let chain: Promise<unknown> = Promise.resolve();

  function authorityNow(): { intakeOpen: boolean; generations: GenerationAuthorities } {
    try {
      const value = deps.authority();
      return { intakeOpen: value.intakeOpen === true, generations: value.generations };
    } catch {
      return CLOSED_AUTHORITY;
    }
  }

  function frontDoorKey(): KeyObject | undefined {
    try {
      return deps.frontDoorKey();
    } catch {
      return undefined;
    }
  }

  function context(): VerifyContext {
    const authority = authorityNow();
    return {
      now: deps.now(),
      expectedRecipient: "supervisor",
      // 자기 이름에는 키를 주지 않는다: 감독의 봉투가 되돌아오면 unknown_sender다.
      publicKeyFor: (sender) => (sender === "front-door" ? frontDoorKey() : undefined),
      handshake: state,
      intakeOpen: authority.intakeOpen,
      generations: authority.generations,
      awaiting: (requestId) => pending.get(requestId)?.awaited,
      nonces: deps.nonces,
    };
  }

  // 기한이 지났으면 PastDeadline을 던진다(본 시각과 함께). 닫힘 커밋은 부른 쪽이 응답 전에 한다.
  async function sealAndSend(action: string, requestId: string, body: unknown, digest?: string, closesAt?: number): Promise<boolean> {
    let issuedAt: number;
    try {
      issuedAt = deps.now();
    } catch {
      issuedAt = Number.NaN;
    }
    // 기한이 있는 본문은 봉투의 발행 시각이 그 기한 전일 때만 싣는다. 이 비교와 소켓 쓰기 사이에는 기다림이 없다. 시계가 무효이면 지났는지
    // 모른다: 만료로 확정하지 않는다.
    if (closesAt !== undefined) {
      if (!Number.isSafeInteger(issuedAt) || issuedAt <= 0 || !Number.isSafeInteger(closesAt)) throw new SendDeadlineUnknown();
      if (issuedAt >= closesAt) throw new PastDeadline(issuedAt);
    }
    const envelope = deps.seal({ sender: "supervisor", recipient: "front-door", action, request_id: requestId, issued_at: issuedAt, nonce: nonceFrom(deps.random), body });
    // 포트가 다른 요청을 봉해 오면 싣지 않는다: 기다리는 표의 요청 ID와 실린 봉투가 어긋나면 답을 대조할 수 없다.
    if (envelope.header.request_id !== requestId || envelope.header.action !== action || envelope.header.recipient !== "front-door") return false;
    if (digest !== undefined && envelope.header.body_digest !== digest) return false;
    try {
      await deps.send(envelope);
      return true;
    } catch {
      return false;
    }
  }

  async function handle(raw: unknown): Promise<Inbound> {
    if (closed) return { kind: "closed" };
    let verified: Awaited<ReturnType<typeof FRONTDOOR_CONTRACT.verify>>;
    try {
      verified = await FRONTDOOR_CONTRACT.verify(raw, context());
    } catch {
      return { kind: "failed" };
    }
    if (!verified.ok) return { kind: "rejected", reason: verified.reason };

    if (verified.class === "handshake") {
      // 계약이 인사 상태 none에서만 받으므로 여기는 연결마다 한 번이다.
      const next = afterHandshake(verified, deps.policyRevision);
      state = next;
      // 정책이 어긋나도 답한다: 현관도 자기 쪽에서 어긋남을 알아야 새 일을 막는다(D-72).
      let replied = false;
      if (!closed) {
        try {
          replied = await sealAndSend("handshake_reply", requestIdFrom(deps.random), { in_reply_to: verified.header.request_id, policy_revision: deps.policyRevision });
        } catch {
          replied = false;
        }
      }
      if (!replied) shut();
      return { kind: "handshake", state: next, replied };
    }

    const inReplyTo = (verified.body as { in_reply_to?: unknown } | null)?.in_reply_to;
    if (typeof inReplyTo === "string" && isReply(verified.action)) {
      const waiting = pending.get(inReplyTo);
      if (waiting === undefined) return { kind: "late", action: verified.action };
      pending.delete(inReplyTo);
      waiting.settle({ answered: true, body: verified.body });
      return { kind: "answered", action: verified.action };
    }
    if (verified.class === "query" && isAnsweredQuery(verified.action)) {
      let answer = answerOf(verified.action, verified.body, verified.header.request_id);
      let sent = false;
      // 봉하기 직전에 조각의 기한이 지났으면 후보 포트가 닫힘을 커밋하고 다시 판정한 답을 싣는다. 처음부터 정각에 시작한 묻기와 같은 답이다.
      for (let round = 0; answer !== undefined && !closed; round += 1) {
        try {
          sent = await sealAndSend(answer.action, requestIdFrom(deps.random), answer.body, undefined, answer.closesAt);
          break;
        } catch (error) {
          sent = false;
          if (!(error instanceof PastDeadline) || answer.expired === undefined || round >= EXPIRED_ROUNDS_MAX) break;
          answer = answer.expired(error.observedAt);
        }
      }
      return { kind: "replied", action: verified.action, sent };
    }
    if (verified.class === "effect" && verified.job !== null) return applyEffect(verified.action, verified.body, verified.job, verified.header.request_id);
    return { kind: "unhandled", action: verified.action, job: verified.job };
  }

  // 효과 하나를 처리기에 넘기고 그 결과를 바로 답으로 싣는다. 작업은 검증기가 원본에서 읽은 값을 그대로 되풀이한다(현관이 기다리는 작업과
  // 같아야 받는다). 검증하는 사이 연결이 닫혔으면 처리하지 않는다: nonce를 이미 썼으므로 현관은 같은 본문을 새 봉투로 다시 보낸다.
  async function applyEffect(action: string, body: unknown, verifiedJob: JobRef, inReplyTo: string): Promise<Inbound> {
    const job: JobRef = { job_id: verifiedJob.job_id, action: verifiedJob.action, request_digest: verifiedJob.request_digest };
    let status: JobStatus | null = null;
    if (!closed) {
      try {
        status = await deps.effects.apply({ action, body, job: { ...job } });
      } catch {
        status = null;
      }
    }
    let sent = false;
    if (status !== null && !closed) {
      try {
        sent = await sealAndSend("job_status", requestIdFrom(deps.random), { in_reply_to: inReplyTo, ...job, status });
      } catch {
        sent = false;
      }
    }
    return { kind: "effect", action, job, status, sent };
  }

  // 이 모듈이 답하는 현관의 조회. 후보 내용 조회(candidate_fetch)와 배운 문장 조회(learned_fetch)는 그 포트가 있는 연결에서만 답한다.
  function isAnsweredQuery(action: string): boolean {
    if (action === "candidate_fetch") return deps.candidates !== undefined;
    if (action === "learned_fetch") return deps.learned !== undefined;
    return action === "job_lookup" || action === "execution_generation_lookup";
  }

  // 현관의 조회 하나에 줄 답. undefined면 답하지 않는다.
  // job_lookup: 물은 작업(job_id·동작·request_digest)을 그대로 되풀이하고 상태만 장부에서 얻는다. 포트가 던지면 unknown이다(지어내지 않는다).
  // execution_generation_lookup: 실행 세대가 1 이상 안전 정수일 때만 답한다. 계약에 모름의 답이 없으므로 모르면 답하지 않는다.
  function answerOf(action: string, body: unknown, inReplyTo: string): QueryAnswer | undefined {
    if (action === "candidate_fetch") return candidateAnswer(body as CandidateFetch, inReplyTo);
    if (action === "learned_fetch") return learnedAnswer(body as LearnedFetch, inReplyTo);
    if (action === "job_lookup") {
      const asked = body as JobRef;
      const job: JobRef = { job_id: asked.job_id, action: asked.action, request_digest: asked.request_digest };
      let status: JobStatus;
      try {
        status = deps.answers.jobStatus({ ...job });
      } catch {
        status = { state: "unknown" };
      }
      return { action: "job_status", body: { in_reply_to: inReplyTo, ...job, status } };
    }
    let generation: number | undefined;
    try {
      generation = deps.answers.executionGeneration();
    } catch {
      generation = undefined;
    }
    if (!Number.isSafeInteger(generation) || (generation as number) < 1) return undefined;
    return { action: "execution_generation_reply", body: { in_reply_to: inReplyTo, generation } };
  }

  // candidate_fetch의 답: 물은 digest·위치를 되풀이하고 조각은 후보 포트에서 얻는다. 포트가 답하지 않거나 던지면 답하지 않는다(모름).
  // 조각의 칸만 옮긴다(다른 칸이 실리지 않게). 꼴이 틀린 조각은 봉하기가 거절해 실리지 않는다. 조각의 기한(closesAt)은 본문에 싣지 않고
  // 봉하기 직전의 대조에 넘긴다. 기한이 지났을 때의 다시 판정(expired)도 같은 꼴로 옮긴다.
  function candidateAnswer(asked: CandidateFetch, inReplyTo: string): QueryAnswer | undefined {
    let piece: CandidateReply | undefined;
    try {
      piece = deps.candidates?.piece(asked.candidate_digest, asked.offset);
    } catch {
      piece = undefined;
    }
    return candidateReplyAnswer(asked, inReplyTo, piece);
  }

  function candidateReplyAnswer(asked: CandidateFetch, inReplyTo: string, piece: CandidateReply | undefined): QueryAnswer | undefined {
    if (piece === undefined || piece === null) return undefined;
    const copied: CandidatePiece = piece.state === "chunk" ? { state: "chunk", total: piece.total, chunk_b64url: piece.chunk_b64url } : { state: "unavailable" };
    const body = { in_reply_to: inReplyTo, candidate_digest: asked.candidate_digest, offset: asked.offset, piece: copied };
    if (piece.closesAt === undefined) return { action: "candidate_chunk", body };
    const again = piece.expired;
    return {
      action: "candidate_chunk",
      body,
      closesAt: piece.closesAt,
      expired: (observedAt) => {
        let next: CandidateReply | undefined;
        try {
          next = again?.(observedAt);
        } catch {
          next = undefined;
        }
        return candidateReplyAnswer(asked, inReplyTo, next);
      },
    };
  }

  // learned_fetch의 답. 포트가 답하지 않거나(null) 던지면 답하지 않는다(모름). 조각의 칸만 옮긴다.
  function learnedAnswer(asked: LearnedFetch, inReplyTo: string): QueryAnswer | undefined {
    let piece: LearnedPiece | null;
    try {
      piece = deps.learned?.(asked) ?? null;
    } catch {
      piece = null;
    }
    if (piece === null) return undefined;
    const copied: LearnedPiece = piece.state === "chunk" ? { state: "chunk", bundle_digest: piece.bundle_digest, chunk_b64url: piece.chunk_b64url } : { state: "unavailable", reason: piece.reason };
    return { action: "learned_chunk", body: { in_reply_to: inReplyTo, piece: copied } };
  }

  // 이 모듈이 기다리는 답 동작. 감독이 보내는 요청은 stop_record_lookup, job_lookup, 출력 효과(sendOutput), source_fetch, base_lookup, pull_lookup, knowledge_fetch이고 job_lookup과
  // 출력 효과의 답은 job_status다.
  function isReply(action: string): boolean {
    return action === "stop_record" || action === "job_status" || action === "source_chunk" || action === "base_reply" || action === "pull_reply" || action === "knowledge_chunk";
  }

  // 기다림 하나를 적고 요청을 싣는다. 끝은 넷 중 먼저 온 것이다: 답(receive), 시간 초과, 취소(signal, timeout으로 끝낸다), 연결 닫힘·싣기 실패.
  // 봉하기의 계약 거절(부른 쪽의 잘못)과 난수 실패는 약속을 거절해 부른 쪽에 그대로 알린다. awaitedBody는 답이 되풀이해야 하는 묻기의
  // 본문(얼린 사본)이고, 그런 답이 없는 요청은 넘기지 않는다.
  async function request(
    action: string,
    job: JobRef | null,
    body: unknown,
    digest?: string,
    options: SourceFetchOptions & { awaitedBody?: unknown; closesAt?: number } = {},
  ): Promise<{ answered: true; body: unknown } | { answered: false; cause: NoAnswerCause }> {
    // 인사 전에는 현관이 받지 않는다(handshake_required). 실을 연결이 없는 것과 같다.
    if (closed || state === "none") return { answered: false, cause: "disconnected" };
    if (options.signal?.aborted === true) return { answered: false, cause: "timeout" };
    const waitMs = options.waitMs === undefined ? deps.replyWaitMs : Math.min(deps.replyWaitMs, options.waitMs);
    if (!Number.isSafeInteger(waitMs) || waitMs <= 0) return { answered: false, cause: "timeout" };
    const requestId = requestIdFrom(deps.random);
    return new Promise((resolve, reject) => {
      let done = false;
      let cancelTimer: () => void = () => {};
      let unlisten: () => void = () => {};
      const entry: Pending = {
        awaited: options.awaitedBody === undefined ? { action, job } : { action, job, body: options.awaitedBody },
        settle: (outcome) => {
          if (done) return;
          done = true;
          cancelTimer();
          unlisten();
          resolve(outcome);
        },
      };
      // 싣기 전에 기다림을 적는다: 답이 send의 약속보다 먼저 올 수 있다.
      pending.set(requestId, entry);
      const forget = () => {
        if (pending.get(requestId) !== entry) return false;
        pending.delete(requestId);
        return true;
      };
      cancelTimer = deps.setTimer(waitMs, () => {
        if (forget()) entry.settle({ answered: false, cause: "timeout" });
      });
      const signal = options.signal;
      if (signal !== undefined) {
        const onAbort = () => {
          if (forget()) entry.settle({ answered: false, cause: "timeout" });
        };
        signal.addEventListener("abort", onAbort, { once: true });
        unlisten = () => signal.removeEventListener("abort", onAbort);
      }
      sealAndSend(action, requestId, body, digest, options.closesAt).then(
        (sent) => {
          if (!sent && forget()) entry.settle({ answered: false, cause: "disconnected" });
        },
        (error: unknown) => {
          forget();
          if (done) return;
          done = true;
          cancelTimer();
          unlisten();
          reject(error);
        },
      );
    });
  }

  function shut(): void {
    if (closed) return;
    closed = true;
    const waiting = [...pending.values()];
    pending.clear();
    for (const entry of waiting) entry.settle({ answered: false, cause: "disconnected" });
  }

  return {
    receive(raw) {
      const run = chain.then(() => handle(raw));
      chain = run.catch(() => undefined);
      return run;
    },
    handshake: () => state,
    async readStopRecord() {
      const outcome = await request("stop_record_lookup", null, {});
      if (!outcome.answered) return outcome;
      return { answered: true, record: (outcome.body as { record: StopRecord }).record };
    },
    async lookupJob(job) {
      const ref = { job_id: job.job_id, action: job.action, request_digest: job.request_digest };
      const outcome = await request("job_lookup", ref, ref);
      if (!outcome.answered) return outcome;
      return { answered: true, status: (outcome.body as { status: JobStatus }).status };
    },
    async sendOutput(job, body, options = {}) {
      if (closed || state !== "agreed") return { answered: false, cause: "disconnected" };
      const ref = { job_id: job.job_id, action: job.action, request_digest: job.request_digest };
      let outcome: Awaited<ReturnType<typeof request>>;
      try {
        outcome = await request(ref.action, ref, body, ref.request_digest, options.closesAt === undefined ? {} : { closesAt: options.closesAt });
      } catch (error) {
        if (!(error instanceof PastDeadline)) throw error;
        // 유효한 시각으로 본 만료다. 그 닫힘을 커밋해야 확정(SendDeadlinePassed)이다.
        let committed = false;
        try {
          committed = options.expire?.(error.observedAt) === true;
        } catch {
          committed = false;
        }
        throw committed ? new SendDeadlinePassed(error.observedAt) : new SendDeadlineUnknown();
      }
      if (!outcome.answered) return outcome;
      return { answered: true, status: (outcome.body as { status: JobStatus }).status };
    },
    async fetchSourcePiece(asked, options = {}) {
      if (closed || state !== "agreed") return { answered: false, cause: "disconnected" };
      // 부른 쪽이 넘긴 객체를 기다림에 두지 않는다: 보낸 뒤 그 객체가 바뀌어도 대조는 실은 값으로 한다.
      const sent: SourceFetch = Object.freeze({ input_job_id: asked.input_job_id, source_ref: asked.source_ref, source_digest: asked.source_digest, offset: asked.offset });
      const outcome = await request("source_fetch", null, { ...sent }, undefined, { waitMs: options.waitMs, signal: options.signal, awaitedBody: sent });
      if (!outcome.answered) return outcome;
      const reply = outcome.body as SourceChunkReply;
      const piece: SourcePiece = reply.piece.state === "chunk" ? { state: "chunk", total: reply.piece.total, chunk_b64url: reply.piece.chunk_b64url } : { state: "unavailable" };
      return {
        answered: true,
        reply: { in_reply_to: reply.in_reply_to, input_job_id: reply.input_job_id, source_ref: reply.source_ref, source_digest: reply.source_digest, offset: reply.offset, piece },
      };
    },
    async lookupRepositoryBase(repository, options = {}) {
      if (closed || state !== "agreed") return { answered: false, cause: "disconnected" };
      const asked: BaseLookup = Object.freeze({ repository });
      const outcome = await request("base_lookup", null, { ...asked }, undefined, { waitMs: options.waitMs, signal: options.signal, awaitedBody: asked });
      if (!outcome.answered) return outcome;
      return { answered: true, base: (outcome.body as BaseReply).base };
    },
    async lookupPullRequest(repository, number, options = {}) {
      if (closed || state !== "agreed") return { answered: false, cause: "disconnected" };
      const asked: PullLookup = Object.freeze({ repository, number });
      const outcome = await request("pull_lookup", null, { ...asked }, undefined, { waitMs: options.waitMs, signal: options.signal, awaitedBody: asked });
      if (!outcome.answered) return outcome;
      return { answered: true, pull: (outcome.body as PullReply).pull };
    },
    async fetchKnowledgePiece(asked, options = {}) {
      if (closed || state !== "agreed") return { answered: false, cause: "disconnected" };
      const sent: KnowledgeFetch = Object.freeze({ commit: asked.commit, offset: asked.offset });
      const outcome = await request("knowledge_fetch", null, { ...sent }, undefined, { waitMs: options.waitMs, signal: options.signal, awaitedBody: sent });
      if (!outcome.answered) return outcome;
      return { answered: true, piece: (outcome.body as KnowledgeChunkReply).piece };
    },
    peerRow() {
      if (closed || state === "none") return undefined;
      return { peer: FRONT_DOOR_PEER, contract: CONTRACT, policy: state === "agreed" ? "match" : "mismatch" };
    },
    close: shut,
  };
}

// ---- 복원기의 포트로 잇기 ----
// 조립은 지금 붙어 있는 현관 연결을 current로 준다(없으면 undefined). 연결마다 새 FrontDoorLink가 생기므로 포트는 부를 때마다 고른다.

// 게시 작업의 원 요청: 감독이 낸 publication_candidate의 job_id·동작·request_digest. 장부에 없으면 undefined다.
// 장부를 읽는 구현은 answers.ts의 ledgerPublicationRequests다.
export type PublicationRequestOf = (frontJobId: string) => JobRef | undefined;

// 권위 정지 기록과 게시 조회를 recovery.ts의 질의로 옮긴다. recoveryPorts(linkRecoveryQueries(current, publicationRequest))가 복원기의 두 포트다.
// 가장 큰 함정: 답을 받지 못한 것을 confirmed_absent나 not_posted로 바꾸지 않는다. confirmed_absent는 현관이 서명해 답한 absent,
// not_posted는 현관이 확정한 not_posted 하나에서만 나온다.
export function linkRecoveryQueries(current: () => FrontDoorLink | undefined, publicationRequest: PublicationRequestOf): FrontDoorRecoveryQueries {
  return {
    async readStopLedger(): Promise<StopLedgerReply> {
      const link = current();
      if (link === undefined) return { kind: "no_response" };
      const outcome = await link.readStopRecord();
      if (!outcome.answered) return outcome.cause === "reply_rejected" ? { kind: "malformed" } : { kind: outcome.cause };
      const record = outcome.record;
      if (record.state === "absent") return { kind: "confirmed_absent" };
      return { kind: "recorded", generation: record.generation, stopped: record.stopped };
    },
    // 게시 조회는 장부에 적힌 원 요청(publication_candidate)의 request_digest로 묻는다. 원 요청이 없거나 그 작업이 아니면 묻지 않고
    // 모름이다: 다른 digest로 물으면 현관은 다른 작업을 확정할 수 없으므로(같은 ID 다른 digest는 confirmed가 아니다) 답이 쓸모없다.
    async lookupPublication(frontJobId: string): Promise<PublicationReply> {
      const link = current();
      if (link === undefined) return { kind: "no_response" };
      let job: JobRef | undefined;
      try {
        job = publicationRequest(frontJobId);
      } catch {
        job = undefined;
      }
      if (job === undefined || job.job_id !== frontJobId || job.action !== "publication_candidate") return { kind: "no_response" };
      const outcome = await link.lookupJob({ job_id: job.job_id, action: job.action, request_digest: job.request_digest });
      if (!outcome.answered) return outcome.cause === "reply_rejected" ? { kind: "malformed" } : { kind: outcome.cause };
      try {
        const found = publicationLookupOf(outcome);
        if (found.kind === "pending") return { kind: "pending" };
        // 게시됨의 PR 번호도 옮긴다: 4단계가 확정과 번호를 한 트랜잭션에 적는다(계약 "번호는 감독이 따로 지속 기록한다"). 계약 검증기가
        // 이미 번호의 꼴(1 이상 안전 정수)을 보았고, recoveryPorts가 다시 본다.
        if (found.outcome === "posted" && outcome.status.state === "confirmed") return { kind: "confirmed", outcome: "posted", prNumber: (outcome.status.result as { pr_number: number }).pr_number };
        return { kind: "confirmed", outcome: found.outcome };
      } catch {
        // 현관이 unknown이라 답했거나(현관도 모름) 확정 결과의 꼴이 틀렸다. 둘 다 모름이다.
        return outcome.status.state === "unknown" ? { kind: "no_response" } : { kind: "malformed" };
      }
    },
  };
}

// 복원 2단계의 현관 이웃 행. 인사를 마친 연결이 없으면 던진다(모름 = 2단계 실패). 관측 중계의 행은 여기서 만들지 않는다:
// 그 출처는 아직 정하지 않았고, 필수 이웃에 있으면 복원기가 빠진 이웃으로 닫는다.
export function linkFrontPeers(current: () => FrontDoorLink | undefined): FrontPeers {
  return {
    async contracts(): Promise<PeerContractAnswer[]> {
      const row = current()?.peerRow();
      if (row === undefined) throw new Error("front_door_not_linked");
      return [row];
    },
  };
}

// 받은 nonce의 메모리 저장소. 감독 전체에 하나를 만들어 모든 현관 연결에 준다.
// 봉투 시한이 지난 뒤에도 NONCE_RETENTION_MS만큼 더 둔다: 장부 시계가 조금 뒤로 가도 지운 nonce의 봉투가 다시 시한 안으로 들어오지 않게.
// 함정: 되풀이 막기는 이 프로세스 안에서만이다. 감독이 재시작하면 기록이 비어, 재시작 전에 받은 봉투가 시한 안에 새 연결로 다시 오면 받아들인다.
// 그 되풀이는 효과 처리기가 job_id로 가른다. 개수 상한(넘으면 닫는 쪽으로 거절)과 지표는 실제 연결을 켜는 조각에서 정한다. 지금은 항목이
// 현관 키 서명을 지난 뒤에만 쓰이고 길어야 봉투 시한 + NONCE_RETENTION_MS 남으므로, 개수는 현관의 송신률에 묶인다.
export function createNonceBook(now: () => number): NonceStore {
  const spent = new Map<string, number>();
  return {
    consume(sender, nonce, expiresAt) {
      const at = now();
      for (const [key, until] of spent) if (until < at) spent.delete(key);
      const key = `${sender} ${nonce}`;
      if (spent.has(key)) return false;
      spent.set(key, expiresAt + limits.NONCE_RETENTION_MS);
      return true;
    },
  };
}
