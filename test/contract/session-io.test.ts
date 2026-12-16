// 세션 입출력 판(후보)의 동작 다섯. 기대값은 설계(fu8 세션 실행기 설계 2.4·2.5, CT1)와 v1의 검증 규칙에서 정했고 대상의 표에서 읽지 않는다.
import { expect, test } from "bun:test";
import { createHash, generateKeyPairSync, type KeyObject } from "node:crypto";
import { Database } from "bun:sqlite";
import {
  ACTIONS,
  checkValue,
  CONTRACT,
  HEADER_FIELDS,
  INPUT_REFUSALS,
  sealSessionEnvelope,
  type SealInput,
  type Action,
  VALUE_MAX_BYTES,
  valueDigestOf,
  valueMetaOf,
  verifySessionEnvelope,
} from "../../src/contract/session-io/index.ts";
import { signUnchecked } from "../../src/contract/session-io/envelope.ts";
import { limits as v2limits } from "../../src/contract/v2/index.ts";
import { executorName, limits as v1limits, ROLES, SealError, sealEnvelope, verifyEnvelope, type VerifyContext } from "../../src/contract/v1/index.ts";
import { loadMigrations } from "../../src/ledger/index.ts";
import { MemoryNonces } from "./support.ts";

const SUPERVISOR = "supervisor";
const SESSION = executorName("session", "olive-session", "store-a");
const WORKER = executorName(ROLES[0], "olive-worker", "store-b");

const keys = new Map<string, { privateKey: KeyObject; publicKey: KeyObject }>([SUPERVISOR, SESSION, WORKER].map((name) => [name, generateKeyPairSync("ed25519")]));

const NOW = 1_800_000_000_000;
const RUN = "11111111-1111-4111-8111-111111111111";
const INPUT = "22222222-2222-4222-8222-222222222222";
const INPUT_JOB = "33333333-3333-4333-8333-333333333333";
const CALL = "44444444-4444-4444-8444-444444444444";
const RECEIPT = "55555555-5555-4555-8555-555555555555";
const OTHER = "66666666-6666-4666-8666-666666666666";

// 원문 표지. 실제 입력·답 글을 흉내 낸 지어낸 글이다.
const MARKER = "qZ7#세션원문표지-raw-input-text";
const VALUE = new TextEncoder().encode(JSON.stringify({ v: 1, request: MARKER, quoted: [] }));
const DIGEST = createHash("sha256").update(VALUE).digest("hex");

const bodies = {
  session_input: { run_id: RUN, input_id: INPUT, input_job_id: INPUT_JOB, value_digest: DIGEST, value_length: VALUE.length, expires_at: NOW + 3_600_000 },
  session_input_withdraw: { run_id: RUN, input_id: INPUT },
  receipt_input: { receipt_id: RECEIPT, run_id: RUN, input_id: INPUT, outcome: "inserted", refusal: null, decided_at: NOW },
  tool_call: { call_id: CALL, run_id: RUN, input_job_id: INPUT_JOB, tool: "request_reply", value_digest: DIGEST, value_length: VALUE.length },
  tool_result: { call_id: CALL, run_id: RUN, value_digest: DIGEST, value_length: VALUE.length },
} as const;

// 설계가 정한 방향. 감독 → 세션: 입력·철회·도구 결과, 세션 → 감독: 영수증·도구 호출.
const FROM: Record<Action, string> = { session_input: SUPERVISOR, session_input_withdraw: SUPERVISOR, receipt_input: SESSION, tool_call: SESSION, tool_result: SUPERVISOR };
const TO: Record<Action, string> = { session_input: SESSION, session_input_withdraw: SESSION, receipt_input: SUPERVISOR, tool_call: SUPERVISOR, tool_result: SESSION };

let counter = 0;
const hex32 = () => (counter++).toString(16).padStart(32, "0");
const uuidOf = (n: number) => `${n.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`;

function seal(action: Action, body: unknown = bodies[action], over: Partial<SealInput<Action>> = {}) {
  const input = {
    sender: FROM[action],
    recipient: TO[action],
    action,
    request_id: uuidOf(counter),
    stop_generation: 3,
    run_generation: 1,
    issued_at: NOW,
    nonce: hex32(),
    body,
    ...over,
  } as SealInput<Action>;
  return sealSessionEnvelope(input, keys.get(input.sender)!.privateKey);
}

function ctx(recipient: string, over: Partial<VerifyContext> = {}): VerifyContext {
  return {
    now: NOW + 1_000,
    expectedRecipient: recipient,
    publicKeyFor: (name) => keys.get(name)?.publicKey,
    stopGeneration: 3,
    runGeneration: (runId) => (runId === RUN ? 1 : undefined),
    nonces: new MemoryNonces(),
    ...over,
  };
}

test("동작은 다섯이고 판 이름은 olive-control/v3(관리자가 정할 값)이다", () => {
  expect([...ACTIONS].sort()).toEqual(["receipt_input", "session_input", "session_input_withdraw", "tool_call", "tool_result"]);
  expect(CONTRACT).toBe("olive-control/v3");
});

