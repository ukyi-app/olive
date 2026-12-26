// session_start 처리(세션 실행기 쪽 2.3): 대조 → 접수 기록과 receipt_accepted → 같은 연결의 자격 값 → 본체 띄우기(BodyPort)
// → receipt_started 또는 report_session_broken.
//
// - 한 세대에 세션 실행은 하나다. 접수는 지금 세대의 표식·규칙 확인·인수·revision이 모두 맞고, 그 실행과 지금 세대에 정지가 없을 때만 한다.
//   맞지 않으면 영수증 없이 기록 한 줄만 남긴다(작업자 실행기의 verifyContext와 같은 태도).
// - 같은 요청 ID·같은 본문의 재수신은 앞서 낸 접수 영수증을 다시 보내고 두 번째로 띄우지 않는다.
// - 자격 값은 접수를 적은 그 연결에서, 접수한 실행의 값만 받는다. 접수 전에 온 값, 다른 실행·다른 연결의 값, 지문이 바이트와 맞지 않는
//   값은 0으로 채워 버린다. 값은 메모리에만 있고 저장소·로그에 쓰지 않는다. 띄우든 띄우지 않든 끝나면 0으로 채운다.
// - 처리는 지시 처리(handle)와 따로 돈다: 자격·본체를 기다리는 동안에도 같은 연결의 session_stop을 처리해야 한다.
// - 띄우지 못하면(자격 기다림 상한, 연결이 바뀜, 지문 틀림, 본체 실패·상한) report_session_broken(main_exited)을 내고 스스로 끝나지 않는다.
//   감독의 session_stop(session_broken)이 전체 재시작으로 정리한다(D-52).
// - 띄운 뒤의 깨짐(설계 2.6): 포트가 started와 함께 준 broken이 근거(watch.ts)로 풀리면 그 원인으로 report_session_broken을 낸다.
//   내지 않는 때: 정지·멈춤으로 끊었다(abort 뒤), 시작 영수증을 적지 못했다(시작 전, 감시를 걸지 않는다), 지금 세대에 정지가 적혔다(정지·교체 중),
//   그 실행에 깨짐 보고가 이미 있다(되풀이하지 않음). 정지·보고의 확인은 보고를 적는 commit 안에서 한다(사이에 적힌 정지를 놓치지 않는다).
//   보고는 outbox에 있어 ack가 올 때까지 연결마다 다시 보낸다(peer의 resendUnacked).
import { randomUUID } from "node:crypto";
import type { Bodies, Header } from "../contract/v1/index.ts";
import type { CredentialInbox } from "../executor/credential-inbox.ts";
import { credentialMatches } from "../executor/profile.ts";
import type { DecodedCredential } from "../transport/framing.ts";
import type { NewSessionEvent, SessionEvent, SessionRun, SessionStore } from "./store.ts";
import type { ToolReply } from "./tool-wire.ts";
import type { SweepResult } from "./sweep.ts";
import type { BodyBreak, BrokenCause } from "./watch.ts";

// 본체를 띄우는 포트. 제어 쪽 구현은 body-port.ts, 본체 쪽은 본체 init(src/body/)이다.
// launch는 자격 값을 본체에 넘기고 Claude가 첫 입력을 받을 수 있게 된 뒤(hc가 본 첫 idle) started로 풀린다. 값 배열의 소유는 부른 쪽에 남는다:
// 포트는 돌아오기 전에 쓸 것을 쓰고 참조를 남기지 않는다. 부른 쪽은 돌아온 뒤(또는 상한·중단 때) 그 배열을 0으로 채운다.
// failed의 reason은 이름만 싣는다(값·화면을 싣지 않는다). 이름마다 호출자의 다음 동작은 같고(report_session_broken(main_exited)) 로그에서 가른다.
export type BodyFailure =
  // 부른 쪽이 끊었다(정지·멈춤·상한).
  | "aborted"
  // 앞선 launch가 아직 돌거나 띄운 core가 살아 있다.
  | "busy"
  // 실행 폴더를 만들지 못했다.
  | "prepare_failed"
  // 프로세스를 띄우지 못했다.
  | "spawn_failed"
  // 자격 소켓을 듣거나 쓰지 못했다.
  | "socket_failed"
  // hc 중계 터미널을 띄우지 못했다(hc run이 0이 아닌 코드로 끝났거나 띄우지 못함).
  | "relay_failed"
  // 띄운 core가 started 전에 끝났다.
  | "child_exited"
  // 자격 소켓의 첫 상대가 본체 uid가 아니다.
  | "peer_mismatch"
  // 자격 소켓의 상대를 확인하지 못했다.
  | "peer_unverified"
  // 상대가 값을 다 받기 전에 닫았다.
  | "peer_closed";
