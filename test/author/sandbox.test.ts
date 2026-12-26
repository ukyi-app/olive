// 샌드박스 실행기(src/author/sandbox.ts)의 시험. 두 층으로 나눈다.
// - 가짜 bwrap: 임시 폴더의 작은 셸 파일이다. bwrap이 없는 곳(이미지의 test 단계)에서도 돈다. 부른 횟수를 파일에 남긴다.
// - 실제 bwrap: 이름이 "실제 프로세스 검증 샌드박스"로 시작한다. 쓸 수 없으면 등록하지 않고 이유를 찍고, OLIVE_REQUIRE_BWRAP=1이면 실패한다.
//   이름은 test/containment-junit.ts의 목록과 같아야 한다.
// 시험은 신호를 보내지 않는다. 안에 남은 프로세스는 이 시험만 쓰는 인자를 /proc에서 찾아 센다.
import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commandProblem, runSandboxed, sandboxArgv, type SandboxCommand, type SandboxDeps, type SandboxResult } from "../../src/author/sandbox.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "olive-author-sandbox-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let made = 0;
function folder(): string {
  const path = join(root, String(made++));
  mkdirSync(path);
  return path;
}
const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const signal = () => new AbortController().signal;
const TOOL = join(folder(), "tool");
writeFileSync(TOOL, "tool");
const base: SandboxCommand = { argv: [TOOL, "a b", "$c"], cwd: ".", timeoutMs: 20_000, outputBytes: 1_000, scratchBytes: 4_194_304, env: { CI: "1" }, toolchain: { path: TOOL, sha256: sha256("tool") } };
const text = (result: SandboxResult) => (result.state === "ran" ? new TextDecoder().decode(result.log) : `not_run:${result.reason}`);
const outcome = (result: SandboxResult) => (result.state === "not_run" ? `not_run:${result.reason}` : result.end.kind === "exited" ? `exited:${result.end.code}` : result.end.kind);

// ---- 가짜 bwrap ----

const SHIM = '[ -x "$0" ] || exit 127; printf payload-start >&4 || exit 127; read -r answer <&4 || exit 127; [ "$answer" = go ] || exit 127; exec 4>&-; exec "$0" "$@"';
const HEAD = [
  "--unshare-all", "--die-with-parent", "--new-session", "--cap-drop", "ALL", "--hostname", "verifier", "--clearenv",
  "--setenv", "PATH", "/usr/local/bin:/usr/bin:/bin", "--setenv", "HOME", "/scratch/home", "--setenv", "TMPDIR", "/scratch/tmp", "--setenv", "LANG", "C.UTF-8", "--setenv", "CI", "1",
  "--ro-bind-try", "/usr", "/usr", "--ro-bind-try", "/bin", "/bin", "--ro-bind-try", "/lib", "/lib", "--ro-bind-try", "/lib64", "/lib64",
  "--ro-bind-try", "/etc/ld.so.cache", "/etc/ld.so.cache", "--ro-bind-try", "/etc/alternatives", "/etc/alternatives",
  "--proc", "/proc", "--dev", "/dev",
  "--size", "4194304", "--tmpfs", "/scratch", "--dir", "/scratch/home", "--dir", "/scratch/tmp", "--symlink", "/scratch/tmp", "/tmp",
  "--ro-bind", "/job/source", "/source",
];
const TAIL = (cwd: string) => ["--remount-ro", "/dev", "--remount-ro", "/", "--chdir", cwd, "--json-status-fd", "3", "--", "/bin/sh", "-c", SHIM];
const tooled = (path: string, cwd = "."): SandboxCommand => ({ ...base, argv: [path, "test"], cwd, toolchain: { path, sha256: "0" } });

test("샌드박스: bwrap 인자가 고정 기대값과 같다", () => {
  expect(sandboxArgv("/job/source", tooled("/usr/bin/tool", "packages/a"))).toEqual([...HEAD, ...TAIL("/source/packages/a"), "/usr/bin/tool", "test"]);
});

