// 공개 PR 리뷰의 끝을 계약 v1의 결과로 적고, 그 결과를 다시 읽는다. 꼴과 이름표의 뜻은 pull.md에 있다.
// 지적의 글은 PR에 달릴 글이라 제목과 설명을 싣는다. 모델이 남의 코드를 보고 쓴 글이므로 비밀 검사를 지난 것만 싣고, 읽는 쪽도 믿지 않는 글로 다룬다.
import { canonicalJson, limits as contract, type Result } from "../contract/v1/index.ts";
import { decodeJson, fieldsOf, oneOf, positive, settle, stringOf } from "../reader/strict.ts";
import { scanText } from "../secret-scan/scan.ts";
import { SEVERITIES, type Severity, VERDICTS } from "./instructions.ts";
import { changeDigest, type PullRequest } from "./pull-request.ts";
import type { Ending } from "./result.ts";
import type { Finding, Reviewer, Verdict } from "./review.ts";

type LeftOut = { readonly binary: number; readonly rules: number };
export interface PullReviewed {
  // 리뷰한 변경의 이름(changeDigest).
  readonly change: string;
  readonly verdict: Verdict;
  readonly findings: readonly Finding[];
  readonly left_out: LeftOut;
}
export type PullEnding = Ending<PullReviewed> & { readonly reviewer: Reviewer; readonly reviewed: PullReviewed };
export const isPullEnding = (ending: Ending | PullEnding): ending is PullEnding => ending.reviewed !== undefined && "change" in ending.reviewed;

// 결과에 실은 지적 하나. 줄이 null이면 파일 전체에 대한 지적이다. title과 detail이 null이면 비밀로 보여 글을 싣지 않은 것이다.
export interface PullFinding {
  readonly severity: Severity;
  readonly path: string;
  readonly from_line: number | null;
  readonly to_line: number | null;
  readonly title: string | null;
  readonly detail: string | null;
  // 설명의 뒤를 잘랐다.
  readonly cut: boolean;
}

const SUMMARY: Readonly<Record<Verdict, string>> = {
  pass: "PR을 리뷰했고 P0·P1 지적은 없었다.",
  changes_requested: "PR을 리뷰했고 고칠 것을 찾았다.",
  cannot_review: "리뷰어가 PR을 판정하지 못했다.",
};
const LABEL_CHARS = 20;
const isClean = (text: string): boolean => scanText(text).verdict === "clean";
const countsOf = (severities: readonly Severity[]): string => SEVERITIES.map((severity) => `${severity} ${severities.filter((each) => each === severity).length}`).join(", ");

export function pullResultOf({ outcome, stage, reason, reviewer, reviewed }: PullEnding): Result {
  const { change, verdict, findings, left_out: { binary, rules } } = reviewed;
  const item = (label: string, text: string): Result["items"][number] => ({ kind: "finding", text: `${label}: ${text}` });
  const head = [
    item("stage", stage),
    ...(reason === null ? [] : [item("reason", reason)]),
    item("reviewer", `${reviewer.tool} ${reviewer.version} ${reviewer.model}`),
    item("change", change),
    item("verdict", verdict),
    item("omitted", `binary ${binary}, rules ${rules}`),
    item("findings", `${findings.length} (${countsOf(findings.map(({ severity }) => severity))})`),
  ];
  const build = (texts: readonly string[]): Result => ({
    role: "pr_review", outcome, summary: SUMMARY[verdict], refs: [],
    items: [...head, ...texts.map((text, at) => item(`finding ${at + 1}`, text)), ...(texts.length < findings.length ? [item("findings_left_out", String(findings.length - texts.length))] : [])],
  });
  const fits = (result: Result) => result.items.length <= contract.RESULT_MAX_ITEMS && Buffer.byteLength(canonicalJson(result)) <= contract.RESULT_MAX_BYTES;
  const fitted = (texts: readonly string[]): Result => {
    let shown = texts.length;
    while (!fits(build(texts.slice(0, shown)))) shown--;
    return build(texts.slice(0, shown));
  };
  const sorted = SEVERITIES.flatMap((severity) => findings.filter((finding) => finding.severity === severity));
  // 감독은 받은 결과를 같은 검사로 가리고 보관한다. 거기서 걸리면 지적의 꼴이 깨지므로, 실을 모습 그대로 다시 보고 걸리면 글을, 그래도 걸리면 지적을 뺀다.
  const tries = [textsOf(sorted), textsOf(sorted, false), []].map(fitted);
  return tries.find(({ summary, items }) => isClean([summary, ...items.map(({ text }) => text)].join("\n"))) ?? tries.at(-1)!;
}

// 지적마다의 글. 경로가 길거나 비밀로 보여 어디인지 적을 수 없는 지적은 뺀다.
function textsOf(findings: readonly Finding[], withText = true): readonly string[] {
  // 자르기 전의 글을 본다. 자른 뒤에는 비밀을 알아볼 단서가 잘려 나가고 값만 남을 수 있다.
  const isSafe = ({ title, detail }: Finding) => isClean(`${title}\n${detail}`);
  // 하나씩 깨끗한 글도 이으면 비밀의 꼴이 될 수 있다. 어느 것 때문인지 가를 수 없어 모두 가린다.
  const safe = findings.filter(isSafe).flatMap(({ title, detail }) => [title, detail]);
  const isSplit = ![safe.join("\n"), safe.join("")].every(isClean);
  return findings.flatMap((finding) => {
    const text = isClean(finding.path) ? itemText(finding, withText && !isSplit && isSafe(finding)) : null;
    return text === null ? [] : [text];
  });
}

