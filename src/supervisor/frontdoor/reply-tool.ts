// 오케스트레이터 도구 request_reply(현관에 답 글을 부탁한다)를 받는 감독 쪽 처리기. 후보다(O10이 소비하기 전): 입력·반환의 세부는 O09·O10이
// 계약 파일로 정한다(supervisor.md §4). 이 처리기를 만드는 곳은 잇기 조각(runtime/reply-tool-wiring.ts) 하나이고, 조립은 세션 정책과 실제
// 현관이 함께 있을 때만 그 조각을 부른다(test/supervisor/frontdoor/outputs.test.ts의 정적 시험).
//
// 모델이 보내는 인자는 답 글 텍스트(text)와, 없어도 되는 목적(purpose: start나 answer)뿐이다. URL·경로·목적지·채널·계정·입력 ID를 받지 않는다: 보낼 곳은 현관이 그 입력에서 고르고,
// 어느 입력의 답인지는 인자 밖의 문맥이 정한다. 모르는 칸은 거절한다.
// 문맥(세션 ID·세대, 그 세션에 건넨 현관 입력의 job_id, 호출 ID)은 세션 포트로만 받는다. 세션 계약(O09) 전의 포트는 CLOSED_REPLY_SESSION이고
// 늘 모름이라, 그 포트로 만든 처리기는 장부를 한 번도 부르지 않고 unknown으로 답한다.
//
// 순서: 문맥 → 정지 → 살아 있는 세션 → 처리 중인 입력(admit) → 인자 → 답 글 내부 연산(reply-candidates.ts). 틀리는 방향은 늘 닫는 쪽이다.
// - 포트가 모르거나 던지거나 꼴 밖의 값을 내면 unknown이다. 빈 성공으로 바꾸지 않는다.
// - 정지 중과 정지를 모를 때는 문맥만으로 거절해 장부를 부르지 않는다(§4 공통 "정지 중에는 모든 새 호출을 거절").
// - 다시 내기 루프(follow)의 처음 걸음(fresh)은 장부에 새 등록을 낼 수 있는 걸음이라 call과 같은 admit을 그 시점에 다시 거친다. 첫 호출이
//   장부 모름으로 끝난 뒤 세션이 바뀌었거나 정지됐으면 새로 등록하지 않고 멈춘다(halt).
// - 루프가 등록을 한 번 봤으면 그 뒤의 모든 걸음은 admit을 거치지 않고 그 등록만 이어 묻는다(resume). 보관 파일이나 장부를 잠깐 읽지 못한
//   걸음 뒤에도 같다. 세션이 끝나도 등록한 글은 나가야 하고, 내면 안 되는 글(취소·잊음·만료·정지·세대 바뀜)은 내부 연산이 싣기 직전에 막는다.
//   같은 세션의 잊음은 쉬고 난 걸음마다 먼저 따로 읽고, 읽지 못하면 내지 않고 기다린다.
// - 같은 호출 ID의 같은 결과는 내부 연산의 호출 키(생산자 tool, 키 = 호출 ID)가 지킨다: 장부 등록이 있으면 새 job_id를 만들지 않고 같은
//   작업을 묻는다. 같은 호출 ID에 다른 텍스트는 retry_conflict다.
// 송신기를 잇는 값(gate·current·now·random)은 내부 연산의 의존(ReplyDeps)으로 받는다. gate는 링크의 authority와 같은 조립의 접수 문이어야
// 한다(runtime/boot.md 정한 것 12).
// 답 글은 보관하고 싣기 전에 봇의 공개 검사가 막을 꼴을 늘 가린다(public-check.ts). 봇은 그런 글을 통째로 버리므로 가리지 않으면 답이 사라진다.
// 토큰이나 개인 키처럼 비밀인 꼴이 있으면 가리지 않고 답 전체를 안내 글로 바꾼다.
// 비밀 검사(screen 포트)를 받으면 그 앞에서 비밀 검사도 지난다. 세션이 남이 쓴 로그가 섞인 진단 메모를 읽으면 모델이 옮겨 적은
// 글에도 비밀이 들 수 있다. 걸리지 않은 글은 글자 그대로 나간다. 검사는 이름 붙은 값(token = …)도 가려 평범한 코드 이야기가 걸릴 수 있으므로,
// 그런 자료가 세션에 들어오지 않는 조립에는 넘기지 않는다.
// 함정: 답 글 텍스트를 결과·기록·예외에 싣지 않는다.
import type { ScanResult } from "../../secret-scan/scan.ts";
import { PATTERNS } from "../scheduler/tools.ts";
import { gateRetryNow, type RetryEnd, type RetryInput, type RetryPorts, runOutputRetry } from "./output-retry.ts";
import { maskForPublic } from "./public-check.ts";
import { createReplyCandidates, isReplyPurpose, replyContent, type ReplyDeps, type ReplyLedger, type ReplyOutcome, type ReplyRequest } from "./reply-candidates.ts";