test("왕복: 다섯 동작을 봉해 받는 쪽이 같은 본문으로 받는다", async () => {
  for (const action of ACTIONS) {
    const verified = await verifySessionEnvelope(seal(action), ctx(TO[action]));
    expect(verified.ok, action).toBe(true);
    if (verified.ok) expect(verified.body as unknown).toEqual(bodies[action]);
  }
});

test("방향: 정한 방향 밖(작업자 실행기, 거꾸로)은 봉하지도 받지도 않는다", async () => {
  for (const action of ACTIONS) {
    const reversed = { sender: TO[action], recipient: FROM[action] };
    expect(() => seal(action, bodies[action], reversed), action).toThrow(SealError);
    const forged = seal(action);
    const header = { ...forged.header, ...reversed };
    const raw = signUnchecked(header, forged.body, keys.get(reversed.sender)!.privateKey);
    expect(await verifySessionEnvelope(raw, ctx(reversed.recipient))).toEqual({ ok: false, reason: "wrong_direction" });
    const toWorker = { ...forged.header, recipient: WORKER };
    if (FROM[action] === SUPERVISOR) {
      const raw2 = signUnchecked(toWorker, forged.body, keys.get(SUPERVISOR)!.privateKey);
      expect(await verifySessionEnvelope(raw2, ctx(WORKER))).toEqual({ ok: false, reason: "wrong_direction" });
    }
  }
});

test("판: 이 판의 봉투는 v1 검증에서, v1 봉투는 이 판 검증에서 contract_mismatch다", async () => {
  const mine = seal("session_input");
  expect(await verifyEnvelope(mine, ctx(SESSION))).toEqual({ ok: false, reason: "contract_mismatch" });
  const v1 = sealEnvelope(
    {
      sender: SUPERVISOR,
      recipient: SESSION,
      action: "session_stop",
      request_id: uuidOf(9_999),
      stop_generation: 3,
      run_generation: 1,
      issued_at: NOW,
      nonce: hex32(),
      body: { run_id: RUN, reason: "daily_rotation" },
    },
    keys.get(SUPERVISOR)!.privateKey,
  );
  expect(await verifySessionEnvelope(v1, ctx(SESSION))).toEqual({ ok: false, reason: "contract_mismatch" });
});

test("세대·재사용: 정지 세대는 정확 일치, 모르는 실행·다른 실행 세대·같은 nonce는 거절한다", async () => {
  const env = seal("session_input");
  expect(await verifySessionEnvelope(env, ctx(SESSION, { stopGeneration: 4 }))).toEqual({ ok: false, reason: "stop_generation_mismatch" });
  expect(await verifySessionEnvelope(env, ctx(SESSION, { stopGeneration: null }))).toEqual({ ok: false, reason: "stop_generation_mismatch" });
  expect(await verifySessionEnvelope(env, ctx(SESSION, { runGeneration: () => undefined }))).toEqual({ ok: false, reason: "unknown_run" });
  expect(await verifySessionEnvelope(env, ctx(SESSION, { runGeneration: () => 2 }))).toEqual({ ok: false, reason: "run_generation_mismatch" });
  const nonces = new MemoryNonces();
  expect((await verifySessionEnvelope(env, ctx(SESSION, { nonces }))).ok).toBe(true);
  expect(await verifySessionEnvelope(env, ctx(SESSION, { nonces }))).toEqual({ ok: false, reason: "replayed" });
  expect(await verifySessionEnvelope(env, ctx(SESSION, { now: NOW + v1limits.MESSAGE_TTL_MAX_MS }))).toEqual({ ok: false, reason: "expired" });
});

test("본문: 칸 사이 관계와 상한", () => {
  const malformed = (action: Action, body: unknown) => {
    try {
      seal(action, body);
      return "sealed";
    } catch (error) {
      return error instanceof SealError ? error.reason : "threw";
    }
  };
  expect(malformed("receipt_input", { ...bodies.receipt_input, refusal: "busy" })).toBe("body_malformed");
  expect(malformed("receipt_input", { ...bodies.receipt_input, outcome: "refused", refusal: null })).toBe("body_malformed");
  for (const refusal of INPUT_REFUSALS) expect(malformed("receipt_input", { ...bodies.receipt_input, outcome: "refused", refusal })).toBe("sealed");
  expect(malformed("receipt_input", { ...bodies.receipt_input, outcome: "refused", refusal: "other" })).toBe("body_malformed");
  // 발급 때 이미 지난 입력(정각 포함)은 감독 쪽 결함이다.
  expect(malformed("session_input", { ...bodies.session_input, expires_at: NOW })).toBe("body_malformed");
  for (const action of ["session_input", "tool_call", "tool_result"] as const) {
    expect(malformed(action, { ...bodies[action], value_length: 0 })).toBe("body_malformed");
    expect(malformed(action, { ...bodies[action], value_length: VALUE_MAX_BYTES })).toBe("sealed");
    expect(malformed(action, { ...bodies[action], value_length: VALUE_MAX_BYTES + 1 })).toBe("body_malformed");
  }
  expect(malformed("tool_call", { ...bodies.tool_call, input_job_id: null })).toBe("sealed");
  expect(malformed("tool_call", { ...bodies.tool_call, tool: "Request-Reply" })).toBe("body_malformed");
  expect(malformed("tool_call", { ...bodies.tool_call, tool: "a".repeat(65) })).toBe("body_malformed");
  expect(malformed("tool_call", { ...bodies.tool_call, text: "hi" })).toBe("unknown_field");
});