function itemText({ severity, path, from_line, to_line, title, detail }: Finding, isSafe: boolean): string | null {
  const max = contract.RESULT_ITEM_MAX_CHARS - LABEL_CHARS;
  const sizeOf = (text: string) => [...text].length;
  const write = (more: Pick<PullFinding, "title" | "detail" | "cut">) => canonicalJson({ severity, path, from_line, to_line, ...more } satisfies PullFinding);
  const withheld = write({ title: null, detail: null, cut: false });
  if (!isSafe) return sizeOf(withheld) <= max ? withheld : null;
  let room = max - sizeOf(write({ title, detail: "", cut: false }));
  if (room < 0) return null;
  const chars = [...detail];
  // 따옴표와 줄바꿈은 JSON에서 두 글자가 된다.
  const end = chars.findIndex((char) => (room -= sizeOf(JSON.stringify(char)) - 2) < 0);
  return write(end === -1 ? { title, detail, cut: false } : { title, detail: chars.slice(0, end).join(""), cut: true });
}

export interface PullReview {
  readonly verdict: Verdict;
  // 지적 전체의 수. findings에 실린 것보다 많을 수 있다.
  readonly severities: Readonly<Record<Severity, number>>;
  readonly omitted: LeftOut;
  readonly findings: readonly PullFinding[];
  readonly findings_left_out: number;
}

const COUNTS = new RegExp(`^(\\d+) \\(${SEVERITIES.map((severity) => `${severity} (\\d+)`).join(", ")}\\)$`);
// 부탁과 짝이 맞는 리뷰의 결과를 읽는다. 다른 변경의 결과이거나, 판정이 없거나, 앞뒤가 어긋나면(빠진 것이나 심각한 지적이 있는 통과도) null이다.
export function readPullResult({ outcome, items }: Result, request: PullRequest): PullReview | null {
  const valuesOf = (label: string) => items.flatMap(({ text }) => (text.startsWith(`${label}: `) ? [text.slice(label.length + 2)] : []));
  const only = (label: string): string => {
    const values = valuesOf(label);
    return values.length === 1 ? values[0]! : "";
  };
  const verdict = VERDICTS.find((name) => name === only("verdict"));
  const [total, ...counts] = COUNTS.exec(only("findings"))?.slice(1).map(Number) ?? [];
  const omitted = /^binary (\d+), rules (\d+)$/.exec(only("omitted"));
  if (verdict === undefined || total === undefined || omitted === null || only("change") !== changeDigest(request)) return null;
  if (outcome !== (verdict === "cannot_review" ? "failed" : "completed")) return null;
  const read = settle(() => ({ findings: findingsIn(items) }));
  if (!read.ok) return null;
  const { findings } = read;
  const left = valuesOf("findings_left_out").map(Number);
  const findings_left_out = total - findings.length;
  if (left.length > 1 || (left[0] ?? 0) !== findings_left_out || counts.reduce((sum, each) => sum + each, 0) !== total) return null;
  const severities = Object.fromEntries(SEVERITIES.map((severity, at) => [severity, counts[at]!])) as Record<Severity, number>;
  // 뺀 지적이 있을 수 있어 수가 같을 필요는 없다. 실린 것이 선언보다 많으면, P1을 실은 채 심각한 지적이 없다고 말하는 결과가 된다.
  if (SEVERITIES.some((severity) => findings.filter((finding) => finding.severity === severity).length > severities[severity])) return null;
  // 역할의 검사(review.ts의 checkReview)가 버리는 판정이다. 여기까지 왔으면 역할이 낸 것이 아니다.
  const [binary, rules] = [Number(omitted[1]), Number(omitted[2])];
  if (verdict === "pass" && severities.P0 + severities.P1 + binary + rules > 0) return null;
  if (verdict === "changes_requested" && total === 0) return null;
  return { verdict, severities, omitted: { binary, rules }, findings, findings_left_out };
}

const findingsIn = (items: Result["items"]): readonly PullFinding[] =>
  items.flatMap(({ text }) => {
    const found = /^finding \d+: (.*)$/s.exec(text);
    return found === null ? [] : [findingOf(found[1]!)];
  });

// 결과에 실린 지적의 글을 읽는 차례마다 늘어놓은 것. 실린 모습 그대로라 설명은 잘린 것이고, 가린 글은 없다.
export function textsIn({ items }: Result): readonly (readonly string[])[] {
  const shown = findingsIn(items).flatMap(({ title, detail }) => (title === null || detail === null ? [] : [{ title, detail }]));
  return [
    shown.map(({ title }) => title),
    shown.map(({ detail }) => detail),
    shown.flatMap(({ title, detail }) => [title, detail]),
    // 항목의 JSON에는 설명이 먼저 온다.
    shown.flatMap(({ title, detail }) => [detail, title]),
  ];
}

function findingOf(text: string): PullFinding {
  const fields = fieldsOf(decodeJson(new TextEncoder().encode(text), contract.RESULT_MAX_BYTES), ["severity", "path", "from_line", "to_line", "title", "detail", "cut"]);
  const [isFile, isWithheld] = [fields.from_line === null, fields.title === null];
  return {
    severity: oneOf(fields.severity, SEVERITIES),
    path: stringOf(fields.path),
    from_line: isFile ? null : positive(fields.from_line),
    to_line: isFile ? null : positive(fields.to_line),
    title: isWithheld ? null : stringOf(fields.title),
    detail: isWithheld ? null : stringOf(fields.detail),
    cut: fields.cut === true,
  };
}
