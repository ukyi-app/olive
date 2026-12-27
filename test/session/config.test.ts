// 세션 실행기 설정의 계약: 환경 이름마다 없음·틀림을 그 이름 하나로 돌려주고, 작업자 실행기와 함께 바뀌어야 하는 값은 같은 원천의 값이다.
import { expect, test } from "bun:test";
import { RECEIVE, RECONNECT, settingsFromEnv, TIMING } from "../../src/main/executor.ts";
import { SESSION_BODY, SESSION_BODY_ENV, SESSION_ENV, sessionSettingsFromEnv } from "../../src/session/config.ts";
import { SUPERVISOR_DNS, SUPERVISOR_URI } from "../transport/certs.ts";

const ENV: Record<(typeof SESSION_ENV)[number], string> = {
  OLIVE_INSTANCE: "session",
  OLIVE_POLICY_REVISION: "policy-r1",
  OLIVE_PROFILE_REVISION: "session-profile-r1",
  OLIVE_SUPERVISOR_ADDR: "10.43.0.10:7443",
  OLIVE_SUPERVISOR_SERVER_NAME: SUPERVISOR_DNS,
  OLIVE_SUPERVISOR_URI: SUPERVISOR_URI,
  OLIVE_STORE_DIR: "/var/lib/olive/store",
  OLIVE_TLS_DIR: "/etc/olive/tls",
  OLIVE_TRUST_DIR: "/etc/olive/trust",
  OLIVE_SIGNING_KEY_FILE: "/etc/olive/signing/key.pem",
  OLIVE_POD_UID: "0f0f0f0f-0000-4000-8000-000000000001",
};

test("세션 설정: 이름마다 없거나 빈 값이면 그 이름을 missing으로 돌려준다", () => {
  for (const name of SESSION_ENV) {
    for (const value of [undefined, ""]) {
      expect(sessionSettingsFromEnv({ ...ENV, [name]: value })).toEqual({ ok: false, name, problem: "missing" });
    }
  }
});

test("세션 설정: 꼴이 틀린 값은 그 이름을 invalid로 돌려준다", () => {
  const cases: [keyof typeof ENV, string][] = [
    ["OLIVE_INSTANCE", "Session"],
    ["OLIVE_INSTANCE", "a/b"],
    ["OLIVE_POLICY_REVISION", "-r1"],
    ["OLIVE_PROFILE_REVISION", "r 1"],
    ["OLIVE_SUPERVISOR_ADDR", "supervisor:7443"],
    ["OLIVE_SUPERVISOR_ADDR", "10.43.0.10:0"],
    ["OLIVE_SUPERVISOR_SERVER_NAME", "bad_name"],
    ["OLIVE_SUPERVISOR_URI", "spiffe://olive.internal/ns/olive-reader/executor/reader"],
    ["OLIVE_STORE_DIR", "store"],
    ["OLIVE_TLS_DIR", "tls"],
    ["OLIVE_TRUST_DIR", "trust"],
    ["OLIVE_SIGNING_KEY_FILE", "key.pem"],
    ["OLIVE_POD_UID", "0F0F0F0F-0000-4000-8000-000000000001"],
    ["OLIVE_POD_UID", "pod-1"],
  ];
  for (const [name, value] of cases) expect(sessionSettingsFromEnv({ ...ENV, [name]: value }), `${name}=${value}`).toEqual({ ok: false, name, problem: "invalid" });
});

test("세션 설정: 다시 붙기·수신 정책과 tick·멈춤 상한은 작업자 실행기 진입점의 같은 값이고, 주소·파일은 같은 규칙으로 읽는다", () => {
  const parsed = sessionSettingsFromEnv(ENV);
  if (!parsed.ok) throw new Error(parsed.name);
  const s = parsed.settings;
  expect(s.reconnect).toBe(RECONNECT);
  expect(s.receive).toBe(RECEIVE);
  // TLS 재료 다시 읽기 25초(작업자 실행기와 같은 상한), 자격 기다림 30초(영수증·값 틀의 전달 상한 10초씩 + 감독 처리 여유 10초), 본체 기동 120초(설계 2.3의 8).
  expect(s.timing).toEqual({ tickMs: TIMING.tickMs, stopWaitMs: TIMING.stopWaitMs, settleWaitMs: 25_000, credentialWaitMs: 30_000, bodyStartWaitMs: 120_000 });
  // D-197: 간격의 상한은 15초다.
  expect(RECONNECT.maxDelayMs).toBe(15_000);
  expect(s.supervisor).toEqual({ address: "10.43.0.10", port: 7443, serverName: SUPERVISOR_DNS, uri: SUPERVISOR_URI });
  expect(s.files).toEqual({
    signingKey: "/etc/olive/signing/key.pem",
    supervisorKey: "/etc/olive/trust/supervisor-signing.pub",
    certificate: "/etc/olive/tls/tls.crt",
    privateKey: "/etc/olive/tls/tls.key",
    trustBundle: "/etc/olive/trust/ca-bundle.pem",
  });
  // 같은 환경을 작업자 진입점이 읽은 값과 견준다(이름이 같은 칸은 같은 값이어야 한다).
  const worker = settingsFromEnv({ ...ENV, OLIVE_ROLE: "diagnosis", OLIVE_PROFILE_FILE: "/etc/olive/profile.json", OLIVE_AGENT_SOCKET: "/run/olive/agent.sock", OLIVE_POD_UID: "0f0f0f0f-0000-4000-8000-000000000001" });
  if (!worker.ok) throw new Error(worker.name);
  expect(s.supervisor).toEqual(worker.settings.supervisor);
  expect(s.files.certificate).toBe(worker.settings.files.certificate);
  expect(s.files.supervisorKey).toBe(worker.settings.files.supervisorKey);
  expect(s.files.trustBundle).toBe(worker.settings.files.trustBundle);
  expect(s.podUid).toBe(worker.settings.podUid);
  expect(s.generationMarker).toBe(worker.settings.generationMarker);
});

