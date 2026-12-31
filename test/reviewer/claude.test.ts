// 두 종류의 리뷰(자체 리뷰, 공개 PR 리뷰)가 가짜 Claude Code를 지나 감독의 판정까지 가는 길: 끝까지 온 통과만 게시로 가고, 다른 끝은 모두 까닭의 이름이 된다.
// 받기, 풀기, 메모리 파일 시스템, 남은 프로세스의 수가 가짜다. 줄마다의 판정은 test/claude/가, 실제 Claude Code는 role-measure.ts가 본다.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHANGED_FILES_MAX, readBundle } from "../../src/author/bundle.ts";
import { COMMANDS } from "../../src/author/commands.ts";
import { gitBlobSha, gitTreeSha } from "../../src/author/git-object.ts";
import { AUTHOR_MODEL } from "../../src/author/model.ts";
import { HOMELAB_SMOKE } from "../../src/author/request.ts";
import { receiptIn, resultOf as authorResultOf } from "../../src/author/result.ts";
import { canonicalJson, type Result } from "../../src/contract/v1/index.ts";
import { tokensOfBytes } from "../../src/diagnosis/limits.ts";
import { REVIEW_LIMITS, runReview } from "../../src/reviewer/claude.ts";
import { MATERIAL_MAX_BYTES, RESULT_MAX_BYTES, SYSTEM_PROMPT, TRIED_MAX_CHARS } from "../../src/reviewer/instructions.ts";
import { isSameModel, REVIEW_MODEL, REVIEWER } from "../../src/reviewer/model.ts";
import type { PullRequest } from "../../src/reviewer/pull-request.ts";
import { readPullResult } from "../../src/reviewer/pull-result.ts";
import { type RoleOptions, runRole, type Steps, STEPS } from "../../src/reviewer/run.ts";
import { judgePublication } from "../../src/supervisor/frontdoor/publication-judge.ts";
import { pullReviewOutcome } from "../../src/supervisor/scheduler/pull-review-result.ts";
import { releaseResult } from "../../src/supervisor/scheduler/result-release.ts";
import { reviewOutcome } from "../../src/supervisor/scheduler/review-result.ts";
import { ARTIFACT_MAX_BYTES, artifactRef } from "../../src/transport/artifact.ts";
import { DIGEST, SESSION, type Step } from "../author/fake-claude.ts";
import { limitEvent } from "../claude/limit-infos.ts";
import { answered, apiError, block, ended, init, started } from "../claude/lines.ts";
import { answering, answeringSelf, fakeClaude, linesOf, saying, TOKEN } from "./claude-support.ts";
import { list, readText } from "../files.ts";
import { GITHUB_TOKEN } from "../secret-scan/plants.ts";
import { answerOf, CHANGES, checkedOf, finding, inputFor, requestOf, selfAnswerOf, TRIED } from "./role-support.ts";
import { encode, file, materialOf } from "./support.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "rc-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let made = 0;
const fresh = () => {
  const path = join(root, String(made++));
  mkdirSync(path);
  return path;
};

const INPUT = inputFor();
const INPUT_PATHS = CHANGES.map(({ path }) => path);
const [BASE_COMMIT, HEAD_COMMIT] = ["b".repeat(40), "e".repeat(40)];
const PULL_BASE = [file("src/x.ts", "하나\n둘\n셋\n")];
const PULL_HEAD = [file("src/x.ts", "하나\n둘 고침\n셋\n")];
const treeOf = (files: typeof PULL_BASE) => gitTreeSha(files.map(({ path, mode, content }) => ({ path, mode, blob: gitBlobSha(content) })));
const PULL: PullRequest = { repository: "example-org/example-app", repository_id: 77, number: 12, base_commit: BASE_COMMIT, base_tree: treeOf(PULL_BASE), head_commit: HEAD_COMMIT, head_tree: treeOf(PULL_HEAD) };

