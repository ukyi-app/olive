// 결과 보관소의 주기 정리. 네 정리(질문, 작업자 결과, 장부에 적히지 못한 작업자 결과, 답 글)와, 보관소가 있으면 결과 묶음과 진단 메모와 배운 문장의
// 정리를 차례로 부른다. 무엇을 지울지는 scheduler/result-store.ts와 artifact-store.ts, memos/memos.ts, learned/sweep.ts가 정하고, 이 파일은 그 근거를 장부에서 읽어 넘기고 때를 정한다. 설명은 store-sweeps.md다.
//
// 지키는 것:
// 1. 근거를 하나라도 모르면(시계, 장부, 보관소) 그 정리는 아무것도 지우지 않고 다음 주기에 다시 한다. 벽시계가 앞으로 크게 뛴 것도 모름이다:
//    지운 글은 시계를 고쳐도 돌아오지 않는다.
// 2. 한 번 부를 때 정리 하나만 끝까지 돈다. 기다림이 없어 답 글의 보관과 등록 사이에 끼지 않고, 멈춤은 정리 하나보다 오래 기다리지 않는다.
// 3. 정리의 실패로 감독을 끝내지 않는다. 장부는 고장을 표시하지 않는 읽기로 읽는다. 쓰기는 답 글의 만료 관측과, 고장을 표시하지 않는 메모와 배운 문장의 색인의 닫기와
//    지우기다. 읽기의 예외는 게시 줄(publications)이다:
//    그런 읽기가 없어 만료된 입력의 묶음이 실제로 있을 때만 읽는다. 이 읽기가 실패하면 장부 고장이다.
import type { Ledger } from "../../ledger/index.ts";
import { WITHDRAWN_ONLY_AT } from "../frontdoor/publication-output.ts";
import { ledgerReplyClosures } from "../frontdoor/reply-candidates.ts";
import type { ArtifactStore } from "../scheduler/artifact-store.ts";
import type { ResultBackend } from "../scheduler/result-store.ts";
import { sweepBriefs, sweepReplies, sweepResults, sweepStored } from "../scheduler/result-store.ts";
import type { SharedClock } from "./shared-clock.ts";

// 정리를 한 바퀴 시작하는 간격. 잊은 원문의 사본이 디스크에 남는 시간의 상한이 여기서 나온다.
export const SWEEP_EVERY_MS = 60_000;
// 장부에 없는 기록을 고아로 보기까지의 유예. 보관과 장부 쓰기 사이가 이보다 길 수 없다.
export const ORPHAN_GRACE_MS = 3_600_000;
// 벽시계를 믿지 않는 조건 셋. 뒤로 간 시계는 공유 시계가 가려내므로 여기서는 앞으로 간 것만 본다.
// 도는 동안 벽시계가 단조 시계보다 더 갈 수 있는 여유. 글이 일찍 지워질 수 있는 한도이기도 하다. 시간 동기화가 하는 보통의 맞춤(초 단위)은
// 넘지 않게 두었다.
export const CLOCK_LEAP_MAX_MS = 300_000;
// 뜰 때 벽시계가 장부의 마지막 시각보다 앞설 수 있는 여유. 뛴 것과 꺼져 있던 것을 가를 수 없어, 배포나 재시작의 꺼짐은 걸리지 않게 위의
// 여유보다 길게 둔다. 이 안의 틀린 시계는 지나가므로 글이 그만큼 일찍 지워질 수 있다.
export const START_GAP_MAX_MS = 3_600_000;
// 여유를 넘은 뒤 벽시계가 단조 시계와 고르게 가야 하는 시간. 시간 동기화가 틀린 시계를 되돌릴 틈이다(chrony의 기본 최대 물음 간격
// 1,024초가 세 번 든다). 오래 멈췄다 깬 때와 오래 꺼져 있다 뜬 때에는 만료된 글이 이만큼 더 남으므로 더 늘리지 않는다.
export const CLOCK_SETTLE_MS = 3_600_000;
// 기록 한 줄에 싣는 참조의 수. 참조는 자리 이름일 뿐이고 글이나 소유자를 담지 않는다.
const REFS_MAX = 5;

export type StoreSweepName = "briefs" | "results" | "orphans" | "replies" | "artifacts" | "memos" | "learned";

