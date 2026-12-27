// 보관한 변경 묶음을 자체 리뷰 실행기까지 보낸다. 시작을 적기 전에 읽어 시작 지시에 실을 지문과 길이를 내고(claim), 그 시작의 접수 영수증이 온
// 연결로 묶음을 결과 조각 틀(0x03)로 나눠 보낸다(onReceipt). 차례와 근거, 조립이 잇는 자리는 bundle-send.md에 있다.
//
// 지키는 것:
// 1. 접수 영수증을 받은 뒤에만 보낸다. 묶음을 모르는 실행기는 그 시작을 접수하지 않으므로 모르는 틀을 받지 않는다.
// 2. 조각 하나가 소켓을 떠난 뒤에 다음 조각을 싣는다. 한 번에 실으면 서버의 대기량 상한에 걸려 그 연결이 닫힌다.
// 3. 조각마다 쓰기 바로 앞에서 정지 세대·접수·실행 줄·기한을 다시 본다.
// 4. 한 실행에 한 번이다. 넘긴 바이트가 0일 때만 다음 접수 영수증에 다시 보낸다: 실행기는 이어받기도 처음부터 다시 받기도 하지 않는다.
// 5. 묶음의 바이트를 결과·관측·예외에 싣지 않는다. 쓴 틀과 사본은 0으로 채운다.
import type { Ledger } from "../../ledger/index.ts";
import { ARTIFACT_MAX_BYTES, type ArtifactClaim, artifactFrames, sha256Hex } from "../../transport/artifact.ts";
import type { SendEnd } from "../transport/server.ts";
import { acceptedStart, checkTarget, type CredentialSendGate, type CredentialSendServer, writeAnswer } from "./credential-send.ts";
import type { Clock } from "./ports.ts";
import type { ForwardInput, ReceiptOutcome } from "./receipts.ts";

const ROLE = "pr_review";

// 보관소가 그 리뷰 실행에 줄 묶음. bytes의 소유는 받은 쪽에 있다. missing은 다시 읽어도 없다는 뜻이고 unknown은 지금 읽지 못했다는 뜻이다.
export type BundleRead = { readonly status: "ok"; readonly bytes: Uint8Array } | { readonly status: "missing" | "unknown" };
// 리뷰 실행 ID와 지문으로 읽는다. 어느 작성 실행의 묶음인지는 조립이 안다(보관소의 열쇠는 작성 실행 ID와 지문이다).
export type ReadBundle = (query: { readonly runId: string; readonly digest: string }) => BundleRead;

export interface BundleDeskPorts {
  readonly server: CredentialSendServer;
  readonly ledger: Pick<Ledger, "getRun">;
  readonly gate: CredentialSendGate;
  readonly clock: Clock;
  readonly read: ReadBundle;
  // 공개 PR 리뷰의 실행인가(runtime/pull-assign.ts의 pullRunOf). 자체 리뷰와 역할이 같지만 보낼 묶음이 없다.
  readonly isPullRun: (runId: string) => boolean | null;
  // 기록용. 이름·연결 번호·실행 ID만 싣는다. 던져도 무시한다.
  readonly observe?: (note: BundleNote) => void;
}

export type BundleNote =
  | { readonly kind: "unread"; readonly connection: number; readonly runId: string; readonly reason: BundleFailure }
  | { readonly kind: "written"; readonly connection: number; readonly runId: string }
  // 넘긴 바이트가 0이다. 다음 접수 영수증에 다시 보낸다.
  | { readonly kind: "not_written"; readonly connection: number; readonly runId: string; readonly reason: string }
  // 일부만 넘겼거나 넘겼는지 모른다. 다시 보내지 않고, 실행기는 기다림의 상한이나 연결의 끝에서 실패로 끝낸다.
  | { readonly kind: "cut"; readonly connection: number; readonly runId: string; readonly reason: string };

// mismatch는 읽은 바이트가 물은 지문과 다르거나 길이가 상한 밖이라는 뜻이다.
export type BundleFailure = "missing" | "unknown" | "mismatch";
export type BundleClaim = { readonly kind: "ready"; readonly claim: ArtifactClaim } | { readonly kind: "unusable"; readonly reason: BundleFailure };

