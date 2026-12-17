// 시작된 본체의 깨짐 감시(src/session/watch.ts, body-port.ts가 started 뒤에 건다)를 실제 프로세스(가짜 hc·가짜 본체)와 실제 중계 소켓으로 본다.
// 기대값의 근거: 설계 2.6(본체 죽음·중계 끊김 → report_session_broken, 원인 이름은 계약 v1의 SESSION_BROKEN_CAUSES만),
// D-52(스스로 재시작하지 않고 보고만), 작업 계약 2(멈춤 중에는 보고하지 않음), src/body/init.ts(본체 init은 Claude가 끝나면 끝나고
// 중계가 끊겨도 스스로 닫지 않는다: 본체 쪽이 중계를 닫으면 main_exited).
// 시험은 띄운 자식(가짜 본체)에게 그 핸들로만 신호를 보낸다. core는 가짜 hc의 die 파일로 스스로 끝나게 한다.
import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SESSION_BROKEN_CAUSES } from "../../src/contract/v1/index.ts";
import { createBodyProcessPort } from "../../src/session/body-port.ts";
import { RELAY_END } from "../../src/session/relay-layout.ts";
import type { RelayEnd } from "../../src/session/relay-socket.ts";
import type { BodyLaunch } from "../../src/session/start.ts";
import { relayEndBreak, watchBody } from "../../src/session/watch.ts";
import { scratch, until } from "../executor/support.ts";
import { fakeHcFiles, installFakes, spawnFakeBody, startOf } from "./fake-body.ts";

const ME = process.getuid!();
const cleanups: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const realTimer = (ms: number, fire: () => void) => {
  const handle = setTimeout(fire, ms);
  return () => clearTimeout(handle);
};

// 실제 본체 포트를 가짜 hc·가짜 본체로 started까지 띄운다.
async function started() {
  const root = scratch("olive-watch-");
  const { hcBin, bodyScript } = installFakes(root);
  const sessionDir = join(root, "sessions");
  const relayDir = join(root, "relay");
  const cores: { pid: number; start: string | null }[] = [];
  const port = createBodyProcessPort({
    hcBin,
    sessionDir,
    relayDir,
    bodyUid: ME,
    pollMs: 50,
    graceMs: 5_000,
    setTimer: realTimer,
    log: () => {},
    onSpawned: (pid) => cores.push({ pid, start: startOf(pid) }),
  });
  cleanups.push(() => port.stop());
  const body = spawnFakeBody(bodyScript, relayDir);
  cleanups.push(body.kill);
  const launched: BodyLaunch = await port.launch({ runId: randomUUID(), credential: new TextEncoder().encode("fake-credential"), signal: new AbortController().signal });
  if (launched.kind !== "started" || launched.broken === undefined) throw new Error("not started with a watch");
  const run = readdirSync(sessionDir)[0]!;
  const hc = fakeHcFiles(join(sessionDir, run, "home"));
  return { port, body, broken: launched.broken, hc, core: cores[0]!, endFile: join(relayDir, run, RELAY_END) };
}

test("깨짐 감시: 본체가 끝나 중계 연결이 닫히면 중계 프로그램이 relay.end(peer_closed)를 남기고 main_exited다. core는 살아 있다", async () => {
  const s = await started();
  let early: unknown = "pending";
  void s.broken.then((value) => (early = value));
  await Bun.sleep(300);
  // 아무 일이 없으면 풀리지 않는다.
  expect(early).toBe("pending");
  s.body.kill();
  expect(await s.broken).toEqual({ cause: "main_exited", reason: "relay_peer_closed" });
  expect(JSON.parse(readFileSync(s.endFile, "utf8"))).toEqual({ end: "peer_closed" });
  expect(startOf(s.core.pid)).toBe(s.core.start);
});

test("깨짐 감시: core(hc serve)가 끝나면 relay_lost(core_exited)다", async () => {
  const s = await started();
  s.hc.die();
  expect(await s.broken).toEqual({ cause: "relay_lost", reason: "core_exited" });
});

test("깨짐 감시: core는 살아 있고 중계 터미널이 닫히면 중계 프로그램이 relay.end(stopped)를 남기고 relay_lost다", async () => {
  const s = await started();
  s.hc.closeTerminal();
  expect(await s.broken).toEqual({ cause: "relay_lost", reason: "relay_stopped" });
  expect(JSON.parse(readFileSync(s.endFile, "utf8"))).toEqual({ end: "stopped" });
  expect(startOf(s.core.pid)).toBe(s.core.start);
});

test("깨짐 감시: 포트를 멈추면 감시가 먼저 null로 풀리고, 그 뒤 core가 끝나도 깨짐이 아니다", async () => {
  const s = await started();
  await s.port.stop();
  expect(await s.broken).toBeNull();
  await until(() => startOf(s.core.pid) !== s.core.start);
});

test("relay.end 판정: 본체 쪽이 닫음만 main_exited이고 다른 끝·모르는 꼴은 relay_lost다. 원인은 계약 v1의 이름 안에 있다", () => {
  const kinds: Record<RelayEnd["kind"], string> = {
    peer_closed: "main_exited",
    closed: "relay_lost",
    stopped: "relay_lost",
    peer_mismatch: "relay_lost",
    peer_unverified: "relay_lost",
    socket_failed: "relay_lost",
  };
  for (const [kind, cause] of Object.entries(kinds)) expect(relayEndBreak(JSON.stringify({ end: kind })).cause, kind).toBe(cause as never);
  for (const bad of ["", "{", "null", JSON.stringify({ end: "nope" }), JSON.stringify({ end: "peer_closed", more: 1 }), JSON.stringify(["peer_closed"])]) {
    expect(relayEndBreak(bad), bad).toEqual({ cause: "relay_lost", reason: "relay_end_unreadable" });
  }
  for (const cause of ["main_exited", "relay_lost"]) expect(SESSION_BROKEN_CAUSES as readonly string[]).toContain(cause);
});

test("watchBody: relay.end를 읽지 못하면 relay_end_unreadable, 멈춘 뒤에는 더 읽지 않는다", async () => {
  const failing = watchBody({
    coreExited: new Promise(() => {}),
    endFile: "/nonexistent/relay.end",
    pollMs: 5,
    setTimer: realTimer,
    readEnd: () => Promise.reject(new Error("EACCES")),
  });
  expect(await failing.broken).toEqual({ cause: "relay_lost", reason: "relay_end_unreadable" });

  let reads = 0;
  const quiet = watchBody({ coreExited: new Promise(() => {}), endFile: "/x", pollMs: 5, setTimer: realTimer, readEnd: async () => (reads++, null) });
  await until(() => reads >= 2);
  quiet.cancel();
  expect(await quiet.broken).toBeNull();
  const seen = reads;
  await Bun.sleep(50);
  expect(reads).toBeLessThanOrEqual(seen + 1);
  expect(existsSync("/x")).toBe(false);
});
