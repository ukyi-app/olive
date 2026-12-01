// TLS 재료 주기 다시 읽기(material-reload.ts)의 차례. 시계·타이머는 손으로 돌리고(boot-world.ts의 manualTime) 읽기·서버는 가짜다.
import { describe, expect, test } from "bun:test";
import { MATERIAL_RELOAD_EVERY_MS, type MaterialRead, startMaterialReload } from "../../../src/supervisor/runtime/material-reload.ts";
import type { MaterialReload } from "../../../src/supervisor/transport/server.ts";
import type { RawTlsMaterial } from "../../../src/transport/tls-policy.ts";
import { manualTime } from "./boot-world.ts";

const M1: RawTlsMaterial = { certificatePem: "C1", privateKeyPem: "K1", trustBundlePem: "B1" };
const EVERY = MATERIAL_RELOAD_EVERY_MS;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((ok) => (resolve = ok));
  return { promise, resolve };
}

function rig() {
  const time = manualTime();
  const logs: { event: string; fields: Readonly<Record<string, string | number | null>> }[] = [];
  const reloads: RawTlsMaterial[] = [];
  const state = {
    stopping: false,
    reads: 0,
    next: (): Promise<MaterialRead> => Promise.resolve({ ok: true, material: M1 }),
    answer: (_material: RawTlsMaterial): MaterialReload => ({ kind: "unchanged" }),
  };
  const reloader = startMaterialReload({
    everyMs: EVERY,
    setTimer: time.setTimer,
    read: () => {
      state.reads += 1;
      return state.next();
    },
    reload: (material) => {
      reloads.push(material);
      return state.answer(material);
    },
    stopping: () => state.stopping,
    log: (event, fields) => logs.push({ event, fields }),
  });
  return { time, logs, reloads, state, reloader };
}

describe("주기와 기록", () => {
  test("60초마다 한 번 읽어 서버에 넘긴다. 바꿨으면 한 줄, 같은 내용이면 기록하지 않는다", async () => {
    const r = rig();
    await r.time.advance(EVERY - 1);
    expect(r.state.reads).toBe(0);
    await r.time.advance(1);
    expect(r.state.reads).toBe(1);
    expect(r.reloads).toEqual([M1]);
    expect(r.logs).toEqual([]);
    r.state.answer = () => ({ kind: "replaced", notAfter: 5_000, closed: 2 });
    await r.time.advance(EVERY);
    expect(r.state.reads).toBe(2);
    expect(r.logs).toEqual([{ event: "material_reloaded", fields: { notAfter: 5_000, closed: 2 } }]);
    expect(r.time.pending()).toBe(1);
  });

  test("하나라도 읽지 못하면 서버를 부르지 않고 경보를 남기며, 다음 주기에 다시 읽는다", async () => {
    const r = rig();
    r.state.next = () => Promise.resolve({ ok: false, file: "trustBundle", reason: "unreadable" });
    await r.time.advance(EVERY);
    expect(r.reloads).toEqual([]);
    expect(r.logs).toEqual([{ event: "material_reload_alert", fields: { reason: "trustBundle:unreadable" } }]);
    r.state.next = () => Promise.resolve({ ok: true, material: M1 });
    await r.time.advance(EVERY);
    expect(r.reloads).toEqual([M1]);
  });

  test("서버가 받지 않으면(세 파일이 서로 맞지 않음) 그 사유로 경보를 남기고 다음 주기에 다시 읽는다", async () => {
    const r = rig();
    r.state.answer = () => ({ kind: "rejected", reason: "certificate_not_from_trust" });
    await r.time.advance(EVERY);
    await r.time.advance(EVERY);
    expect(r.reloads).toHaveLength(2);
    expect(r.logs).toEqual([
      { event: "material_reload_alert", fields: { reason: "certificate_not_from_trust" } },
      { event: "material_reload_alert", fields: { reason: "certificate_not_from_trust" } },
    ]);
  });

  test("서버가 던지면 경보를 남기고 다음 주기를 건다", async () => {
    const r = rig();
    r.state.answer = () => {
      throw new Error("시험");
    };
    await r.time.advance(EVERY);
    expect(r.logs).toEqual([{ event: "material_reload_alert", fields: { reason: "reload_threw" } }]);
    expect(r.time.pending()).toBe(1);
  });

  test("한 번에 하나: 읽기가 끝나기 전에는 다음 타이머를 걸지 않는다", async () => {
    const r = rig();
    const gate = deferred<MaterialRead>();
    r.state.next = () => gate.promise;
    await r.time.advance(EVERY);
    expect(r.state.reads).toBe(1);
    expect(r.time.pending()).toBe(0);
    await r.time.advance(EVERY * 5);
    expect(r.state.reads).toBe(1);
    gate.resolve({ ok: true, material: M1 });
    await r.time.flush();
    expect(r.reloads).toEqual([M1]);
    expect(r.time.pending()).toBe(1);
  });
});

describe("멈춤", () => {
  test("끝 차례 중에는 읽지 않고 타이머를 다시 걸지 않는다", async () => {
    const r = rig();
    r.state.stopping = true;
    await r.time.advance(EVERY * 3);
    expect(r.state.reads).toBe(0);
    expect(r.time.pending()).toBe(0);
  });

  test("읽는 사이 끝 차례가 시작되면 서버에 넘기지 않고 기록·타이머도 없다", async () => {
    const r = rig();
    const gate = deferred<MaterialRead>();
    r.state.next = () => gate.promise;
    await r.time.advance(EVERY);
    r.state.stopping = true;
    gate.resolve({ ok: true, material: M1 });
    await r.time.flush();
    expect(r.reloads).toEqual([]);
    expect(r.logs).toEqual([]);
    expect(r.time.pending()).toBe(0);
  });

  test("stop(): 걸린 타이머를 거두고, 진행 중인 읽기의 결과를 버린다", async () => {
    const idle = rig();
    expect(idle.time.pending()).toBe(1);
    idle.reloader.stop();
    expect(idle.time.pending()).toBe(0);
    await idle.time.advance(EVERY * 3);
    expect(idle.state.reads).toBe(0);

    const busy = rig();
    const gate = deferred<MaterialRead>();
    busy.state.next = () => gate.promise;
    await busy.time.advance(EVERY);
    busy.reloader.stop();
    busy.reloader.stop();
    gate.resolve({ ok: true, material: M1 });
    await busy.time.flush();
    expect(busy.reloads).toEqual([]);
    expect(busy.time.pending()).toBe(0);
  });
});
