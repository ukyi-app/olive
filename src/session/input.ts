// 세션 입력 한 건을 받아 본체에 넣고 receipt_input을 낸다(설계 2.4, 계약 src/contract/session-io.md).
//   session_input(서명 메타) → 같은 연결의 값 틀(0x02) 대조 → 넣기 직전 다시 보기 → 본체 상태 읽기(insert.read) → 다시 보기 → 넣으려 함을 적음 →
//   다시 보기 → 보냄(insert.send) → 영수증을 적고 보냄
// - 상태 읽기는 넣기 전 기록보다 앞에 둔다. 기록부터 보내기까지에는 그 기록의 저장 한 번 말고 await가 없다: 기록만 남은 채 실행기가 끝나
//   다음 세대가 그 입력을 넣은 것으로 건너뛰는 구간과, 도구 호출(store.latestInput)이 아직 보내지 않은 입력의 ID를 싣는 구간을 줄이려는 차례다.
//
// - 봉투는 link를 거치지 않는다(link는 v1만 검증한다). runtime.ts가 머리의 contract로 갈라 receive에 넘기고, link와 같은 문을 지킨다:
//   맞춘 지금 연결에서만 검증하고, 검증(nonce I/O)에서 돌아온 뒤 다시 보며, 정지 세대가 다르면 그 연결을 닫는다. 검증 맥락은 v1과 같은 것이다.
// - 값 틀은 소켓이 앞 봉투의 처리 뒤에 받은 차례대로 넘긴다(socket.ts의 values). 메타를 기다리는 전달이 없거나 연결이 다르면 0으로 채워 버린다.
//   메타 봉투의 시한(expires_at)까지 값이 오지 않으면 refused(value_missing), 대조에 지면 refused(value_mismatch)다.
// - 같은 input_job_id는 많아야 한 번 넣는다. 넣기 전에 저장소에 적고(inputs), 넣지 않은 것이 확실할 때만 그 기록을 영수증과 한 commit으로 지운다:
//   기록 뒤 넣기 직전 검사에 걸렸거나, 본체 포트가 hc connect를 띄우지 않았거나(읽은 core가 끝남·바뀜, 상한·중단), hc가 넣지 않았다고 답했을 때다.
//   그 밖의 넣었는지 모르는 끝(hc connect를 띄운 뒤의 답 없음·끊김, 제어가 다시 뜸)은 넣은 것으로 본다(두 번 넣지 않는 쪽).
//   이미 적힌 input_job_id의 새 전달은 넣지 않고 inserted다. 앞 실행이 맡은 입력이면 그 실행을 가리킨 영수증을 앞세워 함께 적는다.
// - 같은 전달(input_id)의 메타가 다시 오면 앞서 낸 영수증을 다시 보낸다(같은 receipt_id). 영수증은 outbox에 있어 ack까지 다시 보낸다(peer).
// - 넣기는 하나씩 한다. 받는 일(메타·값·철회)은 넣기를 기다리지 않는다: 넣는 동안에도 같은 연결의 session_stop을 처리해야 한다.
// - 원문은 메모리에만 있다. 받은 값 배열은 글로 읽은 뒤 0으로 채우고, 저장소·로그·영수증에는 ID·이름만 쓴다. 함정: JS 문자열은 지울 수 없다.
// - 턴이 오류로 끝난 뒤(options.failed, 규칙은 failed-turns.ts)와 본체가 까닭 모르게 막힌 때에는 말한 사람마다 글이 하나씩 나가게 한다:
//   이어 받을 수 있는 까닭이면 같은 본체에 넣고, 그 밖의 까닭이면 상태를 보지 않고 넣지 않는다. 새로 열 때가 됐으면 세션을 새로 열고(그 말은 stopping이라
//   감독이 새 세션에 다시 보낸다), 아니면 그 말을 처리하지 않은 채 받은 것으로 적고(inserted) 답할 수 없다는 글을 낸다(putOff).
//   실패한 턴의 말은 어느 길에서도 다시 넣지 않는다. 새로 열기의 판단도 넣기와 같은 줄에서 한다: 넣는 중인 세션을 끝내지 않는다.
// - 말을 넣은 뒤에는 그 턴이 끝났다는 보고(turnReported)가 올 때까지 상태가 idle·done이어도 다음 말을 넣지 않는다(waiting). 연결기는 실패 글의 답을 받은
//   뒤에 보고하므로, 상태만 보면 사용 한도로 끝난 턴과 그 보고 사이에 넣게 된다.
// - 보고 없는 error·idle·done·blocked는 REPORT_WAIT_MS를 기다려 다시 본다. blocked가 아니면 까닭 모름으로 끝난 턴으로 보고, blocked면 온 말마다 글만 내고
//   세션은 둔다(확인창일 수 있다). working은 끝내지 않는다. 다음 말이 없어도 알아차리게 넣은 뒤에는 TURN_CHECK_MS마다 상태를 본다.
// - 넣은 말에 답이 됐을 수 있는 답 도구 호출이 한 번도 없었거나, 답한 뒤에도 맡긴 일이나 게시의 부탁이 남았으면(word.ts) 실패 글은 제어가 낸다. 할 말을 다 한
//   턴의 실패는 알리지 않는다. 답을 낸 말의 글은 바로 그 턴이 실패로 끝났다는 보고(turnReported)로만 만든다: 막힘은 풀릴 수 있고 다른 턴의 실패는 그 말의 끝이
//   아니며, 세션을 새로 열기 직전에도 본체의 답이 나갈 수 있어, 먼저 내면 그 답을 막는다. 그런 보고를 받지 못한 말의 남은 일은 알리지 못한다.
//   그 글을 낼지와 문장은 싣기 직전의 그 말의 기억으로 정한다: 그 사이에도 본체의 호출이 감독에 닿는다.
//   낸 뒤에는 본체의 호출을 받지 않는다(muted): 늦게 온 답이 나가면 한 말에 글이 둘이거나 다음 말의 답이 된다. 감독과 연결이 없어 싣지 못한 글은
//   남겨 두고, 그 글을 내기 전에는 다음 말을 적지도 세션을 끝내지도 않는다.
// - 철회는 메모리에만 둔다(WITHDRAWN_MAX개까지). 제어가 다시 뜨면 잊는다: 감독도 전달 기록을 메모리에만 두어 다시 뜬 뒤에는 새 전달로 보낸다.
import { randomUUID } from "node:crypto";
import { checkValue, CONTRACT, type Header, type InputRefusal, type SessionInput, type ToolResult, type ValueMeta, valueMetaOf, verifySessionEnvelope } from "../contract/session-io/index.ts";
import type { VerifyContext } from "../contract/v1/index.ts";
import type { DecodedValue } from "../transport/framing.ts";
import type { FailedTurns } from "./failed-turns.ts";
import type { BodyPort, InsertOutcome, InsertReadiness } from "./start.ts";
import { quietLog } from "./quiet-log.ts";
import type { InputSeen, NewSessionEvent, SessionEvent, SessionStore } from "./store.ts";
import type { ToolReply } from "./tool-wire.ts";
import { FAILURE_KINDS, FAILURE_NOTICES, type FailureKind, opens, type StopFailure, type TurnReport } from "./turn-report.ts";
import { type Unheard, Word } from "./word.ts";

