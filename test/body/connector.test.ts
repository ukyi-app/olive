// MCP 연결기 감시(src/body/connector.ts)의 판정. 기대값의 근거: proc(5)의 /proc/<pid>/stat 꼴(셋째 칸 상태, 넷째 칸 부모, 스물두째 칸 시작 시각),
// 끝난 프로세스의 읽기는 ENOENT·ESRCH라는 것, 그리고 헛판정이 멀쩡한 세션을 되풀이해 끝내므로 분명하지 않으면 끝내지 않는다는 요구다.
// 실제 프로세스로 보는 사례는 test/body/init.test.ts에 있다.
import { expect, test } from "bun:test";
import { CONNECTOR_PATH, CONNECTOR_WATCH } from "../../src/body/config.ts";
import { type ConnectorFind, type ConnectorLook, type ConnectorLost, findConnector, lookAtConnector, type ProcReader, watchConnector } from "../../src/body/connector.ts";

const CLAUDE = 20;

interface Fake {
  readonly ppid: number;
  readonly argv0: string;
  readonly state?: string;
  readonly start?: string;
}
const statLine = (pid: number, p: Fake) => `${pid} (olive (mcp) x) ${p.state ?? "S"} ${p.ppid} ${"0 ".repeat(17)}${p.start ?? "777"} 0 0\n`;
const errno = (code: string) => Object.assign(new Error(code), { code });

// 프로세스 표로 만든 /proc. fail은 읽기마다 던질 오류를 정한다("names", "stat:<pid>", "cmdline:<pid>").
function fakeProc(table: Record<number, Fake>, fail: Record<string, string> = {}): ProcReader {
  const check = (key: string) => {
    if (fail[key] !== undefined) throw errno(fail[key]);
  };
  const entry = (pid: number) => {
    const found = table[pid];
    if (found === undefined) throw errno("ENOENT");
    return found;
  };
  return {
    names: () => (check("names"), ["self", "stat", "1", ...Object.keys(table)]),
    stat: (pid) => (check(`stat:${pid}`), pid === "self" || pid === 1 ? statLine(1, { ppid: 0, argv0: "init" }) : statLine(pid, entry(pid))),
    cmdline: (pid) => (check(`cmdline:${pid}`), `${entry(pid).argv0}\0--flag\0`),
  };
}

test("연결기 찾기: Claude의 자식이고 argv[0]이 연결기 경로인 살아 있는 프로세스만 찾는다", () => {
  const mine: Fake = { ppid: CLAUDE, argv0: CONNECTOR_PATH, start: "4242" };
  const others: Record<number, Fake> = {
    [CLAUDE]: { ppid: 1, argv0: "/opt/claude/claude" },
    21: { ppid: CLAUDE, argv0: "/bin/sh" },
    22: { ppid: 1, argv0: CONNECTOR_PATH },
    23: { ppid: CLAUDE, argv0: CONNECTOR_PATH, state: "Z" },
  };
  expect(findConnector(CLAUDE, fakeProc(others))).toEqual({ kind: "none" });
  expect(findConnector(CLAUDE, fakeProc({ ...others, 31: mine }))).toEqual({ kind: "found", connector: { pid: 31, start: "4242" } });
});

test("연결기 찾기: 읽는 사이 끝난 프로세스는 없는 것이고, 그 밖의 읽기 오류가 있으면 없다고 하지 않고 모름이다", () => {
  const table: Record<number, Fake> = { 31: { ppid: CLAUDE, argv0: CONNECTOR_PATH } };
  for (const code of ["ENOENT", "ESRCH"]) {
    expect(findConnector(CLAUDE, fakeProc(table, { "stat:31": code })), code).toEqual({ kind: "none" });
    expect(findConnector(CLAUDE, fakeProc(table, { "cmdline:31": code })), code).toEqual({ kind: "none" });
  }
  for (const key of ["names", "stat:31", "cmdline:31"]) expect(findConnector(CLAUDE, fakeProc(table, { [key]: "EMFILE" })), key).toEqual({ kind: "unknown" });
});

test("연결기 다시 보기: 없음·좀비·시작 시각이 다름은 사라짐, 읽기 오류와 /proc 전체가 안 보임은 모름이다", () => {
  const seen = { pid: 31, start: "777" };
  const at = (p: Partial<Fake>) => fakeProc({ 31: { ppid: CLAUDE, argv0: CONNECTOR_PATH, ...p } });
  expect(lookAtConnector(seen, at({}))).toBe("alive");
  // 멈춘(T) 프로세스는 죽지 않았다.
  expect(lookAtConnector(seen, at({ state: "T" }))).toBe("alive");
  expect(lookAtConnector(seen, at({ state: "Z" }))).toBe("gone");
  expect(lookAtConnector(seen, at({ start: "778" }))).toBe("gone");
  expect(lookAtConnector(seen, fakeProc({}))).toBe("gone");
  expect(lookAtConnector(seen, fakeProc({}, { "stat:31": "ESRCH" }))).toBe("gone");
  expect(lookAtConnector(seen, fakeProc({}, { "stat:31": "EMFILE" }))).toBe("unknown");
  expect(lookAtConnector(seen, fakeProc({}, { "stat:self": "ENOENT" }))).toBe("unknown");
  expect(lookAtConnector(seen, { ...at({}), stat: () => "" })).toBe("unknown");
});

