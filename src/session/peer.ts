// 세션 실행기의 연결 맞은편(LinkPeer). 맞춤·인사·재전송의 차례는 작업자 실행기와 같은 ExecutorLink(src/executor/link.ts)가 정한다.
//
// - 이름은 executor/session/<인스턴스>/<저장소 ID>다. 저장소 ID는 저장소가 처음 열릴 때 정해진다.
// - session_stop: 받은 정지를 저장소에 적고(실행 기록 + 접수 영수증 receipt_accepted를 한 commit으로) 영수증을 보낸 뒤 전체 재시작(94)을 부른다.
//   다음 세대가 그 실행의 인수 영수증을 낸다(src/session/generation.ts). 이 저장소가 모르는 실행이어도 같다(I7).
//   같은 요청 ID·같은 본문 digest의 정지가 다시 오면 앞서 낸 접수 영수증을 다시 보내고 재시작을 더 부르지 않는다.
//   같은 요청 ID에 다른 본문이거나, 적을 때 그 실행의 행이 다른 실행 세대면 영수증 없이 기록 한 줄만 남긴다. 실행 하나에 재시작을 부르는 것은 그 실행의 첫 정지뿐이다.
// - ack: 그 id의 사건을 다시 보내지 않게 표시한다. 기다리던 보고(rule_missing)가 확인되면 onAcked로 알린다.
// - 턴의 끝(turnEnded): 감독이 계정 상태를 짐작하는 신호라 메모리에만 두고, 받음 확인이 올 때까지 연결마다 다시 보낸다. 저장소에 적으면 그
//   쓰기가 영수증과 정지의 쓰기를 늦추고, 어긋난 파일 하나가 재연결마다 거절된다. 프로세스가 끝나면 보내지 못한 것은 잃는다.
//   보내는 곳은 sendTurnEnds 하나이고 mayReport가 참일 때만 보낸다: 감독이 이 보고를 적다 장부가 고장 나면 뒤에 온 답 글을 등록하지 못한다.
// - session_start: 본체 포트(options.start)가 있으면 SessionStarter(src/session/start.ts)가 처리한다. 없으면 기록 한 줄만 남긴다.
//   인사의 runs는 지금 세대에 접수하고 정지를 받지 않은 실행이다(본체가 떴으면 running, 그 전이면 preparing).
// - 다른 지시는 기록 한 줄만 남기고 처리하지 않는다(run_renew·status_query는 뒤 조각).
// - 세션 입출력 판(olive-control/v3)의 봉투는 link를 거치지 않고 src/session/input.ts가 받는다(runtime.ts가 가른다). 그 영수증
//   receipt_input도 저장소의 같은 outbox에 있고, 여기서 그 판의 봉투로 봉해 같은 자리(emit)로 싣는다.
// - 정지 세대를 올리는 지시(비상 정지의 session_stop)를 받으면 세대를 먼저 적는다. 그 세대를 적지 못하면 그 연결을 닫되 정지는 계속 처리한다.
import { randomBytes, randomUUID, type KeyObject } from "node:crypto";
import {
  type Action,
  type Bodies,
  type Envelope,
  executorName,
  limits,
  type PendingStopSync,
  sealEnvelope,
  type Verified,
  type VerifyContext,
} from "../contract/v1/index.ts";
import { type Bodies as IoBodies, sealSessionEnvelope } from "../contract/session-io/index.ts";
import type { LinkPeer } from "../executor/link.ts";
import type { Outlet } from "../executor/worker.ts";
import { SessionStarter, type SessionStarterOptions } from "./start.ts";
import { type NewSessionEvent, type SessionEvent, type SessionRun, type SessionStore, UUID } from "./store.ts";
import type { StopFailure } from "./turn-report.ts";

// 확인받지 못한 턴의 끝을 쥐는 상한. 넘치면 가장 오래된 것을 버린다.
export const TURN_ENDS_MAX = 64;
export const TURN_END_DROPPED = "감독이 확인하지 않은 턴의 끝 보고가 상한을 넘어 가장 오래된 것을 버렸다";

