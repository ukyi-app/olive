import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { attemptOf, REVIEW_LIMITS, type ReviewEnd, type ReviewOptions, runReview } from "../../src/reviewer/codex.ts";
import { CODEX_ARGV, CODEX_VERSION, REVIEW_MODEL } from "../../src/reviewer/codex-config.ts";
import { list, readText } from "../files.ts";
import { FAKE_SIGNATURE, fakeToken } from "./codex-support.ts";

const made: string[] = [];
const folder = () => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "codex-run-")));
  made.push(path);
  return path;
};
afterEach(() => {
  for (const path of made.splice(0)) rmSync(path, { recursive: true, force: true });
});

const TOKEN = fakeToken();
const ANSWER = '{"verdict":"pass"}';
const stream = (text: string) => [
  { type: "thread.started", thread_id: "t" },
  { type: "turn.started" },
  { type: "item.completed", item: { id: "item_0", type: "agent_message", text, phase: "final_answer" } },
  { type: "turn.completed", usage: {} },
];
const lines = (events: readonly object[]) => events.map((event) => `${JSON.stringify(event)}\n`).join("");

interface Fake {
  readonly version?: string;
  readonly versionHangs?: boolean;
  readonly out?: string;
  readonly code?: number;
  // 낸 뒤에 끝나지 않는다. SIGTERM을 무시하면 stubborn이다.
  readonly hang?: "polite" | "stubborn";
  readonly locks?: boolean;
}
// 진짜처럼 --version에 답하고, 받은 것을 적고, 정한 줄을 내는 가짜 실행 파일. PATH가 비어 있으므로 해석기를 전체 경로로 적는다.
function fakeCodex(plan: Fake): { bin: string; dir: string; ran: () => any } {
  const dir = folder();
  const bin = join(dir, "codex");
  writeFileSync(bin, `#!${process.execPath}
const { chmodSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } = require("node:fs");
const plan = ${JSON.stringify(plan)};
const dir = ${JSON.stringify(dir)};
if (process.argv[2] === "--version") {
  writeFileSync(dir + "/asked", "");
  if (plan.versionHangs) await Bun.sleep(60_000);
  console.log(plan.version ?? "codex-cli ${CODEX_VERSION}");
  process.exit(0);
}
if (plan.hang === "stubborn") process.on("SIGTERM", () => {});
const home = process.env.CODEX_HOME;
const files = Object.fromEntries(readdirSync(home).map((name) => [name, { mode: statSync(home + "/" + name).mode & 0o777, text: statSync(home + "/" + name).isFile() ? readFileSync(home + "/" + name, "utf8") : "" }]));
const stdin = await Bun.stdin.text();
writeFileSync(home + "/logs.sqlite", "x");
if (plan.locks) { mkdirSync(home + "/locked"); writeFileSync(home + "/locked/file", "x"); chmodSync(home + "/locked", 0o500); }
writeFileSync(dir + "/ran.json", JSON.stringify({ argv: process.argv.slice(2), env: { ...process.env }, cwd: process.cwd(), cwdFiles: readdirSync("."), files, stdin, pid: process.pid }));
await Bun.write(Bun.stdout, plan.out ?? "");
if (plan.hang) await Bun.sleep(60_000);
process.exit(plan.code ?? 0);
`);
  chmodSync(bin, 0o755);
  return { bin, dir, ran: () => (existsSync(join(dir, "ran.json")) ? JSON.parse(readFileSync(join(dir, "ran.json"), "utf8")) : null) };
}

const options = (bin: string, more: Partial<ReviewOptions> = {}): ReviewOptions => ({
  codexBin: bin,
  material: new TextEncoder().encode("자료\n둘째 줄"),
  stateDir: folder(),
  auth: { method: "subscription", token: TOKEN },
  relayUrl: "http://127.0.0.1:8080",
  limits: { ...REVIEW_LIMITS, totalMs: 20_000, graceMs: 200 },
  signal: new AbortController().signal,
  root: folder(),
  ...more,
});
async function until(done: () => boolean): Promise<void> {
  for (const end = Date.now() + 10_000; !done(); await Bun.sleep(5)) if (Date.now() > end) throw new Error("기다리던 일이 오지 않았다");
}
const failed = (reason: string) => ({ kind: "failed", reason }) as ReviewEnd;
const notStarted = (reason: string) => ({ kind: "not_started", reason }) as ReviewEnd;

