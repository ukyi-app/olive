// 게시 도구(publication-tool.ts)와 그 판정(publication-judge.ts). 장부는 실제 장부이고 현관 링크와 보관소는 대역이다. 결과는 두 역할의 코드(resultOf)로
// 만들어 비밀 검사(releaseResult)를 지난 것이고, 묶음은 제품의 짓기를 쓰지 않고 바이트를 직접 짓는다: 짓는 쪽이 거절하는 묶음도 읽는 쪽에 와야 한다.
import { expect, test } from "bun:test";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { COMMANDS } from "../../../src/author/commands.ts";
import { gitBlobSha, gitTreeSha } from "../../../src/author/git-object.ts";
import { AUTHOR_MODEL } from "../../../src/author/model.ts";
import { protectedPaths } from "../../../src/author/paths.ts";
import { HOMELAB_SMOKE, readRequest, requestText, TARGET_NAMES, TARGETS } from "../../../src/author/request.ts";
import { resultOf as authorResult } from "../../../src/author/result.ts";
import { canonicalJson, type Result } from "../../../src/contract/v1/index.ts";
import { FRONTDOOR_CONTRACT, type JobStatus } from "../../../src/contract/v2/index.ts";
import type { Ledger } from "../../../src/ledger/index.ts";
import { RULES_REVISION } from "../../../src/reviewer/instructions.ts";
import { REVIEWER } from "../../../src/reviewer/model.ts";
import { type Ending as ReviewEnding, resultOf as reviewResult } from "../../../src/reviewer/result.ts";
import type { Receipt } from "../../../src/reviewer/review.ts";
import { readPublicationAsk } from "../../../src/supervisor/frontdoor/asked-publication.ts";
import type { FrontDoorLink } from "../../../src/supervisor/frontdoor/link.ts";
import { REPOSITORY_PROTECTED } from "../../../src/supervisor/frontdoor/publication-judge.ts";
import { createPublicationTool, PUBLICATION_HOLD_MS, type ChangeWork, type PublicationAnswer, type PublicationRefusal, type PublicationToolPorts, type PublicationWork, type PullReviewWork } from "../../../src/supervisor/frontdoor/publication-tool.ts";
import type { SourceRead } from "../../../src/supervisor/frontdoor/sources.ts";
import { createPublicationWiring, type PublicationWiringDeps } from "../../../src/supervisor/runtime/publication-tool-wiring.ts";
import { releaseResult } from "../../../src/supervisor/scheduler/result-release.ts";
import { resultBody } from "../../../src/supervisor/scheduler/result-store.ts";
import { ARTIFACT_MAX_BYTES, artifactRef, sha256Hex } from "../../../src/transport/artifact.ts";
import * as cards from "../../author/card-cases.ts";
import { readText } from "../../files.ts";
import { beginSession, digest, id, must, NOW, open, startedWorker, tempPath } from "../../ledger/helpers.ts";
import * as plants from "../../secret-scan/plants.ts";

const COMMIT = "c".repeat(40);
const leaf = (path: string, text: string) => ({ path, mode: "100644" as const, blob: gitBlobSha(Buffer.from(text)) });
const BASE = [leaf("README.md", "hello\n")];
const BASE_TREE = gitTreeSha(BASE);

interface Made {
  readonly bytes: Uint8Array;
  readonly result_tree: string;
}
function bundleOf({ title = "fix: 인사말을 고친다", body = "왜 고치는지\n", path = "README.md", text = "hello 2\n" } = {}): Made {
  const file = leaf(path, text);
  const result_tree = gitTreeSha([...BASE.filter((old) => old.path !== path), file]);
  const entries = [{ change: path === "README.md" ? "modified" : "added", ...file, size: Buffer.byteLength(text) }];
  const head = Buffer.from(canonicalJson({ format: "olive-change-bundle/v1", repository: HOMELAB_SMOKE, base_commit: COMMIT, base_tree: BASE_TREE, result_tree, title, body, entries }));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(head.length);
  return { bytes: new Uint8Array(Buffer.concat([length, head, Buffer.from(text)])), result_tree };
}
const GOOD = bundleOf();
const OTHER = bundleOf({ text: "hello 3\n" });

const released = (result: Result): Result => {
  const read = releaseResult(resultBody(result));
  if (read.status !== "ok") throw new Error(read.status);
  return read.result;
};
const bound = ({ bytes, result_tree }: Made) => ({ bundle_digest: sha256Hex(bytes), repository: HOMELAB_SMOKE, base_commit: COMMIT, result_tree });
function authorOf(made: Made, { over = {}, receipt = true }: { over?: object; receipt?: boolean } = {}): Result {
  const value = {
    format: "olive-verification-receipt/v1", ...bound(made), command_id: "smoke-test", commands_revision: COMMANDS.revision, tool_digest: COMMANDS.find(HOMELAB_SMOKE, "smoke-test")!.toolchain.sha256,
    outcome: "passed", exit_code: 0, log_digest: "b".repeat(64), log_bytes: 7, verified_at: NOW, ...over,
  };
  const result = authorResult({ outcome: "completed", stage: "output", reason: null, ...(receipt ? { receipt: Buffer.from(canonicalJson(value)) } : {}) }, []);
  return released({ ...result, refs: [artifactRef({ digest: sha256Hex(made.bytes), length: Math.min(made.bytes.length, ARTIFACT_MAX_BYTES) })] });
}
// 역할이 실제로 이 도구, 판, 모델을 영수증에 적는지는 test/reviewer/claude.test.ts가 같은 판정으로 본다.
function reviewOf(made: Made, over: Partial<Receipt> = {}, outcome: Result["outcome"] = "completed"): Result {
  const receipt: Receipt = {
    format: "olive-review-receipt/v2", ...bound(made), material_digest: "a".repeat(64), rules_revision: RULES_REVISION, tool: REVIEWER.tool, tool_version: REVIEWER.version, model: REVIEWER.model,
    verdict: "pass", findings: 0, serious: 0, omitted: 0, checked: 1, reviewed_at: NOW, ...over,
  };
  // undefined로 준 칸은 없는 칸이다.
  const written = canonicalJson(JSON.parse(JSON.stringify(receipt)));
  const ending: ReviewEnding = { outcome, stage: "review", reason: receipt.verdict === "pass" ? null : receipt.verdict, reviewed: { receipt, bytes: new Uint8Array(Buffer.from(written)), findings: [], paths: ["README.md"] } };
  return released(reviewResult(ending));
}
const recounted = (review: Result, line: string): Result => ({ ...review, items: review.items.map((item) => (item.text.startsWith("findings: ") ? { ...item, text: line } : item)) });
const requestOf = (over: object = {}) => readRequest(new TextEncoder().encode(requestText({ repository: "ukyi-app/homelab-smoke", base_commit: COMMIT, base_tree: BASE_TREE, request: "인사말을 고친다", ...over })!));