test("샌드박스: 도구가 /usr·/bin 밖이면 그 파일 하나만 읽기 전용으로 더한다", () => {
  expect(sandboxArgv("/job/source", tooled("/opt/bun/bun"))).toEqual([...HEAD, "--ro-bind", "/opt/bun/bun", "/opt/bun/bun", ...TAIL("/source"), "/opt/bun/bun", "test"]);
  expect(sandboxArgv("/job/source", tooled("/bin/sh"))).toEqual([...HEAD, ...TAIL("/source"), "/bin/sh", "test"]);
});

function fake(body: string) {
  const dir = folder();
  const bwrap = join(dir, "bwrap");
  // 임시 폴더의 경로에 빈칸이 있을 수 있어 경로를 본문에 적지 않는다.
  writeFileSync(bwrap, `#!/bin/sh\ncd "\${0%/*}" || exit 1\necho called >> calls || exit 1\n${body}\n`);
  chmodSync(bwrap, 0o755);
  return {
    dir,
    calls: () => (existsSync(join(dir, "calls")) ? readFileSync(join(dir, "calls"), "utf8").split("\n").length - 1 : 0),
    run: (command: Partial<SandboxCommand> = {}, deps: Partial<SandboxDeps> = {}, stop = signal()) => runSandboxed(dir, { ...base, ...command }, stop, { bwrap, ...deps }),
  };
}
async function until(ready: () => boolean, missing: string): Promise<void> {
  const limit = Date.now() + 10_000;
  while (!ready()) {
    if (Date.now() > limit) throw new Error(missing);
    await Bun.sleep(2);
  }
}
// 표식을 쓰고 허락을 받은 뒤 fd 4를 닫는다. 실제 셸과 같은 차례다.
const STARTED = "printf payload-start >&4; read -r answer <&4; exec 4>&-;";
const PASS = `${STARTED} echo '{ "exit-code": 0 }' >&3; exit 0`;

test("샌드박스: 잘못된 명령마다 command_invalid이고 bwrap을 부르지 않는다", async () => {
  const f = fake(PASS);
  expect(commandProblem(base)).toBeNull();
  expect(outcome(await f.run())).toBe("exited:0");
  expect(f.calls()).toBe(1);
  const invalid: Partial<SandboxCommand>[] = [
    ...[0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53].flatMap((value) => [{ timeoutMs: value }, { outputBytes: value }, { scratchBytes: value }]),
    { timeoutMs: 2 ** 31 },
    { argv: ["/usr/bin/other"] },
    { argv: [TOOL, "a\0b"] },
    ...["tool", "/usr/../opt/tool", "//usr/tool"].map((path) => ({ argv: [path] as [string], toolchain: { path, sha256: base.toolchain.sha256 } })),
    ...["", "/", "/etc", "..", "a/../..", "a/..", "./a", "a//b", "a/", "a\0b"].map((cwd) => ({ cwd })),
    ...["PATH", "HOME", "TMPDIR", "LANG", "LD_PRELOAD", "LD_LIBRARY_PATH", "lower", "A-B", "1A", "", "A=B"].map((name) => ({ env: { [name]: "x" } })),
    { env: { A: "x\0y" } },
  ];
  for (const change of invalid) expect([change, outcome(await f.run(change))]).toEqual([change, "not_run:command_invalid"]);
  expect(f.calls()).toBe(1);
});

test("샌드박스: 도구 digest가 다르거나 없거나 파일이 아니면 toolchain_mismatch, 소스가 실제 폴더가 아니면 source_unusable이고 bwrap을 부르지 않는다", async () => {
  const f = fake(PASS);
  expect(outcome(await f.run({ toolchain: { path: TOOL, sha256: sha256("other") } }))).toBe("not_run:toolchain_mismatch");
  for (const path of [join(root, "absent"), root]) expect(outcome(await f.run({ argv: [path], toolchain: { path, sha256: base.toolchain.sha256 } }))).toBe("not_run:toolchain_mismatch");
  const link = join(folder(), "link");
  expect(spawnSync("/bin/ln", ["-s", f.dir, link]).status).toBe(0);
  for (const source of [join(root, "absent"), TOOL, link, `${f.dir}/`, "relative", "/a\0b"]) {
    expect([source, outcome(await runSandboxed(source, base, signal(), { bwrap: join(f.dir, "bwrap") }))]).toEqual([source, "not_run:source_unusable"]);
  }
  expect(f.calls()).toBe(0);
});