test("reviewer Codex: 자료를 표준 입력으로 주고 마지막 답의 바이트와 판과 모델을 돌려준다", async () => {
  const fake = fakeCodex({ out: lines(stream(ANSWER)) });
  const given = options(fake.bin);
  const run = await runReview(given);
  const answer = new TextEncoder().encode(ANSWER);
  expect(run).toEqual({ end: { kind: "finished", answer }, attempt: { state: "finished", result: answer }, reviewer: { tool: "codex", version: CODEX_VERSION, model: REVIEW_MODEL } });

  const ran = fake.ran();
  expect(ran.stdin).toBe("자료\n둘째 줄");
  expect(ran.argv).toEqual([...CODEX_ARGV]);
  expect(ran.argv).toEqual(expect.arrayContaining(["--ephemeral", "--ignore-rules", "--strict-config"]));
  expect([ran.cwd, ran.cwdFiles]).toEqual([join(given.stateDir, "work"), []]);
  const { stateDir } = given;
  expect(ran.env).toEqual({ HOME: join(stateDir, "home"), CODEX_HOME: join(stateDir, "codex"), TMPDIR: join(stateDir, "tmp"), LANG: "C.UTF-8", PATH: "/nonexistent", CODEX_EXEC_SERVER_URL: "none" });
  expect(Object.fromEntries(Object.entries(ran.files).map(([name, file]: [string, any]) => [name, file.mode]))).toEqual({ "auth.json": 0o600, "catalog.json": 0o600, "config.toml": 0o600 });
  // 자격은 자격 파일에만 있다.
  const elsewhere = JSON.stringify([ran.argv, ran.env, ran.stdin, ran.files["config.toml"], ran.files["catalog.json"]]);
  expect(ran.files["auth.json"].text).toContain(TOKEN);
  expect(elsewhere).not.toContain(FAKE_SIGNATURE);
  expect(readdirSync(stateDir)).toEqual([]);
});

test("reviewer Codex: 받을 수 없는 입력이면 띄우지 않고 까닭을 가른다", async () => {
  const fake = fakeCodex({ out: lines(stream(ANSWER)) });
  const managed = folder();
  mkdirSync(join(managed, "etc/codex"), { recursive: true });
  const used = folder();
  mkdirSync(join(used, "codex"));
  const aborted = AbortSignal.abort();
  const cases: readonly (readonly [Partial<ReviewOptions>, string, string])[] = [
    [{ auth: { method: "api_key", token: TOKEN } }, "auth_not_subscription", "credential_missing"],
    [{ auth: { method: "subscription", token: "x" } }, "credential_unusable", "credential_missing"],
    // 상한까지 돌면 그 전에 끝나는 토큰이다.
    [{ auth: { method: "subscription", token: fakeToken({ exp: Math.floor(Date.now() / 1000) + 10 }) } }, "credential_expired", "credential_missing"],
    [{ relayUrl: "https://chatgpt.com" }, "relay_invalid", "reviewer_failed"],
    [{ codexBin: "codex" }, "path_invalid", "reviewer_failed"],
    [{ stateDir: "/없는/폴더" }, "path_invalid", "reviewer_failed"],
    [{ material: new Uint8Array() }, "material_invalid", "reviewer_failed"],
    [{ material: new TextEncoder().encode(`키: ${TOKEN}`) }, "credential_exposed", "reviewer_failed"],
    [{ root: managed }, "image_unfit", "reviewer_failed"],
    [{ stateDir: used }, "state_dir_failed", "reviewer_failed"],
    [{ signal: aborted }, "cancelled", "cancelled"],
  ];
  for (const [more, reason, outer] of cases) {
    const run = await runReview(options(fake.bin, more));
    expect([reason, run.end, run.attempt]).toEqual([reason, notStarted(reason), { state: "failed", reason: outer } as never]);
  }
  expect(fake.ran()).toBeNull();
  // 앞 실행이 남긴 폴더는 지우지 않고, 이번에 만든 것만 지운다.
  expect(readdirSync(used)).toEqual(["codex"]);
});

test("reviewer Codex: 실행 파일의 판이 다르거나 없으면 자격을 쓰기 전에 멈춘다", async () => {
  const other = fakeCodex({ version: "codex-cli 0.179.0" });
  for (const bin of [other.bin, join(folder(), "없음")]) {
    const given = options(bin);
    expect((await runReview(given)).end).toEqual(notStarted("version_mismatch"));
    expect(readdirSync(given.stateDir)).toEqual([]);
  }
  expect(other.ran()).toBeNull();
});

test("reviewer Codex: 판을 묻는 동안 취소되면 리뷰를 띄우지 않는다", async () => {
  const fake = fakeCodex({ versionHangs: true });
  const abort = new AbortController();
  const running = runReview(options(fake.bin, { signal: abort.signal }));
  await until(() => existsSync(join(fake.dir, "asked")));
  abort.abort();
  expect((await running).end).toEqual(notStarted("cancelled"));
  expect(fake.ran()).toBeNull();
});