// started의 broken: 띄운 본체가 깨지면 그 근거로, 포트가 스스로 거두면(stop) null로 풀린다. 없으면 깨짐을 감시하지 않는다.
export type BodyLaunch = { readonly kind: "started"; readonly broken?: Promise<BodyBreak | null> } | { readonly kind: "failed"; readonly reason: BodyFailure };
// 넣기 전 본체 상태 읽기의 결과(BodyInsert.read). ready의 ticket은 읽은 본체와 그 상태로 정한 보내기 조건을 담은 불투명한 값이라 send에만 넘긴다.
// refused는 아무것도 보내지 않았다: not_idle(working), blocked(로그인·승인·질문), error(본체의 오류 상태), status_unknown(보고 없음·모르는 낱말),
// status_unreadable(hc get 실패·읽지 못한 답), unavailable(띄운 본체가 없거나 읽는 중에 끊김: 상한·중단·본체 끝남).
declare const insertTicket: unique symbol;
export type InsertTicket = { readonly [insertTicket]: true };
// ready의 afterError: 본체의 오류 상태를 failedTurn 덕에 받았다.
export type InsertReadiness =
  | { readonly kind: "ready"; readonly ticket: InsertTicket; readonly afterError?: boolean }
  | { readonly kind: "refused"; readonly reason: "not_idle" | "blocked" | "error" | "status_unknown" | "status_unreadable" | "unavailable" };
// 입력 한 건을 보낸 결과(BodyInsert.send). refused는 넣지 않은 것이 확실하고, unconfirmed는 넣었는지 모른다. 이름은 로그에만 남기고 값(원문)을 싣지 않는다.
export type InsertOutcome =
  | { readonly kind: "inserted" }
  // not_idle: hc가 칠 때 상태가 if 조건과 달랐다(status_mismatch: idle을 읽은 뒤 done·working 등으로 바뀐 경우 포함). blocked: 본체가 막혔다.
  // unavailable: 읽은 본체가 지금 본체가 아니거나 끝났거나, 중단됐거나, hc가 넣지 않고 끝났다.
  | { readonly kind: "refused"; readonly reason: "not_idle" | "blocked" | "unavailable" }
  | { readonly kind: "unconfirmed"; readonly reason: "no_answer" | "bad_answer" | "hc_error" | "aborted" };
// 입력 넣기의 두 단계(src/session/input.ts가 부른다). read는 본체 상태를 읽어 기다리고, send는 그 결과로 요청을 동기로 띄운 뒤에야 답을 기다린다.
// 부른 쪽은 read를 넣기 전 기록보다 먼저 부르고, 기록 뒤의 넣기 직전 검사와 send를 await 없이 잇는다(사이에 await를 두면 검사가 낡는다).
export interface BodyInsert {
  // failedTurn: 마지막 턴이 오류로 끝난 것을 봤고 그 뒤 넣은 것이 없다. 이때만 오류 상태(error)를 받을 수 있는 것으로 본다. 오류 상태만으로는 도는
  // 턴이 없다고 할 수 없다. probe: 넣으려는 읽기가 아니라 상태만 본다(거절 로그를 남기지 않는다).
  read(input: { readonly signal: AbortSignal; readonly failedTurn?: boolean; readonly probe?: boolean }): Promise<InsertReadiness>;
  send(input: { readonly ticket: InsertTicket; readonly text: string; readonly signal: AbortSignal }): Promise<InsertOutcome>;
}
export interface BodyPort {
  launch(input: { readonly runId: string; readonly credential: Uint8Array; readonly signal: AbortSignal }): Promise<BodyLaunch>;
  // started인 본체에 글을 넣는다. 없으면 세션 입력을 받지 않는다(runtime.ts).
  readonly insert?: BodyInsert;
  // 띄운 것을 끝낸다. 실행기가 멈출 때 부른다(runtime.ts).
  stop?(): Promise<void>;
  // 앞 세대의 실행 폴더를 지운다(sweep.ts). 조립이 지금 세대에 접수한 실행이 없을 때 기동 중 한 번 부른다. 없으면 지우지 않는다.
  sweep?(): Promise<SweepResult>;
  // 도구 호출 처리기를 건다(runtime.ts가 기동 때 한 번). 포트는 started인 본체 동안 도구 소켓을 열어 호출을 이 처리기에 넘긴다. 없으면 도구 호출을 받지 않는다.
  attachTools?(handler: ToolHandler): void;
}