test("샌드박스: 이미 취소됐거나 소스와 도구를 읽는 사이 취소되면 aborted이고 bwrap을 부르지 않는다", async () => {
  const f = fake(PASS);
  expect(outcome(await f.run({}, {}, AbortSignal.abort()))).toBe("not_run:aborted");
  const during = new AbortController();
  const running = f.run({}, {}, during.signal);
  during.abort();
  expect(outcome(await running)).toBe("not_run:aborted");
  // 도구를 다 읽고 digest를 견주는 때에 취소한다.
  const read = new AbortController();
  const toolchain = {
    path: TOOL,
    get sha256() {
      read.abort();
      return base.toolchain.sha256;
    },
  };
  expect(outcome(await f.run({ toolchain }, {}, read.signal))).toBe("not_run:aborted");
  expect(read.signal.aborted).toBe(true);
  expect(f.calls()).toBe(0);
});

test("샌드박스: bwrap이 없거나 실행할 수 없으면 sandbox_unavailable이다", async () => {
  const f = fake(PASS);
  expect(outcome(await f.run({}, { bwrap: join(root, "absent") }))).toBe("not_run:sandbox_unavailable");
  chmodSync(join(f.dir, "bwrap"), 0o644);
  expect(outcome(await f.run())).toBe("not_run:sandbox_unavailable");
});

test("샌드박스: 표식 없이 끝나면 0이어도 sandbox_unavailable이고 통과가 아니다", async () => {
  for (const body of ["exit 0", `echo '{ "child-pid": 9 }' >&3; echo '{ "exit-code": 0 }' >&3; echo ok; exit 0`, "echo 'bwrap: No permissions' >&2; exit 1"]) {
    expect([body, await fake(body).run()]).toEqual([body, { state: "not_run", reason: "sandbox_unavailable" }]);
  }
});

test("샌드박스: 표식 뒤의 끝은 fd 3의 코드, bwrap의 코드, 모름 차례로 읽는다", async () => {
  const cases = [
    [PASS, "exited:0"],
    [`${STARTED} echo '{ "exit-code": 1 }' >&3; exit 0`, "exited:1"],
    [`${STARTED} exit 3`, "exited:3"],
    // 자기 자신만 끝낸다.
    [`${STARTED} kill -KILL $$`, "exit_unknown"],
    // 표식의 일부만 왔다: 시작했을 수 있지만 그 코드는 명령의 것이 아니다.
    [`printf payl >&4; echo '{ "exit-code": 0 }' >&3; exit 0`, "exit_unknown"],
    // 표식 없이 끝났는데 fd 4를 쥔 것이 남아 표식의 유무를 모른다.
    ["/usr/bin/sleep 2 & exit 0", "exit_unknown"],
  ] as const;
  for (const [body, expected] of cases) expect([body, outcome(await fake(body).run({}, { drainMs: 200 }))]).toEqual([body, expected]);
});

test("샌드박스: 표식 뒤 끝나지 않으면 timed_out, SIGKILL 뒤에도 파이프를 쥔 것이 남으면 stop_unconfirmed다", async () => {
  expect(outcome(await fake(`${STARTED} exec /usr/bin/sleep 20`).run({ timeoutMs: 1_000 }))).toBe("timed_out");
  expect(outcome(await fake(`${STARTED} /usr/bin/sleep 5; exit 0`).run({ timeoutMs: 1_000 }, { drainMs: 200 }))).toBe("stop_unconfirmed");
});

