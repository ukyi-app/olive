// 결과 본문 지우기: 감독의 받음 확인 뒤, 보관 상한 뒤, 지우다 꺼진 뒤에 저장소 폴더의 어떤 파일에도 본문이 없다.
// 본문이 남았는지는 저장소의 답이 아니라 폴더의 모든 파일에서 결과 글의 바이트를 세어 본다.
import { afterEach, expect } from "bun:test";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { resultDigest } from "../../src/contract/v1/index.ts";
import { ExecutorStore, type StoreError } from "../../src/executor/store.ts";
import { fromSupervisor, onDiskEvents, onDiskRun, outboxWrite, pause, rig, type Rig, scriptedIo, start, test, until } from "./support.ts";

// fake-role.ts의 complete가 내는 요약.
const PLANTED = "가짜 역할 프로그램이 끝났다";
const HOURS = 3_600_000;

const rigs: Rig[] = [];
async function make(options: Parameters<typeof rig>[0] = {}) {
  const r = await rig(options);
  rigs.push(r);
  return r;
}
afterEach(async () => {
  for (const r of rigs.splice(0)) {
    await r.cleanup.terminate();
    await Promise.race([r.worker.idle(), pause(1_000)]);
  }
});

// 폴더 아래 모든 파일(임시 파일 포함)에서 심은 글이 나오는 횟수.
function planted(dir: string): number {
  let count = 0;
  for (const item of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (item.isFile()) count += readFileSync(join(item.parentPath, item.name)).toString("latin1").split(Buffer.from(PLANTED).toString("latin1")).length - 1;
  }
  return count;
}

const reportPath = (dir: string, runId: string) => join(dir, "outbox", `${onDiskEvents(dir, runId).find((e) => e.action === "report_result")!.id}.json`);
const readReport = (dir: string, runId: string) => JSON.parse(readFileSync(reportPath(dir, runId), "utf8")) as Record<string, unknown> & { id: string; body: Record<string, unknown> };
const others = (dir: string, runId: string) =>
  onDiskEvents(dir, runId)
    .filter((e) => e.action !== "report_result")
    .sort((a, b) => a.id.localeCompare(b.id));

const ack = (r: Rig, ids: string[]) => r.connection.receive(fromSupervisor(r.clock, r.worker.name, "ack", { ids }, { stop_generation: 0 }));
const finalize = (r: Rig, runId: string, digest: string) =>
  r.connection.receive(
    fromSupervisor(r.clock, r.worker.name, "result_finalize", { run_id: runId, outcome: "succeeded", result_digest: digest, stored_at: r.clock.now() }, { stop_generation: 0, run_generation: 1 }),
  );

// 결과를 낸 실행 하나. 본문이 파일에 있음을 먼저 확인한다(대조군: 세는 방법이 본문을 실제로 찾는다).
async function reported(options: Parameters<typeof rig>[0] = {}) {
  const r = await make(options);
  const started = await start(r);
  await r.worker.idle();
  expect(planted(r.dir)).toBe(1);
  const report = r.transport.of("report_result")[0]!;
  return { r, ...started, report, id: report.body.report_id, digest: resultDigest(report.body.result) };
}

// ---- 받음 확인 ----

test("본문은 보고의 받음 확인 뒤에만 지운다. 확인이 없거나 다른 영수증의 확인이면 남아서 같은 본문을 다시 보낸다", async () => {
  const { r, runId, report, id, digest } = await reported();
  const before = readReport(r.dir, runId);
  await ack(r, others(r.dir, runId).map((e) => e.id));
  r.clock.advance(60_000);
  r.worker.tick();
  await r.worker.eraseBodies();
  expect(planted(r.dir)).toBe(1);
  expect(r.transport.of("report_result").at(-1)!.body).toEqual(report.body);
  expect(r.transport.of("report_result").length).toBeGreaterThan(1);

  const receipts = others(r.dir, runId);
  await ack(r, [id]);
  expect(planted(r.dir)).toBe(0);
  // 순번과 멱등 기록은 그대로고, 본문 자리에는 digest만 있다. 영수증은 바이트까지 같다.
  expect(readReport(r.dir, runId)).toEqual({ ...before, acked: true, body: { report_id: id, run_id: runId }, erased: { result_digest: digest } });
  expect(others(r.dir, runId)).toEqual(receipts);
  expect(r.worker.intakeClosed()).toBeNull();
});

