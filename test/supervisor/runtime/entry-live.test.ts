// 감독 진입점의 실제 현관 선택(OLIVE_LIVE_FRONTDOOR, D-87·D-202·D-222)과 키 파일 읽기(liveFrontDoorFrom, D-200). settingsFromEnv는 파일을
// 읽지 않으므로 여기의 거절은 아무 파일도 읽기 전의 91이다. 진입점을 실제로 띄운 91·통과는 test/entrypoints.test.ts가 본다.
import { expect, test } from "bun:test";
import { generateKeyPairSync, type KeyObject, randomBytes, randomUUID } from "node:crypto";
import { FRONTDOOR_CONTRACT } from "../../../src/contract/v2/index.ts";
import { LIVE_FRONT_DOOR_ENVIRONMENTS, type LiveFrontDoorEnv, liveFrontDoorFrom, SUPERVISOR_ENV, settingsFromEnv } from "../../../src/main/supervisor.ts";
import { frontDoorOriginOf } from "../../../src/supervisor/frontdoor/effects.ts";
import { testOriginOf } from "../../../src/supervisor/frontdoor/test-double.ts";

const FULL: Record<(typeof SUPERVISOR_ENV)[number], string> = {
  OLIVE_SUPERVISOR_PORT: "8443",
  OLIVE_LEDGER_DIR: "/var/lib/olive",
  OLIVE_SIGNING_KEY_DIR: "/etc/olive/signing",
  OLIVE_ACCOUNTS_DIR: "/etc/olive/accounts",
  OLIVE_TLS_DIR: "/etc/olive/tls",
  OLIVE_TRUST_DIR: "/etc/olive/trust",
  OLIVE_REGISTRY_FILE: "/etc/olive/registry/registry.json",
  OLIVE_ENVIRONMENT: "vm",
  OLIVE_TARGETS: JSON.stringify([{ target: "reader", namespace: "olive-reader", roles: ["isolated_reader"] }]),
  OLIVE_POLICY_REVISION: "policy-1",
  OLIVE_RESULT_DIR: "/var/lib/olive/results",
};
const LIVE = {
  OLIVE_LIVE_FRONTDOOR: "on",
  OLIVE_FRONTDOOR_NAMESPACE: "olive-frontdoor",
  OLIVE_FRONTDOOR_KEY_FILE: "/etc/olive/frontdoor/front-door.pub",
  OLIVE_V2_SIGNING_KEY_FILE: "/etc/olive/v2-signing/supervisor-v2.key",
};
const invalid = (name: string) => ({ ok: false, name, problem: "invalid" }) as const;

test("실제 현관: 시험 클러스터(vm)와 운영(prod) 이름에서 받고, 필수 이웃은 현관 하나, 출처는 계약의 이름 둘, 네임스페이스·키 경로를 그대로 옮긴다", () => {
  for (const environment of ["vm", "prod"]) {
    const parsed = settingsFromEnv({ ...FULL, OLIVE_ENVIRONMENT: environment, ...LIVE });
    if (!parsed.ok) throw new Error(`${environment}: ${parsed.name} ${parsed.problem}`);
    expect(parsed.frontDoor).toBe("live");
    expect(parsed.live).toEqual({
      namespace: "olive-frontdoor",
      keyFiles: { frontDoorKey: "/etc/olive/frontdoor/front-door.pub", seal: "/etc/olive/v2-signing/supervisor-v2.key" },
    });
    expect(parsed.settings.otherPeers).toEqual(["front-door"]);
    expect(parsed.settings.assign.originOf).toBe(frontDoorOriginOf);
    expect([parsed.settings.assign.originOf("admin"), parsed.settings.assign.originOf("alert"), parsed.settings.assign.originOf("test-front-door")]).toEqual(["admin", "alert", undefined]);
    // 시험 작업 값은 보지 않는다(켜져도 꺼져도 받는다).
    for (const jobs of ["on", "off"]) {
      const other = settingsFromEnv({ ...FULL, OLIVE_ENVIRONMENT: environment, ...LIVE, OLIVE_TEST_JOBS: jobs });
      expect([environment, jobs, other.ok && other.frontDoor]).toEqual([environment, jobs, "live"]);
    }
  }
});

test("실제 현관이 아니면 지금 그대로다: 필수 이웃은 현관·관측 중계, live는 null, 네임스페이스·키 경로는 보지 않는다", () => {
  for (const [env, choice, originOf] of [
    [{}, "absent", null],
    [{ OLIVE_LIVE_FRONTDOOR: "" }, "absent", null],
    [{ OLIVE_LIVE_FRONTDOOR: "off", OLIVE_FRONTDOOR_NAMESPACE: "Bad_NS", OLIVE_FRONTDOOR_KEY_FILE: "relative" }, "absent", null],
    [{ OLIVE_TEST_JOBS: "on", OLIVE_TEST_FRONTDOOR: "on", OLIVE_LIVE_FRONTDOOR: "off" }, "test_double", testOriginOf],
  ] as const) {
    const parsed = settingsFromEnv({ ...FULL, ...env });
    if (!parsed.ok) throw new Error(`${JSON.stringify(env)}: ${parsed.name}`);
    expect([JSON.stringify(env), parsed.frontDoor, parsed.live, parsed.settings.otherPeers]).toEqual([JSON.stringify(env), choice, null, ["front-door", "observation-relay"]]);
    if (originOf !== null) expect(parsed.settings.assign.originOf).toBe(originOf);
    else expect(parsed.settings.assign.originOf("admin")).toBeUndefined();
  }
});

