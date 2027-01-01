// 감독 진입점의 환경 → 값(settingsFromEnv). 이름마다 없음·틀림이 첫 걸린 이름 하나로 돌아오고(값은 싣지 않는다), 다 있으면 경로와
// 등록표 설정을 그대로 옮긴다. 진입점을 실제로 띄워 91로 끝나는 것은 test/entrypoints.test.ts가 본다.
import { expect, test } from "bun:test";
import { limits } from "../../../src/contract/v1/index.ts";
import { SUPERVISOR_ENV, SUPERVISOR_OPTIONAL_ENV, settingsFromEnv } from "../../../src/main/supervisor.ts";
import { readText } from "../../files.ts";

const FULL: Record<(typeof SUPERVISOR_ENV)[number], string> = {
  OLIVE_SUPERVISOR_PORT: "8443",
  OLIVE_LEDGER_DIR: "/var/lib/olive",
  OLIVE_SIGNING_KEY_DIR: "/etc/olive/signing",
  OLIVE_ACCOUNTS_DIR: "/etc/olive/accounts",
  OLIVE_TLS_DIR: "/etc/olive/tls",
  OLIVE_TRUST_DIR: "/etc/olive/trust",
  OLIVE_REGISTRY_FILE: "/etc/olive/registry/registry.json",
  OLIVE_ENVIRONMENT: "home",
  OLIVE_TARGETS: JSON.stringify([{ target: "reader", namespace: "olive-reader", roles: ["isolated_reader"] }]),
  OLIVE_POLICY_REVISION: "policy-1",
  OLIVE_RESULT_DIR: "/var/lib/olive/results",
};

test("환경이 모두 있으면 경로·등록표 설정·정책 revision을 옮기고, 장부는 reopen 자리 하나다", () => {
  const parsed = settingsFromEnv(FULL);
  if (!parsed.ok) throw new Error(`${parsed.name} ${parsed.problem}`);
  const s = parsed.settings;
  expect(s.listen).toEqual({ host: "0.0.0.0", port: 8443 });
  expect(s.files).toEqual({
    certificate: "/etc/olive/tls/tls.crt",
    privateKey: "/etc/olive/tls/tls.key",
    trustBundle: "/etc/olive/trust/ca-bundle.pem",
    signingKey: "/etc/olive/signing/supervisor-signing.key",
    registry: "/etc/olive/registry/registry.json",
  });
  expect(s.ledgerPath).toBe("/var/lib/olive/supervisor.db");
  expect(s.resultDir).toBe("/var/lib/olive/results");
  expect(s.registry).toEqual({ environment: "home", targets: [{ target: "reader", namespace: "olive-reader", roles: ["isolated_reader"] }] });
  expect(s.expectedPolicyRevision).toBe("policy-1");
  expect(s.otherPeers).toEqual(["front-door", "observation-relay"]);
  expect(s.credentials.dir).toBe("/etc/olive/accounts");
  expect(s.credentials.maxBytes).toBeLessThanOrEqual(16_384);
  // 서버의 송신 대기 상한(S35): 틀 하나의 최대 크기 네 배. 서버로 그대로 넘기는 것은 boot.test.ts "같은 객체"가 본다.
  expect(s.maxPendingWriteBytes).toBe(limits.MAX_MESSAGE_BYTES * 4);
  // 배정은 닫힌 값이다: 등록행·계정·실행 계획이 없다.
  expect([s.assign.assignment.registrations.length, s.assign.accounts.length, s.assign.plans.length]).toEqual([0, 0, 0]);
});

test("환경 이름마다 비면 그 이름 하나로 missing이다(차례대로 첫 이름)", () => {
  for (const name of SUPERVISOR_ENV) {
    expect(settingsFromEnv({ ...FULL, [name]: "" })).toEqual({ ok: false, name, problem: "missing" });
    const { [name]: _, ...rest } = FULL;
    expect(settingsFromEnv(rest)).toEqual({ ok: false, name, problem: "missing" });
  }
  expect(settingsFromEnv({})).toEqual({ ok: false, name: "OLIVE_SUPERVISOR_PORT", problem: "missing" });
});

