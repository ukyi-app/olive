// 고정 명령 하나를 네트워크 없는 bwrap 안에서 돌리고 결과를 닫힌 모양으로 돌려준다. 이 폴더에서 프로세스를 띄우는 단 한 자리다.
// 샌드박스 없이 돌리는 길은 없고 다시 시도하지도 않는다. 결과를 읽는 법과 표식의 까닭은 sandbox.md에 있다.
import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, realpath, stat } from "node:fs/promises";
import type { Duplex, Readable } from "node:stream";
import { isAbsolute, join, normalize } from "node:path";

export interface SandboxCommand {
  // argv[0]은 toolchain.path와 같다.
  readonly argv: readonly [string, ...string[]];
  // 소스 기준 상대 경로. "."은 뿌리다.
  readonly cwd: string;
  readonly timeoutMs: number;
  // stdout과 stderr의 합.
  readonly outputBytes: number;
  readonly scratchBytes: number;
  readonly env: Readonly<Record<string, string>>;
  readonly toolchain: { readonly path: string; readonly sha256: string };
}

export type NotRunReason = "aborted" | "command_invalid" | "source_unusable" | "toolchain_mismatch" | "sandbox_unavailable";

export type SandboxEnd =
  | { readonly kind: "exited"; readonly code: number }
  | { readonly kind: "timed_out" }
  | { readonly kind: "output_limit" }
  | { readonly kind: "aborted" }
  | { readonly kind: "exit_unknown" }
  | { readonly kind: "stop_unconfirmed" };

// not_run은 명령이 한 번도 시작되지 않았다고 확인된 것이다. 모르면 ran이다.
export type SandboxResult =
  | { readonly state: "not_run"; readonly reason: NotRunReason }
  | { readonly state: "ran"; readonly end: SandboxEnd; readonly log: Uint8Array; readonly logBytes: number; readonly logDigest: string };

export interface SandboxDeps {
  readonly bwrap: string;
  // 끝난 뒤 파이프가 닫히기를 기다리는 시간. 준비 중에 멈출 때 bwrap이 스스로 끝나기를 기다리는 시간이기도 하다.
  readonly drainMs: number;
  // SIGKILL 뒤 끝을 기다리는 시간.
  readonly exitWaitMs: number;
}
const DEFAULTS: SandboxDeps = { bwrap: "/usr/bin/bwrap", drainMs: 500, exitWaitMs: 5_000 };

// 이보다 큰 값을 주면 setTimeout이 곧바로 울린다.
const TIMER_MAX_MS = 2 ** 31 - 1;
const SOURCE = "/source";
const SCRATCH = "/scratch";
// 빈 루트에 올리는 목록. 이 값이 읽을 수 있는 것의 경계다.
const SYSTEM_RO = ["/usr", "/bin", "/lib", "/lib64", "/etc/ld.so.cache", "/etc/alternatives"];
const FIXED_ENV = { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: `${SCRATCH}/home`, TMPDIR: `${SCRATCH}/tmp`, LANG: "C.UTF-8" };

const STATUS_FD = 3;
const START_FD = 4;
const START_MARK = "payload-start";
const GO = "go";
// bwrap이 준비를 다 마치고 실행하는 고정 셸이다. 표식을 쓰고, 허락을 받고, fd 4를 닫은 뒤 명령으로 바뀐다.
// 허락을 기다리는 까닭: --die-with-parent는 bwrap의 준비가 끝나야 걸린다. 준비 중에 바깥 bwrap을 끝내면 안쪽은 고아로 남아 여기까지 온다.
const START_SHIM = `[ -x "$0" ] || exit 127; printf ${START_MARK} >&${START_FD} || exit 127; read -r answer <&${START_FD} || exit 127; [ "$answer" = ${GO} ] || exit 127; exec ${START_FD}>&-; exec "$0" "$@"`;

function plainAbsolute(path: string): boolean {
  return isAbsolute(path) && normalize(path) === path;
}

// 쓸 수 없는 명령이면 그 까닭, 쓸 수 있으면 null.
export function commandProblem(command: SandboxCommand): string | null {
  for (const name of ["timeoutMs", "outputBytes", "scratchBytes"] as const) {
    if (!Number.isSafeInteger(command[name]) || command[name] <= 0) return `${name}이(가) 양의 안전 정수가 아니다`;
  }
  if (command.timeoutMs > TIMER_MAX_MS) return "timeoutMs가 타이머의 상한을 넘는다";
  if (command.argv.some((value) => value.includes("\0"))) return "argv에 널 글자가 있다";
  if (!plainAbsolute(command.toolchain.path)) return "도구 경로가 정규화된 절대 경로가 아니다";
  if (command.argv[0] !== command.toolchain.path) return "argv[0]이 도구 경로와 다르다";
  const { cwd } = command;
  if (cwd.includes("\0")) return "cwd에 널 글자가 있다";
  if (cwd !== "." && cwd.split("/").some((part) => part === "" || part === "." || part === "..")) return "cwd가 정규화된 상대 경로가 아니다";
  for (const [name, value] of Object.entries(command.env)) {
    if (!/^[A-Z_][A-Z0-9_]*$/.test(name)) return "환경 이름이 대문자·숫자·밑줄이 아니다";
    if (Object.hasOwn(FIXED_ENV, name) || name.startsWith("LD_")) return `환경 ${name}은(는) 덮을 수 없다`;
    if (value.includes("\0")) return "환경 값에 널 글자가 있다";
  }
  return null;
}

