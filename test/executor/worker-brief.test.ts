// 작업자 실행기가 받은 질문을 역할 프로그램의 stdin에 그대로 넣는지, 질문이 어긋나면 띄우지 않는지. 직접 띄우기와 대리 링크 건너편의 띄우기를 함께 본다.
import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { type BriefInbox, createBriefInbox } from "../../src/executor/brief-inbox.ts";
import { WorkerExecutor } from "../../src/executor/worker.ts";
import { barrier, fromSupervisor, onDiskRun, type Rig, type RigOptions, rig, sha256, start, until } from "./support.ts";

const MAX = 16_384;
const utf8 = (text: string) => new TextEncoder().encode(text);
const MARK = "QUESTION-MARK-7f3a";
// 상한 크기: 여러 바이트 글자를 채우고 남는 자리는 ASCII로 맞춘다.
function full(): Uint8Array {
  const unit = utf8("질문 🧭\n\n");
  const out = new Uint8Array(MAX).fill(0x2e);
  for (let at = 0; at + unit.length <= MAX; at += unit.length) out.set(unit, at);
  return out;
}
const BODIES: [string, Uint8Array][] = [
  ["빈 줄·앞뒤 공백·줄 끝", utf8(`\n\n  ${MARK}\r\n\n끝\n\n`)],
  ["U+FEFF로 시작", new Uint8Array([0xef, 0xbb, 0xbf, ...utf8("유니코드 é 🧭")])],
  ["상한 크기", full()],
];

async function setup(options: RigOptions = {}) {
  const briefs = createBriefInbox();
  const lines: string[] = [];
  const r = await rig({ mode: "read-stdin", briefs, briefWaitMs: 5_000, log: (line) => lines.push(line), ...options });
  return { r, briefs, lines };
}
const send = (r: Rig, briefs: BriefInbox, runId: string, bytes: Uint8Array, digest = sha256(bytes)) =>
  briefs.offer(r.link.epoch()!, { id: runId, digest, value: new Uint8Array(bytes) });
const received = (r: Rig) => new Uint8Array(readFileSync(join(r.cwd, "received-stdin.bin")));
const exitOf = (r: Rig, runId: string) => r.transport.of("receipt_stopped").filter((e) => e.body.run_id === runId).map((e) => e.body.exit);
function files(dir: string): string[] {
  return readdirSync(dir, { recursive: true }).map((name) => join(dir, String(name))).filter((path) => statSync(path).isFile());
}

for (const [where, options] of [["직접", {}], ["대리", { remote: {} }]] as const) {
  for (const [name, body] of BODIES) {
    test(`질문 stdin(${where}): ${name}을 바이트 그대로 받고 입력이 닫힌다`, async () => {
      const { r, briefs } = await setup(options);
      const { runId } = await start(r, { body: { input_digest: sha256(body) } });
      send(r, briefs, runId, body);
      await r.worker.idle();
      // 실패 진단에 16KiB를 싣지 않게 길이와 지문으로 견준다.
      const got = received(r);
      expect([got.length, sha256(got)]).toEqual([body.length, sha256(body)]);
      expect(exitOf(r, runId)).toEqual(["completed"]);
    });
  }

  test(`질문 stdin(${where}): 질문은 인자·환경·기록 줄·저장소·봉투에 없다`, async () => {
    const { r, briefs, lines } = await setup(options);
    const body = utf8(`원인을 찾는다 ${MARK}`);
    const { runId } = await start(r, { body: { input_digest: sha256(body) } });
    send(r, briefs, runId, body);
    await r.worker.idle();
    expect(new TextDecoder().decode(received(r)).includes(MARK)).toBe(true);
    const seen = [
      readFileSync(join(r.cwd, "received-argv.json"), "utf8"),
      readFileSync(join(r.cwd, "received-env.json"), "utf8"),
      lines.join("\n"),
      JSON.stringify(r.transport.sent),
      ...files(r.dir).map((path) => readFileSync(path, "utf8")),
    ];
    expect(files(r.dir).length).toBeGreaterThan(0);
    expect(seen.map((text) => text.includes(MARK))).toEqual(seen.map(() => false));
  });
}

const BODY = utf8(`원인을 찾는다 ${MARK}`);

