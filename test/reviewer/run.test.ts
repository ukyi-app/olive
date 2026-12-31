// 자체 리뷰 역할의 차례(src/reviewer/run.ts)와 진입점(src/main/reviewer.ts): 앞 단계가 실패하면 리뷰어를 부르지 않고, 영수증 없이는 통과로 보이지 않고, 자격과 지적의 원문은 나오지 않는다.
// 끝에서 끝까지의 사례는 받기, Claude Code, 메모리 파일 시스템, 남은 프로세스의 수가 가짜이고 나머지는 실제 코드다. 실제 Claude Code와 실제 진입점은 role-measure.ts로 잰다.
import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readBundle } from "../../src/author/bundle.ts";
import { AUTHOR_MODEL } from "../../src/author/model.ts";
import { HOMELAB_SMOKE } from "../../src/author/request.ts";
import { receiptIn } from "../../src/author/result.ts";
import type { Result } from "../../src/contract/v1/index.ts";
import { parseResult } from "../../src/contract/v1/result.ts";
import { parseProfile } from "../../src/executor/runtime.ts";
import { WORKSPACE_ROOT } from "../../src/executor/workspace.ts";
import type { ReviewStop } from "../../src/reviewer/claude.ts";
import type { MaterialInput } from "../../src/reviewer/material.ts";
import { REVIEWER } from "../../src/reviewer/model.ts";
import { SELF_FAILURES } from "../../src/reviewer/pull-reasons.ts";
import { readReceipt } from "../../src/reviewer/review.ts";
import { removeState, REVIEW_BUNDLE_FILE, type RoleOptions, runRole, type Steps, STEPS } from "../../src/reviewer/run.ts";
import { scanText } from "../../src/secret-scan/scan.ts";
import { reviewOutcome } from "../../src/supervisor/scheduler/review-result.ts";
import * as cards from "../author/card-cases.ts";
import { file as tarFile, folder as tarFolder, gz, START } from "../author/tar.ts";
import { readText, root as repo } from "../files.ts";
import { EMAIL, GITHUB_TOKEN } from "../secret-scan/plants.ts";
import { answeringSelf, fakeClaude, TOKEN } from "./claude-support.ts";
import { BASE, finding, inputFor, requestOf, selfAnswerOf, TRIED } from "./role-support.ts";
import { encode, file, sha256 } from "./support.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "rr-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let made = 0;
const fresh = () => {
  const path = join(root, String(made++));
  mkdirSync(path);
  return path;
};

const INPUT = inputFor();
function optionsOf(over: Partial<RoleOptions> = {}, input: MaterialInput = INPUT): RoleOptions {
  const home = fresh();
  const bundleFile = join(home, "bundle");
  writeFileSync(bundleFile, input.bundle);
  return {
    input: encode(requestOf(input)), bundleFile, claudeBin: "/absent/claude", stateDir: join(home, "state"), auth: { method: "subscription", token: TOKEN },
    relayUrl: "http://203.0.113.7:8080", proxy: "http://127.0.0.1:1", signal: new AbortController().signal, ...over,
  };
}

const stops = (reason: ReviewStop): Steps["review"] => async () => ({ kind: "stopped", reason, resetsAt: null });
const answers = (value: unknown): Steps["review"] => async () => ({ kind: "answered", answer: encode(value) });
const verdict = (name: string, findings: readonly object[] = [], digest = INPUT.bundle_digest) => answers(selfAnswerOf(digest, name, findings));

type Call = Exclude<keyof Steps, "authorModel" | "isMemory" | "leftover" | "remove">;
function fakes(change: Partial<Steps> = {}, files = INPUT.files) {
  const calls: (keyof Steps)[] = [];
  const base: Steps = {
    ...STEPS,
    isMemory: () => true,
    download: async () => ({ ok: true, bytes: Buffer.from("gz") }),
    unpack: async () => ({ ok: true, files }),
    review: verdict("pass"),
    leftover: async () => 0,
    ...change,
  };
  const { authorModel, ...acts } = base;
  const counted = Object.fromEntries(Object.entries(acts).map(([name, step]) => [name, (...args: never[]) => (calls.push(name as keyof Steps), (step as (...all: never[]) => unknown)(...args))]));
  return { steps: { authorModel, ...counted } as unknown as Steps, calls, work: () => calls.filter((name): name is Call => !["isMemory", "leftover", "remove"].includes(name)) };
}
const itemsOf = (result: Result, label: string) => result.items.filter(({ text }) => text.startsWith(`${label}: `)).map(({ text }) => text.slice(label.length + 2));
const titlesOf = (result: Result) => result.items.flatMap(({ text }) => /^finding \d+\/\d+: (.*)$/.exec(text)?.[1] ?? []);
const looksPassed = (result: Result) => result.outcome === "completed" && itemsOf(result, "verdict").includes("pass") && receiptIn(result) !== null;

