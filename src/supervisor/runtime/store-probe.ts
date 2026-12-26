// 결과 보관소에 쓸 수 있는지의 시험. 질문, 작업자 결과, 답 글은 모두 이 보관소에 들어간 뒤에야 다음으로 가므로, 쓰지 못하는 감독은 장부가
// 멀쩡해도 답을 하나도 내지 못한다. 조립(boot.ts)이 뜰 때 한 번, 그 뒤 주기로 부르고 못 쓰면 감독을 끝낸다. 설명은 boot.md의 "결과 보관소의 시험"이다.
//
// 시험 기록은 질문을 넣는 길(storeBrief)로 넣는 상한 크기의 질문이다. 기한이 이미 지난 질문이라, 넣고 지우기 전에 프로세스가 죽어 남아도
// 질문의 정리(sweepBriefs)가 지우고 다른 정리는 세지 않는다. 소유자는 무작위로 뽑는 요청 ID가 아니라 고정한 0이라 실제 질문과 자리가 겹치지 않는다.
import { BRIEF_MAX_BYTES, briefPlace, deleteStored, type ResultBackend, storeBrief } from "../scheduler/result-store.ts";

export const STORE_PROBE_EVERY_MS = 60_000;

const RECORD = { owner: "00000000-0000-0000-0000-000000000000", retryKey: "store_probe", body: new Uint8Array(BRIEF_MAX_BYTES).fill(0x2e) } as const;
const REF = briefPlace(RECORD)!.ref;

const cleared = (backend: ResultBackend): boolean => {
  const answer = deleteStored(backend, REF);
  return answer.status === "deleted" || answer.status === "absent";
};

// 기록 하나를 넣고 지운다. 둘 다 확인했을 때만 참이다. 던지지 않는다.
export function probeStore(backend: ResultBackend): boolean {
  // 남은 시험 기록이 있으면 넣기가 쓰지 않고 "이미 있다"로 끝나므로 먼저 지운다.
  if (!cleared(backend)) return false;
  const put = storeBrief(backend, { ...RECORD, now: 0, expiresAt: 1 });
  // 넣기가 모름으로 끝나도 파일은 남았을 수 있다.
  const gone = cleared(backend);
  return put.status === "stored" && put.created && gone;
}

export interface StoreProbePorts {
  readonly backend: ResultBackend;
  readonly everyMs: number;
  readonly monoNow: () => number;
  // 까닭의 이름만 싣는다. 경로와 오류의 글은 넘기지 않는다.
  readonly log: (event: "store_probe", fields: { readonly reason: "unwritable" }) => void;
}

// tick은 주기마다 불러도 된다. 처음 부른 때와 앞 시험이 끝난 때부터 everyMs가 지나야 시험하고, 잇달아 두 번 실패했을 때만 거짓이다. 한 번의
// 실패는 기록만 한다: 잠깐의 I/O 오류로 대화 전체를 끊지 않게.
export function createStoreProbe({ backend, everyMs, monoNow, log }: StoreProbePorts): { tick(): boolean } {
  let dueAt: number | null = null;
  let failedBefore = false;
  return {
    tick() {
      const at = monoNow();
      if (!Number.isFinite(at)) return true;
      dueAt ??= at + everyMs;
      if (at < dueAt) return true;
      const failed = !probeStore(backend);
      // 시험은 이벤트 루프를 막는다. 끝난 뒤의 부름부터 다시 재야, 시험이 간격보다 오래 걸리는 디스크에서도 사이에 박자가 돈다.
      dueAt = null;
      const lost = failed && failedBefore;
      failedBefore = failed;
      if (failed) log("store_probe", { reason: "unwritable" });
      return !lost;
    },
  };
}
