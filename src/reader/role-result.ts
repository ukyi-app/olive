// 읽기 실행의 끝을 계약 v1의 결과로 적는다. 항목의 이름표는 닫힌 목록이고 뜻은 role.md에 있다.
// 작업자의 글은 표시로 싼 채 summary에만 싣는다. 항목에는 닫힌 이름, 코드가 매긴 참조, 수만 든다.
import { limits as contract, type Result } from "../contract/v1/index.ts";
import type { Batch } from "./batch.ts";
import type { BodyView, Claim } from "./result.ts";

export type Stage = "request" | "reader" | "result";

const NO_NOTE = "읽기를 마쳤다. 작업자가 덧붙인 글은 없다.";
// 항목의 수에 상한이 있어 주장을 묶어 싣는다. 가장 긴 주장 다섯 개도 항목 하나에 든다.
const CLAIMS_PER_ITEM = 5;

const item = (label: string, text: string): Result["items"][number] => ({ kind: "finding", text: `${label}: ${text}` });
const claimText = ({ kind, ref, from_line, to_line }: Claim): string => `${kind} ${ref} ${from_line}-${to_line}`;

export function failedResult(stage: Stage, reason: string, code: string | null = null): Result {
  return {
    role: "isolated_reader",
    outcome: "failed",
    summary: `${stage} 단계에서 멈췄다(${reason}). 읽은 결과를 내지 않았다.`,
    items: [item("stage", stage), item("reason", reason), ...(code === null ? [] : [item("code", code)])],
    refs: [],
  };
}

// 작업자가 읽지 못했다고 한 결과(not_read)는 모양이 맞아도 failed다. 싼 글이 summary의 상한을 넘으면 null이다: 자르면 닫는 표시가 사라져 뒤의 글까지 작업자의 말이 된다.
export function readResult({ id }: Batch, { head, note }: BodyView): Result | null {
  const { status, kind, counts, claims } = head;
  const summary = note ?? NO_NOTE;
  if ([...summary].length > contract.RESULT_SUMMARY_MAX_CHARS) return null;
  const groups = Array.from({ length: Math.ceil(claims.length / CLAIMS_PER_ITEM) }, (_, at) => claims.slice(at * CLAIMS_PER_ITEM, (at + 1) * CLAIMS_PER_ITEM));
  return {
    role: "isolated_reader",
    outcome: status === "not_read" ? "failed" : "completed",
    summary,
    items: [
      ...(status === "not_read" ? [item("stage", "reader" satisfies Stage), item("reason", status)] : []),
      item("batch", id),
      item("status", status),
      item("kind", kind),
      item("counts", `sources ${counts.sources}, cited ${counts.cited}, claims ${counts.claims}`),
      ...groups.map((group) => item("claims", group.map(claimText).join("; "))),
    ],
    refs: [],
  };
}