test("본문을 지운 뒤 다시 떠도 장부를 손상으로 보지 않는다: 상태와 영수증이 같고, 접수가 열려 있고, 새 실행을 받는다", async () => {
  const { r, runId, id } = await reported();
  await ack(r, [id]);
  const again = await make({ dir: r.dir, clock: r.clock });
  await again.worker.recover();
  expect(again.store.inconsistency()).toBeNull();
  expect(again.worker.intakeClosed()).toBeNull();
  expect(readdirSync(r.dir)).not.toContain("ledger-hold");
  expect(again.store.run(runId)).toEqual(r.store.run(runId)!);
  expect(again.store.run(runId)?.state).toBe("ready_result");
  const next = await start(again);
  await again.worker.idle();
  expect(again.store.run(next.runId)?.state).toBe("ready_result");
});

// ---- 지운 뒤 다시 온 지시 ----

for (const restarted of [false, true]) {
  test(`본문을 지운 뒤 같은 지시가 다시 오면(${restarted ? "다시 뜬 뒤" : "같은 프로세스"}) 빈 보고를 내지 않고, 같은 digest의 확정만 받는다`, async () => {
    const first = await reported();
    await ack(first.r, [first.id]);
    const lines: string[] = [];
    const r = restarted ? await make({ dir: first.r.dir, clock: first.r.clock, log: (line) => lines.push(line) }) : first.r;
    const { runId, envelope, id, digest } = first;
    // 지운 보고는 정상 결과와 구별되는 값이다.
    const entry = r.store.validEvents(runId).find((e) => e.action === "report_result")!;
    expect(entry.erased).toEqual({ result_digest: digest });
    expect("result" in entry.body).toBe(false);

    const accepted = first.r.transport.of("receipt_accepted")[0]!.body;
    const stopped = first.r.transport.of("receipt_stopped")[0]!.body;
    r.transport.sent.length = 0;
    await r.connection.receive(fromSupervisor(r.clock, r.worker.name, "task_start", envelope.body as never, { stop_generation: 0, run_generation: 1 }));
    r.clock.advance(60_000);
    r.worker.tick();
    expect(r.transport.of("receipt_accepted")[0]!.body).toEqual(accepted);
    expect(r.transport.of("receipt_stopped")[0]!.body).toEqual(stopped);
    expect(r.transport.of("report_result")).toEqual([]);
    expect(r.launcher.spawned).toBe(restarted ? 0 : 1);
    if (restarted) expect(lines.filter((line) => line.includes(id) && line.includes(digest))).toHaveLength(1);

    await finalize(r, runId, "0".repeat(64));
    expect(r.transport.of("receipt_cleaned")).toEqual([]);
    await finalize(r, runId, digest);
    expect(r.transport.of("receipt_cleaned")).toHaveLength(1);
    expect(r.store.run(runId)?.state).toBe("finalized");
    expect(r.transport.of("report_result")).toEqual([]);
  });
}

// ---- 보관 상한 ----

test("받음 확인이 끝내 없어도 보고를 만든 때부터 168시간 정각에 지운다. 1밀리초 전에는 남아 있다", async () => {
  const lines: string[] = [];
  const { r, runId, id, digest } = await reported({ log: (line) => lines.push(line) });
  r.clock.advance(168 * HOURS - 1);
  r.worker.tick();
  await r.worker.eraseBodies();
  expect(planted(r.dir)).toBe(1);
  r.clock.advance(1);
  const sent = r.transport.of("report_result").length;
  r.worker.tick();
  await until(() => planted(r.dir) === 0);
  await r.worker.eraseBodies();
  expect(readReport(r.dir, runId)).toMatchObject({ acked: false, erased: { result_digest: digest } });
  expect(lines.filter((line) => line.includes(id) && line.includes(digest))).toHaveLength(1);
  // 지운 뒤에는 다시 보낼 것이 없다.
  r.clock.advance(60_000);
  r.worker.tick();
  r.worker.resendUnacked();
  expect(r.transport.of("report_result").length).toBeLessThanOrEqual(sent + 1);
  expect(r.store.unacked().map((e) => e.action)).not.toContain("report_result");
  expect(r.worker.hello().body).toMatchObject({ unacked_ids: r.store.unacked().map((e) => e.id) });
  expect(r.worker.intakeClosed()).toBeNull();
  // 늦은 받음 확인도 그대로 받는다.
  await ack(r, [id]);
  expect(readReport(r.dir, runId)).toMatchObject({ acked: true, erased: { result_digest: digest } });
});