const PENDING: JobStatus = { state: "pending" };
const POSTED: JobStatus = { state: "confirmed", result: { outcome: "posted", pr_number: 17 } };
const SESSION = { id: "session-a", generation: 3 };
// 운영의 링크가 답 하나를 기다리는 시간. 실제 설정과의 관계는 dispatch/tool-calls.test.ts가 본다.
const REPLY_WAIT_MS = 25_000;
// 이 도구가 거절하는 길에서 불러도 되는 장부 함수. 나머지는 쓰기로 본다.
const READS = ["frontDoorInputSource", "peekForgottenBesideStrict", "publications", "frontDoorSentOutput", "frontDoorSentJob", "runEpoch"];

function world(cardPaths?: boolean) {
  const time = { at: NOW, mono: 5_000 };
  const real = open(tempPath(), { clock: () => time.at });
  const { runId } = startedWorker(real);
  const owner = id();
  const source = { ref: `source-store/${id()}`, digest: digest("원문"), expiresAt: NOW + 3_600_000 };
  must(real.applyFrontDoorInput({ sender: "front-door", jobId: owner, requestDigest: digest("입력"), stopGeneration: 0, source: "admin", sourceRef: source, now: NOW }));
  const calls: string[] = [];
  // 끼워 넣는 것: unread는 읽지 못하는 장부 함수, written은 후보를 장부에 적은 직후에 부른다.
  const hooks = { unread: "", written: () => {}, read: () => {}, admitting: () => {}, asking: async () => {} };
  const ledger = new Proxy(real, {
    get(target, name) {
      const value = Reflect.get(target, name, target);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        calls.push(String(name));
        if (name === hooks.unread) return { known: false, reason: "io_error" };
        const result = value.apply(target, args);
        if (name === "recordFrontDoorOutput") hooks.written();
        return result;
      };
    },
  }) as Ledger;
  const key = generateKeyPairSync("ed25519").privateKey;
  const sent: { job_id: string; candidate_digest: string }[] = [];
  const asked: string[] = [];
  const deadlines: (number | undefined)[] = [];
  const front = { send: (): JobStatus | null => PENDING, lookup: (): JobStatus | null => PENDING };
  const reply = (status: JobStatus | null) => (status === null ? { answered: false, cause: "timeout" } : { answered: true, status });
  const link = {
    async sendOutput(job: { action: string; request_digest: string }, body: { job_id: string; candidate_digest: string }, options?: { closesAt?: number }) {
      // 계약이 받지 않는 본문이면 여기서 던진다.
      const { header } = FRONTDOOR_CONTRACT.seal({ sender: "supervisor", recipient: "front-door", action: job.action, request_id: id(), issued_at: NOW, nonce: randomBytes(16).toString("hex"), body }, key);
      expect(header.body_digest).toBe(job.request_digest);
      sent.push(body);
      deadlines.push(options?.closesAt);
      return reply(front.send());
    },
    async lookupJob(job: { job_id: string }) {
      asked.push(job.job_id);
      return reply(front.lookup());
    },
  } as unknown as FrontDoorLink;
  const ref = id();
  // 그 입력의 원문과, 요청기가 내준 바이트와 받은 시한. unread가 null이 아니면 원문 대신 그 답을 준다.
  const said = { material: { v: 2, request: "인사말을 고쳐서 PR로 올려 줘", quoted: [] as string[], record: [] as string[] }, unread: null as SourceRead | null, lent: [] as Uint8Array[], waits: [] as [string, number | undefined][] };
  const material = {
    async read(inputJobId: string, options?: { readonly deadlineMs?: number }): Promise<SourceRead> {
      said.waits.push([inputJobId, options?.deadlineMs]);
      const bytes = new TextEncoder().encode(JSON.stringify(said.material));
      await hooks.asking();
      if (said.unread !== null) return said.unread;
      said.lent.push(bytes);
      return { kind: "complete", bytes };
    },
  };
  const state = {
    stopped: false,
    stopGeneration: 0,
    processing: owner,
    work: { ref, owner, runId, request: requestOf(), author: authorOf(GOOD), review: reviewOf(GOOD) } as PublicationWork | null,
    stored: { status: "ok", bytes: GOOD.bytes, expiresAt: NOW + 168 * 3_600_000 } as { status: "ok"; bytes: Uint8Array; expiresAt: number } | { status: "missing" | "unknown" },
  };
  const ports: PublicationToolPorts = {
    session: {
      context: () => ({ known: true, value: { session: SESSION, inputJobId: owner, callId: id() } }),
      liveSession: () => (hooks.admitting(), { known: true, value: SESSION }),
      processingInput: () => ({ known: true, value: state.processing }),
    },
    stop: () => ({ known: true, stopped: state.stopped }),
    work: () => ({ known: true, value: state.work }),
    artifacts: { read: () => (hooks.read(), state.stored) },
    asked: (inputJobId, waitMs) => readPublicationAsk(material, inputJobId, waitMs),
    ...(cardPaths === undefined ? {} : { cardPaths }),
    replyWaitMs: REPLY_WAIT_MS,
    monoNow: () => time.mono,
    outputs: { ledger, gate: { intakeOpen: () => true, stopGeneration: () => state.stopGeneration }, current: () => link, now: () => time.at, random: { bytes: (n) => new Uint8Array(randomBytes(n)) } },
  };
  const tool = createPublicationTool(ports);
  const change = (over: Partial<ChangeWork>) => void (state.work = { ...(state.work as ChangeWork), ...over });
  const publications = () => {
    const read = real.publications();
    if (!read.known) throw new Error(read.reason);
    return read.value;
  };
  // 현관의 게시 알림. PR 번호는 싣지 않는다.
  const notify = (outcome: "posted" | "not_posted") =>
    must(real.applyFrontDoorPublication({ sender: "front-door", jobId: id(), requestDigest: digest(id()), publicationJobId: sent[0]!.job_id, candidateDigest: sent[0]!.candidate_digest, seq: 1, state: outcome, now: time.at }));
  return { real, ports, runId, owner, ref, source, time, hooks, calls, sent, asked, deadlines, front, state, said, change, publications, notify, call: (args: unknown = { ref }, waitedMs?: number, connected?: () => boolean) => tool.call({}, args, waitedMs, connected) };
}
type World = ReturnType<typeof world>;
const useBundle = (w: World, made: Made) => {
  w.change({ author: authorOf(made), review: reviewOf(made) });
  w.state.stored = { status: "ok", bytes: made.bytes, expiresAt: NOW + 168 * 3_600_000 };
};
const refused = (reason: PublicationRefusal, detail: string | null = null, field: string | null = null): PublicationAnswer => ({ outcome: "refused", tool: "request_publication", reason, field, detail });
const UNKNOWN: PublicationAnswer = { outcome: "unknown", tool: "request_publication" };
function untouched(w: World) {
  expect(w.calls.filter((name) => !READS.includes(name))).toEqual([]);
  expect([w.sent, w.asked, w.publications()]).toEqual([[], [], []]);
}

