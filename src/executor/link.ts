// 감독과의 연결 하나의 수명. 실제 소켓·TLS·바이트 틀은 socket.ts가 맡고, 여기는 연결이 열리고 닫히는 순서만 다룬다.
//
//   연결이 열린다 → 새 challenge(암호학적 난수 16바이트)로 stop_sync_request를 한 번 싣는다(hello보다 먼저)
//   → 이 연결의 challenge를 담은 stop_sync_reply를 받는다 → 세대를 저장소에 적는다 → hello → 받음 확인 못 받은 영수증을 다시 보낸다
//
// - 기다리는 challenge는 요청을 실은 실제 시각(sentAt)과 함께 둔다. 기한(STOP_SYNC_WAIT_MS)이 되거나, 연결이 끝나거나,
//   맞춤이 성공하면 버린다. 기한이 지나면 그 연결을 닫는다. 다시 맞추는 것은 새 연결에서다.
// - 맞춤 전에는 맞춤 답 밖의 메시지를 검증하지도 처리하지도 않는다(nonce도 쓰지 않는다). 같은 연결의 두 번째 맞춤 답도 처리하지 않는다.
// - 맞춤 전이거나 연결이 없으면 live()가 false다. 실행기는 그때 새 실행을 띄우지 않고 자격을 받지 않는다.
// - 맞춤 성공·hello는 시작이나 자격의 근거가 아니다. 시작은 따로 서명된 task_start로만 열린다.
// - 새 연결이 열리면 앞 연결은 끝난다. 앞 연결에서 늦게 끝난 검증·저장의 결과는 버린다.
//   맞춘 연결마다 다른 수(epoch)를 실행기에 넘겨, 앞 연결에서 받은 지시의 효과가 새 연결 위에서 나지 않게 한다(worker.ts).
// - 한 challenge에는 유효한 답 하나만 쓴다. 검증에서 돌아온 답이 대기값을 차지하고(adopting), 세대를 적는 동안은 다른 답과
//   일반 지시를 처리하지 않는다. 검증에서 돌아온 시점에도 대기값·연결·기한을 다시 보고, 경과는 0 이상 25초 미만이어야 한다.
// - 대기값을 차지한 뒤의 만료는 따로 잰다. 세대 저장이 상한 안에 끝나지 않으면 연결을 닫고 저장 장애로 드러내며, 상한을 넘겨 끝난 저장은
//   그 완료 시점에 tick과 무관하게 닫는다(늦은 완료는 연결을 열지 못한다).
// - 맞춘 세대는 같은 값이어도 파일에 적힌 뒤에만 연결을 연다(앞서 저장에 실패해 메모리만 올라간 세대를 여기서 디스크에 맞춘다).
// - 맞춘 연결에서 서명이 맞는 세대 불일치가 오면 연결을 닫는다. 다시 맞추는 것은 새 연결에서다.
// - 장부 전체를 설명할 수 없거나 지금의 점유·보류가 hello의 상한을 넘으면 세대만 적고 hello 없이 닫는다. 완전한 목록인 것처럼 인사하지 않는다.
import { randomBytes } from "node:crypto";
import { type Envelope, limits, type PendingStopSync, type Verified, type VerifyContext, verifyEnvelope } from "../contract/v1/index.ts";
import type { Outlet } from "./worker.ts";

// 제때 받은 맞춤 답의 세대 저장을 기다리는 로컬 상한. 답을 받는 경계(25초)와는 다른 운영 값이다.
const ADOPT_WAIT_MS = limits.STOP_SYNC_WAIT_MS;

// 연결 하나의 보내기와 닫기. 실제 구현(mTLS 위의 바이트 틀)은 socket.ts의 Wire다.
export interface Transport {
  send(envelope: Envelope): void;
  // 봉투가 아닌 틀 하나를 그대로 싣는다. 결과 묶음을 나르는 실행기만 부른다.
  sendValue?(frame: Uint8Array): void;
  // 실었지만 아직 나가지 않은 바이트 수. 없으면 0으로 본다.
  unsent?(): number;
  close(): void;
}