test("꺼져 있는 사이 168시간이 지났으면 감독에 붙기 전에 지운다. 장부 전체가 보류된 저장소도 지우고 보류는 그대로다", async () => {
  for (const held of [false, true]) {
    const { r } = await reported();
    if (held) rmSync(join(r.dir, "storage-id"));
    r.clock.advance(168 * HOURS - 1);
    // 다시 뜬 뒤에는 단조 시계도 상한에 닿을 수 있어 멈춰 둔다(실제 시계가 1밀리초만 흘러도 정각이다).
    const early = await make({ dir: r.dir, clock: r.clock, syncTo: null, elapsed: () => 0 });
    await early.worker.eraseBodies();
    expect(planted(r.dir)).toBe(1);
    r.clock.advance(1);
    const again = await make({ dir: r.dir, clock: r.clock, syncTo: null });
    await again.worker.eraseBodies();
    expect(planted(r.dir)).toBe(0);
    expect(again.store.inconsistency()).toBe(held ? "storage_id_lost" : null);
    // 다음 기동도 같은 판정이다: 지운 기록이 새 손상을 만들지도, 있던 보류를 풀지도 않는다.
    expect((await make({ dir: r.dir, clock: r.clock, syncTo: null })).store.inconsistency()).toBe(held ? "storage_id_lost" : null);
  }
});

test("떠 있는 동안 벽시계가 뒤로 가도 단조 시계로 168시간에 지운다", async () => {
  let elapsed = 5_000;
  const { r } = await reported({ elapsed: () => elapsed });
  r.clock.advance(-1_000 * HOURS);
  elapsed += 168 * HOURS - 1;
  await r.worker.eraseBodies();
  expect(planted(r.dir)).toBe(1);
  elapsed += 1;
  await r.worker.eraseBodies();
  expect(planted(r.dir)).toBe(0);
});

for (const back of [1, 1_000 * HOURS]) {
  test(`다시 떴을 때 벽시계가 만든 때보다 ${back}밀리초 이르러도 받음 확인 없는 본문을 남겨 다시 보내고, 다시 뜬 때부터 168시간 정각에 지운다`, async () => {
    const { r, report } = await reported();
    r.clock.advance(-back);
    let elapsed = 5_000;
    const again = await make({ dir: r.dir, clock: r.clock, elapsed: () => elapsed });
    await again.worker.eraseBodies();
    expect(planted(r.dir)).toBe(1);
    expect(again.transport.of("report_result").map((e) => e.body)).toEqual([report.body]);
    expect(again.store.inconsistency()).toBeNull();
    elapsed += 168 * HOURS - 1;
    await again.worker.eraseBodies();
    expect(planted(r.dir)).toBe(1);
    elapsed += 1;
    await again.worker.eraseBodies();
    expect(planted(r.dir)).toBe(0);
  });
}

test("뒤로 간 벽시계로 다시 뜬 뒤 시계가 바로잡히면 만든 때부터 168시간 정각에 지운다", async () => {
  const { r } = await reported();
  r.clock.advance(-1_000 * HOURS);
  const again = await make({ dir: r.dir, clock: r.clock, syncTo: null, elapsed: () => 0 });
  r.clock.advance(1_000 * HOURS + 168 * HOURS - 1);
  await again.worker.eraseBodies();
  expect(planted(r.dir)).toBe(1);
  r.clock.advance(1);
  await again.worker.eraseBodies();
  expect(planted(r.dir)).toBe(0);
});

test("다시 떴을 때 만든 때를 읽지 못하면 곧바로 지운다. 없어진 영수증은 여전히 손상이다", async () => {
  const lost = await reported();
  rmSync(join(lost.r.dir, "outbox", `${lost.r.transport.of("receipt_stopped")[0]!.body.receipt_id}.json`));
  const again = await make({ dir: lost.r.dir, clock: lost.r.clock, syncTo: null });
  await again.worker.eraseBodies();
  expect(planted(lost.r.dir)).toBe(0);
  expect(again.store.inconsistency()).toBe("receipt_missing");
  expect(again.worker.intakeClosed()).toBe("store_inconsistent");
});