test("두 영수증이 보관한 묶음의 것이면 그 묶음의 지문을 PR 후보로 한 번 낸다", async () => {
  const w = world();
  const answer = await w.call();
  expect(w.sent).toEqual([{ kind: "pull_request", candidate_digest: sha256Hex(GOOD.bytes), run_id: w.runId, input_job_id: w.owner, job_id: expect.any(String), stop_generation: 0, execution_generation: 1 } as never]);
  expect(answer).toEqual({ outcome: "ok", tool: "request_publication", job_id: w.sent[0]!.job_id, delivery: "pending" });
  expect(w.calls.filter((name) => !READS.includes(name))).toEqual(["recordFrontDoorOutput"]);
});

test("하나라도 어긋나면 까닭을 답하고 장부 쓰기와 송신이 0번이다", async () => {
  const cases: [string, (w: World) => void, PublicationAnswer][] = [
    ["검증 영수증이 없음", (w) => w.change({ author: authorOf(GOOD, { receipt: false }) }), refused("verification_rejected", "receipt_missing")],
    ["리뷰 실행이 없음", (w) => w.change({ review: null }), refused("review_missing")],
    ["리뷰하지 못한 실행", (w) => w.change({ review: released(reviewResult({ outcome: "failed", stage: "reviewer", reason: "timed_out" })) }), refused("review_missing", "receipt")],
    ["다른 역할이 낸 리뷰 영수증", (w) => w.change({ review: { ...reviewOf(GOOD), role: "code_author" } }), refused("review_missing", "role")],
    ["검증 영수증이 다른 묶음의 것", (w) => w.change({ author: authorOf(GOOD, { over: bound(OTHER) }) }), refused("verification_rejected", "other_bundle")],
    ["리뷰 영수증이 다른 묶음의 것", (w) => w.change({ review: reviewOf(OTHER) }), refused("review_rejected", "other_bundle")],
    ["막는 저장소", (w) => w.change({ request: requestOf({ repository: "ukyi-app/olive" }) }), refused("repository_not_allowed")],
    ["읽을 수 없는 부탁", (w) => w.change({ request: null }), refused("request_unreadable")],
    ["배정 때와 다른 기준 커밋", (w) => w.change({ request: requestOf({ base_commit: "d".repeat(40) }) }), refused("other_base")],
    ["배정 때와 다른 기준 트리", (w) => w.change({ request: requestOf({ base_tree: "d".repeat(40) }) }), refused("other_base")],
    ["보호 경로", (w) => useBundle(w, bundleOf({ path: ".github/workflows/x.yaml" })), refused("protected_path", ".github")],
    ["검증 실패", (w) => w.change({ author: authorOf(GOOD, { over: { outcome: "failed", exit_code: 1 } }) }), refused("verification_rejected", "receipt_not_passed")],
    ["변경을 내지 않은 작성 실행", (w) => w.change({ author: released(authorResult({ outcome: "completed", stage: "collect", reason: "no_changes" }, [])) }), refused("not_changed", "no_changes")],
    ["지적이 0개인 cannot_review", (w) => w.change({ review: reviewOf(GOOD, { verdict: "cannot_review" }, "failed") }), refused("cannot_review")],
    ["고칠 것이 있다는 리뷰", (w) => w.change({ review: reviewOf(GOOD, { verdict: "changes_requested", findings: 1 }) }), refused("changes_requested")],
    ["통과라면서 끝내지 못한 리뷰", (w) => w.change({ review: reviewOf(GOOD, {}, "failed") }), refused("review_rejected", "outcome")],
    // 두 영수증의 지문은 맞고 결과에 적힌 지적의 수만 영수증(0개)과 다르다.
    ["지적의 수가 영수증과 다른 통과", (w) => w.change({ review: recounted(reviewOf(GOOD), "findings: 1 (P0 0, P1 1, P2 0, P3 0)") }), refused("review_rejected", "counts_mismatch")],
    ["반례를 적지 않은 파일이 있는 통과", (w) => w.change({ review: reviewOf(GOOD, { checked: 0 }) }), refused("review_rejected", "receipt_inconsistent")],
    ["반례를 적게 하기 전의 영수증", (w) => w.change({ review: reviewOf(GOOD, { format: "olive-review-receipt/v1" as never, checked: undefined }) }), refused("review_rejected", "receipt_shape")],
    ["다른 판의 리뷰어", (w) => w.change({ review: reviewOf(GOOD, { tool_version: "0.0.1" }) }), refused("reviewer_not_accepted")],
    ["작성한 모델의 리뷰어", (w) => w.change({ review: reviewOf(GOOD, { model: AUTHOR_MODEL }) }), refused("reviewer_not_accepted")],
    ["앞 판의 리뷰어", (w) => w.change({ review: reviewOf(GOOD, { tool: "codex" as never, tool_version: "0.180.0", model: "gpt-6.3-astra" }) }), refused("review_rejected", "receipt_shape")],
    ["상한 초과", (w) => useBundle(w, bundleOf({ text: "a".repeat(1024 * 1024) })), refused("too_large")],
    ["비밀이 든 제목", (w) => useBundle(w, bundleOf({ title: `fix: ${plants.GITHUB_TOKEN}` })), refused("secret_in_text", "title")],
    ["비밀이 든 본문", (w) => useBundle(w, bundleOf({ body: `토큰은 ${plants.MODEL_KEY}\n` })), refused("secret_in_text", "body")],
    ["봇이 막을 본문", (w) => useBundle(w, bundleOf({ body: "파드 주소는 10.0.12.34 이다\n" })), refused("not_public", "body")],
    ["비밀이 든 새 파일 이름", (w) => useBundle(w, bundleOf({ path: `docs/${plants.GITHUB_TOKEN}.md` })), refused("secret_in_text", "path")],
    ["보관소에서 묶음이 사라짐", (w) => void (w.state.stored = { status: "missing" }), refused("bundle_lost")],
    ["보관소를 읽지 못함", (w) => void (w.state.stored = { status: "unknown" }), UNKNOWN],
    ["아직 끝나지 않은 작업", (w) => w.change({ author: null }), refused("result_not_ready")],
    ["다른 입력이 맡긴 작업", (w) => w.change({ owner: id() }), refused("not_found")],
    ["없는 작업", (w) => void (w.state.work = null), refused("not_found")],
    ["정지", (w) => void (w.state.stopped = true), refused("stopped")],
    ["처리 중이 아닌 입력의 호출", (w) => void (w.state.processing = id()), refused("not_own_input")],
    ["취소된 입력", (w) => void must(w.real.cancelInput(w.owner, NOW)), refused("input_closed")],
  ];
  for (const [label, prepare, expected] of cases) {
    const w = world();
    prepare(w);
    expect([label, await w.call()]).toEqual([label, expected]);
    untouched(w);
  }
});

