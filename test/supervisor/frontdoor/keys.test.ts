// 실제 현관 링크의 키 포트(keys.ts, D-200): 현관 공개 키·감독 v2 개인 키의 꼴 판정과, 만든 두 포트가 this 없이 계약의 seal·검증과 맞는지.
import { expect, test } from "bun:test";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { FRONTDOOR_CONTRACT } from "../../../src/contract/v2/index.ts";
import { createFrontDoorKeys, FrontDoorKeyError } from "../../../src/supervisor/frontdoor/keys.ts";

const pair = () => generateKeyPairSync("ed25519");
const publicPem = (p: ReturnType<typeof pair>) => p.publicKey.export({ type: "spki", format: "pem" }).toString();
const privatePem = (p: ReturnType<typeof pair>) => p.privateKey.export({ type: "pkcs8", format: "pem" }).toString();

const fail = (front: string, seal: string) => {
  try {
    createFrontDoorKeys(front, seal);
  } catch (error) {
    if (error instanceof FrontDoorKeyError) return [error.key, error.reason];
    return ["threw", String(error)];
  }
  return null;
};

test("두 포트는 this 없이 부를 수 있고, seal은 감독 키로 봉해 그 공개 키로 검증되며, frontDoorKey는 현관 공개 키다", async () => {
  const front = pair();
  const supervisor = pair();
  const { seal, frontDoorKey } = createFrontDoorKeys(publicPem(front), privatePem(supervisor));
  expect(frontDoorKey().equals(front.publicKey)).toBe(true);
  const now = Date.now();
  const envelope = seal({ sender: "supervisor", recipient: "front-door", action: "stop_record_lookup", request_id: randomUUID(), issued_at: now, nonce: randomBytes(16).toString("hex"), body: {} });
  const ctx = (key: typeof supervisor.publicKey) => ({
    now,
    expectedRecipient: "front-door" as const,
    publicKeyFor: (sender: string) => (sender === "supervisor" ? key : undefined),
    handshake: "agreed" as const,
    intakeOpen: true,
    generations: { stop: { known: false }, execution: { known: false } } as const,
    awaiting: () => undefined,
    nonces: { consume: () => true },
  });
  const verified = await FRONTDOOR_CONTRACT.verify(JSON.parse(JSON.stringify(envelope)), ctx(supervisor.publicKey) as never);
  const wrongKey = await FRONTDOOR_CONTRACT.verify(JSON.parse(JSON.stringify(envelope)), ctx(front.publicKey) as never);
  expect(verified).toMatchObject({ ok: true, action: "stop_record_lookup", sender: "supervisor" });
  expect(wrongKey).toMatchObject({ ok: false, reason: "bad_signature" });
});

test("현관 공개 키: 읽지 못함·개인 키 PEM·ed25519 아님은 frontDoorKey로, 감독 키: 읽지 못함·공개 키·ed25519 아님은 seal로 거절한다", () => {
  const good = pair();
  const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const rsaPublic = rsa.publicKey.export({ type: "spki", format: "pem" }).toString();
  const rsaPrivate = rsa.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  expect(fail(publicPem(good), privatePem(good))).toBeNull();
  // 앞뒤 빈 줄(Helm 블록 끝, echo >>로 더한 줄)은 개인 키와 같게 받는다. 개인 키 PEM은 빈 줄이 붙어도 not_public이다.
  for (const [front, seal] of [
    [`${publicPem(good)}\n`, privatePem(good)],
    [`\n${publicPem(good)}`, privatePem(good)],
    [`${publicPem(good).replaceAll("\n", "\r\n")}\r\n`, privatePem(good)],
    [publicPem(good), `\n${privatePem(good)}\n`],
  ] as const) {
    expect(fail(front, seal)).toBeNull();
  }
  expect(fail(`\n${privatePem(good)}\n`, privatePem(good))).toEqual(["frontDoorKey", "not_public"]);
  expect(fail("", privatePem(good))).toEqual(["frontDoorKey", "unreadable"]);
  expect(fail("not a key", privatePem(good))).toEqual(["frontDoorKey", "unreadable"]);
  // 개인 키 PEM은 createPublicKey가 받아 주지만 공개 자리에는 두지 않는다.
  expect(fail(privatePem(good), privatePem(good))).toEqual(["frontDoorKey", "not_public"]);
  expect(fail(rsaPublic, privatePem(good))).toEqual(["frontDoorKey", "not_ed25519"]);
  expect(fail(publicPem(good), "")).toEqual(["seal", "unreadable"]);
  expect(fail(publicPem(good), publicPem(good))).toEqual(["seal", "unreadable"]);
  expect(fail(publicPem(good), rsaPrivate)).toEqual(["seal", "not_ed25519"]);
  // 현관 키가 먼저다.
  expect(fail("", "")).toEqual(["frontDoorKey", "unreadable"]);
});

test("오류 글에 키 내용이 실리지 않는다", () => {
  const secret = privatePem(pair());
  try {
    createFrontDoorKeys(secret, secret);
    throw new Error("거절하지 않았다");
  } catch (error) {
    expect(error).toBeInstanceOf(FrontDoorKeyError);
    expect(String((error as Error).message)).not.toContain("PRIVATE");
    expect(JSON.stringify(error)).not.toContain("PRIVATE");
  }
});