test("D-202·D-229: 실제 현관을 받는 이름은 닫힌 목록 vm·prod뿐이고, 글자까지 그 둘이 아닌 이름은 91로 거절한다", () => {
  expect([...LIVE_FRONT_DOOR_ENVIRONMENTS].sort()).toEqual(["prod", "vm"]);
  expect(Object.isFrozen(LIVE_FRONT_DOOR_ENVIRONMENTS)).toBe(true);
  for (const environment of ["home", "vm-1", "avm", "vmx", "prod-1", "preprod", "production", "staging"]) {
    expect([environment, settingsFromEnv({ ...FULL, OLIVE_ENVIRONMENT: environment, ...LIVE })]).toEqual([environment, invalid("OLIVE_LIVE_FRONTDOOR")]);
  }
  // 꼴부터 틀린 이름은 필수 이름의 꼴 검사가 먼저 거절한다(어느 쪽이든 91이고 현관은 없다).
  for (const environment of ["VM", " vm", "vm ", "PROD", " prod", "prod "]) {
    expect(settingsFromEnv({ ...FULL, OLIVE_ENVIRONMENT: environment, ...LIVE })).toEqual(invalid("OLIVE_ENVIRONMENT"));
  }
});

test("시험 현관 대역과 함께 켜면 91이다(현관은 하나다). 값의 꼴이 on·off 밖이면 91이다", () => {
  expect(settingsFromEnv({ ...FULL, ...LIVE, OLIVE_TEST_JOBS: "on", OLIVE_TEST_FRONTDOOR: "on" })).toEqual(invalid("OLIVE_LIVE_FRONTDOOR"));
  for (const bad of ["ON", "true", "1", "live", " on", "on "]) {
    expect([bad, settingsFromEnv({ ...FULL, ...LIVE, OLIVE_LIVE_FRONTDOOR: bad })]).toEqual([bad, invalid("OLIVE_LIVE_FRONTDOOR")]);
    expect([bad, settingsFromEnv({ ...FULL, OLIVE_ENVIRONMENT: "home", OLIVE_LIVE_FRONTDOOR: bad })]).toEqual([bad, invalid("OLIVE_LIVE_FRONTDOOR")]);
  }
  // 대역 쪽 거절(시험 작업 꺼짐)이 먼저다.
  expect(settingsFromEnv({ ...FULL, ...LIVE, OLIVE_TEST_FRONTDOOR: "on" })).toEqual(invalid("OLIVE_TEST_FRONTDOOR"));
});

test("운영 이름(prod)에서 실제 현관을 켜도 시험 현관 대역은 열리지 않는다: 대역은 시험 작업과 함께여도 91이다", () => {
  const prod = { ...FULL, OLIVE_ENVIRONMENT: "prod" };
  for (const extra of [{ OLIVE_TEST_JOBS: "on", OLIVE_TEST_FRONTDOOR: "on" }, { ...LIVE, OLIVE_TEST_JOBS: "on", OLIVE_TEST_FRONTDOOR: "on" }]) {
    expect([JSON.stringify(extra), settingsFromEnv({ ...prod, ...extra })]).toEqual([JSON.stringify(extra), invalid("OLIVE_TEST_FRONTDOOR")]);
  }
  const live = settingsFromEnv({ ...prod, ...LIVE, OLIVE_TEST_FRONTDOOR: "off" });
  if (!live.ok) throw new Error(live.name);
  expect([live.frontDoor, live.settings.testReply]).toEqual(["live", false]);
});

test("실제 현관을 켜면 네임스페이스·키 경로 둘이 있어야 하고(없으면 missing), 네임스페이스 꼴·절대 경로가 아니면 invalid다", () => {
  for (const name of ["OLIVE_FRONTDOOR_NAMESPACE", "OLIVE_FRONTDOOR_KEY_FILE", "OLIVE_V2_SIGNING_KEY_FILE"] as const) {
    expect(settingsFromEnv({ ...FULL, ...LIVE, [name]: "" })).toEqual({ ok: false, name, problem: "missing" });
    const { [name]: _, ...rest } = LIVE;
    expect(settingsFromEnv({ ...FULL, ...rest })).toEqual({ ok: false, name, problem: "missing" });
  }
  for (const [name, value] of [
    ["OLIVE_FRONTDOOR_NAMESPACE", "Olive"],
    ["OLIVE_FRONTDOOR_NAMESPACE", "olive/front-door"],
    ["OLIVE_FRONTDOOR_NAMESPACE", "-olive"],
    ["OLIVE_FRONTDOOR_KEY_FILE", "front-door.pub"],
    ["OLIVE_V2_SIGNING_KEY_FILE", "keys/supervisor-v2.key"],
  ] as const) {
    expect([name, value, settingsFromEnv({ ...FULL, ...LIVE, [name]: value })]).toEqual([name, value, invalid(name)]);
  }
  // 목록 밖 이름의 거절이 키 경로 검사보다 먼저다.
  expect(settingsFromEnv({ ...FULL, OLIVE_ENVIRONMENT: "home", OLIVE_LIVE_FRONTDOOR: "on" })).toEqual(invalid("OLIVE_LIVE_FRONTDOOR"));
});