export interface SessionPeerOptions {
  readonly instance: string;
  readonly policyRevision: string;
  readonly profileRevision: string;
  readonly store: SessionStore;
  // 지금 세대 표식의 digest. 받은 정지에 그 세대를 적는다.
  readonly markerDigest: string;
  readonly signingKey: KeyObject;
  readonly supervisorKey: KeyObject;
  readonly now: () => number;
  // 판정 근거를 남기는 한 줄. 값(자격, 본문)은 넘기지 않는다.
  readonly log: (line: string) => void;
  // 받은 정지를 적은 뒤 파드 전체 재시작을 부른다(조립이 94로 끝난다).
  readonly onRestart: (reason: string) => void;
  // 받음 확인이 온 사건 ID들(저장소에 표시한 뒤).
  readonly onAcked?: (ids: readonly string[]) => void;
  // 턴의 끝을 지금 보내도 되는가. 없으면 늘 된다.
  readonly mayReport?: () => boolean;
  // session_start를 처리할 재료. 없으면 session_start는 기록 한 줄만 남긴다.
  readonly start?: Pick<SessionStarterOptions, "bodyPort" | "credentials" | "timing" | "setTimer">;
}

const NO_OUTLET: Outlet = { epoch: () => null, send: () => {}, drop: () => {}, dropCurrent: () => {} };

// 검증 전 봉투에서 session_stop의 실행 ID와 머리의 실행 세대를 꺼낸다. 서명 전의 값이라 판단에 쓰지 않는다:
// verifyEnvelope가 서명·본문 digest를 확인한 뒤에만 runGeneration을 부르므로, 그때 이 값은 서명된 값과 같다.
function stopHint(raw: unknown): { runId: string; generation: number } | null {
  const envelope = raw as { header?: { action?: unknown; run_generation?: unknown }; body?: { run_id?: unknown } } | null;
  const generation = envelope?.header?.run_generation;
  const runId = envelope?.body?.run_id;
  if (envelope?.header?.action !== "session_stop" || typeof runId !== "string" || !Number.isSafeInteger(generation) || (generation as number) < 1) return null;
  return { runId, generation: generation as number };
}

export class SessionPeer implements LinkPeer {
  readonly name: string;
  readonly starter: SessionStarter | null;
  private outlet: Outlet = NO_OUTLET;
  private incoming: unknown = undefined;
  // 정지는 하나씩 처리한다: 같은 요청의 두 봉투가 겹쳐 와도 영수증을 하나만 만든다.
  private stops: Promise<void> = Promise.resolve();
  // sent는 마지막으로 보낸 연결이다.
  private turnEnds: { readonly body: Bodies["report_hook_event"]; readonly generation: number; sent: number | null }[] = [];
  // 새로 뜬 실행기는 앞의 끝을 모르므로 실패로 두고 첫 성공을 한 번 보낸다: 풀린 계정이 잠긴 채로 남는 쪽보다 낫다.
  private lastTurnFailed = true;

  constructor(private readonly options: SessionPeerOptions) {
    this.name = executorName("session", options.instance, options.store.storageId);
    // nonce 기록의 로컬 장애: 거절된 봉투가 무엇이었는지 모르므로 그 연결을 닫는다(맞춤 중인 연결 포함).
    options.store.base.onNonceFault(() => this.outlet.dropCurrent());
    const start = options.start;
    this.starter =
      start === undefined
        ? null
        : new SessionStarter({
            ...start,
            store: options.store,
            markerDigest: options.markerDigest,
            policyRevision: options.policyRevision,
            profileRevision: options.profileRevision,
            now: options.now,
            log: options.log,
            epoch: () => this.outlet.epoch(),
            send: (event, epoch) => this.emit(this.sealEvent(event), epoch),
          });
  }

  attach(outlet: Outlet): void {
    this.outlet = outlet;
  }

  // 조립이 받은 봉투를 link에 넘기기 직전에 부른다. link는 같은 동기 구간에서 verifyContext를 부른다(link.ts의 Connection.receive).
  expect(raw: unknown): void {
    this.incoming = raw;
  }

  syncRequest(challenge: string): Envelope {
    return this.seal("stop_sync_request", { challenge }, 0);
  }