// 연결 하나의 순서에서 link가 실행기에게 묻는 것. 작업자 실행기(worker.ts)와 세션 실행기(src/session/peer.ts)가 구현한다.
// link는 이 메서드만 부르므로 맞춤·인사·재전송의 차례는 두 실행기가 같다.
export interface LinkPeer {
  // link를 송신처로 건다. link 생성자가 한 번 부른다.
  attach(outlet: Outlet): void;
  // 이 연결의 challenge를 담은 stop_sync_request 봉투.
  syncRequest(challenge: string): Envelope;
  // 받은 봉투를 검증할 맥락. pending은 맞춤 답을 기다릴 때의 challenge이고, 맞춘 뒤에는 null이다.
  verifyContext(pending: PendingStopSync | null): VerifyContext;
  // 맞춤 답의 세대를 적는다. 파일·메모리가 모두 그 세대가 되었을 때만 true다.
  syncTo(generation: number): Promise<boolean>;
  // 맞춤의 세대 저장이 상한 안에 끝나지 않았다(link가 연결을 닫는다).
  adoptionStalled(): void;
  // true면 세대만 적고 hello 없이 연결을 닫는다(완전한 목록인 것처럼 인사하지 않는다).
  helloWithheld(): boolean;
  // 맞춤 뒤 첫 메시지.
  hello(): Envelope;
  // 받음 확인을 못 받은 영수증·보고를 다시 보낸다. hello 바로 뒤에 부른다.
  resendUnacked(): void;
  // 맞춘 연결에서 검증을 통과한 봉투 하나. epoch는 그 봉투를 받은 연결이다.
  handle(verified: Verified, epoch: number): Promise<void>;
}

export interface LinkOptions {
  now?: () => number;
  // 시험이 challenge를 고정하는 자리. 기본은 암호학적 난수 16바이트다.
  challenge?: () => string;
}

export type ConnectionState = "syncing" | "adopting" | "synced" | "closed";

const actionOf = (raw: unknown): unknown => (raw as { header?: { action?: unknown } } | null)?.header?.action;

export class ExecutorLink implements Outlet {
  private current: Connection | null = null;
  private opened = 0;
  private readonly now: () => number;
  private readonly challenge: () => string;

  constructor(
    readonly peer: LinkPeer,
    options: LinkOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.challenge = options.challenge ?? (() => randomBytes(16).toString("hex"));
    peer.attach(this);
  }

  // 인증된 연결이 새로 열렸을 때 부른다. 앞 연결의 대기값은 여기서 버린다.
  open(transport: Transport): Connection {
    this.current?.close();
    const connection = new Connection(this, transport, this.now, ++this.opened);
    this.current = connection;
    connection.begin(this.challenge());
    return connection;
  }

  isCurrent(connection: Connection): boolean {
    return this.current === connection && connection.state !== "closed";
  }

  epoch(): number | null {
    return this.current !== null && this.current.state === "synced" ? this.current.epoch : null;
  }

  live(): boolean {
    return this.epoch() !== null;
  }

  send(envelope: Envelope): void {
    if (this.live()) this.current!.transmit(envelope);
  }

  sendValue(frame: Uint8Array): void {
    if (this.live()) this.current!.transmitValue(frame);
  }

  unsent(): number {
    return this.current?.unsent() ?? 0;
  }

  drop(epoch: number): void {
    if (this.current !== null && this.current.epoch === epoch) this.current.close();
  }

  dropCurrent(): void {
    this.current?.close();
  }

  // 조립(runtime.ts의 startExecutor, src/session/runtime.ts의 startSessionExecutor)이 tickMs마다 부른다
  // (test/executor/runtime.test.ts의 "tick: link.tick과 worker.tick을 tickMs마다 한 번씩 부르고, 멈춘 뒤에는 부르지 않는다").
  // 맞춤 기한이 된 연결과 세대 저장이 멈춘 연결을 닫는다.
  tick(): void {
    this.current?.expireIfDue();
  }
}

export class Connection {
  state: ConnectionState = "syncing";
  private pendingSync: PendingStopSync | null = null;
  private requested = false;
  // 대기값을 차지한 답의 세대 저장을 시작한 시각.
  private adoptingSince: number | null = null;

  constructor(
    private readonly link: ExecutorLink,
    private readonly transport: Transport,
    private readonly now: () => number,
    readonly epoch: number,
  ) {}

