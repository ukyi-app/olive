// 본체 init의 고아 거두기(src/body/reap.ts). 기대값의 근거: proc(5)의 /proc/<pid>/stat 꼴(셋째 칸 상태, 넷째 칸 부모 pid), 커널이 부모를 잃은
// 후손을 PID namespace의 PID 1에 붙이고 좀비는 그 PID 1이 기다릴 때까지 남긴다는 것, 본체 init의 종료 코드 계약(BODY_EXIT, Claude가 스스로
// 끝나면 108이고 로그에 Claude의 종료 코드가 남는다).
// 실제 PID 1 사례는 bwrap --unshare-pid --as-pid-1로 만든 PID namespace 안에서만 띄운다. 본체 init은 신호를 보내지 않고, 시험은 띄운 bwrap
// 자식에게만 그 핸들로 신호를 보내며 --die-with-parent가 안을 거둔다. bwrap이나 user namespace가 없으면(이미지의 test 단계) 그 사례를
// 등록하지 않고 이유를 찍는다. OLIVE_REQUIRE_BWRAP=1이면 쓸 수 없을 때 실패한다.
import { afterEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BODY_EXIT } from "../../src/body/exit.ts";
import { createReaper, orphanZombies, parseStat, type ProcEntry, startReaper } from "../../src/body/reap.ts";
import { offerCredential } from "../../src/session/credential-socket.ts";
import { CREDENTIAL_SOCKET, RELAY_SOCKET } from "../../src/session/relay-layout.ts";
import { scratch, until } from "../executor/support.ts";
import { factsIn, installFakeClaude } from "./fake-claude.ts";

const ME = process.getuid!();
const ENTRY = join(import.meta.dir, "../../src/main/body-init.ts");

const cleanups: (() => unknown)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

test("거두기: /proc stat 줄에서 pid·상태·부모를 읽고, comm에 공백·괄호가 있어도 마지막 괄호 뒤에서 읽는다", () => {
  expect(parseStat("42 (sleep) Z 1 42 42 0 -1 4194564 0 0")).toEqual({ pid: 42, state: "Z", ppid: 1 });
  expect(parseStat("7 (a) Z 1 (b)) S 3 7 7 0")).toEqual({ pid: 7, state: "S", ppid: 3 });
  for (const broken of ["", "x (a) Z 1", "42 sleep Z 1", "42 (a) Z", "42 (a) ZZ 1", "42 (a) Z -1"]) expect(parseStat(broken), broken).toBeNull();
});

test("거두기: 좀비이고 부모가 자신이며 지킬 pid가 아닌 것만 고른다", () => {
  const entries: ProcEntry[] = [
    { pid: 10, ppid: 1, state: "Z" },
    { pid: 11, ppid: 1, state: "S" },
    { pid: 12, ppid: 5, state: "Z" },
    { pid: 13, ppid: 1, state: "Z" },
  ];
  expect(orphanZombies(entries, 1, new Set())).toEqual([10, 13]);
  expect(orphanZombies(entries, 1, new Set([13]))).toEqual([10]);
  expect(orphanZombies(entries, 5, new Set())).toEqual([12]);
});

test("거두기: 지킬 pid(Claude)는 좀비여도 waitpid하지 않는다. 고른 pid만 하나씩 지정해 부르고, 결과를 거둠·실패로 센다", () => {
  const entries: ProcEntry[] = [
    { pid: 20, ppid: 1, state: "Z" },
    { pid: 21, ppid: 1, state: "Z" },
    { pid: 22, ppid: 1, state: "Z" },
  ];
  const called: number[] = [];
  const reaper = createReaper({ self: 1, listProc: () => entries, waitpid: (pid) => (called.push(pid), pid === 22 ? -1 : pid) });
  reaper.keep(21);
  expect(reaper.sweep()).toEqual({ kind: "swept", reaped: 1, failed: 1 });
  expect(called).toEqual([20, 22]);
  expect(called).not.toContain(-1);
  const blind = createReaper({ self: 1, listProc: () => null, waitpid: () => { throw new Error("부르지 않아야 한다"); } });
  expect(blind.sweep()).toEqual({ kind: "proc_unreadable" });
});

test("거두기: PID 1이 아니면 켜지 않고 SIGCHLD 처리기도 걸지 않는다", () => {
  const before = process.listenerCount("SIGCHLD");
  const logs: string[] = [];
  expect(startReaper(process.pid === 1 ? 2 : process.pid, (line) => logs.push(line))).toEqual({ ok: false, reason: "not_pid1" });
  expect(process.listenerCount("SIGCHLD")).toBe(before);
  expect(logs).toEqual([]);
});