export const REQUEST_REPLY = "request_reply";

// 모름은 known: false 하나다(scheduler/tools.ts와 같은 꼴).
export type Answer<T> = { readonly known: true; readonly value: T } | { readonly known: false };

// 가려야 할 부분을 짚어 가릴 수 없는 답 대신 내는 글. 답을 거절하면 사람에게는 아무 말도 가지 않는다.
export const REPLY_WITHHELD_NOTICE = "답에 비밀로 보이는 값이 섞여 있어 그대로 보내지 않았어요. 값을 빼고 다시 물어봐 주세요.";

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
  // 답 글의 비밀 검사(src/secret-scan/scan.ts의 scanText). 없으면 봇이 막을 꼴만 본다.
  readonly screen?: (text: string) => ScanResult;
  // 목적이 start인 글을 그대로 내는가. 참이 아니면 목적의 칸을 보지 않고 모두 답으로 낸다: 거절하면 이 칸을 먼저 켠 본체의 알림이 사람에게 가지 않는다.
  readonly starts?: boolean;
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
  // 현관이 답 글을 받고 올리지 않기로 확정했다(job_status confirmed, 결과 outcome refused). 같은 호출 ID로 다시 불러도 같은 답이다.
  "front_door_refused",
  // 같은 호출 ID에 다른 입력·텍스트.
  "retry_conflict",
  // 이미 등록된 작업을 다시 내지 않았다(정지·풀기로 세대가 바뀜, 보관된 답 글을 줄 수 없음).
  "generation_changed",
  "stored_unavailable",
] as const;
export type ReplyToolRefusal = (typeof REPLY_TOOL_REFUSALS)[number];

// ok는 현관이 그 job_id를 받았다는 답이다(confirmed: 올렸다고 확정(결과 posted), pending: 받았고 확정 전). 현관이 올리지 않기로 확정한 것은
// front_door_refused 거절이다. 그 밖(싣지 못함, 답 없음, 현관이 모름, 계약 밖의 결과 꼴)은 unknown이고 같은 호출 ID로 다시 부르면 같은
// 작업을 묻는다.
export type Screened = "masked" | "withheld";
export type ReplyToolAnswer =
  // screened는 비밀 검사나 봇이 막을 꼴의 가리기가 글을 바꿨을 때만 있다. masked: 걸린 자리만 가려 냈다. withheld: 글 대신 안내 글(REPLY_WITHHELD_NOTICE)을 냈다.
  | { readonly outcome: "ok"; readonly tool: typeof REQUEST_REPLY; readonly job_id: string; readonly delivery: "confirmed" | "pending"; readonly screened?: Screened }
  | { readonly outcome: "refused"; readonly tool: typeof REQUEST_REPLY; readonly reason: ReplyToolRefusal; readonly field: string | null }
  | { readonly outcome: "unknown"; readonly tool: typeof REQUEST_REPLY };

// 한 호출의 결과. answer는 모델에게 주는 값, handle·outcome·request는 다시 내기 루프(follow)에 넘기는 값이다(내부 연산을 부르지 않았으면
// outcome·request는 null). handle은 call이 받은 호출 그대로이고 follow가 문맥을 다시 읽는 데 쓴다.
export interface ReplyToolResult {
  readonly answer: ReplyToolAnswer;
  readonly handle: unknown;
  readonly outcome: ReplyOutcome | null;
  readonly request: ReplyRequest | null;
}

export interface RequestReply {
  call(call: unknown, args: unknown): Promise<ReplyToolResult>;
  // 끝나지 않은 결과를 retryStep 규칙대로 따라간다. 걸음마다 같은 호출 키로 내부 연산을 다시 부른다(등록이 있으면 같은 작업을 묻고, 현관이
  // 모를 때만 같은 본문을 다시 싣는다). 쉼과 기록은 부른 쪽이 정한다. 쉼에 주는 fresh는 다음 걸음이 세션을 보는가이고, 등록을 본 뒤에는 늘 거짓이다.
  follow(result: ReplyToolResult, pace: Pick<RetryPorts, "pause" | "observe">): Promise<RetryEnd | null>;
}

export const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};
const matches = (value: unknown, pattern: RegExp): value is string => typeof value === "string" && pattern.test(value);
const isGeneration = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