// 본체의 도구 호출 하나. signal은 연결기가 답 전에 닫으면 끊긴다.
export type ToolHandler = (name: string, args: Uint8Array, signal: AbortSignal) => Promise<ToolReply>;

export interface StartTiming {
  // 접수 영수증을 낸 뒤 자격 값을 기다리는 상한.
  readonly credentialWaitMs: number;
  // 본체 launch의 상한.
  readonly bodyStartWaitMs: number;
}

export interface SessionStarterOptions {
  readonly store: SessionStore;
  readonly markerDigest: string;
  readonly policyRevision: string;
  readonly profileRevision: string;
  readonly bodyPort: BodyPort;
  readonly credentials: CredentialInbox;
  readonly timing: StartTiming;
  readonly setTimer: (ms: number, fire: () => void) => () => void;
  readonly now: () => number;
  readonly log: (line: string) => void;
  // 지금 맞춘 연결의 번호(없으면 null).
  readonly epoch: () => number | null;
  // 사건을 봉해 감독에 싣는다(peer의 송신 한 자리). epoch가 있으면 그 연결이 지금 연결일 때만 싣는다.
  readonly send: (event: SessionEvent, epoch: number | null) => void;
}

// 접수하지 않은 이유. 모두 영수증 없이 기록 한 줄이다.
export type StartRefusal =
  | "request_conflict"
  | "run_known"
  | "stop_recorded"
  | "stopping"
  | "busy"
  | "marker_mismatch"
  | "rule_check_unknown"
  | "takeover_unknown"
  | "revision_mismatch"
  | "connection_changed"
  | "unsaved";

// 접수한 실행이 어떻게 끝났는가. started 밖은 aborted(정지·멈춤이 끊음)만 보고가 없다.
export type StartEnd =
  | "started"
  | "aborted"
  | "credential_timeout"
  | "credential_closed"
  | "credential_mismatch"
  | "body_failed"
  | "body_timeout";

interface Active {
  readonly runId: string;
  readonly epoch: number;
  readonly controller: AbortController;
  // 접수를 적었다. 이때부터 그 실행의 자격 값을 받는다.
  accepted: boolean;
  // 포트가 started와 함께 준 깨짐 감시.
  broken?: Promise<BodyBreak | null>;
}

type Wait<T> = { readonly kind: "done"; readonly value: T } | { readonly kind: "lapsed" } | { readonly kind: "aborted" };

export class SessionStarter {
  private active: Active | undefined;
  // 처리 중인 실행 하나의 끝. 시험이 기다린다.
  private work: Promise<StartEnd | null> = Promise.resolve(null);
  // 정지·멈춤으로 끊었다. 이 뒤의 깨짐은 보고하지 않는다(끝낸 쪽이 이쪽이다).
  private halted = false;
  // 띄운 뒤의 깨짐을 적은 끝. 시험이 기다린다.
  private watched: Promise<BodyBreak | null> = Promise.resolve(null);

  constructor(private readonly options: SessionStarterOptions) {}

  // 소켓이 맞춘 지금 연결에서 받은 자격 값 틀. 접수를 적은 실행의 값이 아니면 우편함에 넣지 않고 0으로 채워 버린다.
  readonly sink = {
    offer: (epoch: number, credential: DecodedCredential) => {
      const active = this.active;
      if (active === undefined || !active.accepted || active.runId !== credential.runId || active.epoch !== epoch) {
        credential.value.fill(0);
        return "discarded" as const;
      }
      return this.options.credentials.offer(epoch, credential);
    },
    dropEpoch: (epoch: number) => this.options.credentials.dropEpoch(epoch),
  };

  settled(): Promise<StartEnd | null> {
    return this.work;
  }