export function sandboxArgv(source: string, command: SandboxCommand): string[] {
  const tool = command.toolchain.path;
  return [
    "--unshare-all", "--die-with-parent", "--new-session", "--cap-drop", "ALL", "--hostname", "verifier", "--clearenv",
    ...Object.entries({ ...FIXED_ENV, ...command.env }).flatMap(([name, value]) => ["--setenv", name, value]),
    ...SYSTEM_RO.flatMap((path) => ["--ro-bind-try", path, path]),
    "--proc", "/proc", "--dev", "/dev",
    "--size", String(command.scratchBytes), "--tmpfs", SCRATCH,
    "--dir", `${SCRATCH}/home`, "--dir", `${SCRATCH}/tmp`, "--symlink", `${SCRATCH}/tmp`, "/tmp",
    "--ro-bind", source, SOURCE,
    ...(tool.startsWith("/usr/") || tool.startsWith("/bin/") ? [] : ["--ro-bind", tool, tool]),
    // bwrap의 빈 루트와 /dev는 크기 제한 없는 쓰기 가능 tmpfs다. 닫지 않으면 /scratch 밖에 상한 없이 쓸 수 있다.
    "--remount-ro", "/dev", "--remount-ro", "/",
    "--chdir", join(SOURCE, command.cwd),
    "--json-status-fd", String(STATUS_FD),
    "--", "/bin/sh", "-c", START_SHIM, ...command.argv,
  ];
}

async function sourceUsable(source: string): Promise<boolean> {
  try {
    return isAbsolute(source) && (await lstat(source)).isDirectory() && (await realpath(source)) === source;
  } catch {
    return false;
  }
}

async function toolchainMatches(toolchain: SandboxCommand["toolchain"]): Promise<boolean> {
  try {
    // 이름 있는 파이프를 열면 상대를 끝없이 기다린다.
    if (!(await stat(toolchain.path)).isFile()) return false;
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(toolchain.path)) hash.update(chunk as Buffer);
    return hash.digest("hex") === toolchain.sha256;
  } catch {
    return false;
  }
}

// bwrap의 상태 출력은 한 줄에 JSON 하나다. 명령의 종료 코드가 든 줄은 명령이 끝난 뒤에만 나온다.
function reportedCode(status: string): number | null {
  for (const line of status.split("\n")) {
    try {
      const code = (JSON.parse(line) as { "exit-code"?: unknown } | null)?.["exit-code"];
      if (Number.isSafeInteger(code)) return code as number;
    } catch {
      // 빈 줄이나 쓰다 만 줄
    }
  }
  return null;
}

const notRun = (reason: NotRunReason): SandboxResult => ({ state: "not_run", reason });

export async function runSandboxed(source: string, command: SandboxCommand, signal: AbortSignal, deps: Partial<SandboxDeps> = {}): Promise<SandboxResult> {
  const settings = { ...DEFAULTS, ...deps };
  if (signal.aborted) return notRun("aborted");
  if (commandProblem(command) !== null) return notRun("command_invalid");
  if (!(await sourceUsable(source))) return notRun(signal.aborted ? "aborted" : "source_unusable");
  if (!(await toolchainMatches(command.toolchain))) return notRun(signal.aborted ? "aborted" : "toolchain_mismatch");
  // 여기서 띄우기까지 await를 두지 않는다. 두면 그 사이의 취소가 명령을 띄운다.
  if (signal.aborted) return notRun("aborted");
  let child: ChildProcess;
  try {
    child = spawn(settings.bwrap, sandboxArgv(source, command), { env: {}, stdio: ["ignore", "pipe", "pipe", "pipe", "pipe"] });
  } catch {
    return notRun("sandbox_unavailable");
  }
  // 띄우지 못한 까닭은 error 사건으로도 온다. 듣는 쪽이 없으면 예외가 된다.
  child.on("error", () => {});
  if (child.pid === undefined) return notRun("sandbox_unavailable");
  return watch(child, command, signal, settings);
}

