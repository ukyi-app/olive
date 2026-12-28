// 검증(src/author/verify.ts, commands.ts): 앞의 조건이 하나라도 어긋나면 bwrap을 부르지 않고, 종료 코드 0만 통과이고, 비밀이 든 바이트는 나가지 않는다.
// bwrap과 /proc은 임시 폴더의 가짜다. 이 시험을 도는 기계의 /proc에는 다른 프로세스가 있어, 진짜를 쓰면 언제나 author_running이다.
import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ArchiveFile } from "../../src/author/archive.ts";
import { buildBundle, type BundleHead, readBundle } from "../../src/author/bundle.ts";
import { COMMANDS, commandTable } from "../../src/author/commands.ts";
import { HOMELAB_SMOKE } from "../../src/author/request.ts";
import type { SandboxCommand } from "../../src/author/sandbox.ts";
import { leftoverProcesses, readReceipt, type Receipt, type VerifyInput, verifyBundle, type Verified } from "../../src/author/verify.ts";
import { canonicalJson } from "../../src/contract/v1/index.ts";
import { AWS_KEY, EMAIL, GITHUB_TOKEN, PEM_BODY, PRIVATE_KEY, RANDOM_TOKEN } from "../secret-scan/plants.ts";
import { BASE_TREE, baseFiles, COMMIT, leavesOf, REPOSITORY } from "./sample-repo.ts";
import { gitTreeSha } from "../../src/author/git-object.ts";
import * as cards from "./card-cases.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "olive-author-verify-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let made = 0;
const fresh = () => join(root, String(made++));
const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const TOOL = fresh();
writeFileSync(TOOL, "tool");
const command: SandboxCommand = { argv: [TOOL, "test"], cwd: ".", timeoutMs: 20_000, outputBytes: 1_000, scratchBytes: 4_194_304, env: {}, toolchain: { path: TOOL, sha256: sha256("tool") } };
const tableOf = (change: Partial<SandboxCommand> = {}) => commandTable([[REPOSITORY, "unit", { ...command, ...change }]]);
// 다른 가짜 비밀과 16자 조각이 겹치지 않아야 어느 검사가 잡았는지 갈린다.
const CREDENTIAL = ["role", "Qm4Zt8Wv2L", "x6Rk0Np3Ys"].join("-");
const NOW = 1_800_000_000_000;

// ---- 가짜 /proc ----

type Row = { ppid: number | string; state?: string; threads?: number };
const SELF = process.pid;
// 컨테이너에서는 자기 번호가 작다. 고정한 번호를 쓰면 자기와 겹칠 수 있다.
const [OTHER, NEXT, PARENT] = [SELF + 1, SELF + 2, SELF + 3];
const ALONE: Readonly<Record<string, Row>> = { 1: { ppid: 0 }, [SELF]: { ppid: 1 } };
const MOUNT = "1 1 0:1 / /proc rw,relatime - proc proc rw";
function procOf(rows: Readonly<Record<string, Row>> = ALONE, { mounts = MOUNT, self = String(SELF), nspid = String(SELF) } = {}): string {
  const proc = fresh();
  for (const [pid, { ppid, state = "S (sleeping)", threads = 1 }] of Object.entries(rows)) {
    mkdirSync(join(proc, pid), { recursive: true });
    writeFileSync(join(proc, pid, "status"), `Name:\tx\nState:\t${state}\nPPid:\t${ppid}\nNSpid:\t${Number(pid) === SELF ? nspid : pid}\nThreads:\t${threads}\n`);
    writeFileSync(join(proc, pid, "mountinfo"), `${mounts}\n`);
  }
  symlinkSync(self, join(proc, "self"));
  return proc;
}

// ---- 가짜 bwrap ----

const STARTED = "printf payload-start >&4; read -r answer <&4; exec 4>&-;";
const exits = (code: number, before = "printf 'all good\\n';") => `${STARTED} ${before} echo '{ "exit-code": ${code} }' >&3; exit ${code}`;
const PASS = exits(0);
function fakeBwrap(body: string) {
  const dir = fresh();
  mkdirSync(dir);
  writeFileSync(join(dir, "bwrap"), `#!/bin/sh\ncd "\${0%/*}" || exit 1\necho called >> calls || exit 1\n${body}\n`);
  chmodSync(join(dir, "bwrap"), 0o755);
  return { bwrap: join(dir, "bwrap"), calls: () => (existsSync(join(dir, "calls")) ? readFileSync(join(dir, "calls"), "utf8").split("\n").length - 1 : 0) };
}