// 상태 읽기(insert.read) 한 번의 상한. hc get은 core에 한 번 묻는 읽기라 보내기처럼 조용함을 기다리지 않는다. 넘으면 아직 아무것도
// 적지 않았으므로 보내지 않은 거절(busy)이고 감독이 새 전달로 다시 보낸다.
// 읽기와 보내기 상한의 합을 감독의 영수증 기다림(감독 송신기의 INPUT_RECEIPT_WAIT_MS)보다 짧게 두어, 전달과
// 저장이 빠르면 감독이 다시 보내기 전에 영수증이 닿는다(test/session/input.test.ts가 이 관계를 지킨다). 전달·저장이 늦어 다시 보낸 전달이
// 겹쳐도 같은 입력을 두 번 넣지 않는다: 넣기는 한 줄(enqueue)로 돌고, 앞 전달의 넣기 전 기록이 남아 있을 때만 뒤 전달은 보내지 않고
// inserted다. 앞 전달이 읽기에서 거절됐거나(기록 전) 넣지 않은 것이 확실해 기록을 지웠으면 뒤 전달이 처음부터 다시 판단한다.
export const INSERT_READ_WAIT_MS = 5_000;
// 보내기(insert.send) 한 번의 상한. 보내기 직전부터 잰다: 읽기와 기록 저장에 쓴 시간이 hc connect를 띄운 직후의 중단으로 번지지 않게 한다.
// hc는 사람의 입력 초안이 없으면 약 3초의 조용함 뒤에 넣는다(hc schema 0.1.23의 terminal.send).
// hc connect를 띄우기 전에 넘으면 보내지 않은 거절이라(기록을 지우고) busy로 답해 감독이 다시 보낼 수 있고, 띄운 뒤에 넘으면 넣었는지 모르는 끝이다.
export const INSERT_WAIT_MS = 30_000;
// 기억하는 철회의 수. 넘으면 오래된 것부터 잊는다.
export const WITHDRAWN_MAX = 1_024;

// 보고 없는 error·idle·done·blocked를 그 뜻대로 다루기까지의 기다림. 연결기의 보고는 실패 글의 답을 받은 직후에 오고 그동안은 도구 호출이 있어(calling) 재지
// 않으므로, 이 시간은 그 뒤의 짧은 틈과 잠깐 떴다 사라지는 확인창만 덮으면 된다. 그동안 온 말은 busy라 감독이 몇 초마다 다시 보낸다.
export const REPORT_WAIT_MS = 10_000;
// 넣은 뒤 턴의 끝을 보지 못한 동안 상태를 보는 간격. 정상이면 연결기의 보고가 먼저 와 거둔다.
export const TURN_CHECK_MS = 20_000;
// 감독과 연결이 없어 싣지 못한 글을 다시 내 보는 간격.
export const OWED_RETRY_MS = 3_000;
// 실패의 까닭을 글에 실어도 되는 시간. 감독은 글을 받은 때를 실패한 때로 적으므로, 늦게 실으면 그사이 풀린 한도나 관리자가 푼 잠금이 되살아나고 실패를 보고
// 고른 계정이 그 실패보다 앞선 선택으로 밀린다. 다시 붙는 간격(최대 15초)을 몇 번 덮으면 된다: 싣지 못한 까닭은 다음 실패가 다시 알린다.
export const FAILURE_FRESH_MS = 60_000;

// 경보가 이 글 그대로를 센다: 값을 싣지 않는다. 모두 REPORT_WAIT_MS를 기다려 확인한 뒤에만 남긴다.
// 막힌 것을 확인한 때, 그 뒤 온 말에 넣지 않을 때, 막힌 채 BLOCKED_REPEAT_MS가 지날 때마다 한 줄이다.
export const BLOCKED_ALERT = "경보: 까닭을 모르는 blocked라 세션 입력을 넣지 않는다";
// 보고를 잃은 턴마다 한 줄이다. 그 세션은 끝낸다.
export const ERROR_ALERT = "경보: 턴의 끝을 알리는 보고 없이 error라 세션 입력을 넣지 않는다";
export const SILENT_ALERT = "경보: 턴의 끝을 알리는 보고 없이 쉬는 상태라 세션 입력을 넣지 않는다";
// 막힘이 이어지는 동안 BLOCKED_ALERT를 다시 내는 간격. 줄을 읽는 쪽(homelab의 vector)은 한 시간 넘게 묵은 줄을 버리고 다시 뜰 때 아직 긁히지 않은 값을 잃는다.
// 어느 한 시간에도 두 줄이 들어가야 하나를 잃어도 다음 줄이 메운다: 이 간격에 상태를 보는 틈(TURN_CHECK_MS)을 더해도 30분보다 짧다.
export const BLOCKED_REPEAT_MS = 20 * 60_000;
// 지금 말의 턴이 정상으로 끝난 것을 받아들인 때에만 한 줄이다. 본체의 "턴을 놓아준다"는 제어가 버리는 늦은 성공에도 나오므로 멈춤이 풀린 증거는 이 줄이다.
export const TURN_ACCEPTED = "정상으로 끝난 턴의 보고를 받아들였다";

