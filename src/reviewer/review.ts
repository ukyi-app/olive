// 리뷰어의 결과를 검사하고, 지난 것만 묶음의 지문에 묶은 영수증으로 만든다. 하나라도 어긋나면 결과 전체를 버린다. 표는 reviewer.md에 있다.
//
// 리뷰어는 자료 속의 글에 속을 수 있다. 까닭과 영수증에는 닫힌 이름, 지문, 수만 싣고, 리뷰어가 쓴 글은 findings 안에만 둔다.
import { createHash } from "node:crypto";
import type { BundleHead } from "../author/bundle.ts";
import { GIT_SHA } from "../author/git-object.ts";
import { canonicalJson } from "../contract/v1/index.ts";
import { decodeJson, fieldsOf, listOf, matching, oneOf, positive, type Rejected, settle, type ShapeReason } from "../reader/strict.ts";
import { withoutInvisible } from "../secret-scan/scan.ts";
import type { Hunk } from "./diff.ts";
import { FINDINGS_MAX, RECEIPT_FORMAT, RECEIPT_MAX_BYTES, RESULT_FORMAT, RESULT_MAX_BYTES, RULES_REVISION, SERIOUS, SEVERITIES, type Severity, SIDES, TEXT_MAX_CHARS, VERDICTS } from "./instructions.ts";
import type { Material } from "./material.ts";

export type Verdict = (typeof VERDICTS)[number];
export interface Finding extends Place {
  readonly path: string;
  readonly severity: Severity;
  readonly title: string;
  readonly detail: string;
  readonly fix: string;
}
// old와 new는 그쪽의 줄 번호다. file이면 줄이 null이고 파일 전체를 말한다.
export interface Place {
  readonly side: (typeof SIDES)[number];
  readonly from_line: number | null;
  readonly to_line: number | null;
}
// 무엇이 봤는가. 띄운 쪽이 실제로 맞춘 값을 넘긴다.
export interface Reviewer {
  readonly tool: (typeof TOOLS)[number];
  readonly version: string;
  readonly model: string;
}
export interface Review {
  readonly verdict: Verdict;
  readonly findings: readonly Finding[];
}

export type ResultReason =
  | ShapeReason | "other_bundle" | "finding_count" | "unknown_path" | "line_range"
  | "text_empty" | "text_too_long" | "text_hidden_character"
  | "pass_with_serious" | "pass_incomplete" | "changes_without_finding";
type Refuse = (reason: ResultReason) => never;

// 리뷰어가 적은 위치를 읽는다. hunks는 그 파일에서 보여 준 덩어리다.
export type PlaceReader = (raw: Readonly<Record<keyof Place, unknown>>, hunks: readonly Hunk[], refuse: Refuse) => Place;
export interface ReviewRules {
  readonly findingsMax: number;
  readonly placeOf: PlaceReader;
}

const seriousIn = (findings: readonly Finding[]): number => findings.filter(({ severity }) => SERIOUS.includes(severity)).length;

export function checkReview(bytes: Uint8Array, material: Pick<Material, "bundle_digest" | "omitted" | "changed">, { findingsMax, placeOf }: ReviewRules = { findingsMax: FINDINGS_MAX, placeOf: changedPlace }): ({ readonly ok: true } & Review) | Rejected<ResultReason> {
  return settle((refuse: Refuse) => {
    const fields = fieldsOf(decodeJson(bytes, RESULT_MAX_BYTES), ["format", "bundle_digest", "verdict", "findings"]);
    oneOf(fields.format, [RESULT_FORMAT]);
    // 지적이 없는 결과에는 어느 묶음을 읽었는지 말하는 칸이 이것뿐이다.
    if (fields.bundle_digest !== material.bundle_digest) return refuse("other_bundle");
    const verdict = oneOf(fields.verdict, VERDICTS);
    const raw = listOf(fields.findings);
    if (raw.length > findingsMax) return refuse("finding_count");
    const findings = raw.map((finding) => findingOf(finding, material.changed, placeOf, refuse));
    if (verdict === "pass" && seriousIn(findings) > 0) return refuse("pass_with_serious");
    if (verdict === "pass" && material.omitted.length > 0) return refuse("pass_incomplete");
    if (verdict === "changes_requested" && findings.length === 0) return refuse("changes_without_finding");
    return { verdict, findings };
  });
}

