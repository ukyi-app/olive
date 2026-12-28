// 출력 하나를 다시 내기 규칙(outputs.ts의 retryStep)대로 끝까지 따라가는 루프. 생산자가 한 번 낸 결과에서 시작해, 걸음마다 지금의 접수·두
// 세대를 다시 읽고 retryStep이 고른 한 걸음(같은 job_id로 묻기, 같은 본문 다시 내기, 새로 내기, 기다리기)을 한다. 끝은 넷이다: 현관이
// 확정했다(done), 규칙이 버렸다(discarded), 생산자가 더 내지 않는다고 했다(halted), 쉼 포트가 그만하라고 했다(paused_out).
//
// 숫자를 갖지 않는다. 걸음 사이의 쉼과 그만둘 때는 조립이 쉼 포트(pause)로 정한다. 현관 답을 기다리는 시간은 링크의 값(조립이 링크에
// 넘긴 replyWaitMs)이 정하고 이 루프는 그 값을 보지 않는다.
// 함정: 루프 자체에는 걸음 수·시각 상한이 없다. 끝남은 쉼 포트가 정하므로(false나 던짐), 조립에 잇는 쪽이 쉼 포트에 상한을 둔다. 늘 true인
// 쉼 포트로는 정지 중 wait가 끝나지 않는다.
// 함정: 모든 걸음 앞에 쉼 포트를 부른다. 장부가 같은 거절을 되풀이해도(접수 문은 열렸는데 장부가 닫힘) 쉼 없이 새로 내기를 되풀이하지 않게
// 하는 자리다.
// 기록은 갈래 이름뿐이다(본문·내용 없음). 바로 답은 확정인데 게시 반영을 장부가 거절한 갈래(PR 번호가 안 적혔을 수 있음)를 따로 남긴다:
// 재시작 복원 4단계가 메우지만, 사실이 먼저 posted로 확정한 게시의 번호는 4단계가 묻지 않는다.
import type { Ledger } from "../../ledger/index.ts";
import type { IntakeGate } from "./effects.ts";
import { type OutputAttempt, type OutputOutcome, type RetryNow, type RetryStep, retryStep } from "./outputs.ts";

// 생산자의 걸음이 내는 값. 송신기의 결과에 더해:
// - halt: 생산자가 이 출력을 더 내지 않는다(거절·거둠). 규칙을 보지 않고 끝낸다.
// - unknown: 생산자가 장부·보관소를 읽지 못해 낸 결과가 없다. 기다린 뒤 처음 걸음(fresh)부터 다시 본다.
export type RetryInput = OutputOutcome | { readonly kind: "halt"; readonly reason: string } | { readonly kind: "unknown"; readonly stage: string };

export interface RetryPorts {
  // 같은 job_id를 묻는다(retryStep의 lookup).
  readonly lookup: (attempt: OutputAttempt) => Promise<RetryInput>;
  // 같은 본문을 다시 낸다(resend).
  readonly resend: (attempt: OutputAttempt) => Promise<RetryInput>;
  // 처음 걸음을 다시 한다(new_job, 그리고 unknown 뒤). 송신기만 쓰는 생산자는 새 job_id로 내고, 호출 키를 가진 생산자는 같은 호출 키로 다시 불러
  // 장부의 등록을 찾게 한다(등록이 있으면 새 job_id를 만들지 않는다).
  readonly fresh: () => Promise<RetryInput>;
  // 지금의 접수와 두 세대. 던지면 모름(wait)이다.
  readonly now: () => RetryNow;
  // 다음 걸음 앞의 쉼. round는 1부터 센 걸음 차례다. fresh는 이 출력을 내려면 처음 걸음부터 해야 하는가다(startsOver). false면 더 걷지 않는다(끝내는 중 등).
  // 던지면 false다.
  readonly pause: (step: Exclude<RetryStep, "done" | "discard">, round: number, fresh: boolean) => Promise<boolean>;
  // 기록 한 줄. 던져도 무시한다.
  readonly observe?: (note: RetryNote) => void;
}