test("샌드박스: 표식 전에 멈추면 허락하지 않아 not_run이고, 끝을 확인하지 못하면 stop_unconfirmed다", async () => {
  const hang = "exec /usr/bin/sleep 20";
  expect(outcome(await fake(hang).run({ timeoutMs: 100 }, { drainMs: 200 }))).toBe("not_run:sandbox_unavailable");
  const aborted = async (body: string, drainMs: number) => {
    const f = fake(body);
    const controller = new AbortController();
    const running = f.run({}, { drainMs }, controller.signal);
    await until(() => f.calls() > 0, "가짜 bwrap이 불리지 않았다");
    controller.abort();
    return { result: outcome(await running), dir: f.dir };
  };
  expect((await aborted(hang, 200)).result).toBe("not_run:aborted");
  expect((await aborted("/usr/bin/sleep 5; exit 0", 200)).result).toBe("stop_unconfirmed");
  // 멈추기로 한 뒤에 준비가 끝났다. 표식이 와도 명령으로 바뀌지 않는다.
  const late = await aborted('/usr/bin/sleep 0.2; printf payload-start >&4; read -r answer <&4; echo "$answer" > answer; [ "$answer" = go ] || exit 127; exit 0', 10_000);
  expect(late.result).toBe("not_run:aborted");
  expect(readFileSync(join(late.dir, "answer"), "utf8")).toBe("no\n");
});

test("샌드박스: 로그는 stdout과 stderr를 합쳐 상한까지 담고 digest는 담은 것의 값이며, 상한을 넘으면 output_limit이다", async () => {
  const f = fake(`${STARTED} printf 12345; /usr/bin/sleep 0.1; printf 678 >&2; echo '{ "exit-code": 0 }' >&3; exit 0`);
  const whole = await f.run({ outputBytes: 8 });
  expect(outcome(whole)).toBe("exited:0");
  expect(whole).toMatchObject({ logBytes: 8, logDigest: sha256("12345678") });
  expect(text(whole)).toBe("12345678");
  const cut = await f.run({ outputBytes: 7 });
  expect(outcome(cut)).toBe("output_limit");
  expect(cut).toMatchObject({ logBytes: 8, logDigest: sha256("1234567") });
  expect(text(cut)).toBe("1234567");
});

// ---- 실제 bwrap ----

const NAME = "실제 프로세스 검증 샌드박스";
const BWRAP = "/usr/bin/bwrap";
function sandboxProblem(): string | null {
  if (!existsSync(BWRAP)) return `bwrap 없음(${BWRAP})`;
  // 제품의 인자를 쓰지 않는다. 쓰면 제품이 깨진 것을 이 기계의 탓으로 읽고 사례를 빼게 된다.
  const probe = spawnSync(BWRAP, ["--unshare-all", "--ro-bind", "/", "/", "--proc", "/proc", "--dev", "/dev", "--", "/bin/true"], { encoding: "utf8", timeout: 10_000 });
  return probe.status === 0 ? null : `bwrap --unshare-all 실패(status ${String(probe.status)}): ${probe.stderr}`;
}
const problem = sandboxProblem();

function command(tool: string, args: readonly string[], change: Partial<SandboxCommand> = {}): SandboxCommand {
  return { ...base, argv: [tool, ...args], env: {}, outputBytes: 65_536, toolchain: { path: tool, sha256: sha256(readFileSync(tool)) }, ...change };
}
function source(files: Readonly<Record<string, string>> = {}): string {
  const dir = folder();
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
  return dir;
}
const script = (body: string, change: Partial<SandboxCommand> = {}) => runSandboxed(source({ "run.sh": body }), command("/bin/sh", ["run.sh"], change), signal());

// 이 인자를 가진 프로세스의 수. 인자는 부르는 쪽이 시험마다 다르게 만든다.
const holding = (mark: string) =>
  readdirSync("/proc").filter((pid) => {
    if (!/^\d+$/.test(pid)) return false;
    try {
      return readFileSync(`/proc/${pid}/cmdline`, "latin1").split("\0").includes(mark);
    } catch {
      return false;
    }
  }).length;