test("꼴이 틀리면 그 이름으로 invalid다(포트 범위, 상대 경로, 등록표 설정, revision)", () => {
  const cases: [string, string, string][] = [
    ["OLIVE_SUPERVISOR_PORT", "0", "OLIVE_SUPERVISOR_PORT"],
    ["OLIVE_SUPERVISOR_PORT", "65536", "OLIVE_SUPERVISOR_PORT"],
    ["OLIVE_SUPERVISOR_PORT", "84a3", "OLIVE_SUPERVISOR_PORT"],
    ["OLIVE_LEDGER_DIR", "var/lib/olive", "OLIVE_LEDGER_DIR"],
    ["OLIVE_RESULT_DIR", "results", "OLIVE_RESULT_DIR"],
    ["OLIVE_REGISTRY_FILE", "registry.json", "OLIVE_REGISTRY_FILE"],
    ["OLIVE_TARGETS", "not json", "OLIVE_TARGETS"],
    ["OLIVE_TARGETS", JSON.stringify([{ target: "reader", namespace: "olive-reader", roles: ["no_such_role"] }]), "OLIVE_TARGETS"],
    ["OLIVE_POLICY_REVISION", "-bad", "OLIVE_POLICY_REVISION"],
  ];
  for (const [name, value, expected] of cases) {
    expect([name, value, settingsFromEnv({ ...FULL, [name]: value })]).toEqual([name, value, { ok: false, name: expected, problem: "invalid" }]);
  }
});

test("OLIVE_TEST_JOBS: 없음·빈 값·off는 꺼짐, on은 켬, 그 밖의 값은 그 이름으로 invalid다. 필수 이름의 없음이 먼저다", () => {
  const testJobs = (value?: string) => {
    const parsed = settingsFromEnv(value === undefined ? FULL : { ...FULL, OLIVE_TEST_JOBS: value });
    return parsed.ok ? parsed.settings.testJobs : parsed;
  };
  expect([testJobs(), testJobs(""), testJobs("off"), testJobs("on")]).toEqual([false, false, false, true]);
  for (const bad of ["ON", "true", "1", "yes", " on", "on "]) expect(testJobs(bad), bad).toEqual({ ok: false, name: "OLIVE_TEST_JOBS", problem: "invalid" });
  expect(settingsFromEnv({ ...FULL, OLIVE_SUPERVISOR_PORT: "", OLIVE_TEST_JOBS: "x" })).toEqual({ ok: false, name: "OLIVE_SUPERVISOR_PORT", problem: "missing" });
});

test("OLIVE_LEDGER_COPY_NAMESPACE: 없음·빈 값은 사본 내주기 없음, 네임스페이스 꼴이면 그 값, 그 밖은 그 이름으로 invalid다", () => {
  const copy = (value?: string) => {
    const parsed = settingsFromEnv(value === undefined ? FULL : { ...FULL, OLIVE_LEDGER_COPY_NAMESPACE: value });
    return parsed.ok ? (parsed.settings.ledgerCopyNamespace ?? null) : parsed;
  };
  expect([copy(), copy(""), copy("olive-ledger-copy")]).toEqual([null, null, "olive-ledger-copy"]);
  for (const bad of ["Olive", "-x", "a/b", "olive_ledger"]) expect(copy(bad), bad).toEqual({ ok: false, name: "OLIVE_LEDGER_COPY_NAMESPACE", problem: "invalid" });
});