test("값 상한은 B-F05 입력 자료의 상한(v2 SOURCE_MAX_BYTES 65,536)과 같다", () => {
  expect(VALUE_MAX_BYTES).toBe(65_536);
  expect(VALUE_MAX_BYTES).toBe(v2limits.SOURCE_MAX_BYTES);
});

// ---- 원문이 메타·장부·로그에 실리지 않는다 ----

// 설계가 정한 메타: 식별자·digest·길이·만료·실행·닫힌 이름·시각만. 원문 칸이 생기면 이 표와 달라진다.
const META_FIELDS: Record<Action, readonly string[]> = {
  session_input: ["run_id", "input_id", "input_job_id", "value_digest", "value_length", "expires_at"],
  session_input_withdraw: ["run_id", "input_id"],
  receipt_input: ["receipt_id", "run_id", "input_id", "outcome", "refusal", "decided_at"],
  tool_call: ["call_id", "run_id", "input_job_id", "tool", "value_digest", "value_length"],
  tool_result: ["call_id", "run_id", "value_digest", "value_length"],
};

test("원문: 메타의 칸은 설계의 목록 그대로이고, 어느 글 칸도 원문을 받지 않는다", () => {
  for (const action of ACTIONS) {
    expect(Object.keys(bodies[action]).sort(), action).toEqual([...META_FIELDS[action]].sort());
    for (const field of META_FIELDS[action]) {
      const value = (bodies[action] as Record<string, unknown>)[field];
      if (typeof value !== "string") continue;
      expect(() => seal(action, { ...bodies[action], [field]: MARKER }), `${action}.${field}`).toThrow(SealError);
    }
  }
});

test("원문: 봉한 봉투 다섯의 바이트 어디에도 값이 어떤 표기로도 없다", () => {
  const forms = [MARKER, Buffer.from(VALUE).toString("hex"), Buffer.from(VALUE).toString("base64"), Buffer.from(VALUE).toString("base64url"), Buffer.from(MARKER).toString("base64url")];
  for (const action of ACTIONS) {
    const text = JSON.stringify(seal(action));
    for (const form of forms) expect(text.includes(form), action).toBe(false);
  }
});

test("값 대조: 메타와 같은 값만 받고, 거절은 이름만 돌려준다", () => {
  const meta = valueMetaOf("session_input", bodies.session_input);
  expect(meta).toEqual({ id: INPUT, digest: DIGEST, length: VALUE.length });
  expect(valueMetaOf("tool_call", bodies.tool_call).id).toBe(CALL);
  expect(valueDigestOf(VALUE)).toBe(DIGEST);
  expect(checkValue(meta, { id: INPUT, digest: DIGEST, value: VALUE })).toEqual({ ok: true });
  expect(checkValue(meta, { id: OTHER, digest: DIGEST, value: VALUE })).toEqual({ ok: false, fault: "value_id_mismatch" });
  expect(checkValue(meta, { id: INPUT, digest: DIGEST, value: VALUE.subarray(1) })).toEqual({ ok: false, fault: "value_length_mismatch" });
  // 틀의 지문 칸은 맞지만 바이트가 다르다.
  const tampered = Uint8Array.from(VALUE);
  tampered[tampered.length - 2] ^= 1;
  const result = checkValue(meta, { id: INPUT, digest: DIGEST, value: tampered });
  expect(result).toEqual({ ok: false, fault: "value_digest_mismatch" });
  expect(JSON.stringify(result).includes(MARKER)).toBe(false);
  // 바이트는 맞지만 틀의 지문 칸이 메타와 다르다.
  expect(checkValue(meta, { id: INPUT, digest: "0".repeat(64), value: VALUE })).toEqual({ ok: false, fault: "value_digest_mismatch" });
});

test("장부: 지시 표의 칸은 봉투 머리·메타의 이름이나 기존 v1 지시의 메타 칸뿐이다", () => {
  const db = new Database(":memory:");
  for (const migration of loadMigrations()) db.exec(migration.sql);
  const columns = (db.query("SELECT name FROM pragma_table_info('instructions')").all() as { name: string }[]).map((row) => row.name);
  db.close();
  expect(columns.length).toBeGreaterThan(3);
  // v1 지시 본문의 메타 칸(종료 사유·임대 끝 등). 원문이 아니라 닫힌 이름·시각이다. 새 칸은 원문이 아님을 확인한 뒤 여기에 더한다.
  const V1_INSTRUCTION_META = ["reason", "lease_until", "outcome", "result_digest", "stored_at", "budget_left"];
  const allowed = new Set([...HEADER_FIELDS, ...Object.values(META_FIELDS).flat(), ...V1_INSTRUCTION_META]);
  for (const column of columns) expect(allowed.has(column), column).toBe(true);
});