async function go(change: Partial<Steps> = {}, over: Partial<RoleOptions> = {}, input: MaterialInput = INPUT) {
  const options = optionsOf(over, input);
  const { steps, calls, work } = fakes(change, input.files);
  const result = await runRole(options, steps);
  // 어떤 끝이든 계약의 꼴이고, 참조가 없고, 자격과 지적의 설명과 반례의 글이 없다.
  expect(parseResult(JSON.parse(JSON.stringify(result)), "result")).toEqual(result);
  expect([result.role, result.refs]).toEqual(["pr_review", []]);
  for (const text of [TOKEN, "DETAIL-TEXT", "FIX-TEXT", TRIED]) expect(JSON.stringify(result)).not.toContain(text);
  // 판정, 영수증, 지적의 수는 함께 있거나 함께 없다.
  expect(new Set([itemsOf(result, "verdict").length === 1, receiptIn(result) !== null, itemsOf(result, "findings").length === 1]).size).toBe(1);
  const [stage, reason] = [itemsOf(result, "stage")[0], itemsOf(result, "reason")[0]];
  // 역할이 낸 이름은 감독이 본체에 주는 답에도 그대로 있다.
  if (receiptIn(result) === null) expect(reviewOutcome(result, "run", null, { read: () => ({ status: "absent" }) as never }, 0)).toEqual({ state: "failed", stage, reason } as never);
  return { result, options, calls, work: work(), left: existsSync(options.stateDir), end: [result.outcome, stage, reason] };
}
const ALL: Call[] = ["open", "download", "unpack", "review"];
const upTo = (last: Call) => ALL.slice(0, ALL.indexOf(last) + 1);

test("통과: 차례대로 부르고, 묶음에 묶인 영수증과 리뷰한 도구와 모델을 낸다", async () => {
  const { result, work, end, left, calls } = await go();
  expect<unknown[]>([work, end, left, calls.slice(-2)]).toEqual([ALL, ["completed", "output", undefined], false, ["leftover", "remove"]]);
  expect([itemsOf(result, "verdict"), itemsOf(result, "reviewer"), itemsOf(result, "findings")]).toEqual([["pass"], [`${REVIEWER.tool} ${REVIEWER.version} ${REVIEWER.model}`], ["0 (P0 0, P1 0, P2 0, P3 0)"]]);
  const bundle = readBundle(INPUT.bundle, [], HOMELAB_SMOKE);
  if (!bundle.ok) throw new Error(bundle.reason);
  expect(readReceipt(receiptIn(result)!, INPUT.bundle, bundle.head)).toMatchObject({ ok: true, receipt: { verdict: "pass", bundle_digest: INPUT.bundle_digest, tool: REVIEWER.tool, tool_version: REVIEWER.version, model: REVIEWER.model } });
  expect(looksPassed(result)).toBe(true);
});

test("넘기는 것: 받기에는 부탁의 저장소와 커밋을, 리뷰어에게는 자료와 새로 만든 실행 폴더 아래의 아직 없는 폴더와 자격을 준다", async () => {
  const seen: unknown[] = [];
  let material = "";
  const { options } = await go({
    download: async (request) => (seen.push(request), { ok: true, bytes: Buffer.from("gz") }),
    review: async (review) => {
      material = Buffer.from(review.material).toString("utf8");
      seen.push([review.claudeBin, review.stateDir, review.auth, review.relayUrl, readdirSync(dirname(review.stateDir))]);
      return verdict("pass")(review);
    },
  });
  expect(seen).toEqual([{ repository: "ukyi-app/homelab-smoke", commit: INPUT.base_commit, proxy: options.proxy }, [options.claudeBin, join(options.stateDir, "claude"), options.auth, options.relayUrl, []]]);
  expect(material).toContain(`bundle_digest: ${INPUT.bundle_digest}\n`);
  // 검증 명령의 표가 이 저장소에서 돌리는 명령이다.
  expect(material).toContain("\n[이미 통과한 검증] 이 변경을 적용한 소스에서 `bun test` 명령이 통과했다.");
  expect(material).not.toContain(INPUT.request);
});

test("부탁의 card_paths: 없으면 카드로 물을 파일이 든 묶음을 원본을 받기 전에 거절하고, 있으면 그 파일을 자료에 싣고 리뷰한다", async () => {
  const run = async (edit: cards.Edit, over: object) => {
    const { bytes, paths } = cards.handBundle(edit);
    const input: MaterialInput = { ...INPUT, base_commit: cards.COMMIT, base_tree: cards.TREE, bundle: bytes, bundle_digest: sha256(bytes), files: cards.FILES };
    let material = "";
    const { end, work } = await go({ review: async (review) => ((material = Buffer.from(review.material).toString("utf8")), answers(selfAnswerOf(input.bundle_digest, "pass", [], paths))(review)) }, { input: encode({ ...requestOf(input), ...over }) }, input);
    return { end, work, shown: material !== "" && paths.every((path) => material.includes(path)) };
  };
  const refused = { end: ["failed", "bundle", "protected_path"], work: ["open"], shown: false } as never;
  for (const [name, edit] of cards.CARD) {
    expect([name, await run(edit, {})]).toEqual([name, refused]);
    expect([name, await run(edit, { card_paths: "on" })]).toEqual([name, { end: ["completed", "output", undefined], work: ALL, shown: true } as never]);
  }
  for (const [name, edit] of cards.ALWAYS) for (const over of [{}, { card_paths: "on" }]) expect([name, await run(edit, over)]).toEqual([name, refused]);
  for (const bad of ["off", true, null]) expect([bad, (await go({}, { input: encode({ ...requestOf(INPUT), card_paths: bad }) })).end]).toEqual([bad, ["failed", "request", "request_invalid"]]);
});