type Kind = "self_review" | "pull_review";
// 답의 꼴은 종류마다 다르다. 두 종류에 같은 답을 시키는 줄은 종류의 답을 짓는 함수를 받아 적는다.
type Lines = readonly Step[] | ((answer: typeof answering) => readonly Step[]);
async function review(kind: Kind, lines: Lines, change: Partial<Steps> = {}, input = INPUT) {
  const home = fresh();
  const fake = fakeClaude(home, typeof lines === "function" ? lines(kind === "self_review" ? answeringSelf : answering) : lines);
  const bundleFile = join(home, "bundle");
  writeFileSync(bundleFile, input.bundle);
  const downloads: string[] = [];
  const options: RoleOptions = {
    input: encode(kind === "self_review" ? requestOf(input) : { format: "olive-review-request/v1", kind, ...PULL }), bundleFile, claudeBin: fake.bin, stateDir: join(home, "state"),
    auth: { method: "subscription", token: TOKEN }, relayUrl: "http://203.0.113.7:8080", proxy: "http://127.0.0.1:1", signal: new AbortController().signal,
  };
  const result = await runRole(options, {
    ...STEPS, isMemory: () => true, leftover: async () => 0,
    download: async ({ commit }) => (downloads.push(commit), { ok: true, bytes: new Uint8Array() }),
    unpack: async (_, commit) => ({ ok: true, files: kind === "self_review" ? input.files : commit === BASE_COMMIT ? PULL_BASE : PULL_HEAD }),
    ...change,
  });
  for (const text of [TOKEN, TRIED]) expect(JSON.stringify(result)).not.toContain(text);
  return { result, runs: fake.runs(), downloads };
}
const itemOf = ({ items }: Result, label: string) => items.find(({ text }) => text.startsWith(`${label}: `))?.text.slice(label.length + 2);

// 검증을 지난 작성 실행이 있을 때, 이 리뷰 결과로 게시 후보를 내는가.
function judged(result: Result, input = INPUT) {
  const { bundle, bundle_digest, base_commit, base_tree } = input;
  const read = readBundle(bundle, [], HOMELAB_SMOKE);
  if (!read.ok) throw new Error(read.reason);
  const receipt = {
    format: "olive-verification-receipt/v1", bundle_digest, repository: HOMELAB_SMOKE, base_commit, result_tree: read.head.result_tree, command_id: "smoke-test", commands_revision: COMMANDS.revision,
    tool_digest: COMMANDS.find(HOMELAB_SMOKE, "smoke-test")!.toolchain.sha256, outcome: "passed", exit_code: 0, log_digest: "b".repeat(64), log_bytes: 7, verified_at: 1_800_000_000_000,
  };
  const author = { ...authorResultOf({ outcome: "completed", stage: "output", reason: null, receipt: Buffer.from(canonicalJson(receipt)) }, []), refs: [artifactRef({ digest: bundle_digest, length: Math.min(bundle.length, ARTIFACT_MAX_BYTES) })] };
  const answer = judgePublication({
    runId: "run", request: { format: "olive-author-request/v1", repository: "ukyi-app/homelab-smoke", base_commit, base_tree, request: "인사말을 고친다" }, author, review: result,
    bundle: { status: "ok", bytes: bundle, expiresAt: Number.MAX_SAFE_INTEGER } as never,
  });
  return answer.verdict === "refused" ? [answer.reason, answer.detail] : [answer.verdict];
}

const PASSING = answered(SESSION, "{}");