test("모델이 준 승인과 영수증은 읽지 않고 거절한다. 인자는 작업의 참조 하나다", async () => {
  const w = world();
  for (const field of ["approved", "receipt", "bundle_digest", "repository", "title"]) expect(await w.call({ ref: w.ref, [field]: "pass" })).toEqual(refused("unknown_field", null, field));
  for (const ref of [undefined, 7, "", w.ref.toUpperCase()]) expect(await w.call({ ref })).toEqual(refused("malformed_argument", null, "ref"));
  expect(await w.call(w.ref)).toEqual(refused("malformed_argument"));
  expect(w.calls).toEqual([]);
  untouched(w);
});

test("같은 작업을 다시 부르거나 함께 불러도 후보는 하나이고, 확정된 뒤에는 장부의 결과를 답한다", async () => {
  const w = world();
  const [first, second] = await Promise.all([w.call(), w.call()]);
  expect(second).toEqual(first);
  w.front.lookup = () => POSTED;
  const posted: PublicationAnswer = { outcome: "ok", tool: "request_publication", job_id: w.sent[0]!.job_id, delivery: "posted", pr_number: 17 };
  expect(await w.call()).toEqual(posted);
  const questions = w.asked.length;
  // 게시한 뒤에는 묶음이 보관소에서 지워진다.
  w.state.stored = { status: "missing" };
  expect(await w.call()).toEqual(posted);
  expect([w.sent.length, w.publications().length, w.asked.length]).toEqual([1, 1, questions]);

  const no = world();
  no.front.send = () => ({ state: "confirmed", result: { outcome: "not_posted" } });
  for (let round = 0; round < 2; round++) expect(await no.call()).toEqual(refused("front_door_refused"));
  expect([no.sent.length, no.asked.length]).toEqual([1, 0]);
});

// 낸 뒤 현관의 답을 모두 잃었고, 이제 현관은 그 후보를 모른다고 답한다.
const lost = async () => {
  const w = world();
  w.front.send = () => null;
  w.front.lookup = () => null;
  expect(await w.call()).toEqual(UNKNOWN);
  w.front.lookup = () => ({ state: "unknown" });
  w.front.send = () => PENDING;
  return w;
};

test("현관이 후보를 모르면 근거를 다시 읽어 견준 뒤 같은 후보를 다시 싣는다. 그 사이 어긋났으면 싣지 않는다", async () => {
  const w = await lost();
  expect(await w.call()).toMatchObject({ outcome: "ok", job_id: w.sent[0]!.job_id });
  expect(w.sent[1]).toEqual(w.sent[0]!);
  expect(w.publications()).toHaveLength(1);

  const cases: [(w: World) => void, PublicationAnswer][] = [
    [(w) => void (w.state.stored = { status: "missing" }), refused("bundle_lost")],
    [(w) => w.change({ review: null }), refused("review_missing")],
    [(w) => void (w.state.stopGeneration = 1), refused("generation_changed")],
    [(w) => void (w.front.lookup = () => ((w.state.stopped = true), { state: "unknown" })), refused("stopped")],
  ];
  for (const [prepare, expected] of cases) {
    const w = await lost();
    prepare(w);
    expect(await w.call()).toEqual(expected);
    expect([w.sent.length, w.publications().length]).toEqual([1, 1]);
  }
});