interface Case {
  body?: string;
  files?: readonly ArchiveFile[];
  changes?: Readonly<Record<string, string>>;
  title?: string;
  text?: string;
  input?: Partial<VerifyInput>;
  protect?: readonly string[];
  proc?: string;
  command?: Partial<SandboxCommand>;
  signal?: AbortSignal;
  // 부른 뒤 곧바로 할 일.
  meanwhile?: (input: VerifyInput) => void;
}
function inputOf({ files = baseFiles(), changes = { "README.md": "hello 2\n" }, title = "제목", text = "본문" }: Case): VerifyInput {
  const built = buildBundle({ repository: REPOSITORY, base_commit: COMMIT, base: leavesOf(files), title, body: text, changes: Object.entries(changes).map(([path, content]) => ({ path, file: { mode: "100644", content: Buffer.from(content) } })) }, []);
  if (!built.ok) throw new Error(built.reason);
  return {
    repository: REPOSITORY, base_commit: COMMIT, base_tree: gitTreeSha(leavesOf(files)), command_id: "unit", files,
    bundle: built.bytes, bundle_digest: sha256(built.bytes), folder: fresh(), credentials: [CREDENTIAL], now: () => NOW,
  };
}
async function check(one: Case = {}) {
  const input = { ...inputOf(one), ...one.input };
  const { bwrap, calls } = fakeBwrap(one.body ?? PASS);
  const running = verifyBundle(input, one.protect ?? [], one.signal ?? new AbortController().signal, { commands: tableOf(one.command), proc: one.proc ?? procOf(), sandbox: { bwrap, drainMs: 200 } });
  one.meanwhile?.(input);
  return { result: await running, calls: calls(), input };
}
const why = (result: Verified) => (result.state === "receipt" ? `receipt:${result.receipt.outcome}` : `${result.state}:${result.reason}`);
const headOf = (bundle: Uint8Array): BundleHead => {
  const read = readBundle(bundle, [], REPOSITORY);
  if (!read.ok) throw new Error(read.reason);
  return read.head;
};
const receiptOf = (result: Verified) => {
  if (result.state !== "receipt") throw new Error(why(result));
  return result;
};

test("검증: 종료 코드 0이면 passed이고, 영수증의 모든 칸이 이 묶음과 이 명령의 값이다", async () => {
  const { result, calls, input } = await check();
  const { receipt, bytes, bundle, log } = receiptOf(result);
  expect(calls).toBe(1);
  expect(receipt).toEqual({
    format: "olive-verification-receipt/v1", bundle_digest: sha256(input.bundle), repository: REPOSITORY, base_commit: COMMIT, result_tree: headOf(input.bundle).result_tree,
    command_id: "unit", commands_revision: tableOf().revision, tool_digest: sha256("tool"),
    outcome: "passed", exit_code: 0, log_digest: sha256("all good\n"), log_bytes: 9, verified_at: NOW,
  });
  expect([Buffer.from(bundle).equals(input.bundle), Buffer.from(log!).toString()]).toEqual([true, "all good\n"]);
  expect(readReceipt(bytes, bundle, headOf(bundle), tableOf())).toEqual({ ok: true, receipt });
});

test("확인 카드로 물을 파일: 켜지 않으면 시험을 돌리지 않고, 켜면 늘 막는 이름이 없는 묶음만 시험까지 간다", async () => {
  const run = async (edit: cards.Edit, cardPaths?: boolean, secret?: string) => {
    const { bytes } = cards.handBundle(edit);
    const input: VerifyInput = {
      repository: HOMELAB_SMOKE, base_commit: cards.COMMIT, base_tree: cards.TREE, command_id: "unit", files: cards.FILES, bundle: bytes, bundle_digest: sha256(bytes), folder: fresh(), credentials: [secret ?? CREDENTIAL], now: () => NOW,
      ...(cardPaths === undefined ? {} : { cardPaths }),
    };
    const { bwrap, calls } = fakeBwrap(PASS);
    const result = await verifyBundle(input, [], new AbortController().signal, { commands: commandTable([[HOMELAB_SMOKE, "unit", command]]), proc: procOf(), sandbox: { bwrap, drainMs: 200 } });
    return [why(result), calls(), result.state === "not_run" ? result.rule : null];
  };
  for (const [name, edit] of cards.CARD) {
    for (const off of [undefined, false]) expect([name, off, (await run(edit, off)).slice(0, 2)]).toEqual([name, off, ["not_run:protected_path", 0]]);
    expect([name, await run(edit, true)]).toEqual([name, ["receipt:passed", 1, null]]);
  }
  for (const [name, edit, rule, offRule] of cards.ALWAYS) for (const on of [false, true]) expect([name, on, await run(edit, on)]).toEqual([name, on, ["not_run:protected_path", 0, on ? rule : offRule]]);
  // 카드로 물을 이름이어도 비밀 검사는 그대로다.
  expect((await run({ [`docs/${GITHUB_TOKEN}/AGENTS.md`]: "x\n" }, true))[0]).toBe("rejected:secret_in_path");
  expect((await run({ "AGENTS.md": `token: ${GITHUB_TOKEN}\n` }, true))[0]).toBe("rejected:secret_in_file");
});

