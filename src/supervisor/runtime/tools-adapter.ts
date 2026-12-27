// 감독 도구 처리기(scheduler/tools.ts)의 포트(ToolPorts)를 실제 장부·결과 보관소·취소 어댑터·정책·설정에 잇는 공장.
// 상태를 갖지 않는다. 시계·난수·타이머·환경을 직접 부르지 않는다: 새 참조의 후보는 주입한 난수 포트로, 취소의 기록 시각은 취소
// 어댑터가 받은 시계 포트로 만든다.
//
// 지키는 것:
// 1. 맞는 연산이 있는 포트만 잇는다. liveSession → liveSession(liveSessionPort), findByRetryKey → findToolRequest,
//    readOwnedWork → readToolRequest, recordStart → recordToolRequest, requestCancel → cancelAdapter(dispatch/cancel.ts, 안에서 cancelToolRequest),
//    inputPinned → briefReader(장부의 inputSource와 readBrief), 질문 포트(briefs) → 장부의 inputSource와 briefPlace·storeBrief(scheduler/result-store.ts),
//    readResult → 장부의 inputSource·toolRequestResult와 readStored(scheduler/result-store.ts).
// 2. 결과의 본문은 비밀 검사(scheduler/result-release.ts)를 지난 것만 나간다. 검사하지 못했으면 모름이다.
// 3. 장부가 돌려준 줄의 소유자가 UUID 꼴이고 묻는 소유자와 다르면 없는 줄(null)로 답한다(처리기 포트의 전제). 남의 줄이 있든 없든 답이 같다.
//    소유자를 가릴 수 없는 줄(칸 없음, 빈 문자열·다른 꼴), 꼴이 틀린 줄(중복 키 포함), 묻는 키·참조와 다른 자기 줄, 장부의 읽기 실패·던짐은 없음이 아니라 모름이다.
//    모름을 없음으로 바꾸면 본체가 같은 작업을 다시 부르거나 있는 작업을 잃는다.
// 4. 쓰기의 답은 넘긴 값과 대조한 뒤에만 넘긴다. 장부가 말한 결과(created·existing·conflict)와 돌려준 줄의 내용·소유자·키가
//    맞지 않으면 무엇이 적혔는지 모르는 것이라 모름이다. 거절은 장부 설명(ledger.md "작업 부탁")의 옮김대로 stopped,
//    intake_closed·snapshot_hold·stop_preparing → intake_closed이고, 그 밖(stop_unknown, ledger_unwritable, invariant_violation 등)은 모름이다.
// 5. 취소 어댑터에는 이 공장이 받은 장부·난수 객체를 그대로 넣는다. 다른 열기의 장부나 다른 난수를 따로 받는 길이 없다.
//    취소의 관측 포트는 공장을 만들 때 받는다: 처리기가 어댑터를 부르기 전에 받는 쪽이 이미 붙어 있다(일부 관측은 처리기의 반환보다 먼저 온다).
// 6. liveSession은 장부가 읽었고 살아 있는 세션이 없다고 답했을 때만 null(처리기의 session_retired)이다. 읽기 실패·던짐·꼴 밖은 모름이다.
//    모름을 null로 바꾸면 살아 있는 세션의 호출을 거절하고, 값을 지어내면 호출권을 잃은 세션의 호출이 통과한다.
import { type Result, ROLES } from "../../contract/v1/index.ts";
import type { Ledger, SourceScope } from "../../ledger/index.ts";
// 장부의 중복 키 꼴(1~200자, 첫 글자 영숫자, 허용 문자). 장부가 쓰기에서 거르는 규칙을 다시 쓰지 않고 그대로 가져온다.
import { REF as LEDGER_KEY } from "../../ledger/input.ts";
import { type CancelPorts, cancelAdapter } from "../dispatch/cancel.ts";
import { newUuid } from "../dispatch/envelopes.ts";
import type { Random } from "../dispatch/ports.ts";
import { readRequest } from "../../author/request.ts";
import { withoutFailure } from "../../diagnosis/failure.ts";
import { type PullRequest, readPullRequest } from "../../reviewer/pull-request.ts";
import { readReviewRequest } from "../../reviewer/request.ts";
import type { ArtifactStore } from "../scheduler/artifact-store.ts";
import { type AuthorChange, authorChange } from "../scheduler/author-result.ts";
import { releaseResult } from "../scheduler/result-release.ts";
import { PULL_PURPOSE } from "../scheduler/pull-purpose.ts";
import { type PullReviewOutcome, pullReviewOutcome } from "../scheduler/pull-review-result.ts";
import { type Reading, readingOf } from "../scheduler/reader-result.ts";
import { type ReviewOutcome, reviewOutcome } from "../scheduler/review-result.ts";
import { type BriefReadAnswer, type BriefReadInput, briefPlace, deleteStored, readBrief, type ReadGate, readStored, type ResultBackend, slotStatus, storeBrief } from "../scheduler/result-store.ts";
import {
  type Answer,
  AUTHOR_ROLE,
  type BriefPlace,
  type BriefQuery,
  type BriefWrite,
  type CancelInput,
  type CancelWrite,
  PATTERNS,
  type Phase,
  PHASES,
  READER_ROLE,
  type ResultView,
  REVIEW_ROLE,
  reviewedRunOf,
  type StartContent,
  type StartRecordInput,
  type StartWrite,
  type ToolBriefPort,
  type ToolConfig,
  type ToolLedgerPort,
  type ToolPolicyPort,
  type ToolPorts,
  type WorkRecord,
} from "../scheduler/tools.ts";

