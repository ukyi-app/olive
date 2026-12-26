// 게시 도구(publication-tool.ts)와 그 판정(publication-judge.ts). 장부는 실제 장부이고 현관 링크와 보관소는 대역이다. 결과는 두 역할의 코드(resultOf)로
// 만들어 비밀 검사(releaseResult)를 지난 것이고, 묶음은 제품의 짓기를 쓰지 않고 바이트를 직접 짓는다: 짓는 쪽이 거절하는 묶음도 읽는 쪽에 와야 한다.
import { expect, test } from "bun:test";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { COMMANDS } from "../../../src/author/commands.ts";
import { gitBlobSha, gitTreeSha } from "../../../src/author/git-object.ts";
import { protectedPaths } from "../../../src/author/paths.ts";
import { HOMELAB_SMOKE, readRequest, requestText, TARGET_NAMES, TARGETS } from "../../../src/author/request.ts";
import { resultOf as authorResult } from "../../../src/author/result.ts";
import { canonicalJson, type Result } from "../../../src/contract/v1/index.ts";
import { FRONTDOOR_CONTRACT, type JobStatus } from "../../../src/contract/v2/index.ts";
import type { Ledger } from "../../../src/ledger/index.ts";
import { RULES_REVISION } from "../../../src/reviewer/instructions.ts";
import { type Ending as ReviewEnding, resultOf as reviewResult } from "../../../src/reviewer/result.ts";
import type { Receipt } from "../../../src/reviewer/review.ts";
import type { FrontDoorLink } from "../../../src/supervisor/frontdoor/link.ts";
import { REPOSITORY_PROTECTED } from "../../../src/supervisor/frontdoor/publication-judge.ts";
import { createPublicationTool, type PublicationAnswer, type PublicationRefusal, type PublicationWork } from "../../../src/supervisor/frontdoor/publication-tool.ts";
import { releaseResult } from "../../../src/supervisor/scheduler/result-release.ts";
import { resultBody } from "../../../src/supervisor/scheduler/result-store.ts";
import { ARTIFACT_MAX_BYTES, artifactRef, sha256Hex } from "../../../src/transport/artifact.ts";
import { readText } from "../../files.ts";
import { digest, id, must, NOW, open, startedWorker, tempPath } from "../../ledger/helpers.ts";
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
// 판과 모델은 잰 리뷰어의 값을 글로 적는다. 제품의 상수를 가져오면 그 상수가 바뀔 때 시험도 따라 바뀐다.
function reviewOf(made: Made, over: Partial<Receipt> = {}, outcome: Result["outcome"] = "completed"): Result {
  const receipt: Receipt = {
    format: "olive-review-receipt/v1", ...bound(made), material_digest: "a".repeat(64), rules_revision: RULES_REVISION, tool: "codex", tool_version: "0.180.0", model: "gpt-6.3-astra",
    verdict: "pass", findings: 0, serious: 0, omitted: 0, reviewed_at: NOW, ...over,
  };
  const ending: ReviewEnding = { outcome, stage: "review", reason: receipt.verdict === "pass" ? null : receipt.verdict, reviewed: { receipt, bytes: new Uint8Array(Buffer.from(canonicalJson(receipt))), findings: [], paths: ["README.md"] } };
  return released(reviewResult(ending));
}
const requestOf = (over: object = {}) => readRequest(new TextEncoder().encode(requestText({ repository: "ukyi-app/homelab-smoke", base_commit: COMMIT, base_tree: BASE_TREE, request: "인사말을 고친다", ...over })!));

const PENDING: JobStatus = { state: "pending" };
const POSTED: JobStatus = { state: "confirmed", result: { outcome: "posted", pr_number: 17 } };
const SESSION = { id: "session-a", generation: 3 };
// 이 도구가 거절하는 길에서 불러도 되는 장부 함수. 나머지는 쓰기로 본다.
const READS = ["frontDoorInputSource", "publications", "frontDoorSentOutput", "frontDoorSentJob", "runEpoch"];