const seconds = (whole: number) => `${whole}.${process.pid}${made++}`;
const appears = (mark: string) => until(() => holding(mark) > 0, "안의 프로세스가 뜨지 않았다");

if (problem !== null) {
  console.warn(`${NAME} 시험을 돌리지 않았다: ${problem}`);
  if (process.env.OLIVE_REQUIRE_BWRAP === "1") {
    test(`${NAME}: bwrap을 써야 한다(OLIVE_REQUIRE_BWRAP=1)`, () => {
      expect(problem).toBeNull();
    });
  }
} else {
  test(`${NAME} 종료 코드: 0과 1이 그대로 오고 명령은 정한 작업 폴더에서 돈다`, async () => {
    expect(outcome(await script("exit 0"))).toBe("exited:0");
    expect(outcome(await script("exit 1"))).toBe("exited:1");
    const dir = source();
    mkdirSync(join(dir, "sub"));
    const where = await runSandboxed(dir, command("/usr/bin/pwd", [], { cwd: "sub" }), signal());
    expect([outcome(where), text(where)]).toEqual(["exited:0", "/source/sub\n"]);
  });

  test(`${NAME} 네트워크: lo 밖의 장치가 없고 호스트의 TCP에 닿지 못한다`, async () => {
    let accepted = 0;
    const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { open: (socket) => void (accepted++, socket.end()), data() {} } });
    try {
      const reach = `await Bun.connect({ hostname: "127.0.0.1", port: ${server.port}, socket: { data() {} } }).then(() => "reached", () => "refused")`;
      const probe = `const devices = (await Bun.file("/proc/net/dev").text()).split("\\n").slice(2).filter(Boolean).map((line) => line.split(":")[0].trim());
console.log(JSON.stringify({ devices, reach: ${reach} }));`;
      const dir = source({ "probe.ts": probe });
      const tool = realpathSync(process.execPath);
      // 대조군: 같은 코드가 밖에서는 닿는다.
      const outside = Bun.spawn([tool, join(dir, "probe.ts")], { stdout: "pipe" });
      expect(JSON.parse(await new Response(outside.stdout).text()).reach).toBe("reached");
      expect(accepted).toBe(1);
      const inside = await runSandboxed(dir, command(tool, ["probe.ts"], { scratchBytes: 67_108_864 }), signal());
      expect([outcome(inside), JSON.parse(text(inside))]).toEqual(["exited:0", { devices: ["lo"], reach: "refused" }]);
      expect(accepted).toBe(1);
    } finally {
      server.stop(true);
    }
  });

  test(`${NAME} 쓰기: 소스·뿌리·/dev에는 쓰지 못하고 /scratch에는 상한까지만 쓴다`, async () => {
    const dir = source({
      "run.sh": `for path in /source/x /x /dev/x /dev/shm/x /usr/x /scratch/x /tmp/x; do if (: > $path) 2>/dev/null; then echo "$path ok"; else echo "$path no"; fi; done
if /usr/bin/head -c 4194304 /dev/zero > /scratch/full 2>/dev/null; then echo full ok; else echo full no; fi
if /usr/bin/head -c 1 /dev/zero >> /scratch/full 2>/dev/null; then echo more ok; else echo more no; fi`,
    });
    const result = await runSandboxed(dir, command("/bin/sh", ["run.sh"]), signal());
    expect(outcome(result)).toBe("exited:0");
    expect(text(result).trim().split("\n")).toEqual(["/source/x no", "/x no", "/dev/x no", "/dev/shm/x no", "/usr/x no", "/scratch/x ok", "/tmp/x ok", "full ok", "more no"]);
    expect(readdirSync(dir)).toEqual(["run.sh"]);
  });

  test(`${NAME} 남은 자식: 배경 자식을 두고 끝나거나 시간이 다 되면 그 자식도 없다`, async () => {
    for (const [last, change, expected] of [
      ["/usr/bin/sleep 0.5; exit 0", {}, "exited:0"],
      ["/usr/bin/sleep 30", { timeoutMs: 2_000 }, "timed_out"],
    ] as const) {
      const mark = seconds(60);
      const running = script(`/usr/bin/setsid /usr/bin/sleep ${mark} </dev/null >/dev/null 2>&1 &\n${last}`, change);
      await appears(mark);
      expect(outcome(await running)).toBe(expected);
      expect(holding(mark), expected).toBe(0);
    }
  });

  test(`${NAME} 준비 중 취소: 어느 때에 취소해도 명령이 남지 않는다`, async () => {
    const dir = source();
    const ends = new Set<string>();
    const mark = seconds(20);
    const sleeper = command("/usr/bin/sleep", [mark]);
    for (let at = 0; at < 80; at++) {
      const controller = new AbortController();
      // 바쁜 기계에서 준비가 오래 걸려도 SIGKILL로 넘어가지 않게 넉넉히 준다.
      const running = runSandboxed(dir, sleeper, controller.signal, { drainMs: 10_000 });
      setTimeout(() => controller.abort(), at / 2);
      ends.add(outcome(await running));
      expect(holding(mark), `${at / 2}ms`).toBe(0);
    }
    expect([...ends].filter((end) => end !== "not_run:aborted" && end !== "aborted")).toEqual([]);
  }, 60_000);

  test(`${NAME} 환경: 고정한 이름과 명령의 이름뿐이고 부모의 값이 없다`, async () => {
    const sample = "olive-sandbox-parent-sample";
    process.env.OLIVE_SANDBOX_SAMPLE = sample;
    try {
      const result = await script("/usr/bin/env; /usr/bin/tr '\\0' '\\n' < /proc/1/environ", { env: { CI: "1" } });
      // PWD는 bwrap이 작업 폴더로 옮기며 스스로 둔다.
      expect(text(result).trim().split("\n").sort()).toEqual(["CI=1", "HOME=/scratch/home", "LANG=C.UTF-8", "PATH=/usr/local/bin:/usr/bin:/bin", "PWD=/source", "TMPDIR=/scratch/tmp"]);
    } finally {
      delete process.env.OLIVE_SANDBOX_SAMPLE;
    }
  });

  test(`${NAME} 멈추기: 출력 초과는 output_limit, 실행 중 취소는 aborted다`, async () => {
    const flood = await runSandboxed(source(), command("/usr/bin/yes", [], { outputBytes: 1_001 }), signal());
    expect(outcome(flood)).toBe("output_limit");
    expect(text(flood)).toBe("y\n".repeat(501).slice(0, 1_001));
    const mark = seconds(60);
    const controller = new AbortController();
    // 셸이 띄운 자식이 보이면 명령은 확실히 시작했다.
    const running = runSandboxed(source({ "run.sh": `/usr/bin/sleep ${mark}; exit 0` }), command("/bin/sh", ["run.sh"]), controller.signal);
    await appears(mark);
    controller.abort();
    expect(outcome(await running)).toBe("aborted");
    expect(holding(mark)).toBe(0);
  });

  test(`${NAME} 작업 폴더: 소스에 없는 폴더면 sandbox_unavailable이다`, async () => {
    expect(outcome(await runSandboxed(source(), command("/usr/bin/true", [], { cwd: "absent" }), signal()))).toBe("not_run:sandbox_unavailable");
  });

  test(`${NAME} 상태 통로: 명령은 fd 3과 4를 받지 못해 판정을 바꾸지 못한다`, async () => {
    const forged = await script(`for fd in 3 4; do if (echo '{ "exit-code": 0 }' >&$fd) 2>/dev/null; then echo "$fd open"; else echo "$fd closed"; fi; done; exit 5`);
    expect([outcome(forged), text(forged)]).toEqual(["exited:5", "3 closed\n4 closed\n"]);
    // 목록의 3은 ls가 그 폴더를 읽으려고 연 것이다. 우리 프로세스가 연 다른 파일도 넘어가지 않는다.
    expect(text(await runSandboxed(source(), command("/usr/bin/ls", ["/proc/self/fd"]), signal()))).toBe("0\n1\n2\n3\n");
  });
}