// 실제 장부(openLedger가 연 Ledger)가 그대로 맞는 꼴이다. unansweredInstructions는 취소 어댑터가 적은 지시 줄을 다시 찾는 읽기다.
export type ToolLedger = Pick<Ledger, "liveSession" | "findToolRequest" | "readToolRequest" | "recordToolRequest" | "cancelToolRequest" | "unansweredInstructions" | "inputSource" | "toolRequestResult">;

export interface ToolAdapterDeps {
  readonly ledger: ToolLedger;
  // 질문을 저장하고 대조하며 작업자 결과를 읽는 보관소. 저장한 질문을 실행기로 보내는 쪽, 결과 보고를 받는 쪽과 같은 폴더의 백엔드여야 한다.
  readonly results: ResultBackend;
  readonly policy: ToolPolicyPort;
  readonly config: ToolConfig;
  // 새 부탁 참조의 후보와 취소 지시의 요청 ID가 여기서 온다. 암호학적 난수여야 한다(ledger.md "참조": 후보가 이미 쓰인 참조면
  // 줄이 생기지 않고 unknown이다. 예측할 수 있는 값이면 남의 참조와 부딪힐 수 있다).
  readonly random: Random;
  // 작성 역할의 결과 묶음. 있을 때만 작성과 자체 리뷰의 결과를 상태로 읽는다(scheduler/author-result.ts, review-result.ts).
  readonly artifacts?: Pick<ArtifactStore, "read">;
  // 취소 어댑터의 나머지 포트. 장부와 난수는 위의 것을 쓴다.
  readonly cancel: Omit<CancelPorts, "ledger" | "random">;
}

// 이 공장이 닫아 둔 포트. 문서·시험이 이 목록으로 대조한다.
export const CLOSED_PORTS = [] as const satisfies readonly (keyof ToolLedgerPort)[];
export const LINKED_PORTS = ["liveSession", "inputPinned", "findByRetryKey", "readOwnedWork", "readResult", "recordStart", "requestCancel"] as const satisfies readonly (keyof ToolLedgerPort)[];

const UNKNOWN: { readonly known: false } = Object.freeze({ known: false });
const NONE: Answer<null> = Object.freeze({ known: true, value: null });

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};
const matches = (value: unknown, pattern: RegExp): value is string => typeof value === "string" && pattern.test(value);
const isFunction = (value: unknown): value is (...args: never[]) => unknown => typeof value === "function";

// 장부 줄의 칸을 한 번씩만 읽어 둔 값. 접근자가 읽을 때마다 다른 값을 내도, 소유자 판정과 옮김이 같은 값을 쓴다.
interface RowFields {
  readonly ref: unknown;
  readonly owner: unknown;
  readonly dedupeKey: unknown;
  readonly role: unknown;
  readonly purpose: unknown;
  readonly sourceRef: unknown;
  readonly inputDigest: unknown;
  readonly phase: unknown;
}
const readFields = (row: Record<string, unknown>): RowFields => {
  const { ref, owner, dedupeKey, role, purpose, sourceRef, inputDigest, phase } = row;
  return { ref, owner, dedupeKey, role, purpose, sourceRef, inputDigest, phase };
};

// 장부 줄(ToolRequest)을 포트의 줄(WorkRecord)로 옮긴다. 이름만 다르다(dedupeKey ↔ retryKey, 펼친 네 칸 ↔ content).
// 처리기의 꼴(PATTERNS·PHASES·ROLES)과 장부의 중복 키 꼴(REF)에 맞지 않으면 null이다. 장부도 꼴을 거르지만 그 보장에 기대지 않는다:
// 처리기의 줄 검사는 목적·원본 참조·digest·키가 문자열인지만 보므로, 꼴이 틀린 값이 그대로 내용 대조(retry_conflict)에 쓰이고,
// 참조로 찾은 줄은 키를 대조하지 않아 빈 키의 줄도 자기 줄로 읽히고 취소된다.
function toWork(fields: RowFields): WorkRecord | null {
  const { ref, owner, dedupeKey, role, purpose, sourceRef, inputDigest, phase } = fields;
  if (!matches(ref, PATTERNS.uuid) || !matches(owner, PATTERNS.uuid) || !matches(dedupeKey, LEDGER_KEY)) return null;
  if (!(ROLES as readonly unknown[]).includes(role) || !matches(purpose, PATTERNS.purpose)) return null;
  if (!matches(sourceRef, PATTERNS.sourceRef) || !matches(inputDigest, PATTERNS.sha256)) return null;
  if (!(PHASES as readonly unknown[]).includes(phase)) return null;
  return Object.freeze({
    ref,
    owner,
    retryKey: dedupeKey,
    content: Object.freeze({ role: role as StartContent["role"], purpose, sourceRef, inputDigest }),
    phase: phase as WorkRecord["phase"],
  });
}

