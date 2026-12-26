// 역할 프로그램의 차례(src/author/run.ts)와 진입점(src/main/author.ts): 앞 단계가 실패하면 뒤 단계를 부르지 않고, 묶음 파일은 통과한 때만 생기고, 자격은 어디에도 나오지 않는다.
// 끝에서 끝까지의 사례는 프록시, GitHub, Claude Code, bwrap, /proc이 가짜이고 나머지는 실제 코드다. 실제 bwrap과 Claude Code는 이미지로 따로 잰다(author.md).
import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as tls from "node:tls";
import type { ArchiveFile } from "../../src/author/archive.ts";
import { buildBundle, readBundle } from "../../src/author/bundle.ts";
import { runAuthor } from "../../src/author/claude.ts";
import { parseOutput } from "../../src/author/claude-stream.ts";
import { commandTable, HOMELAB_SMOKE } from "../../src/author/commands.ts";
import { fetchArchive } from "../../src/author/fetch.ts";
import { gitTreeSha } from "../../src/author/git-object.ts";
import { publication } from "../../src/author/prompt.ts";
import { receiptIn, resultOf } from "../../src/author/result.ts";
import { REQUEST_FORMAT, type RoleOptions, runRole, type Steps, STEPS } from "../../src/author/run.ts";
import { readReceipt, verifyBundle } from "../../src/author/verify.ts";
import { canonicalJson, type Result } from "../../src/contract/v1/index.ts";
import { parseResult } from "../../src/contract/v1/result.ts";
import { root as repo } from "../files.ts";
import { EMAIL, GITHUB_TOKEN } from "../secret-scan/plants.ts";
import { makePki } from "../transport/certs.ts";
import { SESSION, type Started, type Step } from "./fake-claude.ts";
import { init, OUTPUT, result as resultLine } from "./stream-events.ts";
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
    relayUrl: "http://203.0.113.7:8080", proxy: "http://127.0.0.1:1", signal: new AbortController().signal, ...change,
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
const REJECTED = { path: "src/a.ts", code: "EIO" } as const;
test.each<[string, Partial<Steps>, Stage | null, string, string]>([
  ["비우지 못한 작업 볼륨", { clear: async () => 1 }, null, "source", "work_not_cleared"],
  ["읽지 못한 작업 볼륨", { clear: () => Promise.reject(new Error("x")) }, null, "source", "work_not_cleared"],
  ["받기", { fetch: async () => ({ ok: false, reason: "not_found", code: "404" }) }, "fetch", "source", "not_found"],
  ["압축본", { read: async () => ({ ok: false, reason: "checksum", path: null }) as never }, "read", "source", "checksum"],
  ["트리 불일치", { prepare: async () => ({ ok: false, reason: "tree_mismatch", code: null }) as never }, "prepare", "source", "tree_mismatch"],
  ["뜨지 않은 모델", { author: async () => ({ kind: "not_started", reason: "sandbox_unusable" }) }, "author", "author", "sandbox_unusable"],
  ["사용 한도", { author: async () => ({ kind: "limited", cause: "rate_limit", resetsAt: 1_800_000_000 }) as never }, "author", "author", "rate_limit"],
  ["로그인", { author: async () => ({ kind: "login_failed" }) as never }, "author", "author", "login_failed"],
  ["거절", { author: async () => ({ kind: "refused" }) as never }, "author", "author", "refused"],
  ["첫 줄이 다름", { author: async () => ({ kind: "mismatch", what: "model" }) as never }, "author", "author", "mismatch_model"],
  ["모델의 실패", { author: async () => ({ kind: "failed", reason: "output_limit" }) as never }, "author", "author", "output_limit"],
  ["시간", { author: async () => ({ kind: "timed_out" }) }, "author", "author", "timed_out"],
  ["취소", { author: async () => ({ kind: "cancelled" }) }, "author", "author", "cancelled"],
  ["못 함", { author: finished({ status: "cannot_complete" }) }, "author", "author", "cannot_complete"],
  ["남은 자식", { leftover: async () => 1 }, "author", "processes", "author_running"],
  ["세지 못한 자식", { leftover: async () => null }, "author", "processes", "author_unknown"],
  ["수집", { collect: async () => ({ state: "rejected", reason: "symlink", ...REJECTED }) as never }, "collect", "collect", "symlink"],
  ["비밀", { verify: async () => ({ state: "rejected", reason: "secret_in_bundle", path: null, code: "github_token" }) as never }, "verify", "verify", "secret_in_bundle"],
  ["돌지 않은 검증", { verify: async () => ({ state: "not_run", reason: "sandbox_unavailable", path: null, code: null }) as never }, "verify", "verify", "sandbox_unavailable"],
  ["실패한 시험", { verify: async () => verdict({ outcome: "failed", exit_code: 1 }) }, "verify", "verify", "command_failed"],
  ["시간을 넘긴 시험", { verify: async () => verdict({ outcome: "timed_out", exit_code: null }) }, "verify", "verify", "command_timed_out"],
  ["쓰지 못한 파일", { save: (path) => { writeFileSync(path, "half"); throw Object.assign(new Error("x"), { code: "ENOSPC" }); } }, "save", "output", "bundle_not_written"],
])("실패(%s): 뒤 단계를 부르지 않고 묶음 파일이 없다", async (_, change, last, stage, reason) => {
  const { end, work, saved, left } = await go(change);
  // 남은 프로세스가 쓰고 있을 수 있는 볼륨은 비우지 않는다.
  expect([end, work, saved, left]).toEqual([["failed", stage, reason], last === null ? [] : upTo(last), null, stage === "processes" ? ["state"] : []]);
}, 10_000);