test.each<[string, Partial<Steps>, Call | null, string, string]>([
  ["디스크 위의 실행 폴더", { isMemory: () => false }, null, "state", "state_not_memory"],
  ["받기", { download: async () => ({ ok: false, reason: "not_found", code: "404" }) }, "download", "source", "not_found"],
  ["압축본", { unpack: async () => ({ ok: false, reason: "header_invalid", path: null }) }, "unpack", "source", "header_invalid"],
  ["바뀐 기준 파일", { unpack: async () => ({ ok: true, files: [BASE[0]!, file("src/x.ts", "하나\n바뀐 둘\n셋\n")] }) }, "unpack", "source", "tree_mismatch"],
  ["빠진 기준 파일", { unpack: async () => ({ ok: true, files: BASE.slice(1) }) }, "unpack", "source", "tree_mismatch"],
  ["트리에 둘 수 없는 이름", { unpack: async () => ({ ok: true, files: [file("../x", "x\n")] }) }, "unpack", "source", "tree_mismatch"],
  ["사용 한도", { review: stops("rate_limit") }, "review", "reviewer", "rate_limit"],
  ["결제", { review: stops("billing") }, "review", "reviewer", "billing"],
  ["추가 과금", { review: stops("usage_credits") }, "review", "reviewer", "usage_credits"],
  ["로그인", { review: stops("login_failed") }, "review", "reviewer", "login_failed"],
  ["켜진 도구", { review: stops("mismatch_tools") }, "review", "reviewer", "mismatch_tools"],
  ["시간", { review: stops("timed_out") }, "review", "reviewer", "timed_out"],
  ["취소", { review: stops("cancelled") }, "review", "reviewer", "cancelled"],
  ["도구를 부름", { review: stops("tool_use") }, "review", "reviewer", "tool_use"],
  ["출력 상한", { review: stops("output_tokens") }, "review", "reviewer", "output_tokens"],
  ["끊긴 답", { review: stops("asked_again") }, "review", "reviewer", "asked_again"],
  ["답에 든 자격", { review: stops("credential_in_answer") }, "review", "reviewer", "credential_in_answer"],
  ["JSON이 아닌 답", { review: answers("문제가 없다") }, "review", "review", "not_json"],
  ["다른 묶음의 답", { review: verdict("pass", [], "0".repeat(64)) }, "review", "review", "other_bundle"],
  ["심각한 지적이 든 통과", { review: verdict("pass", [finding()]) }, "review", "review", "pass_with_serious"],
  ["반례를 적지 않은 파일이 있는 통과", { review: answers(selfAnswerOf(INPUT.bundle_digest, "pass", [], ["README.md"])) }, "review", "review", "pass_unchecked"],
  ["앞 판의 답", { review: answers({ format: "olive-review-result/v1", bundle_digest: INPUT.bundle_digest, verdict: "pass", findings: [] }) }, "review", "review", "shape"],
  ["지적 없는 수정 요청", { review: verdict("changes_requested") }, "review", "review", "changes_without_finding"],
  ["묶음 밖의 파일", { review: verdict("changes_requested", [finding({ path: "src/other.ts" })]) }, "review", "review", "unknown_path"],
])("실패(%s): 뒤 단계를 부르지 않고, 까닭을 가르고, 영수증도 판정도 지적의 수도 없다", async (_, change, last, stage, reason) => {
  const { end, work, result, left } = await go(change);
  expect([end, work, left, receiptIn(result), looksPassed(result)]).toEqual([["failed", stage, reason], last === null ? [] : upTo(last), false, null, false]);
  // 리뷰어를 부른 끝에는 무엇을 불렀는지가 있다.
  expect(itemsOf(result, "reviewer")).toHaveLength(last === "review" ? 1 : 0);
});

test("묶음 파일: 없거나 링크이거나 보통 파일이 아니거나 부탁과 다르면 원본을 받지 않는다", async () => {
  const other = inputFor([{ path: "README.md", to: "다른 변경\n" }]);
  const cases: [string, (path: string) => void, string][] = [
    ["없음", () => {}, "bundle_missing"],
    ["링크", (path) => (writeFileSync(`${path}.real`, INPUT.bundle), symlinkSync(`${path}.real`, path)), "bundle_link"],
    ["하드 링크", (path) => (writeFileSync(`${path}.real`, INPUT.bundle), linkSync(`${path}.real`, path)), "bundle_hard_link"],
    ["폴더", (path) => mkdirSync(path), "bundle_not_file"],
    ["이름 파이프", (path) => void Bun.spawnSync(["mkfifo", path]), "bundle_not_file"],
    ["빈 파일", (path) => writeFileSync(path, ""), "bundle_empty"],
    ["상한 초과", (path) => writeFileSync(path, new Uint8Array(1024 * 1024 + 1)), "bundle_too_large"],
    ["다른 묶음", (path) => writeFileSync(path, other.bundle), "bundle_digest_mismatch"],
    ["한 바이트 더", (path) => writeFileSync(path, Buffer.concat([INPUT.bundle, Buffer.from("x")])), "bundle_digest_mismatch"],
  ];
  for (const [name, make, reason] of cases) {
    const bundleFile = join(fresh(), "bundle");
    make(bundleFile);
    const { end, work } = await go({}, { bundleFile });
    expect([name, end, work]).toEqual([name, ["failed", "bundle", reason], ["open"]]);
  }
});

