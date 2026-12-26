import { expect, test } from "bun:test";
import { AGENT_EXIT } from "../../src/agent/agent.ts";
import { BODY_EXIT } from "../../src/body/exit.ts";
import { EXECUTOR_EXIT } from "../../src/executor/runtime.ts";
import { LEDGER_COPY_EXIT } from "../../src/ledger-copy/job.ts";
import { AGENT_INSTALL_EXIT } from "../../src/main/agent-install.ts";
import { LEDGER_INIT_EXIT } from "../../src/main/ledger-init.ts";
import { RESULT_DIR_INIT_EXIT } from "../../src/main/result-dir-init.ts";
import { ROLE_AGENT_EXIT } from "../../src/main/role-agent.ts";
import { FREE_TEXT_ENV, LOGS_METRICS_ENV, RELAY_ENV, RELAY_EXIT, relaySettingsFromEnv } from "../../src/observation/settings.ts";
import { SESSION_EXIT } from "../../src/session/runtime.ts";
import { SUPERVISOR_EXIT } from "../../src/supervisor/runtime/boot.ts";

const GOOD = {
  OLIVE_OBSERVATION_PORT: "8080",
  OLIVE_OBSERVATION_AUTHORITY: "10.43.0.50:8080",
  OLIVE_OBSERVATION_API_URL: "https://10.43.0.1:443",
  OLIVE_OBSERVATION_TOKEN_FILE: "/run/token",
  OLIVE_OBSERVATION_CA_FILE: "/run/ca.crt",
};

test("observation settings: 다섯 값이 모두 있어야 하고, 없는 첫 이름을 알린다", () => {
  // URL은 기본 포트를 지운 꼴이 origin이다. 차트가 :443을 적으면 거절한다.
  expect(relaySettingsFromEnv(GOOD)).toEqual({ ok: false, name: "OLIVE_OBSERVATION_API_URL", problem: "invalid" });
  const good = { ...GOOD, OLIVE_OBSERVATION_API_URL: "https://10.43.0.1" };
  expect(relaySettingsFromEnv(good)).toEqual({
    ok: true,
    settings: { port: 8080, authority: "10.43.0.50:8080", apiUrl: "https://10.43.0.1", tokenFile: "/run/token", caFile: "/run/ca.crt" },
  });
  for (const name of RELAY_ENV) {
    expect(relaySettingsFromEnv({ ...good, [name]: "" })).toEqual({ ok: false, name, problem: "missing" });
  }
  const wrong: readonly (readonly [string, string])[] = [
    ["OLIVE_OBSERVATION_PORT", "0"],
    ["OLIVE_OBSERVATION_PORT", "65536"],
    ["OLIVE_OBSERVATION_AUTHORITY", "http://10.43.0.50"],
    ["OLIVE_OBSERVATION_API_URL", "http://10.43.0.1"],
    ["OLIVE_OBSERVATION_API_URL", "https://10.43.0.1/api"],
    ["OLIVE_OBSERVATION_API_URL", "https://user@10.43.0.1"],
    ["OLIVE_OBSERVATION_TOKEN_FILE", "token"],
    ["OLIVE_OBSERVATION_CA_FILE", "ca.crt"],
    ["HTTPS_PROXY", "http://proxy:3128"],
    ["all_proxy", "http://proxy:3128"],
    ["BUN_CONFIG_VERBOSE_FETCH", "curl"],
  ];
  for (const [name, value] of wrong) expect([value, relaySettingsFromEnv({ ...good, [name]: value })]).toEqual([value, { ok: false, name, problem: "invalid" }]);
});

test("observation settings: 로그·지표 주소는 없어도 뜨고, 있으면 경로 없는 http 주소여야 한다", () => {
  const good = { ...GOOD, OLIVE_OBSERVATION_API_URL: "https://10.43.0.1" };
  expect(LOGS_METRICS_ENV).toBe("OLIVE_OBSERVATION_LOGS_METRICS_URL");
  const urlOf = (value: string | undefined) => {
    const env = relaySettingsFromEnv({ ...good, OLIVE_OBSERVATION_LOGS_METRICS_URL: value });
    return env.ok ? env.settings.logsMetricsUrl : [env.name, env.problem];
  };
  expect([urlOf(undefined), urlOf("")]).toEqual([undefined, undefined]);
  expect(urlOf("http://10.43.0.60:8427")).toBe("http://10.43.0.60:8427");
  for (const value of ["10.43.0.60:8427", "https://10.43.0.60:8427", "http://10.43.0.60:8427/", "http://10.43.0.60:8427/select", "http://user:pw@10.43.0.60:8427", "http://10.43.0.60:80", "file:///tmp"]) {
    expect([value, urlOf(value)]).toEqual([value, ["OLIVE_OBSERVATION_LOGS_METRICS_URL", "invalid"]]);
  }
});

test("observation settings: 자유 글은 on 한 낱말일 때만 열리고, 없거나 다른 값이면 거절하지 않고 줄인 모드다", () => {
  const good = { ...GOOD, OLIVE_OBSERVATION_API_URL: "https://10.43.0.1" };
  expect(FREE_TEXT_ENV).toBe("OLIVE_OBSERVATION_FREE_TEXT");
  const modeOf = (value: string | undefined) => {
    const env = relaySettingsFromEnv({ ...good, OLIVE_OBSERVATION_FREE_TEXT: value });
    return env.ok ? env.settings.freeText === true : [env.name, env.problem];
  };
  expect([modeOf("on"), relaySettingsFromEnv(good).ok]).toEqual([true, true]);
  for (const value of [undefined, "", "true", "1", "ON", "On", "onn", "0n", " on", "on ", "on\n", "'on'", "yes", "off", "false", "free_text"]) expect([value, modeOf(value)]).toEqual([value, false]);
});

test("observation settings: 종료 코드는 0 밖에서 서로 다르고 다른 진입점의 표와 겹치지 않는다", () => {
  const own = Object.values(RELAY_EXIT).filter((code) => code !== 0);
  expect(new Set(own).size).toBe(own.length);
  const others = new Set<number>([64, 69]);
  for (const table of [AGENT_EXIT, BODY_EXIT, EXECUTOR_EXIT, AGENT_INSTALL_EXIT, LEDGER_COPY_EXIT, LEDGER_INIT_EXIT, RESULT_DIR_INIT_EXIT, ROLE_AGENT_EXIT, SESSION_EXIT, SUPERVISOR_EXIT]) {
    for (const code of Object.values(table)) others.add(code);
  }
  for (const code of own) expect(others.has(code), String(code)).toBe(false);
});
