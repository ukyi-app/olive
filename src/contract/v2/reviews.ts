// PR 리뷰의 내용: `publication_candidate`의 `pull_request_review`가 candidate_digest로 가리키는 바이트의 꼴. 감독이 쓰고 현관이 읽어 GitHub에 단다.
// 보낼 곳, 승인, GitHub 이벤트의 종류를 적는 칸은 없다: 어디에 무엇으로 달지는 현관이 정한다. 저장소와 번호와 커밋은 리뷰가 본 것을 말할 뿐이고,
// 현관은 그것을 관리자의 말과 지금의 PR에 대조한다. 표는 v2.md "PR 리뷰 내용 v1".
import { BASE_OBJECT, BASE_REPOSITORY } from "./bases.ts";
import { REVIEW_COUNT_MAX, REVIEW_DETAIL_MAX_CHARS, REVIEW_FINDINGS_MAX, REVIEW_MAX_BYTES, REVIEW_PATH_MAX_CHARS, REVIEW_TITLE_MAX_CHARS } from "./limits.ts";
import { int, literal, object, oneOf, type Parser, pattern, SchemaError } from "./schema.ts";

export const REVIEW_VERDICTS = ["pass", "changes_requested", "cannot_review"] as const;
export const REVIEW_SEVERITIES = ["P0", "P1", "P2", "P3"] as const;
export type ReviewSeverity = (typeof REVIEW_SEVERITIES)[number];

// 화면에 보이지 않는 글자. 사람이 읽는 글과 실제 글이 달라지고, 비밀을 찾는 검사도 비켜 간다.
const HIDDEN = /[\p{Cf}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}]/u;
// 줄바꿈과 탭은 설명에만 둘 수 있다.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const CONTROL_IN_DETAIL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;

function text(maxChars: number, { min = 1, control = CONTROL }: { min?: 0 | 1; control?: RegExp } = {}): Parser<string> {
  return (value, path) => {
    if (typeof value !== "string" || !value.isWellFormed() || HIDDEN.test(value) || control.test(value)) throw new SchemaError("malformed", path);
    const length = [...value].length;
    if (length < min || length > maxChars) throw new SchemaError("malformed", path);
    return value;
  };
}
function nullable<T>(parser: Parser<T>): Parser<T | null> {
  return (value, path) => (value === null ? null : parser(value, path));
}

const count = int(0, REVIEW_COUNT_MAX);
const parseCounts = object({ P0: count, P1: count, P2: count, P3: count } satisfies Record<ReviewSeverity, Parser<number>>);
const cut: Parser<boolean> = (value, path) => (value === true ? true : literal(false)(value, path));
const parseFields = object({
  severity: oneOf(REVIEW_SEVERITIES),
  path: text(REVIEW_PATH_MAX_CHARS),
  from_line: nullable(int(1)),
  to_line: nullable(int(1)),
  title: nullable(text(REVIEW_TITLE_MAX_CHARS)),
  detail: nullable(text(REVIEW_DETAIL_MAX_CHARS, { min: 0, control: CONTROL_IN_DETAIL })),
  cut,
});

// 머리 커밋 쪽의 줄이다. 줄이 둘 다 null이면 파일 전체에 대한 지적이고, 제목과 설명이 둘 다 null이면 비밀로 보여 글을 뺀 것이다.
// cut은 설명의 뒤를 잘랐다는 표시다. 자리가 없어 모두 잘린 설명은 빈 글이다.
export type ReviewFinding = ReturnType<typeof parseFields>;
const parseFinding: Parser<ReviewFinding> = (value, path) => {
  const finding = parseFields(value, path);
  const { from_line, to_line, title, detail } = finding;
  if ((from_line === null) !== (to_line === null) || (from_line !== null && from_line > to_line!)) throw new SchemaError("malformed", `${path}.to_line`);
  if ((title === null) !== (detail === null) || (detail === null && finding.cut) || (detail === "" && !finding.cut)) throw new SchemaError("malformed", `${path}.detail`);
  return finding;
};
const parseFindings: Parser<ReviewFinding[]> = (value, path) => {
  if (!Array.isArray(value) || value.length > REVIEW_FINDINGS_MAX) throw new SchemaError("malformed", path);
  return Array.from(value, (each, at) => parseFinding(each, `${path}[${at}]`));
};

const parseShape = object({
  v: literal(1),
  repository: pattern(BASE_REPOSITORY),
  repository_id: int(1),
  number: int(1),
  head_commit: pattern(BASE_OBJECT),
  verdict: oneOf(REVIEW_VERDICTS),
  // 리뷰어가 낸 지적 전체의 심각도별 수. 실은 것(findings)과 싣지 못한 것(left_out)을 더한 것이다.
  counts: parseCounts,
  left_out: count,
  // 리뷰어가 보지 못한 파일의 수: 글이 아닌 파일과, 싣지 못한 규칙 파일.
  omitted: object({ binary: count, rules: count }),
  findings: parseFindings,
});
export type ReviewContent = ReturnType<typeof parseShape>;

function parseReview(value: unknown): ReviewContent {
  const review = parseShape(value, "review");
  const { verdict, counts, left_out, findings } = review;
  const total = REVIEW_SEVERITIES.reduce((sum, severity) => sum + counts[severity], 0);
  if (total !== findings.length + left_out || REVIEW_SEVERITIES.some((severity) => findings.filter((each) => each.severity === severity).length > counts[severity])) {
    throw new SchemaError("malformed", "review.counts");
  }
  // 고칠 것이 있다면서 지적이 없거나, 통과라면서 게시 전에 고칠 것이 있으면 판정과 지적 가운데 하나가 틀렸다.
  if (verdict === "changes_requested" ? total === 0 : verdict === "pass" && counts.P0 + counts.P1 > 0) throw new SchemaError("malformed", "review.verdict");
  return review;
}

// 리뷰 하나를 쓴다. 읽는 쪽이 거절할 리뷰(상한을 넘은 것 포함)는 쓰지 않고 null이다. 이 바이트를 보관, 해시, 조각에 그대로 쓴다.
export function reviewContentOf(review: Omit<ReviewContent, "v">): Uint8Array | null {
  try {
    const bytes = new TextEncoder().encode(JSON.stringify(parseReview({ v: 1, ...review })));
    return bytes.length <= REVIEW_MAX_BYTES ? bytes : null;
  } catch (error) {
    if (error instanceof SchemaError) return null;
    throw error;
  }
}

// 지문을 대조한 바이트를 읽는다. 꼴이 틀리면 null이다. 읽은 값을 정한 차례로 다시 쓴 것이 받은 바이트와 같을 때만 받으므로, 겹친 칸, 칸의 차례,
// 공백, 다른 숫자 표기, 비정규 이스케이프, BOM이 모두 여기서 걸린다.
export function readReviewContent(bytes: Uint8Array): ReviewContent | null {
  if (!(bytes instanceof Uint8Array) || bytes.length > REVIEW_MAX_BYTES) return null;
  try {
    const review = parseReview(JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)));
    const again = new TextEncoder().encode(JSON.stringify(review));
    return again.length === bytes.length && again.every((byte, at) => byte === bytes[at]) ? review : null;
  } catch {
    // SyntaxError의 글에는 받은 조각이 들어 있어 밖으로 내지 않는다.
    return null;
  }
}