test("부탁과 묶음: 지문은 맞아도 기준 커밋이나 트리가 부탁과 다르거나 묶음의 꼴이 틀리면 멈춘다", async () => {
  const junk = encode("묶음이 아니다");
  const digest = new Bun.CryptoHasher("sha256").update(junk).digest("hex");
  for (const [change, input, reason] of [
    [{ base_commit: "d".repeat(40) }, INPUT, "base_commit_mismatch"],
    [{ base_tree: "d".repeat(40) }, INPUT, "base_tree_mismatch"],
    [{ bundle_digest: digest }, { ...INPUT, bundle: junk }, "bundle_truncated"],
  ] as const) {
    const { end, work } = await go({}, { input: encode({ ...requestOf(INPUT), ...change }) }, input);
    expect([reason, end[1], end[2] === reason || reason === "bundle_truncated", work]).toEqual([reason, "bundle", true, ["open"]]);
  }
});

test("비밀: 부탁, 제목, 본문, 새 이름, 새 내용에 비밀이 보이면 리뷰어를 부르지 않고, 값과 이름을 싣지 않는다", async () => {
  const cases: [string, MaterialInput, string[]][] = [
    ["부탁", inputFor(undefined, { request: `고쳐 줘 ${GITHUB_TOKEN}` }), ["secret_in_request", "credential"]],
    ["제목", inputFor(undefined, { title: `fix: ${GITHUB_TOKEN}` }), ["secret_in_title", "credential"]],
    ["본문", inputFor(undefined, { body: `${EMAIL}\n` }), ["secret_in_body", "email"]],
    ["이름", inputFor([{ path: `k/${GITHUB_TOKEN}`, to: "x\n" }]), ["secret_in_path", "credential", "1"]],
    ["내용", inputFor([{ path: "README.md", to: "hi\n" }, { path: "src/x.ts", to: `${GITHUB_TOKEN}\n` }]), ["secret_in_file", "credential", "2"]],
  ];
  for (const [name, input, expected] of cases) {
    const { end, work, result, left } = await go({ review: verdict("pass", [], input.bundle_digest) }, {}, input);
    expect([name, end.slice(0, 2), [...itemsOf(result, "reason"), ...itemsOf(result, "code"), ...itemsOf(result, "file")], work, left]).toEqual([name, ["failed", "secrets"], expected, upTo("unpack"), false]);
    for (const secret of [GITHUB_TOKEN, EMAIL]) expect(JSON.stringify(result)).not.toContain(secret);
  }
});

test("고칠 것: 끝난 리뷰이고, 지적은 심각한 것부터 제목과 몇 번째 파일의 어디인지만 싣는다", async () => {
  const { result, end } = await go({
    review: verdict("changes_requested", [finding({ severity: "P3", path: "README.md", side: "file", from_line: null, to_line: null, title: "설명이\t모자라다" }), finding()]),
  });
  expect(end).toEqual(["completed", "output", "changes_requested"]);
  expect([itemsOf(result, "findings"), titlesOf(result)]).toEqual([["2 (P0 0, P1 1, P2 0, P3 1)"], ["P1 file 2 new 2-2 | 둘째 줄이 틀렸다", "P3 file 1 file | 설명이 모자라다"]]);
  expect(JSON.stringify(result)).not.toContain("src/x.ts");
  expect(looksPassed(result)).toBe(false);
});

test("판정하지 못함: 영수증이 있어도 실패다", async () => {
  const { result, end } = await go({ review: verdict("cannot_review") });
  expect([end, itemsOf(result, "verdict"), receiptIn(result) !== null, looksPassed(result)]).toEqual([["failed", "output", "cannot_review"], ["cannot_review"], true, false]);
});

test("지적의 제목: 비밀로 보이면 그것만 가리고, 이어야 비밀이 되면 모두 가린다", async () => {
  const titled = async (...titles: string[]) => titlesOf((await go({ review: verdict("changes_requested", titles.map((title) => finding({ title }))) })).result).map((text) => text.split(" | ")[1]);
  expect(await titled(`토큰 ${GITHUB_TOKEN}`, "다른 지적")).toEqual(["withheld", "다른 지적"]);
  expect(await titled(`자격 ${TOKEN}`, "다른 지적")).toEqual(["withheld", "다른 지적"]);
  const halves = ["설정 password", "=Winter-harbor-42"];
  expect(halves.map((half) => scanText(half).verdict)).toEqual(["clean", "clean"]);
  expect(await titled(...halves)).toEqual(["withheld", "withheld"]);
  // 따로 걸린 것이 있어도 나머지를 이어서 본다.
  expect(await titled(`토큰 ${GITHUB_TOKEN}`, ...halves)).toEqual(["withheld", "withheld", "withheld"]);
});

