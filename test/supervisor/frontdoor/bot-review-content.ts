// 현관(homelab-bot)이 PR 리뷰의 내용을 받을 때 하는 검사를 손으로 옮긴 것이다. 원본은 homelab-bot 저장소의 src/front-review-content.ts다.
// 제품의 readReviewContent를 부르지 않는다: 두 저장소의 규칙이 갈라졌을 때 이 대역이 제품을 따라가면 시험이 통과한다.
const SEVERITIES = ["P0", "P1", "P2", "P3"] as const;
const HIDDEN = /[\p{Cf}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}\p{Cs}]/u;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const CONTROL_IN_DETAIL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;

type Fields = Record<string, unknown>;
const isText = (value: unknown, min: number, max: number, control = CONTROL) => typeof value === "string" && [...value].length >= min && [...value].length <= max && !HIDDEN.test(value) && !control.test(value);
const isPositive = (value: unknown) => Number.isSafeInteger(value) && (value as number) > 0;
const isCount = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= 100_000;
const hasExactly = (value: unknown, names: readonly string[]): value is Fields => typeof value === "object" && value !== null && JSON.stringify(Object.keys(value)) === JSON.stringify(names);

function isFinding(value: unknown): value is Fields & { severity: string } {
  if (!hasExactly(value, ["severity", "path", "from_line", "to_line", "title", "detail", "cut"])) return false;
  const { severity, path, from_line: from, to_line: to, title, detail, cut } = value;
  const isPlace = from === null || to === null ? from === to : isPositive(from) && isPositive(to) && (from as number) <= (to as number);
  const isWritten = title === null || detail === null ? title === detail && cut === false : isText(title, 1, 120) && isText(detail, 0, 1_000, CONTROL_IN_DETAIL) && (detail !== "" || cut === true);
  return (SEVERITIES as readonly unknown[]).includes(severity) && isText(path, 1, 500) && isPlace && isWritten && typeof cut === "boolean";
}

// 현관이 받을 내용이면 읽은 값, 아니면 null이다.
export function botReads(bytes: Uint8Array): Fields | null {
  if (bytes.length > 32_768) return null;
  const review: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
  if (!hasExactly(review, ["v", "repository", "repository_id", "number", "head_commit", "verdict", "counts", "left_out", "omitted", "findings"])) return null;
  const { v, repository, repository_id, number, head_commit, verdict, counts, left_out, omitted, findings } = review;
  if (v !== 1 || !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/.test(String(repository)) || !isPositive(repository_id) || !isPositive(number) || !/^[0-9a-f]{40}$/.test(String(head_commit))) return null;
  if (!hasExactly(counts, SEVERITIES) || !hasExactly(omitted, ["binary", "rules"]) || ![...Object.values(counts), ...Object.values(omitted), left_out].every(isCount)) return null;
  if (!Array.isArray(findings) || findings.length > 20 || !findings.every(isFinding)) return null;
  const numbers = counts as Record<string, number>;
  const total = SEVERITIES.reduce((sum, severity) => sum + numbers[severity]!, 0);
  if (total !== findings.length + (left_out as number) || SEVERITIES.some((severity) => findings.filter((each) => each.severity === severity).length > numbers[severity]!)) return null;
  if (verdict === "changes_requested" ? total === 0 : verdict === "pass" ? numbers.P0! + numbers.P1! > 0 : verdict !== "cannot_review") return null;
  return Buffer.from(JSON.stringify(review), "utf8").equals(bytes) ? review : null;
}