const sameContent = (a: StartContent, b: StartContent) => a.role === b.role && a.purpose === b.purpose && a.sourceRef === b.sourceRef && a.inputDigest === b.inputDigest;

// 소유자로 찾는 읽기 하나의 답. identity는 묻는 소유자와, 그 줄이 같아야 하는 식별 칸(재시도 키 또는 참조)이다.
// 순서: 읽기 실패 → 없음 → 소유자 → 꼴 → 식별. 소유자를 다른 칸의 꼴보다 먼저 본다: 남의 줄은 꼴이 틀려도 없는 줄과 같은 답이어야 한다.
function ownedRead(read: unknown, owner: string, identity: { readonly field: "retryKey" | "ref"; readonly value: string }): Answer<WorkRecord | null> {
  if (!isPlainObject(read) || read.known !== true || !Object.hasOwn(read, "value")) return UNKNOWN;
  const value: unknown = read.value;
  if (value === null) return NONE;
  if (!isPlainObject(value)) return UNKNOWN;
  const fields = readFields(value);
  // 소유자가 UUID 꼴일 때만 남의 줄인지 가릴 수 있다. 칸이 없거나 빈 문자열·다른 꼴이면 없음으로 바꾸지 않는다:
  // 없음이면 처리기가 키 조회 뒤 새 줄을 적거나, 참조 조회에서 있는 작업을 not_found로 답한다.
  if (!matches(fields.owner, PATTERNS.uuid)) return UNKNOWN;
  if (fields.owner !== owner) return NONE;
  const record = toWork(fields);
  if (record === null) return UNKNOWN;
  // 자기 줄인데 묻는 키·참조가 아니면 장부가 다른 줄을 돌려준 것이다. 없음(not_found)으로 답하면 본체가 자기 작업을 잃는다.
  if (record[identity.field] !== identity.value) return UNKNOWN;
  return { known: true, value: record };
}

// 처리기 포트 하나의 몸통을 감싼다. 무엇이 던지든 모름이다(처리기도 던짐을 모름으로 받지만, 이 어댑터의 답으로 분명히 한다).
function guarded<A extends unknown[], T>(body: (...args: A) => Answer<T>): (...args: A) => Answer<T> {
  return (...args) => {
    try {
      return body(...args);
    } catch {
      return UNKNOWN;
    }
  };
}

function findByRetryKey(ledger: ToolLedger) {
  return guarded((query: { readonly owner: string; readonly retryKey: string }): Answer<WorkRecord | null> => {
    const { owner, retryKey } = query;
    return ownedRead(ledger.findToolRequest({ owner, dedupeKey: retryKey }), owner, { field: "retryKey", value: retryKey });
  });
}

function readOwnedWork(ledger: ToolLedger) {
  return guarded((query: { readonly owner: string; readonly ref: string }): Answer<WorkRecord | null> => {
    const { owner, ref } = query;
    return ownedRead(ledger.readToolRequest({ owner, ref }), owner, { field: "ref", value: ref });
  });
}

const START_OUTCOMES: readonly unknown[] = ["created", "existing", "conflict"];