test("reviewer Codex: 도구의 흔적이 보이면 끝나기를 기다리지 않고 끝내고 답을 버린다", async () => {
  const [thread, turn, ...rest] = stream(ANSWER);
  const fake = fakeCodex({ out: lines([thread!, turn!, { type: "item.started", item: { id: "x", type: "tool_call", tool: "exec_command" } }, ...rest]), hang: "polite" });
  const run = await runReview(options(fake.bin));
  expect([run.end, run.attempt]).toEqual([failed("tool_attempted"), { state: "failed", reason: "reviewer_failed" }]);
});

test("reviewer Codex: 0이 아닌 종료 코드, 되찾은 자격, 넘친 출력은 답이 있어도 버린다", async () => {
  const limits = { ...REVIEW_LIMITS, totalMs: 20_000, graceMs: 200, lineBytes: 2_000, outputBytes: 5_000 };
  const spaced = FAKE_SIGNATURE.replace(/(.{5})/g, "$1\n");
  for (const [plan, reason] of [
    [{ out: lines(stream(ANSWER)), code: 1 }, "exit_nonzero"],
    [{ out: lines(stream(`서명 ${spaced}`)) }, "credential_in_answer"],
    [{ out: "x".repeat(3_000), hang: "polite" }, "output_limit"],
    [{ out: lines(Array.from({ length: 60 }, () => ({ type: "item.completed", item: { type: "reasoning", text: "x".repeat(100) } }))), hang: "polite" }, "output_limit"],
  ] as const) expect([reason, (await runReview(options(fakeCodex(plan).bin, { limits }))).end]).toEqual([reason, failed(reason)]);
});

test("reviewer Codex: 시간이 다 되거나 취소되면 끝내고, SIGTERM을 무시해도 남지 않는다", async () => {
  for (const hang of ["polite", "stubborn"] as const) {
    const slow = fakeCodex({ out: lines(stream(ANSWER)), hang });
    const timed = await runReview(options(slow.bin, { limits: { ...REVIEW_LIMITS, totalMs: 1_500, graceMs: 200 } }));
    expect([hang, timed.end, timed.attempt]).toEqual([hang, { kind: "timed_out" }, { state: "failed", reason: "timed_out" }]);

    const fake = fakeCodex({ out: lines(stream(ANSWER)), hang });
    const abort = new AbortController();
    const given = options(fake.bin, { signal: abort.signal });
    const running = runReview(given);
    await until(() => fake.ran() !== null);
    abort.abort();
    const run = await running;
    expect([hang, run.end, run.attempt]).toEqual([hang, { kind: "cancelled" }, { state: "failed", reason: "cancelled" }]);
    expect(existsSync(`/proc/${fake.ran().pid}`)).toBe(false);
    expect(readdirSync(given.stateDir)).toEqual([]);
  }
});

test("reviewer Codex: 실행 폴더를 지우지 못하면 답이 있어도 실패다", async () => {
  const given = options(fakeCodex({ out: lines(stream(ANSWER)), locks: true }).bin);
  const run = await runReview(given);
  chmodSync(join(given.stateDir, "codex/locked"), 0o700);
  expect(run.end).toEqual(failed("cleanup_failed"));
});

test("reviewer Codex: 한도는 다른 이름으로 남고, 밖의 까닭은 정해진 넷뿐이다", () => {
  for (const [end, reason] of [
    [{ kind: "limited", cause: "usage_limit" }, "reviewer_failed"],
    [{ kind: "limited", cause: "rate_limit" }, "reviewer_failed"],
    [{ kind: "login_failed" }, "credential_missing"],
    [failed("turn_failed"), "reviewer_failed"],
    [notStarted("launch_failed"), "reviewer_failed"],
  ] as const) expect([end, attemptOf(end as ReviewEnd)]).toEqual([end, { state: "failed", reason } as never]);
});

test("정적: src/reviewer/에서 프로세스를 띄우는 파일은 codex.ts 하나이고, 신호는 띄운 핸들로만 보내고, 환경을 읽거나 기록하지 않는다", async () => {
  const codeOf = (source: string) => source.split("\n").filter((line) => !line.trimStart().startsWith("//")).join("\n");
  const files = await list("src/reviewer/**/*.ts");
  expect(files).toContain("src/reviewer/codex.ts");
  for (const file of files) {
    const code = codeOf(await readText(file));
    expect([file, /\bBun\.(spawn|spawnSync|\$)|\bchild_process\b|\bworker_threads\b|from\s*["']bun["']/.test(code)]).toEqual([file, file === "src/reviewer/codex.ts"]);
    expect([file, /\bprocess\s*\.|\bBun\.env\b|import\.meta\.env|\bconsole\s*\.|\bfetch\(/.test(code)]).toEqual([file, false]);
  }
  const code = codeOf(await readText("src/reviewer/codex.ts"));
  expect(code.match(/\bBun\.spawn\(/g)).toHaveLength(2);
  expect([...code.matchAll(/([\w.]+)\.kill\(/g)].map((match) => match[1])).toEqual(["child", "child"]);
});
