// 제어 쪽 자격 소켓(src/session/credential-socket.ts)의 넘기기 차례를 실제 경로 유닉스 소켓으로 본다.
// 기대값의 근거: 상대 uid가 본체 uid이고 상대가 준비 바이트를 보낸 뒤에만 값을 쓰고 닫는다. 대조가 틀리면 준비 바이트가 와도 쓰지 않는다.
// 본체 쪽 Bun이 연결 완료를 처리하기 전에 쓰고 닫으면 값이 버려지기 때문이다(본체 쪽 경합은 test/body/init.test.ts).
import { afterEach, expect, test } from "bun:test";
import { chmodSync } from "node:fs";
import { join } from "node:path";
import { type HandOff, offerCredential, peerOfSocket } from "../../src/session/credential-socket.ts";
import { scratch } from "../executor/support.ts";

const ME = process.getuid!();
const VALUE = new TextEncoder().encode("fake-credential-for-test");

const cleanups: (() => unknown)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

// 시험 쪽 상대: 받은 바이트 수와 닫힘을 모은다. ready()는 준비 바이트 하나를 보낸다.
async function peer(path: string) {
  const state = { bytes: 0, closed: false, socket: null as { write(data: Uint8Array): number } | null };
  await new Promise<void>((resolve, reject) => {
    Bun.connect<undefined>({
      unix: path,
      socket: {
        open: (socket) => {
          state.socket = socket;
          resolve();
        },
        data: (_socket, chunk) => {
          state.bytes += chunk.length;
        },
        close: () => {
          state.closed = true;
        },
        connectError: (_socket, error) => reject(error),
      },
    }).catch(reject);
  });
  return { state, ready: () => state.socket!.write(new Uint8Array([1])) };
}

function offer(uid: number) {
  const path = join(scratch("olive-credential-socket-"), "credential.sock");
  const socket = offerCredential({ path, mode: 0o600, uid, value: VALUE, chmod: chmodSync, peerOf: peerOfSocket });
  cleanups.push(() => socket.close());
  let result: HandOff | null = null;
  void socket.done.then((done) => (result = done));
  return { path, socket, result: () => result };
}

test("자격 소켓: 상대 uid가 맞아도 준비 바이트 전에는 아무것도 쓰지 않고, 준비 바이트를 받은 뒤 값을 다 쓰고 닫는다", async () => {
  const at = offer(ME);
  const body = await peer(at.path);
  await Bun.sleep(200);
  expect(body.state.bytes).toBe(0);
  expect(body.state.closed).toBe(false);
  expect(at.result()).toBeNull();
  expect(body.ready()).toBe(1);
  expect((await at.socket.done).kind).toBe<HandOff["kind"]>("delivered");
  await Bun.sleep(100);
  expect(body.state.bytes).toBe(VALUE.length);
  expect(body.state.closed).toBe(true);
});

test("자격 소켓: 상대 uid가 본체 uid가 아니면 준비 바이트를 보내도 값을 쓰지 않는다", async () => {
  const at = offer(ME + 1);
  const body = await peer(at.path);
  expect((await at.socket.done).kind).toBe<HandOff["kind"]>("peer_mismatch");
  body.ready();
  await Bun.sleep(100);
  expect(body.state.bytes).toBe(0);
});
