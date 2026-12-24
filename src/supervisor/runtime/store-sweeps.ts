// 결과 보관소의 주기 정리. 네 정리(질문, 작업자 결과, 장부에 적히지 못한 작업자 결과, 답 글)를 차례로 부른다. 무엇을 지울지는
// scheduler/result-store.ts가 정하고, 이 파일은 그 근거를 장부에서 읽어 넘기고 때를 정한다. 설명은 store-sweeps.md다.
//
// 지키는 것:
// 1. 근거를 하나라도 모르면(시계, 장부, 보관소) 그 정리는 아무것도 지우지 않고 다음 주기에 다시 한다.
// 2. 한 번 부를 때 정리 하나만 끝까지 돈다. 기다림이 없어 답 글의 보관과 등록 사이에 끼지 않고, 멈춤은 정리 하나보다 오래 기다리지 않는다.
// 3. 정리의 실패로 감독을 끝내지 않는다. 장부는 고장을 표시하지 않는 읽기로 읽는다. 쓰기는 답 글의 만료 관측 하나다.
import type { Ledger } from "../../ledger/index.ts";
import { ledgerReplyClosures } from "../frontdoor/reply-candidates.ts";
import type { ResultBackend } from "../scheduler/result-store.ts";
import { sweepBriefs, sweepReplies, sweepResults, sweepStored } from "../scheduler/result-store.ts";
import type { SharedClock } from "./shared-clock.ts";

// 네 정리를 시작하는 간격. 잊은 원문의 사본이 디스크에 남는 시간의 상한이 여기서 나온다.
export const SWEEP_EVERY_MS = 60_000;
// 장부에 없는 기록을 고아로 보기까지의 유예. 보관과 장부 쓰기 사이가 이보다 길 수 없다.
export const ORPHAN_GRACE_MS = 3_600_000;
// 기록 한 줄에 싣는 참조의 수. 참조는 자리 이름일 뿐이고 글이나 소유자를 담지 않는다.
const REFS_MAX = 5;

export type StoreSweepName = "briefs" | "results" | "orphans" | "replies";

export interface StoreSweepPorts {
  readonly ledger: Pick<Ledger, "peekEndedInputs" | "peekReportedResults" | "peekReplyRetention" | "closeExpiredFrontDoorReplies">;
  readonly backend: ResultBackend;
  readonly clock: Pick<SharedClock, "read">;
  readonly monoNow: () => number;
  readonly log: (event: "store_sweep", fields: Readonly<Record<string, string | number | null>>) => void;
}

interface Swept {
  readonly deleted: readonly string[];
  // 지우려 했으나 확인하지 못한 것.
  readonly failed: readonly string[];
  // 지워도 되는지 확인하지 못해 남긴 것. 사람이 본다.
  readonly held: readonly string[];
}
// snapshot_held: 사본에서 뜬 장부의 대조가 끝나지 않아 고아를 가릴 수 없다. failed: 정리가 받지 않은 값이거나 던졌다.
type Outcome = Swept | "clock" | "ledger" | "store" | "snapshot_held" | "failed";

export interface StoreSweeps {
  // 때가 됐으면 다음 정리 하나를 돈다. 던지지 않는다. 복원을 마치고 멈춤이 아닐 때만 부른다.
  tick(): void;
}

export function createStoreSweeps(ports: StoreSweepPorts): StoreSweeps {
  const { ledger, backend } = ports;
  const closures = ledgerReplyClosures(ledger);
  const ended = (scope: "input" | "session", now: number) => ledger.peekEndedInputs({ now, scope });

  const sweeps: readonly { readonly name: StoreSweepName; readonly run: (now: number) => Outcome }[] = [
    {
      name: "briefs",
      run(now) {
        // 끝난 입력을 모르면 부르지 않는다: sweepBriefs는 그때도 머리의 기한이 지난 것을 지운다.
        const endings = ended("session", now);
        if (!endings.known) return "ledger";
        const answer = sweepBriefs(backend, { now }, { ended: () => endings });
        if (answer.status !== "ok") return answer.status === "invalid" ? "failed" : "store";
        return answer.endings === "applied" ? { deleted: answer.deleted, failed: answer.failed, held: answer.unverified } : "ledger";
      },
    },
    {
      name: "results",
      run(now) {
        const answer = sweepResults(backend, { now }, { ended: (at) => ended("input", at) });
        if (answer.status === "ok") return { deleted: answer.deleted, failed: answer.failed, held: answer.unverified };
        return answer.status === "unknown" ? answer.cause : "failed";
      },
    },
    {
      name: "orphans",
      run(now) {
        const reported = ledger.peekReportedResults();
        if (!reported.known) return "ledger";
        if (reported.value.held) return "snapshot_held";
        const answer = sweepStored(backend, { keep: reported.value.refs, before: orphanBefore(now) });
        if (answer.status === "ok") return { deleted: answer.deleted, failed: answer.failed, held: answer.unverified };
        return answer.status === "invalid" ? "failed" : "store";
      },
    },
    {
      name: "replies",
      run(now) {
        const retention = ledger.peekReplyRetention();
        if (!retention.known) return "ledger";
        if (retention.value.held) return "snapshot_held";
        const answer = sweepReplies(backend, { registered: retention.value.rows, now, orphanBefore: orphanBefore(now) }, closures);
        if (answer.status === "ok") return { deleted: answer.deleted, failed: answer.failed, held: answer.mismatched };
        return answer.status === "invalid" ? "failed" : "store";
      },
    },
  ];

  const orphanBefore = (now: number) => Math.max(0, now - ORPHAN_GRACE_MS);

  const last = new Map<StoreSweepName, string>();
  function note(name: StoreSweepName, outcome: Outcome): void {
    const unknown = typeof outcome === "string";
    const left = unknown ? [] : [...outcome.failed, ...outcome.held];
    const state = unknown ? outcome : left.join(",");
    const changed = state !== (last.get(name) ?? "");
    last.set(name, state);
    const deleted = unknown ? 0 : outcome.deleted.length;
    if (!changed && deleted === 0) return;
    ports.log("store_sweep", {
      sweep: name,
      outcome: unknown ? "unknown" : "ok",
      reason: unknown ? outcome : null,
      deleted,
      failed: unknown ? 0 : outcome.failed.length,
      held: unknown ? 0 : outcome.held.length,
      refs: left.length === 0 ? null : left.slice(0, REFS_MAX).join(","),
    });
  }

  let next = 0;
  let dueAt = Number.NEGATIVE_INFINITY;
  return {
    tick() {
      const sweep = sweeps[next]!;
      let outcome: Outcome;
      try {
        if (next === 0) {
          const at = ports.monoNow();
          if (!Number.isFinite(at) || at < dueAt) return;
          dueAt = at + SWEEP_EVERY_MS;
        }
        next = (next + 1) % sweeps.length;
        // 뒤로 간 시계로 고르면 고아의 유예가 틀리고, 하한으로 고르면 아직 오지 않은 때를 지금으로 본다. ok일 때만 지운다.
        const now = ports.clock.read();
        outcome = now.state === "ok" ? sweep.run(now.at) : "clock";
      } catch {
        outcome = "failed";
      }
      try {
        note(sweep.name, outcome);
      } catch {
        // 기록 실패는 정리를 바꾸지 않는다.
      }
    },
  };
}