test("검증: 앞의 조건이 하나라도 어긋나면 not_run이고 bwrap을 부르지 않는다", async () => {
  const [first, ...rest] = baseFiles();
  const broken = Buffer.from(inputOf({}).bundle);
  broken[broken.length - 1]! ^= 1;
  const cases: readonly (readonly [string, Case, string])[] = [
    ["모르는 명령", { input: { command_id: "other" } }, "command_unknown"],
    ["객체의 이름인 명령", { input: { command_id: "constructor" } }, "command_unknown"],
    ["명령의 글", { input: { command_id: TOOL } }, "command_unknown"],
    ["모르는 저장소", { input: { repository: REPOSITORY + 1 } }, "command_unknown"],
    ["자격 없음", { input: { credentials: [] } }, "credential_uncheckable"],
    ["짧은 자격", { input: { credentials: [CREDENTIAL, "short-short-sho"] } }, "credential_uncheckable"],
    ["다른 묶음 digest", { input: { bundle_digest: sha256("other") } }, "bundle_digest_mismatch"],
    ["깨진 묶음", { input: { bundle: broken, bundle_digest: sha256(broken) } }, "content_mismatch"],
    ["다른 기준 커밋", { input: { base_commit: "d".repeat(40) } }, "base_commit_mismatch"],
    ["보호 경로", { protect: ["README.md"] }, "protected_path"],
    ["다른 기준 트리", { input: { base_tree: "0".repeat(40) } }, "base_tree_mismatch"],
    ["다른 원본", { input: { files: [{ ...first!, content: Buffer.from("other\n") }, ...rest] } }, "base_tree_mismatch"],
    ["남은 프로세스", { proc: procOf({ ...ALONE, [OTHER]: { ppid: 1 } }) }, "author_running"],
    ["읽지 못한 /proc", { proc: join(root, "absent") }, "author_unknown"],
    ["이미 있는 폴더", { input: { folder: root } }, "folder_exists"],
    ["다른 도구", { command: { toolchain: { path: TOOL, sha256: sha256("other") } } }, "toolchain_mismatch"],
    ["취소", { signal: AbortSignal.abort() }, "cancelled"],
  ];
  for (const [name, one, reason] of cases) {
    const { result, calls } = await check(one);
    expect([name, why(result), calls]).toEqual([name, `not_run:${reason}`, 0]);
  }
});

test("검증: 종료 코드 0이 아닌 끝은 통과가 아니고, 코드는 명령이 스스로 끝났을 때만 있다", async () => {
  for (const [body, change, outcome, code] of [
    [exits(1), {}, "failed", 1],
    [exits(143), {}, "failed", 143],
    [`${STARTED} exec /usr/bin/sleep 20`, { timeoutMs: 1_000 }, "timed_out", null],
    [PASS, { outputBytes: 3 }, "output_limit", null],
    [`printf payl >&4; exec 4>&-; echo '{ "exit-code": 0 }' >&3; exit 0`, {}, "exit_unknown", null],
    [`${STARTED} /usr/bin/sleep 5; exit 0`, { timeoutMs: 1_000 }, "stop_unconfirmed", null],
  ] as const) {
    const { result } = await check({ body, command: change });
    const { receipt, bytes, bundle } = receiptOf(result);
    expect([body, receipt.outcome, receipt.exit_code]).toEqual([body, outcome, code]);
    expect(readReceipt(bytes, bundle, headOf(bundle), tableOf(change))).toMatchObject({ ok: true });
  }
});

test("검증: 도는 사이에 소스가 바뀌거나 취소되면 종료 코드가 0이어도 아무것도 내지 않는다", async () => {
  const folder = fresh();
  const changed = await check({ input: { folder }, body: exits(0, `echo tampered > '${folder}/README.md';`) });
  expect(changed).toMatchObject({ calls: 1, result: { state: "rejected", reason: "source_changed", path: null, code: null, file: 1 } });
  const controller = new AbortController();
  const stop = check({ signal: controller.signal, body: `${STARTED} exec /usr/bin/sleep 20` });
  setTimeout(() => controller.abort(), 300);
  expect((await stop).result).toEqual({ state: "rejected", reason: "cancelled", path: null, code: null, file: null });
});