  verifyContext(pending: PendingStopSync | null): VerifyContext {
    const { store, supervisorKey } = this.options;
    const hint = stopHint(this.incoming);
    this.incoming = undefined;
    return {
      now: this.options.now(),
      expectedRecipient: this.name,
      publicKeyFor: (sender) => (sender === "supervisor" ? supervisorKey : undefined),
      stopGeneration: store.base.stopGeneration(),
      stopSyncChallenge: pending,
      // 아는 실행은 접수했거나 정지를 받은 실행이다. 모르는 실행의 session_stop은 그 봉투의 세대로 받는다(I7: 모르는 실행도 정지 뒤 인수한다).
      // 다른 지시의 모르는 실행은 그대로 unknown_run이다.
      runGeneration: (runId) => store.runGeneration(runId) ?? (hint?.runId === runId ? hint.generation : undefined),
      nonces: store.base,
    };
  }

  async syncTo(generation: number): Promise<boolean> {
    const { base } = this.options.store;
    const { saved } = await base.adoptStopGeneration(generation);
    return saved && base.stopGeneration() === generation && base.durableStopGeneration() === generation;
  }

  // 세대 저장이 멈췄다. 맞춤을 다시 하는 것은 새 연결이고 저장소가 쓰기를 차례로 하므로 여기서 따로 막을 것이 없다.
  adoptionStalled(): void {
    this.options.log("맞춤의 정지 세대 저장이 상한 안에 끝나지 않았다");
  }

  helloWithheld(): boolean {
    return this.options.store.base.ledgerHeld();
  }

  // 쥔 실행은 지금 세대에 접수하고 정지를 받지 않은 세션 실행이다. 정지를 받은 실행은 쥔 실행이 아니다(다음 세대의 인수가 그 출구다).
  hello(): Envelope {
    const runs = (this.starter?.held() ?? []).map((run) => ({
      run_id: run.run_id,
      state: run.start!.started_receipt_id === null ? ("preparing" as const) : ("running" as const),
      run_generation: run.run_generation,
      last_receipt_id: run.start!.started_receipt_id ?? run.start!.receipt_id,
    }));
    return this.seal(
      "hello",
      {
        profile_revision: this.options.profileRevision,
        policy_revision: this.options.policyRevision,
        runs,
        unacked_ids: [...this.options.store.unacked().map((event) => event.id), ...this.turnEnds.map(({ body }) => body.report_id)].slice(0, limits.ACK_MAX_IDS),
      },
      0,
    );
  }

  resendUnacked(): void {
    for (const event of this.options.store.unacked()) this.emit(this.sealEvent(event), null);
    this.sendTurnEnds();
  }

  // 지금 연결에 아직 보내지 않은 턴의 끝을 보낸다. mayReport가 거짓이면 두고, 참이 될 수 있는 때마다 조립이 다시 부른다.
  sendTurnEnds(): void {
    const epoch = this.outlet.epoch();
    if (epoch === null || this.options.mayReport?.() === false) return;
    for (const end of this.turnEnds) {
      if (end.sent === epoch) continue;
      end.sent = epoch;
      this.emit(this.seal("report_hook_event", end.body, end.generation), epoch);
    }
  }

  // 끝난 턴 하나를 감독에 보낼 것으로 쥔다(보내기는 sendTurnEnds). 실패(error)는 늘, 성공(null)은 앞의 끝이 실패일 때만 쥔다.
  // 계약의 두 식별자는 비울 수 없는 UUID다. 세션 실행기는 감독의 세션 ID도 Claude Code의 세션 ID도 받지 않으므로, 세션마다 하나인 실행 ID를
  // session_id에 싣는다. 턴의 식별자를 모르거나 UUID가 아니면 보고 자신의 ID를 prompt_id에 실어 어느 턴도 가리키지 않게 한다.
  turnEnded(runId: string, turn: string | null, error: StopFailure | null): void {
    const generation = this.options.store.runGeneration(runId);
    if (generation === undefined || (error === null && !this.lastTurnFailed)) return;
    const id = randomUUID();
    const body: Bodies["report_hook_event"] = {
      report_id: id,
      run_id: runId,
      session_id: runId,
      prompt_id: turn !== null && UUID.test(turn) ? turn : id,
      event: error === null ? "Stop" : "StopFailure",
      error,
      observed_at: this.options.now(),
    };
    // 봉하기가 계약의 꼴을 본다. 틀리면 여기서 던져, 재연결마다 봉하지 못할 보고를 쥐지 않는다.
    this.seal("report_hook_event", body, generation);
    this.lastTurnFailed = error !== null;
    this.turnEnds.push({ body, generation, sent: null });
    if (this.turnEnds.length <= TURN_ENDS_MAX) return;
    this.turnEnds.shift();
    this.options.log(TURN_END_DROPPED);
  }