const UNKNOWN = { outcome: "unknown", tool: REQUEST_REPLY } as const;
const refuseOnly = <R extends ReplyToolRefusal>(reason: R, field: string | null = null) => ({ outcome: "refused", tool: REQUEST_REPLY, reason, field }) as const;
const refuse = (reason: ReplyToolRefusal, field: string | null = null): ReplyToolAnswer => refuseOnly(reason, field);

// 포트 호출 하나. 던지거나 Answer 꼴이 아니면 모름(undefined)이다.
export function ask<T>(call: () => Answer<T>): { value: T } | undefined {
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
    case "answered": {
      const ok = (delivery: "confirmed" | "pending"): ReplyToolAnswer => ({ outcome: "ok", tool: REQUEST_REPLY, job_id: outcome.attempt.job.job_id, delivery });
      if (outcome.status.state === "pending") return ok("pending");
      if (outcome.status.state !== "confirmed") return UNKNOWN;
      // 결과 꼴은 계약의 ReplyResult(src/contract/v2/effects.ts)다. 링크가 이미 계약 파서로 읽었지만 여기서도 posted만 성공으로 본다.
      const result: unknown = outcome.status.result;
      if (isPlainObject(result) && result.outcome === "posted") return ok("confirmed");
      if (isPlainObject(result) && result.outcome === "refused") return refuse("front_door_refused");
      return UNKNOWN;
    }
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

// 이 호출이 지금 새 출력을 낼 수 있는지 본다: 문맥 → 정지 → 살아 있는 세션 → 처리 중인 입력. 장부를 부르지 않는다. call과 follow의 처음
// 걸음, 게시 도구(publication-tool.ts)가 같이 쓴다.
export type AdmitPorts = Pick<ReplyToolPorts, "session" | "stop">;
export type AdmitRefusal = Extract<ReplyToolRefusal, "context_invalid" | "stopped" | "stop_unknown" | "session_retired" | "not_own_input">;
type NotAdmitted = ReturnType<typeof refuseOnly<AdmitRefusal>> | typeof UNKNOWN;
type Admission = { readonly ctx: ReplyCallContext } | { readonly refused: NotAdmitted };

export function admit(ports: AdmitPorts, handle: unknown): Admission {
  const no = (answer: NotAdmitted): Admission => ({ refused: answer });
  const context = ask(() => ports.session.context(handle));
  if (context === undefined) return no(UNKNOWN);
  const ctx = context.value;
  if (!validContext(ctx)) return no(refuseOnly("context_invalid"));
  const stop = readStop(ports.stop);
  if (stop !== "running") return no(refuseOnly(stop === "stopped" ? "stopped" : "stop_unknown"));
  const live = ask(() => ports.session.liveSession());
  if (live === undefined) return no(UNKNOWN);
  if (live.value === null) return no(refuseOnly("session_retired"));
  if (!isPlainObject(live.value) || typeof live.value.id !== "string" || !isGeneration(live.value.generation)) return no(UNKNOWN);
  if (live.value.id !== ctx.session.id || live.value.generation !== ctx.session.generation) return no(refuseOnly("session_retired"));
  const processing = ask(() => ports.session.processingInput(ctx.session));
  if (processing === undefined) return no(UNKNOWN);
  if (processing.value !== null && typeof processing.value !== "string") return no(UNKNOWN);
  if (processing.value !== ctx.inputJobId) return no(refuseOnly("not_own_input"));
  return { ctx };
}

// 비밀 검사를 지난 글. 가릴 자리를 짚지 못했으면 null이다.
function withoutSecrets(scan: ReplyToolPorts["screen"], text: string): string | null {
  if (scan === undefined) return text;
  const scanned = scan(text);
  if (scanned.verdict === "clean") return text;
  return scanned.verdict === "masked" ? scanned.text : null;
}

// 실을 글. 보낼 수 없는 꼴과 길이는 검사하지 않고 내부 연산의 거절에 맡긴다. 검사가 던지면 비밀이 없다고 볼 근거가 없어 안내 글이다.
// 봇의 꼴은 비밀 검사 뒤에 본다: 앞에서 가리면 비밀 검사가 볼 이름과 값이 이미 끊겨 있고, 비밀 검사가 온전히 가린 비밀(토큰, 개인 키)까지 안내 글이 된다.
function screenText(scan: ReplyToolPorts["screen"], text: string): { readonly text: string; readonly screened: Screened | null } {
  if (replyContent(text) === null) return { text, screened: null };
  try {
    const safe = withoutSecrets(scan, text);
    const shown = safe === null ? null : maskForPublic(safe);
    if (shown !== null) return { text: shown, screened: shown === text ? null : "masked" };
  } catch {
    // 아래 안내 글.
  }
  return { text: REPLY_WITHHELD_NOTICE, screened: "withheld" };
}

export function createRequestReply(ports: ReplyToolPorts): RequestReply {
  const replies = createReplyCandidates(ports.replies);

  async function call(handle: unknown, args: unknown): Promise<ReplyToolResult> {
    const done = (answer: ReplyToolAnswer): ReplyToolResult => ({ answer, handle, outcome: null, request: null });
    const admitted = admit(ports, handle);
    if ("refused" in admitted) return done(admitted.refused);
    const ctx = admitted.ctx;

    if (!isPlainObject(args)) return done(refuse("malformed_argument"));
    for (const key of Object.keys(args)) if (key !== "text" && key !== "purpose") return done(refuse("unknown_field", key));
    if (typeof args.text !== "string") return done(refuse("malformed_argument", "text"));
    const purpose = ports.starts === true && args.purpose !== undefined ? args.purpose : "answer";
    if (!isReplyPurpose(purpose)) return done(refuse("malformed_argument", "purpose"));

    const safe = screenText(ports.screen, args.text);
    const request: ReplyRequest = { inputJobId: ctx.inputJobId, callKey: { producer: "tool", key: ctx.callId }, text: safe.text, purpose };
    let outcome: ReplyOutcome;
    try {
      outcome = await replies.answer(request);
    } catch {
      outcome = { kind: "unknown", stage: "ledger" };
    }
    const answer = toAnswer(outcome);
    return { answer: answer.outcome === "ok" && safe.screened !== null ? { ...answer, screened: safe.screened } : answer, handle, outcome, request };
  }

  async function follow(result: ReplyToolResult, pace: Pick<RetryPorts, "pause" | "observe">): Promise<RetryEnd | null> {
    const { handle, outcome, request } = result;
    if (outcome === null || request === null) return null;
    // 이 글의 등록을 봤는가. 걸음의 결과 하나로는 가르지 못한다: 등록하지 못한 것도, 등록을 찾은 뒤 보관 파일을 읽지 못한 것도 unknown이고,
    // 등록한 글을 다시 싣다가 장부가 거절한 것도 not_recorded다.
    let registered = false;
    const seen = (outcome: ReplyOutcome): RetryInput => {
      if (outcome.kind === "not_sent" || outcome.kind === "answered" || outcome.kind === "unanswered") registered = true;
      return toRetry(outcome);
    };
    const again = async (): Promise<RetryInput> => {
      try {
        return seen(await (registered ? replies.resume(request.callKey) : replies.answer(request)));
      } catch {
        return { kind: "unknown", stage: "ledger" };
      }
    };
    // 세션이 잊음 때문에 끝났으면 그 세션에서 쓴 글도 거둔다. 함정: 내부 연산은 잊음을 읽지 못하면 잊은 말이 없는 것으로 이어 가므로, 세션을 보지
    // 않는 걸음은 여기서 먼저 가르고 읽지 못하면 기다린다.
    const stillUnforgotten = (): RetryInput | null => {
      let beside: ReturnType<ReplyLedger["peekForgottenBesideStrict"]>;
      try {
        beside = ports.replies.ledger.peekForgottenBesideStrict({ requestId: request.inputJobId });
      } catch {
        return { kind: "unknown", stage: "ledger" };
      }
      if (!beside.known) return { kind: "unknown", stage: "ledger" };
      return beside.value ? { kind: "halt", reason: "input_closed" } : null;
    };
    // 쉬고 난 걸음. 조회와 다시 싣기도 등록한 글을 내는 걸음이라 같은 확인을 지난다.
    const next = async (): Promise<RetryInput> => (registered ? (stillUnforgotten() ?? again()) : again());
    // 거절은 끝(halt), 모름은 기다린 뒤 다시 본다. 다시 읽은 문맥이 이 요청의 입력·호출 ID가 아니면 감독 쪽 결함이라 끝낸다.
    const fresh = async (): Promise<RetryInput> => {
      if (registered) return next();
      const admitted = admit(ports, handle);
      if ("refused" in admitted) return admitted.refused.outcome === "refused" ? { kind: "halt", reason: admitted.refused.reason } : { kind: "unknown", stage: "session" };
      if (admitted.ctx.inputJobId !== request.inputJobId || admitted.ctx.callId !== request.callKey.key) return { kind: "halt", reason: "context_invalid" };
      return again();
    };
    return runOutputRetry(seen(outcome), {
      lookup: next,
      resend: next,
      fresh,
      now: gateRetryNow(ports.replies.gate, ports.replies.ledger),
      pause: (step, round, startsOver) => pace.pause(step, round, startsOver && !registered),
      ...(pace.observe === undefined ? {} : { observe: pace.observe }),
    });
  }

  return { call, follow };
}
