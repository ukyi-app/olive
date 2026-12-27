// 격리 읽기의 원문을 GitHub 공개 저장소에서 모아 묶음으로 만든다. 까닭의 표와 상한의 근거는 reader.md에 있다.
// 남이 쓴 글(제목, 본문, 파일 이름, diff)은 원문의 text에만 담는다. 거절과 뺀 것의 목록에는 코드가 정한 이름과 수만 싣는다.
import { createHash, randomUUID } from "node:crypto";
import { GIT_SHA, gitBlobSha } from "../author/git-object.ts";
import { pathProblem } from "../author/paths.ts";
import { type GetLimits, type GetRejection, getPublic, REPOSITORY } from "../github/get.ts";
import { type Batch, BATCH_MAX_BYTES, type CollectedSource, makeBatch, type Place } from "./batch.ts";
import { count, decodeLargeJson, fieldsOf, listOf, matching, oneOf, pickOf, positive, settle, stringOf, utf8Of } from "./strict.ts";

// repository_id는 GitHub의 숫자 ID다. 이름은 다른 저장소가 이어받을 수 있어 둘을 대조한다.
export type Target =
  | { readonly kind: "pull_request" | "issue"; readonly repository: string; readonly repository_id: number; readonly number: number }
  | { readonly kind: "file"; readonly repository: string; readonly repository_id: number; readonly commit: string; readonly path: string };

// deadlineMs는 모든 요청을 더한 시간, bytes는 응답 하나의 크기다.
export const COLLECT_LIMITS: GetLimits = { deadlineMs: 60_000, bytes: 8 * 1024 * 1024 };
const PAGE_ITEMS = 100;
const PAGES_MAX = 2;

const LISTS = ["reviews", "review_comments", "comments", "files"] as const;
type List = (typeof LISTS)[number];
// PR을 처음과 끝에 한 번씩 읽는다. 이슈와 파일은 이보다 적다.
export const REQUESTS_MAX = 2 + LISTS.length * PAGES_MAX;

// 묶음에 넣지 못한 것. at은 GitHub가 준 목록에서의 차례(1부터)이고, 거기서부터 count개다.
export interface Omitted {
  readonly part: "description" | List;
  readonly at: number;
  // 남은 수를 GitHub가 알려 주지 않으면 null.
  readonly count: number | null;
  // 글을 받지 못했으면 null.
  readonly bytes: number | null;
  readonly reason:
    // 묶음의 원문 수, 묶음의 바이트, 글이 아닌 글자(짝 없는 서로게이트).
    | "source_count" | "too_large" | "source_text"
    // 쪽 수의 상한.
    | "page_limit"
    // GitHub가 주지 않았거나 일부만 주었다(바이너리, 큰 diff).
    | "not_given";
}

export type IssueState = "open" | "closed";
// 이슈를 읽지 못한 까닭의 code. 이슈로 부탁한 번호가 PR이면 pull_request다.
export type IssueProblem = "issue_transferred" | "issue_not_found" | "issue_deleted" | "pull_request";
// 파일을 모을 때만 나오는 까닭과 그 code. 감독은 이슈를 부탁한 결과에 이것이 있으면 버린다.
export type FileReason = "not_a_file" | "not_text";
export type FileCode = "size_mismatch" | "blob_mismatch";

export type CollectRejection =
  | GetRejection
  // 닫힌 모양이 아니라 아무것도 보내지 않았거나, 이슈로 부탁한 번호가 PR이다(code는 pull_request).
  | "target_invalid"
  | "rate_limited" | "response_invalid" | "wrong_repository" | "moved" | FileReason;

// requests는 요청을 부른 횟수다. 보내기 전에 끝난 것도 센다.
export type Collected =
  // issue_state는 이슈에만 있다. 원문의 글에는 닫혔다는 말이 없다.
  | { readonly ok: true; readonly batch: Batch; readonly bytes: Uint8Array; readonly omitted: readonly Omitted[]; readonly issue_state?: IssueState; readonly requests: number }
  // retry_at은 rate_limited에서 다시 불러도 되는 때(epoch 밀리초). GitHub가 알려 주지 않으면 null이다.
  | { readonly ok: false; readonly reason: CollectRejection; readonly code: string | null; readonly retry_at: number | null; readonly requests: number };