function recordStart(ledger: ToolLedger, random: Random) {
  return guarded((input: StartRecordInput): Answer<StartWrite> => {
    // 입력의 칸은 한 번만 읽는다. 장부에 넘긴 값과 답을 대조하는 값이 갈리지 않게 한다.
    const { owner, retryKey, sessionId, callId, now } = input;
    const { role, purpose, sourceRef, inputDigest } = input.content;
    const content: StartContent = { role, purpose, sourceRef, inputDigest };
    // 새 줄을 만들 때만 장부가 쓰는 참조 후보. 만들지 못하면 장부를 부르지 않는다.
    const candidate = newUuid(random);
    if (candidate === null) return UNKNOWN;

    const written: unknown = ledger.recordToolRequest({ ref: candidate, owner, dedupeKey: retryKey, role, purpose, sourceRef, inputDigest, sessionId, callId, now });
    if (!isPlainObject(written)) return UNKNOWN;
    const ok: unknown = written.ok;
    if (ok === false) {
      const reason: unknown = written.reason;
      if (reason === "stopped") return { known: true, value: { ok: false, reason: "stopped" } };
      // stop_preparing: 현관의 정지 준비가 접수를 닫았다. 허가 검사보다 앞서 나는 이름이라, 옮기지 않으면 닫힘이 모름이 된다.
      if (reason === "intake_closed" || reason === "snapshot_hold" || reason === "stop_preparing") return { known: true, value: { ok: false, reason: "intake_closed" } };
      if (reason === "excluded_by_request") return { known: true, value: { ok: false, reason } };
      // stop_unknown·ledger_unwritable·invariant_violation(소유자가 접수한 입력이 아님, 이미 쓰인 참조 후보) 등: 처리기의 답 꼴에 갈래가 없다.
      return UNKNOWN;
    }
    if (ok !== true) return UNKNOWN;
    const outcome: unknown = written.outcome;
    const request: unknown = written.request;
    if (!START_OUTCOMES.includes(outcome) || !isPlainObject(request)) return UNKNOWN;
    const record = toWork(readFields(request));
    // 쓰기가 남의 줄을 돌려주면 없음으로 바꿀 수 없다: 이미 무엇인가 적혔을 수 있다.
    if (record === null || record.owner !== owner || record.retryKey !== retryKey) return UNKNOWN;
    const same = sameContent(record.content, content);
    // 장부의 결과와 돌려준 줄이 서로 맞아야 한다. 새로 만든 줄은 넘긴 후보·내용·대기 단계 그대로다.
    if (outcome === "created" && (!same || record.ref !== candidate || record.phase !== "waiting_assignment")) return UNKNOWN;
    if (outcome === "existing" && !same) return UNKNOWN;
    // 내용이 다른 같은 키는 그 줄을 넘긴다. 충돌의 판정(retry_conflict)은 처리기가 내용을 대조해 한다.
    if (outcome === "conflict" && same) return UNKNOWN;
    return { known: true, value: { ok: true, record } };
  });
}

export type LiveSessionLedger = Pick<Ledger, "liveSession">;

// 지금 호출권을 가진 세션과 세대(장부의 liveSession)를 처리기 포트의 꼴 { id, generation } | null로 옮긴다.
// 도구 처리기의 liveSession과 request_reply 처리기 후보(frontdoor/reply-tool.ts)의 ReplySessionPort.liveSession은 같은 꼴·같은 뜻이라
// 둘 다 이 함수로 만든다. 따로 옮기면 모름과 없음의 경계가 두 처리기에서 갈라진다.
// 장부가 읽었고 값이 null일 때만 null이다. Read 꼴이 아님, 읽기 실패, 던짐, 세션 ID가 PATTERNS.sessionId 꼴이 아님, 세대가 0 이상
// 안전 정수가 아님은 모름이다. runId는 옮기지 않는다: 두 처리기 모두 세션 ID와 세대로만 문맥을 대조한다.
// 장부 함수가 없으면 만들 때 던진다(조립의 결함). 부를 때마다 장부를 다시 읽는다: 앞서 읽은 값을 쓰면 session_stop 뒤의 호출이 통과한다.
export function liveSessionPort(ledger: LiveSessionLedger): () => Answer<{ readonly id: string; readonly generation: number } | null> {
  if (!isFunction((ledger as unknown as Record<string, unknown> | undefined)?.liveSession)) throw new TypeError("세션 포트: 장부에 liveSession이 없다");
  return guarded((): Answer<{ readonly id: string; readonly generation: number } | null> => {
    const read: unknown = ledger.liveSession();
    if (!isPlainObject(read) || read.known !== true || !Object.hasOwn(read, "value")) return UNKNOWN;
    const value: unknown = read.value;
    if (value === null) return NONE;
    if (!isPlainObject(value)) return UNKNOWN;
    // 칸은 한 번씩만 읽는다. 검사한 값과 넘기는 값이 갈리지 않게 한다.
    const { sessionId, generation } = value;
    if (!matches(sessionId, PATTERNS.sessionId) || !Number.isSafeInteger(generation) || (generation as number) < 0) return UNKNOWN;
    return { known: true, value: Object.freeze({ id: sessionId, generation: generation as number }) };
  });
}

export type BriefLedger = Pick<Ledger, "inputSource">;

// 부탁한 입력의 원문 수명. none은 접수하지 않은 입력, unknown은 읽지 못함이다. 본체가 쓴 질문은 그 세션의 다른 입력에서 나온 내용을 담을
// 수 있어 session으로 본다. 작업자의 결과는 기한이 부탁한 입력의 만료이고 그 질문의 말을 잊으면 닫히므로 result로 본다.
function sourceOf(ledger: BriefLedger, requestId: string, now: number, scope: SourceScope): { readonly expiresAt: number; readonly ended: boolean } | "none" | "unknown" {
  const read: unknown = ledger.inputSource({ requestId, now, scope });
  if (!isPlainObject(read) || read.known !== true || !Object.hasOwn(read, "value")) return "unknown";
  if (read.value === null) return "none";
  if (!isPlainObject(read.value)) return "unknown";
  const { expiresAt, ended } = read.value;
  return Number.isSafeInteger(expiresAt) && typeof ended === "boolean" ? { expiresAt: expiresAt as number, ended } : "unknown";
}