test("검증: 마지막으로 소스를 재는 동안 취소되면 영수증을 적지 않는다", async () => {
  // 신호를 at번째로 본 바로 뒤에 취소한다. now는 영수증을 적을 때만 불린다.
  const lookAt = async (at: number) => {
    const controller = new AbortController();
    const { signal } = controller;
    let looks = 0;
    let wroteAfterAbort = false;
    const aborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "aborted")!.get!;
    Object.defineProperty(signal, "aborted", { get: () => {
      if (++looks === at) queueMicrotask(() => controller.abort());
      return aborted.call(signal);
    } });
    const { result } = await check({ signal, input: { now: () => ((wroteAfterAbort ||= aborted.call(signal)), NOW) } });
    return { looks, wroteAfterAbort, result: why(result) };
  };
  const { looks } = await lookAt(0);
  expect(looks).toBeGreaterThan(10);
  for (const back of [2, 1]) expect(await lookAt(looks - back)).toMatchObject({ wroteAfterAbort: false, result: "rejected:cancelled" });
  expect((await lookAt(looks)).wroteAfterAbort).toBe(false);
});

test("검증: 기다리는 사이에 부른 쪽이 묶음의 버퍼를 바꿔도 검증한 바이트를 돌려준다", async () => {
  const { result, input } = await check({ meanwhile: ({ bundle }) => bundle.fill(0) });
  const { bundle, receipt } = receiptOf(result);
  expect([sha256(bundle), receipt.bundle_digest]).toEqual([input.bundle_digest, input.bundle_digest]);
});

// ---- 남은 프로세스 ----

test("남은 프로세스: 자기와 조상 말고 산 것을 세고, 확인하지 못하면 null이다", async () => {
  const more = (row: Row) => procOf({ ...ALONE, [OTHER]: row });
  for (const [name, proc, count] of [
    ["자기와 PID 1", procOf(), 0],
    ["사이에 낀 부모", procOf({ 1: { ppid: 0 }, [PARENT]: { ppid: 1 }, [SELF]: { ppid: PARENT } }), 0],
    ["자기가 PID 1의 자리", procOf({ [SELF]: { ppid: 0 } }), 0],
    ["PID 1에 붙은 고아", more({ ppid: 1 }), 1],
    // 자기가 PID 1이면 고아는 자기 자식이 된다.
    ["자기 자식", more({ ppid: SELF }), 1],
    ["밖에서 들어온 것", more({ ppid: 0 }), 1],
    ["둘", procOf({ ...ALONE, [OTHER]: { ppid: 1 }, [NEXT]: { ppid: OTHER } }), 2],
    ["좀비", more({ ppid: 1, state: "Z (zombie)" }), 0],
    ["앞머리만 끝난 프로세스", more({ ppid: 1, state: "Z (zombie)", threads: 2 }), 1],
    ["멈춘 프로세스", more({ ppid: 1, state: "T (stopped)" }), 1],
    ["상태가 없는 것", more({ ppid: 1, state: "" }), null],
    ["보이지 않는 조상", procOf({ [SELF]: { ppid: PARENT } }), null],
    ["다른 번호의 self", procOf(ALONE, { self: "1" }), null],
    ["바깥 공간의 /proc", procOf(ALONE, { nspid: `${SELF} 2` }), null],
    ["hidepid", procOf(ALONE, { mounts: `${MOUNT},hidepid=invisible` }), null],
    ["꺼진 hidepid", procOf(ALONE, { mounts: `${MOUNT},hidepid=0` }), 0],
    ["겹쳐 붙은 hidepid", procOf(ALONE, { mounts: `${MOUNT}\n${MOUNT},hidepid=2` }), null],
    ["붙은 자리를 모름", procOf(ALONE, { mounts: "" }), null],
  ] as const) expect([name, await leftoverProcesses(proc)]).toEqual([name, count]);
  const gone = procOf();
  mkdirSync(join(gone, String(OTHER)));
  expect(await leftoverProcesses(gone)).toBeNull();
});

test("남은 프로세스: 한 번 비어 보여도 다시 세고, 뒤늦게 보인 것을 놓치지 않는다", async () => {
  const proc = procOf();
  const counting = leftoverProcesses(proc);
  await Bun.sleep(10);
  mkdirSync(join(proc, String(OTHER)));
  writeFileSync(join(proc, String(OTHER), "status"), "State:\tS (sleeping)\nPPid:\t1\nThreads:\t1\n");
  expect(await counting).toBe(1);
});

// ---- 비밀 검사 ----