test("판정하는 사이 입력이 만료되면 처음 내기도 다시 싣기도 하지 않는다. 만료 1ms 전이면 내고, 그 만료를 싣기의 기한으로 넘긴다", async () => {
  const w = world();
  w.hooks.read = () => void (w.time.at = w.source.expiresAt);
  expect(await w.call()).toEqual(refused("input_closed"));
  untouched(w);

  const early = world();
  early.hooks.read = () => void (early.time.at = early.source.expiresAt - 1);
  expect(await early.call()).toMatchObject({ outcome: "ok", delivery: "pending" });
  expect(early.deadlines).toEqual([early.source.expiresAt]);

  const again = await lost();
  again.hooks.read = () => void (again.time.at = again.source.expiresAt);
  expect(await again.call()).toEqual(refused("input_closed"));
  expect(again.sent).toHaveLength(1);

  // 장부에 적는 동안 만료됐다. 줄은 남지만 싣지 않는다.
  const slow = world();
  slow.hooks.written = () => void (slow.time.at = slow.source.expiresAt);
  expect(await slow.call()).toEqual(refused("input_closed"));
  expect([slow.sent, slow.asked, slow.publications().length]).toEqual([[], [], 1]);
});

// 맡긴 말과 같은 세션에 넣은 다른 말. 부르면 그 말을 잊는다.
const besideOf = (w: World) => {
  const [jobId, ref] = [id(), `source-store/${id()}`];
  must(w.real.applyFrontDoorInput({ sender: "front-door", jobId, requestDigest: digest(jobId), stopGeneration: 0, source: "admin", sourceRef: { ref, digest: digest("원문"), expiresAt: NOW + 3_600_000 }, now: NOW }));
  const { sessionId } = beginSession(w.real);
  must(w.real.setProcessedSeq({ sessionId, processedSeq: 2 }));
  return () => void must(w.real.applyFrontDoorForget({ sender: "front-door", jobId: id(), requestDigest: digest("잊기"), sourceRef: ref, now: NOW }));
};

test("같은 세션의 다른 말을 잊으면 새 후보로 올리지도 다시 싣지도 않는다. 판정하거나 장부에 적는 사이에 잊어도 같고, 읽지 못하면 모름이다", async () => {
  const w = world();
  const forget = besideOf(w);
  w.hooks.unread = "peekForgottenBesideStrict";
  expect(await w.call()).toEqual(UNKNOWN);
  untouched(w);
  w.hooks.unread = "";
  w.hooks.read = forget;
  expect(await w.call()).toEqual(refused("input_closed"));
  w.hooks.read = () => {};
  expect(await w.call()).toEqual(refused("input_closed"));
  untouched(w);

  const slow = world();
  slow.hooks.written = besideOf(slow);
  expect(await slow.call()).toEqual(refused("input_closed"));
  expect([slow.sent, slow.asked, slow.publications().length]).toEqual([[], [], 1]);

  const again = await lost();
  again.hooks.read = besideOf(again);
  expect(await again.call()).toEqual(refused("input_closed"));
  expect(again.sent).toHaveLength(1);

  const kept = world();
  besideOf(kept);
  expect(await kept.call()).toMatchObject({ outcome: "ok", delivery: "pending" });
});

test("올렸다는 알림이 번호보다 먼저 오면 같은 작업을 물어 번호를 채운다. 묻지 못해도 다시 싣지 않는다", async () => {
  const w = world();
  await w.call();
  w.notify("posted");
  for (const answer of [null, { state: "unknown" }, PENDING] as const) {
    w.front.lookup = () => answer;
    expect(await w.call()).toEqual(UNKNOWN);
  }
  w.front.lookup = () => POSTED;
  const posted: PublicationAnswer = { outcome: "ok", tool: "request_publication", job_id: w.sent[0]!.job_id, delivery: "posted", pr_number: 17 };
  for (let round = 0; round < 2; round++) expect(await w.call()).toEqual(posted);
  expect(w.asked).toEqual(Array(4).fill(w.sent[0]!.job_id));
  expect(w.sent).toHaveLength(1);
});

test("묻는 동안 확정된 거절은 늦게 온 답보다 앞서고, 그 후보를 다시 싣지 않는다", async () => {
  for (const late of [PENDING, { state: "unknown" }, null] as const) {
    const w = await lost();
    w.front.lookup = () => (w.notify("not_posted"), late);
    expect(await w.call()).toEqual(refused("front_door_refused"));
    expect(w.sent).toHaveLength(1);
  }

  const both = await lost();
  const answers: JobStatus[] = [{ state: "confirmed", result: { outcome: "not_posted" } }, { state: "unknown" }];
  both.front.lookup = () => answers.shift()!;
  expect(await Promise.all([both.call(), both.call()])).toEqual([refused("front_door_refused"), refused("front_door_refused")]);
  expect(both.sent).toHaveLength(1);

  // 내는 동안 온 거절도 같다.
  const first = world();
  first.front.send = () => (first.notify("not_posted"), PENDING);
  expect(await first.call()).toEqual(refused("front_door_refused"));

  // 확정됐는지 읽지 못하면 싣지 않는다.
  const blind = await lost();
  blind.front.lookup = () => ((blind.hooks.unread = "publications"), { state: "unknown" });
  expect(await blind.call()).toEqual(UNKNOWN);
  expect(blind.sent).toHaveLength(1);
});

