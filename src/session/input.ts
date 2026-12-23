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
// - 철회는 메모리에만 둔다(WITHDRAWN_MAX개까지). 제어가 다시 뜨면 잊는다: 감독도 전달 기록을 메모리에만 두어 다시 뜬 뒤에는 새 전달로 보낸다.
import { randomUUID } from "node:crypto";
import { checkValue, CONTRACT, type Header, type InputRefusal, type SessionInput, type ToolResult, type ValueMeta, valueMetaOf, verifySessionEnvelope } from "../contract/session-io/index.ts";
import type { VerifyContext } from "../contract/v1/index.ts";
import type { DecodedValue } from "../transport/framing.ts";
import type { BodyPort, InsertOutcome, InsertReadiness } from "./start.ts";
import { quietLog } from "./quiet-log.ts";
import type { NewSessionEvent, SessionEvent, SessionStore } from "./store.ts";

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

export class SessionInputs {
  // 값 틀을 기다리는 전달(input_id로).
  private readonly pending = new Map<string, Pending>();
  private readonly withdrawn = new Set<string>();
  private work: Promise<void> = Promise.resolve();
  // 줄에 서 있거나 돌고 있는 넣기의 수.
  private queued = 0;
  private inserting: AbortController | null = null;
  private stopped = false;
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
    for (const pending of this.pending.values()) pending.cancel();
    this.pending.clear();
    this.inserting?.abort();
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

  // 넣기 직전 다시 보기(계약 "구현이 지킬 것"). null이면 넣어도 된다.
  private recheck(body: SessionInput, epoch: number): InputRefusal | null {
    const { store, markerDigest, now } = this.options;
    if (body.expires_at <= now()) return "expired";
    if (this.withdrawn.has(body.input_id)) return "withdrawn";
    const run = store.run(body.run_id);
    const start = run?.start ?? null;
    if (this.stopped || run === undefined || start === null || run.stops.length > 0 || start.broken_report_id !== null || start.marker_digest !== markerDigest) return "stopping";
    if (store.runs().some((r) => r.stops.some((stop) => stop.marker_digest === markerDigest))) return "stopping";
    // 시작 전(첫 idle을 아직 못 봄)이거나 메타를 받은 연결이 지금 연결이 아니다.
    if (start.started_receipt_id === null || this.options.epoch() !== epoch) return "busy";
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

  private async put(pending: Pending, text: string, stop: AbortSignal): Promise<void> {
    const { store, insert } = this.options;
    const log = this.log;
    const { body, epoch } = pending;
    let readiness: InsertReadiness;
    try {
      const read = await this.capped(INSERT_READ_WAIT_MS, stop, (signal) => insert.read({ signal }));
      readiness = read.kind === "ran" ? read.value : { kind: "refused", reason: "unavailable" };
    } catch {
      readiness = { kind: "refused", reason: "unavailable" };
    }
    // 읽기가 끝난 때 이미 온 만료·철회·정지·저장된 깨짐 보고·연결 바뀜이 본체 상태보다 먼저다(stop()이 읽기를 끊은 경우 포함). 아직 아무것도 적지 않았다.
    // 함정: core 종료는 진행 중인 읽기를 끊지 않는다. 깨짐 보고가 저장되기 전에 읽기가 끝나면 stopping이 아니라 상태 판정(대개 busy)을 따른다.
    const afterRead = this.recheck(body, epoch);
    if (afterRead !== null) return this.answer(body, epoch, refused(afterRead));
    if (readiness.kind === "refused") {
      log(`세션 입력 ${body.input_id}: 본체가 받지 않았다(${readiness.reason})`);
      return this.answer(body, epoch, refused("busy"));
    }
    const claim = { input_job_id: body.input_job_id, run_id: body.run_id, expires_at: body.expires_at, marker_digest: this.options.markerDigest };
    if (!(await store.commit((doc) => ({ doc: { ...doc, inputs: [...doc.inputs, claim] } })))) {
      // 영수증을 내지 않는다: 감독은 기다림 한도 뒤 새 전달로 다시 보낸다.
      log(`세션 입력 ${body.input_id}: 넣기 전 기록을 적지 못해 넣지 않는다`);
      return;
    }
    // 적는 await 뒤 넣기 직전에 다시 보고, 여기부터 send가 hc connect를 띄우기까지 await가 없다.
    const after = this.recheck(body, epoch);
    if (after !== null) return this.answer(body, epoch, refused(after), true);
    let sent: Phase<InsertOutcome>;
    try {
      sent = await this.capped(INSERT_WAIT_MS, stop, (signal) => insert.send({ ticket: readiness.ticket, text, signal }));
    } catch {
      sent = { kind: "ran", value: { kind: "unconfirmed", reason: "aborted" } };
    }
    if (sent.kind === "not_started") {
      log(`세션 입력 ${body.input_id}: 보내기 상한을 걸지 못해 보내지 않았다`);
      return this.answer(body, epoch, refused("busy"), true);
    }
    const outcome = sent.value;
    if (outcome.kind === "refused") {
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