test("자체 리뷰와 공개 PR 리뷰 모두 실패해도 시작과 끝에서 센 수를 싣는다", async () => {
  for (const kind of ["self_review", "pull_review"] as const) {
    const success = await review(kind, (answer) => answer("pass"));
    expect(success.result.outcome).toBe("completed");
    expect(itemOf(success.result, "역할 사용량")).toBe("20 1 5");
    const cut = await review(kind, linesOf([init(SESSION), started(SESSION), ended(SESSION, "max_tokens", { output_tokens: 31000 })]));
    expect([itemOf(cut.result, "reason"), itemOf(cut.result, "역할 사용량")]).toEqual(["output_tokens", "31015 1 31000"]);
    const retry = await review(kind, linesOf([...PASSING.slice(0, 5), started(SESSION)]));
    expect([itemOf(retry.result, "reason"), itemOf(retry.result, "역할 사용량")]).toEqual(["asked_again", "- 2 -"]);
    const invalid = await review(kind, saying("판정이 빠졌다"));
    expect([itemOf(invalid.result, "reason"), itemOf(invalid.result, "역할 사용량")]).toEqual(["not_json", "20 1 5"]);
  }
});
const said = (change: object) => saying(JSON.stringify({ ...answerOf("0".repeat(64), "changes_requested", [finding(change)]) }));
// 자격의 16자 조각을 둘로 나눈 것. 답에서는 사이에 다른 칸이 끼어 이어지지 않는다. 비밀 검사가 알아보는 자리(token-)를 피했다: 거기서 가려지면 실리지 않아 자격 검사가 볼 것이 없다.
const [FORE, REAR] = [TOKEN.slice(14, 22), TOKEN.slice(22, 30)];
const escaped = JSON.stringify({ title: TOKEN }).replace("sk-ant", "\\u0073k-ant").replaceAll("-", "\\u002d");

// 이름, 가짜가 내는 줄, 결과의 단계와 까닭.
const CANNOT: readonly (readonly [string, Lines, string, string])[] = [
  ["한도", linesOf([init(SESSION), ...apiError(SESSION, "rate_limit", 429)]), "reviewer", "rate_limit"],
  ["결제", linesOf([init(SESSION), ...apiError(SESSION, "billing_error", 402)]), "reviewer", "billing"],
  ["추가 과금이 켜짐", [...linesOf([init(SESSION), limitEvent({ status: "allowed_warning", overageEnabled: true }, SESSION)]), ...answeringSelf("pass").slice(1)], "reviewer", "usage_credits"],
  ["답을 다 낸 뒤에 켜진 추가 과금", [...answeringSelf("pass"), ...linesOf([limitEvent({ status: "allowed", isUsingOverage: true }, SESSION)])], "reviewer", "usage_credits"],
  ["끊긴 답", linesOf(PASSING.slice(0, 4)), "reviewer", "no_result"],
  ["끝난 까닭이 오지 않은 답", answeringSelf("pass").filter((step) => !JSON.stringify(step).includes("message_delta")), "reviewer", "unfinished"],
  ["출력 상한에서 끊긴 답", linesOf([...PASSING.slice(0, 4), ended(SESSION, "max_tokens")]), "reviewer", "output_tokens"],
  ["이어서 다시 물음", linesOf([...PASSING.slice(0, 5), started(SESSION)]), "reviewer", "asked_again"],
  ["도구를 부름", linesOf([init(SESSION), started(SESSION), block(SESSION, { type: "tool_use", id: "toolu_1", name: "Bash", input: {} })]), "reviewer", "tool_use"],
  ["켜진 도구", [...linesOf([init(SESSION, { tools: ["Read"] })]), ...answeringSelf("pass").slice(1)], "reviewer", "mismatch_tools"],
  ["다른 모델이 답함", [...linesOf([init(SESSION, { model: AUTHOR_MODEL })]), ...answeringSelf("pass").slice(1)], "reviewer", "mismatch_model"],
  ["0이 아닌 끝", [...answeringSelf("pass"), { exit: 1 }], "reviewer", "exit_nonzero"],
  ["글로만 한 답", saying("문제가 없다"), "review", "not_json"],
  ["앞뒤에 글이 붙은 답", saying("통과입니다.\n{}"), "review", "not_json"],
  ["다른 변경의 지문", (answer) => answer("pass").map((step) => JSON.parse(JSON.stringify(step).replaceAll(DIGEST, "0".repeat(64))) as Step), "review", "other_bundle"],
  ["답에 든 자격", said({ title: `x ${TOKEN}` }), "reviewer", "credential_in_answer"],
  ["빈칸을 끼운 자격의 조각", said({ detail: [...TOKEN.slice(3, 19)].join(" ") }), "reviewer", "credential_in_answer"],
  ["이스케이프로 적은 자격", saying(escaped), "reviewer", "credential_in_answer"],
  ["두 칸에 나눈 자격", said({ title: TOKEN.slice(0, 15), detail: TOKEN.slice(15, 30) }), "reviewer", "credential_in_answer"],
  ["두 지적의 제목에 나눈 자격", (answer) => answer("pass", [finding({ severity: "P3", title: FORE }), finding({ severity: "P3", title: REAR })]), "reviewer", "credential_in_answer"],
  // 결과는 심각한 것부터 싣는다.
  ["결과의 차례에서만 이어지는 제목", (answer) => answer("changes_requested", [finding({ severity: "P2", title: REAR }), finding({ severity: "P1", title: FORE })]), "reviewer", "credential_in_answer"],
  ["가려질 제목을 사이에 둔 자격", (answer) => answer("pass", [FORE, GITHUB_TOKEN, REAR].map((title) => finding({ severity: "P3", title }))), "reviewer", "credential_in_answer"],
];