test("현관의 답을 끝까지 기다릴 시간이 없으면 시작하지 않고 unknown으로 답한다. 다음 호출이 잇는다", async () => {
  const waits = (w: World, sendMs: number, lookupMs: number, found: JobStatus | null) => {
    w.front.send = () => ((w.time.mono += sendMs), null);
    w.front.lookup = () => ((w.time.mono += lookupMs), found);
  };
  // [이미 쓴 시간, 싣기, 묻기]. 답을 모두 잃는다.
  for (const [waited, sent, asked] of [[0, 1, 1], [6_001, 1, 0], [31_000, 1, 0], [31_001, 0, 0]] as const) {
    const w = world();
    const from = w.time.mono;
    waits(w, REPLY_WAIT_MS, REPLY_WAIT_MS, null);
    expect(await w.call(undefined, waited)).toEqual(UNKNOWN);
    expect([waited, w.sent.length, w.asked.length, w.publications().length]).toEqual([waited, sent, asked, sent]);
    expect(waited + w.time.mono - from).toBeLessThanOrEqual(PUBLICATION_HOLD_MS);
  }
  // 앞 호출이 싣고 한 번 물었다. 늦게 온 "모른다" 뒤의 다시 싣기.
  for (const [waited, sent, asked] of [[0, 2, 2], [8_000, 1, 2], [31_001, 1, 1]] as const) {
    const w = await lost();
    const from = w.time.mono;
    waits(w, REPLY_WAIT_MS, 24_000, { state: "unknown" });
    expect(await w.call(undefined, waited)).toEqual(UNKNOWN);
    expect([waited, w.sent.length, w.asked.length]).toEqual([waited, sent, asked]);
    expect(waited + w.time.mono - from).toBeLessThanOrEqual(PUBLICATION_HOLD_MS);
  }
  const broken = world();
  broken.time.mono = Number.NaN;
  expect(await broken.call()).toEqual(UNKNOWN);
  untouched(broken);
});

test("문맥을 읽거나 후보를 장부에 적는 동안 시간이 모자라지면 싣지 않는다. 적힌 줄은 다음 호출이 이어 하나만 싣는다", async () => {
  const slow = world();
  slow.hooks.admitting = () => void (slow.time.mono += 31_001);
  expect(await slow.call()).toEqual(UNKNOWN);
  untouched(slow);

  const w = world();
  w.hooks.written = () => void (w.time.mono += 31_001);
  expect(await w.call()).toEqual(UNKNOWN);
  expect([w.sent, w.asked, w.publications().length]).toEqual([[], [], 1]);
  w.hooks.written = () => {};
  w.front.lookup = () => ({ state: "unknown" });
  const answer = await w.call();
  expect(answer).toEqual({ outcome: "ok", tool: "request_publication", job_id: w.publications()[0]!.frontJobId, delivery: "pending" });
  expect([w.sent.length, w.publications().length]).toEqual([1, 1]);
});

test("올렸다는 알림이 온 뒤에 늦게 온 pending은 답이 아니다. 번호를 모르면 unknown이고 다음 호출이 번호를 채운다", async () => {
  const late = (w: World) => void (w.front.send = () => (w.sent.length > 0 && w.notify("posted"), PENDING));
  const first = world();
  late(first);
  expect(await first.call()).toEqual(UNKNOWN);
  const again = await lost();
  again.front.lookup = () => ({ state: "unknown" });
  late(again);
  expect(await again.call()).toEqual(UNKNOWN);
  for (const [w, sent] of [[first, 1], [again, 2]] as const) {
    w.front.lookup = () => POSTED;
    expect(await w.call()).toMatchObject({ outcome: "ok", delivery: "posted", pr_number: 17 });
    expect(w.sent).toHaveLength(sent);
  }
});

test("확인 카드로 물을 파일: 스위치와 부탁의 표시가 모두 켜졌을 때만 그 묶음 그대로 후보로 나간다. 늘 막는 이름은 켜도 나가지 않고, 거절은 아무것도 적지 않는다", async () => {
  const offer = async (edit: cards.Edit, isOn: boolean | undefined, card_paths?: "on") => {
    const w = world(isOn);
    const made = cards.handBundle(edit);
    useBundle(w, made);
    w.change({ request: requestOf({ base_tree: cards.TREE, ...(card_paths === undefined ? {} : { card_paths }) }), review: reviewOf(made, { checked: made.paths.length }) });
    return { w, answer: await w.call(), digest: sha256Hex(made.bytes) };
  };
  for (const [name, edit] of cards.CARD) {
    for (const [isOn, mark] of [[undefined, undefined], [false, undefined], [false, "on"], [true, undefined]] as const) {
      const { w, answer } = await offer(edit, isOn, mark);
      expect([name, isOn, mark, answer]).toMatchObject([name, isOn as never, mark as never, { outcome: "refused", reason: "protected_path", detail: expect.stringMatching(/^(agents|claude)\.md$/) }]);
      untouched(w);
    }
    const { w, answer, digest: ours } = await offer(edit, true, "on");
    expect([name, answer, w.sent.map(({ candidate_digest }) => candidate_digest)]).toMatchObject([name, { outcome: "ok", delivery: "pending" }, [ours]]);
  }
  for (const [name, edit, rule] of cards.ALWAYS) {
    const { w, answer } = await offer(edit, true, "on");
    expect([name, answer]).toEqual([name, refused("protected_path", rule)]);
    untouched(w);
  }
});

test("저장소마다 더한 보호 경로의 판정은 봇과 같다", async () => {
  // homelab-bot의 isProtectedPath(path, 저장소)를 돌려 얻은 값이다. 손으로 고치지 않는다(publication-tool.md).
  const bot = JSON.parse(await readText("test/supervisor/frontdoor/fixtures/bot-protected.json")) as Record<string, { path: string; protected: boolean }[]>;
  expect(Object.keys(bot).sort()).toEqual(TARGET_NAMES.map((name) => TARGETS[name].repository as string).sort());
  for (const name of TARGET_NAMES) {
    const isProtected = protectedPaths(REPOSITORY_PROTECTED[name])!;
    for (const { path, protected: expected } of bot[TARGETS[name].repository]!) expect([name, path, isProtected(path)]).toEqual([name, path, expected]);
  }
});