// 넣지 않은 말에 내는 글. 봇의 공개 검사에 걸리는 꼴이면 답 전체가 버려진다.
const PUT_OFF = "이 말은 처리하지 않았으니 나중에 다시 보내 주세요.";
export const WAITING_NOTICES: Readonly<Record<FailureKind, string>> = {
  login: `지금은 답할 수 없어요. 모델 로그인에 문제가 있어 관리자 확인이 필요해요. ${PUT_OFF}`,
  account: `지금은 답할 수 없어요. 모델 계정에 문제가 있어 관리자 확인이 필요해요. ${PUT_OFF}`,
  limit: `지금은 답할 수 없어요. 모델 사용이 제한돼 있어요. ${PUT_OFF}`,
  error: `지금은 답할 수 없어요. 모델을 쓰는 중에 오류가 났어요. ${PUT_OFF}`,
};
export const BLOCKED_NOTICE = `지금은 답할 수 없어요. ${PUT_OFF}`;
// 답을 낸 뒤 실패한 말의 글에 붙는 끝. 맡긴 일의 결과는 다음 말에서 받을 수 없다: 감독은 부탁한 입력에만 결과를 준다.
export const LEFT_NOTICES: Readonly<Record<Exclude<Unheard, "silent">, string>> = {
  work: "맡긴 일의 결과는 전해 드리지 못하니, 필요하면 다시 부탁해 주세요.",
  publication: "부탁한 PR이나 리뷰는 올라갔을 수 있으니, 다시 부탁하기 전에 GitHub에서 확인해 주세요.",
};
// 턴이 실패한 말의 글을 가리키는 로그의 머리.
const UNFINISHED = "답을 마치지 못한 턴의 말에 실패를 알리는 글을";
const failureNotice = (kind: FailureKind, unheard: Unheard): string => (unheard === "silent" ? FAILURE_NOTICES[kind] : `${FAILURE_NOTICES[kind]} ${LEFT_NOTICES[unheard]}`);

// 턴이 오류로 끝난 뒤의 길. 없으면 오류 상태와 blocked를 모두 거절한다.
export interface FailedTurnPaths {
  readonly turns: FailedTurns;
  // 그 실행을 끝내고 새 세션을 열게 한다(start.ts의 reopen). 깨짐 보고를 적었으면 true다.
  readonly reopen: (runId: string) => Promise<boolean>;
  // 마지막으로 받은 것으로 적은 입력에 답 글 하나를 낸다. why는 글과 함께 감독에 싣는 까닭이다(turn-report.ts의 noticeArgs). sent가 false면 감독에 싣지
  // 않은 것이 확실하다. failure는 감독이 받았다고 답하면 null, 아니면 그 이름이다(거절, 모름, 답을 받지 못함).
  readonly reply: (text: string, why: StopFailure, signal: AbortSignal) => Promise<{ readonly sent: boolean; readonly failure: string | null }>;
  // 감독의 답을 기다리는 도구 호출이 있는가. 있으면 상태가 무엇이든 턴이 아직 끝나지 않았거나, 연결기가 까닭을 알리기 전에 실패 글을 내는 중이다.
  readonly calling: () => boolean;
}

export interface SessionInputsOptions {
  readonly store: SessionStore;
  // 지금 세대 표식의 digest.
  readonly markerDigest: string;
  readonly insert: NonNullable<BodyPort["insert"]>;
  // 벽시계. 입력의 만료와 영수증의 시각에 쓴다.
  readonly now: () => number;
  // 단조 시계. 경보 줄을 되풀이하는 간격에 쓴다: 벽시계가 오가도 간격이 줄거나 늘지 않는다.
  readonly monoNow: () => number;
  readonly setTimer: (ms: number, fire: () => void) => () => void;
  // 판정 근거를 남기는 한 줄. 원문은 넘기지 않는다.
  readonly log: (line: string) => void;
  // 지금 맞춘 연결의 번호(없으면 null).
  readonly epoch: () => number | null;
  // 적은 영수증을 싣는다(peer.deliver). epoch가 있으면 그 연결이 지금 연결일 때만 싣는다.
  readonly send: (event: SessionEvent, epoch: number | null) => void;
  // 맞춘 뒤의 검증 맥락(peer.verifyContext(null)).
  readonly verifyContext: () => VerifyContext;
  // 검증을 지난 tool_result 메타(tools.ts). 없으면 기록 한 줄만 남긴다.
  readonly onToolResult?: (body: ToolResult, epoch: number) => void;
  readonly failed?: FailedTurnPaths;
}

// 봉투를 받은 연결(link의 Connection).
export interface IoConnection {
  readonly epoch: number;
  readonly state: string;
  close(): void;
}

// 머리의 contract가 세션 입출력 판인 봉투. 서명 전의 값이라 가르는 데만 쓴다(검증은 receive가 한다).
export function isSessionIo(raw: unknown): boolean {
  return (raw as { header?: { contract?: unknown } } | null)?.header?.contract === CONTRACT;
}

interface Pending {
  readonly epoch: number;
  readonly body: SessionInput;
  readonly meta: ValueMeta;
  readonly cancel: () => void;
}

// 상한을 건 한 단계의 끝. not_started는 상한 타이머를 걸지 못해 run을 부르지 않았다는 뜻이라, 부른 쪽은 보내지 않은 거절로 가른다.
type Phase<T> = { readonly kind: "not_started" } | { readonly kind: "ran"; readonly value: T };

type Decision = { readonly outcome: "inserted"; readonly refusal: null } | { readonly outcome: "refused"; readonly refusal: InputRefusal };
const inserted: Decision = { outcome: "inserted", refusal: null };
const refused = (refusal: InputRefusal): Decision => ({ outcome: "refused", refusal });

// 턴 끝의 보고 없이는 까닭을 모르는 본체의 상태. silent는 넣은 말의 끝을 보지 못했는데 쉬고 있는 상태(idle·done)다.
type Suspect = "blocked" | "error" | "silent";

// 실패한 턴 하나. told는 그 까닭을 이미 감독에 실었다는 뜻이다. 같은 실패를 알리는 글들이 이 값 하나를 함께 쥐어 까닭이 두 번 가지 않는다. at은 monoNow다.
interface Failure {
  readonly error: StopFailure;
  readonly at: number;
  told: boolean;
}

// 제어가 내야 할 글. 바로 그 말의 턴이 실패로 끝났으면 실패(failure)뿐이고 문장은 싣기 직전에 정한다. 그 밖에는 정해진 글(text)이고, 싣기 전에 본체가 답을
// 냈으면 내지 않는다. 턴의 실패를 보고 만든 글이 아니면 failure가 null이다.
type Owed = { readonly failure: Failure } | { readonly text: string; readonly failure: Failure | null };

