// 내려받는 변경 묶음의 우편함. 작업자가 시작 지시를 받아들일 때 그 지시가 말한 묶음을 기다린다고 적고(expect), 소켓이 맞춘 지금 연결에서
// 받은 조각을 넣고(offer), 작업자가 띄우기 전에 꺼낸다(take). 규칙의 근거는 bundle-inbox.md에 있다.
//
// - 기다리는 실행은 하나이고 쥐는 바이트는 그 실행의 묶음 하나(ARTIFACT_MAX_BYTES)까지다.
// - 조각은 위치 0부터 한 번만 이어진다. 어긋난 조각은 버리고 그 실행을 거절로 굳힌다. 뒤에 맞는 조각이 처음부터 와도 풀리지 않는다.
// - 이미 내준 뒤에도 거절은 선다. 작업자는 띄우기 바로 앞에서 refusal을 다시 본다.
// - 버리는 바이트는 그 자리에서 0으로 채운다. 사유는 이름뿐이다.
import { type ArtifactClaim, ExpectedArtifact } from "../transport/artifact.ts";
import type { ArtifactPiece } from "../transport/framing.ts";

export type BundleInboxRefusal = "bundle_wrong_run" | "bundle_mismatch" | "bundle_duplicate" | "bundle_connection_closed";

// 작업자가 쓰는 면. 부르는 때와 뜻은 brief-inbox.ts의 BriefSource와 같다.
export interface BundleSource {
  expect(runId: string, claim: ArtifactClaim, epoch: number): void;
  take(runId: string): Promise<Uint8Array | null>;
  refusal(runId: string): BundleInboxRefusal | null;
  // 거절이 서는 때 중단되는 신호. 묶음을 받은 뒤의 다른 기다림(자격)을 거절된 실행이 끝까지 채우지 않게 한다. 기다린다고 적지 않은 실행이면 이미 중단돼 있다.
  refused(runId: string): AbortSignal;
  forget(runId: string): void;
}

export interface BundleInbox extends BundleSource {
  // 소켓이 맞춘 지금 연결에서 받은 조각. 돌아온 뒤 그 바이트는 0이다.
  offer(epoch: number, piece: ArtifactPiece): void;
  dropEpoch(epoch: number): void;
}

interface Waiting {
  readonly runId: string;
  readonly epoch: number;
  readonly incoming: ExpectedArtifact;
  bytes: Uint8Array | null;
  refused: BundleInboxRefusal | null;
  readonly refusing: AbortController;
  wake: ((bytes: Uint8Array | null) => void) | null;
}

export function createBundleInbox(): BundleInbox {
  let waiting: Waiting | null = null;
  const of = (runId: string) => (waiting?.runId === runId ? waiting : null);
  const answer = (run: Waiting, bytes: Uint8Array | null) => {
    const wake = run.wake;
    run.wake = null;
    wake?.(bytes);
  };
  const clear = (run: Waiting) => {
    run.incoming.discard();
    run.bytes?.fill(0);
    answer(run, null);
  };
  const refuse = (run: Waiting, reason: BundleInboxRefusal) => {
    run.refused ??= reason;
    clear(run);
    run.refusing.abort();
  };
  const drop = (run: Waiting) => {
    if (waiting === run) waiting = null;
    clear(run);
  };
  const accept = (run: Waiting, piece: ArtifactPiece) => {
    if (piece.runId !== run.runId) return refuse(run, "bundle_wrong_run");
    if (run.bytes !== null) return refuse(run, "bundle_duplicate");
    const step = run.incoming.push(piece);
    if (step === "refused") return refuse(run, "bundle_mismatch");
    if (step === "more") return;
    run.bytes = step;
    answer(run, step);
  };

  return {
    expect(runId, claim, epoch) {
      if (waiting !== null) drop(waiting);
      waiting = { runId, epoch, incoming: new ExpectedArtifact(runId, claim), bytes: null, refused: null, refusing: new AbortController(), wake: null };
    },
    take(runId) {
      const run = of(runId);
      if (run === null || run.refused !== null) return Promise.resolve(null);
      if (run.bytes !== null) return Promise.resolve(run.bytes);
      return new Promise((resolve) => {
        answer(run, null);
        run.wake = resolve;
      });
    },
    refusal: (runId) => of(runId)?.refused ?? null,
    refused: (runId) => of(runId)?.refusing.signal ?? AbortSignal.abort(),
    forget(runId) {
      const run = of(runId);
      if (run !== null) drop(run);
    },
    offer(epoch, piece) {
      if (waiting !== null && waiting.epoch === epoch && waiting.refused === null) accept(waiting, piece);
      piece.bytes.fill(0);
    },
    dropEpoch(epoch) {
      if (waiting !== null && waiting.epoch === epoch) refuse(waiting, "bundle_connection_closed");
    },
  };
}
