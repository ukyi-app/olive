// 조립(boot.ts)이 서버의 출력을 답 줄에 넘기기 직전에 받는 순간 판정을 부르는 자리의 시험(D-182). 답 줄이 받는 꼴(occupancy, full,
// 서명 시각 있음)만 판정해 적고, 멈춤 중과 1단계 전·5단계 뒤에는 적지 않는다. 연결 표는 흉내 내고(출력만 넘긴다) 장부는 실제다.
import { expect, test } from "bun:test";
import type { RunStatus } from "../../../src/contract/v1/index.ts";
import type { Delivered } from "../../../src/supervisor/transport/server.ts";
import { EXECUTOR, executorKey, FILES, FRONT_ROWS, registryDoc, WALL, world } from "./boot-world.ts";

const GHOST: RunStatus = { run_id: "cba41caf-f9a6-4d38-b1e7-5953b22896a0", state: "running", run_generation: 1, last_receipt_id: null };
const timing = { beatEveryMs: 100, beatWaitMs: 1000, restoreStepWaitMs: 30000, startupWaitMs: 500, stopWaitMs: 10000 };

// 실행기 둘, 현관 이웃 행은 front가 풀릴 때까지 답하지 않는다(그동안 2단계 전이다). 장부의 두 쓰기를 센다.
async function arrange(frontReady: boolean) {
  const w = world({ settings: { timing } });
  w.files.set(FILES.registry, async () => registryDoc([0, 1].map(() => ({ publicKeyRaw: executorKey().raw }))));
  w.front.peers = frontReady ? async () => FRONT_ROWS : () => new Promise(() => {});
  const server = w.fake.server as unknown as Record<string, unknown>;
  server.recognized = () => null;
  server.table = () => ({ candidates: () => [], greetedCounts: () => new Map(), occupancy: () => [], get: () => undefined });
  const result = await w.boot();
  if (!result.ok) throw new Error("기동 실패");
  await w.time.flush();
  const ledger = w.opened!;
  const writes = { holds: 0, sightings: 0 };
  const holdSlots = ledger.holdSlots.bind(ledger);
  const recordRunSightings = ledger.recordRunSightings.bind(ledger);
  ledger.holdSlots = (...args) => {
    writes.holds += 1;
    return holdSlots(...args);
  };
  ledger.recordRunSightings = (...args) => {
    writes.sightings += 1;
    return recordRunSightings(...args);
  };
  const deliver = (output: unknown) => w.fake.options!.deliver(output as Delivered);
  return { w, running: result.running, writes, deliver };
}

const full = (extra: Record<string, unknown> = {}) => ({ kind: "occupancy", connection: 1, answer: { executorId: EXECUTOR, coverage: "full", runs: [GHOST] }, issuedAt: WALL, ...extra });

test("받는 순간 판정: 1단계 뒤 2단계 전의 full 인사는 받는 그 자리에서 장부에 적는다", async () => {
  const t = await arrange(false);
  expect(t.w.events.filter((e) => e.event === "restore_step").map((e) => e.fields.step)).toEqual([1]);
  t.deliver(full());
  expect(t.writes).toEqual({ holds: 1, sightings: 0 });
  expect(t.w.opened!.slotFree("worker")).toEqual({ known: true, value: false });
  expect(await t.running.stop()).toBe(0);
});

for (const [name, output] of [
  ["부분 조회(status_report)의 답", full({ answer: { executorId: EXECUTOR, coverage: "partial", runs: [GHOST] } })],
  ["서명 시각이 없는 인사", full({ issuedAt: undefined })],
  ["서명 시각이 0인 인사", full({ issuedAt: 0 })],
  ["연결 번호가 꼴 밖인 인사", full({ connection: 0 })],
  ["점유가 아닌 출력", { kind: "withdrawn", connection: 1, principal: EXECUTOR }],
] as const) {
  test(`받는 순간 판정: ${name}은 적지 않는다`, async () => {
    const t = await arrange(false);
    t.deliver(output);
    expect(t.writes).toEqual({ holds: 0, sightings: 0 });
    expect(t.w.opened!.slotFree("worker")).toEqual({ known: true, value: true });
    expect(await t.running.stop()).toBe(0);
  });
}

test("받는 순간 판정: 멈춤 중에는 적지 않는다", async () => {
  const t = await arrange(false);
  const stopping = t.running.stop();
  t.deliver(full());
  expect(t.writes).toEqual({ holds: 0, sightings: 0 });
  expect(await stopping).toBe(0);
});

test("받는 순간 판정: 5단계를 받아들인 뒤의 인사는 답 줄의 몫이라 적지 않는다", async () => {
  const t = await arrange(true);
  await t.w.time.advance(2_000);
  expect(t.w.events.find((e) => e.event === "restore_step" && e.fields.step === 5)).toBeDefined();
  const before = { ...t.writes };
  t.deliver(full());
  expect(t.writes).toEqual(before);
  expect(await t.running.stop()).toBe(0);
});
