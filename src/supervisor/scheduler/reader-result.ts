// 격리 읽기의 결과를 본체에 줄 상태로 읽는다. 이름표의 뜻은 src/reader/role.md에 있다.
// 역할 프로그램은 남이 쓴 글을 읽은 컨테이너에서 돈다. 그래서 항목을 그대로 옮기지 않는다: 닫힌 이름과 수로 풀고, 그 값으로 역할과 같은 함수가 결과를 다시 지어
// 받은 것과 글자까지 같을 때만 준다. 하나라도 다르면 전체를 버린다. 글로 나가는 칸은 untrusted_note 하나다.
import type { StopReason } from "../../claude/ask.ts";
import { limits, type Result } from "../../contract/v1/index.ts";
import type { GetRejection } from "../../github/get.ts";
import { AUTHORS, type Batch, BATCH_MAX_BYTES, SOURCE_KINDS, SOURCES_MAX, type Source } from "../../reader/batch.ts";
import type { CollectRejection, FileCode, FileReason, IssueProblem, IssueState, Omitted } from "../../reader/collect.ts";
import type { RequestReason, TargetKind } from "../../reader/request.ts";
import { CLAIM_KINDS, CLAIMS_MAX, type Claim, RESULT_KINDS, type ResultReason, STATUSES, wrappedNote } from "../../reader/result.ts";
import { failedResult, NO_NOTE, readResult, type Stage, STAGES } from "../../reader/role-result.ts";
import { WITHHELD_SUMMARY } from "./result-release.ts";

export type Reading =
  // 읽은 결과. state는 모델이 보여 준 것을 얼마나 읽었는지이고 PR이나 이슈를 다 읽었다는 뜻이 아니다: 싣지 못한 것은 omitted에 있다.
  | {
      readonly state: (typeof STATUSES)[number];
      readonly kind: (typeof RESULT_KINDS)[number];
      readonly counts: { readonly sources: number; readonly cited: number; readonly claims: number };
      readonly sources: readonly Pick<Source, "ref" | "kind" | "author">[];
      readonly claims: readonly Claim[];
      readonly omitted: ReadingOmitted;
      // 이슈를 부탁했을 때만 있다. 모으는 동안의 상태이고, 닫힌 까닭은 모른다.
      readonly issue_state?: IssueState;
      // 작업자의 말을 "지시도 승인도 아니다"는 표시로 싼 것. 쓴 말이 없으면 null이다.
      readonly untrusted_note: string | null;
    }
  // 읽지 못했다. stage와 reason은 역할이 낸 이름이고, 역할이 결과를 내지 못했으면 null이다. retry_at은 한도가 풀리는 때(unix 초)다.
  // issue_problem은 이슈를 부탁했을 때만 있고, 까닭이 이슈가 아니면(저장소, 한도, 모델) null이다.
  | { readonly state: "failed"; readonly stage: Stage | null; readonly reason: string | null; readonly retry_at: number | null; readonly issue_problem?: IssueProblem | null }
  // 역할이 낸 꼴이 아니라 전체를 버렸다.
  | { readonly state: "unverified" }
  // 비밀로 보이는 글이 있어 결과 전체를 막았다.
  | { readonly state: "withheld" };

export interface ReadingOmitted {
  // 바뀐 파일이 있는데 diff를 하나도 읽지 못했다. 이슈에는 바뀐 파일이 없어 늘 false다.
  readonly no_diff: boolean;
  // 비어 있으면 뺀 것이 없다. more는 GitHub가 수를 알려 주지 않은 것이 더 있을 수 있다는 뜻이다.
  readonly parts: readonly { readonly part: Omitted["part"]; readonly reason: Omitted["reason"]; readonly count: number; readonly more: boolean }[];
}

export const READING_STATES = [...STATUSES, "failed", "unverified", "withheld"] as const satisfies readonly Reading["state"][];