class Stop extends Error {
  constructor(readonly reason: CollectRejection, readonly code: string | null = null, readonly retryAt: number | null = null) {
    super(reason);
  }
}

// 응답을 읽는 함수를 받아, 요청 하나를 보내고 읽은 값을 돌려준다. linked는 Link가 말하는 다음 쪽의 유무이고, Link가 없으면 null이다.
type Api = <T>(path: `/${string}`, read: (value: unknown, linked: boolean | null) => T, accept?: string) => Promise<T>;

export async function collect(target: Target, proxy: string, signal: AbortSignal, { limits = COLLECT_LIMITS, ca }: { readonly limits?: GetLimits; readonly ca?: string } = {}): Promise<Collected> {
  const deadline = performance.now() + limits.deadlineMs;
  let requests = 0;
  const api: Api = async (path, read, accept = "application/vnd.github+json") => {
    const deadlineMs = deadline - performance.now();
    const headers = { accept, "x-github-api-version": "2022-11-28" };
    requests++;
    const got = await getPublic(`https://api.github.com${path}`, { proxy, headers, ca, limits: { ...limits, deadlineMs } }, signal);
    if (!got.ok) throw rateLimit(got.code, got.headers) ?? new Stop(got.reason, got.code);
    const answer = settle(() => ({ value: read(decodeLargeJson(got.bytes), linksNext(got.headers.get("link") ?? "")) }));
    if (!answer.ok) throw new Stop("response_invalid", answer.reason);
    return answer.value;
  };
  try {
    const checked = settle(() => ({ target: targetOf(target) }));
    if (!checked.ok) throw new Stop("target_invalid");
    const bag = await collectTarget(checked.target, api);
    const made = bag.close();
    // 요청의 타이머는 본문을 받으면 꺼진다. 마지막 응답을 읽는 시간은 여기서만 보인다.
    if (performance.now() >= deadline) throw new Stop("timed_out");
    return { ok: true, ...made, requests };
  } catch (error) {
    if (!(error instanceof Stop)) throw error;
    return { ok: false, reason: error.reason, code: error.code, retry_at: error.retryAt, requests };
  }
}

function targetOf(raw: unknown): Target {
  const kind = oneOf(pickOf(raw, ["kind"]).kind, ["pull_request", "issue", "file"]);
  const { repository, repository_id, ...rest } = fieldsOf(raw, ["kind", "repository", "repository_id", ...(kind === "file" ? (["commit", "path"] as const) : (["number"] as const))]);
  const place = { repository: matching(repository, REPOSITORY), repository_id: positive(repository_id) };
  if (kind !== "file") return { kind, ...place, number: positive(rest.number) };
  const path = stringOf(rest.path);
  // 다른 문제는 파일을 쓸 때만 뜻이 있다.
  if (pathProblem(path) === "path_invalid") throw new Stop("target_invalid");
  return { kind, ...place, commit: matching(rest.commit, GIT_SHA), path };
}

