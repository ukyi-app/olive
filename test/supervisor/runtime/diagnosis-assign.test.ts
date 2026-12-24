// 진단 배정(src/supervisor/runtime/diagnosis-assign.ts): 환경 값의 꼴과 서로의 관계, 진입점 설정, 허용 표, 배정 전 사실 공급자.
// 기대값은 계획의 숫자(5분, 200,000토큰, 출력 12,000토큰, 조회 60회, 요청 한도 200,000)와 배정 기한의 여유 1분에서 정한다.
// 실제 조립에서 부탁이 배정까지 가는 것은 test/e2e/diagnosis-roundtrip.test.ts가 본다.
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { ROLES } from "../../../src/contract/v1/index.ts";
import type { Ledger } from "../../../src/ledger/index.ts";
import { SUPERVISOR_ENV, settingsFromEnv } from "../../../src/main/supervisor.ts";
import { PRE_ASSIGN_FACTS } from "../../../src/supervisor/dispatch/pick.ts";
import { DIAGNOSIS_ENV, DIAGNOSIS_PURPOSE, diagnosisFactSource, diagnosisToolPolicy, NO_SNAPSHOT_DIGEST } from "../../../src/supervisor/runtime/diagnosis-assign.ts";
import { briefReader } from "../../../src/supervisor/runtime/tools-adapter.ts";
import { createFileResultBackend } from "../../../src/supervisor/scheduler/result-store-file.ts";
import { storeBrief } from "../../../src/supervisor/scheduler/result-store.ts";
import { readText } from "../../files.ts";
import { id, must, NOW, open, ready, tempDir, tempPath, worker } from "../../ledger/helpers.ts";

const BASE: Record<(typeof SUPERVISOR_ENV)[number], string> = {
  OLIVE_SUPERVISOR_PORT: "8443",
  OLIVE_LEDGER_DIR: "/var/lib/olive",
  OLIVE_SIGNING_KEY_DIR: "/etc/olive/signing",
  OLIVE_ACCOUNTS_DIR: "/etc/olive/accounts",
  OLIVE_TLS_DIR: "/etc/olive/tls",
  OLIVE_TRUST_DIR: "/etc/olive/trust",
  OLIVE_REGISTRY_FILE: "/etc/olive/registry/registry.json",
  OLIVE_ENVIRONMENT: "vm",
  OLIVE_TARGETS: JSON.stringify([{ target: "diagnosis", namespace: "olive-diagnosis", roles: ["diagnosis"] }]),
  OLIVE_POLICY_REVISION: "policy-1",
  OLIVE_RESULT_DIR: "/var/lib/olive/results",
};
const PROFILES = { OLIVE_PROFILE_REVISIONS: '{"diagnosis":"diagnosis-2"}' };
const PLAN: Record<(typeof DIAGNOSIS_ENV)[number], string> = {
  OLIVE_DIAGNOSIS_PROGRAM_LIMIT_MS: "300000",
  OLIVE_DIAGNOSIS_ASSIGN_DEADLINE_MS: "420000",
  OLIVE_DIAGNOSIS_RUN_TOKENS: "200000",
  OLIVE_DIAGNOSIS_OUTPUT_TOKENS: "12000",
  OLIVE_DIAGNOSIS_QUERY_LIMIT: "60",
  OLIVE_DIAGNOSIS_REQUEST_TOKENS: "200000",
  OLIVE_DIAGNOSIS_BRIEF_PROFILE: "diagnosis-2",
};
const parse = (extra: Record<string, string> = {}) => settingsFromEnv({ ...BASE, ...PROFILES, ...extra });