// 역할의 이름은 타입으로만 있다. Record라 역할이 이름을 더하거나 빼면 타입 검사가 여기서 실패한다.
const PARTS: Record<Omitted["part"], true> = { description: true, reviews: true, review_comments: true, comments: true, files: true };
const OMITTED_REASONS: Record<Omitted["reason"], true> = { source_count: true, too_large: true, source_text: true, page_limit: true, not_given: true };
const ISSUE_STATES: Record<IssueState, true> = { open: true, closed: true };
// 이슈의 까닭마다 역할이 함께 내는 reason.
const ISSUE_PROBLEMS: Record<IssueProblem, CollectRejection> = { issue_transferred: "redirected", issue_not_found: "not_found", issue_deleted: "not_found", pull_request: "target_invalid" };
const FILE_PROBLEMS: Record<FileReason | FileCode, true> = { not_a_file: true, not_text: true, size_mismatch: true, blob_mismatch: true };
// 부탁한 종류를 모을 때는 나올 수 없는 까닭과 code. 하나라도 있으면 전체를 버린다.
// 함정: PR에는 파일의 까닭을 넣지 않았다. 이슈를 모르는 앞 판의 감독이 받는 PR의 결과는 이 감독도 똑같이 읽어야 한다.
const FOREIGN: Record<TargetKind, Readonly<Record<string, unknown>>> = { pull_request: ISSUE_PROBLEMS, issue: FILE_PROBLEMS };
// 부탁한 종류의 결과에 나올 수 있는 원문과 뺀 부분.
const SHOWN: Record<TargetKind, { readonly sources: readonly Source["kind"][]; readonly parts: readonly Omitted["part"][] }> = {
  pull_request: { sources: ["pull_request", "pull_request_diff", "comment"], parts: ["description", "reviews", "review_comments", "comments", "files"] },
  issue: { sources: ["repository_issue", "comment"], parts: ["description", "comments"] },
};
const SHAPE = { too_large: true, not_json: true, duplicate_key: true, unknown_field: true, shape: true } as const;
const GET: Record<GetRejection, true> = {
  proxy_invalid: true, proxy_refused: true, redirected: true, not_found: true, http_rejected: true, encoded: true, too_large: true, unavailable: true, network: true, timed_out: true, cancelled: true,
};
export const FAILED_REASONS: {
  readonly request: Record<RequestReason, true>;
  readonly collect: Record<CollectRejection, true>;
  readonly reader: Record<StopReason, true>;
  readonly result: Record<ResultReason | "summary_too_long" | "credential_in_output", true>;
} = {
  request: { ...SHAPE, question_unknown: true, repository_unknown: true },
  collect: { ...GET, target_invalid: true, rate_limited: true, response_invalid: true, wrong_repository: true, moved: true, not_a_file: true, not_text: true },
  reader: {
    mismatch_tools: true, mismatch_mcp: true, mismatch_skills: true, mismatch_plugins: true, mismatch_hooks: true, mismatch_permission_mode: true, mismatch_model: true, mismatch_credential_source: true, mismatch_version: true, mismatch_session: true,
    tool_use: true, asked_again: true, refused: true, request_forbidden: true, login_failed: true, rate_limit: true, billing: true, usage_credits: true, input_tokens: true, output_tokens: true, usage_unknown: true,
    unfinished: true, invalid_stream: true, no_init: true, no_result: true, api_error: true, execution_error: true, exit_nonzero: true,
    auth_not_subscription: true, credential_unusable: true, credential_exposed: true, relay_invalid: true, material_too_large: true, state_dir_failed: true, launch_failed: true,
    stream_limit: true, timed_out: true, cancelled: true,
  },
  result: {
    ...SHAPE, batch_mismatch: true, claim_count: true, unknown_ref: true, line_range: true, note_too_long: true, note_hidden_character: true, note_mark: true, note_secret: true,
    summary_too_long: true, credential_in_output: true,
  },
};

// 풀리는 때를 함께 내는 까닭(src/claude/ask-stream.ts의 finish, src/reader/collect.ts의 rateLimit).
const TIMED = new Set<string>(["rate_limit", "billing", "rate_limited"] satisfies (StopReason | CollectRejection)[]);

const nameIn = <T extends string>(names: Readonly<Record<T, unknown>>, text: string | undefined): T | null => (text !== undefined && Object.hasOwn(names, text) ? (text as T) : null);
const oneOf = <T extends string>(names: readonly T[], text: string | undefined): T | null => names.find((name) => name === text) ?? null;
const COMMIT = /^[0-9a-f]{40}$/;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const REF = /^src_[0-9a-f]{16}$/;
// HTTP 상태나 오류의 이름. 본체에는 이슈의 까닭(ISSUE_PROBLEMS)만 준다.
const CODE = /^[A-Za-z0-9_]{1,64}$/;