test("세션 설정: 턴 실패 보고는 on일 때만 켜지고, on·off 밖의 값은 invalid다", () => {
  for (const [value, expected] of [[undefined, false], ["", false], ["off", false], ["on", true]] as const) {
    const parsed = sessionSettingsFromEnv({ ...ENV, OLIVE_SESSION_TURN_REPORTS: value });
    if (!parsed.ok) throw new Error(parsed.name);
    expect(parsed.settings.turnReports, String(value)).toBe(expected);
  }
  for (const value of ["ON", "1", "true"]) expect(sessionSettingsFromEnv({ ...ENV, OLIVE_SESSION_TURN_REPORTS: value }), value).toEqual({ ok: false, name: "OLIVE_SESSION_TURN_REPORTS", problem: "invalid" });
});

// 본체 포트 스위치(기본 꺼짐). 기대값의 근거: 작업 계약 4(설정으로 닫아 둠), 설계 2.1(본체 uid 10002)·2.3의 6(자격 소켓 300초), J3(SIGTERM 뒤 5초).
const BODY = { OLIVE_HC_BIN: "/opt/hc/hc", OLIVE_RELAY_DIR: "/run/olive/relay", OLIVE_SESSION_DIR: "/var/lib/olive/sessions" };

test("세션 설정: 본체 포트 스위치가 없거나 off면 body는 null이고 본체 경로는 읽지 않는다", () => {
  for (const value of [undefined, "", "off"]) {
    const parsed = sessionSettingsFromEnv({ ...ENV, OLIVE_SESSION_BODY: value, OLIVE_HC_BIN: "relative" });
    if (!parsed.ok) throw new Error(`${value}: ${parsed.name}`);
    expect(parsed.settings.body, String(value)).toBeNull();
  }
});

test("세션 설정: 스위치가 on이면 세 경로를 받고, on·off 밖의 값은 invalid, 빠진 경로는 missing, 상대 경로는 invalid다", () => {
  const on = sessionSettingsFromEnv({ ...ENV, ...BODY, OLIVE_SESSION_BODY: "on" });
  if (!on.ok) throw new Error(on.name);
  expect(on.settings.body).toEqual({ hcBin: "/opt/hc/hc", relayDir: "/run/olive/relay", sessionDir: "/var/lib/olive/sessions" });
  for (const value of ["ON", "1", "true", "yes"]) {
    expect(sessionSettingsFromEnv({ ...ENV, ...BODY, OLIVE_SESSION_BODY: value }), value).toEqual({ ok: false, name: "OLIVE_SESSION_BODY", problem: "invalid" });
  }
  expect(SESSION_BODY_ENV).toEqual(["OLIVE_HC_BIN", "OLIVE_RELAY_DIR", "OLIVE_SESSION_DIR"]);
  for (const name of SESSION_BODY_ENV) {
    for (const value of [undefined, ""]) {
      expect(sessionSettingsFromEnv({ ...ENV, ...BODY, OLIVE_SESSION_BODY: "on", [name]: value }), name).toEqual({ ok: false, name, problem: "missing" });
    }
    expect(sessionSettingsFromEnv({ ...ENV, ...BODY, OLIVE_SESSION_BODY: "on", [name]: "relative/path" }), name).toEqual({ ok: false, name, problem: "invalid" });
  }
  // 수신점 검사 간격은 설계 2.6의 10초다.
  expect(SESSION_BODY).toEqual({ uid: 10002, pollMs: 500, graceMs: 5_000, listenerScanMs: 10_000 });
});