// ---- 키 파일 ----

const ENV: LiveFrontDoorEnv = { namespace: "olive-frontdoor", keyFiles: { frontDoorKey: "/k/front-door.pub", seal: "/k/supervisor-v2.key" } };
const pem = {
  pub: (p: { publicKey: KeyObject }) => p.publicKey.export({ type: "spki", format: "pem" }).toString(),
  priv: (p: { privateKey: KeyObject }) => p.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
};
const files = (map: Record<string, string | Uint8Array | Error>) => {
  const read: string[] = [];
  const readFile = async (path: string) => {
    read.push(path);
    const value = map[path];
    if (value === undefined) throw new Error("ENOENT");
    if (value instanceof Error) throw value;
    return typeof value === "string" ? new TextEncoder().encode(value) : value;
  };
  return { read, readFile };
};

test("키 두 파일을 읽어 실제 현관을 만든다: 네임스페이스 그대로, seal은 감독 v2 키로 봉하고 frontDoorKey는 현관 공개 키다", async () => {
  const front = generateKeyPairSync("ed25519");
  const supervisor = generateKeyPairSync("ed25519");
  const fs = files({ [ENV.keyFiles.frontDoorKey]: pem.pub(front), [ENV.keyFiles.seal]: pem.priv(supervisor) });
  const loaded = await liveFrontDoorFrom(ENV, fs.readFile);
  if (!loaded.ok) throw new Error(`${loaded.name} ${loaded.reason}`);
  expect(fs.read).toEqual([ENV.keyFiles.frontDoorKey, ENV.keyFiles.seal]);
  expect(loaded.front.kind).toBe("live");
  expect(loaded.front.namespace).toBe("olive-frontdoor");
  const { seal, frontDoorKey } = loaded.front;
  expect(frontDoorKey()?.equals(front.publicKey)).toBe(true);
  const envelope = seal({ sender: "supervisor", recipient: "front-door", action: "stop_record_lookup", request_id: randomUUID(), issued_at: Date.now(), nonce: randomBytes(16).toString("hex"), body: {} });
  const ours = FRONTDOOR_CONTRACT.seal({ ...envelope.header, body: envelope.body } as never, supervisor.privateKey);
  expect(envelope.signature).toBe(ours.signature);
});

test("키 파일을 읽지 못함·빔·UTF-8 아님·꼴 틀림은 그 환경 이름과 사유로 거절한다(빈 키로 뜨지 않는다). 사유에 경로·키 내용이 없다", async () => {
  const good = generateKeyPairSync("ed25519");
  const pub = pem.pub(good);
  const priv = pem.priv(good);
  const F = ENV.keyFiles.frontDoorKey;
  const P = ENV.keyFiles.seal;
  for (const [map, name, reason] of [
    [{ [P]: priv }, "OLIVE_FRONTDOOR_KEY_FILE", "unreadable"],
    [{ [F]: pub }, "OLIVE_V2_SIGNING_KEY_FILE", "unreadable"],
    [{ [F]: new Error("EACCES"), [P]: priv }, "OLIVE_FRONTDOOR_KEY_FILE", "unreadable"],
    [{ [F]: "", [P]: priv }, "OLIVE_FRONTDOOR_KEY_FILE", "empty"],
    [{ [F]: pub, [P]: "" }, "OLIVE_V2_SIGNING_KEY_FILE", "empty"],
    [{ [F]: new Uint8Array([0xff, 0xfe]), [P]: priv }, "OLIVE_FRONTDOOR_KEY_FILE", "not_utf8"],
    [{ [F]: priv, [P]: priv }, "OLIVE_FRONTDOOR_KEY_FILE", "not_public"],
    [{ [F]: "garbage", [P]: priv }, "OLIVE_FRONTDOOR_KEY_FILE", "unreadable"],
    [{ [F]: pub, [P]: pub }, "OLIVE_V2_SIGNING_KEY_FILE", "unreadable"],
  ] as const) {
    const loaded = await liveFrontDoorFrom(ENV, files(map as Record<string, string | Uint8Array | Error>).readFile);
    expect([name, reason, loaded]).toEqual([name, reason, { ok: false, name, reason }]);
  }
});