test("비밀 검사: 묶음의 어디에 있든 전체를 거절하고, 값도 이름도 돌려주지 않고 몇 번째 파일인지만 준다", async () => {
  const [ahead, behind] = [{ "docs/a.txt": "a 2\n" }, { "src/x.ts": "x 2\n" }];
  for (const [name, one, reason, file, code, secret] of [
    ["내용", { changes: { "docs/new.md": `one\n${GITHUB_TOKEN}\n` } }, "secret_in_file", 1, "credential", GITHUB_TOKEN],
    ["고친 파일의 내용", { changes: { ...ahead, "README.md": `key ${AWS_KEY}\n` } }, "secret_in_file", 1, "credential", AWS_KEY],
    ["가운데 파일의 내용", { changes: { ...ahead, ...behind, "docs/new.md": `${GITHUB_TOKEN}\n` } }, "secret_in_file", 2, "credential", GITHUB_TOKEN],
    // 이름만 떼어 보면 비밀 꼴이 아니다.
    ["내용의 값과 같은 이름", { changes: { ...ahead, "docs/fake-sample-2.txt": "password=fake-sample-2\n" } }, "secret_in_file", 2, "assignment", "fake-sample-2"],
    ["이름", { changes: { ...ahead, [`docs/${GITHUB_TOKEN}.md`]: "x\n" } }, "secret_in_path", 2, "credential", GITHUB_TOKEN],
    ["제목", { title: `fix ${GITHUB_TOKEN}` }, "secret_in_title", null, "credential", GITHUB_TOKEN],
    ["본문", { text: `메일은 ${EMAIL}` }, "secret_in_body", null, "email", EMAIL],
    ["본문의 이름 붙은 값", { text: "password=hunter2x" }, "secret_in_body", null, "assignment", "hunter2x"],
  ] as const) {
    const { result } = await check(one);
    expect<unknown>([name, result]).toEqual([name, { state: "rejected", reason, path: null, code, file }]);
    expect(JSON.stringify(result)).not.toContain(secret);
  }
  // 이미 있던 이름은 새로 나가는 것이 아니다. 이 이름은 이메일 꼴이다.
  const icon = { path: "docs/icon@2x.txt", mode: "100644", content: Buffer.from("old\n") } as const;
  expect(why((await check({ files: [...baseFiles(), icon], changes: { [icon.path]: "new\n" } })).result)).toBe("receipt:passed");
  expect(why((await check({ changes: { [icon.path]: "new\n" } })).result)).toBe("rejected:secret_in_path");
});

test("비밀 검사: 검사 앞뒤의 어느 거절도 모델이 지은 이름을 돌려주지 않는다", async () => {
  // 이름만 떼어 보면 비밀 꼴이 아니다. entries의 차례는 README.md, 이 파일이다.
  const [value, path] = ["fake-sample-2", "docs/fake-sample-2.txt"];
  const changes = { "README.md": "hello 2\n", [path]: `password=${value}\n` };
  const { bundle } = inputOf({ changes });
  const cut = Buffer.from(bundle);
  cut[cut.length - 1]! ^= 1;
  // 읽히지만 기준에 없는 파일을 고쳤다고 적은 묶음.
  const headEnd = 4 + Buffer.from(bundle).readUInt32BE(0);
  const head = headOf(bundle);
  const lie = Buffer.from(canonicalJson({ ...head, entries: head.entries.map((entry) => (entry.path === path ? { ...entry, change: "modified" } : entry)) }));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(lie.length);
  const lying = Buffer.concat([length, lie, bundle.subarray(headEnd)]);
  const swap = (bytes: Uint8Array): Case => ({ input: { bundle: bytes, bundle_digest: sha256(bytes) } });
  const writes = (name: string): Case => {
    const folder = fresh();
    return { input: { folder }, body: exits(0, `echo tampered > '${folder}/${name}';`) };
  };
  for (const [name, one, expected] of [
    ["보호 경로", { protect: ["src", "docs"] }, { state: "not_run", reason: "protected_path", path: null, code: null, file: 2, rule: "docs" }],
    ["깨진 내용", swap(cut), { state: "not_run", reason: "content_mismatch", path: null, code: null, file: 2, rule: null }],
    ["기준과 다른 항목", swap(lying), { state: "not_run", reason: "base_entry_mismatch", path: null, code: null, file: 2, rule: null }],
    ["명령이 바꾼 파일", writes(path), { state: "rejected", reason: "source_changed", path: null, code: null, file: 2 }],
    ["명령이 만든 파일", writes(`${value}.log`), { state: "rejected", reason: "source_changed", path: null, code: null, file: null }],
    // 기준에 있고 묶음에 없는 이름은 모델이 지은 것이 아니다.
    ["명령이 바꾼 기준 파일", writes("docs/a.txt"), { state: "rejected", reason: "source_changed", path: "docs/a.txt", code: null, file: null }],
  ] as const) {
    const { result } = await check({ changes, ...one });
    expect<unknown>([name, result]).toEqual([name, expected]);
    expect(JSON.stringify(result)).not.toContain(value);
  }
});