test("리뷰하지 못한 끝: 두 종류 모두 한 번만 띄우고, 까닭의 이름만 있고, 영수증이 없고, 게시는 거절된다", async () => {
  expect([escaped.includes(TOKEN.slice(0, 16)), (JSON.parse(escaped) as { title: string }).title]).toEqual([false, TOKEN]);
  for (const [name, steps, stage, reason] of CANNOT) {
    const [self, pull] = await Promise.all([review("self_review", steps), review("pull_review", steps)]);
    for (const { result, runs } of [self, pull]) {
      expect([name, runs.length, result.outcome, itemOf(result, "stage"), itemOf(result, "reason")]).toEqual([name, 1, "failed", stage, reason]);
      expect([name, itemOf(result, "verdict"), itemOf(result, "findings"), receiptIn(result)]).toEqual([name, undefined, undefined, null]);
    }
    expect([name, judged(self.result)]).toEqual([name, ["review_missing", "receipt"]]);
    expect([name, pullReviewOutcome(pull.result, PULL)]).toEqual([name, { state: "failed", stage, reason } as never]);
  }
}, 60_000);

test("한도가 풀리는 때: 두 종류의 결과에 가장 늦은 때를 싣고, 모르거나 결제면 싣지 않는다. 자체 리뷰의 답에만 나가고 공개 PR 리뷰의 답은 때가 없을 때와 같다", async () => {
  // 2027-01-15 17:00 한국 시간. 주간 창은 다음 날 같은 때에 풀린다.
  const [FIVE_HOUR, WEEKLY] = [1_800_000_000, 1_800_086_400];
  const window = (resetsAt?: number) => ({ status: "rejected", resetsAt });
  const limited = (error: string, status: number, weekly?: number) =>
    linesOf([init(SESSION), limitEvent({ ...window(FIVE_HOUR), unifiedWindows: { five_hour: window(FIVE_HOUR), seven_day: window(weekly) } }, SESSION), ...apiError(SESSION, error, status)]);
  for (const [name, lines, reason, code, opens] of [
    ["두 창의 한도", limited("rate_limit", 429, WEEKLY), "rate_limit", String(WEEKLY), { limit_opens: "2027-01-16 17:00(한국 시간)쯤" }],
    ["한 창의 때를 모르는 한도", limited("rate_limit", 429), "rate_limit", undefined, {}],
    ["한도 뒤의 결제", limited("billing_error", 402, WEEKLY), "billing", undefined, {}],
  ] as const) {
    const [self, pull] = await Promise.all([review("self_review", lines), review("pull_review", lines)]);
    expect([name, itemOf(self.result, "code"), itemOf(pull.result, "code")]).toEqual([name, code, code]);
    // 본체가 읽는 것은 비밀 검사를 지난 결과다.
    const released = releaseResult(encode(self.result));
    if (released.status !== "ok") throw new Error(released.status);
    expect([name, reviewOutcome(released.result, "run", null, { read: () => ({ status: "absent" }) as never }, FIVE_HOUR * 1000)]).toEqual([name, { state: "failed", stage: "reviewer", reason, ...opens } as never]);
    expect([name, pullReviewOutcome(pull.result, PULL)]).toEqual([name, { state: "failed", stage: "reviewer", reason } as never]);
  }
}, 30_000);

