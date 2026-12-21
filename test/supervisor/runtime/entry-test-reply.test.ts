// 시험 고정 답의 허용값(OLIVE_TEST_REPLY, D-233). 값의 규칙은 OLIVE_TEST_JOBS와 같고, on은 시험 클러스터 이름(vm) + 실제 현관 + 대역
// 꺼짐에서만 받는다. 실제 현관을 받는 운영 이름에서도 on은 91이다(운영에 시험 길을 열지 않는다, 아래 단언). settingsFromEnv는 파일을 읽지 않으므로 여기의 거절은 아무 파일도 읽기 전의 91이다.
import { expect, test } from "bun:test";
import { SUPERVISOR_ENV, settingsFromEnv } from "../../../src/main/supervisor.ts";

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
const invalid = { ok: false, name: "OLIVE_TEST_REPLY", problem: "invalid" } as const;
const testReplyOf = (env: Record<string, string>) => {
  const parsed = settingsFromEnv({ ...FULL, ...env });
  return parsed.ok ? parsed.settings.testReply : parsed;
};

test("OLIVE_TEST_REPLY: 없음·빈 값·off는 꺼짐이고 on은 vm + 실제 현관 + 대역 꺼짐에서만 켬이다. OLIVE_TEST_JOBS를 요구하지도 켜지도 않는다", () => {
  for (const value of [undefined, "", "off"]) {
    for (const base of [{}, LIVE, { OLIVE_TEST_JOBS: "on", OLIVE_TEST_FRONTDOOR: "on" }] as Record<string, string>[]) {
      const env: Record<string, string> = { ...base };
      if (value !== undefined) env.OLIVE_TEST_REPLY = value;
      expect([JSON.stringify(env), testReplyOf(env)]).toEqual([JSON.stringify(env), false]);
    }
  }
  expect(testReplyOf({ ...LIVE, OLIVE_TEST_REPLY: "on" })).toBe(true);
  for (const jobs of ["on", "off"]) expect(testReplyOf({ ...LIVE, OLIVE_TEST_JOBS: jobs, OLIVE_TEST_REPLY: "on" })).toBe(true);
  const parsed = settingsFromEnv({ ...FULL, ...LIVE, OLIVE_TEST_REPLY: "on" });
  if (!parsed.ok) throw new Error(parsed.name);
  expect([parsed.settings.testJobs, parsed.settings.testAssign, parsed.frontDoor]).toEqual([false, false, "live"]);
});

test("OLIVE_TEST_REPLY=on은 운영 이름, 현관 없음, 시험 현관 대역, 실제 현관 꺼짐에서 91이다. on·off 밖의 값도 91이다", () => {
  // 운영 이름은 실제 현관을 받지만 시험 고정 답은 받지 않는다. 실제 현관이 있든 없든 91이다.
  expect(testReplyOf({ OLIVE_ENVIRONMENT: "prod", OLIVE_TEST_REPLY: "on" })).toEqual(invalid);
  expect(testReplyOf({ OLIVE_ENVIRONMENT: "prod", ...LIVE, OLIVE_TEST_REPLY: "on" })).toEqual(invalid);
  expect(testReplyOf({ OLIVE_ENVIRONMENT: "prod", ...LIVE })).toBe(false);
  expect(testReplyOf({ OLIVE_TEST_REPLY: "on" })).toEqual(invalid);
  expect(testReplyOf({ OLIVE_LIVE_FRONTDOOR: "off", OLIVE_TEST_REPLY: "on" })).toEqual(invalid);
  expect(testReplyOf({ OLIVE_TEST_JOBS: "on", OLIVE_TEST_FRONTDOOR: "on", OLIVE_TEST_REPLY: "on" })).toEqual(invalid);
  for (const bad of ["ON", "true", "1", "yes", " on", "on "]) expect([bad, testReplyOf({ ...LIVE, OLIVE_TEST_REPLY: bad })]).toEqual([bad, invalid]);
  // 다른 이름의 거절이 먼저다(필수 이름, 실제 현관의 조건).
  expect(settingsFromEnv({ ...FULL, OLIVE_ENVIRONMENT: "home", ...LIVE, OLIVE_TEST_REPLY: "on" })).toEqual({ ok: false, name: "OLIVE_LIVE_FRONTDOOR", problem: "invalid" });
});