function findingOf(value: unknown, changed: Material["changed"], placeOf: PlaceReader, refuse: Refuse): Finding {
  const fields = fieldsOf(value, ["path", "side", "from_line", "to_line", "severity", "title", "detail", "fix"]);
  const { path } = fields;
  const hunks = typeof path === "string" ? changed.get(path) : undefined;
  if (typeof path !== "string" || hunks === undefined) return refuse("unknown_path");
  const place = placeOf(fields, hunks, refuse);
  const text = (name: keyof typeof TEXT_MAX_CHARS) => textOf(fields[name], TEXT_MAX_CHARS[name], refuse);
  const title = text("title");
  if (title.includes("\n")) return refuse("text_hidden_character");
  return { path, ...place, severity: oneOf(fields.severity, SEVERITIES), title, detail: text("detail"), fix: text("fix") };
}

const changedPlace: PlaceReader = (raw, hunks, refuse) => {
  const side = oneOf(raw.side, SIDES);
  if (side === "file") return raw.from_line === null && raw.to_line === null ? { side, from_line: null, to_line: null } : refuse("line_range");
  const [from_line, to_line] = [positive(raw.from_line), positive(raw.to_line)];
  return isChangedPlace(hunks, side, from_line, to_line) ? { side, from_line, to_line } : refuse("line_range");
};

// 보여 준 덩어리 하나의 안이고, 그쪽에서 바뀐 줄을 하나 이상 품는다.
function isChangedPlace(hunks: readonly Hunk[], side: "old" | "new", from: number, to: number): boolean {
  const other = side === "old" ? "new" : "old";
  return hunks.some((hunk) => {
    const own = hunk.filter((line) => line[side] !== null);
    const isInside = own.length > 0 && from >= own[0]![side]! && to <= own.at(-1)![side]!;
    return isInside && own.some((line) => line[other] === null && line[side]! >= from && line[side]! <= to);
  });
}

// U+2800(점자 빈칸)은 빈칸으로 보이지만 유니코드에서는 기호라 trim이 떼지 않는다.
const BLANK = /^[\s\u2800]*$/;
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\p{Zl}\p{Zp}]/u;
function textOf(value: unknown, maxChars: number, refuse: Refuse): string {
  if (typeof value !== "string") return refuse("shape");
  if (BLANK.test(value)) return refuse("text_empty");
  if ([...value].length > maxChars) return refuse("text_too_long");
  if (!value.isWellFormed() || CONTROL.test(value) || withoutInvisible(value) !== value) return refuse("text_hidden_character");
  return value;
}

const SHA256 = /^[0-9a-f]{64}$/;
const TOOLS = ["codex"] as const;
const count = (value: unknown): number => (value === 0 ? 0 : positive(value));
const RECEIPT_FIELDS = ["format", "bundle_digest", "repository", "base_commit", "result_tree", "material_digest", "rules_revision", "tool", "tool_version", "model", "verdict", "findings", "serious", "omitted", "reviewed_at"] as const;
const receiptOf = (fields: Readonly<Record<(typeof RECEIPT_FIELDS)[number], unknown>>) => ({
  format: oneOf(fields.format, [RECEIPT_FORMAT]),
  bundle_digest: matching(fields.bundle_digest, SHA256),
  repository: positive(fields.repository),
  base_commit: matching(fields.base_commit, GIT_SHA),
  result_tree: matching(fields.result_tree, GIT_SHA),
  // 리뷰어에게 준 바이트 전체(지시문과 자료)의 SHA-256.
  material_digest: matching(fields.material_digest, SHA256),
  rules_revision: matching(fields.rules_revision, SHA256),
  tool: oneOf(fields.tool, TOOLS),
  tool_version: matching(fields.tool_version, /^\d{1,5}(?:\.\d{1,5}){2}$/),
  model: matching(fields.model, /^[a-z0-9][a-z0-9.-]{0,63}$/),
  // 통과는 pass 하나뿐이다.
  verdict: oneOf(fields.verdict, VERDICTS),
  findings: count(fields.findings),
  serious: count(fields.serious),
  // 보여 주지 못한 파일의 수. 0이 아니면 pass일 수 없다.
  omitted: count(fields.omitted),
  reviewed_at: positive(fields.reviewed_at),
});
export type Receipt = Readonly<ReturnType<typeof receiptOf>>;