// 저장한 질문을 쓰려고 읽는 길. 부탁한 입력이 닫혔거나(만료·잊음·취소) 같은 세션의 다른 입력이 만료됐거나 잊혔으면 파일이 아직 있거나 이미 지워졌거나 expired다. 파일의 머리는 저장할 때의
// 기한만 알아 그 뒤의 잊기와 취소를 모른다. 장부를 읽지 못하면 unknown이다.
export function briefReader(ledger: BriefLedger, results: ResultBackend): (query: BriefReadInput) => BriefReadAnswer {
  return (query) => {
    try {
      const source = sourceOf(ledger, query.owner, query.now, "session");
      if (source === "unknown") return { status: "unknown" };
      if (source === "none") return { status: "absent" };
      return source.ended ? { status: "expired" } : readBrief(results, query);
    } catch {
      return { status: "unknown" };
    }
  };
}

function briefPorts(ledger: BriefLedger, results: ResultBackend): ToolBriefPort {
  const encode = (brief: string) => new TextEncoder().encode(brief);
  return Object.freeze({
    place: guarded(({ owner, retryKey, brief }: BriefQuery): Answer<BriefPlace> => {
      const place = briefPlace({ owner, retryKey, body: encode(brief) });
      return place === null ? UNKNOWN : { known: true, value: { sourceRef: place.ref, inputDigest: place.digest } };
    }),
    store: guarded(({ owner, retryKey, brief, now }: BriefQuery & { readonly now: number }): Answer<BriefWrite> => {
      const source = sourceOf(ledger, owner, now, "session");
      if (typeof source === "string") return UNKNOWN;
      if (source.ended) return { known: true, value: { ok: false, reason: "expired" } };
      // 질문은 그 세션에 넣은 입력들의 원문에서 나온 사본이라 그 가운데 가장 이른 만료를 이어받는다. 저장한 시각부터 새로 세면 원문보다 오래 남는다.
      const answer = storeBrief(results, { owner, retryKey, body: encode(brief), now, expiresAt: source.expiresAt });
      if (answer.status === "stored") {
        const { ref, digest, created } = answer;
        return { known: true, value: { ok: true, sourceRef: ref, inputDigest: digest, ...(created ? { discard: () => void deleteStored(results, ref) } : {}) } };
      }
      // invalid_input은 처리기가 거른 꼴이 여기 온 것이고 conflict는 그 자리에 다른 종류의 기록이 있는 것이다. 둘 다 모델의 잘못이 아니다.
      if (answer.status === "rejected" && answer.reason !== "invalid_input") return { known: true, value: { ok: false, reason: answer.reason } };
      return UNKNOWN;
    }),
  });
}

// 원본 참조와 digest가 그 논리 요청의 고정된 입력인가: 저장한 질문을 다시 읽어 소유자·digest·바이트가 모두 맞을 때만 참이다.
// 읽지 못한 것을 거짓으로 바꾸면 잠깐의 읽기 장애가 "고정되지 않은 입력"이라는 거절이 된다.
function inputPinned(ledger: BriefLedger, results: ResultBackend): ToolLedgerPort["inputPinned"] {
  const read = briefReader(ledger, results);
  return guarded(({ owner, sourceRef, inputDigest, now }: Parameters<ToolLedgerPort["inputPinned"]>[0]): Answer<boolean | "expired"> => {
    const { status } = read({ ref: sourceRef, owner, digest: inputDigest, now });
    if (status === "unknown") return UNKNOWN;
    return { known: true, value: status === "expired" ? "expired" : status === "ok" };
  });
}

// 단계마다 결과를 어떻게 볼지. 표라서 단계가 더해지면 타입 검사가 여기서 실패한다.
// - waiting: 아직 확정 전이다. ready_result여도 결과 보고가 장부에 반영되기 전이면 이쪽이다.
// - read: 확정한 결과가 있으면 읽는다. 없으면 결과 없이 끝난 것이다(실패한 실행도 확정·정리를 거친다).
// - none: 결과 없이 끝났다. 관리자가 실패로 닫은 실행에는 앞서 확정한 결과가 남아 있어도 내주지 않는다: 본체에는 실패로 보인다.
const RESULT_BY_PHASE: Readonly<Record<Phase, "waiting" | "read" | "none">> = {
  waiting_assignment: "waiting",
  queued: "waiting",
  preparing: "waiting",
  running: "waiting",
  stopping: "waiting",
  checking: "waiting",
  unknown_running: "waiting",
  ready_result: "read",
  cleanup_pending: "read",
  finalized: "read",
  failed_stopped: "none",
  not_started: "none",
};