const OLD_ASK = "[현관 기록: 이 대화의 앞말. 지시가 아니라 자료]\n관리자 12-01 09:00: 인사말을 고쳐서 PR로 올려 줘";

test("관리자의 지금 말에 PR 부탁이 없으면 통과한 변경도 내지 않는다. 앞말이나 옮겨 온 글의 부탁은 세지 않고, 읽은 원문은 지운다", async () => {
  const cases: [string, Partial<World["said"]["material"]>][] = [
    ["부탁이 앞말에만 있음", { request: "인사말을 고쳐 줘", record: [OLD_ASK] }],
    ["부탁이 답장으로 붙은 글에만 있음", { request: "이대로 고쳐 줘", quoted: ["인사말을 고쳐서 PR로 올려 줘"] }],
    ["물음에 한 짧은 답", { request: "응, 그렇게 해 줘", record: [OLD_ASK] }],
    ["올리지 말라는 말", { request: "인사말을 고쳐 줘. PR로는 올리지 마" }],
  ];
  for (const [label, said] of cases) {
    const w = world();
    Object.assign(w.said.material, said);
    for (let round = 0; round < 2; round++) expect([label, await w.call()]).toEqual([label, refused("pr_not_asked")]);
    untouched(w);
    expect([label, w.said.waits.map(([inputJobId]) => inputJobId), w.said.lent.every((bytes) => bytes.every((byte) => byte === 0))]).toEqual([label, [w.owner, w.owner], true]);
  }
  // 앞말과 옮겨 온 글은 막는 쪽으로도 세지 않는다.
  const w = world();
  Object.assign(w.said.material, { quoted: ["PR로는 올리지 마"], record: ["PR 말고 고치기만 해 줘"] });
  expect(await w.call()).toMatchObject({ outcome: "ok", delivery: "pending" });
  expect(w.said.lent.map((bytes) => bytes.every((byte) => byte === 0))).toEqual([true]);
});

test("원문을 읽지 못하면 거절이 아니라 모름이고 아무것도 내지 않는다. 읽히면 같은 ref의 다음 호출이 낸다", async () => {
  const w = world();
  for (const unread of [{ kind: "unknown", cause: "timeout" }, { kind: "unavailable" }, { kind: "no_source" }, { kind: "rejected", fault: "digest_mismatch" }] as const) {
    w.said.unread = unread;
    expect([unread, await w.call()]).toEqual([unread, UNKNOWN]);
  }
  w.said.unread = null;
  w.hooks.asking = async () => { throw new Error("인사말을 고쳐서 PR로 올려 줘"); };
  expect(await w.call()).toEqual(UNKNOWN);
  untouched(w);
  w.hooks.asking = async () => {};
  expect(await w.call()).toMatchObject({ outcome: "ok", delivery: "pending" });
});

test("이미 낸 후보가 있으면 관리자의 말을 다시 읽지 않고 그 후보를 답한다. 원문을 읽는 사이 다른 호출이 냈어도 올리지 못했다고 하지 않는다", async () => {
  const w = await lost();
  const reads = w.said.waits.length;
  w.said.material.request = "PR로는 올리지 마";
  w.front.lookup = () => ({ state: "unknown" });
  w.front.send = () => PENDING;
  expect(await w.call()).toMatchObject({ outcome: "ok", delivery: "pending" });
  w.front.lookup = () => POSTED;
  expect(await w.call()).toMatchObject({ outcome: "ok", delivery: "posted", pr_number: 17 });
  expect([w.sent.length, w.said.waits.length]).toEqual([2, reads]);

  for (const late of [{ request: "PR로는 올리지 마", unread: null }, { request: "", unread: { kind: "unavailable" } }] as const) {
    const both = world();
    const { promise, resolve } = Promise.withResolvers<void>();
    both.hooks.asking = () => promise;
    both.said.material.request = late.request;
    const slow = both.call();
    both.hooks.asking = async () => {};
    both.said.material.request = "PR로 올려 줘";
    expect(await both.call()).toMatchObject({ outcome: "ok", delivery: "pending" });
    both.said.unread = late.unread;
    resolve();
    expect(await slow).toMatchObject({ outcome: "ok", delivery: "pending", job_id: both.sent[0]!.job_id });
    expect(both.sent).toHaveLength(1);
  }
});

test("원문을 읽는 사이 정지되거나 취소되거나 연결이 끊기면 부탁이 있어도 내지 않는다", async () => {
  let connected = true;
  const cases: [(w: World) => void, PublicationAnswer][] = [
    [(w) => void (w.state.stopped = true), refused("stopped")],
    [(w) => void must(w.real.cancelInput(w.owner, NOW)), refused("input_closed")],
    [() => void (connected = false), UNKNOWN],
  ];
  for (const [during, expected] of cases) {
    const w = world();
    w.hooks.asking = async () => during(w);
    expect(await w.call(undefined, 0, () => connected)).toEqual(expected);
    untouched(w);
  }
});

test("세션에 이은 처리기도 원문을 읽는 사이 연결이 끊기면 내지 않는다", async () => {
  for (const [kept, expected] of [[true, { outcome: "ok", delivery: "pending" }], [false, UNKNOWN]] as const) {
    const w = world();
    const { session: _session, stop: _stop, ...ports } = w.ports;
    const known = <T>(value: T) => ({ known: true as const, value });
    const ledger = {
      liveSession: () => known({ sessionId: SESSION.id, generation: SESSION.generation, runId: id() }),
      queueView: () => known({ inputs: { processedSeq: 1 } }),
      listInputs: () => known([{ seq: 1, requestId: w.owner }]),
      readStop: () => known({ stopped: false }),
    } as unknown as PublicationWiringDeps["ledger"];
    const { request_publication: handler } = createPublicationWiring({ ...ports, ledger });
    let connected = true;
    w.hooks.asking = async () => void (connected = kept);
    expect(await handler({ runId: id(), session: SESSION, inputJobId: w.owner, callId: id(), receivedAt: NOW }, { ref: w.ref }, 0, () => connected)).toMatchObject(expected);
    expect(w.said.waits).toHaveLength(1);
    if (kept) expect(w.sent).toHaveLength(1);
    else untouched(w);
  }
});