const LINK_ADDRESS = /<[^<>]*>/y;
const LINK_PARAMETER = /[ \t]*;[ \t]*(?:([\w!#$%&'*+.^`|~-]+)[ \t]*(?:=[ \t]*(?:([\w!#$%&'*+.^`|~-]+)|"((?:[^"\\]|\\.)*)"))?)?/y;
const LINK_END = /[ \t]*(?:,[ \t,]*|$)/y;

// RFC 8288의 Link에 next 관계가 있는지만 본다. 거기 적힌 주소는 쓰지 않는다. 읽지 못하면 true다: 남은 쪽이 표시 없이 빠지지 않게 한다.
function linksNext(link: string): boolean | null {
  if (link === "") return null;
  let at = 0;
  const take = (pattern: RegExp) => {
    pattern.lastIndex = at;
    const found = pattern.exec(link);
    if (found !== null) at = pattern.lastIndex;
    return found;
  };
  while (at < link.length) {
    if (take(LINK_ADDRESS) === null) return true;
    // 규격은 한 링크에서 처음 나온 rel만 보게 한다.
    let rel: string | null = null;
    for (let found = take(LINK_PARAMETER); found !== null; found = take(LINK_PARAMETER)) {
      if (found[1]?.toLowerCase() === "rel") rel ??= found[2] ?? found[3]?.replaceAll(/\\(.)/g, "$1") ?? "";
    }
    if (rel?.toLowerCase().split(/[ \t]+/).includes("next") || take(LINK_END) === null) return true;
  }
  return false;
}

function rateLimit(code: string | null, headers: Headers | null): Stop | null {
  if (headers === null || (code !== "403" && code !== "429")) return null;
  const seconds = (name: string) => (/^[0-9]{1,11}$/.test(headers.get(name) ?? "") ? Number(headers.get(name)) * 1000 : null);
  const wait = seconds("retry-after");
  const spent = headers.get("x-ratelimit-remaining") === "0";
  // 403은 한도 말고 다른 거절이기도 하다.
  if (code === "403" && wait === null && !spent) return null;
  return new Stop("rate_limited", code, wait !== null ? Date.now() + wait : spent ? seconds("x-ratelimit-reset") : null);
}

// 원문을 차례대로 담고, 들지 않는 것은 건너뛰어 적는다. 드는지는 makeBatch가 정한다.
class Bag {
  readonly #id = randomUUID();
  readonly #sources: CollectedSource[] = [];
  readonly #omitted: Omitted[] = [];
  constructor(readonly place: Place, readonly issueState?: IssueState) {}

  add(part: Omitted["part"], at: number, { kind, author, text }: Pick<CollectedSource, "kind" | "author" | "text">): void {
    const source = { kind, place: this.place, sha256: createHash("sha256").update(text).digest("hex"), fetched_at: Date.now(), author, text };
    const made = makeBatch(this.#id, [...this.#sources, source]);
    if (made.ok) this.#sources.push(source);
    else if (made.reason === "source_count" || made.reason === "too_large" || made.reason === "source_text") this.omit({ part, at, count: 1, bytes: Buffer.byteLength(text), reason: made.reason });
    else throw new Error(`collected source refused: ${made.reason}`);
  }

  omit(omitted: Omitted): void {
    this.#omitted.push(omitted);
  }

  close() {
    const made = makeBatch(this.#id, this.#sources);
    // 하나도 들지 않았다.
    if (!made.ok) throw new Stop("too_large", this.#omitted[0]?.reason);
    return { batch: made.batch, bytes: made.bytes, omitted: this.#omitted, ...(this.issueState === undefined ? {} : { issue_state: this.issueState }) };
  }
}

const collectTarget = (target: Target, api: Api): Promise<Bag> => (target.kind === "file" ? collectFile(target, api) : target.kind === "issue" ? collectIssue(target, api) : collectPull(target, api));

async function checkRepository({ repository, repository_id }: Target, api: Api): Promise<void> {
  const id = await api(`/repos/${repository}`, (value) => positive(pickOf(value, ["id"]).id));
  if (id !== repository_id) throw new Stop("wrong_repository");
}

async function collectFile(target: Target & { kind: "file" }, api: Api): Promise<Bag> {
  const { repository, repository_id, commit, path } = target;
  await checkRepository(target, api);
  const bytes = await api(`/repos/${repository}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${commit}`, (value) => {
    if (pickOf(value, ["type"]).type !== "file") throw new Stop("not_a_file");
    const file = pickOf(value, ["path", "size", "sha", "encoding", "content"]);
    const size = count(file.size);
    // 1MB를 넘는 파일은 GitHub가 내용을 비워 보낸다.
    if (size > BATCH_MAX_BYTES) throw new Stop("too_large");
    oneOf(file.encoding, ["base64"]);
    const content = Buffer.from(stringOf(file.content), "base64");
    if (content.length !== size) throw new Stop("response_invalid", "size_mismatch" satisfies FileCode);
    // 저장소 안의 파일을 가리키는 링크는 type이 file이고, 크기와 내용은 대상의 것인데 sha만 링크의 것이다.
    if (gitBlobSha(content) !== matching(file.sha, GIT_SHA)) throw new Stop("not_a_file", "blob_mismatch" satisfies FileCode);
    if (file.path !== path) throw new Stop("response_invalid", "other_target");
    return content;
    // object가 아니면 1MB를 넘는 파일의 크기를 알 수 없다. 폴더도 객체 하나로 온다.
  }, "application/vnd.github.object+json");
  const text = utf8Of(bytes);
  if (text === null) throw new Stop("not_text");
  const bag = new Bag({ repository: repository_id, commit });
  bag.add("files", 1, { kind: "repository_file", author: "unknown", text });
  return bag;
}

async function collectPull({ repository, repository_id, number }: Target & { number: number }, api: Api): Promise<Bag> {
  const pullPath = `/repos/${repository}/pulls/${number}` as const;
  const readPull = async () => {
    const pull = await api(pullPath, pullOf);
    if (pull.repository !== repository_id) throw new Stop("wrong_repository");
    if (pull.number !== number) throw new Stop("response_invalid", "other_target");
    return pull;
  };
  const pull = await readPull();
  const bag = new Bag({ repository: repository_id, commit: pull.head });
  bag.add("description", 1, { kind: "pull_request", author: pull.author, text: pull.text });

  // 묶음에 넣는 차례다.
  const lists: Readonly<Record<List, ListOf>> = {
    reviews: [`${pullPath}/reviews`, null, commentOf],
    review_comments: [`${pullPath}/comments`, pull.reviewComments, reviewCommentOf],
    comments: [`/repos/${repository}/issues/${number}/comments`, pull.comments, commentOf],
    files: [`${pullPath}/files`, pull.files, fileOf],
  };
  for (const part of LISTS) await addList(bag, part, lists[part], api);

  const again = await readPull();
  if ((["head", "comments", "reviewComments", "files"] as const).some((name) => again[name] !== pull[name])) throw new Stop("moved");
  return bag;
}

// 이슈의 주소에서만 뜻이 정해지는 HTTP 상태.
// 함정: 저장소의 이름이 바뀌었거나 저장소가 비공개가 되어도 같은 상태가 온다. 저장소를 다시 확인한 뒤에만 이슈의 일로 읽는다.
const ISSUE_CODES: ReadonlyMap<string | null, IssueProblem> = new Map([
  ["301", "issue_transferred"],
  ["404", "issue_not_found"],
  ["410", "issue_deleted"],
]);

async function collectIssue(target: Target & { number: number }, api: Api): Promise<Bag> {
  const { repository, repository_id, number } = target;
  // 이슈의 응답에는 저장소의 이름만 있고 숫자 ID가 없다.
  await checkRepository(target, api);
  // 이슈의 까닭은 모두 여기서만 낸다. 그사이 이름을 다른 저장소가 이어받았으면 받은 답은 그 저장소의 같은 번호의 것이라, 저장소의 까닭으로 끝낸다.
  const stopIssue = async (reason: CollectRejection, problem: IssueProblem): Promise<never> => {
    await checkRepository(target, api);
    throw new Stop(reason, problem);
  };
  const issueApi: Api = async (path, read, accept) => {
    try {
      return await api(path, read, accept);
    } catch (error) {
      const problem = error instanceof Stop ? ISSUE_CODES.get(error.code) : undefined;
      if (!(error instanceof Stop) || problem === undefined) throw error;
      return stopIssue(error.reason, problem);
    }
  };
  const issuePath = `/repos/${repository}/issues/${number}` as const;
  const readIssue = async () => {
    const issue = await issueApi(issuePath, issueOf);
    if (issue.number !== number) throw new Stop("response_invalid", "other_target");
    // GitHub는 PR도 이슈의 주소로 준다. 그대로 담으면 diff와 리뷰가 빠졌다는 표시 없이 PR을 읽은 결과가 된다.
    if (issue.isPull) return stopIssue("target_invalid", "pull_request");
    return issue;
  };
  const issue = await readIssue();
  const bag = new Bag({ repository: repository_id, issue: number }, issue.state);
  bag.add("description", 1, { kind: "repository_issue", author: issue.author, text: issue.text });
  const seen = await addList(bag, "comments", [`${issuePath}/comments`, issue.comments, commentOf], issueApi);
  // 늘었다가 도로 준 댓글은 처음과 끝의 수로는 보이지 않는다.
  if (seen > issue.comments) throw new Stop("moved");
  const again = await readIssue();
  // 이슈에는 머리 커밋이 없어 제목과 본문의 글로 견준다.
  if (again.comments !== issue.comments || again.text !== issue.text || again.state !== issue.state) throw new Stop("moved");
  // 그사이 이름을 다른 저장소가 이어받았으면 위의 글은 그 저장소의 것일 수 있다.
  await checkRepository(target, api);
  return bag;
}

// total은 GitHub가 미리 말한 수이고, 말하지 않으면 null이다.
type ListOf = readonly [path: `/${string}`, total: number | null, read: (item: unknown) => Item];

// 돌려주는 것은 목록에서 받은 수다.
async function addList(bag: Bag, part: List, [path, total, read]: ListOf, api: Api): Promise<number> {
  let seen = 0;
  let more = total !== 0;
  // 마지막으로 읽은 쪽 뒤에 남은 것이 있거나, 없는지 알 수 없다.
  let open = false;
  for (let page = 1; more && page <= PAGES_MAX; page++) {
    const { items, linked } = await api(`${path}?per_page=${PAGE_ITEMS}&page=${page}`, (value, linked) => ({ items: listOf(value).map(read), linked }));
    for (const item of items) {
      seen++;
      if (item === "not_given") bag.omit({ part, at: seen, count: 1, bytes: null, reason: item });
      else if (item !== "empty") bag.add(part, seen, item);
    }
    // 쪽이 짧아도 Link에 다음 쪽이 있을 수 있고, 꽉 찬 쪽은 Link가 무어라 하든 한 쪽 더 읽어 본다.
    const full = items.length >= PAGE_ITEMS;
    more = full || linked === true;
    open = linked ?? full;
  }
  const left = Math.max(0, (total ?? 0) - seen) || null;
  if (open || left !== null) bag.omit({ part, at: seen + 1, count: left, bytes: null, reason: open ? "page_limit" : "not_given" });
  return seen;
}

type Item = Pick<CollectedSource, "kind" | "author" | "text"> | "empty" | "not_given";

// 여기 없는 값(MANNEQUIN, 앞으로 생길 값)은 unknown이다.
const ASSOCIATIONS: ReadonlyMap<unknown, CollectedSource["author"]> = new Map([
  ["OWNER", "admin"],
  ["MEMBER", "collaborator"],
  ["COLLABORATOR", "collaborator"],
  ["CONTRIBUTOR", "other"],
  ["FIRST_TIMER", "other"],
  ["FIRST_TIME_CONTRIBUTOR", "other"],
  ["NONE", "other"],
]);
const authorOf = (association: unknown) => ASSOCIATIONS.get(association) ?? "unknown";
const bodyOf = (body: unknown) => (body === null ? "" : stringOf(body));
const titledOf = (title: unknown, body: unknown) => `${stringOf(title)}\n\n${bodyOf(body)}`;

function pullOf(value: unknown) {
  const { number, title, body, author_association, head, base, comments, review_comments, changed_files } = pickOf(value, ["number", "title", "body", "author_association", "head", "base", "comments", "review_comments", "changed_files"]);
  return {
    repository: positive(pickOf(pickOf(base, ["repo"]).repo, ["id"]).id),
    number: positive(number),
    head: matching(pickOf(head, ["sha"]).sha, GIT_SHA),
    author: authorOf(author_association),
    text: titledOf(title, body),
    comments: count(comments),
    reviewComments: count(review_comments),
    files: count(changed_files),
  };
}

function issueOf(value: unknown) {
  const issue = pickOf(value, ["number", "title", "body", "author_association", "comments", "state"]);
  return {
    number: positive(issue.number),
    state: oneOf(issue.state, ["open", "closed"] as const satisfies readonly IssueState[]),
    author: authorOf(issue.author_association),
    text: titledOf(issue.title, issue.body),
    comments: count(issue.comments),
    // 이슈의 응답에는 이 칸이 아예 없다.
    isPull: Object.hasOwn(issue, "pull_request"),
  };
}

function commentOf(value: unknown): Item {
  const { body, author_association } = pickOf(value, ["body", "author_association"]);
  const text = bodyOf(body);
  // 줄 댓글만 단 리뷰와 글 없는 승인은 본문이 비어 있다.
  return text === "" ? "empty" : { kind: "comment", author: authorOf(author_association), text };
}

function reviewCommentOf(value: unknown): Item {
  const comment = commentOf(value);
  const { path, line = null } = pickOf(value, ["path"]) as { readonly path: unknown; readonly line?: unknown };
  // 파일 전체에 단 댓글과 지나간 줄의 댓글은 줄이 없다.
  return typeof comment === "string" ? comment : { ...comment, text: `${quoted(path)}${line === null ? "" : `:${positive(line)}`}\n\n${comment.text}` };
}

const FILE_STATUSES = ["added", "removed", "modified", "renamed", "copied", "changed", "unchanged"] as const;

function fileOf(value: unknown): Item {
  const file = pickOf(value, ["filename", "status", "additions", "deletions"]) as Readonly<Record<string, unknown>>;
  if (file.patch === undefined) return "not_given";
  const patch = stringOf(file.patch);
  if (!isWhole(patch, count(file.additions), count(file.deletions))) return "not_given";
  const before = file.previous_filename === undefined ? "" : `${quoted(file.previous_filename)} -> `;
  return { kind: "pull_request_diff", author: "unknown", text: `${oneOf(file.status, FILE_STATUSES)} ${before}${quoted(file.filename)}\n${patch}` };
}

const HUNK = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;

// GitHub는 상한을 넘는 diff를 일부만 줄 수 있다. 더한 줄과 뺀 줄만 세면 문맥이 잘린 것을 놓쳐서 구간마다 @@의 수와도 견준다.
function isWhole(patch: string, additions: number, deletions: number): boolean {
  // 지금 구간에서 더 와야 하는 바꾸기 전과 뒤의 줄 수. 넘치면 음수가 되어 끝까지 0으로 돌아오지 않는다.
  let [before, after] = [0, 0];
  let [added, deleted] = [0, 0];
  let found = false;
  const lines = patch.split("\n");
  // 끝의 LF 뒤는 줄이 아니다.
  if (lines.at(-1) === "") lines.pop();
  for (const [at, line] of lines.entries()) {
    // git은 설정에 따라 빈 문맥 줄의 공백을 뺀다. 마지막 줄이 비었으면 잘린 자리일 수 있어 세지 않는다.
    const mark = line === "" && at < lines.length - 1 ? " " : line[0];
    // "\ No newline at end of file"은 파일의 줄이 아니다.
    if (mark === "\\") continue;
    if (before === 0 && after === 0) {
      const hunk = HUNK.exec(line);
      if (hunk === null) return false;
      [before, after] = [Number(hunk[1] ?? 1), Number(hunk[2] ?? 1)];
      found ||= before + after > 0;
    } else if (mark === " ") (before--, after--);
    else if (mark === "-") (before--, deleted++);
    else if (mark === "+") (after--, added++);
    else return false;
  }
  return found && before === 0 && after === 0 && added === additions && deleted === deletions;
}

// 파일 이름에는 줄바꿈이 들 수 있다. 첫 줄이 늘 이름의 줄이게 한다.
const quoted = (name: unknown): string => JSON.stringify(stringOf(name));