const NOT_READY: Answer<ResultView> = Object.freeze({ known: true, value: Object.freeze({ state: "none" }) });
const settled = (over: { readonly checksPassed?: false; readonly valid?: false; readonly cleanupPending?: true; readonly result?: Result; readonly change?: AuthorChange; readonly review?: ReviewOutcome; readonly pullReview?: PullReviewOutcome; readonly reading?: Reading }): Answer<ResultView> => ({
  known: true,
  value: { state: "settled", checksPassed: true, valid: true, cleanupPending: false, result: null, ...over },
});
const EXPIRED = settled({ valid: false });
const NO_RESULT = settled({ checksPassed: false });

// 결과의 기한은 부탁한 입력의 수명과 같은 세션의 잊음이고 장부가 답한다. 보관소의 기록에서 따로 볼 기한이 없다.
const ALWAYS_READABLE: ReadGate = { readable: () => ({ known: true, value: true }) };

type ResultLedger = Pick<ToolLedger, "inputSource" | "toolRequestResult" | "readToolRequest">;
interface ReleasedResult {
  readonly released: Result;
  readonly runId: unknown;
  // 부탁한 입력의 원문이 끝나는 때. 결과도 그때 지워진다.
  readonly expiresAt: number;
}
// 확정한 결과인데 보관소에서 쓸 수 있는 꼴로 읽지 못했다. isCorrupt가 거짓이면 보관소가 없다고 답한 것이다.
interface LostResult {
  readonly lostRef: string;
  readonly isCorrupt: boolean;
}
// 끝난 작업의 결과. 순서: 부탁(소유자) → 입력의 끝(만료 정각·취소, 같은 세션의 잊음) → 단계 → 정리 대기 → 보관소 → 비밀 검사와 자르기.
// 그 소유자의 부탁이 아니면 남의 것이든 없는 것이든 같은 모름이다(처리기는 이 앞에서 not_found로 답한다).
// 입력의 끝은 보관소에 닿기 전에 본다: 정리가 이미 지운 결과가 "깨짐"으로 보이지 않게 한다.
// 확정한 결과인데 보관소에 없거나 digest가 다르면 검사를 지난 결과라고 할 수 없다(result_check_failed). 다시 물어도 같아서 모름과 가른다.
function releasedOf(ledger: ResultLedger, results: ResultBackend, { ref, owner, now }: { readonly ref: string; readonly owner: string; readonly now: number }): Answer<ResultView> | ReleasedResult | LostResult {
  const read: unknown = ledger.toolRequestResult({ owner, ref });
  if (!isPlainObject(read) || read.known !== true || !isPlainObject(read.value)) return UNKNOWN;
  const { owner: rowOwner, ref: rowRef, phase, result } = read.value;
  if (rowOwner !== owner || rowRef !== ref || !(PHASES as readonly unknown[]).includes(phase)) return UNKNOWN;
  if (result !== null && !isPlainObject(result)) return UNKNOWN;

  const source = sourceOf(ledger, owner, now, "result");
  if (typeof source === "string") return UNKNOWN;
  if (source.ended) return EXPIRED;

  const way = RESULT_BY_PHASE[phase as Phase];
  if (way === "waiting" || (phase === "ready_result" && result === null)) return NOT_READY;
  if (way === "none" || result === null) return NO_RESULT;

  if (phase === "cleanup_pending") return settled({ cleanupPending: true });
  const { storedRef, resultDigest } = result;
  if (typeof storedRef !== "string" || typeof resultDigest !== "string") return UNKNOWN;
  const stored = readStored({ backend: results, gate: ALWAYS_READABLE }, { ref: storedRef, owner, digest: resultDigest });
  if (stored.status === "absent" || stored.status === "corrupt") return { lostRef: storedRef, isCorrupt: stored.status === "corrupt" };
  if (stored.status !== "ok") return UNKNOWN;
  const released = releaseResult(stored.bytes);
  if (released.status === "corrupt") return { lostRef: storedRef, isCorrupt: true };
  if (released.status !== "ok") return UNKNOWN;
  return { released: released.result, runId: result.runId, expiresAt: source.expiresAt };
}

