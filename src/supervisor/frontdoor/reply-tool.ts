// 오케스트레이터 도구 request_reply(현관에 답 글을 부탁한다)를 받는 감독 쪽 처리기. 후보다(O10이 소비하기 전): 입력·반환의 세부는 O09·O10이
// 계약 파일로 정한다(supervisor.md §4). 조립(runtime/boot.ts·main/)은 이 처리기를 만들지 않는다(test/supervisor/frontdoor/outputs.test.ts의
// 정적 시험).
//
// 모델이 보내는 인자는 답 글 텍스트 하나({ text })다. URL·경로·목적지·채널·계정·입력 ID를 받지 않는다: 보낼 곳은 현관이 그 입력에서 고르고,
// 어느 입력의 답인지는 인자 밖의 문맥이 정한다. 모르는 칸은 거절한다.
// 문맥(세션 ID·세대, 그 세션에 건넨 현관 입력의 job_id, 호출 ID)은 세션 포트로만 받는다. 세션 계약(O09) 전의 포트는 CLOSED_REPLY_SESSION이고
// 늘 모름이라, 그 포트로 만든 처리기는 장부를 한 번도 부르지 않고 unknown으로 답한다.
//
// 순서: 문맥 → 정지 → 인자 → 살아 있는 세션 → 처리 중인 입력 → 답 글 내부 연산(reply-candidates.ts). 틀리는 방향은 늘 닫는 쪽이다.
// - 포트가 모르거나 던지거나 꼴 밖의 값을 내면 unknown이다. 빈 성공으로 바꾸지 않는다.
// - 정지 중과 정지를 모를 때는 문맥만으로 거절해 장부를 부르지 않는다(§4 공통 "정지 중에는 모든 새 호출을 거절").
// - 같은 호출 ID의 같은 결과는 내부 연산의 호출 키(생산자 tool, 키 = 호출 ID)가 지킨다: 장부 등록이 있으면 새 job_id를 만들지 않고 같은
//   작업을 묻는다. 같은 호출 ID에 다른 텍스트는 retry_conflict다.
// 송신기를 잇는 값(gate·current·now·random)은 내부 연산의 의존(ReplyDeps)으로 받는다. gate는 링크의 authority와 같은 조립의 접수 문이어야
// 한다(runtime/boot.md 정한 것 12).
// 함정: 답 글 텍스트를 결과·기록·예외에 싣지 않는다.
import { PATTERNS } from "../scheduler/tools.ts";
import { gateRetryNow, type RetryEnd, type RetryInput, type RetryPorts, runOutputRetry } from "./output-retry.ts";
import { createReplyCandidates, type ReplyDeps, type ReplyOutcome, type ReplyRequest } from "./reply-candidates.ts";

export const REQUEST_REPLY = "request_reply";

// 모름은 known: false 하나다(scheduler/tools.ts와 같은 꼴).
export type Answer<T> = { readonly known: true; readonly value: T } | { readonly known: false };

export interface ReplySession {
  readonly id: string;
  readonly generation: number;
}

export interface ReplyCallContext {
  readonly session: ReplySession;
  // 그 세션에 건넨 현관 입력(장부가 이 현관이 queued로 확정한 입력)의 job_id.
  readonly inputJobId: string;
  readonly callId: string;
}

export interface ReplySessionPort {
  // 인증된 연결이 이 호출(call, 처리기에는 불투명)에 묶은 문맥. 모델 인자에서 오지 않는다.
  context(call: unknown): Answer<ReplyCallContext>;
  // 지금 호출권을 가진 세션과 세대. 없으면 null.
  liveSession(): Answer<ReplySession | null>;
  // 그 세션이 지금 처리 중인 현관 입력의 job_id. 없으면 null.
  processingInput(session: ReplySession): Answer<string | null>;
}

// 세션 계약 전의 포트. 늘 모름이다.
export const CLOSED_REPLY_SESSION: ReplySessionPort = {
  context: () => ({ known: false }),
  liveSession: () => ({ known: false }),
  processingInput: () => ({ known: false }),
};

export type ReplyStop = { readonly known: true; readonly stopped: boolean } | { readonly known: false };

export interface ReplyToolPorts {
  readonly session: ReplySessionPort;
  // 지금의 정지 상태. 던지거나 꼴 밖이면 모름이다.
  readonly stop: () => ReplyStop;
  readonly replies: ReplyDeps;
}