test("비밀 검사: 이 역할의 자격은 그대로든, 나눠 적었든, base64나 URL 부호화든 걸린다", async () => {
  // 비밀 꼴이 아닌 값이라 꼴 검사만으로는 잡히지 않는다.
  const credential = "plain-credential-value-with-enough-length/and+more";
  const encoded = (before: string) => Buffer.from(`${before}${credential} after`).toString("base64");
  const forms: readonly (readonly [string, string])[] = [
    ["그대로", credential],
    ["조각", credential.slice(9, 32)],
    ["줄을 나눔", credential.replace(/(.{7})/g, '$1" +\n  "')],
    ["URL", encodeURIComponent(credential)],
    ["모든 글자를 URL로", [...credential].map((char) => `%${char.charCodeAt(0).toString(16)}`).join("")],
    ["base64", encoded("")],
    ["base64 한 칸", encoded("a")],
    ["base64 두 칸", encoded("ab")],
    ["base64url", Buffer.from(`ab${credential}`).toString("base64url")],
    ["줄을 나눈 base64", encoded("").replace(/(.{20})/g, "$1\n")],
  ];
  const input = { credentials: [CREDENTIAL, credential] };
  for (const [name, text] of forms) {
    expect([name, (await check({ input, changes: { "docs/new.md": text } })).result]).toEqual([name, { state: "rejected", reason: "credential_in_bundle", path: null, code: null, file: null }]);
    const log = fresh();
    writeFileSync(log, text);
    expect([name, why((await check({ input, body: exits(0, `/usr/bin/cat '${log}';`) })).result)]).toEqual([name, "rejected:credential_in_log"]);
  }
  expect(why((await check({ input, title: credential.slice(0, 20) })).result)).toBe("rejected:credential_in_bundle");
  // 자격 안의 %는 부호화가 아니다. 푼 글만 보면 놓친다.
  const percent = "aa%41bb%42cc%43dd%44ee%45ff";
  expect(why((await check({ input: { credentials: [percent] }, title: percent })).result)).toBe("rejected:credential_in_bundle");
  const halves = { "docs/n1.md": credential.slice(0, 14), "docs/n2.md": credential.slice(14, 28) };
  expect(why((await check({ input, changes: halves })).result)).toBe("rejected:credential_in_bundle");
  expect(why((await check({ input, changes: { "docs/new.md": credential.slice(0, 14) } })).result)).toBe("receipt:passed");
});

test("비밀 검사: 로그가 걸리거나 글이 아니면 통째로 빼고, 그 digest도 싣지 않는다", async () => {
  for (const [name, bytes] of [
    ["비밀", `line one\ntoken: ${GITHUB_TOKEN}\nline three\n`],
    ["UTF-8이 아님", Buffer.from([0x61, 0xff, 0x62])],
    ["NUL", "a\0b"],
    // 상한에 닿지 않았으면 끝의 미완성 글자는 잘린 것이 아니다.
    ["미완성 글자로 끝남", Buffer.from([0x61, 0xe2, 0x82])],
  ] as const) {
    const at = fresh();
    writeFileSync(at, bytes);
    const { result } = await check({ body: exits(0, `/usr/bin/cat '${at}';`) });
    const { receipt, log } = receiptOf(result);
    expect([name, log, receipt.log_digest, receipt.log_bytes, receipt.outcome]).toEqual([name, null, null, Buffer.from(bytes).length, "passed"]);
    expect(JSON.stringify(result)).not.toContain("line one");
  }
  // 상한이 글자 가운데를 자른 로그는 글이다.
  const cut = receiptOf((await check({ body: exits(0, "printf '가나';"), command: { outputBytes: 5 } })).result);
  expect([cut.receipt.outcome, cut.log?.length]).toEqual(["output_limit", 5]);
});

test("비밀 검사: 기준에 글자까지 같은 줄은 봐주고, 새 값과 그 줄에 이어지는 새 값은 거절한다", async () => {
  const url = (password: string) => `const url = "postgres://u:${password}@127.0.0.1:1/db";`;
  const [head] = PRIVATE_KEY.split("\n");
  const old = [url("old-fake-pw"), `"sha512-${RANDOM_TOKEN}"`, "password:", "token: abc123fake", head!, "end"].join("\n");
  const files = [...baseFiles(), { path: "src/server.test.ts", mode: "100644", content: Buffer.from(`${old}\n`) }] as const;
  const lines = old.split("\n");
  const without = (line: string) => lines.filter((other) => other !== line);
  const plain = without(head!);
  for (const [name, path, text, expected] of [
    ["줄을 더함", "src/server.test.ts", [...plain, "added"], "receipt:passed"],
    ["다른 파일로 옮김", "src/moved.test.ts", [url("old-fake-pw"), "moved"], "receipt:passed"],
    ["값을 바꿈", "src/server.test.ts", [...plain, url("new-fake-pw")], "rejected:secret_in_file"],
    ["같은 줄 뒤에 붙임", "src/server.test.ts", [`${url("old-fake-pw")} // ${GITHUB_TOKEN}`], "rejected:secret_in_file"],
    ["있던 이름 아래의 새 값", "src/server.test.ts", ["password:", "  hunter2x", url("old-fake-pw")], "rejected:secret_in_file"],
    ["있던 키 머리 아래의 새 본문", "src/server.test.ts", [head!, PEM_BODY.toLowerCase()], "rejected:secret_in_file"],
  ] as const) {
    const { result } = await check({ files, changes: { [path]: `${text.join("\n")}\n` } });
    expect([name, why(result)]).toEqual([name, expected]);
  }
});