export class SessionInputs {
  // 값 틀을 기다리는 전달(input_id로).
  private readonly pending = new Map<string, Pending>();
  private readonly withdrawn = new Set<string>();
  private work: Promise<void> = Promise.resolve();
  // 줄에 서 있거나 돌고 있는 넣기의 수.
  private queued = 0;
  private inserting: AbortController | null = null;
  private stopped = false;
  // 새로 열기나 본체의 상태를 다시 볼 타이머 하나.
  private cancelRevisit: () => void = () => {};
  // 줄에 서서 아직 시작하지 않은 판단이 있는가. 있으면 그 판단이 뒤의 보고까지 함께 본다.
  private judging = false;
  // 보고 없이 본 상태. REPORT_WAIT_MS 뒤에도 그대로인지 다시 본다. stuck은 blocked가 그대로인 것을 확인한 뒤다.
  private suspect: Suspect | null = null;
  private stuck = false;
  // BLOCKED_ALERT 줄만을 위한 기억이다. 넣을지는 stuck만 정한다. once는 글을 싣지 못하는 동안 막힘을 한 번 읽은 뒤, told는 이 막힘의 줄을 낸 뒤다.
  private noted: "once" | "told" | null = null;
  // told면 줄을 다시 낼 때, 아니면 글을 싣지 못하는 동안 상태를 다시 읽을 때(monoNow).
  private noteDue = 0;
  // 넣었고 그 턴의 끝을 아직 확인하지 못한 말. turn은 그 턴의 식별자이고 시작 보고를 받기 전에는 null이다.
  private waiting: { turn: string | null } | null = null;
  // 다음 말을 연 턴의 식별자. 그 턴의 훅이 다시 와도 뒤의 말의 것으로 보지 않는다.
  private readonly opened = new Set<string>();
  // 마지막으로 넣은 말에 온 도구 호출의 기억. 제어가 그 말에 글을 냈으면 null이다.
  private word: Word | null = null;
  // 그 말에 제어가 내야 할 글.
  private owed: Owed | null = null;
  private muted = false;
  // 이 세션에 더 넣지 않게 한 실패. 온 말마다의 글이 까닭을 여기서 얻는다.
  private closedBy: Failure | null = null;
  // 판정 뒤에 남기는 진단 로그. 던져도 영수증·기록 삭제와 넣기 줄을 멈추지 않는다.
  private readonly log: (line: string) => void;

  constructor(private readonly options: SessionInputsOptions) {
    this.log = quietLog(options.log);
  }

  // 줄에 선 넣기가 모두 끝나면 풀린다. 시험이 기다린다.
  settled(): Promise<void> {
    return this.work;
  }

  // 값 틀을 기다리거나 영수증을 아직 내지 않은 입력이 있는가. 그동안 연결이 끊기면 그 입력은 넣지 않고 busy로 끝나거나 값을 잃는다.
  busy(): boolean {
    return this.pending.size > 0 || this.queued > 0;
  }

  // 실행기가 멈춘다: 기다리는 값과 진행 중인 넣기를 끊는다.
  stop(): void {
    this.stopped = true;
    this.cancelRevisit();
    for (const pending of this.pending.values()) pending.cancel();
    this.pending.clear();
    this.inserting?.abort();
  }

  // 연결기의 턴 보고. 읽지 못한 보고(null)는 까닭을 모르는 끝으로 본다.
  // 세션을 끝내는 끝은 어느 턴의 것이든 받는다. 다음 말을 여는 끝(opens)은 시작을 본 지금 말의 것일 때만 받는다: 시작을 모르거나 맞지 않으면 열지 않고,
  // 그대로 쉬면 보고를 잃은 턴으로 다룬다. 세션을 끝내기로 한 뒤의 보고는 답 여부·간격을 바꾸지 않는다.
  turnReported(report: TurnReport | null): void {
    const { failed } = this.options;
    if (failed === undefined || this.stopped || failed.turns.closed !== null || this.liveRun() === null) return;
    if (report === null) return this.turnEnded("unknown", failed);
    const { waiting } = this;
    if (report.event === "start") {
      if (waiting !== null && report.turn !== null && !this.opened.has(report.turn)) waiting.turn ??= report.turn;
      return;
    }
    const own = report.turn !== null && waiting?.turn === report.turn;
    if (opens(report.error)) {
      if (!own) return this.log("지금 말의 것이 아닌 턴의 보고를 버린다");
      this.opened.add(report.turn!);
      if (report.error === null) this.log(TURN_ACCEPTED);
    }
    this.turnEnded(report.error, failed, own);
  }

  // own은 지금 말의 턴이 끝났다는 보고를 받았다는 뜻이다. 아니면 그 말의 턴이 아직 돌아 답할 수 있다.
  private turnEnded(error: StopFailure | null, failed: FailedTurnPaths, own = false): void {
    this.waiting = null;
    this.cancelRevisit();
    this.suspect = null;
    this.unblocked();
    failed.turns.ended(error);
    const unheard = this.word?.unheard() ?? null;
    const failure = error === null ? null : { error, at: this.options.monoNow(), told: this.word?.carried(error) === true };
    if (failed.turns.closed !== null) this.closedBy ??= failure;
    // 이미 내기로 한 글은 앞서 실패한 말의 것이라 지우지 않는다.
    if (this.owed === null && failure === null) this.word = null;
    else if (failure !== null && own && unheard !== null) this.owed = { failure };
    else if (failure !== null && unheard === "silent") this.owed = { text: FAILURE_NOTICES[FAILURE_KINDS[failure.error]], failure };
    if (this.judging || (this.owed === null && error === null)) return;
    this.judging = true;
    this.enqueue(() => {
      this.judging = false;
      // 앞에 선 말이 방금 세운 의심은 아직 REPORT_WAIT_MS를 기다리지 않았다.
      this.suspect = null;
      return this.held((stop) => this.revisit(failed, stop));
    });
  }

  // 본체가 도구를 부른다. 받지 않아야 하면 null이다. 돌려주는 함수에 그 호출의 끝을 알린다: 다음 말로 넘어간 뒤에 와도 부른 때의 말에만 적힌다.
  bodyCall(name: string, args: Uint8Array): ((sent: boolean, reply: ToolReply) => void) | null {
    if (this.muted) return null;
    return this.word?.call(name, args) ?? (() => {});
  }

  // 이 세대에 시작됐고 끝나지 않은 실행.
  private liveRun(): string | null {
    const { store, markerDigest } = this.options;
    const run = store.runs().find((r) => r.start?.marker_digest === markerDigest);
    return run === undefined || this.ended(run.run_id) || run.start!.started_receipt_id === null ? null : run.run_id;
  }

  // 턴의 끝을 받았거나 다시 볼 때가 됐다. 낼 글을 먼저 내고(세션을 끝내면 그 글이 거절된다) 새로 열지 정한다. 간격이 남았으면 그때 다시 본다.
  private async revisit(failed: FailedTurnPaths, stop: AbortSignal): Promise<void> {
    const { turns } = failed;
    const runId = this.liveRun();
    if (runId === null) return;
    if (!(await this.payOwed(failed, stop))) {
      this.revisitIn(OWED_RETRY_MS, failed);
      return this.remind(failed, stop);
    }
    if (!turns.mayReopen()) return this.check(failed, stop);
    const wait = turns.waitMs();
    if (wait === 0) return void (await this.reopen(failed, runId));
    this.log(`실패한 턴 뒤 새 세션을 열기까지 ${Math.ceil(wait / 1_000)}초 기다린다`);
    this.revisitIn(wait, failed);
  }