test("실패의 자리: 경로, 코드, 영수증, 뺀 로그를 적고, 비밀로 보이는 경로는 적지 않는다", async () => {
  const collected = await go({ collect: async () => ({ state: "rejected", reason: "symlink", ...REJECTED }) as never });
  expect([itemsOf(collected.result, "path"), itemsOf(collected.result, "code")]).toEqual([["src/a.ts"], ["EIO"]]);
  for (const path of [`x/${GITHUB_TOKEN}`, `x/${TOKEN}`, `x/${EMAIL}`]) expect(itemsOf((await go({ collect: async () => ({ state: "rejected", reason: "symlink", path, code: null }) as never })).result, "path")).toEqual(["withheld"]);
  const failed = await go({ verify: async () => verdict({ outcome: "failed", exit_code: 1 }, null) });
  expect([itemsOf(failed.result, "log"), itemsOf(failed.result, "code"), receiptIn(failed.result) === null]).toEqual([["withheld"], ["1"], false]);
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

test("남은 자식: 잠깐 남았다가 끝나면 기다렸다가 잇는다", async () => {
  let looks = 0;
  expect<unknown>((await go({ leftover: async () => (++looks <= 3 ? 1 : 0) })).end).toEqual(["completed", "output", undefined]);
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

test("뜻밖의 오류는 결과로 꾸미지 않고 던지고, 묶음 파일이 없다", async () => {
  const options = optionsOf();
  await expect(runRole(options, fakes({ verify: () => Promise.reject(new TypeError("x")) }).steps)).rejects.toThrow(TypeError);
  expect(existsSync(options.bundleFile)).toBe(false);
});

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
  }
  expect(publication({ ...output, summary: "인사말을 고친다\n\n까닭" })).toEqual({ title: "인사말을 고친다", body: "까닭\n\n## 확인할 것\n\n- 기본값은 3으로 봤다 (src/a.ts:3)" });
  expect(publication({ ...output, summary: long, checks: [] }).body).toBe(long);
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
  const steps: Step[] = [{ line: init(SESSION) }, { write: "README.md", text: "hello 2\n" }, { write: "src/new.ts", text: "new\n" }, { line: resultLine(SESSION) }];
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
    expect(asked).toEqual([`GET /ukyi-app/homelab-smoke/tar.gz/${COMMIT} HTTP/1.1`]);
    const bundle = readFileSync(options.bundleFile);
    const read = readBundle(bundle, [], HOMELAB_SMOKE);
    if (!read.ok) throw new Error(read.reason);
    expect(read.head.entries.map(({ path }) => path)).toEqual(["README.md", "src/new.ts"]);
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
  ];
  const ends = await Promise.all(cases.map(([env, args]) => enter(env, args)));
  expect(ends).toEqual(cases.map(([, , reason]) => ({ stdout: "", stderr: `olive author: ${reason}\n`, code: 130 })));
}, 20_000);
