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
//   이미 적힌 input_job_id의 새 전달은 넣지 않고 inserted다.
// - 같은 전달(input_id)의 메타가 다시 오면 앞서 낸 영수증을 다시 보낸다(같은 receipt_id). 영수증은 outbox에 있어 ack까지 다시 보낸다(peer).
// - 넣기는 하나씩 한다. 받는 일(메타·값·철회)은 넣기를 기다리지 않는다: 넣는 동안에도 같은 연결의 session_stop을 처리해야 한다.
// - 원문은 메모리에만 있다. 받은 값 배열은 글로 읽은 뒤 0으로 채우고, 저장소·로그·영수증에는 ID·이름만 쓴다. 함정: JS 문자열은 지울 수 없다.
// - 턴이 오류로 끝난 뒤(options.failed, 규칙은 failed-turns.ts)에는 다음 말이 조용히 사라지지 않게 셋 중 하나를 한다:
//   오류 상태의 본체에 그대로 넣거나, 세션을 새로 열거나(그 말은 stopping이라 감독이 새 세션에 다시 보낸다), 새로 열 때까지 기다리는 blocked면
//   그 말을 처리하지 않은 채 받은 것으로 적고(inserted) 답할 수 없다는 글을 낸다. 실패한 턴의 말은 어느 길에서도 다시 넣지 않는다.
//   새로 열기의 판단도 넣기와 같은 줄에서 한다: 넣는 중인 세션을 끝내지 않는다.
// - 철회는 메모리에만 둔다(WITHDRAWN_MAX개까지). 제어가 다시 뜨면 잊는다: 감독도 전달 기록을 메모리에만 두어 다시 뜬 뒤에는 새 전달로 보낸다.
import { randomUUID } from "node:crypto";
import { checkValue, CONTRACT, type Header, type InputRefusal, type SessionInput, type ToolResult, type ValueMeta, valueMetaOf, verifySessionEnvelope } from "../contract/session-io/index.ts";
import type { VerifyContext } from "../contract/v1/index.ts";
import type { DecodedValue } from "../transport/framing.ts";
import type { FailedTurns } from "./failed-turns.ts";
import type { BodyPort, InsertOutcome, InsertReadiness } from "./start.ts";
import { quietLog } from "./quiet-log.ts";
import type { NewSessionEvent, SessionEvent, SessionStore } from "./store.ts";
import type { FailureKind, StopFailure } from "./turn-report.ts";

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

// 오류로 끝난 턴의 보고 뒤 본체의 상태를 다시 보는 간격과 횟수. Claude Code는 턴 끝 훅을 부른 뒤에 상태를 낸다(0.3초 안, 2.1.358 실측).
export const SETTLE_EVERY_MS = 500;
export const SETTLE_TRIES = 10;

// 까닭을 모르는 blocked에 넣지 않을 때마다 남기는 줄. 경보가 이 글 그대로를 센다: 값을 싣지 않는다.
export const BLOCKED_ALERT = "경보: 까닭을 모르는 blocked라 세션 입력을 넣지 않는다";

// 새 세션을 기다리는 동안 온 말에 내는 글. 봇의 공개 검사에 걸리는 꼴이면 답 전체가 버려진다.
export const WAITING_NOTICES: Readonly<Record<Extract<FailureKind, "login" | "account">, string>> = {
  login: "지금은 답할 수 없어요. 모델 로그인에 문제가 있어 관리자 확인이 필요해요. 이 말은 처리하지 않았으니 나중에 다시 보내 주세요.",
  account: "지금은 답할 수 없어요. 모델 계정에 문제가 있어 관리자 확인이 필요해요. 이 말은 처리하지 않았으니 나중에 다시 보내 주세요.",
};

// 턴이 오류로 끝난 뒤의 길. 없으면 오류 상태와 blocked를 모두 거절한다.
export interface FailedTurnPaths {
  readonly turns: FailedTurns;
  // 그 실행을 끝내고 새 세션을 열게 한다(start.ts의 reopen). 깨짐 보고를 적었으면 true다.
  readonly reopen: (runId: string) => Promise<boolean>;
  // 마지막으로 받은 것으로 적은 입력에 답 글 하나를 낸다. 감독의 답까지 기다리고, 맡겼으면 true다.
  readonly reply: (text: string, signal: AbortSignal) => Promise<boolean>;
}

export interface SessionInputsOptions {
  readonly store: SessionStore;
  // 지금 세대 표식의 digest.
  readonly markerDigest: string;
  readonly insert: NonNullable<BodyPort["insert"]>;
  readonly now: () => number;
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

// 새로 열기와 견줄 본체의 상태. 그 밖은 null이다.
function stateOf(readiness: InsertReadiness): "blocked" | "error" | null {
  if (readiness.kind === "ready") return readiness.afterError === true ? "error" : null;
  return readiness.reason === "blocked" || readiness.reason === "error" ? readiness.reason : null;
}

export class SessionInputs {
  // 값 틀을 기다리는 전달(input_id로).
  private readonly pending = new Map<string, Pending>();
  private readonly withdrawn = new Set<string>();
  private work: Promise<void> = Promise.resolve();
  // 줄에 서 있거나 돌고 있는 넣기의 수.
  private queued = 0;
  private inserting: AbortController | null = null;
  private stopped = false;
  // 새로 열기를 다시 판단할 타이머 하나.
  private cancelRejudge: () => void = () => {};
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
    this.cancelRejudge();
    for (const pending of this.pending.values()) pending.cancel();
    this.pending.clear();
    this.inserting?.abort();
  }