test("결과의 상한: 가장 길고 많은 지적도 계약 안이고, 뺀 것은 덜 심각한 것이고 그 수를 적는다", async () => {
  const wide = [...Array(17).fill("P3"), "P2", "P1", "P0"].map((severity, at) => finding({ severity, title: `${at} ${"😀".repeat(110)}` }));
  const { result } = await go({ review: verdict("changes_requested", wide) });
  const shown = titlesOf(result);
  const [left] = itemsOf(result, "findings_left_out");
  expect([result.items.length, shown.length + Number(left), itemsOf(result, "findings")]).toEqual([20, 20, ["20 (P0 1, P1 1, P2 1, P3 17)"]]);
  expect(shown.slice(0, 4).map((text) => text.slice(0, 2))).toEqual(["P0", "P1", "P2", "P3"]);
  expect(shown.length).toBeGreaterThanOrEqual(10);
  // 자리가 꼭 맞으면 빼지 않는다.
  const fits = await go({ review: verdict("changes_requested", wide.slice(-(shown.length + 1))) });
  expect([fits.result.items.length, titlesOf(fits.result).length, itemsOf(fits.result, "findings_left_out")]).toEqual([20, shown.length + 1, []]);
});

test("취소: 리뷰가 끝난 뒤에 온 취소도 영수증과 판정을 내지 않는다", async () => {
  for (const name of ["pass", "cannot_review"]) {
    const abort = new AbortController();
    const { end, left, result } = await go({ review: async (review) => (abort.abort(), verdict(name)(review)) }, { signal: abort.signal });
    expect([name, end, left, itemsOf(result, "verdict")]).toEqual([name, ["failed", "output", "cancelled"], false, []]);
  }
});

const DIRTY: readonly [string, Partial<Steps>, string, string][] = [
  ["남은 프로세스", { leftover: async () => 1 }, "processes", "reviewer_running"],
  ["세지 못한 프로세스", { leftover: async () => null }, "processes", "reviewer_unknown"],
  ["지우지 못한 폴더", { remove: () => Promise.reject(new Error("x")) }, "output", "state_not_cleared"],
];
test.each(DIRTY)("정리(%s): 통과도 판정도 영수증 없는 실패로 바뀌고, 이미 실패한 끝은 까닭을 지키며 덧붙인다", async (_, broken, stage, reason) => {
  for (const name of ["pass", "cannot_review"]) {
    const { end, left, result } = await go({ ...broken, review: verdict(name) });
    expect([name, end, left, receiptIn(result)]).toEqual([name, ["failed", stage, reason], true, null]);
  }
  const { end, result } = await go({ ...broken, review: stops("timed_out") });
  expect([end, itemsOf(result, "cleanup")]).toEqual([["failed", "reviewer", "timed_out"], [reason]]);
}, 20_000);

test("정리: 잠깐 남은 프로세스는 기다렸다가 지우고, 권한을 뺀 폴더도 지운다", async () => {
  let looks = 0;
  const { end, left } = await go({
    leftover: async () => (++looks <= 3 ? 1 : 0),
    review: async (review) => {
      const locked = join(dirname(review.stateDir), "locked");
      mkdirSync(locked);
      writeFileSync(join(locked, "file"), "x");
      chmodSync(locked, 0o500);
      return verdict("pass")(review);
    },
  });
  expect<unknown[]>([end, left]).toEqual([["completed", "output", undefined], false]);
});

test("정리: 종료 메시지 파일을 비우지 못하면 폴더는 지우되 통과도 판정도 내지 않고, 비우면 낸다", async () => {
  const home = fresh();
  const [locked, open] = [join(home, "locked"), join(home, "open")];
  for (const path of [locked, open]) writeFileSync(path, "x");
  chmodSync(locked, 0o444);
  // root는 권한이 막지 못해 비운다.
  const stuck = process.getuid!() !== 0;
  for (const name of ["pass", "cannot_review"]) {
    const { end, left, result } = await go({ remove: (folder) => removeState(folder, locked), review: verdict(name) });
    expect([name, left, receiptIn(result) === null]).toEqual([name, false, stuck]);
    if (stuck) expect([name, end]).toEqual([name, ["failed", "output", "state_not_cleared"]]);
  }
  const { end, left } = await go({ remove: (folder) => removeState(folder, open) });
  expect<unknown[]>([end, left, readFileSync(open, "utf8")]).toEqual([["completed", "output", undefined], false, ""]);
  // 볼 수 없는 자리(폴더)여도 실행 폴더는 지운다.
  const unknown = await go({ remove: (folder) => removeState(folder, home) });
  expect([unknown.end, unknown.left, receiptIn(unknown.result)]).toEqual([["failed", "output", "state_not_cleared"], false, null]);
});