function world() {
  const real = open(tempPath());
  const { runId } = startedWorker(real);
  const owner = id();
  const source = { ref: `source-store/${id()}`, digest: digest("원문"), expiresAt: NOW + 3_600_000 };
  must(real.applyFrontDoorInput({ sender: "front-door", jobId: owner, requestDigest: digest("입력"), stopGeneration: 0, source: "admin", sourceRef: source, now: NOW }));
  const calls: string[] = [];
  const ledger = new Proxy(real, {
    get(target, name) {
      const value = Reflect.get(target, name, target);
      return typeof value === "function" ? (...args: unknown[]) => (calls.push(String(name)), value.apply(target, args)) : value;
    },
  }) as Ledger;
  const key = generateKeyPairSync("ed25519").privateKey;
  const sent: { job_id: string; candidate_digest: string }[] = [];
  const asked: string[] = [];
  const front = { send: (): JobStatus | null => PENDING, lookup: (): JobStatus | null => PENDING };
  const reply = (status: JobStatus | null) => (status === null ? { answered: false, cause: "timeout" } : { answered: true, status });
  const link = {
    async sendOutput(job: { action: string; request_digest: string }, body: { job_id: string; candidate_digest: string }) {
      // 계약이 받지 않는 본문이면 여기서 던진다.
      const { header } = FRONTDOOR_CONTRACT.seal({ sender: "supervisor", recipient: "front-door", action: job.action, request_id: id(), issued_at: NOW, nonce: randomBytes(16).toString("hex"), body }, key);
      expect(header.body_digest).toBe(job.request_digest);
      sent.push(body);
      return reply(front.send());
    },
    async lookupJob(job: { job_id: string }) {
      asked.push(job.job_id);
      return reply(front.lookup());
    },
  } as unknown as FrontDoorLink;
  const ref = id();
  const state = {
    stopped: false,
    stopGeneration: 0,
    processing: owner,
    work: { ref, owner, runId, request: requestOf(), author: authorOf(GOOD), review: reviewOf(GOOD) } as PublicationWork | null,
    stored: { status: "ok", bytes: GOOD.bytes } as { status: "ok"; bytes: Uint8Array } | { status: "missing" | "unknown" },
  };
  const tool = createPublicationTool({
    session: {
      context: () => ({ known: true, value: { session: SESSION, inputJobId: owner, callId: id() } }),
      liveSession: () => ({ known: true, value: SESSION }),
      processingInput: () => ({ known: true, value: state.processing }),
    },
    stop: () => ({ known: true, stopped: state.stopped }),
    work: () => ({ known: true, value: state.work }),
    artifacts: { read: () => state.stored },
    outputs: { ledger, gate: { intakeOpen: () => true, stopGeneration: () => state.stopGeneration }, current: () => link, now: () => NOW, random: { bytes: (n) => new Uint8Array(randomBytes(n)) } },
  });
  const change = (over: Partial<PublicationWork>) => void (state.work = { ...state.work!, ...over });
  const publications = () => {
    const read = real.publications();
    if (!read.known) throw new Error(read.reason);
    return read.value;
  };
  return { real, runId, owner, ref, calls, sent, asked, front, state, change, publications, call: (args: unknown = { ref }) => tool.call({}, args) };
}
type World = ReturnType<typeof world>;
const useBundle = (w: World, made: Made) => {
  w.change({ author: authorOf(made), review: reviewOf(made) });
  w.state.stored = { status: "ok", bytes: made.bytes };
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
    ["다른 판의 리뷰어", (w) => w.change({ review: reviewOf(GOOD, { tool_version: "0.180.1" }) }), refused("reviewer_not_accepted")],
    ["다른 모델의 리뷰어", (w) => w.change({ review: reviewOf(GOOD, { model: "gpt-6.3-mini" }) }), refused("reviewer_not_accepted")],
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

test("현관이 후보를 모르면 근거를 다시 읽어 견준 뒤 같은 후보를 다시 싣는다. 그 사이 어긋났으면 싣지 않는다", async () => {
  const lost = async () => {
    const w = world();
    w.front.send = () => null;
    w.front.lookup = () => null;
    expect(await w.call()).toEqual(UNKNOWN);
    w.front.lookup = () => ({ state: "unknown" });
    w.front.send = () => PENDING;
    return w;
  };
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

test("저장소마다 더한 보호 경로의 판정은 봇과 같다", async () => {
  // homelab-bot의 isProtectedPath(path, 저장소)를 돌려 얻은 값이다. 손으로 고치지 않는다(publication-tool.md).
  const bot = JSON.parse(await readText("test/supervisor/frontdoor/fixtures/bot-protected.json")) as Record<string, { path: string; protected: boolean }[]>;
  expect(Object.keys(bot).sort()).toEqual(TARGET_NAMES.map((name) => TARGETS[name].repository as string).sort());
  for (const name of TARGET_NAMES) {
    const isProtected = protectedPaths(REPOSITORY_PROTECTED[name])!;
    for (const { path, protected: expected } of bot[TARGETS[name].repository]!) expect([name, path, isProtected(path)]).toEqual([name, path, expected]);
  }
});
