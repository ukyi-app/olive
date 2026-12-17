// 조립이 장부 사본 내주기(D-266)를 연결 서버에 잇는 조건: 사본 작업 네임스페이스가 있을 때만, 그 값 그대로. 기본은 꺼짐이다.
// 사본 내주기 자체(신원 가르기, 한 번에 하나, 전송·대조)는 test/ledger-copy/copy.test.ts가 실제 TLS로 본다.
import { expect, test } from "bun:test";
import { SUPERVISOR_EXIT } from "../../../src/supervisor/runtime/boot.ts";
import { world } from "./boot-world.ts";

test("boot: 사본 작업 네임스페이스가 없으면 연결 서버에 사본 내주기를 넘기지 않는다(기본 꺼짐)", async () => {
  const w = world();
  const result = await w.boot();
  if (!result.ok) throw new Error(`기동하지 못했다: ${result.step} ${result.reason}`);
  expect(w.fake.options).not.toBeNull();
  expect([w.fake.options!.ledgerCopy, w.fake.options!.ledgerCopyNamespace]).toEqual([undefined, undefined]);
  await result.running.stop();
});

test("boot: 사본 작업 네임스페이스가 있으면 그 값과 사본 내주기를 함께 넘긴다", async () => {
  const w = world({ settings: { ledgerCopyNamespace: "olive-ledger-copy" } });
  const result = await w.boot();
  if (!result.ok) throw new Error(`기동하지 못했다: ${result.step} ${result.reason}`);
  expect(w.fake.options!.ledgerCopyNamespace).toBe("olive-ledger-copy");
  expect(typeof w.fake.options!.ledgerCopy?.admit).toBe("function");
  await result.running.stop();
});

test("boot: 사본 작업 네임스페이스의 꼴이 틀리면 서버를 시작하지 않고 config(91)다", async () => {
  const w = world({ settings: { ledgerCopyNamespace: "Olive_Copy" } });
  const result = await w.boot();
  expect(result).toMatchObject({ ok: false, code: SUPERVISOR_EXIT.config, step: "config", reason: "ledgerCopyNamespace" });
  expect(w.fake.starts).toBe(0);
});