test("실행 폴더: 이미 있거나 링크를 지나면 거절하고 그대로 둔다", async () => {
  const [real, links] = [fresh(), fresh()];
  mkdirSync(join(real, "used"));
  writeFileSync(join(real, "used/auth.json"), "old");
  symlinkSync(real, join(links, "link"));
  for (const [stateDir, reason] of [[join(real, "used"), "state_dir_exists"], [join(links, "link/new"), "state_dir_invalid"], [`${real}/x/../new`, "state_dir_invalid"], ["/absent/new", "state_dir_invalid"]] as const) {
    const { end, work } = await go({}, { stateDir });
    expect([stateDir, end, work]).toEqual([stateDir, ["failed", "state", reason], []]);
  }
  expect([readdirSync(real), readFileSync(join(real, "used/auth.json"), "utf8")]).toEqual([["used"], "old"]);
});

test("메모리 파일 시스템: 실제 확인이 tmpfs와 아닌 것을 가른다", () => {
  expect([STEPS.isMemory("/dev/shm"), STEPS.isMemory("/proc")]).toEqual([true, false]);
});

test("부탁: 모르는 종류, 표에 없는 저장소, 틀린 꼴, 쓸 수 없는 자격은 아무것도 만들거나 부르지 않는다", async () => {
  const request = requestOf(INPUT);
  const duplicate = JSON.stringify(request).replace("{", '{"kind":"self_review",');
  const cases: [string, Partial<RoleOptions>, string][] = [
    ["남의 PR", { input: encode({ ...request, kind: "pull_request" }) }, "kind_unknown"],
    ["다른 칸을 가진 모르는 종류", { input: encode({ format: request.format, kind: "pull_request", number: 7 }) }, "kind_unknown"],
    ["글이 아닌 종류", { input: encode({ ...request, kind: 1 }) }, "request_invalid"],
    ["빠진 종류", { input: encode({ ...request, kind: undefined }) }, "request_invalid"],
    ...["ukyi-app/olive", "UKYI-APP/homelab-smoke", "ukyi-app/homelab-smoke/", "constructor"].map((repository): [string, Partial<RoleOptions>, string] => [repository, { input: encode({ ...request, repository }) }, "repository_refused"]),
    ["다른 판", { input: encode({ ...request, format: "olive-review-request/v2" }) }, "request_invalid"],
    ["모르는 칸", { input: encode({ ...request, model: "x" }) }, "request_invalid"],
    ["빠진 칸", { input: encode({ ...request, bundle_digest: undefined }) }, "request_invalid"],
    ["두 번 적은 칸", { input: encode(duplicate) }, "request_invalid"],
    ["가지 이름", { input: encode({ ...request, base_commit: "main" }) }, "request_invalid"],
    ["짧은 지문", { input: encode({ ...request, bundle_digest: "ab" }) }, "request_invalid"],
    ["빈 부탁", { input: encode({ ...request, request: " \n" }) }, "request_invalid"],
    ["긴 부탁", { input: encode({ ...request, request: "a".repeat(4_001) }) }, "request_invalid"],
    ["상한을 넘는 입력", { input: encode({ ...request, request: "a".repeat(16_384) }) }, "request_invalid"],
    ["JSON이 아님", { input: encode("봐 줘") }, "request_invalid"],
    ["API 키 방식", { auth: { method: "api_key", token: TOKEN } }, "auth_not_subscription"],
    ["구독이라고 적은 API 키", { auth: { method: "subscription", token: "sk-ant-api03-FAKE-0123456789" } }, "auth_not_subscription"],
    ["토큰이 아닌 글", { auth: { method: "subscription", token: "opaque" } }, "credential_unusable"],
  ];
  for (const [name, over, reason] of cases) {
    const { end, calls, left } = await go({}, over);
    expect([name, end, calls, left]).toEqual([name, ["failed", "request", reason], [], false]);
  }
});

test("같은 모델: 리뷰하는 모델이 작성한 모델이면, 날짜가 붙은 이름이어도, 원본을 받거나 폴더를 만들기 전에 끝난다", async () => {
  for (const author of [REVIEWER.model, `${REVIEWER.model}-20261001`]) {
    const { end, calls, left } = await go({ authorModel: () => author });
    expect([author, end, calls, left]).toEqual([author, ["failed", "request", "same_model"], [], false]);
  }
  expect(STEPS.authorModel()).toBe(AUTHOR_MODEL);
});

test("뜻밖의 오류: 결과로 꾸미지 않고 그대로 던지고, 정리는 한 번 한다", async () => {
  const boom = new TypeError("boom");
  for (const change of [{ download: () => Promise.reject(boom) }, { review: () => Promise.reject(boom) }, { review: () => Promise.reject(boom), remove: () => Promise.reject(new Error("other")) }] satisfies Partial<Steps>[]) {
    const options = optionsOf();
    const { steps, calls } = fakes(change);
    expect(await runRole(options, steps).catch((error: unknown) => error)).toBe(boom);
    expect([calls.filter((call) => call === "remove").length, existsSync(options.stateDir)]).toEqual([1, "remove" in change]);
  }
});

// ---- 끝에서 끝까지 ----

const archive = gz([...START, tarFile("README.md", "hello\n"), tarFolder("src"), tarFile("src/x.ts", "하나\n둘\n셋\n")]);
const real: Steps = { ...STEPS, isMemory: () => true, leftover: async () => 0, download: async () => ({ ok: true, bytes: archive }) };