describe("환경 값", () => {
  test("모두 비면 배정은 닫힌 지금 상태다: 진단 설정 없음, 실행 계획 없음, 요청 한도 0", () => {
    for (const extra of [{}, Object.fromEntries(DIAGNOSIS_ENV.map((name) => [name, ""]))]) {
      const parsed = parse(extra);
      if (!parsed.ok) throw new Error(parsed.name);
      expect(Object.hasOwn(parsed.settings, "diagnosis")).toBe(false);
      expect(parsed.settings.assign.plans).toEqual([]);
      expect(parsed.settings.assign.queue.requestBudget).toEqual({ admin: 0, alert: 0 });
    }
  });

  test("모두 있으면 실행 계획 하나와 요청 한도가 된다. 계획의 기한은 배정 기한이고 프로그램의 상한이 아니다", () => {
    const parsed = parse(PLAN);
    if (!parsed.ok) throw new Error(parsed.name);
    expect(parsed.settings.diagnosis).toEqual({ programLimitMs: 300_000, assignDeadlineMs: 420_000, runTokens: 200_000, outputTokens: 12_000, queryLimit: 60, requestTokens: 200_000, briefProfile: "diagnosis-2" });
    expect(parsed.settings.assign.plans).toEqual([{ role: "diagnosis", snapshotDigest: NO_SNAPSHOT_DIGEST, budgetLeft: 200_000, runDurationMs: 420_000 }]);
    expect(parsed.settings.assign.queue).toEqual({ alertMaxWaitMs: 60_000, requestBudget: { admin: 200_000, alert: 200_000 } });
    expect(parsed.settings.testAssign).toBe(false);
  });

  test("일부만 있으면 빠진 이름 하나로 missing이다. 반쯤 켜진 배정으로 뜨지 않는다", () => {
    for (const name of DIAGNOSIS_ENV) {
      expect(parse({ ...PLAN, [name]: "" }), name).toEqual({ ok: false, name, problem: "missing" });
    }
  });

  test("숫자의 꼴이 틀리면 그 이름으로 invalid다", () => {
    for (const name of DIAGNOSIS_ENV.filter((n) => n !== "OLIVE_DIAGNOSIS_BRIEF_PROFILE")) {
      for (const bad of ["0", "-1", "1.5", "1e3", "0300000", " 300000", "300,000", "5m", "9999999999"]) {
        expect(parse({ ...PLAN, [name]: bad }), `${name}=${bad}`).toEqual({ ok: false, name, problem: "invalid" });
      }
    }
  });

  test("배정 기한은 프로그램 상한보다 1분 이상 길어야 한다(정각은 받는다)", () => {
    const deadline = (value: string, limit = "300000") => {
      const parsed = parse({ ...PLAN, OLIVE_DIAGNOSIS_PROGRAM_LIMIT_MS: limit, OLIVE_DIAGNOSIS_ASSIGN_DEADLINE_MS: value });
      return parsed.ok ? "ok" : parsed;
    };
    expect(deadline("360000")).toBe("ok");
    expect(deadline("359999")).toEqual({ ok: false, name: "OLIVE_DIAGNOSIS_ASSIGN_DEADLINE_MS", problem: "invalid" });
    expect(deadline("300000")).toEqual({ ok: false, name: "OLIVE_DIAGNOSIS_ASSIGN_DEADLINE_MS", problem: "invalid" });
    expect(deadline("420000", "360001")).toEqual({ ok: false, name: "OLIVE_DIAGNOSIS_ASSIGN_DEADLINE_MS", problem: "invalid" });
  });

  test("한 실행도 시작하지 못할 요청 한도와, 실행 토큰보다 큰 출력 토큰은 거절한다", () => {
    expect(parse({ ...PLAN, OLIVE_DIAGNOSIS_REQUEST_TOKENS: "199999" })).toEqual({ ok: false, name: "OLIVE_DIAGNOSIS_REQUEST_TOKENS", problem: "invalid" });
    expect(parse({ ...PLAN, OLIVE_DIAGNOSIS_OUTPUT_TOKENS: "200001" })).toEqual({ ok: false, name: "OLIVE_DIAGNOSIS_OUTPUT_TOKENS", problem: "invalid" });
  });

  test("질문을 받는 프로필(stdin: brief)의 revision만 허용한다: 감독의 기대 revision이 그 값 하나가 아니면 기동을 거절한다", () => {
    const refused = { ok: false, name: "OLIVE_DIAGNOSIS_BRIEF_PROFILE", problem: "invalid" } as const;
    expect(parse({ ...PLAN, OLIVE_DIAGNOSIS_BRIEF_PROFILE: "diagnosis-1" })).toEqual(refused);
    expect(parse({ ...PLAN, OLIVE_DIAGNOSIS_BRIEF_PROFILE: "-bad" })).toEqual(refused);
    expect(parse({ ...PLAN, OLIVE_PROFILE_REVISIONS: "" })).toEqual(refused);
    // 역할마다 값이 다르면 배정이 기대값을 하나로 고르지 못해 늘 보류된다.
    expect(parse({ ...PLAN, OLIVE_PROFILE_REVISIONS: '{"diagnosis":"diagnosis-2","code_author":"author-1"}' })).toEqual(refused);
  });

  test("시험 작업(고정 T1 부탁)과 함께 켜지 않는다: 같은 역할의 실행 계획이 둘이 된다", () => {
    expect(parse({ ...PLAN, OLIVE_TEST_JOBS: "on" })).toEqual({ ok: false, name: "OLIVE_TEST_JOBS", problem: "invalid" });
    expect(parse({ ...PLAN, OLIVE_TEST_JOBS: "off" }).ok).toBe(true);
  });

  test("진단의 고정 배정 대상이 대상 표에 진단 역할과 함께 있어야 한다: 없으면 부탁을 받고도 배정할 실행기가 없다", () => {
    for (const targets of [[{ target: "reader", namespace: "olive-reader", roles: ["diagnosis"] }], [{ target: "diagnosis", namespace: "olive-diagnosis", roles: [] }]])
      expect(parse({ ...PLAN, OLIVE_TARGETS: JSON.stringify(targets) })).toEqual({ ok: false, name: "OLIVE_TARGETS", problem: "invalid" });
  });

  test("snapshot digest는 고정 표지의 SHA-256이다(진단 프로그램은 snapshot을 받지 않는다)", () => {
    expect(NO_SNAPSHOT_DIGEST).toBe(createHash("sha256").update("olive-diagnosis/no-snapshot").digest("hex"));
  });
});