export const REPLY_TOOL_REFUSALS = [
  // 문맥이 꼴에 맞지 않는다(감독 쪽 결함).
  "context_invalid",
  "stopped",
  "stop_unknown",
  // 문맥의 세션이 지금 호출권을 가진 세션·세대가 아니다.
  "session_retired",
  // 문맥의 입력이 그 세션이 지금 처리 중인 입력이 아니다.
  "not_own_input",
  "unknown_field",
  "malformed_argument",
  "too_large",
  // 입력이 닫혔다(취소·잊음·만료, 또는 이 현관의 queued 입력이 아님).
  "input_closed",
  // 같은 호출 ID에 다른 입력·텍스트.
  "retry_conflict",
  // 이미 등록된 작업을 다시 내지 않았다(정지·풀기로 세대가 바뀜, 보관된 답 글을 줄 수 없음).
  "generation_changed",
  "stored_unavailable",
] as const;
export type ReplyToolRefusal = (typeof REPLY_TOOL_REFUSALS)[number];

// ok는 현관이 그 job_id를 받았다는 답이다(confirmed: 확정, pending: 받았고 확정 전). 그 밖(싣지 못함, 답 없음, 현관이 모름)은 unknown이고
// 같은 호출 ID로 다시 부르면 같은 작업을 묻는다.
export type ReplyToolAnswer =
  | { readonly outcome: "ok"; readonly tool: typeof REQUEST_REPLY; readonly job_id: string; readonly delivery: "confirmed" | "pending" }
  | { readonly outcome: "refused"; readonly tool: typeof REQUEST_REPLY; readonly reason: ReplyToolRefusal; readonly field: string | null }
  | { readonly outcome: "unknown"; readonly tool: typeof REQUEST_REPLY };

// 한 호출의 결과. answer는 모델에게 주는 값, outcome·request는 다시 내기 루프(follow)에 넘기는 값이다(내부 연산을 부르지 않았으면 null).
export interface ReplyToolResult {
  readonly answer: ReplyToolAnswer;
  readonly outcome: ReplyOutcome | null;
  readonly request: ReplyRequest | null;
}

export interface RequestReply {
  call(call: unknown, args: unknown): Promise<ReplyToolResult>;
  // 끝나지 않은 결과를 retryStep 규칙대로 따라간다. 걸음마다 같은 호출 키로 내부 연산을 다시 부른다(등록이 있으면 같은 작업을 묻고, 현관이
  // 모를 때만 같은 본문을 다시 싣는다). 쉼과 기록은 부른 쪽이 정한다.
  follow(result: ReplyToolResult, pace: Pick<RetryPorts, "pause" | "observe">): Promise<RetryEnd | null>;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};
const matches = (value: unknown, pattern: RegExp): value is string => typeof value === "string" && pattern.test(value);
const isGeneration = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

const UNKNOWN = { outcome: "unknown", tool: REQUEST_REPLY } as const;
const refuse = (reason: ReplyToolRefusal, field: string | null = null): ReplyToolAnswer => ({ outcome: "refused", tool: REQUEST_REPLY, reason, field });

// 포트 호출 하나. 던지거나 Answer 꼴이 아니면 모름(undefined)이다.
function ask<T>(call: () => Answer<T>): { value: T } | undefined {
  try {
    const answer: unknown = call();
    if (isPlainObject(answer) && answer.known === true && Object.hasOwn(answer, "value")) return { value: answer.value as T };
  } catch {
    // 모름.
  }
  return undefined;
}

function validContext(ctx: unknown): ctx is ReplyCallContext {
  if (!isPlainObject(ctx) || !isPlainObject(ctx.session)) return false;
  return matches(ctx.session.id, PATTERNS.sessionId) && isGeneration(ctx.session.generation) && matches(ctx.inputJobId, PATTERNS.uuid) && matches(ctx.callId, PATTERNS.uuid);
}

function readStop(stop: () => ReplyStop): "running" | "stopped" | "unknown" {
  try {
    const seen: unknown = stop();
    if (!isPlainObject(seen) || seen.known !== true || typeof seen.stopped !== "boolean") return "unknown";
    return seen.stopped ? "stopped" : "running";
  } catch {
    return "unknown";
  }
}

