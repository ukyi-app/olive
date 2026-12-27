// 세션 실행기가 알린 턴의 끝(report_hook_event의 Stop, StopFailure)을 두는 감독의 메모리. 계정 상태를 짐작하는 신호라 감독이 다시 뜨면 잃어도 된다.
// 장부에 적지 않는다: 장부는 쓰기가 한 번 실패하면 접수를 닫으므로, 잃어도 되는 이 보고가 이미 넣은 말의 답과 실패 안내를 잃게 한다.
// 받음 확인(ack)도 내지 않는다: 만들려면 정지 세대를 장부에서 읽어야 하고, 받은 세션은 그 nonce를 파일에 적어야 한다. 그래서 실행기는 연결이 다시
// 맞춰질 때마다 마지막 보고를 또 보낸다. 읽는 쪽은 이 신호가 한 번만 온다고 가정하지 않는다(session-loop.md "턴의 끝 보고").
// 값은 계약의 이름·식별자·시각뿐이고 본체의 주장이다. 낸 실행기가 그 실행의 지정 실행기인지도 보지 않으므로 읽는 쪽이 executorId로 대조한다.
import { limits, type Verified } from "../../contract/v1/index.ts";

type TurnEndReport = Extract<Verified, { action: "report_hook_event" }>;

// 메모리에 두는 보고인가. 같은 동작의 UserPromptSubmit은 턴의 끝이 아니라서 다른 보고처럼 장부로 간다. nonce를 어디에 적을지(connections.ts)와
// 답 줄이 어디로 넘길지(answers.ts)가 갈라지지 않게 두 곳이 이 함수를 쓴다. 봉투를 검증하기 전의 값도 받는다.
export function isTurnEnd(action: unknown, body: unknown): boolean {
  if (action !== "report_hook_event" || typeof body !== "object" || body === null) return false;
  const event = (body as { event?: unknown }).event;
  return event === "Stop" || event === "StopFailure";
}

// 실행 하나에서 쥐는 최근 보고의 수와, 보고를 쥐는 최근 실행의 수. 넘으면 오래된 것부터 버린다.
export const TURN_ENDS_PER_RUN = 16;
export const TURN_END_RUNS_MAX = 4;

export interface TurnEnd {
  readonly reportId: string;
  readonly executorId: string;
  readonly runId: string;
  readonly runGeneration: number;
  // 세션 실행기는 턴을 모르면 보고의 ID를 턴의 자리에 싣는다(src/session/peer.ts). 그때는 null이다.
  readonly turnId: string | null;
  readonly event: TurnEndReport["body"]["event"];
  readonly error: TurnEndReport["body"]["error"];
  // 실행기의 시계와 감독의 시계다. 서로 빼지 않는다.
  readonly observedAt: number;
  readonly receivedAt: number;
}

// early: 앞 감독이 이미 받은 봉투의 되풀이일 수 있어 두지 않았다. 벽시계가 뒤로 간 채 다시 뜨면 되풀이도 kept가 된다.
export type TurnEndTake = "kept" | "duplicate" | "early";

export interface TurnEnds {
  take(report: TurnEndReport, now: number): TurnEndTake;
  // 그 실행의 최근 보고(받은 차례)와, 상한을 넘어 그 실행에서 버린 수. 읽기만 한다.
  recent(runId: string): { readonly ends: readonly TurnEnd[]; readonly dropped: number };
  // 이 감독이 뜬 뒤 버린 수 전부(버린 실행의 것까지).
  dropped(): number;
}

// since는 이 감독이 뜬 시각(장부의 시계)이다. 이 보고의 nonce는 메모리에만 있어 앞 감독이 받은 봉투를 알아보지 못한다. 계약은 now + CLOCK_SKEW_MS까지
// 앞선 봉투를 받으므로, 발행 시각이 since + CLOCK_SKEW_MS보다 뒤인 봉투만 앞 감독이 받은 적이 없다고 말할 수 있다.
export function createTurnEnds(since: number): TurnEnds {
  const runs = new Map<string, { ends: TurnEnd[]; dropped: number }>();
  let dropped = 0;
  return {
    take({ header, body }, now) {
      if (header.issued_at <= since + limits.CLOCK_SKEW_MS) return "early";
      const run = runs.get(body.run_id) ?? { ends: [], dropped: 0 };
      if (run.ends.some((end) => end.reportId === body.report_id)) return "duplicate";
      run.ends.push(
        Object.freeze({
          reportId: body.report_id,
          executorId: header.sender,
          runId: body.run_id,
          runGeneration: header.run_generation,
          turnId: body.prompt_id === body.report_id ? null : body.prompt_id,
          event: body.event,
          error: body.error,
          observedAt: body.observed_at,
          receivedAt: now,
        }),
      );
      if (run.ends.length > TURN_ENDS_PER_RUN) {
        run.ends.shift();
        run.dropped += 1;
        dropped += 1;
      }
      // 다시 넣어 가장 최근 실행으로 옮긴다.
      runs.delete(body.run_id);
      runs.set(body.run_id, run);
      if (runs.size > TURN_END_RUNS_MAX) {
        const [oldest, { ends }] = runs.entries().next().value!;
        runs.delete(oldest);
        dropped += ends.length;
      }
      return "kept";
    },
    recent(runId) {
      const run = runs.get(runId);
      return { ends: [...(run?.ends ?? [])], dropped: run?.dropped ?? 0 };
    },
    dropped: () => dropped,
  };
}