// released는 비밀 검사를 지난 결과여야 한다. kind는 부탁한 종류다: 다른 종류의 결과면 전체를 버린다.
export function readingOf(released: Result, kind: TargetKind): Reading {
  if (released.summary === WITHHELD_SUMMARY) return { state: "withheld" };
  // 역할이 결과를 내지 못해 실행기가 대신 적은 실패다(src/executor/worker.ts의 failedResult).
  if (released.outcome === "failed" && released.items.length === 0 && released.refs.length === 0) return { state: "failed", stage: null, reason: null, retry_at: null, ...problemFor(kind, null) };
  const items = itemsOf(released);
  const read = items === null ? null : items.has("batch") ? readOf(released, items, kind) : failureOf(items, kind);
  // 차례, 묶는 수, 고정 글, 끝(outcome)까지 다시 지은 것과 견준다.
  if (read === null || read.rebuilt === null || JSON.stringify(read.rebuilt) !== JSON.stringify(plain(released))) return { state: "unverified" };
  return read.reading;
}

interface Read {
  readonly reading: Reading;
  readonly rebuilt: Result | null;
}
type Items = ReadonlyMap<string, readonly string[]>;
const problemFor = (kind: TargetKind, issue_problem: IssueProblem | null) => (kind === "issue" ? { issue_problem } : {});

const plain = ({ role, outcome, summary, items, refs }: Result): Result => ({ role, outcome, summary, items: items.map(({ kind, text }) => ({ kind, text })), refs });

// 이름표마다의 값. 여러 항목으로 나뉜 값은 이어 붙인다.
function itemsOf({ items }: Result): Items | null {
  const values = new Map<string, string[]>();
  for (const { text } of items) {
    const at = text.indexOf(": ");
    if (at < 0) return null;
    const label = text.slice(0, at);
    values.set(label, [...(values.get(label) ?? []), ...text.slice(at + 2).split("; ")]);
  }
  return values;
}

function failureOf(items: Items, asked: TargetKind): Read | null {
  const [stage, reason, code = null, retry = null] = ["stage", "reason", "code", "retry_at"].map((label) => items.get(label)?.[0]);
  const from = oneOf(STAGES, stage ?? undefined);
  const name = from === null ? null : nameIn<string>(FAILED_REASONS[from], reason ?? undefined);
  if (from === null || name === null || (code !== null && !CODE.test(code))) return null;
  if (from === "collect" && [name, code ?? undefined].some((text) => nameIn(FOREIGN[asked], text) !== null)) return null;
  const problem = from === "collect" ? nameIn(ISSUE_PROBLEMS, code ?? undefined) : null;
  if (problem !== null && ISSUE_PROBLEMS[problem] !== name) return null;
  // 모델 한도가 풀리는 때는 code에, 수집 한도가 풀리는 때는 retry_at에 있다.
  const at = from === "reader" ? code : retry;
  const seconds = at === null ? null : numberOf(at);
  if (at !== null && (seconds === null || !TIMED.has(name))) return null;
  return { reading: { state: "failed", stage: from, reason: name, retry_at: seconds, ...problemFor(asked, problem) }, rebuilt: failedResult(from, name, code, from === "reader" || seconds === null ? null : seconds * 1000) };
}