  // 접수부터 본체가 뜨기까지의 처리가 진행 중인가. 그동안 연결이 끊기면 그 실행이 깨질 수 있다: 자격을 기다리는 중이면 credential_closed로
  // 끝난다. 값을 받아 본체를 띄우는 중이면 우편함이 내준 배열은 0으로 채우지만 본체가 이미 받은 값은 거두지 않으므로 본체의 결과를 따른다
  // (떴으면 시작 영수증, 못 떴으면 깨짐 보고). 시작된 뒤의 실행은 연결을 넘어 이어지므로 들지 않는다.
  starting(): boolean {
    return this.active !== undefined;
  }

  // 정지·멈춤: 기다리던 자격·본체를 끊는다. 받아 둔 값은 우편함과 끝의 finally가 0으로 채운다.
  abort(): void {
    this.halted = true;
    this.active?.controller.abort();
  }

  // 띄운 뒤 깨짐을 보고 적었으면 그 근거, 적지 않았으면 null로 풀린다.
  brokenSettled(): Promise<BodyBreak | null> {
    return this.watched;
  }

  // 쥔 세션 실행(인사의 runs): 지금 세대에 접수했고 정지를 받지 않은 실행.
  held(): SessionRun[] {
    return this.options.store.runs().filter((run) => run.start?.marker_digest === this.options.markerDigest && run.stops.length === 0);
  }

  async handle(header: Header, body: Bodies["session_start"], epoch: number): Promise<void> {
    const { store, log } = this.options;
    const runId = body.run_id;
    const known = store.run(runId);
    if (known?.start != null && known.start.request_id === header.request_id) {
      if (known.start.digest !== header.body_digest) return this.refuse("request_conflict", header);
      const receipt = store.event(known.start.receipt_id);
      if (receipt !== undefined) this.options.send(receipt, epoch);
      log(`같은 session_start를 다시 받았다(요청 ${header.request_id}). 같은 접수 영수증을 다시 내고 다시 띄우지 않는다`);
      return;
    }
    const refusal = this.refusal(body, known, epoch);
    if (refusal !== null) return this.refuse(refusal, header);
    // 첫 await 전에 자리를 잡는다. 같은 때 온 다른 시작이 함께 지나가지 않는다.
    const active: Active = { runId, epoch, controller: new AbortController(), accepted: false };
    this.active = active;
    const receiptId = randomUUID();
    const event: NewSessionEvent = {
      id: receiptId,
      action: "receipt_accepted",
      run_id: runId,
      run_generation: header.run_generation,
      body: { receipt_id: receiptId, run_id: runId, instruction_request_id: header.request_id, instruction: "session_start" },
    };
    const start = {
      request_id: header.request_id,
      digest: header.body_digest,
      marker_digest: this.options.markerDigest,
      credential_digest: body.credential.digest,
      receipt_id: receiptId,
      started_receipt_id: null,
      broken_report_id: null,
    };
    // 함정: 앞서 줄에 선 정지가 위의 대조 뒤에 적힐 수 있다. 쓰는 차례가 온 때의 기록으로 다시 본다: 그 실행의 행이 이미 있으면 두 행이 되어
    // 다음 기동이 저장소를 store_corrupt로 거절하고, 지금 세대에 정지가 적혔으면 띄우지 않을 시작에 접수 영수증을 내게 된다.
    let late: StartRefusal | null = null;
    const saved = await store.commit((doc) => {
      late = this.stopRecorded(doc.runs, runId);
      if (late !== null) return "unchanged";
      return {
        doc: { ...doc, runs: [...doc.runs, { run_id: runId, run_generation: header.run_generation, stops: [], takeover_receipt_id: null, start }] },
        events: [event],
      };
    });
    if (!saved || late !== null) {
      this.active = undefined;
      return this.refuse(late ?? "unsaved", header);
    }
    active.accepted = true;
    const written = store.event(receiptId);
    if (written !== undefined) this.options.send(written, epoch);
    log(`session_start를 접수했다(요청 ${header.request_id})`);
    this.work = this.proceed(active, body.credential.digest)
      .then(
        (end) => this.finish(active, end),
        () => this.finish(active, "body_failed"),
      )
      .catch(() => null);
  }