  pending(): PendingStopSync | null {
    return this.pendingSync === null ? null : { ...this.pendingSync };
  }

  // 연결마다 한 번만 부른다.
  begin(challenge: string): void {
    if (this.requested) return;
    this.requested = true;
    const request = this.link.peer.syncRequest(challenge);
    // sentAt은 실제로 싣는 순간의 시각이다. 봉투의 발급 시각이나 다른 요청의 시각을 다시 쓰지 않는다.
    const sentAt = this.now();
    try {
      this.transport.send(request);
    } catch {
      this.close();
      return;
    }
    this.pendingSync = { challenge, sentAt };
  }

  transmit(envelope: Envelope): void {
    if (this.state === "closed") return;
    try {
      this.transport.send(envelope);
    } catch {
      this.close();
    }
  }

  // 틀을 실을 수 없는 연결이면 닫는다: 뒤에 싣는 결과만 가면 바이트가 없는 까닭이 드러나지 않는다.
  transmitValue(frame: Uint8Array): void {
    if (this.state === "closed") return;
    try {
      this.transport.sendValue!(frame);
    } catch {
      this.close();
    }
  }

  unsent(): number {
    return this.transport.unsent?.() ?? 0;
  }

  expireIfDue(): void {
    if (this.pendingSync !== null && this.now() - this.pendingSync.sentAt >= limits.STOP_SYNC_WAIT_MS) this.close();
    if (this.state !== "adopting" || this.adoptingSince === null) return;
    const elapsed = this.now() - this.adoptingSince;
    if (elapsed >= 0 && elapsed < ADOPT_WAIT_MS) return;
    this.link.peer.adoptionStalled();
    this.close();
  }

  // 상대가 끊었거나 새 연결이 열렸다. 기다리던 challenge를 버린다.
  close(): void {
    if (this.state === "closed") return;
    this.state = "closed";
    this.pendingSync = null;
    this.adoptingSince = null;
    try {
      this.transport.close();
    } catch {
      // 이미 닫혔다
    }
  }

  async receive(raw: unknown): Promise<void> {
    this.expireIfDue();
    if (!this.link.isCurrent(this)) return;
    const peer = this.link.peer;
    // 맞춘 세대를 적는 동안은 아무것도 처리하지 않는다(다른 답도, 일반 지시도).
    if (this.state === "adopting") return;
    if (this.state === "syncing") {
      const pending = this.pendingSync;
      if (actionOf(raw) !== "stop_sync_reply" || pending === null) return;
      const result = await verifyEnvelope(raw, peer.verifyContext(pending));
      // 검증(nonce I/O)에서 돌아온 시점에 다시 본다: 이 연결이 지금 연결이고, 같은 대기값을 아직 아무 답도 차지하지 않았고, 기한 안이다.
      if (!this.link.isCurrent(this) || this.state !== "syncing" || this.pendingSync !== pending) return;
      const waited = this.now() - pending.sentAt;
      if (waited < 0 || waited >= limits.STOP_SYNC_WAIT_MS) return this.close();
      if (!result.ok || result.action !== "stop_sync_reply") return;
      this.pendingSync = null;
      this.state = "adopting";
      this.adoptingSince = this.now();
      const saved = await peer.syncTo(result.header.stop_generation);
      if (!this.link.isCurrent(this) || this.state !== "adopting") return;
      // 저장이 상한을 넘겨 끝났으면 tick이 보기 전이어도 그 사실만으로 닫는다.
      this.expireIfDue();
      if (this.state !== "adopting") return;
      this.adoptingSince = null;
      // 적지 못했으면 이 연결로는 일하지 않는다. 다시 맞추는 것은 새 연결에서다.
      if (!saved || peer.helloWithheld()) return this.close();
      this.state = "synced";
      this.transmit(peer.hello());
      peer.resendUnacked();
      return;
    }
    if (actionOf(raw) === "stop_sync_reply") return;
    const result = await verifyEnvelope(raw, peer.verifyContext(null));
    if (!this.link.isCurrent(this) || this.state !== "synced") return;
    if (!result.ok) {
      if (result.reason === "stop_generation_mismatch") this.close();
      return;
    }
    await peer.handle(result, this.epoch);
  }
}