// 아래 PID 1 사례는 Claude가 좀비인 순간에 훑기가 도는 경합을 매번 걸지 못한다(Bun이 대개 먼저 거둔다). 그래서 Claude를 지키는 두 연결,
// 진입점이 띄운 pid를 지킬 pid로 넘기는 것과 waitpid가 고른 pid 하나만 지정하는 것을 소스에서 고정한다.
test("정적: 진입점은 Claude의 pid를 지킬 pid로 넘기고, waitpid는 고른 pid 하나만 지정해 부른다(-1로 아무 자식이나 거두지 않는다)", () => {
  const entry = readFileSync(ENTRY, "utf8");
  expect(entry).toContain("const reaping = startReaper(process.pid, log);");
  expect(entry).toContain("onSpawned: reaping.ok ? (pid) => reaping.reaper.keep(pid) : undefined,");
  const reap = readFileSync(join(import.meta.dir, "../../src/body/reap.ts"), "utf8");
  const code = reap.split("\n").filter((line) => !line.trimStart().startsWith("//")).join("\n");
  expect(code).not.toMatch(/waitpid\(\s*-/);
  expect(reap).toContain("return (pid) => libc.symbols.waitpid(pid, status, WNOHANG);");
  expect(reap).toContain("if (ports.waitpid(pid) === pid) reaped++;");
});

// ---- 본체 init이 PID 1(bwrap 안) ----

const BWRAP = "/usr/bin/bwrap";
const wrap = (...command: string[]) => [BWRAP, "--unshare-pid", "--unshare-user", "--new-session", "--die-with-parent", "--dev-bind", "/", "/", "--proc", "/proc", "--as-pid-1", "--", ...command];
function namespaceProblem(): string | null {
  if (!existsSync(BWRAP)) return "bwrap 없음(/usr/bin/bwrap)";
  const probe = wrap("/bin/sh", "-c", "echo $$");
  const result = spawnSync(probe[0]!, probe.slice(1), { encoding: "utf8", timeout: 10_000 });
  if (result.status !== 0 || result.stdout.trim() !== "1") return `bwrap PID namespace 생성 실패(status ${String(result.status)})`;
  return null;
}
const problem = namespaceProblem();

if (problem !== null) {
  console.warn(`본체 init의 PID 1 시험을 돌리지 않았다: ${problem}`);
  if (process.env.OLIVE_REQUIRE_BWRAP === "1") {
    test("거두기 PID 1: bwrap을 써야 한다(OLIVE_REQUIRE_BWRAP=1)", () => {
      expect(problem).toBeNull();
    });
  }
} else {
  test("거두기 PID 1: 본체 init이 PID 1이면 Claude가 떼어 놓은 손자가 끝난 뒤 좀비로 남지 않고, Claude의 종료 코드는 그대로 받아 108로 끝난다", async () => {
    const root = scratch("olive-body-reap-");
    const relayDir = join(root, "relay");
    const bodyDir = join(root, "body");
    const run = randomBytes(16).toString("hex");
    mkdirSync(join(relayDir, run), { recursive: true });
    const claudeBin = installFakeClaude(root, "orphan");
    const handoff = offerCredential({ path: join(relayDir, run, CREDENTIAL_SOCKET), mode: 0o600, uid: ME, value: new TextEncoder().encode("fake-oauth-reap"), chmod: chmodSync });
    cleanups.push(() => handoff.close());
    const state = { screen: "", socket: null as { write(data: string): number } | null };
    const decoder = new TextDecoder();
    const listener = Bun.listen<undefined>({
      unix: join(relayDir, run, RELAY_SOCKET),
      socket: {
        open: (socket) => void (state.socket = socket),
        data: (_socket, chunk) => void (state.screen += decoder.decode(chunk, { stream: true })),
      },
    });
    cleanups.push(() => listener.stop(true));
    const command = wrap(process.execPath, ENTRY, relayDir, bodyDir, claudeBin, String(ME));
    const proc = Bun.spawn(command, { stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH ?? "" } });
    cleanups.push(() => {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
    });
    const output = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]).then(([out, err]) => out + err);
    await until(() => factsIn(state.screen) !== null || proc.exitCode !== null, 10_000);
    const facts = factsIn(state.screen);
    expect(facts, await (proc.exitCode === null ? Promise.resolve("") : output)).not.toBeNull();
    // Claude의 부모가 본체 init이고 그것이 이 공간의 PID 1이다. 손자는 sh가 먼저 끝나 PID 1에 붙는다.
    expect(facts!.ppid).toBe(1);
    expect(facts!.orphan).toBeGreaterThan(1);
    // 손자는 0.2초 뒤 끝난다. 본체 init이 거두지 않으면 상태가 Z로 남아 여기서 시간이 다 된다.
    let lastState = "";
    for (let tries = 0; ; tries++) {
      state.socket!.write("check\n");
      await Bun.sleep(100);
      const replies = [...state.screen.matchAll(/orphan:(\S+)/g)];
      lastState = replies.at(-1)?.[1] ?? "";
      if (lastState === "gone") break;
      if (tries >= 50) throw new Error(`손자가 거둬지지 않았다(마지막 상태 ${lastState})`);
    }
    state.socket!.write("quit\n");
    expect(await proc.exited).toBe(BODY_EXIT.main_exited);
    expect(await output).toContain("Claude가 스스로 끝났다(code 5, signal null)");
  }, 20_000);
}