  private refusal(body: Bodies["session_start"], known: SessionRun | undefined, epoch: number): StartRefusal | null {
    const { store, markerDigest } = this.options;
    if (known?.start != null) return "run_known";
    const recorded = this.stopRecorded(store.runs(), body.run_id);
    if (recorded !== null) return recorded;
    if (this.active !== undefined || this.held().length > 0) return "busy";
    if (body.generation_marker_digest !== markerDigest) return "marker_mismatch";
    const check = store.event(body.rule_check_id);
    if (check?.action !== "report_rule_check" || check.body.outcome !== "rule_present" || check.body.restarted_marker_digest !== markerDigest) {
      return "rule_check_unknown";
    }
    if (body.takeover_receipt_id !== null) {
      const takeover = store.event(body.takeover_receipt_id);
      if (takeover?.action !== "receipt_session_takeover" || takeover.body.new_generation_marker_digest !== markerDigest) return "takeover_unknown";
    }
    if (body.profile_revision !== this.options.profileRevision || body.policy_revision !== this.options.policyRevision) return "revision_mismatch";
    if (this.options.epoch() !== epoch) return "connection_changed";
    return null;
  }

  // 시작을 접수하지 않은 실행의 행이 있으면(정지를 받은 실행) stop_recorded, 다른 실행이라도 지금 세대에 정지가 적혔으면 stopping이다.
  private stopRecorded(runs: readonly SessionRun[], runId: string): "stop_recorded" | "stopping" | null {
    if (runs.some((run) => run.run_id === runId)) return "stop_recorded";
    return runs.some((run) => run.stops.some((stop) => stop.marker_digest === this.options.markerDigest)) ? "stopping" : null;
  }

  private refuse(refusal: StartRefusal, header: Header): void {
    this.options.log(`session_start를 접수하지 않는다(${refusal}, 요청 ${header.request_id})`);
  }

  // 띄우기 직전의 확인: 끊김(정지·멈춤), 그 실행·지금 세대의 정지.
  private blocked(active: Active): boolean {
    if (active.controller.signal.aborted) return true;
    const { store, markerDigest } = this.options;
    return store.runs().some((run) => run.stops.some((stop) => run.run_id === active.runId || stop.marker_digest === markerDigest));
  }

  private async proceed(active: Active, digest: string): Promise<StartEnd> {
    const { credentials, timing, bodyPort } = this.options;
    let value: Uint8Array | null = null;
    try {
      // 접수를 적는 사이 연결이 바뀌었으면 그 실행의 값은 받지 않는다(감독은 접수 영수증이 온 연결로 값을 보낸다).
      if (this.options.epoch() !== active.epoch) return "credential_closed";
      const got = await this.bounded(timing.credentialWaitMs, active, (signal) => credentials.take(active.runId, digest, signal));
      if (got.kind === "aborted") return "aborted";
      if (got.kind === "lapsed") return "credential_timeout";
      value = got.value;
      if (value === null) return active.controller.signal.aborted ? "aborted" : "credential_closed";
      if (!credentialMatches(value, digest)) return "credential_mismatch";
      if (this.blocked(active)) return "aborted";
      const credential = value;
      const launched = await this.bounded(timing.bodyStartWaitMs, active, (signal) => bodyPort.launch({ runId: active.runId, credential, signal }));
      if (launched.kind === "aborted") return "aborted";
      if (launched.kind === "lapsed") return "body_timeout";
      if (launched.value.kind === "failed") {
        this.options.log(`본체를 띄우지 못했다(${launched.value.reason})`);
        return "body_failed";
      }
      if (launched.value.broken !== undefined) active.broken = launched.value.broken;
      return this.blocked(active) ? "aborted" : "started";
    } finally {
      value?.fill(0);
      try {
        credentials.forget(active.runId);
      } catch {
        // 우편함의 실패가 끝을 막지 않는다
      }
    }
  }

  // 상한과 실행의 끊김 안에서 기다린다. 상한·끊김이면 그 기다림에 넘긴 신호를 끊는다.
  // 함정: 다 된 기다림의 신호는 끊지 않는다. 우편함은 take의 신호가 끊기면 내준 값을 0으로 채운다(아직 대조하기 전의 값이다).
  private async bounded<T>(ms: number, active: Active, work: (signal: AbortSignal) => Promise<T>): Promise<Wait<T>> {
    const inner = new AbortController();
    const parent = active.controller.signal;
    let cancel: () => void = () => {};
    let onAbort: () => void = () => {};
    const stopped = new Promise<Wait<T>>((resolve) => {
      onAbort = () => resolve({ kind: "aborted" });
      parent.addEventListener("abort", onAbort, { once: true });
      cancel = this.options.setTimer(ms, () => resolve({ kind: "lapsed" }));
    });
    let outcome: Wait<T> = { kind: "aborted" };
    try {
      if (parent.aborted) return outcome;
      outcome = await Promise.race([work(inner.signal).then((value) => ({ kind: "done" as const, value })), stopped]);
      return outcome;
    } finally {
      if (outcome.kind !== "done") inner.abort();
      cancel();
      parent.removeEventListener("abort", onAbort);
    }
  }