test("저장 장애로 168시간 동안 적지 못한 보고는 회복한 뒤에도 본문을 파일에 적지 않는다", async () => {
  const disk = scriptedIo();
  const heal = disk.fail(outboxWrite("report_result"));
  const r = await make({ io: disk.io });
  const { runId } = await start(r);
  await r.worker.idle();
  expect(planted(r.dir)).toBe(0);
  r.clock.advance(168 * HOURS);
  heal();
  expect(await r.worker.flush()).toBe(true);
  expect(planted(r.dir)).toBe(0);
  expect(onDiskRun(r.dir, runId).state).toBe("ready_result");
  expect(readReport(r.dir, runId).erased).toMatchObject({ result_digest: expect.stringMatching(/^[0-9a-f]{64}$/) });
  expect(r.transport.of("report_result")).toEqual([]);
});

// ---- 지우다 멈춤 ----

// 본문 없는 기록을 적다가 임시 파일만 남기고 꺼진 것처럼 실패하는 저장 장치.
function dyingErase(leave: (path: string) => string) {
  const state = { dying: true, attempts: 0 };
  const io = {
    writeDurable: async (path: string, data: string) => {
      if (state.dying && path.includes("/outbox/") && data.includes('"erased"')) {
        state.attempts++;
        await writeFile(`${path}.${randomUUID()}.tmp`, leave(path));
        throw Object.assign(new Error("disk"), { code: "EIO" });
      }
      await writeFile(path, data);
    },
  };
  return { state, io };
}

test("받음 확인 뒤 지우지 못하면 접수를 닫지 않고 다음 tick이 이어 지운다. 남은 임시 파일의 본문도 지운다", async () => {
  const lines: string[] = [];
  const disk = dyingErase((path) => readFileSync(path, "utf8"));
  const { r, id } = await reported({ io: disk.io, log: (line) => lines.push(line) });
  await ack(r, [id]);
  expect(disk.state.attempts).toBe(1);
  expect(planted(r.dir)).toBe(2);
  for (let i = 0; i < 3; i++) await r.worker.eraseBodies();
  expect(planted(r.dir)).toBeGreaterThan(0);
  expect(r.worker.intakeClosed()).toBeNull();
  // 이어지는 실패는 한 줄로 남긴다.
  expect(lines.filter((line) => line.includes("지우지 못한"))).toHaveLength(1);
  disk.state.dying = false;
  r.worker.tick();
  await until(() => planted(r.dir) === 0);
  expect(readdirSync(join(r.dir, "outbox")).filter((name) => name.endsWith(".tmp"))).toEqual([]);
});

test("상한이 지난 본문을 지우는 쓰기 사이에 온 받음 확인도 파일에 남는다", async () => {
  const disk = scriptedIo();
  const { r, runId, id, digest } = await reported({ io: disk.io });
  r.clock.advance(168 * HOURS);
  const written: boolean[] = [];
  const erase = disk.hold((path, data) => {
    if (!path.includes("/outbox/") || !data.includes('"erased"')) return false;
    written.push((JSON.parse(data) as { acked: boolean }).acked);
    return true;
  });
  const erasing = r.worker.eraseBodies();
  await erase.entered;
  // 봉투로 보내면 nonce 기록이 붙든 쓰기 뒤에 줄을 서서 이 사이에 닿지 않는다. 저장소의 입구를 바로 부른다.
  const acking = r.store.ack([id]);
  // 붙든 쓰기는 받음 확인이 오기 전의 기록이다.
  expect(written).toEqual([false]);
  erase.open();
  await erasing;
  expect(await acking).toBe(true);
  expect(readReport(r.dir, runId)).toMatchObject({ acked: true, erased: { result_digest: digest } });
  expect(planted(r.dir)).toBe(0);
});