// 결과가 나오지 않은 까닭. Codex를 띄우는 쪽이 고른다.
export type Failure = "reviewer_failed" | "credential_missing" | "timed_out" | "cancelled";
export type Attempt = { readonly state: "finished"; readonly result: Uint8Array } | { readonly state: "failed"; readonly reason: Failure };
export type Reviewed =
  | { readonly state: "receipt"; readonly receipt: Receipt; readonly bytes: Uint8Array; readonly review: Review }
  | { readonly state: "no_receipt"; readonly reason: Failure | ResultReason };

export function settleReview(attempt: Attempt, material: Material, { tool, version: tool_version, model }: Reviewer, now: number): Reviewed {
  if (attempt.state === "failed") return { state: "no_receipt", reason: attempt.reason };
  const checked = checkReview(attempt.result, material);
  if (!checked.ok) return { state: "no_receipt", reason: checked.reason };
  const { verdict, findings } = checked;
  const { bundle_digest, repository, base_commit, result_tree } = material;
  const receipt: Receipt = {
    format: RECEIPT_FORMAT, bundle_digest, repository, base_commit, result_tree,
    material_digest: material.digest, rules_revision: RULES_REVISION, tool, tool_version, model,
    verdict, findings: findings.length, serious: seriousIn(findings), omitted: material.omitted.length,
    reviewed_at: now,
  };
  return { state: "receipt", receipt, bytes: new Uint8Array(Buffer.from(canonicalJson(receipt))), review: { verdict, findings } };
}

// 까닭의 이름은 검증 영수증을 읽을 때와 같다. 게시하는 쪽이 둘을 나란히 본다.
export type ReceiptReason = "receipt_unreadable" | "receipt_shape" | "receipt_inconsistent" | "other_bundle" | "rules_changed";
// 영수증과 묶음을 함께 받는다. head는 readBundle이 이 묶음에서 읽은 머리다.
export function readReceipt(bytes: Uint8Array, bundle: Uint8Array, head: BundleHead, revision: string = RULES_REVISION): { readonly ok: true; readonly receipt: Receipt } | Rejected<ReceiptReason> {
  const refuse = (reason: ReceiptReason) => ({ ok: false, reason }) as const;
  const read = settle((_: (reason: ShapeReason) => never) => ({ receipt: receiptOf(fieldsOf(decodeJson(bytes, RECEIPT_MAX_BYTES), RECEIPT_FIELDS)) }));
  if (!read.ok) return refuse(read.reason === "shape" || read.reason === "unknown_field" ? "receipt_shape" : "receipt_unreadable");
  const { receipt } = read;
  // 같은 뜻의 영수증은 바이트가 하나뿐이다.
  if (!Buffer.from(canonicalJson(receipt)).equals(bytes)) return refuse("receipt_unreadable");
  const { verdict, findings, serious, omitted } = receipt;
  if (findings > FINDINGS_MAX || serious > findings || (verdict === "pass" && serious + omitted > 0) || (verdict === "changes_requested" && findings === 0)) return refuse("receipt_inconsistent");
  if (receipt.bundle_digest !== createHash("sha256").update(bundle).digest("hex") || (["repository", "base_commit", "result_tree"] as const).some((name) => receipt[name] !== head[name])) return refuse("other_bundle");
  return receipt.rules_revision === revision ? { ok: true, receipt } : refuse("rules_changed");
}
