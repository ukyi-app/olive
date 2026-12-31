// 역할 프로그램의 차례(src/author/run.ts)와 진입점(src/main/author.ts): 앞 단계가 실패하면 뒤 단계를 부르지 않고, 묶음 파일은 통과한 때만 생기고, 자격은 어디에도 나오지 않는다.
// 끝에서 끝까지의 사례는 프록시, GitHub, Claude Code, bwrap, /proc이 가짜이고 나머지는 실제 코드다. 실제 bwrap과 Claude Code는 이미지로 따로 잰다(author.md).
import { afterAll, expect, setSystemTime, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as tls from "node:tls";
import type { ArchiveFile } from "../../src/author/archive.ts";
import { buildBundle, readBundle } from "../../src/author/bundle.ts";
import { runAuthor } from "../../src/author/claude.ts";
import { parseOutput } from "../../src/author/claude-stream.ts";
import { commandTable } from "../../src/author/commands.ts";
import { fetchArchive } from "../../src/author/fetch.ts";
import { gitTreeSha } from "../../src/author/git-object.ts";
import { CARD_INSTRUCTION, INSTRUCTION, publication, REVIEW_NOTICE } from "../../src/author/prompt.ts";
import common from "../../src/author/protected-paths.json";
import { receiptIn, resultOf } from "../../src/author/result.ts";
import { HOMELAB_SMOKE, REQUEST_FORMAT } from "../../src/author/request.ts";
import { opensAgain, type RoleOptions, runRole, type Steps, STEPS } from "../../src/author/run.ts";
import { readReceipt, verifyBundle } from "../../src/author/verify.ts";
import { roleUsageOf } from "../../src/claude/role-usage.ts";
import { canonicalJson, type Result } from "../../src/contract/v1/index.ts";
import { parseResult } from "../../src/contract/v1/result.ts";
import { parseProfile } from "../../src/executor/runtime.ts";
import { scanText } from "../../src/secret-scan/scan.ts";
import { recheckAt } from "../../src/supervisor/accounts/choose.ts";
import { publicRisk } from "../../src/supervisor/frontdoor/public-check.ts";
import { authorChange } from "../../src/supervisor/scheduler/author-result.ts";
import { releaseResult } from "../../src/supervisor/scheduler/result-release.ts";
import { resultBody } from "../../src/supervisor/scheduler/result-store.ts";
import { readText, root as repo } from "../files.ts";
import { EMAIL, GITHUB_TOKEN } from "../secret-scan/plants.ts";
import { makePki } from "../transport/certs.ts";
import { SESSION, type Started, type Step } from "./fake-claude.ts";
import { assistant, calls, init, OUTPUT, result as resultLine } from "./stream-events.ts";
import * as cards from "./card-cases.ts";
import { file, folder, gz, START } from "./tar.ts";

const TOKEN = "sk-ant-oat01-FAKE-role-token-Zq81Xv47Lm";
const COMMIT = "c".repeat(40);
const TREE = "d".repeat(40);
const root = realpathSync(mkdtempSync(join(tmpdir(), "ar-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let made = 0;
const fresh = () => {
  const path = join(root, String(made++));
  mkdirSync(path);
  return path;
};
const sha256 = (data: string | Uint8Array) => new Bun.CryptoHasher("sha256").update(data).digest("hex");
const program = (path: string, body: string) => {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
};

const REQUEST = { format: REQUEST_FORMAT, repository: "ukyi-app/homelab-smoke", base_commit: COMMIT, base_tree: TREE, request: "인사말을 고쳐 줘" };
const bytesOf = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
function optionsOf(change: Partial<RoleOptions> = {}): RoleOptions {
  const [workRoot, out, link] = [fresh(), fresh(), fresh()];
  return {
    input: bytesOf(REQUEST), claudeBin: "/absent/claude", workRoot, bundleFile: join(out, "bundle"), hidden: [link], auth: { method: "subscription", token: TOKEN },
    relayUrl: "http://203.0.113.7:8080", proxy: "http://127.0.0.1:1", signal: new AbortController().signal, stopTokens: null, gitNotes: true, ...change,
  };
}

// ---- 가짜 단계 ----

const BUNDLE = Buffer.from("bundle bytes");
const SKIPPED = { sandbox_traces: [".bashrc", ".claude/agents"], empty_folders: 2 };
const FILES: ArchiveFile[] = [{ path: "a.txt", mode: "100644", content: Buffer.from("a\n") }];
const RECEIPT = {
  format: "olive-verification-receipt/v1", bundle_digest: sha256(BUNDLE), repository: HOMELAB_SMOKE, base_commit: COMMIT, result_tree: "e".repeat(40), command_id: "smoke-test", commands_revision: "f".repeat(64),
  tool_digest: "a".repeat(64), outcome: "passed", exit_code: 0, log_digest: "b".repeat(64), log_bytes: 7, verified_at: 1_800_000_000_000,
} as const;
const verdict = (change: Partial<Omit<typeof RECEIPT, "outcome" | "exit_code">> & { outcome?: "passed" | "failed" | "timed_out"; exit_code?: number | null } = {}, log: Uint8Array | null = Buffer.from("all ok\n")) => {
  const receipt = { ...RECEIPT, ...change };
  return { state: "receipt" as const, receipt, bytes: Buffer.from(canonicalJson(receipt)), bundle: BUNDLE, log };
};

type Call = keyof Steps;
type Stage = Exclude<Call, "clear" | "leftover">;
// 부른 차례를 적는 가짜. clear와 leftover는 여러 번 부르므로 이름만 따로 센다.
function fakes(change: Partial<Steps> = {}) {
  const calls: Call[] = [];
  const base: Steps = {
    clear: STEPS.clear,
    fetch: async () => ({ ok: true, bytes: Buffer.from("gz") }),
    read: async () => ({ ok: true, files: FILES }),
    prepare: async () => ({ ok: true, leaves: [], tree: TREE }),
    author: async () => ({ kind: "finished", output: { ...OUTPUT, status: "completed" } }),
    leftover: async () => 0,
    collect: async () => ({ state: "collected", bundle: BUNDLE, skipped: SKIPPED }),
    verify: async () => verdict(),
    save: STEPS.save,
    ...change,
  };
  const steps = Object.fromEntries(Object.entries(base).map(([name, step]) => [name, (...args: never[]) => (calls.push(name as Call), (step as (...all: never[]) => unknown)(...args))])) as unknown as Steps;
  return { steps, calls, work: () => calls.filter((name): name is Stage => name !== "clear" && name !== "leftover") };
}
const itemsOf = (result: Result, label: string) => result.items.filter(({ text }) => text.startsWith(`${label}: `)).map(({ text }) => text.slice(label.length + 2));
async function go(change: Partial<Steps> = {}, over: Partial<RoleOptions> = {}) {
  const options = optionsOf(over);
  const { steps, calls, work } = fakes(change);
  const result = await runRole(options, steps);
  // 어떤 끝이든 계약의 꼴이고, 참조를 스스로 적지 않고, 자격이 없다.
  expect(parseResult(JSON.parse(JSON.stringify(result)), "result")).toEqual(result);
  expect([result.role, result.refs]).toEqual(["code_author", []]);
  expect(JSON.stringify(result)).not.toContain(TOKEN);
  return {
    left: readdirSync(options.workRoot), result, calls, work: work(), saved: existsSync(options.bundleFile) ? readFileSync(options.bundleFile).toString() : null, options, end: [result.outcome, itemsOf(result, "stage")[0], itemsOf(result, "reason")[0]],
  };
}

const ALL: Stage[] = ["fetch", "read", "prepare", "author", "collect", "verify", "save"];
const upTo = (last: Stage) => ALL.slice(0, ALL.indexOf(last) + 1);

test("작성 뒤 검증이 실패해도 작성에서 쓴 수와 실패 영수증을 함께 싣는다", async () => {
  const { result, end } = await go({
    author: async ({ onUsage }) => {
      onUsage?.({ used: 937, responses: 3, output: 72 });
      return { kind: "finished", output: { ...OUTPUT, status: "completed" } };
    },
    verify: async () => verdict({ outcome: "failed", exit_code: 1 }),
  });
  expect(end).toEqual(["failed", "verify", "command_failed"]);
  expect(receiptIn(result)).not.toBeNull();
  expect(result.items.at(-1)).toEqual({ kind: "finding", text: "역할 사용량: 937 3 72" });
});

test("차례: 다 지나면 묶음 파일 하나와, 단계와 영수증과 뺀 것을 적은 결과를 낸다", async () => {
  const { result, work, saved, end, options, left } = await go();
  expect([work, left]).toEqual([ALL, []]);
  expect<unknown>(end).toEqual(["completed", "output", undefined]);
  expect(saved).toBe(BUNDLE.toString());
  expect(statSync(options.bundleFile).mode & 0o777).toBe(0o600);
  expect(Buffer.from(receiptIn(result)!).toString()).toBe(canonicalJson(RECEIPT));
  expect([itemsOf(result, "sandbox_traces"), itemsOf(result, "empty_folders"), itemsOf(result, "log")]).toEqual([[".bashrc .claude/agents"], ["2"], []]);
});

test("차례: 모델에게는 숨길 경로와 부탁을, 검증에는 원본과 자격과 표의 명령을 넘긴다", async () => {
  const seen: Record<string, unknown[]> = {};
  const { options } = await go({
    author: async (author) => ((seen.author = [author.hidden, author.auth, author.prompt.request, author.workspace]), { kind: "finished", output: { ...OUTPUT, status: "completed" } }),
    collect: async (input, protect) => ((seen.collect = [input.folder, input.repository, input.base_commit, protect]), { state: "collected", bundle: BUNDLE, skipped: SKIPPED }),
    verify: async (input) => ((seen.verify = [input.folder, input.repository, input.command_id, input.base_commit, input.base_tree, input.bundle_digest, input.files, input.credentials]), verdict()),
  });
  const work = join(options.workRoot, "source");
  expect(seen).toEqual({
    author: [options.hidden, options.auth, REQUEST.request, work],
    collect: [work, HOMELAB_SMOKE, COMMIT, []],
    verify: [join(options.workRoot, "check"), HOMELAB_SMOKE, "smoke-test", COMMIT, TREE, sha256(BUNDLE), FILES, [TOKEN]],
  });
});

const finished = (change: object): Steps["author"] => async () => ({ kind: "finished", output: { ...OUTPUT, status: "completed", ...change } });
const NOWHERE = { path: null, file: null, rule: null, code: null } as const;
const REJECTED = { ...NOWHERE, path: "src/a.ts", code: "EIO" } as const;
const SECRET_FILE = { state: "rejected", reason: "secret_in_file", path: null, code: "credential", file: 2 } as const;
test.each<[string, Partial<Steps>, Stage | null, string, string]>([
  ["비우지 못한 작업 볼륨", { clear: async () => 1 }, null, "source", "work_not_cleared"],
  ["읽지 못한 작업 볼륨", { clear: () => Promise.reject(new Error("x")) }, null, "source", "work_not_cleared"],
  ["받기", { fetch: async () => ({ ok: false, reason: "not_found", code: "404" }) }, "fetch", "source", "not_found"],
  ["압축본", { read: async () => ({ ok: false, reason: "header_invalid", path: null }) }, "read", "source", "header_invalid"],
  ["트리 불일치", { prepare: async () => ({ ok: false, reason: "tree_mismatch", code: null }) }, "prepare", "source", "tree_mismatch"],
  ["뜨지 않은 모델", { author: async () => ({ kind: "not_started", reason: "sandbox_unusable" }) }, "author", "author", "sandbox_unusable"],
  ["사용 한도", { author: async () => ({ kind: "limited", cause: "rate_limit", resetsAt: 1_800_000_000 }) }, "author", "author", "rate_limit"],
  ["로그인", { author: async () => ({ kind: "login_failed" }) }, "author", "author", "login_failed"],
  ["거절", { author: async () => ({ kind: "refused" }) }, "author", "author", "refused"],
  ["첫 줄이 다름", { author: async () => ({ kind: "mismatch", what: "model" }) }, "author", "author", "mismatch_model"],
  ["모델의 실패", { author: async () => ({ kind: "failed", reason: "output_limit" }) }, "author", "author", "output_limit"],
  ["시간", { author: async () => ({ kind: "timed_out" }) }, "author", "author", "timed_out"],
  ["취소", { author: async () => ({ kind: "cancelled" }) }, "author", "author", "cancelled"],
  ["못 함", { author: finished({ status: "cannot_complete" }) }, "author", "author", "cannot_complete"],
  ["남은 자식", { leftover: async () => 1 }, "author", "processes", "author_running"],
  ["세지 못한 자식", { leftover: async () => null }, "author", "processes", "author_unknown"],
  ["수집", { collect: async () => ({ state: "rejected", reason: "symlink", ...REJECTED }) }, "collect", "collect", "symlink"],
  ["비밀", { verify: async () => SECRET_FILE }, "verify", "verify", "secret_in_file"],
  ["돌지 않은 검증", { verify: async () => ({ state: "not_run", reason: "sandbox_unavailable", ...NOWHERE }) }, "verify", "verify", "sandbox_unavailable"],
  ["실패한 시험", { verify: async () => verdict({ outcome: "failed", exit_code: 1 }) }, "verify", "verify", "command_failed"],
  ["시간을 넘긴 시험", { verify: async () => verdict({ outcome: "timed_out", exit_code: null }) }, "verify", "verify", "command_timed_out"],
  ["쓰지 못한 파일", { save: async (path) => { writeFileSync(path, "half"); throw Object.assign(new Error("x"), { code: "ENOSPC" }); } }, "save", "output", "bundle_not_written"],
])("실패(%s): 뒤 단계를 부르지 않고 묶음 파일이 없다", async (_, change, last, stage, reason) => {
  const { end, work, saved, left } = await go(change);
  // 남은 프로세스가 쓰고 있을 수 있는 볼륨은 비우지 않는다.
  expect([end, work, saved, left]).toEqual([["failed", stage, reason], last === null ? [] : upTo(last), null, stage === "processes" ? ["state"] : []]);
}, 10_000);

test("실패의 자리: 경로, 몇 번째 파일, 보호 규칙, 코드, 영수증, 뺀 로그를 적고, 비밀로 보이는 경로는 적지 않는다", async () => {
  const placeOf = async (change: Partial<Steps>) => {
    const { result } = await go(change);
    return ["path", "file", "rule", "code"].map((label) => itemsOf(result, label));
  };
  const changed = (path: string): Partial<Steps> => ({ verify: async () => ({ state: "rejected", reason: "source_changed", path, file: null, code: "EIO" }) });
  expect(await placeOf(changed("src/a.ts"))).toEqual([["src/a.ts"], [], [], ["EIO"]]);
  expect(await placeOf({ verify: async () => SECRET_FILE })).toEqual([[], ["2"], [], ["credential"]]);
  expect(await placeOf({ verify: async () => ({ state: "not_run", reason: "protected_path", ...NOWHERE, file: 3, rule: ".github" }) })).toEqual([[], ["3"], [".github"], []]);
  for (const path of [`x/${GITHUB_TOKEN}`, `x/${TOKEN}`, `x/${EMAIL}`]) expect((await placeOf(changed(path)))[0]).toEqual(["withheld"]);
  const failed = await go({ verify: async () => verdict({ outcome: "failed", exit_code: 1 }, null) });
  expect([itemsOf(failed.result, "log"), itemsOf(failed.result, "code"), receiptIn(failed.result) === null]).toEqual([["withheld"], ["1"], false]);
});

test("수집의 거절: 모델이 지은 이름은 싣지 않는다. 이름표가 없어 비밀 검사가 놓치는 값이 이름에 있을 수 있다", async () => {
  // 값만 떼어 보면 비밀의 꼴이 아니다.
  const name = "Winter-harbor-42";
  expect(scanText(name).verdict).toBe("clean");
  const cases: [string, (folder: string) => void, string, string[], string[]][] = [
    ["읽다 거절한 링크", (folder) => symlinkSync("nowhere", join(folder, name)), "symlink", [], []],
    ["읽다 거절한 폴더 안의 링크", (folder) => (mkdirSync(join(folder, name)), symlinkSync("nowhere", join(folder, name, "x"))), "symlink", [], []],
    ["LFS 포인터", (folder) => writeFileSync(join(folder, name), "version https://git-lfs.github.com/spec/v1\n"), "lfs_pointer", [], []],
    ["보호 경로", (folder) => (mkdirSync(join(folder, name, ".github"), { recursive: true }), writeFileSync(join(folder, name, ".github/x"), "x\n")), "protected_path", ["2"], [".github"]],
    ["바이너리", (folder) => writeFileSync(join(folder, name), new Uint8Array([0, 1])), "content_binary", ["2"], []],
  ];
  for (const [what, make, reason, file, rule] of cases) {
    const prepare: Steps["prepare"] = async ({ folder }) => (mkdirSync(folder), writeFileSync(join(folder, "A.txt"), "a\n"), make(folder), { ok: true, leaves: [], tree: TREE });
    const { result, end } = await go({ prepare, collect: STEPS.collect });
    expect([what, end, itemsOf(result, "path"), itemsOf(result, "file"), itemsOf(result, "rule")]).toEqual([what, ["failed", "collect", reason], [], file, rule]);
    expect([what, JSON.stringify(result).includes(name)]).toEqual([what, false]);
  }
});

test("부탁의 card_paths: 없으면 카드로 물을 파일을 모으다 거절하고, 있으면 묶음을 지어 검증에 넘긴다. 늘 막는 이름은 어느 쪽도 거절한다", async () => {
  const run = async (edit: cards.Edit, over: object) => {
    const seen: unknown[] = [];
    const { end, result } = await go({
      prepare: async ({ folder: work }) => {
        for (const { path, content } of cards.FILES) (mkdirSync(join(work, path, ".."), { recursive: true }), writeFileSync(join(work, path), content));
        return { ok: true, leaves: cards.LEAVES, tree: TREE };
      },
      author: async ({ workspace, prompt }) => {
        seen.push(prompt.instruction);
        for (const [path, text] of Object.entries(edit)) if (text === null) rmSync(join(workspace, path)); else (mkdirSync(join(workspace, path, ".."), { recursive: true }), writeFileSync(join(workspace, path), text));
        return { kind: "finished", output: { ...OUTPUT, status: "completed" } };
      },
      collect: STEPS.collect,
      verify: async ({ bundle, cardPaths }) => (seen.push([readBundle(bundle, [], HOMELAB_SMOKE, true).ok, cardPaths]), verdict()),
    }, { input: bytesOf({ ...REQUEST, ...over }) });
    return { end, seen, rule: itemsOf(result, "rule") };
  };
  for (const [name, edit] of cards.CARD) {
    expect([name, await run(edit, {})]).toMatchObject([name, { end: ["failed", "collect", "protected_path"], seen: [INSTRUCTION] }]);
    expect([name, await run(edit, { card_paths: "on" })]).toEqual([name, { end: ["completed", "output", undefined], seen: [CARD_INSTRUCTION, [true, true]], rule: [] } as never]);
  }
  for (const [name, edit, rule, offRule] of cards.ALWAYS) {
    expect([name, await run(edit, {})]).toMatchObject([name, { end: ["failed", "collect", "protected_path"], rule: [offRule] }]);
    expect([name, await run(edit, { card_paths: "on" })]).toMatchObject([name, { end: ["failed", "collect", "protected_path"], rule: [rule] }]);
  }
  for (const bad of ["off", "", "ON", true, null]) expect([bad, (await go({}, { input: bytesOf({ ...REQUEST, card_paths: bad }) })).end]).toEqual([bad, ["failed", "request", "request_invalid"]]);
});

test("작성 모델의 지시: card_paths가 없으면 정한 바이트 그대로이고, 있으면 보호 파일의 줄만 다르며 카드로 물을 이름을 모두 고칠 수 있다고 한다", () => {
  expect(sha256(INSTRUCTION)).toBe("31ca11b63aeb730e12e9e5dd7a9dbb41212e01a1112b4f22c7b43825f14f4089");
  const [off, on] = [INSTRUCTION.split("\n"), CARD_INSTRUCTION.split("\n")];
  const [removed, added] = [off.filter((line) => !on.includes(line)), on.filter((line) => !off.includes(line))];
  expect([removed.length, added.length]).toEqual([1, 2]);
  for (const name of common.card_files) expect([name, removed[0]!.toLowerCase().includes(name), added[0]!.toLowerCase().includes(name), added[1]!.toLowerCase().includes(name)]).toEqual([name, true, false, true]);
});

test("바뀐 것이 없으면 실패가 아니고, 검증하지 않고 묶음도 없다", async () => {
  const { end, work, saved } = await go({ collect: async () => ({ state: "no_changes", skipped: SKIPPED }) });
  expect([end, work, saved]).toEqual([["completed", "collect", "no_changes"], upTo("collect"), null]);
});

test("되묻기: 질문과 선택지를 싣고, 비밀로 보이면 하나도 싣지 않는다", async () => {
  const ask = (question: string) => finished({ status: "needs_input", question, options: ["가", "나"] });
  const { end, work, result, saved } = await go({ author: ask("어느 쪽?\u2028\u202e") });
  expect([end, work, saved, itemsOf(result, "model")]).toEqual([["needs_input", "author", "needs_input"], upTo("author"), null, ["어느 쪽?", "가", "나"]]);
  // 셋째는 아는 비밀의 꼴이 아닌 자격이다.
  const plain = "plain-role-credential-of-this-run";
  for (const [planted, token] of [[GITHUB_TOKEN, TOKEN], [TOKEN, TOKEN], [plain, plain]] as const) {
    expect(itemsOf((await go({ author: ask(`이것? ${planted}`) }, { auth: { method: "subscription", token } })).result, "model")).toEqual(["withheld"]);
  }
  expect(itemsOf((await go({ author: ask(`이것? ${plain}`) })).result, "model")).toContain(`이것? ${plain}`);
});

test("되묻기: 보이지 않는 글자를 뺀 글을 싣고, 그 글이 비밀이면 싣지 않는다", async () => {
  // 모델의 출력이 지나는 검사까지 함께 지난다.
  const asked = async (question: string, options: string[], token = TOKEN) => {
    const output = parseOutput({ ...OUTPUT, status: "needs_input", question, options });
    if (output === null) return null;
    const { result } = await go({ author: async () => ({ kind: "finished", output }) }, { auth: { method: "subscription", token } });
    return itemsOf(result, "model");
  };
  expect(await asked("질문?", ["줄 바꿈", "줄\u202e바꿈"])).toEqual(["질문?", "줄 바꿈", "줄바꿈"]);
  // 뒤의 수는 질문의 상한을 넘는다.
  for (const hidden of [480, 5_000]) expect([hidden, await asked(`${"\u200b".repeat(hidden)}선택?`, ["가", "나"])]).toEqual([hidden, ["선택?", "가", "나"]]);
  // 원문에는 자격이 그대로 있지 않고, 실을 글에서 이어지거나 잘린 앞부분만 남는다.
  const plain = "plain-role-credential-of-this-run";
  const split = `plain-role\u202e${plain.slice("plain-role".length)}`;
  for (const question of [`이것? ${split}`, `${"가".repeat(460)} ${split}`]) expect(await asked(question, ["가", "나"], plain)).toEqual(["withheld"]);
  // 원문은 비밀 검사가 놓치고, 제어 문자가 빈칸이 된 글만 비밀의 꼴이다.
  const broken = "이것? password\u0007= Winter-harbor-42";
  expect(scanText(broken).verdict).toBe("clean");
  expect(await asked(broken, ["가", "나"])).toEqual(["withheld"]);
});

test("남은 자식: 잠깐 남았다가 끝나면 기다렸다가 잇는다", async () => {
  let looks = 0;
  expect<unknown>((await go({ leftover: async () => (++looks <= 3 ? 1 : 0) })).end).toEqual(["completed", "output", undefined]);
});

// 2027-01-15 17:00 한국 시간.
const OPENS = 1_800_000_000;
const DAY_MS = 86_400_000;
const LIMIT_WHY = "구독의 사용 한도에 걸려 멈췄어요. 변경은 만들지 않았고 저장소는 그대로예요. 한도는 2027-01-15 17:00(한국 시간)쯤 풀려요. 그 뒤에 새로 부탁해 주세요.";
const BILLING_WHY = "구독의 결제 문제로 멈췄어요. 변경은 만들지 않았고 저장소는 그대로예요. 사용 한도는 2027-01-15 17:00(한국 시간)쯤 풀리지만, 결제 문제를 풀지 않으면 그 뒤에도 멈춰요.";

test("풀리는 때: 한국 시간의 글과 받은 초를 함께 싣고, 날과 해를 넘기고, 분 아래는 올린다", () => {
  const now = OPENS * 1000 - DAY_MS;
  expect(opensAgain("rate_limit", OPENS, now)).toEqual({ code: "1800000000", why: LIMIT_WHY });
  expect(opensAgain("billing", OPENS, now)).toEqual({ code: "1800000000", why: BILLING_WHY });
  for (const why of [LIMIT_WHY, BILLING_WHY]) expect([scanText(why).verdict, publicRisk(why)]).toEqual(["clean", null]);
  const said = (utc: string) => /한도는 (.+?)쯤/.exec(opensAgain("rate_limit", Date.parse(utc) / 1000, Date.parse(utc) - DAY_MS).why ?? "")?.[1];
  expect([said("2026-12-31T14:59:00Z"), said("2026-12-31T14:59:01Z"), said("2026-12-31T15:00:00Z")]).toEqual(["2026-12-31 23:59(한국 시간)", "2027-01-01 00:00(한국 시간)", "2027-01-01 00:00(한국 시간)"]);
});

test("풀리는 때: 모르거나 지났거나 너무 멀면 수도 글도 싣지 않는다. 믿는 범위는 감독이 계정을 다시 볼 때의 범위와 같다", () => {
  const now = OPENS * 1000;
  for (const cause of ["rate_limit", "billing"] as const) {
    for (const at of [null, OPENS - 1, OPENS, OPENS + 366 * 86_400, OPENS * 1000, Number.MAX_SAFE_INTEGER]) expect([at, opensAgain(cause, at, now)]).toEqual([at, {}]);
  }
  const guess = recheckAt("limited", { failedAt: now, opensAt: null, grant: null });
  const trusted = [1, 7 * 86_400, 32 * 86_400, 32 * 86_400 + 1].map((after) => [opensAgain("rate_limit", OPENS + after, now).why !== undefined, recheckAt("limited", { failedAt: now, opensAt: (OPENS + after) * 1000, grant: null }) !== guess]);
  expect(trusted).toEqual([[true, true], [true, true], [true, true], [false, false]]);
});

test("사용 한도와 결제로 멈춘 결과: 본체가 받는 답의 why에 풀리는 때가 있고, 모르거나 지났으면 까닭의 이름만 간다", async () => {
  setSystemTime(new Date(OPENS * 1000 - DAY_MS));
  try {
    const answer = async (cause: "rate_limit" | "billing", resetsAt: number | null) => {
      const { result } = await go({ author: async () => ({ kind: "limited", cause, resetsAt }) });
      const released = releaseResult(resultBody(result));
      if (released.status !== "ok") throw new Error(released.status);
      return authorChange(released.result, "run", null, { read: () => ({ status: "unknown" }) as never });
    };
    const failed = (reason: string, details: Record<string, string>) => ({ state: "failed", stage: "author", reason, details, words: [] }) as never;
    expect(await answer("rate_limit", OPENS)).toEqual(failed("rate_limit", { code: "1800000000", why: LIMIT_WHY }));
    expect(await answer("billing", OPENS)).toEqual(failed("billing", { code: "1800000000", why: BILLING_WHY }));
    for (const resetsAt of [null, OPENS - 2 * 86_400]) expect(await answer("rate_limit", resetsAt)).toEqual(failed("rate_limit", {}));
  } finally {
    setSystemTime();
  }
});

const STOPPED_WHY = "정해 둔 토큰 상한에 닿아 멈췄어요. 변경은 만들지 않았고 저장소는 그대로예요. 부탁을 더 작게 나눠 새로 부탁해 주세요.";
const UNCOUNTED_WHY = "쓴 토큰을 셀 수 없어 멈췄어요. 변경은 만들지 않았고 저장소는 그대로예요.";

// 끝나는 길마다 마지막 단계가 지난 뒤에만 프로세스나 파일이 남는다.
const PATHS: readonly [string, "author" | "collect" | "verify", Partial<Steps>, string[]][] = [
  ["통과", "verify", {}, ["completed", "output"]],
  ["바뀐 것 없음", "collect", { collect: async () => ({ state: "no_changes", skipped: SKIPPED }) }, ["completed", "collect", "no_changes"]],
  ["되묻기", "author", { author: finished({ status: "needs_input", question: "어느 쪽?", options: ["가", "나"] }) }, ["needs_input", "author", "needs_input"]],
  ["시간 초과", "author", { author: async () => ({ kind: "timed_out" }) }, ["failed", "author", "timed_out"]],
  ["토큰 상한", "author", { author: async () => ({ kind: "failed", reason: "token_limit" }) }, ["failed", "author", "token_limit"]],
  ["세지 못한 토큰", "author", { author: async () => ({ kind: "failed", reason: "usage_unknown" }) }, ["failed", "author", "usage_unknown"]],
];
const DIRTY: readonly [string, Partial<Record<"leftover" | "clear", () => Promise<never>>>, string, string][] = [
  ["남은 프로세스", { leftover: async () => 1 as never }, "processes", "author_running"],
  ["세지 못한 프로세스", { leftover: async () => null as never }, "processes", "author_unknown"],
  ["지우지 못한 파일", { clear: async () => 1 as never }, "output", "work_not_cleared"],
  ["읽지 못한 볼륨", { clear: () => Promise.reject(new Error("x")) }, "output", "work_not_cleared"],
];
test.each(PATHS.flatMap(([path, last, change, end]) => DIRTY.map(([name, broken, stage, reason]) => [path, name, last, change, end, broken, stage, reason] as const)))(
  "끝의 정리(%s, %s): 통과와 되묻기는 실패로 바뀌고, 이미 실패한 끝은 까닭을 지키며 정리 실패를 덧붙인다",
  async (_, __, last, change, before, broken, stage, reason) => {
    let over = false;
    const step = change[last] ?? (async () => verdict());
    const { result, end, saved, left } = await go({
      ...change,
      [last]: async (...args: never[]) => ((over = true), (step as (...all: never[]) => unknown)(...args)),
      leftover: async () => (over && broken.leftover !== undefined ? broken.leftover() : 0),
      clear: async (root) => (over && broken.clear !== undefined ? broken.clear() : STEPS.clear(root)),
    });
    const failed = before[0] === "failed";
    expect([end, saved, left]).toEqual([failed ? before : ["failed", stage, reason], null, ["state"]]);
    expect([itemsOf(result, "cleanup"), itemsOf(result, "model")]).toEqual([failed ? [reason] : [], []]);
    // 본체가 받는 답에는 두 칸이 나란히 간다. 치우지 못했다는 cleanup 옆에서 why가 남은 것이 없다고 하면 거짓이다.
    const why = { token_limit: STOPPED_WHY, usage_unknown: UNCOUNTED_WHY }[before[2]!];
    const { details } = authorChange(result, "run", null, { read: () => ({ status: "unknown" }) as never }) as { details: Record<string, string> };
    expect(details).toEqual(failed ? ({ why, cleanup: reason } as never) : {});
    expect(details.why ?? "").not.toMatch(/남지|남은|비웠|지웠|버렸/);
  },
  10_000,
);

test.each(PATHS)("끝의 정리(%s): 잠깐 남은 자식은 기다렸다가 비우고, 묶음은 비운 것을 확인한 뒤에만 쓴다", async (_, last, change, before) => {
  let looks: number | null = null;
  const step = change[last] ?? (async () => verdict());
  const { end, left, calls } = await go({
    ...change,
    [last]: async (...args: never[]) => ((looks = 0), (step as (...all: never[]) => unknown)(...args)),
    leftover: async () => (looks !== null && ++looks <= 3 ? 1 : 0),
  });
  expect<unknown[]>([end.filter((part) => part !== undefined), left]).toEqual([before, []]);
  const saves = before[0] === "completed" && last === "verify";
  expect(calls.slice(saves ? -3 : -2)).toEqual(["leftover", "clear", ...(saves ? (["save"] as const) : [])]);
});

test("작업 볼륨: 링크이거나 링크를 지나면 비우기 전에 거절하고, 링크가 가리키는 폴더를 건드리지 않는다", async () => {
  const [real, links] = [fresh(), fresh()];
  mkdirSync(join(real, "inner"));
  for (const path of ["keep", "inner/keep"]) writeFileSync(join(real, path), "keep");
  symlinkSync(real, join(links, "work"));
  for (const workRoot of [join(links, "work"), join(links, "work/inner")]) {
    const { end, calls } = await go({}, { workRoot });
    expect([end, calls]).toEqual([["failed", "source", "work_root_invalid"], []]);
  }
  expect([readdirSync(real).sort(), readdirSync(join(real, "inner"))]).toEqual([["inner", "keep"], ["keep"]]);
});

test("부탁: 표에 없는 저장소와 틀린 꼴, 구독이 아닌 자격은 아무 단계도 부르지 않고 끝난다", async () => {
  const cases: [string, Partial<RoleOptions>, string][] = [
    ...["ukyi-app/homelab-bot", "ukyi-app/olive", "ukyi-app/homelab-app-template", "ukyi-app/homelab-bot-ops", "ukyi-app/homelab", "UKYI-APP/homelab-smoke", "ukyi-app/homelab-smoke/", "constructor"].map(
      (repository): [string, Partial<RoleOptions>, string] => [repository, { input: bytesOf({ ...REQUEST, repository }) }, "repository_refused"],
    ),
    ["JSON이 아님", { input: Buffer.from("고쳐 줘") }, "request_invalid"],
    ["빈 입력", { input: new Uint8Array() }, "request_invalid"],
    ["빈 부탁", { input: bytesOf({ ...REQUEST, request: " \n" }) }, "request_invalid"],
    ["모르는 칸", { input: bytesOf({ ...REQUEST, command: "true" }) }, "request_invalid"],
    ["빠진 칸", { input: bytesOf({ ...REQUEST, request: undefined }) }, "request_invalid"],
    ["글이 아닌 부탁", { input: bytesOf({ ...REQUEST, request: 5 }) }, "request_invalid"],
    ["객체가 아님", { input: bytesOf([REQUEST]) }, "request_invalid"],
    ["다른 판", { input: bytesOf({ ...REQUEST, format: "olive-author-request/v2" }) }, "request_invalid"],
    ["가지 이름", { input: bytesOf({ ...REQUEST, base_commit: "main" }) }, "request_invalid"],
    ["긴 부탁", { input: bytesOf({ ...REQUEST, request: "a".repeat(16_384) }) }, "request_invalid"],
    ["API 키 방식", { auth: { method: "api_key", token: TOKEN } }, "auth_not_subscription"],
    ["구독이라고 적은 API 키", { auth: { method: "subscription", token: "sk-ant-api03-FAKE-FAKE-FAKE" } }, "auth_not_subscription"],
  ];
  for (const [name, over, reason] of cases) {
    const { end, calls, saved } = await go({}, over);
    expect([name, end, calls.length, saved]).toEqual([name, ["failed", "request", reason], 0, null]);
  }
});

test("취소: 검증이 끝난 뒤에 온 취소도 묶음 파일을 남기지 않는다", async () => {
  const stop = new AbortController();
  const { end, saved } = await go({ verify: async () => (stop.abort(), verdict()) }, { signal: stop.signal });
  expect([end, saved]).toEqual([["failed", "output", "cancelled"], null]);
});

test("취소: 묶음 파일을 쓰는 도중에 온 취소는 쓴 파일을 지우고, 이미 있던 파일은 그대로 둔다", async () => {
  for (const [name, old, reason] of [["새 파일", null, "cancelled"], ["이미 있던 파일", "old", "bundle_not_written"]] as const) {
    const stop = new AbortController();
    const bundleFile = join(fresh(), "bundle");
    if (old !== null) writeFileSync(bundleFile, old);
    let during: string | null = null;
    const { end, saved } = await go(
      {
        save: async (path, bytes) => {
          const writing = STEPS.save(path, bytes);
          // 쓰기가 이벤트 루프를 막으면 그동안 온 종료 신호는 처리기까지 오지 못하고, 뒤의 확인은 취소를 보지 못한다.
          during = Bun.peek.status(writing);
          stop.abort();
          await writing;
        },
      },
      { signal: stop.signal, bundleFile },
    );
    expect<unknown[]>([name, during, end, saved]).toEqual([name, "pending", ["failed", "output", reason], old]);
  }
});

test("묶음 파일: 그 자리에 이미 있는 파일이나 링크에는 쓰지 않고 그대로 둔다", async () => {
  const out = fresh();
  writeFileSync(join(out, "victim"), "victim");
  symlinkSync(join(out, "victim"), join(out, "bundle"));
  const { end } = await go({}, { bundleFile: join(out, "bundle") });
  expect([end, readdirSync(out).sort(), readFileSync(join(out, "bundle"), "utf8")]).toEqual([["failed", "output", "bundle_not_written"], ["bundle", "victim"], "victim"]);
});

test("작업 볼륨: 앞 실행이 남긴 것은 원본을 받기 전에 지운다", async () => {
  const options = optionsOf();
  mkdirSync(join(options.workRoot, "source"));
  writeFileSync(join(options.workRoot, "source/old"), "old");
  let seen: string[] | null = null;
  await runRole(options, fakes({ fetch: async () => ((seen = readdirSync(options.workRoot)), { ok: false, reason: "network", code: null }) }).steps);
  expect<unknown>(seen).toEqual([]);
});

test("뜻밖의 오류: 결과로 꾸미지 않고 그대로 던진다. 정리는 한 번 하고, 정리까지 실패해도 원래 오류가 나온다", async () => {
  const boom = new TypeError("boom");
  const reject = () => Promise.reject(boom);
  const prepare: Steps["prepare"] = async ({ folder }) => (mkdirSync(folder), { ok: true, leaves: [], tree: TREE });
  // 뒤 단계가 던지기 전까지는 0이다.
  let thrown = false;
  const verify = () => ((thrown = true), reject());
  const cases: [string, Partial<Steps>, string[]][] = [
    ["받기", { fetch: reject }, []],
    ["검증", { verify }, []],
    ["검증, 남은 프로세스", { verify, leftover: async () => (thrown ? 1 : 0) }, ["source", "state"]],
    ["검증, 던지는 계수", { verify, leftover: async () => (thrown ? Promise.reject(new Error("other")) : 0) }, ["source", "state"]],
    ["검증, 던지는 비우기", { verify, clear: async () => (thrown ? Promise.reject(new Error("other")) : 0) }, ["source", "state"]],
  ];
  for (const [name, change, left] of cases) {
    thrown = false;
    const options = optionsOf();
    const { steps, calls } = fakes({ prepare, ...change });
    const error = await runRole(options, steps).catch((caught: unknown) => caught);
    expect([name, error === boom, readdirSync(options.workRoot).sort(), existsSync(options.bundleFile)]).toEqual([name, true, left, false]);
    expect([name, calls.filter((call) => call === "clear").length]).toEqual([name, left.length > 0 && !name.endsWith("비우기") ? 1 : 2]);
  }
  // 원본을 푼 뒤 상태 폴더를 만들지 못한 경우.
  const options = optionsOf();
  const blocked: Steps["prepare"] = async ({ folder }) => (mkdirSync(folder), mkdirSync(join(options.workRoot, "state")), { ok: true, leaves: [], tree: TREE });
  await expect(runRole(options, fakes({ prepare: blocked }).steps)).rejects.toMatchObject({ code: "EEXIST" });
  expect(readdirSync(options.workRoot)).toEqual([]);
}, 20_000);

test("PR의 제목과 본문: 어떤 요약이든 묶음의 규칙을 지나고, 확인할 것과 위험이 본문에 있다", () => {
  const output = { ...OUTPUT, status: "completed" as const };
  const long = "가".repeat(200);
  // 글자 하나가 UTF-16 두 단위다. 받을 수 있는 가장 긴 출력이면 본문의 상한을 넘는다.
  const notes = Array.from({ length: 50 }, () => ({ text: "😀".repeat(5_000), path: "😀".repeat(5_000), line: 0 }));
  const worst = parseOutput({ ...output, checks: notes, risks: notes })!;
  for (const summary of ["", " \n\n", "제목", "제목\r\n본문\u0000\u001b[31m", `${long}\n끝`, "\ud800", "😀".repeat(1500), "제목\u2028\u202e"]) {
    const { title, body } = publication({ ...worst, summary });
    const built = buildBundle({ repository: 1, base_commit: COMMIT, base: [], title, body, changes: [{ path: "a", file: { mode: "100644", content: Buffer.from("a") } }] }, []);
    expect([summary.slice(0, 5), built.ok || built.reason]).toEqual([summary.slice(0, 5), true]);
    // 본문이 상한에서 잘려도 남는다.
    expect([summary.slice(0, 5), body.startsWith(`${REVIEW_NOTICE}\n\n`)]).toEqual([summary.slice(0, 5), true]);
  }
  // 걸리면 모든 변경의 게시가 막힌다.
  expect([scanText(REVIEW_NOTICE).verdict, publicRisk(REVIEW_NOTICE)]).toEqual(["clean", null]);
  expect(publication({ ...output, summary: "인사말을 고친다\n\n까닭" })).toEqual({ title: "인사말을 고친다", body: `${REVIEW_NOTICE}\n\n까닭\n\n## 확인할 것\n\n- 기본값은 3으로 봤다 (src/a.ts:3)` });
  expect(publication({ ...output, summary: long, checks: [] }).body).toBe(`${REVIEW_NOTICE}\n\n${long}`);
  expect(publication({ ...output, summary: "제목뿐", checks: [] }).body).toBe(REVIEW_NOTICE);
});

test("결과: 항목이 가장 많고 길어도 계약의 상한 안이다", () => {
  const result = resultOf({ outcome: "needs_input", stage: "author", reason: "needs_input", path: "p/".repeat(2_000), code: "x", words: Array.from({ length: 5 }, () => "가".repeat(1_500)), skipped: { sandbox_traces: Array.from({ length: 40 }, () => "가".repeat(40)), empty_folders: 9 }, receipt: Buffer.from(canonicalJson(RECEIPT)), logWithheld: true }, [TOKEN]);
  expect(parseResult(JSON.parse(JSON.stringify(result)), "result")).toEqual(result);
  expect(receiptIn({ ...result, items: result.items.filter(({ text }) => !text.startsWith("receipt 1/")) })).toBeNull();
});

// ---- 끝에서 끝까지 ----

test("끝에서 끝까지: 부탁에서 고친 파일, 묶음, 맞는 영수증까지 가고, 자격은 결과에도 묶음에도 검증 명령의 환경에도 없다", async () => {
  const pki = makePki("test-ca");
  const { keyPem: key, pem: cert } = pki.supervisor({ dns: ["codeload.github.com"] });
  const archive = gz([...START, file("README.md", "hello\n"), folder("src"), file("src/x.ts", "x\n")]);
  const asked: string[] = [];
  const origin = tls.createServer({ key, cert }, (socket) => socket.on("error", () => {}).once("data", (head) => {
    asked.push(head.toString("latin1").split("\r\n")[0]!);
    socket.write(`HTTP/1.1 200 OK\r\nContent-Length: ${archive.length}\r\n\r\n`);
    socket.write(archive);
  }));
  const portOf = (server: net.Server) => (server.address() as net.AddressInfo).port;
  const proxy = net.createServer((client) => client.on("error", () => {}).once("data", (head) => {
    if (!head.toString("latin1").startsWith("CONNECT codeload.github.com:443 ")) return client.destroy();
    const upstream = net.connect(portOf(origin), "127.0.0.1", () => (client.write("HTTP/1.1 200 OK\r\n\r\n"), client.pipe(upstream).pipe(client)));
    upstream.on("error", () => client.destroy());
  }));
  for (const server of [origin, proxy]) await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));

  const image = fresh();
  mkdirSync(join(image, "usr/bin"), { recursive: true });
  for (const tool of ["bwrap", "socat", "git", "bash"]) program(join(image, "usr/bin", tool), "exit 0");
  const [script, notes, claudeBin] = [join(image, "script.json"), join(image, "notes.json"), join(image, "claude")];
  const call = calls(SESSION, "StructuredOutput");
  const modelUsage = { main: { inputTokens: 101, cacheCreationInputTokens: 7, cacheReadInputTokens: 80, outputTokens: 12 } };
  const steps: Step[] = [{ line: init(SESSION) }, { write: "README.md", text: "hello 2\n" }, { write: "src/new.ts", text: "new\n" }, { line: { ...call, message: { ...call.message, id: "a" } } }, { line: resultLine(SESSION, { modelUsage }) }];
  writeFileSync(script, JSON.stringify(steps));
  program(claudeBin, `exec '${process.execPath}' '${join(import.meta.dir, "fake-claude.ts")}' '${script}' '${notes}' "$@"`);

  const box = fresh();
  program(join(box, "bwrap"), `cd "\${0%/*}"; /usr/bin/env > env; printf payload-start >&4; read -r answer <&4; exec 4>&-; echo '{ "exit-code": 0 }' >&3; exit 0`);
  writeFileSync(join(box, "tool"), "tool");
  const commands = commandTable([[HOMELAB_SMOKE, "smoke-test", { argv: [join(box, "tool"), "test"], cwd: ".", timeoutMs: 20_000, outputBytes: 1_000, scratchBytes: 4_194_304, env: {}, toolchain: { path: join(box, "tool"), sha256: sha256("tool") } }]]);
  const proc = join(box, "proc");
  // 컨테이너에서는 이 시험이 PID 1일 수 있다.
  for (const [pid, ppid] of process.pid === 1 ? [[1, 0]] : [[1, 0], [process.pid, 1]]) {
    mkdirSync(join(proc, String(pid)), { recursive: true });
    writeFileSync(join(proc, String(pid), "status"), `Name:\tx\nState:\tS (sleeping)\nPPid:\t${ppid}\nNSpid:\t${pid}\nThreads:\t1\n`);
    writeFileSync(join(proc, String(pid), "mountinfo"), "1 1 0:1 / /proc rw,relatime - proc proc rw\n");
  }
  symlinkSync(String(process.pid), join(proc, "self"));

  const base = [{ path: "README.md", text: "hello\n" }, { path: "src/x.ts", text: "x\n" }].map(({ path, text }) => ({ path, mode: "100644" as const, blob: new Bun.CryptoHasher("sha1").update(`blob ${text.length}\0${text}`).digest("hex") }));
  const options = optionsOf({ input: bytesOf({ ...REQUEST, base_tree: gitTreeSha(base) }), claudeBin, proxy: `http://127.0.0.1:${portOf(proxy)}` });
  try {
    const result = await runRole(options, {
      ...STEPS,
      fetch: (request, signal) => fetchArchive(request, signal, { ca: pki.ca.pem }),
      author: (author) => runAuthor({ ...author, root: image }),
      leftover: async () => 0,
      verify: (input, protect, signal) => verifyBundle(input, protect, signal, { commands, proc, sandbox: { bwrap: join(box, "bwrap"), drainMs: 200 } }),
    });
    expect(result).toMatchObject({ role: "code_author", outcome: "completed", refs: [] });
    expect(roleUsageOf(result)).toEqual({ used: 200, responses: 1, output: 12 });
    expect(asked).toEqual([`GET /ukyi-app/homelab-smoke/tar.gz/${COMMIT} HTTP/1.1`]);
    const bundle = readFileSync(options.bundleFile);
    const read = readBundle(bundle, [], HOMELAB_SMOKE);
    if (!read.ok) throw new Error(read.reason);
    expect(read.head.entries.map(({ path }) => path)).toEqual(["README.md", "src/new.ts"]);
    expect(read.head.body).toBe(`${REVIEW_NOTICE}\n\n## 확인할 것\n\n- 기본값은 3으로 봤다 (src/a.ts:3)`);
    expect([read.head.title, readReceipt(receiptIn(result)!, bundle, read.head, commands)]).toMatchObject(["고쳤다", { ok: true, receipt: { outcome: "passed" } }]);
    // 가짜 모델은 자격을 받았고 부탁을 읽었다. 그래서 아래의 "없다"가 뜻이 있다.
    const started = JSON.parse(readFileSync(notes, "utf8")) as Started;
    expect([started.env.CLAUDE_CODE_OAUTH_TOKEN, started.stdin.includes(REQUEST.request), started.argv.join(" ").includes(options.hidden[0]!)]).toEqual([TOKEN, true, true]);
    const env = readFileSync(join(box, "env"), "utf8");
    expect(env).toContain("PWD=");
    for (const text of [JSON.stringify(result), bundle.toString("latin1"), env]) expect(text).not.toContain(TOKEN);
    expect(readdirSync(options.workRoot)).toEqual([]);
  } finally {
    for (const server of [origin, proxy]) server.close();
  }
}, 30_000);

// ---- 토큰 상한 ----

// 작성 단계만 실제 코드이고 Claude Code는 가짜다. 응답 셋이 입력을 60씩 쓰고, 셋째가 출력 도구를 부른다. 상한 없이 끝까지 가면 결과 줄까지 온다.
async function spending(over: Partial<RoleOptions>, last: Step[] = []) {
  const image = fresh();
  mkdirSync(join(image, "usr/bin"), { recursive: true });
  for (const tool of ["bwrap", "socat", "git", "bash"]) program(join(image, "usr/bin", tool), "exit 0");
  const [script, notes, claudeBin] = [join(image, "script.json"), join(image, "notes.json"), join(image, "claude")];
  const spent = (id: string, name: string): Step => ({ line: assistant(SESSION, { id, usage: { input_tokens: 10, cache_creation_input_tokens: 20, cache_read_input_tokens: 30, output_tokens: 1 }, content: [{ type: "tool_use", id, name, input: {} }] }) });
  const modelUsage = { main: { inputTokens: 30, cacheCreationInputTokens: 60, cacheReadInputTokens: 90, outputTokens: 12 } };
  const steps: Step[] = [{ line: init(SESSION) }, spent("a", "Read"), { write: "half.txt", text: "고치던 것\n" }, spent("b", "Bash"), ...last, spent("c", "StructuredOutput"), { line: resultLine(SESSION, { modelUsage }) }];
  writeFileSync(script, JSON.stringify(steps));
  program(claudeBin, `exec '${process.execPath}' '${join(import.meta.dir, "fake-claude.ts")}' '${script}' '${notes}' "$@"`);
  const began = Date.now();
  let wrote = false;
  const ran = await go({
    prepare: async ({ folder }) => (mkdirSync(folder), { ok: true, leaves: [], tree: TREE }),
    author: async (author) => {
      const end = await runAuthor({ ...author, root: image });
      wrote = existsSync(join(author.workspace, "half.txt"));
      return end;
    },
  }, { claudeBin, ...over });
  return { ...ran, wrote, ms: Date.now() - began, settings: (JSON.parse(readFileSync(notes, "utf8")) as Started).argv.at(-1)! };
}

test("토큰 상한: 넘으면 묶음 없이 멈추고, 까닭의 한 줄과 센 수를 싣고, 고치던 것이 있던 작업 볼륨을 비운다", async () => {
  const { result, end, work, saved, left, wrote, ms } = await spending({ stopTokens: 100 }, [{ hang: "polite" }]);
  expect([end, work, saved, left, wrote]).toEqual([["failed", "author", "token_limit"], upTo("author"), null, [], true]);
  // 멈추지 않으면 가짜가 30분을 버틴다.
  expect(ms).toBeLessThan(10_000);
  expect(JSON.stringify(result)).toBe(
    `{"role":"code_author","outcome":"failed","summary":"author 단계에서 멈췄다(token_limit). 변경 묶음을 내지 않았다.","items":[{"kind":"finding","text":"stage: author"},{"kind":"finding","text":"reason: token_limit"},{"kind":"finding","text":"why: ${STOPPED_WHY}"},{"kind":"finding","text":"역할 사용량: 120 2 -"},{"kind":"finding","text":"역할 입력 셈: 120"}],"refs":[]}`,
  );
  // 답에 옮겨도 가려지거나 막히지 않고, 상한의 숫자가 없다.
  expect([scanText(STOPPED_WHY).verdict, publicRisk(STOPPED_WHY), /\d/.test(STOPPED_WHY)]).toEqual(["clean", null, false]);
}, 20_000);

test("토큰 상한이 없으면 결과가 바이트까지 그대로이고, 있으면 끝까지 간 실행에 센 수 한 줄만 더해진다", async () => {
  const { result, end, settings } = await spending({});
  expect<unknown>(end).toEqual(["completed", "output", undefined]);
  const plain = JSON.stringify(result);
  expect(plain).toEndWith(`{"kind":"finding","text":"empty_folders: 2"},{"kind":"finding","text":"역할 사용량: 192 3 12"}],"refs":[]}`);
  // 넘었지만 출력 도구를 부른 응답이다.
  const capped = await spending({ stopTokens: 120 });
  expect(JSON.stringify(capped.result)).toBe(plain.replace(`],"refs":[]}`, `,{"kind":"finding","text":"역할 입력 셈: 180"}],"refs":[]}`));
  expect([capped.saved, JSON.parse(settings).includeGitInstructions]).toEqual([BUNDLE.toString(), undefined]);
  // 스위치가 작성 단계를 지나 Claude Code의 설정까지 간다.
  expect(JSON.parse((await spending({ gitNotes: false })).settings)).toMatchObject({ includeGitInstructions: false, attribution: { commit: "", pr: "" } });
}, 20_000);

test("토큰을 셀 수 없어 멈춘 것과 상한에 닿은 것만 까닭의 한 줄을 싣는다", async () => {
  const why = async (reason: "usage_unknown" | "token_limit" | "output_limit" | "usage_credits") => itemsOf((await go({ author: async () => ({ kind: "failed", reason }) })).result, "why");
  expect(await why("token_limit")).toEqual([STOPPED_WHY]);
  expect(await why("usage_unknown")).toEqual([UNCOUNTED_WHY]);
  expect([await why("output_limit"), await why("usage_credits")]).toEqual([[], []]);
});

// ---- 진입점 ----

const ENV = { OLIVE_AUTHOR_AUTH: "subscription", OLIVE_MODEL_RELAY_URL: "http://203.0.113.7:8080", CLAUDE_CODE_OAUTH_TOKEN: TOKEN, HTTPS_PROXY: "http://203.0.113.9:3128" };
const ARGS = ["/absent/claude", "/absent/work", "/absent/link"];
async function enter(env: Record<string, string | undefined> = {}, args: readonly string[] = ARGS, input: Uint8Array = bytesOf({ ...REQUEST, repository: "ukyi-app/olive" })) {
  const given = Object.fromEntries(Object.entries({ ...ENV, ...env }).filter((entry): entry is [string, string] => entry[1] !== undefined));
  const child = Bun.spawn([process.execPath, join(repo, "src/main/author.ts"), ...args], { env: given, stdin: input, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(stdout + stderr).not.toContain(TOKEN);
  return { stdout, stderr, code };
}

test("진입점: 틀린 부탁에도 계약의 결과 하나를 표준 출력에 내고 0으로 끝난다", async () => {
  const { stdout, stderr, code } = await enter();
  expect([code, stderr]).toEqual([0, ""]);
  for (const env of [{ OLIVE_AUTHOR_STOP_TOKENS: "", OLIVE_AUTHOR_GIT_NOTES: "" }, { OLIVE_AUTHOR_STOP_TOKENS: "1", OLIVE_AUTHOR_GIT_NOTES: "off" }]) expect(await enter(env)).toEqual({ stdout, stderr, code });
  const result = parseResult(JSON.parse(stdout), "result");
  expect(itemsOf(result, "reason")).toEqual(["repository_refused"]);
});

test("진입점: 인자나 환경이 틀리면 130으로 끝나고, 까닭에 값이 없다", async () => {
  const cases: [Record<string, string | undefined>, readonly string[] | undefined, string][] = [
    [{}, ARGS.slice(1), "인자가 틀렸다"],
    [{}, [...ARGS, "/x"], "인자가 틀렸다"],
    [{}, ["claude", ...ARGS.slice(1)], "인자가 틀렸다"],
    [{ OLIVE_AUTHOR_AUTH: undefined }, undefined, "환경 OLIVE_AUTHOR_AUTH이(가) 없거나 틀렸다"],
    [{ OLIVE_AUTHOR_AUTH: "api_key" }, undefined, "환경 OLIVE_AUTHOR_AUTH이(가) 없거나 틀렸다"],
    [{ OLIVE_MODEL_RELAY_URL: "https://example.org" }, undefined, "환경 OLIVE_MODEL_RELAY_URL이(가) 없거나 틀렸다"],
    [{ CLAUDE_CODE_OAUTH_TOKEN: "" }, undefined, "환경 CLAUDE_CODE_OAUTH_TOKEN이(가) 없다"],
    [{ HTTPS_PROXY: undefined }, undefined, "환경 HTTPS_PROXY이(가) 없거나 틀렸다"],
    [{ NO_PROXY: "" }, undefined, "환경 NO_PROXY가 있다"],
    [{ no_proxy: "github.com" }, undefined, "환경 NO_PROXY가 있다"],
    [{ OLIVE_AUTHOR_STOP_TOKENS: "0" }, undefined, "환경 OLIVE_AUTHOR_STOP_TOKENS이(가) 틀렸다"],
    [{ OLIVE_AUTHOR_STOP_TOKENS: "1e5" }, undefined, "환경 OLIVE_AUTHOR_STOP_TOKENS이(가) 틀렸다"],
    [{ OLIVE_AUTHOR_GIT_NOTES: "false" }, undefined, "환경 OLIVE_AUTHOR_GIT_NOTES이(가) 틀렸다"],
  ];
  const ends = await Promise.all(cases.map(([env, args]) => enter(env, args)));
  expect(ends).toEqual(cases.map(([, , reason]) => ({ stdout: "", stderr: `olive author: ${reason}\n`, code: 130 })));
}, 20_000);

test("진입점: 표준 입력을 기다리는 동안 끝내라는 신호가 오면 입력이 닫히지 않아도 143으로 끝난다", async () => {
  const child = Bun.spawn([process.execPath, join(repo, "src/main/author.ts"), ...ARGS], { env: ENV, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  try {
    child.stdin.write("{");
    await child.stdin.flush();
    // 처리기가 걸리기 전에 보낸 신호는 프로그램이 아니라 커널이 끝낸다.
    const caught = () => BigInt(`0x${/^SigCgt:\s*(\w+)$/m.exec(readFileSync(`/proc/${child.pid}/status`, "utf8"))![1]}`) & (1n << 14n);
    for (let wait = 0; caught() === 0n && wait < 500; wait++) await Bun.sleep(10);
    child.kill("SIGTERM");
    expect(await Promise.race([child.exited, Bun.sleep(3_000).then(() => "still running")])).toBe(143);
    expect([await new Response(child.stdout).text(), await new Response(child.stderr).text()]).toEqual(["", "olive author: 끝내라는 신호를 받았다\n"]);
  } finally {
    child.stdin.end();
    await child.exited;
  }
}, 20_000);

// ---- 문서 ----

test("author.md의 프로필 표: 표의 칸만으로 만든 프로필을 실행기가 받는다", async () => {
  const values: Record<string, unknown> = {
    role: "code_author", revision: "author-r1", program: "/opt/olive/olive-author", argv: ["/opt/claude/claude", "/work", "/olive/link"], cwd: "/tmp",
    // homelab은 끈 스위치도 빈 글로 싣는다.
    env: { OLIVE_AUTHOR_AUTH: "subscription", OLIVE_AUTHOR_STOP_TOKENS: "", OLIVE_AUTHOR_GIT_NOTES: "on" }, credentialEnv: "CLAUDE_CODE_OAUTH_TOKEN", stdin: "brief", artifact: "bytes",
  };
  const table = (await readText("src/author/author.md")).split("| 프로필의 칸 | 값 |")[1]!.split("\n\n")[0]!;
  const names = [...table.matchAll(/^\| `(\w+)` \|/gm)].map((match) => match[1]!);
  expect(parseProfile(JSON.stringify(Object.fromEntries(names.map((name) => [name, values[name]]))))).toEqual(values as never);
});