test("끝에서 끝까지: 실제 압축본과 리뷰 실행을 지나 영수증까지 가고, 자격은 환경 이름 하나에만 있고, 폴더와 프로세스가 남지 않는다", async () => {
  const fake = fakeClaude(fresh(), answeringSelf("changes_requested", [finding()]));
  const options = optionsOf({ claudeBin: fake.bin });
  const result = await runRole(options, real);
  expect([result.outcome, itemsOf(result, "verdict"), titlesOf(result)]).toEqual(["completed", ["changes_requested"], ["P1 file 2 new 2-2 | 둘째 줄이 틀렸다"]]);
  const [ran, ...again] = fake.runs();
  const { CLAUDE_CODE_OAUTH_TOKEN: given, ...env } = ran!.env;
  expect([again, ran!.stdin.includes("|둘 고침"), given]).toEqual([[], true, TOKEN]);
  // 영수증의 지문은 모델이 받은 바이트의 것이다.
  expect(JSON.parse(Buffer.from(receiptIn(result)!).toString("utf8"))).toMatchObject({ material_digest: sha256(ran!.stdin) });
  for (const text of [JSON.stringify(result), ran!.stdin, ran!.argv.join(" "), JSON.stringify(env)]) expect(text).not.toContain(TOKEN);
  expect([existsSync(options.stateDir), existsSync(`/proc/${ran!.pid}`)]).toEqual([false, false]);
});

test("끝에서 끝까지: 리뷰어가 도는 동안의 취소는 리뷰어를 끝내고, 폴더를 지우고, 판정을 내지 않는다", async () => {
  const fake = fakeClaude(fresh(), [{ hang: "polite" }]);
  const abort = new AbortController();
  const options = optionsOf({ claudeBin: fake.bin, signal: abort.signal });
  const running = runRole(options, real);
  for (let wait = 0; fake.runs().length === 0 && wait < 1_000; wait++) await Bun.sleep(10);
  const { pid } = fake.runs()[0]!;
  abort.abort();
  const result = await running;
  expect([result.outcome, itemsOf(result, "reason"), receiptIn(result), existsSync(options.stateDir), existsSync(`/proc/${pid}`)]).toEqual(["failed", ["cancelled"], null, false, false]);
}, 20_000);

// ---- 진입점 ----