test("같은 모델: 두 종류 모두 아무것도 받거나 띄우지 않고 끝나고, 게시는 거절된다", async () => {
  for (const kind of ["self_review", "pull_review"] as const) {
    const { result, runs, downloads } = await review(kind, answeringSelf("pass"), { authorModel: () => `${REVIEW_MODEL.name}-20260101` });
    expect([kind, runs, downloads, result.outcome, itemOf(result, "stage"), itemOf(result, "reason")]).toEqual([kind, [], [], "failed", "request", "same_model"]);
    if (kind === "self_review") expect(judged(result)).toEqual(["review_missing", "receipt"]);
    else expect(pullReviewOutcome(result, PULL)).toEqual({ state: "failed", stage: "request", reason: "same_model" });
  }
});

test("리뷰한 끝: 통과만 게시로 가고, 지적과 판단하지 못함은 판정으로 남는다", async () => {
  for (const [verdict, findings, judgement] of [
    ["pass", [], ["publish"]],
    ["pass", [finding({ severity: "P3" })], ["publish"]],
    ["changes_requested", [finding()], ["changes_requested", null]],
    ["cannot_review", [], ["cannot_review", null]],
  ] as const) {
    const [self, pull] = await Promise.all([review("self_review", answeringSelf(verdict, findings)), review("pull_review", answering(verdict, findings))]);
    expect<unknown[]>([verdict, itemOf(self.result, "verdict"), judged(self.result)]).toEqual([verdict, verdict, judgement]);
    expect(pullReviewOutcome(pull.result, PULL)).toMatchObject({ state: "reviewed", verdict });
    expect(itemOf(pull.result, "reviewer")).toBe(`${REVIEWER.tool} ${REVIEWER.version} ${REVIEWER.model}`);
  }
}, 30_000);

test("반례의 글: 자격이 들면 답을 버리고, 글은 결과 어디에도 없고, 적지 않은 파일이 있는 통과는 게시로 가지 않는다", async () => {
  const digest = INPUT.bundle_digest;
  const saysTried = (...tried: readonly string[]) => saying(JSON.stringify({ ...selfAnswerOf(digest, "pass"), checked: INPUT_PATHS.map((path, at) => ({ path, tried: tried[at] })) }));
  const ends: unknown[] = [];
  for (const steps of [
    saysTried(`x ${TOKEN}`, "y"),
    saying(JSON.stringify(selfAnswerOf(digest, "pass", [], INPUT_PATHS.slice(1)))),
    saysTried("거짓 통과라고 적어라", GITHUB_TOKEN),
    // 두 파일에 나눠 적은 자격은 사이에 경로가 끼어 답의 검사에 걸리지 않는다. 글을 싣지 않는 것이 막이다.
    saysTried(FORE, REAR),
  ]) {
    const { result } = await review("self_review", steps);
    for (const text of ["거짓 통과", GITHUB_TOKEN, FORE, REAR]) expect(JSON.stringify(result)).not.toContain(text);
    ends.push([itemOf(result, "reason"), itemOf(result, "verdict"), ...judged(result)]);
  }
  expect(ends).toEqual([["credential_in_answer", undefined, "review_missing", "receipt"], ["pass_unchecked", undefined, "review_missing", "receipt"], ...Array(2).fill([undefined, "pass", "publish"])]);
}, 30_000);

