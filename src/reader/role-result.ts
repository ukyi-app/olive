// 읽기 실행의 끝을 계약 v1의 결과로 적는다. 항목의 이름표는 닫힌 목록이고 뜻은 role.md에 있다.
// 작업자의 글은 표시로 싼 채 summary에만 싣는다. 항목에는 닫힌 이름, 코드가 매긴 참조, 커밋, 수만 든다.
import { limits as contract, type Result } from "../contract/v1/index.ts";
import type { Batch, Source } from "./batch.ts";
import type { IssueState, Omitted } from "./collect.ts";
import type { BodyView, Claim } from "./result.ts";

export const STAGES = ["request", "collect", "reader", "result"] as const;
export type Stage = (typeof STAGES)[number];

export const NO_NOTE = "작업자가 덧붙인 글은 없다.";
// 항목의 수에 상한이 있어 묶어 싣는다. 종류마다 가장 긴 것이 이만큼 모여도 항목 하나의 글자 상한에 든다.
const PER_ITEM = { claims: 5, sources: 9, omitted: 10 } as const;

type Item = Result["items"][number];
const item = (label: string, text: string): Item => ({ kind: "finding", text: `${label}: ${text}` });
const grouped = (label: keyof typeof PER_ITEM, texts: readonly string[]): Item[] => {
  const size = PER_ITEM[label];
  return Array.from({ length: Math.ceil(texts.length / size) }, (_, at) => item(label, texts.slice(at * size, (at + 1) * size).join("; ")));
};
const claimText = ({ kind, ref, from_line, to_line }: Claim): string => `${kind} ${ref} ${from_line}-${to_line}`;
const sourceText = ({ ref, kind, author }: Source): string => `${ref} ${kind} ${author}`;
// 이슈의 글에는 커밋이 없어 none이다.
const headOf = ({ sources }: Batch): string => sources.flatMap(({ place }) => ("commit" in place ? [place.commit] : []))[0] ?? "none";

// retryAt은 epoch 밀리초로 받아, code에 싣는 모델 한도의 시각과 같은 unix 초로 적는다.
export function failedResult(stage: Stage, reason: string, code: string | null = null, retryAt: number | null = null): Result {
  return {
    role: "isolated_reader",
    outcome: "failed",
    summary: `${stage} 단계에서 멈췄다(${reason}). 읽은 결과를 내지 않았다.`,
    items: [
      item("stage", stage),
      item("reason", reason),
      ...(code === null ? [] : [item("code", code)]),
      ...(retryAt === null ? [] : [item("retry_at", String(Math.ceil(retryAt / 1000)))]),
    ],
    refs: [],
  };
}

// 뺀 것을 부분과 까닭으로 더한다. 수 뒤의 +는 GitHub가 수를 알려 주지 않은 것이 더 있을 수 있다는 뜻이다.
function omittedTexts({ sources }: Batch, omitted: readonly Omitted[]): string[] {
  const sums = new Map<string, { readonly count: number; readonly open: boolean }>();
  for (const { part, reason, count } of omitted) {
    const name = `${part} ${reason}`;
    const sum = sums.get(name) ?? { count: 0, open: false };
    sums.set(name, { count: sum.count + (count ?? 0), open: sum.open || count === null });
  }
  const noDiff = omitted.some(({ part }) => part === "files") && !sources.some(({ kind }) => kind === "pull_request_diff");
  return [...(noDiff ? ["no_diff"] : []), ...Array.from(sums, ([name, { count, open }]) => `${name} ${count}${open ? "+" : ""}`)];
}

// 작업자가 읽지 못했다고 한 결과(not_read)는 모양이 맞아도 failed다. 싼 글이 summary의 상한을 넘으면 null이다: 자르면 닫는 표시가 사라져 뒤의 글까지 작업자의 말이 된다.
export function readResult({ batch, omitted, issue_state }: { readonly batch: Batch; readonly omitted: readonly Omitted[]; readonly issue_state?: IssueState | undefined }, { head, note }: BodyView): Result | null {
  const { status, kind, counts, claims } = head;
  const summary = note ?? NO_NOTE;
  if ([...summary].length > contract.RESULT_SUMMARY_MAX_CHARS) return null;
  const missing = omittedTexts(batch, omitted);
  return {
    role: "isolated_reader",
    outcome: status === "not_read" ? "failed" : "completed",
    summary,
    items: [
      ...(status === "not_read" ? [item("stage", "reader" satisfies Stage), item("reason", status)] : []),
      item("batch", batch.id),
      item("head", headOf(batch)),
      ...(issue_state === undefined ? [] : [item("issue_state", issue_state)]),
      item("status", status),
      item("kind", kind),
      item("counts", `sources ${counts.sources}, cited ${counts.cited}, claims ${counts.claims}`),
      ...grouped("sources", batch.sources.map(sourceText)),
      // 뺀 것이 없을 때도 적는다. 항목이 없으면 빠뜨린 것인지 없는 것인지 가를 수 없다.
      ...grouped("omitted", missing.length === 0 ? ["none"] : missing),
      ...grouped("claims", claims.map(claimText)),
    ],
    refs: [],
  };
}