test("OLIVE_ACCOUNT_REGISTRY_FILE: 없음·빈 값은 등록 설정 없음(조립에 칸도 없다), 절대 경로면 그 값, 상대 경로는 그 이름으로 invalid다", () => {
  const parsed = (value?: string) => settingsFromEnv(value === undefined ? FULL : { ...FULL, OLIVE_ACCOUNT_REGISTRY_FILE: value });
  for (const none of [parsed(), parsed("")]) expect(none.ok && Object.hasOwn(none.settings, "accountRegistryFile")).toBe(false);
  expect(parsed("/etc/olive/account-registry/registry.json")).toMatchObject({ ok: true, settings: { accountRegistryFile: "/etc/olive/account-registry/registry.json" } });
  for (const bad of ["registry.json", "./registry.json"]) expect(parsed(bad), bad).toEqual({ ok: false, name: "OLIVE_ACCOUNT_REGISTRY_FILE", problem: "invalid" });
});

test("OLIVE_ACCOUNT_RECORD: 없음·빈 값·off는 꺼짐(조립에 칸도 없다), on은 켬, 그 밖의 값은 그 이름으로 invalid다", () => {
  const parsed = (value?: string) => settingsFromEnv(value === undefined ? FULL : { ...FULL, OLIVE_ACCOUNT_RECORD: value });
  for (const none of [undefined, "", "off"]) {
    const off = parsed(none);
    expect([none, off.ok, off.ok && Object.hasOwn(off.settings, "accountRecord")]).toEqual([none, true, false]);
  }
  expect(parsed("on")).toMatchObject({ ok: true, settings: { accountRecord: true } });
  for (const bad of ["ON", "true", "1", " on", "on "]) expect(parsed(bad), bad).toEqual({ ok: false, name: "OLIVE_ACCOUNT_RECORD", problem: "invalid" });
});

test("OLIVE_ACCOUNT_SWITCHING: 없음·빈 값·off는 꺼짐(조립에 칸도 없고 판은 계정을 가리지 않는다), on은 적기도 on일 때만 켬이다", () => {
  const env = { ...FULL, OLIVE_ACCOUNT_NAME: "acct-a", OLIVE_ACCOUNT_REVISION: "rev-a", OLIVE_ACCOUNT_RECORD: "on" };
  const parsed = (value: string | undefined, over: Record<string, string> = {}) => settingsFromEnv({ ...env, ...over, ...(value === undefined ? {} : { OLIVE_ACCOUNT_SWITCHING: value }) });
  const revisions = (got: ReturnType<typeof parsed>) => (got.ok ? ["acct-a", "acct-b", "constructor"].map((name) => got.settings.credentials.revisionOf(name, "subscription")) : got);
  const listed = { OLIVE_ACCOUNT_REVISIONS: '{"acct-b":"rev-b"}' };
  for (const none of [undefined, "", "off"]) {
    const off = parsed(none, listed);
    expect([none, off.ok && Object.hasOwn(off.settings, "accountSwitching"), revisions(off)]).toEqual([none, false, ["rev-a", "rev-a", "rev-a"]]);
  }
  expect(parsed("on")).toMatchObject({ ok: true, settings: { accountSwitching: true } });
  expect([revisions(parsed("on")), revisions(parsed("on", listed))]).toEqual([["rev-a", null, null], ["rev-a", "rev-b", null]]);
  const refused = { ok: false, name: "OLIVE_ACCOUNT_SWITCHING", problem: "invalid" } as const;
  for (const bad of ["ON", "true", "1", " on"]) expect(parsed(bad), bad).toEqual(refused);
  for (const record of ["", "off"]) expect(parsed("on", { OLIVE_ACCOUNT_RECORD: record }), record).toEqual(refused);
});

test("OLIVE_ACCOUNT_REVISIONS: 꼴이 틀리거나 거듭된 별칭, 고정 계정의 다른 판은 꺼져 있어도 그 이름으로 invalid다. 같은 판은 받는다", () => {
  const parsed = (value: string) => settingsFromEnv({ ...FULL, OLIVE_ACCOUNT_NAME: "acct-a", OLIVE_ACCOUNT_REVISION: "rev-a", OLIVE_ACCOUNT_REVISIONS: value });
  for (const good of ["", "{}", '{"acct-a":"rev-a","acct-b":"rev-b"}']) expect(parsed(good).ok, good).toBe(true);
  for (const bad of ["[]", "null", "x", '{"Acct":"r"}', '{"__proto__":"r"}', '{"acct-b":1}', '{"acct-b":""}', '{"acct-b":"r1","acct-b":"r2"}', '{"acct-a":"rev-b"}']) {
    expect(parsed(bad), bad).toEqual({ ok: false, name: "OLIVE_ACCOUNT_REVISIONS", problem: "invalid" });
  }
});