  // 연결기가 알린 턴 하나의 끝. error가 null이면 모델이 마친 턴이다.
  turnEnded(error: StopFailure | null): void {
    const { failed } = this.options;
    if (failed === undefined || this.stopped) return;
    this.cancelRejudge();
    failed.turns.ended(error);
    if (error !== null) this.enqueue(() => this.judge(failed, SETTLE_TRIES));
  }

  // 오류로 끝난 턴 뒤에 세션을 새로 열지 정한다. 간격이 남았으면 그때 다시 판단한다: 그 사이 새 턴이 돌고 있으면 failed가 비어 있어 열지 않는다.
  private async judge(failed: FailedTurnPaths, tries: number): Promise<void> {
    const { turns } = failed;
    const { store, markerDigest } = this.options;
    const run = store.runs().find((r) => r.start?.marker_digest === markerDigest);
    if (this.stopped || !turns.mayReopen() || run === undefined || this.ended(run.run_id) || run.start!.started_receipt_id === null) return;
    const wait = turns.waitMs();
    if (wait > 0) {
      this.log(`실패한 턴 뒤 새 세션을 열기까지 ${Math.ceil(wait / 1_000)}초 기다린다`);
      return this.rejudge(failed, wait, SETTLE_TRIES);
    }
    const controller = new AbortController();
    this.inserting = controller;
    let state: ReturnType<typeof stateOf>;
    try {
      state = stateOf(await this.look(controller.signal, { failedTurn: true, probe: true }));
    } finally {
      if (this.inserting === controller) this.inserting = null;
    }
    if (state !== null && turns.reopensAt(state)) await this.reopen(failed, run.run_id);
    else if (state !== "error" && tries > 1) this.rejudge(failed, SETTLE_EVERY_MS, tries - 1);
  }

  private rejudge(failed: FailedTurnPaths, ms: number, tries: number): void {
    this.cancelRejudge();
    if (this.stopped) return;
    try {
      this.cancelRejudge = this.options.setTimer(ms, () => this.enqueue(() => this.judge(failed, tries)));
    } catch {
      // 다음 말이 올 때 put이 같은 판단을 다시 한다.
      this.log("새로 열기를 다시 판단할 타이머를 걸지 못했다");
    }
  }