// 감시 하나를 가짜 시계로 돌린다. finds·looks는 차례마다의 답이고 다 쓰면 마지막 답을 되풀이한다.
function watching(finds: ConnectorFind["kind"][], looks: ConnectorLook[]) {
  const timers: { at: number; fire: () => void }[] = [];
  const state = { now: 0, lost: null as ConnectorLost | null, lostAt: -1, logs: [] as string[], finds: 0, looks: 0 };
  const nth = <T,>(list: readonly T[], n: number) => list[Math.min(n, list.length - 1)]!;
  const watch = watchConnector({
    find: () => {
      const kind = nth(finds, state.finds++);
      return kind === "found" ? { kind, connector: { pid: 31, start: "777" } } : { kind };
    },
    look: () => nth(looks, state.looks++),
    timing: CONNECTOR_WATCH,
    setTimer: (ms, fire) => {
      const timer = { at: state.now + ms, fire };
      timers.push(timer);
      return () => void (timers.includes(timer) && timers.splice(timers.indexOf(timer), 1));
    },
    log: (line) => state.logs.push(line),
  });
  void watch.lost.then((lost) => ((state.lost = lost), (state.lostAt = state.now)));
  const run = async (ms: number) => {
    const end = state.now + ms;
    for (;;) {
      const next = timers.filter((timer) => timer.at <= end).sort((a, b) => a.at - b.at)[0];
      if (next === undefined) break;
      timers.splice(timers.indexOf(next), 1);
      state.now = next.at;
      next.fire();
      await Promise.resolve();
      await Promise.resolve();
    }
    state.now = end;
  };
  return { state, watch, run };
}

test("연결기 감시: 살아 있는 동안에는 하루가 지나도 끝내지 않고, 사라지면 유예 뒤 한 번 알린다", async () => {
  const day = 86_400_000;
  const alive = watching(["none", "found"], ["alive"]);
  await alive.run(day);
  expect(alive.state.lost).toBeNull();
  const dies = watching(["found"], ["alive", "alive", "gone"]);
  await dies.run(day);
  expect(dies.state.lost).toEqual({ kind: "gone", pid: 31 });
  expect(dies.state.lostAt).toBe(CONNECTOR_WATCH.findEveryMs + 3 * CONNECTOR_WATCH.watchEveryMs + CONNECTOR_WATCH.settleMs);
  // 바깥 연결이 답하지 않을 때 Claude Code 2.1.348이 연결기를 끝낸 뒤 스스로 끝나기까지 잰 가장 긴 시간(2,056ms)보다 넉넉해야 한다.
  expect(CONNECTOR_WATCH.settleMs).toBeGreaterThanOrEqual(2_056 + 500);
});

test("연결기 감시: 한 번도 보이지 않으면 상한에서 알린다. 상한 직전에 보이면 알리지 않는다", async () => {
  const never = watching(["none"], []);
  await never.run(CONNECTOR_WATCH.findLimitMs - 1);
  expect(never.state.lost).toBeNull();
  await never.run(1);
  expect(never.state.lost).toEqual({ kind: "never_seen" });
  const tries = CONNECTOR_WATCH.findLimitMs / CONNECTOR_WATCH.findEveryMs;
  const late = watching([...Array<"none">(tries - 1).fill("none"), "found"], ["alive"]);
  await late.run(CONNECTOR_WATCH.findLimitMs * 3);
  expect(late.state.lost).toBeNull();
});

test("연결기 감시: /proc을 읽지 못한 차례는 몇 번이든 끝낼 근거가 되지 않고, 다시 읽히면 이어 본다. 로그는 한 번이다", async () => {
  const blind = watching(["unknown"], []);
  await blind.run(CONNECTOR_WATCH.findLimitMs * 3);
  expect(blind.state.lost).toBeNull();
  expect(blind.state.logs).toEqual(["/proc을 읽지 못해 MCP 연결기가 살아 있는지 모른다. 다시 본다"]);
  const blinks = watching(["found"], ["alive", "unknown", "alive"]);
  await blinks.run(CONNECTOR_WATCH.findLimitMs * 3);
  expect(blinks.state.lost).toBeNull();
  const dies = watching(["found"], ["unknown", "unknown", "gone"]);
  await dies.run(CONNECTOR_WATCH.findLimitMs);
  expect(dies.state.lost).toEqual({ kind: "gone", pid: 31 });
});

test("연결기 감시: 그만두면 사라짐을 본 뒤의 유예 중이어도 알리지 않고 더 보지 않는다", async () => {
  const w = watching(["found"], ["gone"]);
  await w.run(CONNECTOR_WATCH.findEveryMs + CONNECTOR_WATCH.watchEveryMs);
  expect(w.state.looks).toBe(1);
  w.watch.cancel();
  await w.run(CONNECTOR_WATCH.findLimitMs);
  expect(w.state.lost).toBeNull();
  expect(w.state.looks).toBe(1);
});