test("비밀 검사: 봐주는 줄은 파일 전체를 가렸을 때 바뀐 줄이고, 기준과 바이트까지 같아야 한다", async () => {
  const fake = "password=oldfake";
  const block = `password: |\n  ${EMAIL}\n`;
  const split = `"${GITHUB_TOKEN.slice(0, 14)}" +\n"${GITHUB_TOKEN.slice(14, 27)}" +\n"${GITHUB_TOKEN.slice(27)}"\n`;
  for (const [name, base, text, expected] of [
    ["여러 줄 값의 첫 줄만 기준에 있음", `  ${EMAIL}\n`, `${block}  fake-sample-2\n`, "rejected:secret_in_file"],
    ["마지막 줄만 바꿈", `${block}  fake-sample-1\n`, `${block}  fake-sample-2\n`, "rejected:secret_in_file"],
    ["CRLF의 마지막 줄만 바꿈", `${block}  fake-sample-1\n`.replaceAll("\n", "\r\n"), `${block}  fake-sample-2\n`.replaceAll("\n", "\r\n"), "rejected:secret_in_file"],
    // 줄 수가 달라져 줄끼리 견줄 수 없다.
    ["여러 줄 값이 모두 기준에 있음", `${block}  fake-sample-1\n`, `${block}  fake-sample-1\nadded\n`, "rejected:secret_in_file"],
    ["값이 한 줄인 여러 줄 꼴", block, `${block}added: 1\n`, "receipt:passed"],
    ["기준은 틀린 UTF-8, 새 줄은 대체 글자", Buffer.concat([Buffer.from(fake), Buffer.from([0xff, 0x0a])]), `${fake}\ufffd\n`, "rejected:secret_in_file"],
    ["CR이 더 붙음", `${fake}\n`, `${fake}\r\n`, "rejected:secret_in_file"],
    ["CR이 빠짐", `${fake}\r\n`, `${fake}\n`, "rejected:secret_in_file"],
    ["CR까지 같음", `${fake}\r\n`, `${fake}\r\nadded\r\n`, "receipt:passed"],
    ["한글이 든 줄", `${fake} # 가짜\n`, `${fake} # 가짜\n추가\n`, "receipt:passed"],
    ["기준의 끝 줄에 줄바꿈이 없음", `x\n${fake}`, `${fake}\nadded\n`, "receipt:passed"],
    // 검사기는 보이지 않는 글자를 빼고 본다. 그것만으로 달라진 줄은 비밀이 든 줄이 아니다.
    ["새 줄에 보이지 않는 글자", `${fake}\n`, `${fake}\n\u26a0\ufe0f 주의\n`, "receipt:passed"],
    ["보이지 않는 글자를 끼운 새 값", `${fake}\n`, `${fake}\npass\u200bword=newfake\n`, "rejected:secret_in_file"],
    // 조각을 이으면 자격이 되는 글은 가릴 줄을 짚을 수 없다.
    ["나눠 적은 토큰이 모두 기준에 있음", split, `${split}added\n`, "rejected:secret_in_file"],
  ] as const) {
    const files = [...baseFiles(), { path: "src/old.yaml", mode: "100644", content: Buffer.from(base) }] as const;
    const { result } = await check({ files, changes: { "src/new.yaml": text } });
    expect([name, why(result)]).toEqual([name, expected]);
  }
});

test("비밀 검사: 비밀 꼴이 든 파일이 늘어도 기준을 읽는 횟수는 같다", async () => {
  const readsWith = async (count: number) => {
    let reads = 0;
    const content = Buffer.from("password=oldfake\n");
    const old: ArchiveFile = { path: "src/old.env", mode: "100644", get content() {
      reads += 1;
      return content;
    } };
    const input = inputOf({ files: [...baseFiles(), old], changes: Object.fromEntries(Array.from({ length: count }, (_, at) => [`docs/n${at}.env`, `password=oldfake\n# ${at}\n`])) });
    reads = 0;
    expect(why((await check({ input })).result)).toBe("receipt:passed");
    return reads;
  };
  expect(await readsWith(8)).toBe(await readsWith(1));
});