  // 간격을 먼저 적는다. 적은 뒤 보고를 적지 못하면 다음 간격까지 늦어질 뿐이다.
  private async reopen(failed: FailedTurnPaths, runId: string): Promise<void> {
    if (await failed.turns.reserve()) await failed.reopen(runId);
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
    const receipt = this.options.store.inputReceipt(body.input_id);
    if (receipt !== undefined) {
      this.options.send(receipt, epoch);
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
    const earlier = store.inputReceipt(body.input_id);
    if (earlier !== undefined) return this.options.send(earlier, epoch);
    if (store.input(body.input_job_id) !== undefined) {
      log(`세션 입력 ${body.input_id}: 이미 넣은 입력이다(input_job_id ${body.input_job_id}). 다시 넣지 않는다`);
      return this.answer(body, epoch, inserted);
    }
    const before = this.recheck(body, epoch);
    if (before !== null) return this.answer(body, epoch, refused(before));
    // stop()이 끊는 신호. 읽기·보내기는 저마다의 상한과 함께 이 신호를 받는다.
    const controller = new AbortController();
    this.inserting = controller;
    try {
      return await this.put(pending, text, controller.signal);
    } finally {
      if (this.inserting === controller) this.inserting = null;
    }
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

  // 넣으려 함을 적는다. 적지 못하면 영수증을 내지 않는다: 감독은 기다림 한도 뒤 새 전달로 다시 보낸다.
  private async claim(body: SessionInput): Promise<boolean> {
    const input = { input_job_id: body.input_job_id, run_id: body.run_id, expires_at: body.expires_at, marker_digest: this.options.markerDigest };
    const saved = await this.options.store.commit((doc) => ({ doc: { ...doc, inputs: [...doc.inputs, input] } }));
    if (!saved) this.log(`세션 입력 ${body.input_id}: 넣기 전 기록을 적지 못해 넣지 않는다`);
    return saved;
  }

  // 새 세션을 기다리는 동안 온 말. 본체에 넣지 않고 받은 것으로 적은 뒤 답할 수 없다는 글을 낸다: 거절로 두면 감독이 새 세션이 열릴 때까지 조용히
  // 다시 보낸다. 영수증이 먼저다: 감독은 처리 중인 입력의 답만 받는다. 글의 끝까지 줄을 쥔다: 뒤의 입력을 적으면 이 글이 그 입력의 답이 된다.
  private async putOff(body: SessionInput, epoch: number, text: string, failed: FailedTurnPaths, stop: AbortSignal): Promise<void> {
    if (!(await this.claim(body))) return;
    const after = this.recheck(body, epoch);
    if (after !== null) return this.answer(body, epoch, refused(after), true);
    await this.answer(body, epoch, inserted);
    const sent = await failed.reply(text, stop);
    this.log(`세션 입력 ${body.input_id}: 새 세션을 기다리는 중이라 본체에 넣지 않고 답할 수 없다는 글을 ${sent ? "냈다" : "내지 못했다"}`);
  }

  private async put(pending: Pending, text: string, stop: AbortSignal): Promise<void> {
    const { insert, failed } = this.options;
    const log = this.log;
    const { body, epoch } = pending;
    const readiness = await this.look(stop, { failedTurn: failed !== undefined && failed.turns.failed !== null, probe: false });
    // 읽기가 끝난 때 이미 온 만료·철회·정지·저장된 깨짐 보고·연결 바뀜이 본체 상태보다 먼저다(stop()이 읽기를 끊은 경우 포함). 아직 아무것도 적지 않았다.
    // 함정: core 종료는 진행 중인 읽기를 끊지 않는다. 깨짐 보고가 저장되기 전에 읽기가 끝나면 stopping이 아니라 상태 판정(대개 busy)을 따른다.
    const afterRead = this.recheck(body, epoch);
    if (afterRead !== null) return this.answer(body, epoch, refused(afterRead));
    const state = stateOf(readiness);
    if (failed !== undefined && state !== null && failed.turns.reopensAt(state)) {
      if (failed.turns.waitMs() === 0) {
        await this.reopen(failed, body.run_id);
        return this.answer(body, epoch, refused(this.recheck(body, epoch) ?? "busy"));
      }
      const kind = failed.turns.failed;
      if (state === "blocked" && (kind === "login" || kind === "account")) return this.putOff(body, epoch, WAITING_NOTICES[kind], failed, stop);
    }
    if (readiness.kind === "refused") {
      if (readiness.reason === "blocked") log(BLOCKED_ALERT);
      log(`세션 입력 ${body.input_id}: 본체가 받지 않았다(${readiness.reason})`);
      return this.answer(body, epoch, refused("busy"));
    }
    if (!(await this.claim(body))) return;
    // 적는 await 뒤 넣기 직전에 다시 보고, 여기부터 send가 hc connect를 띄우기까지 await가 없다.
    const after = this.recheck(body, epoch);
    if (after !== null) return this.answer(body, epoch, refused(after), true);
    const restore = failed?.turns.take();
    let sent: Phase<InsertOutcome>;
    try {
      sent = await this.capped(INSERT_WAIT_MS, stop, (signal) => insert.send({ ticket: readiness.ticket, text, signal }));
    } catch {
      sent = { kind: "ran", value: { kind: "unconfirmed", reason: "aborted" } };
    }
    if (sent.kind === "not_started") {
      restore?.();
      log(`세션 입력 ${body.input_id}: 보내기 상한을 걸지 못해 보내지 않았다`);
      return this.answer(body, epoch, refused("busy"), true);
    }
    const outcome = sent.value;
    if (outcome.kind === "refused") {
      restore?.();
      log(`세션 입력 ${body.input_id}: 본체가 받지 않았다(${outcome.reason})`);
      return this.answer(body, epoch, refused("busy"), true);
    }
    if (outcome.kind === "unconfirmed") log(`세션 입력 ${body.input_id}: 넣었는지 모른다(${outcome.reason}). 넣은 것으로 본다`);
    return this.answer(body, epoch, inserted);
  }

  // 영수증을 적고 보낸다. unclaim이면 넣으려 함의 기록을 같은 commit으로 지운다(넣지 않은 것이 확실할 때만).
  private async answer(body: SessionInput, epoch: number, decision: Decision, unclaim = false): Promise<void> {
    const { store, now } = this.options;
    const log = this.log;
    const runGeneration = store.runGeneration(body.run_id);
    if (runGeneration === undefined) return;
    const id = randomUUID();
    const event: NewSessionEvent = {
      id,
      action: "receipt_input",
      run_id: body.run_id,
      run_generation: runGeneration,
      body: { receipt_id: id, run_id: body.run_id, input_id: body.input_id, outcome: decision.outcome, refusal: decision.refusal, decided_at: now() },
    };
    const saved = await store.commit((doc) => ({
      doc: unclaim ? { ...doc, inputs: doc.inputs.filter((input) => input.input_job_id !== body.input_job_id) } : doc,
      events: [event],
    }));
    if (!saved) {
      log(`세션 입력 ${body.input_id}: 영수증을 적지 못했다${unclaim ? ". 넣지 않은 입력의 기록이 남았다" : ""}`);
      return;
    }
    const written = store.event(id);
    if (written !== undefined) this.options.send(written, epoch);
    log(`세션 입력 ${body.input_id}: ${decision.outcome}${decision.refusal === null ? "" : `(${decision.refusal})`}`);
  }
}
