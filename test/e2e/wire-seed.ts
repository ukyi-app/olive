// wire-scenario.ts보다 먼저 읽히는 씨앗(bun --preload). 난수와 키를 고정된 열로 바꿔, 같은 차례로 만든 식별자와 서명이 실행마다 같다.
// 끝나지 않은 입출력을 세는 자리(wire-inflight.ts)도 제품 모듈보다 먼저 읽혀야 해서 여기서 읽는다.
// 이 바꿈은 프로세스 전체에 걸리므로 시험 프로세스에서 읽지 않고, 시나리오를 돌리는 자식 프로세스에만 준다.
import { createRequire, syncBuiltinESMExports } from "node:module";
import "./wire-inflight.ts";

const crypto = createRequire(import.meta.url)("node:crypto") as Record<string, unknown> & typeof import("node:crypto");
const { createHash, createPrivateKey, createPublicKey, generateKeyPairSync } = crypto;
let drawn = 0;
function bytes(length: number): Buffer {
  const parts: Buffer[] = [];
  for (let size = 0; size < length; size += 32) parts.push(createHash("sha256").update(`wire-seed-${drawn++}`).digest());
  return Buffer.concat(parts).subarray(0, length);
}
function uuid(): string {
  const raw = bytes(16);
  raw[6] = (raw[6]! & 0x0f) | 0x40;
  raw[8] = (raw[8]! & 0x3f) | 0x80;
  return raw.toString("hex").replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
}
function fill<T extends ArrayBufferView>(view: T): T {
  new Uint8Array(view.buffer, view.byteOffset, view.byteLength).set(bytes(view.byteLength));
  return view;
}
// PKCS8로 싼 Ed25519 개인 키의 앞 16바이트(RFC 8410). 뒤 32바이트가 씨앗이다.
const ED25519_PKCS8 = Buffer.from("302e020100300506032b657004220420", "hex");
Object.assign(crypto, {
  randomUUID: uuid,
  randomBytes: bytes,
  getRandomValues: fill,
  generateKeyPairSync: (type: string, options?: unknown) => {
    if (type !== "ed25519") return (generateKeyPairSync as (type: string, options?: unknown) => unknown)(type, options);
    const privateKey = createPrivateKey({ key: Buffer.concat([ED25519_PKCS8, bytes(32)]), format: "der", type: "pkcs8" });
    return { privateKey, publicKey: createPublicKey(privateKey) };
  },
});
syncBuiltinESMExports();
Object.defineProperty(globalThis.crypto, "randomUUID", { value: uuid });
Object.defineProperty(globalThis.crypto, "getRandomValues", { value: fill });