test("도구의 허용 표: 진단 역할의 목적 하나만 받고, 다른 역할과 다른 목적은 이름이 다른 거절이다", () => {
  expect(DIAGNOSIS_PURPOSE).toBe("diagnose");
  expect(diagnosisToolPolicy.judge("diagnosis", "diagnose")).toBe("allowed");
  expect(diagnosisToolPolicy.judge("diagnosis", "restart_app")).toBe("purpose_not_allowed");
  for (const role of ROLES.filter((r) => r !== "diagnosis")) expect(diagnosisToolPolicy.judge(role, "diagnose"), role).toBe("role_not_allowed");
});

// ---- 사실 공급자 ----

const QUESTION = "파드가 재시작을 반복하는 원인을 찾는다";
const CLEAR = { role_purpose_not_allowed: false, source_not_pinned: false, self_repo_write: false, external_code: false, self_fix_basis_closed: false } as const;

function factWorld(over: { role?: "diagnosis" | "isolated_reader"; purpose?: string; expiresAt?: number; storedText?: string } = {}) {
  const ledger = ready(open(tempPath()));
  const made = createFileResultBackend({ dir: tempDir(), maxRecordBytes: 20_480 });
  if (made.status !== "ok") throw new Error("보관소");
  const owner = id();
  const expiresAt = over.expiresAt ?? NOW + 3_600_000;
  must(ledger.enqueueInput({ requestId: owner, source: "admin", sourceRef: { ref: `inbox/${id()}`, expiresAt }, receivedAt: NOW }));
  const retryKey = `start_worker:${owner}:diagnose`;
  const stored = storeBrief(made.backend, { owner, retryKey, body: new TextEncoder().encode(over.storedText ?? QUESTION), now: NOW, expiresAt });
  if (stored.status !== "stored") throw new Error(stored.status);
  const role = over.role ?? "diagnosis";
  const purpose = over.purpose ?? "diagnose";
  const inputDigest = createHash("sha256").update(QUESTION).digest("hex");
  const { request } = must(ledger.recordToolRequest({ ref: id(), owner, dedupeKey: retryKey, role, purpose, sourceRef: stored.ref, inputDigest, sessionId: "session-1", callId: id(), now: NOW }));
  const waiting = ledger.listWaitingToolRequests();
  if (!waiting.known) throw new Error("대기");
  const clock = { now: NOW };
  const view: Pick<Ledger, "listRuns" | "slotHolds" | "readToolRequest"> = { listRuns: () => ledger.listRuns(), slotHolds: () => ledger.slotHolds(), readToolRequest: (query) => ledger.readToolRequest(query) };
  const source = (seen = view) => diagnosisFactSource(seen, briefReader(ledger, made.backend), () => clock.now);
  return { ledger, clock, view, source, request, item: waiting.value.find((row) => row.ref === request.ref)!, stored, backend: made.backend, owner };
}