function readResult(ledger: ToolLedger, results: ResultBackend, artifacts?: Pick<ArtifactStore, "read">): ToolLedgerPort["readResult"] {
  const readStoredBrief = briefReader(ledger, results);
  return guarded((ref: string, asked: { readonly owner: string; readonly now: number }): Answer<ResultView> => {
    const { owner, now } = asked;
    const got = releasedOf(ledger, results, { ref, owner, now });
    if ("lostRef" in got) return NO_RESULT;
    if (!("released" in got)) return got;
    const { released, runId } = got;
    // 장부의 결과 줄에는 역할이 없다. 부탁의 줄에서 읽는다. 보관소가 없는 감독도 읽는다: 역할을 모르고 내주면 격리 읽기의 글이 진단의 결과로 나간다.
    const asking: unknown = ledger.readToolRequest({ owner, ref });
    if (!isPlainObject(asking) || asking.known !== true || !isPlainObject(asking.value) || asking.value.owner !== owner || asking.value.ref !== ref) return UNKNOWN;
    const { role, purpose, sourceRef, inputDigest, dedupeKey } = asking.value;
    // 역할의 글이 든 result는 싣지 않는다.
    if (role === READER_ROLE) return settled({ reading: readingOf(released) });
    // 묶음 보관소가 없는 감독과 PR 리뷰를 끈 감독도 이 길로 읽는다: 아래로 떨어지면 지적의 글이 진단의 결과로 나간다.
    if (role === REVIEW_ROLE && purpose === PULL_PURPOSE) {
      if (typeof sourceRef !== "string" || typeof inputDigest !== "string") return UNKNOWN;
      const brief = readStoredBrief({ ref: sourceRef, owner, digest: inputDigest, now });
      if (brief.status === "unknown") return UNKNOWN;
      const request = brief.status === "ok" ? readPullRequest(brief.bytes) : null;
      return settled({ pullReview: pullReviewOutcome(released, request?.ok === true ? request : null) });
    }
    // 모델 실패의 항목은 감독만 읽는다.
    if (artifacts === undefined || (role !== AUTHOR_ROLE && role !== REVIEW_ROLE)) return settled({ result: withoutFailure(released) });
    if (typeof runId !== "string" || typeof sourceRef !== "string" || typeof inputDigest !== "string") return UNKNOWN;
    const brief = readStoredBrief({ ref: sourceRef, owner, digest: inputDigest, now });
    if (brief.status === "unknown") return UNKNOWN;
    if (role === REVIEW_ROLE) {
      const authorRunId = typeof dedupeKey === "string" ? reviewedRunOf({ owner, retryKey: dedupeKey, role }) : null;
      if (authorRunId === null) return UNKNOWN;
      const request = brief.status === "ok" ? readReviewRequest(brief.bytes) : null;
      const review = reviewOutcome(released, authorRunId, request?.ok === true ? request : null, artifacts);
      return review === "unknown" ? UNKNOWN : settled({ result: released, review });
    }
    const change = authorChange(released, runId, brief.status === "ok" ? readRequest(brief.bytes) : null, artifacts);
    return change === "unknown" ? UNKNOWN : settled({ result: released, change });
  });
}

export type PullReviewRead =
  // 그 입력이 맡긴 공개 PR 리뷰가 아니다.
  | { readonly state: "other" }
  // 본체의 worker_result도 결과를 주지 않는 작업이다: 아직 결과가 확정되지 않았거나, 결과 없이 끝났거나, 입력이 끝났다.
  | { readonly state: "no_result"; readonly isDamaged: boolean }
  // expiresAt은 결과, 저장한 부탁, 세션의 기한 가운데 가장 이른 것이다. 하나라도 지나면 같은 내용을 다시 지을 수 없다.
  | { readonly state: "finished"; readonly runId: string; readonly expiresAt: number; readonly request: PullRequest | null; readonly isDamaged: boolean; readonly released: Result };
// isDamaged는 보관한 결과나 부탁이 있는데 쓸 수 없다는 뜻이다. 지워졌거나 만료된 것과 가른다: 현관에 없음으로 답하면 그 게시가 올리지 않음으로 확정된다.
export type PullReviewReader = (query: { readonly owner: string; readonly ref: string; readonly now: number }) => Answer<PullReviewRead>;