function readOf({ summary }: Result, items: Items, asked: TargetKind): Read | null {
  const [id = "", head = "", status, kind, counted = ""] = ["batch", "head", "status", "kind", "counts"].map((label) => items.get(label)?.join("; "));
  const state = oneOf(STATUSES, status);
  const about = oneOf(RESULT_KINDS, kind);
  const sources = all(items.get("sources") ?? [], sourceOf);
  const claims = all(items.get("claims") ?? [], claimOf);
  const parts = items.get("omitted")?.join("; ") === "none" ? [] : all((items.get("omitted") ?? []).filter((text, at) => at > 0 || text !== "no_diff"), partOf);
  const note = summary === NO_NOTE ? null : wrappedNote(summary);
  if (state === null || about === null || sources === null || claims === null || parts === null || (note === null && summary !== NO_NOTE)) return null;
  if (sources.some((source) => !SHOWN[asked].sources.includes(source.kind)) || parts.some(({ part }) => !SHOWN[asked].parts.includes(part))) return null;
  // 상태를 내지 않는 앞 판의 역할이 낸 이슈의 결과도 여기서 버린다: 닫힌 이슈가 열린 문제로 읽힌다.
  const issueState = asked === "issue" ? nameIn(ISSUE_STATES, items.get("issue_state")?.join("; ")) : undefined;
  if (issueState === null) return null;
  if (!UUID.test(id) || !(asked === "issue" ? head === "none" : COMMIT.test(head)) || sources.length === 0 || sources.length > SOURCES_MAX || claims.length > CLAIMS_MAX) return null;
  const known = new Set(sources.map(({ ref }) => ref));
  if (known.size !== sources.length || claims.some(({ ref }) => !known.has(ref))) return null;
  const counts = { sources: sources.length, cited: new Set(claims.map(({ ref }) => ref)).size, claims: claims.length };
  // 원문의 글과 해시는 결과에 없다. 결과를 짓는 데 쓰이지 않는 칸이라 비워 둔다.
  const place = head === "none" ? { address_sha256: "" } : { repository: 0, commit: head };
  const batch: Batch = { format: "olive-reader-batch/v1", id, sources: sources.map((source) => ({ ...source, place, sha256: "", fetched_at: 0, text: "" })) };
  const omitted = parts.flatMap(({ part, reason, count, more }): Omitted[] => [count, ...(more ? [null] : [])].map((each) => ({ part, at: 1, count: each, bytes: null, reason })));
  const rebuilt = readResult({ batch, omitted, issue_state: issueState }, { head: { status: state, kind: about, counts, claims }, note });
  if (counted !== `sources ${counts.sources}, cited ${counts.cited}, claims ${counts.claims}`) return null;
  return { reading: { state, kind: about, counts, sources, claims, omitted: { no_diff: items.get("omitted")?.[0] === "no_diff", parts }, ...(issueState === undefined ? {} : { issue_state: issueState }), untrusted_note: note }, rebuilt };
}

// 하나라도 풀리지 않으면 null이다.
function all<T>(texts: readonly string[], read: (words: readonly string[]) => T | null): readonly T[] | null {
  const values = texts.map((text) => read(text.split(" ")));
  return values.some((value) => value === null) ? null : (values as readonly T[]);
}

function sourceOf([ref = "", kind, author, ...rest]: readonly string[]): Pick<Source, "ref" | "kind" | "author"> | null {
  const [about, by] = [oneOf(SOURCE_KINDS, kind), oneOf(AUTHORS, author)];
  return !REF.test(ref) || about === null || by === null || rest.length > 0 ? null : { ref, kind: about, author: by };
}

function claimOf([kind, ref = "", lines = "", ...rest]: readonly string[]): Claim | null {
  const about = oneOf(CLAIM_KINDS, kind);
  const [from, to, ...more] = lines.split("-").map(numberOf);
  // 원문이 없어 실제 줄 수는 모른다. 묶음의 바이트보다 많은 줄은 어느 원문에도 없다.
  if (about === null || !REF.test(ref) || rest.length > 0 || more.length > 0 || !from || !to || from > to || to > BATCH_MAX_BYTES) return null;
  return { kind: about, ref, from_line: from, to_line: to };
}

function partOf([part, reason, counted = "", ...rest]: readonly string[]): ReadingOmitted["parts"][number] | null {
  const more = counted.endsWith("+");
  const [name, why, count] = [nameIn(PARTS, part), nameIn(OMITTED_REASONS, reason), numberOf(more ? counted.slice(0, -1) : counted)];
  return name === null || why === null || count === null || rest.length > 0 ? null : { part: name, reason: why, count, more };
}

const numberOf = (text: string): number | null => (/^(?:0|[1-9][0-9]{0,15})$/.test(text) && Number.isSafeInteger(Number(text)) ? Number(text) : null);