test("지우다 꺼진 저장소는 다시 뜰 때 이어 지운다: 받음 확인만 적히고 본문이 남은 기록과 본문이 든 임시 파일", async () => {
  const { r, runId, id, digest } = await reported();
  const path = reportPath(r.dir, runId);
  const full = readFileSync(path, "utf8");
  writeFileSync(path, JSON.stringify({ ...(JSON.parse(full) as object), acked: true }));
  writeFileSync(`${path}.${randomUUID()}.tmp`, full);
  writeFileSync(`${path}.${randomUUID()}.tmp`, full.slice(0, -10));
  expect(planted(r.dir)).toBe(3);
  const again = await make({ dir: r.dir, clock: r.clock, syncTo: null });
  await again.worker.eraseBodies();
  expect(planted(r.dir)).toBe(0);
  expect(readdirSync(join(r.dir, "outbox")).filter((name) => !name.endsWith(".json"))).toEqual([]);
  expect(readReport(r.dir, runId)).toMatchObject({ id, acked: true, erased: { result_digest: digest } });
  expect(again.store.inconsistency()).toBeNull();
});

test("임시 파일만 남고 받음 확인이 없으면 임시 파일만 지우고 보고는 다시 보낸다", async () => {
  const { r, runId, report } = await reported();
  const path = reportPath(r.dir, runId);
  writeFileSync(`${path}.${randomUUID()}.tmp`, readFileSync(path, "utf8"));
  const again = await make({ dir: r.dir, clock: r.clock });
  await again.worker.eraseBodies();
  expect(planted(r.dir)).toBe(1);
  expect(again.transport.of("report_result").map((e) => e.body)).toEqual([report.body]);
});

// ---- 진짜 손상 ----

test("지웠다는 표시 없이 본문이 없거나 틀린 보고는 지금처럼 손상이다. 상한 뒤 본문을 지워도, 표식 파일을 지워도 손상으로 남는다", async () => {
  const cases: ((body: Record<string, unknown>) => unknown)[] = [
    ({ result: _, ...rest }) => rest,
    (body) => ({ ...body, result: { ...(body.result as object), extra: PLANTED } }),
    // 모양은 맞지만 이 실행기의 역할이 아닌 결과.
    (body) => ({ ...body, result: { ...(body.result as object), role: "pr_review" } }),
  ];
  for (const damage of cases) {
    const { r, runId } = await reported();
    const path = reportPath(r.dir, runId);
    const event = JSON.parse(readFileSync(path, "utf8")) as { body: Record<string, unknown> };
    writeFileSync(path, JSON.stringify({ ...event, body: damage(event.body) }));
    const found = await make({ dir: r.dir, clock: r.clock, syncTo: null });
    expect(found.store.inconsistency()).toBe("outbox_body");
    expect(found.worker.intakeClosed()).toBe("store_inconsistent");
    r.clock.advance(168 * HOURS);
    await found.worker.eraseBodies();
    expect(planted(r.dir)).toBe(0);
    await until(() => readdirSync(r.dir).includes("ledger-hold"));
    rmSync(join(r.dir, "ledger-hold"));
    const again = await make({ dir: r.dir, clock: r.clock, syncTo: null });
    expect(again.store.inconsistency()).toBe("outbox_body");
    expect(again.store.suspectRun(runId)).toBe(true);
  }
});

test("지운 기록의 꼴이 틀리면 열지 않는다(store_corrupt)", async () => {
  const { r, runId, id } = await reported();
  await ack(r, [id]);
  const path = reportPath(r.dir, runId);
  const good = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown> & { body: object };
  const receipt = others(r.dir, runId)[0]!;
  const opened = () => ExecutorStore.open(r.dir, { now: r.clock.now }).then(() => "opened", (error: StoreError) => error.code);
  expect(await opened()).toBe("opened");
  for (const bad of [
    { ...good, erased: { result_digest: "x" } },
    { ...good, erased: {} },
    { ...good, erased: null },
    { ...good, body: { ...good.body, result: { summary: PLANTED } } },
  ]) {
    writeFileSync(path, JSON.stringify(bad));
    expect(await opened()).toBe("store_corrupt");
  }
  writeFileSync(path, JSON.stringify(good));
  writeFileSync(join(r.dir, "outbox", `${receipt.id}.json`), JSON.stringify({ ...receipt, erased: { result_digest: null } }));
  expect(await opened()).toBe("store_corrupt");
});