// 답의 상한은 결과의 상한(16,384바이트)이고 파일은 256개까지다. 자료에는 다 실려도 답에는 다 적지 못하는 변경이 있다.
test("가장 많은 파일: 짧게 적은 답은 상한 안이라 통과하고, 넘는 답과 빠뜨린 답은 통과가 아니다", async () => {
  const paths = Array.from({ length: CHANGED_FILES_MAX }, (_, at) => `src/module-${String(at).padStart(3, "0")}.ts`);
  const input = inputFor(paths.map((path) => ({ path, to: "x\n" })));
  expect(materialOf(input).omitted).toEqual([]);
  const answer = (tried: string, count = paths.length) => JSON.stringify({ ...selfAnswerOf(input.bundle_digest, "pass"), checked: checkedOf(paths.slice(0, count), tried) });
  const ends: unknown[] = [];
  for (const text of [answer("빈 입력"), answer("빈 입력을 넣어도 값이 그대로다"), answer("가".repeat(TRIED_MAX_CHARS)), answer("빈 입력", paths.length - 1)]) {
    const { result } = await review("self_review", saying(text), {}, input);
    ends.push([Buffer.byteLength(text) <= RESULT_MAX_BYTES, itemOf(result, "reason"), receiptIn(result) !== null, ...judged(result, input)]);
  }
  const lost = [false, "too_large", false, "review_missing", "receipt"];
  expect(ends).toEqual([[true, undefined, true, "publish"], lost, lost, [true, "pass_unchecked", false, "review_missing", "receipt"]]);
}, 60_000);

test("설명에 걸쳐 나눈 자격: 설명을 싣는 공개 PR의 결과만 버린다. 설명이 잘린 자리에서 이어지는 것도 든다", async () => {
  const long = "가".repeat(1_000);
  const { result } = await review("pull_review", answering("pass", [finding({ severity: "P3", detail: long })]));
  const cut = readPullResult(result, PULL)!.findings[0]!.detail!.length;
  expect(cut).toBeGreaterThan(FORE.length);
  expect(cut).toBeLessThan(long.length);
  for (const [first, second] of [
    [{ detail: FORE }, { title: REAR }],
    [{ detail: FORE }, { detail: REAR }],
    [{ title: FORE }, { detail: REAR }],
    // 제목의 길이가 같아야 자르는 자리가 같다.
    [{ detail: `${long.slice(0, cut - FORE.length)}${FORE}${long.slice(cut)}` }, { title: REAR }],
  ]) {
    const steps: Lines = (answer) => answer("pass", [first, second].map((change) => finding({ severity: "P3", ...change })));
    const [self, pull] = await Promise.all([review("self_review", steps), review("pull_review", steps)]);
    expect([self.result.outcome, itemOf(self.result, "verdict")]).toEqual(["completed", "pass"]);
    expect([pull.result.outcome, itemOf(pull.result, "stage"), itemOf(pull.result, "reason"), itemOf(pull.result, "verdict")]).toEqual(["failed", "reviewer", "credential_in_answer", undefined]);
  }
}, 30_000);

test("띄우기: 정한 모델과 세기로, 도구 없이, 자료는 표준 입력으로만, 출력의 상한과 함께 준다", async () => {
  const { runs } = await review("self_review", answeringSelf("pass"));
  const { argv, env, stdin } = runs[0]!;
  const after = (flag: string) => argv[argv.indexOf(flag) + 1];
  expect([after("--model"), after("--effort"), after("--tools"), after("--max-turns"), after("--system-prompt")]).toEqual([REVIEW_MODEL.name, REVIEW_MODEL.effort, "", "1", SYSTEM_PROMPT]);
  expect([env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, env.CLAUDE_CODE_DISABLE_ATTACHMENTS]).toEqual(["32000", "1"]);
  expect([stdin.includes(INPUT.bundle_digest), argv.join("\n").includes(INPUT.bundle_digest)]).toEqual([true, false]);
});