  async handle(verified: Verified, epoch: number): Promise<void> {
    if (this.outlet.epoch() !== epoch) return;
    if (verified.adoptedStopGeneration !== null && verified.action !== "stop_sync_reply") {
      const { saved } = await this.options.store.base.adoptStopGeneration(verified.adoptedStopGeneration);
      if (!saved) this.outlet.drop(epoch);
    }
    if (verified.action === "session_stop") {
      const run = (this.stops = this.stops.then(() => this.stop(verified as Verified & { action: "session_stop" }, epoch)));
      return run;
    }
    if (verified.action === "ack") {
      const ids = verified.body.ids;
      this.turnEnds = this.turnEnds.filter(({ body }) => !ids.includes(body.report_id));
      // 저장소에 없는 id뿐이면 쓰지 않는다: 이 처리가 저장소의 쓰기를 기다리는 동안 같은 연결의 다음 지시(정지 포함)가 기다린다.
      if (ids.every((id) => this.options.store.event(id) === undefined)) return;
      await this.options.store.ack(ids);
      this.options.onAcked?.(ids);
      return;
    }
    if (verified.action === "session_start" && this.starter !== null) return this.starter.handle(verified.header, verified.body, epoch);
    this.options.log(`지시를 받았고 처리하지 않는다(${verified.action}, 요청 ${verified.header.request_id})`);
  }

  // 적지 못하면 던진다: 조립이 지시 처리의 거절로 보고 89로 끝난다(정지를 적지 못한 채 재시작하면 다음 세대가 인수할 근거가 없다).
  private async stop(verified: Verified & { action: "session_stop" }, epoch: number): Promise<void> {
    const { store, markerDigest } = this.options;
    const runId = verified.body.run_id;
    const requestId = verified.header.request_id;
    const digest = verified.header.body_digest;
    const seen = store.run(runId)?.stops.find((stop) => stop.request_id === requestId);
    if (seen !== undefined) {
      if (seen.digest !== digest) {
        this.options.log(`같은 요청 ID에 다른 본문의 session_stop을 받았다(요청 ${requestId}). 영수증을 내지 않는다`);
        return;
      }
      const receipt = store.event(seen.receipt_id);
      if (receipt !== undefined) this.emit(this.sealEvent(receipt), epoch);
      this.options.log(`같은 session_stop을 다시 받았다(요청 ${requestId}). 같은 접수 영수증을 다시 내고 재시작을 더 부르지 않는다`);
      return;
    }
    const receiptId = randomUUID();
    const stop = { request_id: requestId, digest, reason: verified.body.reason, receipt_id: receiptId, marker_digest: markerDigest };
    // 함정: 행을 더할지는 쓰는 차례가 온 때의 기록으로 정한다. 위에서 읽은 뒤에도 앞서 줄에 선 시작이 같은 실행의 행을 더할 수 있고,
    // 같은 실행 ID가 두 행이면 다음 기동이 저장소를 store_corrupt로 거절한다.
    // 그 행의 실행 세대가 이 정지의 것과 다르면 적지 않는다: 정지를 검증할 때 행이 없어 지나갔을 뿐, 계약 검증의 run_generation_mismatch다
    // (test/session/start.test.ts "저장의 겹침"이 같은 정지를 verifyEnvelope에 다시 넣어 대조한다).
    const generation = verified.header.run_generation;
    let before: SessionRun | undefined;
    let mismatched = false;
    const saved = await store.commit((doc) => {
      before = doc.runs.find((run) => run.run_id === runId);
      mismatched = before !== undefined && before.run_generation !== generation;
      if (mismatched) return "unchanged";
      const event: NewSessionEvent = {
        id: receiptId,
        action: "receipt_accepted",
        run_id: runId,
        run_generation: generation,
        body: { receipt_id: receiptId, run_id: runId, instruction_request_id: requestId, instruction: "session_stop" },
      };
      const runs =
        before === undefined
          ? [...doc.runs, { run_id: runId, run_generation: generation, stops: [stop], takeover_receipt_id: null, start: null }]
          : doc.runs.map((run) => (run.run_id === runId ? { ...run, stops: [...run.stops, stop] } : run));
      return { doc: { ...doc, runs }, events: [event] };
    });
    if (!saved) throw new Error("session_stop_unsaved");
    if (mismatched) {
      this.options.log(`session_stop을 접수하지 않는다(run_generation_mismatch, 요청 ${requestId})`);
      return;
    }
    const written = store.event(receiptId);
    if (written !== undefined) this.emit(this.sealEvent(written), epoch);
    this.options.log(`session_stop을 적었다(${verified.body.reason}, 요청 ${requestId}, ${before === undefined ? "모르던 실행" : "아는 실행"})`);
    if ((before?.stops.length ?? 0) === 0) {
      this.starter?.abort();
      this.options.onRestart("session_stop");
    }
  }