const ENV = { OLIVE_REVIEWER_AUTH: "subscription", OLIVE_REVIEWER_TOKEN: TOKEN, OLIVE_MODEL_RELAY_URL: "http://203.0.113.7:8080", HTTPS_PROXY: "http://203.0.113.9:3128" };
const ARGS = ["/absent/claude", "/absent/state"];
async function enter(env: Record<string, string | undefined> = {}, args: readonly string[] = ARGS, input: Uint8Array = encode({ ...requestOf(INPUT), repository: "ukyi-app/olive" })) {
  const given = Object.fromEntries(Object.entries({ ...ENV, ...env }).filter((entry): entry is [string, string] => entry[1] !== undefined));
  const child = Bun.spawn([process.execPath, join(repo, "src/main/reviewer.ts"), ...args], { env: given, stdin: input, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(stdout + stderr).not.toContain(TOKEN);
  return { stdout, stderr, code };
}

test("진입점: 틀린 부탁에도 계약의 결과 하나를 표준 출력에 내고 0으로 끝난다", async () => {
  const { stdout, stderr, code } = await enter();
  expect([code, stderr]).toEqual([0, ""]);
  expect(itemsOf(parseResult(JSON.parse(stdout), "result"), "reason")).toEqual(["repository_refused"]);
});

test("진입점: 인자나 환경이 틀리면 130으로 끝나고, 까닭에 값이 없다", async () => {
  const cases: [Record<string, string | undefined>, readonly string[] | undefined, string][] = [
    [{}, ARGS.slice(1), "인자가 틀렸다"],
    [{}, [...ARGS, "/x"], "인자가 틀렸다"],
    [{}, ["claude", ARGS[1]!], "인자가 틀렸다"],
    [{ OLIVE_REVIEWER_AUTH: undefined }, undefined, "환경 OLIVE_REVIEWER_AUTH이(가) 없거나 틀렸다"],
    [{ OLIVE_REVIEWER_AUTH: "api_key" }, undefined, "환경 OLIVE_REVIEWER_AUTH이(가) 없거나 틀렸다"],
    [{ OLIVE_MODEL_RELAY_URL: "https://api.anthropic.com" }, undefined, "환경 OLIVE_MODEL_RELAY_URL이(가) 없거나 틀렸다"],
    [{ OLIVE_REVIEWER_TOKEN: "" }, undefined, "환경 OLIVE_REVIEWER_TOKEN이(가) 없다"],
    [{ HTTPS_PROXY: undefined }, undefined, "환경 HTTPS_PROXY이(가) 없거나 틀렸다"],
    [{ NO_PROXY: "" }, undefined, "환경 NO_PROXY가 있다"],
    [{ no_proxy: "github.com" }, undefined, "환경 NO_PROXY가 있다"],
  ];
  const all = await Promise.all(cases.map(([env, args]) => enter(env, args)));
  expect(all).toEqual(cases.map(([, , reason]) => ({ stdout: "", stderr: `olive reviewer: ${reason}\n`, code: 130 })));
}, 20_000);

test("진입점: 표준 입력을 기다리는 동안 끝내라는 신호가 오면 입력이 닫히지 않아도 143으로 끝난다", async () => {
  const child = Bun.spawn([process.execPath, join(repo, "src/main/reviewer.ts"), ...ARGS], { env: ENV, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  try {
    child.stdin.write("{");
    await child.stdin.flush();
    // 처리기가 걸리기 전에 보낸 신호는 프로그램이 아니라 커널이 끝낸다.
    const caught = () => BigInt(`0x${/^SigCgt:\s*(\w+)$/m.exec(readFileSync(`/proc/${child.pid}/status`, "utf8"))![1]}`) & (1n << 14n);
    for (let wait = 0; caught() === 0n && wait < 500; wait++) await Bun.sleep(10);
    child.kill("SIGTERM");
    expect(await Promise.race([child.exited, Bun.sleep(3_000).then(() => "still running")])).toBe(143);
    expect([await new Response(child.stdout).text(), await new Response(child.stderr).text()]).toEqual(["", "olive reviewer: 끝내라는 신호를 받았다\n"]);
  } finally {
    child.stdin.end();
    await child.exited;
  }
}, 20_000);

test("진입점: 일하는 동안 끝내라는 신호가 오면 하던 정리를 마치고 결과 없이 143으로 끝난다", async () => {
  const memory = mkdtempSync("/dev/shm/rr-");
  // 리뷰어가 아닌 프로세스가 하나 있어 정리가 그 끝을 몇 초 기다린다. 그 사이에 신호를 보낸다.
  const other = Bun.spawn(["sleep", "60"]);
  try {
    const state = join(memory, "state");
    const child = Bun.spawn([process.execPath, join(repo, "src/main/reviewer.ts"), "/absent/claude", state], { env: ENV, stdin: encode(requestOf({ ...INPUT, bundle_digest: "0".repeat(64) })), stdout: "pipe", stderr: "pipe" });
    for (let wait = 0; !existsSync(state) && wait < 500; wait++) await Bun.sleep(10);
    expect([existsSync(state), child.exitCode]).toEqual([true, null]);
    child.kill("SIGTERM");
    expect([await child.exited, await new Response(child.stdout).text(), await new Response(child.stderr).text()]).toEqual([143, "", "olive reviewer: 끝내라는 신호를 받았다\n"]);
  } finally {
    other.kill();
    await other.exited;
    rmSync(memory, { recursive: true, force: true });
  }
}, 20_000);

// ---- 이름의 표 ----

test("run.ts가 글자로 적은 단계와 까닭은 모두 감독이 읽는 표에 있다", async () => {
  const code = await readText("src/reviewer/run.ts");
  // 견주는 데 쓴 글자(=== "none")는 역할이 내는 이름이 아니다.
  const written = [...code.matchAll(/(?:\bstop\(|\bstage: )"(\w+)",\s*(?:reason: )?([^;\n]*)/g)].flatMap(([, stage, rest]) => [...rest!.matchAll(/(?<!=== )"([a-z_]+)"/g)].map(([, reason]) => [stage!, reason!] as const));
  // 위의 식이 코드의 꼴을 놓치면 아무것도 견주지 않은 채 통과한다.
  expect(written).toEqual(expect.arrayContaining([["request", "repository_refused"], ["state", "state_dir_failed"], ["bundle", "bundle_missing"], ["source", "tree_mismatch"], ["reviewer", "credential_in_answer"], ["processes", "reviewer_running"], ["output", "state_not_cleared"], ["output", "cancelled"]]));
  expect(written.filter(([stage, reason]) => !Object.hasOwn(SELF_FAILURES[stage as keyof typeof SELF_FAILURES] ?? {}, reason))).toEqual([]);
});

// ---- 문서 ----

test("role.md의 프로필 표: 표의 칸만으로 만든 프로필을 실행기가 받고, 묶음의 자리는 대리가 비우는 폴더의 바로 아래다", async () => {
  const text = await readText("src/reviewer/role.md");
  const values: Record<string, unknown> = {
    role: "pr_review", revision: "reviewer-r1", program: "/opt/olive/olive-reviewer", argv: ["/opt/claude/claude", "/tmp/review"], cwd: "/tmp", env: { OLIVE_REVIEWER_AUTH: "subscription" }, credentialEnv: "OLIVE_REVIEWER_TOKEN", stdin: "brief",
  };
  const table = text.split("| 프로필의 칸 | 값 |")[1]!.split("\n\n")[0]!;
  const names = [...table.matchAll(/^\| `(\w+)` \|/gm)].map((match) => match[1]!);
  expect(parseProfile(JSON.stringify(Object.fromEntries(names.map((name) => [name, values[name]]))))).toEqual(values as never);
  for (const value of [values.program, values.credentialEnv, ...(values.argv as string[]), REVIEW_BUNDLE_FILE]) expect(text).toContain(`\`${value}\``);
  expect(dirname(REVIEW_BUNDLE_FILE)).toBe(WORKSPACE_ROOT);
});
