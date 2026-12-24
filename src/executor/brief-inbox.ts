// 질문 바이트의 우편함. 작업자가 시작 지시를 받아들일 때 그 실행의 질문을 기다린다고 적고(expect), 소켓이 맞춘 지금 연결에서 받은 값 틀을
// 넣고(offer), 작업자가 띄우기 전에 꺼낸다(take). 규칙의 근거는 brief-inbox.md에 있다.
//
// - 기다리는 실행은 하나다. 처음 온 틀 하나가 그 실행의 것이고 지문과 바이트가 서명된 지시의 input_digest와 맞을 때만 내준다.
// - 어긋난 틀(다른 실행, 다른 지문, 둘째 틀)은 버리고 그 실행을 거절로 굳힌다. 뒤에 맞는 틀이 와도 풀리지 않는다.
// - 이미 내준 뒤에도 거절은 선다. 작업자는 띄우기 바로 앞에서 refusal을 다시 본다.
// - 버리는 바이트와 끝난 실행의 바이트는 그 자리에서 0으로 채운다. 사유는 이름뿐이고 바이트를 싣지 않는다.
import { createHash } from "node:crypto";
import type { DecodedValue } from "../transport/framing.ts";

export type BriefRefusal = "brief_wrong_run" | "brief_digest_mismatch" | "brief_duplicate" | "brief_connection_closed";

// 작업자가 쓰는 면.
export interface BriefSource {
  // 이 실행의 질문을 기다린다. 접수 영수증을 내기 전에 부른다: 감독은 그 영수증을 받은 뒤에 보내므로 그 전에 온 틀은 이 실행의 것이 아니다.
  expect(runId: string, digest: string, epoch: number): void;
  // 온 질문. 거절되거나 잊으면 null이다. 오지 않으면 끝나지 않으므로 기다림의 상한은 부르는 쪽이 건다.
  take(runId: string): Promise<Uint8Array | null>;
  // 이 실행을 띄우면 안 되는 까닭. 없으면 null.
  refusal(runId: string): BriefRefusal | null;
  // 그 실행이 끝났다. 기다림과 바이트를 버린다. 던지지 않는다.
  forget(runId: string): void;
}

export interface BriefInbox extends BriefSource {
  // 소켓이 맞춘 지금 연결에서 받은 값 틀. 받은 뒤 그 배열의 소유는 우편함에 있다.
  offer(epoch: number, value: DecodedValue): void;
  dropEpoch(epoch: number): void;
}

interface Waiting {
  readonly runId: string;
  readonly digest: string;
  readonly epoch: number;
  bytes: Uint8Array | null;
  refused: BriefRefusal | null;
  wake: ((bytes: Uint8Array | null) => void) | null;
}

export function createBriefInbox(): BriefInbox {
  let waiting: Waiting | null = null;
  const of = (runId: string) => (waiting?.runId === runId ? waiting : null);
  const answer = (run: Waiting, bytes: Uint8Array | null) => {
    const wake = run.wake;
    run.wake = null;
    wake?.(bytes);
  };
  const refuse = (run: Waiting, reason: BriefRefusal) => {
    run.refused ??= reason;
    run.bytes?.fill(0);
    answer(run, null);
  };
  const drop = (run: Waiting) => {
    if (waiting === run) waiting = null;
    run.bytes?.fill(0);
    answer(run, null);
  };

  return {
    expect(runId, digest, epoch) {
      if (waiting !== null) drop(waiting);
      waiting = { runId, digest, epoch, bytes: null, refused: null, wake: null };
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
    forget(runId) {
      const run = of(runId);
      if (run !== null) drop(run);
    },
    offer(epoch, { id, digest, value }) {
      const run = waiting;
      const problem: BriefRefusal | null =
        run === null || epoch !== run.epoch
          ? null
          : id !== run.runId
            ? "brief_wrong_run"
            : run.bytes !== null
              ? "brief_duplicate"
              : digest !== run.digest || createHash("sha256").update(value).digest("hex") !== run.digest
                ? "brief_digest_mismatch"
                : null;
      if (run === null || epoch !== run.epoch || problem !== null || run.refused !== null) {
        value.fill(0);
        if (run !== null && problem !== null) refuse(run, problem);
        return;
      }
      run.bytes = value;
      answer(run, value);
    },
    dropEpoch(epoch) {
      if (waiting !== null && waiting.epoch === epoch) refuse(waiting, "brief_connection_closed");
    },
  };
}