export interface BundleDesk {
  // startRun 앞에서 부른다. ready의 claim을 startDraft의 bundle에 그대로 넘긴다. ready가 아니면 시작을 적지 않는다. 바이트는 쥐지 않는다.
  claim(query: { readonly runId: string; readonly digest: string }): BundleClaim;
  // 장부가 받은 접수 영수증마다 부른다. 자체 리뷰의 시작이 아니면 아무 일도 없다. 던지지 않고, 돌려준 약속은 거절되지 않는다(기다릴 필요는 없다).
  onReceipt(forward: ForwardInput["forward"], outcome: ReceiptOutcome): Promise<void>;
}

export function createBundleDesk(ports: BundleDeskPorts): BundleDesk {
  // 보내기를 시작한 실행. 끝난 실행은 다음 영수증에서 비운다.
  const tried = new Set<string>();

  const note = (value: BundleNote) => {
    try {
      ports.observe?.(value);
    } catch {
      // 기록이 실패해도 보내기는 그대로다.
    }
  };

  const runOf = (runId: string) => {
    try {
      const read = ports.ledger.getRun(runId);
      return read.known === true ? read.value : undefined;
    } catch {
      return undefined;
    }
  };

  // 읽은 바이트를 보관소의 말만으로 믿지 않는다. 다른 바이트를 보내면 실행기가 거절해 그 실행이 실패한다.
  const read = (runId: string, digest: string): Uint8Array | BundleFailure => {
    let got: BundleRead;
    try {
      got = ports.read({ runId, digest });
    } catch {
      return "unknown";
    }
    if (got.status !== "ok") return got.status;
    const { bytes } = got;
    if (bytes.length >= 1 && bytes.length <= ARTIFACT_MAX_BYTES && sha256Hex(bytes) === digest) return bytes;
    bytes.fill(0);
    return "mismatch";
  };

  return {
    claim({ runId, digest }) {
      const bytes = read(runId, digest);
      if (typeof bytes === "string") return { kind: "unusable", reason: bytes };
      const claim = { digest, length: bytes.length };
      bytes.fill(0);
      return { kind: "ready", claim };
    },

    async onReceipt(forward, outcome) {
      const target = acceptedStart(forward, outcome);
      if (typeof target === "string" || target.kind !== "worker") return;
      for (const id of tried) {
        const run = runOf(id);
        if (run !== undefined && run?.state !== "preparing") tried.delete(id);
      }
      const { connection, executorId, runId } = target;
      const run = runOf(runId);
      if (run?.role !== ROLE || run.snapshotDigest === null || tried.has(runId)) return;
      // 읽지 못했으면(null) 그대로 간다: PR 리뷰의 snapshotDigest는 변경의 이름이라 보관소에 그 지문의 묶음이 없다.
      if (ports.isPullRun(runId) === true) return;
      const checked = checkTarget(ports, target, null);
      if ("block" in checked) return note({ kind: "not_written", connection, runId, reason: checked.block });
      const expected = { generation: checked.generation, digest: checked.run.credential.digest };
      const bytes = read(runId, run.snapshotDigest);
      if (typeof bytes === "string") return note({ kind: "unread", connection, runId, reason: bytes });
      tried.add(runId);
      let sent = 0;
      try {
        for (const frame of artifactFrames(runId, run.snapshotDigest, bytes)) {
          let settle!: (end: SendEnd) => void;
          const settled = new Promise<SendEnd>((resolve) => (settle = resolve));
          let result: unknown;
          try {
            result = ports.server.writeFrame(connection, executorId, frame, {
              lastCheck: () => {
                const now = checkTarget(ports, target, expected);
                return "block" in now ? now.block : null;
              },
              settled: (end) => {
                frame.fill(0);
                settle(end);
              },
            });
          } catch {
            result = null;
          }
          const answer = writeAnswer(result);
          if (answer?.kind !== "written") {
            frame.fill(0);
            const reason = answer?.kind === "not_written" ? (answer.refusal ?? answer.reason) : "write_unknown";
            if (sent > 0 || answer?.kind !== "not_written") return note({ kind: "cut", connection, runId, reason });
            tried.delete(runId);
            return note({ kind: "not_written", connection, runId, reason });
          }
          sent += 1;
          const end = await settled;
          if (end !== "flushed") return note({ kind: "cut", connection, runId, reason: end });
        }
        note({ kind: "written", connection, runId });
      } finally {
        bytes.fill(0);
      }
    },
  };
}