  // 턴의 끝을 알리는 보고가 오지 않은 본체를 본다. 다음 말이 없어도 보고를 잃은 턴이 하루 교체까지 조용하지 않게 한다.
  private async check(failed: FailedTurnPaths, stop: AbortSignal): Promise<void> {
    const readiness = await this.look(stop, { failedTurn: failed.turns.resumable, probe: true });
    // 읽는 사이 온 보고는 그 보고가 세운 판단이 본다.
    if (this.judging || failed.turns.closed !== null) return;
    const state = this.unexplained(readiness);
    if (state === null || failed.calling()) {
      this.suspect = null;
      this.unblocked();
      if (state !== null) this.revisitIn(REPORT_WAIT_MS, failed);
      else if (readiness.kind !== "ready") this.revisitIn(TURN_CHECK_MS, failed);
      return;
    }
    if (this.suspect !== state) return this.doubt(state, failed);
    if (state !== "blocked") {
      this.log(state === "error" ? ERROR_ALERT : SILENT_ALERT);
      return this.turnEnded("unknown", failed);
    }
    // 상태를 읽는 사이 정지가 적혔으면 경보만 내지 않는다.
    if (this.liveRun() !== null && (this.noted !== "told" || this.options.monoNow() >= this.noteDue)) this.alertBlocked();
    this.stuck = true;
    if (this.word?.unheard() === "silent") this.owed = { text: FAILURE_NOTICES.error, failure: null };
    this.revisitIn((await this.payOwed(failed, stop)) ? TURN_CHECK_MS : OWED_RETRY_MS, failed);
  }

  private alertBlocked(): void {
    this.noted = "told";
    this.noteDue = this.options.monoNow() + BLOCKED_REPEAT_MS;
    this.log(BLOCKED_ALERT);
  }

  private unblocked(): void {
    this.stuck = false;
    this.noted = null;
    this.noteDue = 0;
  }

  // 싣지 못한 글이 남은 동안에는 check에 닿지 않는다. 계속 쓸 세션이 막혔는지 경보 줄만을 위해 본다: 넣을지(stuck, suspect), 글, 세션의 끝, 다시 볼 때는
  // 여기서 정하지 않는다. 처음에는 REPORT_WAIT_MS 넘게 떨어진 두 읽기가 모두 막힘이어야 낸다.
  private async remind(failed: FailedTurnPaths, stop: AbortSignal): Promise<void> {
    const { monoNow } = this.options;
    if (this.judging || failed.turns.mayReopen() || monoNow() < this.noteDue) return;
    const readiness = await this.look(stop, { failedTurn: failed.turns.resumable, probe: true });
    // 읽는 사이 정지했거나 턴의 끝을 받았으면 이 읽기로 판단하지 않는다.
    if (this.judging || failed.turns.closed !== null || this.liveRun() === null) return;
    if (failed.calling() || this.unexplained(readiness) !== "blocked") {
      // 글을 다시 내 볼 때마다가 아니라 평소 상태를 보는 간격으로 다시 읽는다.
      this.noted = null;
      this.noteDue = monoNow() + TURN_CHECK_MS;
      return;
    }
    if (this.noted !== null) return this.alertBlocked();
    this.noted = "once";
    this.noteDue = monoNow() + REPORT_WAIT_MS;
  }

  private unexplained(readiness: InsertReadiness): Suspect | null {
    if (readiness.kind === "ready") return this.waiting === null ? null : "silent";
    return readiness.reason === "blocked" || readiness.reason === "error" ? readiness.reason : null;
  }

  private doubt(state: Suspect, failed: FailedTurnPaths): void {
    if (this.suspect === state) return;
    // 글을 싣지 못하는 동안 이미 줄을 낸 막힘이면 그 간격을 잇는다.
    if (state === "blocked") this.stuck = false;
    else this.unblocked();
    this.suspect = this.revisitIn(REPORT_WAIT_MS, failed) ? state : null;
  }

  private revisitIn(ms: number, failed: FailedTurnPaths): boolean {
    this.cancelRevisit();
    if (this.stopped) return false;
    // 때가 온 판단은 넣기 줄에서 차례를 기다린다. 그 사이 거뒀으면 타이머를 풀어도 줄에는 남으므로 차례가 왔을 때 버린다.
    let live = true;
    try {
      const cancel = this.options.setTimer(ms, () =>
        this.enqueue(async () => {
          if (live) await this.held((stop) => this.revisit(failed, stop));
        }),
      );
      this.cancelRevisit = () => {
        live = false;
        cancel();
      };
      return true;
    } catch {
      // 다음 말이 올 때 put이 같은 판단을 다시 한다.
      this.log("세션을 다시 볼 타이머를 걸지 못했다");
      return false;
    }
  }

  // 넣은 말에 제어가 대신 내는 글. 이 글이 그 말의 답이 되도록 다음 입력을 적기 전에 부르고, 글의 끝까지 줄을 쥔다. false면 싣지 못한 글이 남았다:
  // 부른 쪽은 다음 말을 적거나 세션을 끝내지 않는다.
  private async payOwed(failed: FailedTurnPaths, stop: AbortSignal): Promise<boolean> {
    const { owed, word } = this;
    this.owed = null;
    if (owed === null || word === null || ("text" in owed && word.unheard() !== "silent")) return true;
    return this.letter(UNFINISHED, owed, word, failed, stop);
  }

  // 마지막으로 받은 것으로 적은 말(word)에 글 하나를 낸다. 사람이 더 들을 것이 없으면 내지 않는다. 싣지 않은 것이 확실하면 남겨 두고 false다. 실은 글은
  // 결과를 몰라도 다시 내지 않는다. 기억을 읽고 싣기까지 await가 없다: 그 사이 온 호출이 문장과 어긋나지 않게 한다.
  private async letter(what: string, owed: Owed, word: Word, failed: FailedTurnPaths, stop: AbortSignal): Promise<boolean> {
    const unheard = word.unheard();
    if (unheard === null) return true;
    const text = "text" in owed ? owed.text : failureNotice(FAILURE_KINDS[owed.failure.error], unheard);
    const cause = owed.failure;
    const isFresh = cause !== null && !cause.told && this.options.monoNow() - cause.at <= FAILURE_FRESH_MS;
    this.word = null;
    this.muted = true;
    const { sent, failure } = await failed.reply(text, isFresh ? cause.error : "unknown", stop);
    this.told(what, failure);
    if (sent) {
      if (cause !== null) cause.told = true;
      return true;
    }
    this.word = word;
    this.owed = owed;
    return false;
  }