  // 끝을 적고 보낸다. started면 receipt_started, 그 밖(aborted 빼고)은 report_session_broken(main_exited)이다.
  private async finish(active: Active, end: StartEnd): Promise<StartEnd> {
    if (this.active === active) this.active = undefined;
    const { store, log } = this.options;
    const run = store.run(active.runId);
    if (end === "aborted" || run?.start == null) {
      log(`세션 실행 ${active.runId}의 띄우기를 멈췄다(${end})`);
      return end;
    }
    const saved = (await this.record(active.runId, end === "started" ? { kind: "started" } : { kind: "broken", cause: "main_exited" })) === "saved";
    log(`세션 실행 ${active.runId}: ${end === "started" ? "본체가 떴다" : `띄우지 못했다(${end})`}${saved ? "" : ", 기록을 적지 못했다"}`);
    const broken = active.broken;
    if (end === "started" && saved && broken !== undefined) {
      this.watched = broken.then((found) => (found === null ? null : this.reportBroken(active.runId, found))).catch(() => null);
    }
    return end;
  }

  // 띄운 뒤 본 깨짐 하나를 보고한다. 적었으면 그 근거, 내지 않았거나 적지 못했으면 null이다.
  private async reportBroken(runId: string, found: BodyBreak): Promise<BodyBreak | null> {
    const { log } = this.options;
    if (this.halted) {
      log(`세션 실행 ${runId}의 깨짐(${found.reason})을 보고하지 않는다(멈추는 중)`);
      return null;
    }
    const outcome = await this.record(runId, { kind: "broken", cause: found.cause, afterStart: true });
    log(
      outcome === "saved"
        ? `세션 실행 ${runId}이 깨졌다(${found.cause}, 근거 ${found.reason}). report_session_broken을 낸다`
        : outcome === "skipped"
          ? `세션 실행 ${runId}의 깨짐(${found.reason})을 보고하지 않는다(정지를 받았거나 이미 보고했다)`
          : `세션 실행 ${runId}의 깨짐(${found.reason})을 적지 못했다`,
    );
    return outcome === "saved" ? found : null;
  }

  // 다음 말을 받을 수 없게 된 세션을 끝내고 새로 열게 한다(input.ts가 failed-turns.ts의 간격 안에서만 부른다). 감독은 깨짐 보고에 정지로 답하고
  // 그 정지가 파드 전체를 다시 띄운 뒤 새 session_start와 새로 읽은 자격이 온다. 계약 v1의 원인 이름에 이 까닭이 없어 본체가 더는 답하지 못한다는
  // 뜻에 가장 가까운 main_exited를 쓰고 로그의 근거(turn_failed)로 가른다. 보고를 적었으면 true다.
  async reopen(runId: string): Promise<boolean> {
    return (await this.reportBroken(runId, { cause: "main_exited", reason: "turn_failed" })) !== null;
  }