describe("배정 전 사실", () => {
  test("진단 역할, 허용 표의 목적, 저장한 질문의 digest가 맞고 앞 실행이 없으면 여섯이 모두 false다", async () => {
    const w = factWorld();
    const facts = await w.source().facts(w.item);
    expect(facts).toEqual({ prior_run_end_unconfirmed: false, ...CLEAR });
    expect(Object.keys(facts).sort()).toEqual([...PRE_ASSIGN_FACTS].sort());
  });

  test("역할, 목적, 질문의 글, 입력의 수명 가운데 하나라도 어긋나면 다섯은 비운다(고르기가 보류한다)", async () => {
    const only = { prior_run_end_unconfirmed: false };
    for (const [name, over] of [
      ["역할", { role: "isolated_reader" }],
      ["목적", { purpose: "restart_app" }],
      ["질문", { storedText: "다른 질문" }],
    ] as const) {
      const w = factWorld(over);
      expect(await w.source().facts(w.item), name).toEqual(only);
    }
    const expired = factWorld();
    expired.clock.now = NOW + 3_600_000;
    expect(await expired.source().facts(expired.item)).toEqual(only);
    const cancelled = factWorld();
    must(cancelled.ledger.cancelInput(cancelled.owner, NOW));
    expect(await cancelled.source().facts(cancelled.item)).toEqual(only);
  });

  test("고르기가 쓰는 항목과 장부에서 다시 읽은 줄이 다르면 다섯은 비운다", async () => {
    const w = factWorld();
    const other = factWorld();
    for (const item of [{ ...w.item, inputDigest: other.request.ref.replaceAll("-", "").padEnd(64, "0") }, { ...w.item, role: "isolated_reader" as const }, { ...w.item, owner: other.owner }, { ...w.item, ref: other.item.ref }]) {
      expect(await w.source().facts(item)).toEqual({ prior_run_end_unconfirmed: false });
    }
  });

  test("앞 작업자 실행의 종료를 확인하지 못했으면 그 사실만 true이고, 장부를 읽지 못하면 여섯을 모두 비운다", async () => {
    const w = factWorld();
    must(w.ledger.startRun({ runId: must(w.ledger.admitRun(worker())).run.runId, requestId: id(), stopGeneration: 0, now: NOW }));
    expect(await w.source().facts(w.item)).toEqual({ prior_run_end_unconfirmed: true, ...CLEAR });
    expect(await w.source({ ...w.view, listRuns: () => ({ known: false }) as never }).facts(w.item)).toEqual({});
    expect(await w.source({ ...w.view, slotHolds: () => { throw new Error("장부"); } }).facts(w.item)).toEqual({});
  });

  test("다섯을 채우는 근거(진단에는 셸, 파일, 웹이 없다)가 코드의 그 자리에 적혀 있고, 작성 역할과 외부 코드 역할에는 채우지 않는다", async () => {
    const text = await readText("src/supervisor/runtime/diagnosis-assign.ts");
    const at = text.indexOf("export const TOOLLESS_CLEAR");
    expect(at).toBeGreaterThan(0);
    expect(text.slice(text.lastIndexOf("\n\n", at), at)).toContain("진단에는 셸, 파일, 웹 도구가 없다");
  });
});