  // 감독에 싣는 한 자리. epoch가 있으면 그 연결이 지금 연결일 때만 싣는다(앞 연결에서 받은 지시의 영수증을 새 연결에 싣지 않는다, 다음 연결은 재전송이 맡는다).
  private emit(envelope: Envelope, epoch: number | null): void {
    if (epoch === null || this.outlet.epoch() === epoch) this.outlet.send(envelope);
  }

  // 저장소에 적은 사건 하나를 싣는다(input.ts의 영수증). epoch는 emit과 같다.
  deliver(event: SessionEvent, epoch: number | null): void {
    this.emit(this.sealEvent(event), epoch);
  }

  // 저장소에 적지 않는 세션 입출력 판의 봉투 하나를 싣는다(tools.ts의 tool_call). epoch는 emit과 같다.
  deliverIo(action: "tool_call", body: IoBodies["tool_call"], runGeneration: number, epoch: number): void {
    this.emit(this.sealIo(action, body, runGeneration), epoch);
  }

  // 지금 맞춘 연결의 번호(없으면 null).
  epoch(): number | null {
    return this.outlet.epoch();
  }

  // 판이 다른 봉투도 모양은 같다(머리·서명·본문). 연결은 판과 무관하게 봉투를 정규 직렬화해 싣는다.
  private sealEvent(event: SessionEvent): Envelope {
    if (event.action === "receipt_input") return this.sealIo("receipt_input", event.body as unknown as IoBodies["receipt_input"], event.run_generation);
    return this.seal(event.action, event.body as Bodies[typeof event.action], event.run_generation);
  }

  // 세션 입출력 판의 봉투(실행기가 보내는 둘: receipt_input, tool_call). tool_call은 저장소에 적지 않고 이 봉투만 싣는다(tools.ts).
  sealIo<A extends "receipt_input" | "tool_call">(action: A, body: IoBodies[A], runGeneration: number): Envelope {
    return sealSessionEnvelope(
      {
        sender: this.name,
        recipient: "supervisor",
        action,
        request_id: randomUUID(),
        stop_generation: this.options.store.base.stopGeneration() ?? 0,
        run_generation: runGeneration,
        issued_at: this.options.now(),
        nonce: randomBytes(16).toString("hex"),
        body,
      },
      this.options.signingKey,
    ) as unknown as Envelope;
  }

  private seal<A extends Action>(action: A, body: Bodies[A], runGeneration: number): Envelope {
    return sealEnvelope(
      {
        sender: this.name,
        recipient: "supervisor",
        action,
        request_id: randomUUID(),
        stop_generation: action === "stop_sync_request" ? 0 : (this.options.store.base.stopGeneration() ?? 0),
        run_generation: runGeneration,
        issued_at: this.options.now(),
        nonce: randomBytes(16).toString("hex"),
        body,
      },
      this.options.signingKey,
    );
  }
}