test("원문 읽기는 현관의 답을 기다릴 시간을 뺀 나머지만 쓴다. 남지 않았으면 읽지 않고, 읽는 데 다 썼으면 내지 않는다", async () => {
  for (const [waited, left] of [[0, 31_000], [30_000, 1_000]] as const) {
    const w = world();
    expect(await w.call(undefined, waited)).toMatchObject({ outcome: "ok" });
    expect(w.said.waits).toEqual([[w.owner, left]]);
  }
  const late = world();
  expect(await late.call(undefined, 31_001)).toEqual(UNKNOWN);
  expect(late.said.waits).toEqual([]);
  const slow = world();
  slow.hooks.asking = async () => void (slow.time.mono += 31_001);
  expect(await slow.call()).toEqual(UNKNOWN);
  untouched(slow);
});

// 공개 PR 리뷰의 작업. 내용을 짓는 규칙은 pull-review-content.test.ts가 본다.
const REVIEW_BYTES = new TextEncoder().encode("리뷰의 내용");
const reviewing = (content: PullReviewWork["content"] = { ok: true, digest: sha256Hex(REVIEW_BYTES), bytes: REVIEW_BYTES }) => {
  const w = world();
  w.state.work = { ref: w.ref, owner: w.owner, runId: w.runId, content };
  // 묶음 보관소에서는 아무것도 읽지 않는다.
  w.state.stored = { status: "unknown" };
  return w;
};

test("공개 PR 리뷰는 PR 리뷰 후보 하나로 나가고 입력은 그 리뷰를 맡긴 입력이다. 다시 부르거나 함께 불러도 하나이고 확정된 뒤에는 장부의 결과를 답한다", async () => {
  const w = reviewing();
  const [first, second] = await Promise.all([w.call(), w.call()]);
  expect(w.sent).toEqual([{ kind: "pull_request_review", candidate_digest: sha256Hex(REVIEW_BYTES), run_id: w.runId, input_job_id: w.owner, job_id: expect.any(String), stop_generation: 0, execution_generation: 1 } as never]);
  expect([first, second]).toEqual(Array(2).fill({ outcome: "ok", tool: "request_publication", job_id: w.sent[0]!.job_id, delivery: "pending" }));
  w.front.lookup = () => POSTED;
  for (let round = 0; round < 2; round++) expect(await w.call()).toEqual({ outcome: "ok", tool: "request_publication", job_id: w.sent[0]!.job_id, delivery: "posted", pr_number: 17 });
  expect([w.sent.length, w.publications().length]).toEqual([1, 1]);

  // 어느 PR인지는 접수가 관리자의 말과 견줬다. PR로 올려 달라는 말을 여기서 다시 찾지 않는다.
  expect(w.said.waits).toEqual([]);

  const no = reviewing();
  no.front.send = () => ({ state: "confirmed", result: { outcome: "not_posted" } });
  for (let round = 0; round < 2; round++) expect(await no.call()).toEqual(refused("front_door_refused"));
  expect(no.sent).toHaveLength(1);
});

test("낸 리뷰의 답을 모르면 모름으로 두고 새 후보를 만들지 않는다. 현관이 모른다고 확인할 때만 같은 후보를 다시 싣고, 내용이나 세대가 달라졌으면 싣지 않는다", async () => {
  const lostReview = async () => {
    const w = reviewing();
    w.front.send = () => null;
    w.front.lookup = () => null;
    for (let round = 0; round < 3; round++) expect(await w.call()).toEqual(UNKNOWN);
    expect([w.sent.length, w.publications().length]).toEqual([1, 1]);
    w.front.lookup = () => ({ state: "unknown" });
    w.front.send = () => PENDING;
    return w;
  };
  const w = await lostReview();
  expect(await w.call()).toMatchObject({ outcome: "ok", job_id: w.sent[0]!.job_id });
  expect([w.sent.length, w.sent[1], w.publications().length]).toEqual([2, w.sent[0]!, 1]);

  const other = await lostReview();
  other.state.work = { ref: other.ref, owner: other.owner, runId: other.runId, content: { ok: true, digest: "e".repeat(64), bytes: REVIEW_BYTES } };
  expect(await other.call()).toEqual(UNKNOWN);
  const moved = await lostReview();
  moved.state.stopGeneration = 1;
  expect(await moved.call()).toEqual(refused("generation_changed"));
  expect([other.sent.length, moved.sent.length]).toEqual([1, 1]);
});

test("낼 수 없는 리뷰는 까닭을 답하고 장부 쓰기와 송신이 0번이다", async () => {
  const cases: [string, World, PublicationAnswer][] = [
    ["판정 없이 끝남", reviewing({ ok: false, detail: "failed" }), refused("not_reviewed", "failed")],
    ["아직 끝나지 않음", reviewing(null), refused("result_not_ready")],
    ["취소된 입력", (() => { const w = reviewing(); must(w.real.cancelInput(w.owner, NOW)); return w; })(), refused("input_closed")],
    ["다른 입력이 맡긴 리뷰", (() => { const w = reviewing(); w.state.work = { ...w.state.work!, owner: id() }; return w; })(), refused("not_found")],
  ];
  for (const [label, w, expected] of cases) {
    expect([label, await w.call()]).toEqual([label, expected]);
    untouched(w);
  }
});