  private told(what: string, failure: string | null): void {
    this.log(failure === null ? `${what} 냈다` : `${what} 냈다는 답을 받지 못했다(${failure})`);
  }

  // 간격을 먼저 적는다. 적은 뒤 보고를 적지 못하면 다음 간격까지 늦어질 뿐이다. 깨짐 보고까지 적었으면 true다.
  private async reopen(failed: FailedTurnPaths, runId: string): Promise<boolean> {
    return (await failed.turns.reserve()) && (await failed.reopen(runId));
  }

  // stop()이 끊는 신호를 step에 넘긴다.
  private async held<T>(step: (stop: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    this.inserting = controller;
    try {
      return await step(controller.signal);
    } finally {
      if (this.inserting === controller) this.inserting = null;
    }
  }

  async receive(raw: unknown, connection: IoConnection, isCurrent: () => boolean): Promise<void> {
    if (!isCurrent() || connection.state !== "synced") return;
    const result = await verifySessionEnvelope(raw, this.options.verifyContext());
    if (!isCurrent() || connection.state !== "synced") return;
    if (!result.ok) {
      this.log(`세션 입출력 봉투를 받지 않는다(${result.reason})`);
      if (result.reason === "stop_generation_mismatch") connection.close();
      return;
    }
    if (result.action === "session_input") return this.meta(result.header, result.body, connection.epoch);
    if (result.action === "session_input_withdraw") return this.withdraw(result.body.input_id);
    if (result.action === "tool_result" && this.options.onToolResult !== undefined) return this.options.onToolResult(result.body, connection.epoch);
    this.log(`세션 입출력 동작을 처리하지 않는다(${result.action}, 요청 ${result.header.request_id})`);
  }

  // 소켓이 넘긴 값 틀. 받은 뒤 값의 소유는 여기에 있다.
  offer(epoch: number, value: DecodedValue): void {
    const pending = this.pending.get(value.id);
    if (pending === undefined || pending.epoch !== epoch) {
      value.value.fill(0);
      this.log("기다리는 메타가 없는 값 틀을 버린다");
      return;
    }
    const checked = checkValue(pending.meta, value);
    if (!checked.ok && checked.fault === "value_id_mismatch") {
      value.value.fill(0);
      return;
    }
    this.pending.delete(value.id);
    pending.cancel();
    let text: string | null = null;
    try {
      if (checked.ok) text = new TextDecoder("utf-8", { fatal: true }).decode(value.value);
    } catch {
      this.log(`세션 입력 ${pending.body.input_id}의 값이 UTF-8 글이 아니다`);
    } finally {
      value.value.fill(0);
    }
    this.enqueue(() => (text === null ? this.answer(pending.body, pending.epoch, refused("value_mismatch")) : this.decide(pending, text)));
  }

  private meta(header: Header, body: SessionInput, epoch: number): void {
    if (this.repeat(body, epoch)) {
      this.log(`같은 세션 입력 전달을 다시 받았다(${body.input_id}). 같은 영수증을 다시 낸다`);
      return;
    }
    // 같은 전달의 메타 재전송이면 앞 메타가 값을 기다린다.
    if (this.pending.has(body.input_id) || this.stopped) return;
    const wait = Math.max(0, header.expires_at - this.options.now());
    const cancel = this.options.setTimer(wait, () => this.lapse(body.input_id));
    this.pending.set(body.input_id, { epoch, body, meta: valueMetaOf("session_input", body), cancel });
  }

  private lapse(inputId: string): void {
    const pending = this.pending.get(inputId);
    if (pending === undefined) return;
    this.pending.delete(inputId);
    this.enqueue(() => this.answer(pending.body, pending.epoch, refused("value_missing")));
  }

  // 아직 넣지 않은 입력만 막는다. 이미 영수증을 낸 전달은 그대로다.
  private withdraw(inputId: string): void {
    this.withdrawn.add(inputId);
    if (this.withdrawn.size > WITHDRAWN_MAX) this.withdrawn.delete(this.withdrawn.values().next().value!);
    const pending = this.pending.get(inputId);
    if (pending === undefined) return;
    this.pending.delete(inputId);
    pending.cancel();
    this.enqueue(() => this.answer(pending.body, pending.epoch, refused("withdrawn")));
  }

  private enqueue(step: () => Promise<void>): void {
    this.queued++;
    this.work = this.work
      .then(step)
      .catch(() => this.log("세션 입력 처리가 던졌다"))
      .finally(() => {
        this.queued--;
      });
  }

  // 그 실행이 정지·깨짐 보고·다른 세대로 끝났거나 실행기가 멈추는 중이다.
  private ended(runId: string): boolean {
    const { store, markerDigest } = this.options;
    const run = store.run(runId);
    const start = run?.start ?? null;
    if (this.stopped || run === undefined || start === null || run.stops.length > 0 || start.broken_report_id !== null || start.marker_digest !== markerDigest) return true;
    return store.runs().some((r) => r.stops.some((stop) => stop.marker_digest === markerDigest));
  }

  // 넣기 직전 다시 보기(계약 "구현이 지킬 것"). null이면 넣어도 된다.
  private recheck(body: SessionInput, epoch: number): InputRefusal | null {
    if (body.expires_at <= this.options.now()) return "expired";
    if (this.withdrawn.has(body.input_id)) return "withdrawn";
    if (this.ended(body.run_id)) return "stopping";
    // 시작 전(첫 idle을 아직 못 봄)이거나 메타를 받은 연결이 지금 연결이 아니다.
    if (this.options.store.run(body.run_id)?.start?.started_receipt_id == null || this.options.epoch() !== epoch) return "busy";
    return null;
  }

  private async decide(pending: Pending, text: string): Promise<void> {
    const { store } = this.options;
    const log = this.log;
    const { body, epoch } = pending;
    if (this.repeat(body, epoch)) return;
    const seen = store.input(body.input_job_id);
    if (seen !== undefined) {
      log(`세션 입력 ${body.input_id}: 이미 넣은 입력이다(input_job_id ${body.input_job_id}). 다시 넣지 않는다`);
      if (seen.run_id === body.run_id) return this.answer(body, epoch, inserted);
      // 이 말은 앞 세션의 본체에 있다. 처음 맡은 실행을 실어 답해야 감독이 그 세션의 말로 적고, 잊을 때 그 세션의 결과를 지운다.
      // 그 영수증이 먼저다: 감독은 한 전달에 먼저 온 넣음만 장부에 적는다. 한 commit이라 다시 보낼 때도 둘이 이 차례로 간다.
      // 앞 실행을 가리킨 영수증을 받지 않는 감독은 이번 실행의 영수증이 있어야 이 말의 원문을 다시 읽지 않고 다음 말로 간다.
      log(`세션 입력 ${body.input_id}: 앞 실행 ${seen.run_id}이 맡은 입력이라고 답한다`);
      return this.answer(body, epoch, inserted, { first: seen.run_id });
    }
    const before = this.recheck(body, epoch);
    if (before !== null) return this.answer(body, epoch, refused(before));
    // 읽기·보내기는 저마다의 상한과 함께 stop()의 신호를 받는다.
    return this.held((stop) => this.put(pending, text, stop));
  }

  // run에 정지(stop)와 ms 상한 중 먼저 오는 쪽에 끊기는 신호를 넘긴다. 상한은 run을 부르기 직전부터 잰다.
  // run은 await 없이 곧바로 부른다: send가 hc connect를 띄우기까지 await가 없다는 차례를 지킨다.
  // 상한 타이머를 걸다 던지면 run을 부르지 않고 not_started다(상한 없이 보내지 않는다). run이 끝난 뒤 타이머를 풀다 던져도 run의 결과를
  // 그대로 낸다: 이미 받은 hc의 답(특히 넣지 않았다는 거절)을 넣었는지 모르는 끝으로 바꾸지 않는다. run 자체가 던지면 그대로 던진다.
  private async capped<T>(ms: number, stop: AbortSignal, run: (signal: AbortSignal) => Promise<T>): Promise<Phase<T>> {
    const phase = new AbortController();
    let cancel: () => void;
    try {
      cancel = this.options.setTimer(ms, () => phase.abort());
    } catch {
      this.log(`넣기 단계의 ${ms}ms 상한을 걸지 못했다`);
      return { kind: "not_started" };
    }
    const onStop = () => phase.abort();
    stop.addEventListener("abort", onStop, { once: true });
    if (stop.aborted) phase.abort();
    try {
      return { kind: "ran", value: await run(phase.signal) };
    } finally {
      stop.removeEventListener("abort", onStop);
      try {
        cancel();
      } catch {
        this.log(`넣기 단계의 ${ms}ms 상한을 풀지 못했다`);
      }
    }
  }

  // 본체 상태 읽기 한 번. 던지거나 상한을 걸지 못하면 unavailable이다.
  private async look(stop: AbortSignal, how: { readonly failedTurn: boolean; readonly probe: boolean }): Promise<InsertReadiness> {
    try {
      const read = await this.capped(INSERT_READ_WAIT_MS, stop, (signal) => this.options.insert.read({ signal, ...how }));
      if (read.kind === "ran") return read.value;
    } catch {
      // 아래의 거절로 답한다.
    }
    return { kind: "refused", reason: "unavailable" };
  }

  private seen(body: SessionInput): InputSeen {
    return { input_job_id: body.input_job_id, run_id: body.run_id, expires_at: body.expires_at, marker_digest: this.options.markerDigest };
  }

  // 넣으려 함을 적는다. 적지 못하면 영수증을 내지 않는다: 감독은 기다림 한도 뒤 새 전달로 다시 보낸다.
  private async claim(body: SessionInput): Promise<boolean> {
    const saved = await this.options.store.commit((doc) => ({ doc: { ...doc, inputs: [...doc.inputs, this.seen(body)] } }));
    if (!saved) this.log(`세션 입력 ${body.input_id}: 넣기 전 기록을 적지 못해 넣지 않는다`);
    return saved;
  }

  // 넣을 수 없는 말. 본체에 넣지 않고 받은 것으로 적은 뒤 답할 수 없다는 글을 낸다: 거절로 두면 감독이 넣을 수 있을 때까지 조용히 다시 보낸다.
  // 영수증이 먼저다: 감독은 처리 중인 입력의 답만 받는다. 입력의 기록과 영수증은 한 commit이다: 기록만 남으면 다시 온 전달이 글 없이 inserted가 된다.
  // 적지 못했으면 글을 내지 않고, 감독이 새 전달로 다시 보낸다. 글의 끝까지 줄을 쥔다: 뒤의 입력을 적으면 이 글이 그 입력의 답이 된다.
  private async putOff(body: SessionInput, epoch: number, owed: Owed, failed: FailedTurnPaths, stop: AbortSignal): Promise<void> {
    const event = this.receiptOf(body, inserted);
    if (event === undefined) return;
    const late: { refusal: InputRefusal | null } = { refusal: null };
    const saved = await this.options.store.commit((doc) => {
      late.refusal = this.recheck(body, epoch);
      return late.refusal !== null ? "unchanged" : { doc: { ...doc, inputs: [...doc.inputs, this.seen(body)] }, events: [event] };
    });
    if (!saved) return this.log(`세션 입력 ${body.input_id}: 영수증을 적지 못해 답할 수 없다는 글을 내지 않는다`);
    if (late.refusal !== null) return this.answer(body, epoch, refused(late.refusal));
    this.deliver([event], body, epoch, inserted);
    if (!(await this.letter(`세션 입력 ${body.input_id}: 본체에 넣지 않고 답할 수 없다는 글을`, owed, new Word(), failed, stop))) this.revisitIn(OWED_RETRY_MS, failed);
  }

  // 더 넣지 않기로 한 세션에 온 말. 본체의 상태를 보지 않는다.
  private async turnAway(body: SessionInput, epoch: number, kind: FailureKind, failed: FailedTurnPaths, stop: AbortSignal): Promise<void> {
    if (!(await this.payOwed(failed, stop))) return this.answer(body, epoch, refused("busy"));
    if (failed.turns.waitMs() === 0 && (await this.reopen(failed, body.run_id))) return this.answer(body, epoch, refused(this.recheck(body, epoch) ?? "busy"));
    return this.putOff(body, epoch, { text: WAITING_NOTICES[kind], failure: this.closedBy }, failed, stop);
  }

  // 상태가 받을 수 있는 낱말이어도 지금 넣으면 안 되는가.
  private barred(): boolean {
    const { failed } = this.options;
    return failed !== undefined && (failed.turns.closed !== null || this.owed !== null || failed.calling());
  }

  // 넣기 직전의 기억을 새 말의 것으로 바꾼다. 돌려주는 함수는 넣지 않은 것이 확실할 때 되살린다.
  private begin(failed: FailedTurnPaths): () => void {
    const restore = failed.turns.take();
    const { word, muted } = this;
    const waiting = { turn: null };
    this.waiting = waiting;
    this.word = new Word();
    this.muted = false;
    this.suspect = null;
    this.unblocked();
    this.revisitIn(TURN_CHECK_MS, failed);
    return () => {
      restore();
      if (this.waiting === waiting) this.waiting = null;
      this.word = this.word?.unheard() === "silent" ? word : null;
      this.muted = muted;
    };
  }

  private async put(pending: Pending, text: string, stop: AbortSignal): Promise<void> {
    const { insert, failed } = this.options;
    const log = this.log;
    const { body, epoch } = pending;
    if (failed !== undefined) {
      if (!(await this.payOwed(failed, stop))) return this.answer(body, epoch, refused("busy"));
      if (failed.turns.closed !== null) return this.turnAway(body, epoch, failed.turns.closed, failed, stop);
    }
    const readiness = await this.look(stop, { failedTurn: failed?.turns.resumable === true, probe: false });
    // 읽기가 끝난 때 이미 온 만료·철회·정지·저장된 깨짐 보고·연결 바뀜이 본체 상태보다 먼저다(stop()이 읽기를 끊은 경우 포함). 아직 아무것도 적지 않았다.
    // 함정: core 종료는 진행 중인 읽기를 끊지 않는다. 깨짐 보고가 저장되기 전에 읽기가 끝나면 stopping이 아니라 상태 판정(대개 busy)을 따른다.
    const afterRead = this.recheck(body, epoch);
    if (afterRead !== null) return this.answer(body, epoch, refused(afterRead));
    if (failed !== undefined) {
      const { turns } = failed;
      if (turns.closed !== null) return this.turnAway(body, epoch, turns.closed, failed, stop);
      if (turns.mayReopen() && turns.waitMs() === 0) {
        if (await this.payOwed(failed, stop)) await this.reopen(failed, body.run_id);
        return this.answer(body, epoch, refused(this.recheck(body, epoch) ?? "busy"));
      }
      if (this.barred()) {
        log(`세션 입력 ${body.input_id}: 앞 턴의 끝이나 본체의 도구 호출이 남아 넣지 않는다`);
        return this.answer(body, epoch, refused("busy"));
      }
      const state = this.unexplained(readiness);
      if (state === "blocked" && this.stuck) {
        this.alertBlocked();
        return this.putOff(body, epoch, { text: BLOCKED_NOTICE, failure: null }, failed, stop);
      }
      if (state !== null) this.doubt(state, failed);
      else {
        this.suspect = null;
        this.unblocked();
      }
      if (state === "silent") {
        log(`세션 입력 ${body.input_id}: 앞에 넣은 말의 턴이 끝났다는 보고가 없어 넣지 않는다`);
        return this.answer(body, epoch, refused("busy"));
      }
    }
    if (readiness.kind === "refused") {
      log(`세션 입력 ${body.input_id}: 본체가 받지 않았다(${readiness.reason})`);
      return this.answer(body, epoch, refused("busy"));
    }
    if (!(await this.claim(body))) return;
    // 적는 await 뒤 넣기 직전에 다시 보고, 여기부터 send가 hc connect를 띄우기까지 await가 없다.
    const after = this.recheck(body, epoch);
    if (after !== null) return this.answer(body, epoch, refused(after), { unclaim: true });
    if (this.barred()) return this.answer(body, epoch, refused("busy"), { unclaim: true });
    const restore = failed === undefined ? undefined : this.begin(failed);
    let sent: Phase<InsertOutcome>;
    try {
      sent = await this.capped(INSERT_WAIT_MS, stop, (signal) => insert.send({ ticket: readiness.ticket, text, signal }));
    } catch {
      sent = { kind: "ran", value: { kind: "unconfirmed", reason: "aborted" } };
    }
    if (sent.kind === "not_started") {
      restore?.();
      log(`세션 입력 ${body.input_id}: 보내기 상한을 걸지 못해 보내지 않았다`);
      return this.answer(body, epoch, refused("busy"), { unclaim: true });
    }
    const outcome = sent.value;
    if (outcome.kind === "refused") {
      restore?.();
      log(`세션 입력 ${body.input_id}: 본체가 받지 않았다(${outcome.reason})`);
      return this.answer(body, epoch, refused("busy"), { unclaim: true });
    }
    if (outcome.kind === "unconfirmed") log(`세션 입력 ${body.input_id}: 넣었는지 모른다(${outcome.reason}). 넣은 것으로 본다`);
    return this.answer(body, epoch, inserted);
  }

  private receiptOf(body: SessionInput, decision: Decision, runId = body.run_id): NewSessionEvent | undefined {
    const runGeneration = this.options.store.runGeneration(runId);
    if (runGeneration === undefined) return undefined;
    const id = randomUUID();
    return {
      id,
      action: "receipt_input",
      run_id: runId,
      run_generation: runGeneration,
      body: { receipt_id: id, run_id: runId, input_id: body.input_id, outcome: decision.outcome, refusal: decision.refusal, decided_at: this.options.now() },
    };
  }

  // 같은 전달에 이미 낸 영수증이 있으면 그대로 다시 싣는다.
  private repeat(body: SessionInput, epoch: number): boolean {
    const receipts = this.options.store.inputReceipts(body.input_id);
    for (const receipt of receipts) this.options.send(receipt, epoch);
    return receipts.length > 0;
  }

  // 적은 영수증을 보낸다.
  private deliver(events: readonly NewSessionEvent[], body: SessionInput, epoch: number, decision: Decision): void {
    for (const { id } of events) {
      const written = this.options.store.event(id);
      if (written !== undefined) this.options.send(written, epoch);
    }
    this.log(`세션 입력 ${body.input_id}: ${decision.outcome}${decision.refusal === null ? "" : `(${decision.refusal})`}`);
  }

  // 영수증을 적고 보낸다. first는 이 말을 먼저 맡은 앞 실행이고, 그 실행의 영수증을 이번 실행의 것 앞에 함께 적는다.
  // unclaim이면 넣으려 함의 기록을 같은 commit으로 지운다(넣지 않은 것이 확실할 때만).
  private async answer(body: SessionInput, epoch: number, decision: Decision, { first, unclaim = false }: { readonly first?: string; readonly unclaim?: boolean } = {}): Promise<void> {
    const own = this.receiptOf(body, decision);
    if (own === undefined) return;
    const earlier = first === undefined ? undefined : this.receiptOf(body, decision, first);
    const events = earlier === undefined ? [own] : [earlier, own];
    const saved = await this.options.store.commit((doc) => ({
      doc: unclaim ? { ...doc, inputs: doc.inputs.filter((input) => input.input_job_id !== body.input_job_id) } : doc,
      events,
    }));
    if (!saved) return this.log(`세션 입력 ${body.input_id}: 영수증을 적지 못했다${unclaim ? ". 넣지 않은 입력의 기록이 남았다" : ""}`);
    this.deliver(events, body, epoch, decision);
  }
}