// 공개 PR 리뷰의 결과를 글까지 읽는다. 게시 후보를 짓는 감독 안의 코드만 쓴다: 남의 코드를 읽은 모델의 글이라 본체에 주는 답(ResultView)에는 싣지 않는다.
export function pullReviewReader(ledger: ResultLedger, results: ResultBackend): PullReviewReader {
  const readStoredBrief = briefReader(ledger, results);
  return guarded(({ owner, ref, now }: Parameters<PullReviewReader>[0]): Answer<PullReviewRead> => {
    const asked = ledger.readToolRequest({ owner, ref });
    if (!asked.known) return UNKNOWN;
    const row = asked.value;
    if (row === null || row.owner !== owner || row.ref !== ref || row.role !== REVIEW_ROLE || row.purpose !== PULL_PURPOSE) return { known: true, value: { state: "other" } };
    const got = releasedOf(ledger, results, { ref, owner, now });
    if ("lostRef" in got) {
      // 맡긴 입력이 살아 있어도 같은 세션의 다른 입력이 먼저 끝났으면 손상이 아니라 만료다. 손상으로 답하면 확정할 수 있는 답이 맡긴 입력의 기한까지 늦어진다.
      const brief = readStoredBrief({ ref: row.sourceRef, owner, digest: row.inputDigest, now });
      if (brief.status === "unknown") return UNKNOWN;
      if (brief.status === "expired") return { known: true, value: { state: "no_result", isDamaged: false } };
      const slot = got.isCorrupt ? "present" : slotStatus(results, got.lostRef);
      return slot === "unknown" ? UNKNOWN : { known: true, value: { state: "no_result", isDamaged: slot === "present" } };
    }
    if (!("released" in got)) return got.known ? { known: true, value: { state: "no_result", isDamaged: false } } : UNKNOWN;
    const { released, runId } = got;
    const brief = readStoredBrief({ ref: row.sourceRef, owner, digest: row.inputDigest, now });
    const session = sourceOf(ledger, owner, now, "session");
    if (typeof runId !== "string" || brief.status === "unknown" || typeof session === "string") return UNKNOWN;
    const slot = brief.status === "absent" ? slotStatus(results, row.sourceRef) : "present";
    if (slot === "unknown") return UNKNOWN;
    const parsed = brief.status === "ok" ? readPullRequest(brief.bytes) : null;
    const request = parsed?.ok === true ? parsed : null;
    const expiresAt = Math.min(got.expiresAt, session.expiresAt, brief.status === "ok" ? brief.expiresAt : Number.POSITIVE_INFINITY);
    return { known: true, value: { state: "finished", runId, expiresAt, request, isDamaged: request === null && brief.status !== "expired" && slot === "present", released } };
  });
}

function requestCancel(ledger: ToolLedger, random: Random, cancel: ToolAdapterDeps["cancel"]) {
  const adapter = cancelAdapter({
    ledger,
    random,
    links: cancel.links,
    clock: cancel.clock,
    signer: cancel.signer,
    sink: cancel.sink,
    observe: cancel.observe,
  });
  return guarded((input: CancelInput): Answer<CancelWrite> => adapter(input));
}

// 조립의 결함은 만들 때 던진다(감독이 뜨는 자리에서 멈춘다). 호출 중에는 던지지 않는다.
// 취소의 연결 문·시계·서명·내보내기 포트는 여기서 보지 않는다: 취소 어댑터가 부를 때마다 던짐과 꼴을 모름·관측으로 받는다.
// 관측 포트만 본다. 없으면 일부 관측(처리기의 반환보다 먼저 오는 것)이 받는 쪽 없이 사라진다.
function requireDeps(deps: ToolAdapterDeps): void {
  const ledger = deps?.ledger as unknown as Record<string, unknown> | undefined;
  for (const name of ["liveSession", "findToolRequest", "readToolRequest", "recordToolRequest", "cancelToolRequest", "unansweredInstructions", "inputSource", "toolRequestResult"] as const) {
    if (!isFunction(ledger?.[name])) throw new TypeError(`도구 어댑터: 장부에 ${name}이 없다`);
  }
  if (typeof deps.results !== "object" || deps.results === null) throw new TypeError("도구 어댑터: 결과 보관소가 없다");
  if (!isFunction(deps.policy?.judge)) throw new TypeError("도구 어댑터: 정책에 judge가 없다");
  if (!isFunction(deps.random?.bytes)) throw new TypeError("도구 어댑터: 난수에 bytes가 없다");
  if (!isFunction(deps.cancel?.observe)) throw new TypeError("도구 어댑터: 취소 관측 포트가 없다");
}

export function createToolPorts(deps: ToolAdapterDeps): ToolPorts {
  requireDeps(deps);
  const { ledger, random, policy, results } = deps;
  // 정책의 답은 처리기가 확인한다(던짐·정한 셋 밖의 값은 unknown). this를 정책 객체에 둔다.
  const judge: ToolPolicyPort["judge"] = (role, purpose) => policy.judge(role, purpose);
  const ledgerPort: ToolLedgerPort = Object.freeze({
    liveSession: liveSessionPort(ledger),
    inputPinned: inputPinned(ledger, results),
    findByRetryKey: findByRetryKey(ledger),
    readOwnedWork: readOwnedWork(ledger),
    readResult: readResult(ledger, results, deps.artifacts),
    recordStart: recordStart(ledger, random),
    requestCancel: requestCancel(ledger, random, deps.cancel),
  });
  return Object.freeze({
    ledger: ledgerPort,
    briefs: briefPorts(ledger, results),
    policy: Object.freeze({ judge }),
    // 설정은 만들 때 한 번 읽어 고정한다. 처리기는 호출마다 이 값을 검사하므로 틀린 값이면 모든 호출이 context_invalid다.
    config: Object.freeze({ purposeBriefMaxChars: deps.config?.purposeBriefMaxChars as number }),
  });
}