// 내부 연산의 결과를 모델의 답으로 옮긴다. 감독 쪽 결함(봉하기 거절·본문 꼴·장부 입력)은 모델의 잘못이 아니라 unknown이다.
function toAnswer(outcome: ReplyOutcome): ReplyToolAnswer {
  switch (outcome.kind) {
    case "refused":
      if (outcome.reason === "invalid_request") return refuse("malformed_argument", "text");
      if (outcome.reason === "too_large") return refuse("too_large", "text");
      return refuse(outcome.reason === "conflict" ? "retry_conflict" : "input_closed");
    case "withheld":
      return refuse(outcome.reason);
    case "not_recorded":
      return outcome.reason === "conflict" ? refuse("retry_conflict") : UNKNOWN;
    case "not_sent":
      return outcome.reason === "input_closed" ? refuse("input_closed") : UNKNOWN;
    case "answered":
      if (outcome.status.state === "unknown") return UNKNOWN;
      return { outcome: "ok", tool: REQUEST_REPLY, job_id: outcome.attempt.job.job_id, delivery: outcome.status.state };
    default:
      return UNKNOWN;
  }
}

// 다시 내기 루프의 입력. 내부 연산이 더 내지 않는 결과(거절·거둠)는 halt, 장부·보관소를 읽지 못한 것은 unknown이다.
function toRetry(outcome: ReplyOutcome): RetryInput {
  if (outcome.kind === "refused" || outcome.kind === "withheld") return { kind: "halt", reason: outcome.reason };
  if (outcome.kind === "unknown") return { kind: "unknown", stage: outcome.stage };
  return outcome;
}

export function createRequestReply(ports: ReplyToolPorts): RequestReply {
  const replies = createReplyCandidates(ports.replies);

  async function call(handle: unknown, args: unknown): Promise<ReplyToolResult> {
    const done = (answer: ReplyToolAnswer): ReplyToolResult => ({ answer, outcome: null, request: null });
    const context = ask(() => ports.session.context(handle));
    if (context === undefined) return done(UNKNOWN);
    const ctx = context.value;
    if (!validContext(ctx)) return done(refuse("context_invalid"));
    const stop = readStop(ports.stop);
    if (stop !== "running") return done(refuse(stop === "stopped" ? "stopped" : "stop_unknown"));

    if (!isPlainObject(args)) return done(refuse("malformed_argument"));
    for (const key of Object.keys(args)) if (key !== "text") return done(refuse("unknown_field", key));
    if (typeof args.text !== "string") return done(refuse("malformed_argument", "text"));

    const live = ask(() => ports.session.liveSession());
    if (live === undefined) return done(UNKNOWN);
    if (live.value === null) return done(refuse("session_retired"));
    if (!isPlainObject(live.value) || typeof live.value.id !== "string" || !isGeneration(live.value.generation)) return done(UNKNOWN);
    if (live.value.id !== ctx.session.id || live.value.generation !== ctx.session.generation) return done(refuse("session_retired"));
    const processing = ask(() => ports.session.processingInput(ctx.session));
    if (processing === undefined) return done(UNKNOWN);
    if (processing.value !== null && typeof processing.value !== "string") return done(UNKNOWN);
    if (processing.value !== ctx.inputJobId) return done(refuse("not_own_input"));

    const request: ReplyRequest = { inputJobId: ctx.inputJobId, callKey: { producer: "tool", key: ctx.callId }, text: args.text };
    let outcome: ReplyOutcome;
    try {
      outcome = await replies.answer(request);
    } catch {
      outcome = { kind: "unknown", stage: "ledger" };
    }
    return { answer: toAnswer(outcome), outcome, request };
  }

  async function follow(result: ReplyToolResult, pace: Pick<RetryPorts, "pause" | "observe">): Promise<RetryEnd | null> {
    const { outcome, request } = result;
    if (outcome === null || request === null) return null;
    const again = async (): Promise<RetryInput> => {
      try {
        return toRetry(await replies.answer(request));
      } catch {
        return { kind: "unknown", stage: "ledger" };
      }
    };
    return runOutputRetry(toRetry(outcome), {
      lookup: again,
      resend: again,
      fresh: again,
      now: gateRetryNow(ports.replies.gate, ports.replies.ledger),
      pause: pace.pause,
      ...(pace.observe === undefined ? {} : { observe: pace.observe }),
    });
  }

  return { call, follow };
}