// ---- 영수증 읽기 ----

test("영수증 읽기: 다른 묶음, 바뀐 표, 틀린 모양, 앞뒤가 맞지 않는 값을 거절한다", async () => {
  const { bytes, bundle, receipt } = receiptOf((await check()).result);
  const head = headOf(bundle);
  const read = (value: Uint8Array | string, table = tableOf()) => {
    const got = readReceipt(Buffer.from(value), bundle, head, table);
    return got.ok || got.reason;
  };
  const withField = (change: Partial<Record<keyof Receipt | "note", unknown>>) => canonicalJson({ ...receipt, ...change });
  expect(read(bytes)).toBe(true);
  const other = inputOf({ title: "다른 제목" }).bundle;
  expect(readReceipt(bytes, other, headOf(other), tableOf())).toEqual({ ok: false, reason: "other_bundle" });
  const { exit_code: _, ...missing } = receipt;
  for (const [name, value, reason] of [
    ["다른 저장소", withField({ repository: REPOSITORY + 1 }), "other_bundle"],
    ["다른 커밋", withField({ base_commit: "d".repeat(40) }), "other_bundle"],
    ["다른 트리", withField({ result_tree: "d".repeat(40) }), "other_bundle"],
    ["다른 표", withField({ commands_revision: sha256("x") }), "commands_changed"],
    ["다른 도구", withField({ tool_digest: sha256("x") }), "commands_changed"],
    ["모르는 명령", withField({ command_id: "other" }), "commands_changed"],
    ["1인 통과", withField({ exit_code: 1 }), "receipt_inconsistent"],
    ["코드 없는 통과", withField({ exit_code: null }), "receipt_inconsistent"],
    ["0인 실패", withField({ outcome: "failed" }), "receipt_inconsistent"],
    ["코드 없는 실패", withField({ outcome: "failed", exit_code: null }), "receipt_inconsistent"],
    ["코드 있는 시간 초과", withField({ outcome: "timed_out" }), "receipt_inconsistent"],
    ["모르는 결과", withField({ outcome: "ok" }), "receipt_shape"],
    ["다른 판", withField({ format: "olive-verification-receipt/v2" }), "receipt_shape"],
    ["더 있는 칸", withField({ note: "글" }), "receipt_shape"],
    ["빠진 칸", canonicalJson(missing), "receipt_shape"],
    ["빈칸", ` ${canonicalJson(receipt)}`, "receipt_unreadable"],
    ["두 번 적은 칸", canonicalJson(receipt).replace('"exit_code":0', '"exit_code":1,"exit_code":0'), "receipt_unreadable"],
    ["JSON이 아님", "{", "receipt_unreadable"],
  ] as const) expect([name, read(value)]).toEqual([name, reason]);
  expect(read(bytes, tableOf({ timeoutMs: 1 }))).toBe("commands_changed");
});

// ---- 명령의 표 ----

test("명령의 표: homelab-smoke의 시험 하나뿐이고, 저장소와 ID가 모두 맞을 때만 나온다", () => {
  const tool = { path: "/opt/verifier/bun-1.4.5/bun", sha256: "f05d28a3862f4b84395c7fa32480b835dd47482e80b7e7a49a115227f0c06083" };
  expect(HOMELAB_SMOKE).toBe(1434841571);
  expect(COMMANDS.find(HOMELAB_SMOKE, "smoke-test")).toEqual({
    argv: [tool.path, "test"], cwd: ".", timeoutMs: 120_000, outputBytes: 1_048_576, scratchBytes: 67_108_864, env: { NO_COLOR: "1", DO_NOT_TRACK: "1" }, toolchain: tool,
  });
  for (const [repository, id] of [[HOMELAB_SMOKE, "unit"], [HOMELAB_SMOKE, ""], [REPOSITORY, "smoke-test"], [Number.NaN, "smoke-test"]] as const) expect(COMMANDS.find(repository, id)).toBeNull();
});

test("명령의 표: 판은 명령, 저장소, ID 가운데 하나만 달라도 바뀐다", () => {
  const revisions = [
    tableOf(), tableOf({ timeoutMs: 1 }), tableOf({ outputBytes: 1 }), tableOf({ env: { CI: "1" } }), tableOf({ toolchain: { path: TOOL, sha256: "0" } }),
    commandTable([[REPOSITORY + 1, "unit", command]]), commandTable([[REPOSITORY, "other", command]]), commandTable([]),
  ].map(({ revision }) => revision);
  expect(new Set(revisions).size).toBe(revisions.length);
  expect(tableOf().revision).toBe(tableOf().revision);
});

test("시험의 바탕: 표본의 기준 트리는 git이 낸 값이다", () => {
  expect(inputOf({}).base_tree).toBe(BASE_TREE);
});
