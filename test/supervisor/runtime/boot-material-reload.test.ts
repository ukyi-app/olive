// 조립(boot.ts)의 TLS 재료 다시 읽기(D-210·D-211): 서버가 선 뒤 주기마다 같은 세 경로를 읽어 서버의 reloadMaterial에 넘기고,
// 끝 차례에서 멈춘다. 서버·파일은 가짜, 시계와 타이머는 손으로 돌린다(boot-world.ts).
import { describe, expect, test } from "bun:test";
import type { RunningSupervisor } from "../../../src/supervisor/runtime/boot.ts";
import { MATERIAL_RELOAD_EVERY_MS } from "../../../src/supervisor/runtime/material-reload.ts";
import { baseSettings, FILES, type World, world } from "./boot-world.ts";

const EVERY = MATERIAL_RELOAD_EVERY_MS;
const encode = (value: string) => () => Promise.resolve(new TextEncoder().encode(value));
// 박자를 드물게 돌려 60초를 넘기는 시험을 가볍게 한다.
const slowBeats = () => ({ timing: { ...baseSettings("", "").timing, beatEveryMs: 10_000 } });

async function started(w: World): Promise<RunningSupervisor> {
  const result = await w.boot();
  if (!result.ok) throw new Error(`기동하지 못했다: ${result.step} ${result.reason}`);
  // 첫 박자를 기한(1초) 안에 끝낸다. 끝내기 전에 시각을 60초 옮기면 beat_lapsed로 끝난다.
  await w.time.flush();
  return result.running;
}

const tlsReads = (w: World) => w.trace.filter((item) => item === `read:${FILES.certificate}` || item === `read:${FILES.privateKey}` || item === `read:${FILES.trustBundle}`);
const alerts = (w: World) => w.events.filter((e) => e.event === "material_reload_alert").map((e) => e.fields);

describe("TLS 재료 다시 읽기", () => {
  test("서버가 선 뒤 60초마다 TLS 세 파일만 같은 경로로 다시 읽어 서버에 넘긴다(서명 키·등록표는 다시 읽지 않는다)", async () => {
    const w = world({ settings: slowBeats() });
    const running = await started(w);
    expect(w.fake.reloads).toEqual([]);
    expect(tlsReads(w)).toHaveLength(3);
    await w.time.advance(EVERY - 1);
    expect(w.fake.reloads).toEqual([]);
    await w.time.advance(1);
    const tail = w.trace.slice(w.trace.lastIndexOf(`read:${FILES.certificate}`)).filter((item) => !item.startsWith("log:"));
    expect(tail.slice(0, 4)).toEqual([`read:${FILES.certificate}`, `read:${FILES.privateKey}`, `read:${FILES.trustBundle}`, "server_reload"]);
    expect(w.fake.reloads).toEqual([{ certificatePem: "CERT", privateKeyPem: "KEY", trustBundlePem: "CA" }]);
    // 같은 내용(가짜 서버의 unchanged)은 기록하지 않는다.
    expect(w.names().filter((name) => name.startsWith("material_"))).toEqual([]);

    w.files.set(FILES.certificate, encode("CERT2"));
    w.fake.reloadWith = () => ({ kind: "replaced", notAfter: 123, closed: 1 });
    await w.time.advance(EVERY);
    expect(w.fake.reloads.at(-1)).toEqual({ certificatePem: "CERT2", privateKeyPem: "KEY", trustBundlePem: "CA" });
    expect(w.events.filter((e) => e.event === "material_reloaded").map((e) => e.fields)).toEqual([{ notAfter: 123, closed: 1 }]);
    expect(w.trace.filter((item) => item === `read:${FILES.signingKey}` || item === `read:${FILES.registry}`)).toHaveLength(2);
    expect(await running.stop()).toBe(0);
  });

  test("하나라도 읽지 못하면 남은 파일을 읽지 않고 서버에 넘기지 않으며 경보를 남긴다. 다음 주기에 다시 읽는다", async () => {
    const w = world({ settings: slowBeats() });
    const running = await started(w);
    w.files.set(FILES.privateKey, () => Promise.reject(new Error("EIO")));
    await w.time.advance(EVERY);
    expect(w.fake.reloads).toEqual([]);
    expect(alerts(w)).toEqual([{ reason: "privateKey:unreadable" }]);
    expect(tlsReads(w).slice(3)).toEqual([`read:${FILES.certificate}`, `read:${FILES.privateKey}`]);
    w.files.set(FILES.privateKey, encode(""));
    await w.time.advance(EVERY);
    expect(alerts(w)).toEqual([{ reason: "privateKey:unreadable" }, { reason: "privateKey:empty" }]);
    w.files.set(FILES.privateKey, encode("KEY"));
    await w.time.advance(EVERY);
    expect(w.fake.reloads).toHaveLength(1);
    w.fake.reloadWith = () => ({ kind: "rejected", reason: "key_mismatch" });
    await w.time.advance(EVERY);
    expect(alerts(w).at(-1)).toEqual({ reason: "key_mismatch" });
    expect(await running.stop()).toBe(0);
  });

  test("끝 차례가 시작되면 다시 읽기의 타이머를 거둔다: 그 뒤로는 읽지도 넘기지도 않는다", async () => {
    const w = world({ settings: slowBeats() });
    const running = await started(w);
    expect(await running.stop()).toBe(0);
    expect(w.time.pending()).toBe(0);
    await w.time.advance(EVERY * 3);
    expect(tlsReads(w)).toHaveLength(3);
    expect(w.fake.reloads).toEqual([]);
  });

  test("읽는 사이 끝 차례가 시작되면 남은 파일을 읽지 않고 서버에 넘기지 않으며 경보도 없다", async () => {
    const w = world({ settings: slowBeats() });
    const running = await started(w);
    let release!: () => void;
    const held = new Promise<Uint8Array>((resolve) => (release = () => resolve(new TextEncoder().encode("CERT"))));
    w.files.set(FILES.certificate, () => held);
    await w.time.advance(EVERY);
    expect(tlsReads(w).slice(3)).toEqual([`read:${FILES.certificate}`]);
    const done = running.stop();
    release();
    expect(await done).toBe(0);
    await w.time.flush();
    expect(tlsReads(w).slice(3)).toEqual([`read:${FILES.certificate}`]);
    expect(w.fake.reloads).toEqual([]);
    expect(alerts(w)).toEqual([]);
  });
});