export interface StoreSweepPorts {
  readonly ledger: Pick<Ledger, "peekEndedInputs" | "peekReportedResults" | "peekReplyRetention" | "peekInstalledAt" | "peekLastSeenAt" | "closeExpiredFrontDoorReplies" | "publications">;
  readonly backend: ResultBackend;
  // 작성 역할의 대상이 있을 때만 있다.
  readonly artifacts?: Pick<ArtifactStore, "sweep" | "runsOf">;
  // 진단 메모의 정리(memos/memos.ts). finished가 참이면 그 뒤로는 차례에서 뺀다.
  readonly memos?: { readonly run: (now: number) => Swept | "ledger" | "store"; readonly finished: () => boolean };
  // 배운 문장의 정리(learned/sweep.ts). finished는 위와 같다.
  readonly learned?: StoreSweepPorts["memos"];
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
// clock_unsettled: 벽시계가 앞으로 뛰어 고르게 가는지 확인하는 중이다. snapshot_held: 사본에서 뜬 장부의 대조가 끝나지 않아 고아를 가릴 수
// 없다. failed: 정리가 받지 않은 값이거나 던졌다.
type Outcome = Swept | "clock" | "clock_unsettled" | "ledger" | "store" | "snapshot_held" | "failed";

export interface StoreSweeps {
  // 때가 됐으면 다음 정리 하나를 돈다. 던지지 않는다. 복원을 마치고 멈춤이 아닐 때만 부른다.
  tick(): void;
}

// 벽시계를 지울 근거로 써도 되는가. 벽시계에서 단조 시계를 뺀 차이가 믿던 값보다 여유 넘게 커지면 뛴 것이고, 그때부터 CLOCK_SETTLE_MS
// 동안 거짓이다. 한 주기만 건너뛰면 다음 주기에는 틀린 시계도 고르게 간 것으로 보인다. 믿는 값은 뛴 때 말고는 올리지 않는다: 올리면 여유보다
// 작은 앞섬이 쌓이는 것을 놓친다.
function clockGuard({ ledger, monoNow }: Pick<StoreSweepPorts, "ledger" | "monoNow">): (wall: number, mono: number) => boolean {
  // 장부에 시각이 하나도 없으면 입력도 등록도 없는 장부라 견줄 것이 없다. 읽지 못했으면 뛴 것으로 본다.
  let trusted = Number.NEGATIVE_INFINITY;
  try {
    const seen = ledger.peekLastSeenAt();
    const mono = monoNow();
    if (seen.known && Number.isFinite(mono)) trusted = seen.value === null ? Number.POSITIVE_INFINITY : seen.value - mono;
  } catch {
    // 모름 그대로다.
  }
  let slack = START_GAP_MAX_MS;
  let first = true;
  let settledAt = Number.NEGATIVE_INFINITY;
  return (wall, mono) => {
    const offset = wall - mono;
    const leapt = offset > trusted + slack;
    if (leapt) settledAt = mono + CLOCK_SETTLE_MS;
    trusted = leapt || first ? offset : Math.min(trusted, offset);
    first = false;
    slack = CLOCK_LEAP_MAX_MS;
    return mono >= settledAt;
  };
}

// 장부를 연 직후, 다른 쓰기보다 먼저 만든다: 뜬 직후의 벽시계를 앞 프로세스가 장부에 적은 시각과 견준다.
export function createStoreSweeps(ports: StoreSweepPorts): StoreSweeps {
  const { ledger, backend, artifacts, memos, learned } = ports;
  const clockSettled = clockGuard(ports);
  const closures = ledgerReplyClosures(ledger);

  const sweeps: { readonly name: StoreSweepName; readonly run: (now: number) => Outcome; readonly finished?: () => boolean }[] = [
    {
      name: "briefs",
      run(now) {
        // 끝난 입력을 모르면 부르지 않는다: sweepBriefs는 그때도 머리의 기한이 지난 것을 지운다.
        const endings = ledger.peekEndedInputs({ now, scope: "session" });
        if (!endings.known) return "ledger";
        const answer = sweepBriefs(backend, { now }, { ended: () => endings });
        if (answer.status !== "ok") return answer.status === "invalid" ? "failed" : "store";
        return answer.endings === "applied" ? { deleted: answer.deleted, failed: answer.failed, held: answer.unverified } : "ledger";
      },
    },
    {
      name: "results",
      run(now) {
        const answer = sweepResults(backend, { now }, { ended: (at) => ledger.peekEndedInputs({ now: at, scope: "result" }) });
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
        const installed = ledger.peekInstalledAt();
        if (!installed.known) return "ledger";
        const answer = sweepStored(backend, { keep: reported.value.refs, before: orphanBefore(now), since: installed.value });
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
        const installed = ledger.peekInstalledAt();
        if (!installed.known) return "ledger";
        const answer = sweepReplies(backend, { registered: retention.value.rows, now, orphanBefore: orphanBefore(now), since: installed.value }, closures);
        if (answer.status === "ok") return { deleted: answer.deleted, failed: answer.failed, held: answer.mismatched };
        return answer.status === "invalid" ? "failed" : "store";
      },
    },
    ...(artifacts === undefined
      ? []
      : [
          {
            name: "artifacts" as const,
            run(now: number): Outcome {
              // 묶음에도 같은 세션의 다른 말이 옮겨져 있을 수 있어 결과와 같은 범위로 본다. 이웃 말을 잊어 닫힌 입력은 만료된 것이 아니라 거둔 것이다.
              // 두 읽기의 범위가 다르면 이웃을 잊은 것이 만료만 된 것으로 보여 확정 전인 묶음이 남는다.
              const closed = (at: number) => ledger.peekEndedInputs({ now: at, scope: "result", countPassedOver: true });
              const endings = closed(now);
              const withdrawn = closed(WITHDRAWN_ONLY_AT);
              if (!endings.known || !withdrawn.known) return "ledger";
              const lapsed = new Set(endings.value).difference(new Set(withdrawn.value));
              // 만료만 된 입력이 없으면 남길 묶음이 없다. 읽지 못한 묶음이 있어도(runsOf가 낸다) 게시 줄을 읽지 않는다: 그 읽기가 실패해 지울 것까지 남는다.
              const runs = lapsed.size === 0 ? [] : artifacts.runsOf([...lapsed]);
              if (runs.length === 0) return artifacts.sweep(now, endings.value);
              // 현관이 아직 받아 가는 중일 수 있는 묶음은 입력이 만료돼도 남긴다. 거둔 입력의 것은 현관에 주지 않으므로(candidates.ts) 남기지 않는다.
              const listed = ledger.publications();
              if (!listed.known) return "ledger";
              const unsettled = new Set(listed.value.filter(({ state }) => state !== "confirmed").map(({ runId }) => runId));
              return artifacts.sweep(now, endings.value, runs.filter((runId) => unsettled.has(runId)));
            },
          },
        ]),
    ...(memos === undefined ? [] : [{ name: "memos" as const, ...memos }]),
    ...(learned === undefined ? [] : [{ name: "learned" as const, ...learned }]),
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
      // 배운 문장의 번호는 기록에 내지 않는다. 몇 개가 남았는지는 failed가 말한다.
      refs: left.length === 0 || name === "learned" ? null : left.slice(0, REFS_MAX).join(","),
    });
  }

  let next = 0;
  let dueAt = Number.NEGATIVE_INFINITY;
  return {
    tick() {
      // 시계를 읽기 전에 뺀다: 공유 시계의 읽기는 하한을 올리므로, 할 일 없는 차례가 남으면 메모도 배운 문장도 없는 감독의 시계 판정까지 바뀐다. 이어진
      // 차례가 함께 끝났을 수 있어 되풀이해 본다. 뺀 자리에는 다음 바퀴의 첫 정리가 바로 온다.
      try {
        while (sweeps[next]!.finished?.() === true) {
          sweeps.splice(next, 1);
          next %= sweeps.length;
        }
      } catch {
        // 모르면 남겨 두고 다음에 다시 본다.
      }
      const sweep = sweeps[next]!;
      let outcome: Outcome;
      try {
        const at = ports.monoNow();
        if (!Number.isFinite(at)) return;
        if (next === 0) {
          if (at < dueAt) return;
          dueAt = at + SWEEP_EVERY_MS;
        }
        next = (next + 1) % sweeps.length;
        // 뒤로 간 시계로 고르면 고아의 유예가 틀리고, 하한으로 고르면 아직 오지 않은 때를 지금으로 본다. ok일 때만 지운다.
        const now = ports.clock.read();
        if (now.state !== "ok") outcome = "clock";
        else outcome = clockSettled(now.at, at) ? sweep.run(now.at) : "clock_unsettled";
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