function watch(child: ChildProcess, command: SandboxCommand, signal: AbortSignal, settings: SandboxDeps): Promise<SandboxResult> {
  return new Promise((resolve) => {
    const start = child.stdio[START_FD] as Duplex;
    const kept: Buffer[] = [];
    let keptBytes = 0;
    let logBytes = 0;
    let status = "";
    let mark = "";
    // 허락을 보냈으면 "go", 멈추기로 해서 거절했으면 "no". 한 번만 정한다.
    let answer: "go" | "no" | null = null;
    let killed = false;
    let exited = false;
    let exitCode: number | null = null;
    const stopped = { aborted: false, output_limit: false, timed_out: false };
    let waiting: ReturnType<typeof setTimeout> | undefined;

    const reply = (value: "go" | "no") => {
      answer = value;
      start.write(`${value}\n`);
    };
    const kill = () => {
      if (exited || killed) return;
      killed = true;
      clearTimeout(waiting);
      waiting = setTimeout(settle, settings.exitWaitMs);
      child.kill("SIGKILL");
    };
    const stop = (why: keyof typeof stopped) => {
      stopped[why] = true;
      if (exited || killed) return;
      if (answer === "go") return kill();
      if (answer === "no") return;
      // 준비 중에 SIGKILL을 보내면 안쪽이 남는다. 거절을 먼저 보내 스스로 끝나게 하고, 끝나지 않을 때만 보낸다.
      reply("no");
      waiting = setTimeout(kill, settings.drainMs);
    };

    const open = new Set<Readable>();
    const read = (stream: Readable, onData: (chunk: Buffer) => void) => {
      open.add(stream);
      const closed = () => {
        open.delete(stream);
        if (exited && open.size === 0) settle();
      };
      stream.on("data", onData);
      stream.once("end", closed);
      // 상대가 우리의 답을 읽지 않고 끝나면 end 대신 ECONNRESET이 온다. 그 밖의 오류는 닫혔다는 증거가 아니다.
      stream.on("error", (error: NodeJS.ErrnoException) => {
        if (error.code === "ECONNRESET") closed();
      });
    };
    const onOutput = (chunk: Buffer) => {
      logBytes += chunk.length;
      const part = chunk.subarray(0, command.outputBytes - keptBytes);
      if (part.length > 0) kept.push(part);
      keptBytes += part.length;
      if (logBytes > command.outputBytes && !stopped.output_limit) stop("output_limit");
    };
    read(child.stdout!, onOutput);
    read(child.stderr!, onOutput);
    read(child.stdio[STATUS_FD] as Readable, (chunk) => {
      if (status.length < 16_384) status += chunk.toString("latin1");
    });
    read(start, (chunk) => {
      if (mark.length < 64) mark += chunk.toString("latin1");
      if (mark === START_MARK && answer === null && !exited) reply("go");
    });

    const timer = setTimeout(() => stop("timed_out"), command.timeoutMs);
    const onAbort = () => stop("aborted");
    signal.addEventListener("abort", onAbort, { once: true });
    // Bun은 exit와 close를 fd 3·4의 남은 자료보다 먼저 낸다. 그래서 close가 아니라 파이프마다의 끝을 기다린다.
    child.once("exit", (code) => {
      exited = true;
      exitCode = code;
      clearTimeout(timer);
      clearTimeout(waiting);
      signal.removeEventListener("abort", onAbort);
      if (open.size === 0) settle();
      else waiting = setTimeout(settle, settings.drainMs);
    });

    let settled = false;
    function settle(): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(waiting);
      signal.removeEventListener("abort", onAbort);
      const result = judge();
      for (const stream of open) stream.destroy();
      child.unref();
      resolve(result);
    }

    function judge(): SandboxResult {
      // SIGKILL 뒤에도 파이프를 쥔 것이 있으면 안쪽이 남아 있다.
      const unconfirmed = !exited || (killed && open.size > 0);
      // 거절했으면 뒤늦게 온 표식은 시작이 아니다. 허락 없이는 명령으로 바뀌지 않는다.
      const unstarted = answer === "no" || (mark === "" && !open.has(start));
      if (unstarted && !unconfirmed) return notRun(stopped.aborted ? "aborted" : "sandbox_unavailable");
      const log = new Uint8Array(Buffer.concat(kept, keptBytes));
      const logDigest = createHash("sha256").update(log).digest("hex");
      return { state: "ran", end: end(unconfirmed), log, logBytes, logDigest };
    }

    function end(unconfirmed: boolean): SandboxEnd {
      if (unconfirmed) return { kind: "stop_unconfirmed" };
      for (const kind of ["aborted", "output_limit", "timed_out"] as const) if (stopped[kind]) return { kind };
      const code = reportedCode(status) ?? exitCode;
      // 표식이 온전하지 않아 허락하지 않은 실행의 코드는 명령의 것이 아니다.
      return answer === "go" && code !== null ? { kind: "exited", code } : { kind: "exit_unknown" };
    }
  });
}