for (const [where, options] of [["직접", {}], ["대리", { remote: {} }]] as const) {
  for (const [name, reason, stop] of [["취소", "requested", 0], ["비상 정지", "emergency_stop", 4]] as const) {
    test(`질문을 기다리는 중의 ${name}(${where}): 기다림 상한을 채우지 않고 cancelled로 끝나며, 뒤에 온 질문으로 띄우지 않는다`, async () => {
      const { r, briefs } = await setup({ ...options, briefWaitMs: 20_000 });
      const { runId } = await start(r, { body: { input_digest: sha256(BODY) } });
      expect(onDiskRun(r.dir, runId).state).toBe("preparing");
      const from = performance.now();
      await r.connection.receive(fromSupervisor(r.clock, r.worker.name, "task_cancel", { run_id: runId, reason }, { stop_generation: stop, run_generation: 1 }));
      await r.worker.idle();
      expect(performance.now() - from).toBeLessThan(3_000);
      send(r, briefs, runId, BODY);
      await r.worker.idle();
      expect([r.launcher.spawned, existsSync(join(r.cwd, "received-stdin.bin")), onDiskRun(r.dir, runId).state, exitOf(r, runId)]).toEqual([0, false, "not_started", ["cancelled"]]);
    });
  }
}

type Bad = [string, string, (r: Rig, briefs: BriefInbox, runId: string) => void];
const BAD: Bad[] = [
  ["바이트가 지문과 다르면", "brief_digest_mismatch", (r, b, id) => send(r, b, id, utf8("다른 질문"), sha256(BODY))],
  ["틀의 지문이 지시와 다르면", "brief_digest_mismatch", (r, b, id) => send(r, b, id, utf8("다른 질문"))],
  ["다른 실행의 질문이면", "brief_wrong_run", (r, b) => send(r, b, randomUUID(), BODY)],
  ["오지 않으면", "brief_missing", () => {}],
  ["그 연결이 끝나면", "brief_connection_closed", (r, b) => b.dropEpoch(r.link.epoch()!)],
];
for (const [name, reason, act] of BAD) {
  test(`질문 거절: ${name} 띄우지 않고 failed로 끝나 자리가 풀린다`, async () => {
    const { r, briefs, lines } = await setup({ briefWaitMs: 60 });
    const { runId } = await start(r, { body: { input_digest: sha256(BODY) } });
    act(r, briefs, runId);
    await r.worker.idle();
    expect(r.launcher.spawned).toBe(0);
    expect(existsSync(join(r.cwd, "received-stdin.bin"))).toBe(false);
    expect(lines.filter((line) => line.includes("질문 없이"))).toEqual([`질문 없이 띄우지 않는다 run=${runId} reason=${reason}`]);
    expect(lines.join("\n").includes(MARK)).toBe(false);
    // 자격 값은 꺼내지 않았다.
    expect(r.credentials.calls).toEqual([]);
    expect(exitOf(r, runId)).toEqual(["failed"]);
    expect(onDiskRun(r.dir, runId).state).toBe("not_started");
    // 같은 실행기가 다음 실행을 받는다.
    const next = await start(r, { body: { input_digest: sha256(BODY) } });
    send(r, briefs, next.runId, BODY);
    await r.worker.idle();
    expect(exitOf(r, next.runId)).toEqual(["completed"]);
  });
}

test("질문 거절: 자격을 기다리는 사이 둘째 질문이 오면 같은 바이트여도 띄우지 않는다", async () => {
  const { r, briefs, lines } = await setup();
  const hold = barrier();
  r.credentials.before = hold.pass;
  const { runId } = await start(r, { body: { input_digest: sha256(BODY) } });
  send(r, briefs, runId, BODY);
  await hold.entered;
  send(r, briefs, runId, BODY);
  hold.open();
  await r.worker.idle();
  expect(r.launcher.spawned).toBe(0);
  expect(lines.filter((line) => line.includes("질문 없이"))).toEqual([`질문 없이 띄우지 않는다 run=${runId} reason=brief_duplicate`]);
  expect(exitOf(r, runId)).toEqual(["failed"]);
});

test("질문을 받지 않는 프로필: 우편함을 보지 않고 stdin을 열지 않은 채 띄운다", async () => {
  const r = await rig({ mode: "read-stdin" });
  const { runId } = await start(r);
  await r.worker.idle();
  expect(received(r).length).toBe(0);
  expect(exitOf(r, runId)).toEqual(["completed"]);
});

test("질문을 받는 프로필인데 우편함이 없으면 실행기를 만들지 않는다", async () => {
  const r = await rig({ mode: "read-stdin", briefs: createBriefInbox() });
  const options = (r.worker as unknown as { options: ConstructorParameters<typeof WorkerExecutor>[0] }).options;
  expect(() => new WorkerExecutor({ ...options, briefs: undefined })).toThrow("brief_source_missing");
});