  // 앞 프로세스나 앞 세대가 정지 없이 남긴 실행을 깨짐으로 적는다. 기동 때 감독에 붙기 전에 한 번 부른다(runtime.ts).
  // 대상은 정지·인수·깨짐 보고가 없는 실행이고, 접수한 세대와 시작 영수증으로 가른다.
  // - 지금 세대에 접수만 됨 → main_exited. 표식이 같으니 제어 컨테이너만 다시 떴고, 그 띄우기는 앞 프로세스와 함께 끊겼다(core·중계
  //   터미널은 그 프로세스의 자식이다). 한 세대에 띄우기는 한 번이라(busy) 다시 띄우지 않는다.
  // - 지금 세대에 시작됨 → relay_lost. 같은 까닭으로 core와 중계 터미널이 끝나 본체의 중계가 끊겼다(설계 2.6의 중계 끊김).
  // - 앞 세대에 시작됨 → main_exited. 표식이 바뀌었으니 파드 전체가 다시 떴고 본체도 끝났다. 인사는 지금 세대의 실행만 싣고 감독은 인사에
  //   없는 실행을 running으로 둔 채 기다리므로, 이 보고가 없으면 하루 교체나 감독 재시작까지 새 세션이 열리지 않는다.
  // - 앞 세대에 접수만 됨 → 보고하지 않는다. 감독이 발행 + 211초에 정지를 내고 다음 세대가 인수한다.
  // 감독의 session_stop(session_broken)이 전체 재시작으로 정리한다(D-52).
  // 적은 보고의 수를 돌려준다. 적지 못하면 null이다(부른 쪽은 저장소 장애로 끝난다). 보내기는 연결 뒤 재전송이 맡는다.
  async recover(): Promise<number | null> {
    const { store, markerDigest, log } = this.options;
    let reported = 0;
    for (const run of store.runs()) {
      if (run.start === null || run.start.broken_report_id !== null || run.stops.length > 0 || run.takeover_receipt_id !== null) continue;
      const here = run.start.marker_digest === markerDigest;
      const started = run.start.started_receipt_id !== null;
      if (!here && !started) continue;
      const cause: BrokenCause = here && started ? "relay_lost" : "main_exited";
      if ((await this.record(run.run_id, { kind: "broken", cause })) !== "saved") return null;
      reported += 1;
      log(`${here ? "" : "앞 세대에 "}${started ? "시작된" : "접수만 된"} 세션 실행 ${run.run_id}을 깨짐(${cause})으로 보고한다(${here ? "제어가" : "파드 전체가"} 다시 떴다)`);
    }
    return reported;
  }

  // 시작 영수증 또는 깨짐 보고를 실행 기록과 한 commit으로 적고, 적었으면 보낸다. 적지 못하면 unsaved다.
  // 깨짐 보고의 표식은 그 실행을 접수한 세대의 것이다: 앞 세대의 실행을 지금 표식으로 내면 계약이 묶는 세대와 어긋난다.
  // afterStart면 그 commit 안에서 깨짐 보고와 지금 세대의 정지가 없을 때만 적고, 아니면 아무것도 적지 않고 skipped다.
  // 시작 전에는 부르지 않는다: 감시는 시작 영수증을 적은 뒤에만 건다(finish).
  private async record(runId: string, kind: { readonly kind: "started" } | { readonly kind: "broken"; readonly cause: BrokenCause; readonly afterStart?: boolean }): Promise<"saved" | "skipped" | "unsaved"> {
    const { store, now, markerDigest } = this.options;
    const run = store.run(runId);
    if (run?.start == null) return "unsaved";
    const id = randomUUID();
    const event: NewSessionEvent =
      kind.kind === "started"
        ? {
            id,
            action: "receipt_started",
            run_id: runId,
            run_generation: run.run_generation,
            body: { receipt_id: id, run_id: runId, instruction_request_id: run.start.request_id, started_at: now() },
          }
        : {
            id,
            action: "report_session_broken",
            run_id: runId,
            run_generation: run.run_generation,
            body: { report_id: id, run_id: runId, cause: kind.cause, generation_marker_digest: run.start.marker_digest, observed_at: now() },
          };
    const field = kind.kind === "started" ? "started_receipt_id" : "broken_report_id";
    const guarded = kind.kind === "broken" && kind.afterStart === true;
    let skipped = false;
    const saved = await store.commit((doc) => {
      const at = doc.runs.find((r) => r.run_id === runId);
      if (guarded) {
        // 그 실행의 정지도 받은 세대(지금 세대)의 표식으로 적히므로 세대의 정지 확인이 그것까지 덮는다.
        const live = at?.start != null && at.start.broken_report_id === null && !doc.runs.some((r) => r.stops.some((stop) => stop.marker_digest === markerDigest));
        if (!live) {
          skipped = true;
          return { doc };
        }
      }
      return {
        doc: { ...doc, runs: doc.runs.map((r) => (r.run_id === runId && r.start !== null ? { ...r, start: { ...r.start, [field]: id } } : r)) },
        events: [event],
      };
    });
    if (!saved) return "unsaved";
    if (skipped) return "skipped";
    const written = store.event(id);
    if (written !== undefined) this.options.send(written, null);
    return "saved";
  }
}
