// 자체 리뷰의 끝을 계약 v1의 결과로 적는다. 이름표의 뜻은 role.md에 있다.
// 리뷰어의 글은 지적의 제목만, 비밀 검사를 지난 것만 싣는다. 설명, 고치는 법, 파일 이름은 싣지 않는다.
import { limits as contract, type Result } from "../contract/v1/index.ts";
import { scanText } from "../secret-scan/scan.ts";
import { SERIOUS, SEVERITIES, type Severity } from "./instructions.ts";
import type { Finding, Receipt, Reviewer } from "./review.ts";

export type Stage = "request" | "state" | "bundle" | "source" | "secrets" | "material" | "reviewer" | "review" | "processes" | "output";

export interface Reviewed {
  readonly receipt: Receipt;
  // 영수증의 정규 바이트.
  readonly bytes: Uint8Array;
  readonly findings: readonly Finding[];
  // 묶음의 entries 차례 그대로의 경로.
  readonly paths: readonly string[];
}

export interface Ending<R = Reviewed> {
  readonly outcome: Result["outcome"];
  readonly stage: Stage;
  // 판정이 pass일 때만 null이다.
  readonly reason: string | null;
  readonly file?: number | null;
  // 걸린 보호 목록의 글자.
  readonly rule?: string | null;
  // 파일 시스템의 오류 코드, HTTP 상태, 비밀의 종류, 사용 한도가 풀리는 때(unix 초).
  readonly code?: string | null;
  // 리뷰어를 부른 뒤에만 있다.
  readonly reviewer?: Reviewer;
  // 판정이 있을 때만 있다.
  readonly reviewed?: R;
  // 실패한 뒤의 정리까지 실패했을 때 그 까닭.
  readonly cleanup?: string;
}

const WITHHELD = "withheld";
const LABEL_CHARS = 20;

const summaryOf = ({ stage, reason, reviewed }: Ending): string => {
  if (reviewed === undefined) return `${stage} 단계에서 멈췄다(${reason}). 리뷰하지 못했고 영수증이 없다.`;
  switch (reviewed.receipt.verdict) {
    case "pass":
      return "리뷰어가 변경을 통과시켰다. 영수증을 냈다.";
    case "changes_requested":
      return "리뷰어가 고칠 것을 찾았다. 통과가 아니다.";
    case "cannot_review":
      return "리뷰어가 판정하지 못했다. 통과가 아니다.";
  }
};

export function resultOf(ending: Ending): Result {
  const { outcome, stage, reason, file = null, rule = null, code = null, reviewer, reviewed, cleanup } = ending;
  const items: Result["items"] = [];
  const add = (label: string, text: string) => void items.push({ kind: "finding", text: `${label}: ${text}` });
  add("stage", stage);
  if (reason !== null) add("reason", reason);
  if (file !== null) add("file", String(file));
  if (rule !== null) add("rule", rule);
  if (code !== null) add("code", code);
  if (cleanup !== undefined) add("cleanup", cleanup);
  if (reviewer !== undefined) add("reviewer", `${reviewer.tool} ${reviewer.version} ${reviewer.model}`);
  if (reviewed !== undefined) {
    add("verdict", reviewed.receipt.verdict);
    // 작성 역할의 결과와 같은 꼴이라 receiptIn(src/author/result.ts)으로 잇는다.
    const text = Buffer.from(reviewed.bytes).toString("utf8");
    const size = contract.RESULT_ITEM_MAX_CHARS - LABEL_CHARS;
    const count = Math.ceil(text.length / size);
    for (let at = 0; at < count; at++) add(`receipt ${at + 1}/${count}`, text.slice(at * size, (at + 1) * size));
    addFindings(reviewed, contract.RESULT_MAX_ITEMS - items.length, add);
  }
  return { role: "pr_review", outcome, summary: summaryOf(ending), items, refs: [] };
}

// 결과에 실린 지적의 제목. 실린 차례 그대로이고, 가린 것은 뺀다.
export const titlesIn = ({ items }: Result): readonly string[] =>
  items.flatMap(({ text }) => {
    const title = /^finding \d+\/\d+: [^|]*\| (.*)$/s.exec(text)?.[1];
    return title === undefined || title === WITHHELD ? [] : [title];
  });

const COUNTS = new RegExp(`^findings: (\\d+) \\(${SEVERITIES.map((severity) => `${severity} (\\d+)`).join(", ")}\\)$`);
// 심각도마다의 지적 수. 글이 없거나 영수증의 수와 어긋나면 null이다. 항목의 상한 때문에 실리지 않은 지적이 있어 `finding` 항목을 세지 않는다.
export function severitiesIn({ items }: Result, { findings, serious }: Receipt): Readonly<Record<Severity, number>> | null {
  const [total, ...counts] = items.map(({ text }) => COUNTS.exec(text)).find((found) => found !== null)?.slice(1).map(Number) ?? [];
  const sum = (of: readonly Severity[]) => SEVERITIES.reduce((all, severity, at) => all + (of.includes(severity) ? counts[at]! : 0), 0);
  if (total !== findings || sum(SEVERITIES) !== findings || sum(SERIOUS) !== serious) return null;
  return Object.fromEntries(SEVERITIES.map((severity, at) => [severity, counts[at]!])) as Record<Severity, number>;
}

// 심각한 것부터 싣고, 자리가 모자라면 덜 심각한 것을 뺀 뒤 그 수를 적는다. 전체의 수는 늘 적는다.
function addFindings({ findings, paths }: Reviewed, room: number, add: (label: string, text: string) => void): void {
  const counts = SEVERITIES.map((severity) => `${severity} ${findings.filter((finding) => finding.severity === severity).length}`);
  add("findings", `${findings.length} (${counts.join(", ")})`);
  const sorted = SEVERITIES.flatMap((severity) => findings.filter((finding) => finding.severity === severity));
  const shown = sorted.slice(0, sorted.length <= room - 1 ? sorted.length : room - 2);

  const clean = (text: string) => scanText(text).verdict === "clean";
  const titles = shown.map(({ title }) => title.replaceAll("\t", " "));
  // 하나씩 깨끗한 글도 이으면 비밀의 꼴이 될 수 있다. 어느 것 때문인지 가를 수 없어 모두 가린다.
  const safe = titles.filter(clean);
  const isSplit = ![safe.join("\n"), safe.join("")].every(clean);
  for (const [at, { severity, path, side, from_line, to_line }] of shown.entries()) {
    const place = `file ${paths.indexOf(path) + 1} ${side}${from_line === null ? "" : ` ${from_line}-${to_line}`}`;
    add(`finding ${at + 1}/${findings.length}`, `${severity} ${place} | ${isSplit || !clean(titles[at]!) ? WITHHELD : titles[at]}`);
  }
  if (shown.length < sorted.length) add("findings_left_out", String(sorted.length - shown.length));
}