test("OLIVE_MEMO_KEEP: 없음·빈 값·off는 꺼짐(조립에 칸도 없다), on과 purge는 그 값, 그 밖의 값은 그 이름으로 invalid다", () => {
  const parsed = (value?: string) => settingsFromEnv(value === undefined ? FULL : { ...FULL, OLIVE_MEMO_KEEP: value });
  for (const none of [undefined, "", "off"]) {
    const off = parsed(none);
    expect([none, off.ok, off.ok && Object.hasOwn(off.settings, "memoKeep")]).toEqual([none, true, false]);
  }
  for (const mode of ["on", "purge"]) expect(parsed(mode)).toMatchObject({ ok: true, settings: { memoKeep: mode } });
  for (const bad of ["ON", "true", "1", " on", "delete"]) expect(parsed(bad), bad).toEqual({ ok: false, name: "OLIVE_MEMO_KEEP", problem: "invalid" });
});

test("OLIVE_SEARCH_MEMORY: 없음·빈 값·off는 꺼짐(조립에 칸도 없다), on은 켬, 그 밖의 값은 그 이름으로 invalid다", () => {
  const parsed = (value?: string) => settingsFromEnv(value === undefined ? FULL : { ...FULL, OLIVE_SEARCH_MEMORY: value });
  for (const none of [undefined, "", "off"]) {
    const off = parsed(none);
    expect([none, off.ok, off.ok && Object.hasOwn(off.settings, "searchMemory")]).toEqual([none, true, false]);
  }
  expect(parsed("on")).toMatchObject({ ok: true, settings: { searchMemory: true } });
  for (const bad of ["ON", "true", "1", " on", "memos"]) expect(parsed(bad), bad).toEqual({ ok: false, name: "OLIVE_SEARCH_MEMORY", problem: "invalid" });
});

test("OLIVE_KNOWLEDGE: 없음·빈 값·off는 꺼짐(조립에 칸도 없다), on은 OLIVE_SEARCH_MEMORY도 on일 때만 켬, 그 밖의 값은 그 이름으로 invalid다", () => {
  const parsed = (value?: string, search?: string) => settingsFromEnv({ ...FULL, ...(value === undefined ? {} : { OLIVE_KNOWLEDGE: value }), ...(search === undefined ? {} : { OLIVE_SEARCH_MEMORY: search }) });
  for (const none of [undefined, "", "off"]) {
    for (const search of [undefined, "on"]) {
      const off = parsed(none, search);
      expect([none, search, off.ok, off.ok && Object.hasOwn(off.settings, "knowledge")]).toEqual([none, search, true, false]);
    }
  }
  expect(parsed("on", "on")).toMatchObject({ ok: true, settings: { searchMemory: true, knowledge: true } });
  const refused = { ok: false, name: "OLIVE_KNOWLEDGE", problem: "invalid" } as const;
  for (const search of [undefined, "", "off"]) expect([search, parsed("on", search)]).toEqual([search, refused]);
  for (const bad of ["ON", "true", "1", " on", "main"]) expect([bad, parsed(bad, "on")]).toEqual([bad, refused]);
});

