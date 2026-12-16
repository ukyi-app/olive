// 세션 실행기의 연결 맞은편(LinkPeer). 맞춤·인사·재전송의 차례는 작업자 실행기와 같은 ExecutorLink(src/executor/link.ts)가 정한다.
//
// - 이름은 executor/session/<인스턴스>/<저장소 ID>다. 저장소 ID는 저장소가 처음 열릴 때 정해진다.
// - 받은 세션 지시는 기록 한 줄만 남기고 처리하지 않는다. 영수증·보고를 만들지 않으므로 다시 보낼 것도 없다.
// - 정지 세대를 올리는 지시(비상 정지의 session_stop)를 받으면 세대만 적는다. 그 세대를 적지 못하면 그 연결을 닫는다(맞춤은 새 연결에서).
import { randomBytes, randomUUID, type KeyObject } from "node:crypto";
import {
  type Action,
  type Bodies,
  type Envelope,
  executorName,
  type PendingStopSync,
  sealEnvelope,
  type Verified,
  type VerifyContext,
} from "../contract/v1/index.ts";
import type { LinkPeer } from "../executor/link.ts";
import type { ExecutorStore } from "../executor/store.ts";
import type { Outlet } from "../executor/worker.ts";

export interface SessionPeerOptions {
  readonly instance: string;
  readonly policyRevision: string;
  readonly profileRevision: string;
  readonly store: ExecutorStore;
  readonly signingKey: KeyObject;
  readonly supervisorKey: KeyObject;
  readonly now: () => number;
  // 판정 근거를 남기는 한 줄. 값(자격, 본문)은 넘기지 않는다.
  readonly log: (line: string) => void;
}

const NO_OUTLET: Outlet = { epoch: () => null, send: () => {}, drop: () => {}, dropCurrent: () => {} };

export class SessionPeer implements LinkPeer {
  readonly name: string;
  private outlet: Outlet = NO_OUTLET;

  constructor(private readonly options: SessionPeerOptions) {
    this.name = executorName("session", options.instance, options.store.storageId);
    // nonce 기록의 로컬 장애: 거절된 봉투가 무엇이었는지 모르므로 그 연결을 닫는다(맞춤 중인 연결 포함).
    options.store.onNonceFault(() => this.outlet.dropCurrent());
  }

  attach(outlet: Outlet): void {
    this.outlet = outlet;
  }

  syncRequest(challenge: string): Envelope {
    return this.seal("stop_sync_request", { challenge });
  }

  verifyContext(pending: PendingStopSync | null): VerifyContext {
    const { store, supervisorKey } = this.options;
    return {
      now: this.options.now(),
      expectedRecipient: this.name,
      publicKeyFor: (sender) => (sender === "supervisor" ? supervisorKey : undefined),
      stopGeneration: store.stopGeneration(),
      stopSyncChallenge: pending,
      // 이 실행기는 실행 기록을 두지 않는다. 실행을 여는 지시 밖의 실행 지시는 모르는 실행으로 거절된다.
      runGeneration: () => undefined,
      nonces: store,
    };
  }

  async syncTo(generation: number): Promise<boolean> {
    const { store } = this.options;
    const { saved } = await store.adoptStopGeneration(generation);
    return saved && store.stopGeneration() === generation && store.durableStopGeneration() === generation;
  }

  // 세대 저장이 멈췄다. 맞춤을 다시 하는 것은 새 연결이고 저장소가 쓰기를 차례로 하므로 여기서 따로 막을 것이 없다.
  adoptionStalled(): void {
    this.options.log("맞춤의 정지 세대 저장이 상한 안에 끝나지 않았다");
  }

  helloWithheld(): boolean {
    return this.options.store.ledgerHeld();
  }

  // 쥔 실행이 없으므로 runs는 비어 있다. 받음 확인을 기다리는 사건도 만들지 않는다.
  hello(): Envelope {
    return this.seal("hello", {
      profile_revision: this.options.profileRevision,
      policy_revision: this.options.policyRevision,
      runs: [],
      unacked_ids: [],
    });
  }

  resendUnacked(): void {}

  async handle(verified: Verified, epoch: number): Promise<void> {
    if (this.outlet.epoch() !== epoch) return;
    if (verified.adoptedStopGeneration !== null && verified.action !== "stop_sync_reply") {
      const { saved } = await this.options.store.adoptStopGeneration(verified.adoptedStopGeneration);
      if (!saved) this.outlet.drop(epoch);
    }
    this.options.log(`지시를 받았고 처리하지 않는다(${verified.action}, 요청 ${verified.header.request_id})`);
  }

  private seal<A extends Action>(action: A, body: Bodies[A]): Envelope {
    return sealEnvelope(
      {
        sender: this.name,
        recipient: "supervisor",
        action,
        request_id: randomUUID(),
        stop_generation: action === "stop_sync_request" ? 0 : (this.options.store.stopGeneration() ?? 0),
        run_generation: 0,
        issued_at: this.options.now(),
        nonce: randomBytes(16).toString("hex"),
        body,
      },
      this.options.signingKey,
    );
  }
}