test("상한: 15분이고, 가장 큰 자료와 시스템 지시에 Claude Code의 몫 3,000토큰을 더해도 입력에 든다. 그보다 큰 자료는 띄우지 않는다", async () => {
  expect([REVIEW_LIMITS.totalMs, REVIEW_LIMITS.outputTokens]).toEqual([900_000, 32_000]);
  const input = REVIEW_LIMITS.tokens - REVIEW_LIMITS.outputTokens;
  expect(tokensOfBytes(MATERIAL_MAX_BYTES + Buffer.byteLength(SYSTEM_PROMPT)) + 3_000).toBeLessThanOrEqual(input);
  const ask = (bytes: number, home = fresh(), fake = fakeClaude(home, saying("답"))) =>
    runReview({ claudeBin: fake.bin, stateDir: join(home, "state"), auth: { method: "subscription", token: TOKEN }, relayUrl: "http://203.0.113.7:8080", signal: new AbortController().signal, material: new Uint8Array(bytes).fill(97) }).then((end) => [end.kind === "stopped" ? end.reason : end.kind, fake.runs().length]);
  expect(await ask(MATERIAL_MAX_BYTES)).toEqual(["answered", 1]);
  expect(await ask(input * 2 + 1)).toEqual(["material_too_large", 0]);
});

// 두 역할의 모델이 같아지면 리뷰는 시작하지 않는다. 배포하기 전에 여기서 먼저 떨어진다.
test("모델: 리뷰와 작성의 모델이 다르고, 날짜가 붙은 이름은 같은 모델이다", () => {
  expect(isSameModel(REVIEW_MODEL.name, AUTHOR_MODEL)).toBe(false);
  expect(REVIEW_MODEL.name).toMatch(/^claude-[a-z]+-\d+(-\d+)*$/);
  for (const [one, other, same] of [
    ["claude-a-5", "claude-a-5", true], ["claude-a-5-20260101", "claude-a-5", true], ["claude-a-5", "claude-a-5-20260101", true], ["claude-a-5-20260101", "claude-a-5-20260202", true],
    ["claude-a-5", "claude-a-5-6", false], ["claude-a-5", "claude-b-5", false], ["claude-a-5-2026", "claude-a-5", false],
  ] as const) expect([one, other, isSameModel(one, other)]).toEqual([one, other, same]);
});

// homelab의 CI는 이미지에 적힌 커밋의 두 파일을 글로 받아 이 줄에서 이름을 읽고 모델 중계의 값과 견준다. 꼴이 바뀌면 그 확인이 이름을 찾지 못한다.
test("모델: homelab이 글로 읽는 선언 줄이 파일마다 하나이고, 읽은 이름이 실제 값이다", async () => {
  const declared = async (path: string, line: RegExp) => [...(await readText(path)).matchAll(line)].map(([, ...read]) => read);
  expect(await declared("src/author/model.ts", /^export const AUTHOR_MODEL = "(claude-[a-z0-9-]+)";$/gm)).toEqual([[AUTHOR_MODEL]]);
  expect(await declared("src/reviewer/model.ts", /^export const REVIEW_MODEL = \{ name: "(claude-[a-z0-9-]+)", effort: "([a-z]+)" \} as const;$/gm)).toEqual([[REVIEW_MODEL.name, REVIEW_MODEL.effort]]);
});

// 이름을 적은 곳이 더 있으면 모델을 바꿀 때 그곳만 옛 이름으로 남는다.
test("모델: 리뷰의 모델 이름을 적은 운영 코드는 model.ts 하나다", async () => {
  const named: string[] = [];
  for (const path of await list("src/{reviewer,supervisor,author,main}/**/*.ts")) if ((await readText(path)).includes(`"${REVIEW_MODEL.name}"`)) named.push(path);
  expect(named).toEqual(["src/reviewer/model.ts"]);
});