test("OLIVE_LEARN: 없음·빈 값·off는 꺼짐(조립에 칸도 없다), on은 OLIVE_KNOWLEDGE도 on일 때만 켬, 그 밖의 값은 그 이름으로 invalid다", () => {
  const parsed = (value?: string, knowledge?: string) => settingsFromEnv({ ...FULL, OLIVE_SEARCH_MEMORY: "on", ...(value === undefined ? {} : { OLIVE_LEARN: value }), ...(knowledge === undefined ? {} : { OLIVE_KNOWLEDGE: knowledge }) });
  for (const none of [undefined, "", "off"]) {
    for (const knowledge of [undefined, "on"]) {
      const off = parsed(none, knowledge);
      expect([none, knowledge, off.ok, off.ok && Object.hasOwn(off.settings, "learn")]).toEqual([none, knowledge, true, false]);
    }
  }
  expect(parsed("on", "on")).toMatchObject({ ok: true, settings: { knowledge: true, learn: true } });
  const refused = { ok: false, name: "OLIVE_LEARN", problem: "invalid" } as const;
  for (const knowledge of [undefined, "", "off"]) expect([knowledge, parsed("on", knowledge)]).toEqual([knowledge, refused]);
  for (const bad of ["ON", "true", "1", " on", "purge"]) expect([bad, parsed(bad, "on")]).toEqual([bad, refused]);
});

test("OLIVE_REPLY_START: 없음·빈 값·off는 꺼짐(조립에 칸도 없다), on은 켬, 그 밖의 값은 그 이름으로 invalid다", () => {
  const parsed = (value?: string) => settingsFromEnv(value === undefined ? FULL : { ...FULL, OLIVE_REPLY_START: value });
  for (const none of [undefined, "", "off"]) {
    const off = parsed(none);
    expect([none, off.ok, off.ok && Object.hasOwn(off.settings, "replyStart")]).toEqual([none, true, false]);
  }
  expect(parsed("on")).toMatchObject({ ok: true, settings: { replyStart: true } });
  for (const bad of ["ON", "true", "1", " on", "start"]) expect(parsed(bad), bad).toEqual({ ok: false, name: "OLIVE_REPLY_START", problem: "invalid" });
});

test("OLIVE_CARD_PATHS: 없음·빈 값·off는 꺼짐(조립에 칸도 없다), on은 켬, 그 밖의 값은 그 이름으로 invalid다", () => {
  const parsed = (value?: string) => settingsFromEnv(value === undefined ? FULL : { ...FULL, OLIVE_CARD_PATHS: value });
  for (const none of [undefined, "", "off"]) {
    const off = parsed(none);
    expect([none, off.ok, off.ok && Object.hasOwn(off.settings, "cardPaths")]).toEqual([none, true, false]);
  }
  expect(parsed("on")).toMatchObject({ ok: true, settings: { cardPaths: true } });
  for (const bad of ["ON", "true", "1", " on", "card"]) expect(parsed(bad), bad).toEqual({ ok: false, name: "OLIVE_CARD_PATHS", problem: "invalid" });
});

test("OLIVE_CHANGE_NOTES: 없음·빈 값·off는 꺼짐(조립에 칸도 없다), on은 작성이 꺼진 감독에서도 켬, 그 밖의 값은 그 이름으로 invalid다", () => {
  const parsed = (value?: string) => settingsFromEnv(value === undefined ? FULL : { ...FULL, OLIVE_CHANGE_NOTES: value });
  for (const none of [undefined, "", "off"]) {
    const off = parsed(none);
    expect([none, off.ok, off.ok && Object.hasOwn(off.settings, "changeNotes")]).toEqual([none, true, false]);
  }
  expect(parsed("on")).toMatchObject({ ok: true, settings: { changeNotes: true } });
  for (const bad of ["ON", "true", "1", " on", "notes"]) expect(parsed(bad), bad).toEqual({ ok: false, name: "OLIVE_CHANGE_NOTES", problem: "invalid" });
});

test("README의 감독 환경 표는 진입점이 읽는 이름(필수, 그 뒤 선택)과 같은 차례다", async () => {
  const readme = await readText("README.md");
  const section = readme.slice(readme.indexOf("## 감독 진입점"), readme.indexOf("## 공개 저장소"));
  const names = [...section.matchAll(/^\| `(OLIVE_[A-Z0-9_]+)` \|/gm)].map((m) => m[1]);
  expect(names).toEqual([...SUPERVISOR_ENV, ...SUPERVISOR_OPTIONAL_ENV]);
});
