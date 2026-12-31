import { roleUsageOf } from "../../claude/role-usage.ts";
import { type Bodies, parsePrincipal, type Result, type Role, type STOP_EXITS } from "../../contract/v1/index.ts";
import type { ForwardInput, ReceiptOutcome } from "../dispatch/receipts.ts";

type End = { readonly role: Role; readonly runId: string } & (
  | { readonly result: Result }
  | { readonly exit: Exclude<(typeof STOP_EXITS)[number], "completed"> }
);

// 완료 영수증에는 결과 보고가 뒤따른다. 둘을 함께 세거나 같은 보고를 다시 세지 않는다.
export function acceptedWorkerEnd(forward: ForwardInput["forward"], outcome: ReceiptOutcome): End | null {
  if ((outcome.outcome !== "ack" && outcome.outcome !== "applied_without_ack") || outcome.delivery !== "new") return null;
  const { verified } = forward;
  if (!verified.ok) return null;
  const sender = parsePrincipal(verified.header.sender);
  if (sender?.kind !== "worker_executor") return null;
  if (verified.action === "receipt_stopped") {
    const { run_id: runId, exit } = verified.body as Bodies["receipt_stopped"];
    return exit === "completed" ? null : { role: sender.role, runId, exit };
  }
  if (verified.action !== "report_result") return null;
  const { run_id: runId, result } = verified.body as Bodies["report_result"];
  return { role: sender.role, runId, result };
}

export function roleUsage(forward: ForwardInput["forward"], outcome: ReceiptOutcome) {
  const end = acceptedWorkerEnd(forward, outcome);
  if (end === null || (end.role !== "code_author" && end.role !== "pr_review")) return null;
  const { runId, role } = end;
  const usage = "result" in end && end.result.role === role ? roleUsageOf(end.result) : null;
  // 흐름에서 센 입력은 토큰 상한을 켠 작성만 싣는다. 없으면 칸도 없다.
  const counted: Readonly<Record<string, number | string>> = usage?.counted === undefined ? {} : { counted: usage.counted ?? "unknown" };
  return { runId, role, used: usage?.used ?? "unknown", responses: usage?.responses ?? "unknown", output: usage?.output ?? "unknown", ...counted };
}