export type RetryNote =
  | { readonly kind: "step"; readonly step: RetryStep; readonly outcome: RetryInput["kind"]; readonly reason: string | null }
  | { readonly kind: "publication_unsettled"; readonly reason: string };

export type RetryEnd =
  | { readonly kind: "done" | "discarded"; readonly last: OutputOutcome }
  | { readonly kind: "halted"; readonly reason: string }
  | { readonly kind: "paused_out"; readonly last: RetryInput };

const UNKNOWN_NOW: RetryNow = { intakeOpen: false, stopGeneration: null, executionGeneration: null };

// 조립의 접수 문과 장부의 실행 세대로 RetryNow를 읽는다. 하나라도 읽지 못하면 그 칸은 모름(null·닫힘)이다.
export function gateRetryNow(gate: IntakeGate, ledger: Pick<Ledger, "runEpoch">): () => RetryNow {
  return () => {
    try {
      const open = gate.intakeOpen() === true;
      const stop = gate.stopGeneration();
      const epoch = ledger.runEpoch();
      return { intakeOpen: open, stopGeneration: Number.isSafeInteger(stop) ? stop : null, executionGeneration: epoch.known ? epoch.value : null };
    } catch {
      return UNKNOWN_NOW;
    }
  };
}

// 접수가 열리고 세대가 그대로면 다음 걸음이 처음 걸음(fresh)인가. 걸음의 이름으로는 가르지 못한다: 접수가 닫힌 동안에는 등록하지 못한 글도, 등록한 글도 wait다.
function startsOver(last: Exclude<RetryInput, { kind: "halt" }>): boolean {
  if (last.kind === "unknown") return true;
  const { stopGeneration, executionGeneration } = last.kind === "not_prepared" ? { stopGeneration: 0, executionGeneration: 1 } : last.attempt;
  return retryStep(last, { intakeOpen: true, stopGeneration, executionGeneration }) === "new_job";
}

function reasonOf(input: RetryInput): string | null {
  if (input.kind === "answered") return input.status.state;
  if (input.kind === "unanswered") return input.cause;
  if (input.kind === "unknown") return input.stage;
  return input.reason;
}

export async function runOutputRetry(first: RetryInput, ports: RetryPorts): Promise<RetryEnd> {
  const note = (value: RetryNote) => {
    try {
      ports.observe?.(value);
    } catch {
      // 기록 실패는 일에 영향을 주지 않는다.
    }
  };
  const read = (): RetryNow => {
    try {
      return ports.now();
    } catch {
      return UNKNOWN_NOW;
    }
  };
  let last = first;
  for (let round = 1; ; round += 1) {
    if (last.kind === "halt") return { kind: "halted", reason: last.reason };
    if (last.kind === "answered" && last.publication?.kind === "refused") note({ kind: "publication_unsettled", reason: last.publication.reason });
    const step: RetryStep = last.kind === "unknown" ? "wait" : retryStep(last, read());
    note({ kind: "step", step, outcome: last.kind, reason: reasonOf(last) });
    if (step === "done" || step === "discard") return { kind: step === "done" ? "done" : "discarded", last: last as OutputOutcome };
    let go: boolean;
    try {
      go = (await ports.pause(step, round, startsOver(last))) === true;
    } catch {
      go = false;
    }
    if (!go) return { kind: "paused_out", last };
    // wait 뒤에는 같은 결과로 규칙을 다시 본다(다시 열렸으면 그때 고른 걸음을 한다). unknown 뒤에는 처음 걸음부터다.
    if (step === "wait") {
      if (last.kind === "unknown") last = await ports.fresh();
      continue;
    }
    const previous = last as Exclude<OutputOutcome, { kind: "not_prepared" }>;
    last = step === "lookup" ? await ports.lookup(previous.attempt) : step === "resend" ? await ports.resend(previous.attempt) : await ports.fresh();
  }
}
