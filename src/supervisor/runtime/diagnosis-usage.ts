// 진단 한 번이 쓴 토큰과 응답 수의 한 줄(diagnosis_usage). 장부가 처음 받은 보고 ID에서만 남긴다. 같은 결과가 다른 보고 ID로 오면 줄이 둘이므로 세는 쪽이 실행 ID로 하나만 센다.
// 싣는 것은 실행 ID, 수, 닫힌 이름뿐이다. 결과의 글, 부탁의 글, 계정은 싣지 않는다. 읽는 법은 src/diagnosis/diagnosis.md의 "쓴 토큰의 기록"이다.
import { parsePrincipal, type Result, STOP_EXITS } from "../../contract/v1/index.ts";
import { failureOf, usageOf } from "../../diagnosis/failure.ts";
import type { Stop } from "../../diagnosis/limits.ts";
import type { Verdict } from "../accounts/judge.ts";
import type { ForwardInput, ReceiptOutcome } from "../dispatch/receipts.ts";

const UNKNOWN = "unknown";
type Count = number | typeof UNKNOWN;
type StopExit = Exclude<(typeof STOP_EXITS)[number], "completed">;

export type DiagnosisUsageNote = {
  readonly runId: string;
  readonly used: Count;
  readonly responses: Count;
  readonly output: Count;
  readonly queries: Count;
  // 프로그램이 멈춘 까닭(limits.ts의 STOPS), 모델이 실패했으면 그 판정, 결과 없이 끝났으면 종료 영수증의 이름이다.
  readonly stop: Stop | Verdict["cause"] | StopExit | "none" | typeof UNKNOWN;
};

// 장부가 받은 보고 하나에서 남길 줄. 진단의 끝이 아니면 null이다. 결과를 낸 실행(completed)은 종료 영수증이 아니라 결과 보고에서 남긴다.
export function diagnosisUsage(forward: ForwardInput["forward"], outcome: ReceiptOutcome): DiagnosisUsageNote | null {
  if ((outcome.outcome !== "ack" && outcome.outcome !== "applied_without_ack") || outcome.delivery !== "new") return null;
  const { verified } = forward;
  if (!verified.ok) return null;
  const sender = parsePrincipal(verified.header.sender);
  if (sender?.kind !== "worker_executor" || sender.role !== "diagnosis") return null;
  const nothing = { used: UNKNOWN, responses: UNKNOWN, output: UNKNOWN, queries: UNKNOWN } as const;
  if (verified.action === "receipt_stopped") {
    const { run_id: runId, exit } = verified.body as { readonly run_id: string; readonly exit: (typeof STOP_EXITS)[number] };
    return exit === "completed" ? null : { runId, ...nothing, stop: exit };
  }
  if (verified.action !== "report_result") return null;
  const { run_id: runId, result } = verified.body as { readonly run_id: string; readonly result: Result };
  const usage = usageOf(result);
  if (usage === null) return { runId, ...nothing, stop: failureOf(result)?.cause ?? UNKNOWN };
  const { used, responses, output, queries, stop } = usage;
  return { runId, used: used ?? UNKNOWN, responses: responses ?? UNKNOWN, output: output ?? UNKNOWN, queries: queries ?? UNKNOWN, stop: stop ?? "none" };
}
