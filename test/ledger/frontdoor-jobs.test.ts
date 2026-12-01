// 판 11의 현관 작업 기록: 받은 효과(현관, job_id → 동작·request_digest·결과)와 보낸 효과의 원 요청 digest.
// 쓰기·읽기의 규칙, 트리거가 막는 직접 SQL, 계약(v2)의 동작·확정 결과 꼴과 장부 목록의 대조를 본다. ID·digest·시각은 이 시험이 지어낸 값이다.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FRONTDOOR_CONTRACT } from "../../src/contract/v2/index.ts";
import {
  FRONTDOOR_RECEIVED_ACTIONS,
  FRONTDOOR_RECEIVED_OUTCOMES,
  FRONTDOOR_SENT_ACTIONS,
  type FrontDoorReceivedJobInput,
  type Ledger,
  LedgerInputError,
  loadMigrations,
  MIGRATIONS_DIR,
} from "../../src/ledger/index.ts";
import { jobStatusFrom } from "../../src/supervisor/frontdoor/answers.ts";
import { digest, id, must, NOW, open, ready, tempPath } from "./helpers.ts";

const job = (overrides: Partial<FrontDoorReceivedJobInput> = {}): FrontDoorReceivedJobInput => ({
  sender: "front-door",
  jobId: id(),
  action: "stop_prepare",
  requestDigest: digest("stop_prepare body"),
  now: NOW,
  ...overrides,
});

const settle = (ledger: Ledger, j: FrontDoorReceivedJobInput, outcome: string, executionGeneration: number | null = null, now = NOW + 1) =>
  ledger.settleFrontDoorJob({ sender: j.sender, jobId: j.jobId, action: j.action, requestDigest: j.requestDigest, outcome, executionGeneration, now });

function raw(path: string, run: (db: Database) => void): void {
  const db = new Database(path);
  try {
    run(db);
  } finally {
    db.close();
  }
}

test("받은 효과: 처음은 created(pending), 같은 동작·digest는 existing, 다른 동작이나 digest는 conflict이고 기존 줄은 그대로다", () => {
  const ledger = open(tempPath());
  const first = job();
  const created = must(ledger.recordFrontDoorJob(first));
  expect(created.outcome).toBe("created");
  expect(created.job).toEqual({
    sender: "front-door",
    jobId: first.jobId,
    action: "stop_prepare",
    requestDigest: first.requestDigest,
    state: "pending",
    outcome: null,
    executionGeneration: null,
    receivedAt: NOW,
    updatedAt: NOW,
  });
  expect(must(ledger.recordFrontDoorJob({ ...first, now: NOW + 5 }))).toEqual({ ok: true, outcome: "existing", job: created.job });
  expect(must(ledger.recordFrontDoorJob({ ...first, requestDigest: digest("other body") }))).toEqual({ ok: true, outcome: "conflict", job: created.job });
  expect(must(ledger.recordFrontDoorJob({ ...first, action: "stop_commit" }))).toEqual({ ok: true, outcome: "conflict", job: created.job });
  expect(ledger.frontDoorJob({ sender: "front-door", jobId: first.jobId })).toEqual({ known: true, value: created.job });
  expect(ledger.frontDoorJob({ sender: "front-door", jobId: id() })).toEqual({ known: true, value: null });
});

test("받은 효과는 접수가 닫혀도(정지 기록 없음·허가 없음) 적는다: 정지·취소는 닫힌 접수에서 받는 효과다", () => {
  const ledger = open(tempPath());
  expect(ledger.intakeOpen()).toBe(false);
  expect(must(ledger.recordFrontDoorJob(job({ action: "input_cancel" }))).outcome).toBe("created");
});

test("확정: pending만 settled로 바꾸고, 같은 결과의 재기록은 existing, 다른 결과·다른 식별은 conflict, 없는 작업은 unknown_instruction이다", () => {
  const ledger = open(tempPath());
  const j = job({ action: "release_prepare", requestDigest: digest("release_prepare body") });
  must(ledger.recordFrontDoorJob(j));
  const settled = must(settle(ledger, j, "prepared", 4));
  expect(settled.outcome).toBe("settled");
  expect(settled.job).toMatchObject({ state: "confirmed", outcome: "prepared", executionGeneration: 4, receivedAt: NOW, updatedAt: NOW + 1 });
  expect(must(settle(ledger, j, "prepared", 4, NOW + 9))).toEqual({ ok: true, outcome: "existing", job: settled.job });
  expect(must(settle(ledger, j, "prepared", 5))).toEqual({ ok: true, outcome: "conflict", job: settled.job });
  expect(must(settle(ledger, j, "refused"))).toEqual({ ok: true, outcome: "conflict", job: settled.job });
  expect(must(settle(ledger, { ...j, requestDigest: digest("other") }, "refused"))).toEqual({ ok: true, outcome: "conflict", job: settled.job });
  expect(settle(ledger, job(), "prepared")).toEqual({ ok: false, reason: "unknown_instruction" });
  // 다른 식별의 pending은 확정하지 않는다.
  const pending = job({ action: "input_submit" });
  const recorded = must(ledger.recordFrontDoorJob(pending)).job;
  expect(must(settle(ledger, { ...pending, requestDigest: digest("other") }, "queued"))).toEqual({ ok: true, outcome: "conflict", job: recorded });
  expect(ledger.frontDoorJob({ sender: "front-door", jobId: pending.jobId })).toEqual({ known: true, value: recorded });
});

test("확정의 입력: 동작 밖의 결과, 결과와 맞지 않는 실행 세대(풀기 준비의 prepared만 2 이상), 모르는 당사자·칸은 LedgerInputError다", () => {
  const ledger = open(tempPath());
  const j = job({ action: "release_prepare" });
  must(ledger.recordFrontDoorJob(j));
  for (const [outcome, generation] of [
    ["stopped", null],
    ["prepared", null],
    ["prepared", 1],
    ["prepared", 2.5],
    ["refused", 3],
  ] as const) {
    expect(() => settle(ledger, j, outcome, generation as number | null)).toThrow(LedgerInputError);
  }
  expect(() => ledger.recordFrontDoorJob(job({ sender: "supervisor" }))).toThrow(LedgerInputError);
  expect(() => ledger.recordFrontDoorJob(job({ action: "reply_candidate" }))).toThrow(LedgerInputError);
  expect(() => ledger.recordFrontDoorJob(job({ jobId: id().toUpperCase() }))).toThrow(LedgerInputError);
  expect(() => ledger.recordFrontDoorJob({ ...job(), result: "글" } as never)).toThrow(LedgerInputError);
  expect(ledger.frontDoorJob({ sender: "front-door", jobId: j.jobId })).toMatchObject({ known: true, value: { state: "pending" } });
});

test("보낸 효과: 접수 허가가 있어야 적고(start), created·existing·conflict는 받은 효과와 같은 규칙이다", () => {
  const ledger = open(tempPath());
  const sent = { recipient: "front-door", jobId: id(), action: "publication_candidate", requestDigest: digest("publication body"), now: NOW };
  expect(ledger.recordFrontDoorSentJob(sent)).toEqual({ ok: false, reason: "stop_unknown" });
  must(ledger.applyStop({ generation: 0, stopped: false, now: NOW }));
  expect(ledger.recordFrontDoorSentJob(sent)).toEqual({ ok: false, reason: "intake_closed" });
  ready(ledger);
  const created = must(ledger.recordFrontDoorSentJob(sent));
  expect(created).toEqual({ ok: true, outcome: "created", job: { recipient: "front-door", jobId: sent.jobId, action: "publication_candidate", requestDigest: sent.requestDigest, recordedAt: NOW } });
  expect(must(ledger.recordFrontDoorSentJob({ ...sent, now: NOW + 1 })).outcome).toBe("existing");
  expect(must(ledger.recordFrontDoorSentJob({ ...sent, requestDigest: digest("other") }))).toEqual({ ok: true, outcome: "conflict", job: created.job });
  expect(must(ledger.recordFrontDoorSentJob({ ...sent, action: "reply_candidate" })).outcome).toBe("conflict");
  expect(ledger.frontDoorSentJob({ recipient: "front-door", jobId: sent.jobId })).toEqual({ known: true, value: created.job });
  expect(ledger.frontDoorSentJob({ recipient: "front-door", jobId: id() })).toEqual({ known: true, value: null });
  expect(() => ledger.recordFrontDoorSentJob({ ...sent, jobId: id(), action: "stop_prepare" })).toThrow(LedgerInputError);
});

test("트리거: 직접 SQL로도 식별을 바꾸거나, 확정을 고치거나, 지우거나, 같은 키로 덮을 수 없다(두 표 모두)", () => {
  const path = tempPath();
  const ledger = ready(open(path));
  const j = job();
  must(ledger.recordFrontDoorJob(j));
  const confirmed = job({ action: "stop_commit" });
  must(ledger.recordFrontDoorJob(confirmed));
  must(settle(ledger, confirmed, "stopped"));
  const sentId = id();
  must(ledger.recordFrontDoorSentJob({ recipient: "front-door", jobId: sentId, action: "progress_update", requestDigest: digest("progress"), now: NOW }));
  ledger.close();
  raw(path, (db) => {
    const denied = [
      ["UPDATE frontdoor_received_jobs SET request_digest = ? WHERE job_id = ?", digest("x"), j.jobId],
      ["UPDATE frontdoor_received_jobs SET action = 'stop_commit' WHERE job_id = ?", j.jobId],
      ["UPDATE frontdoor_received_jobs SET received_at = 5 WHERE job_id = ?", j.jobId],
      ["UPDATE frontdoor_received_jobs SET updated_at = updated_at + 1 WHERE job_id = ?", confirmed.jobId],
      ["UPDATE frontdoor_received_jobs SET state = 'pending', outcome = NULL WHERE job_id = ?", confirmed.jobId],
      ["DELETE FROM frontdoor_received_jobs WHERE job_id = ?", j.jobId],
      ["INSERT OR REPLACE INTO frontdoor_received_jobs (sender, job_id, action, request_digest, state, received_at, updated_at) VALUES ('front-door', ?, 'stop_prepare', ?, 'pending', 1, 1)", j.jobId, digest("y")],
      ["INSERT INTO frontdoor_received_jobs (sender, job_id, action, request_digest, state, outcome, received_at, updated_at) VALUES ('front-door', ?, 'stop_prepare', ?, 'confirmed', 'stopped', 1, 1)", id(), digest("z")],
      ["INSERT INTO frontdoor_received_jobs (sender, job_id, action, request_digest, state, outcome, received_at, updated_at) VALUES ('front-door', ?, 'release_prepare', ?, 'confirmed', 'prepared', 1, 1)", id(), digest("z")],
      ["INSERT INTO frontdoor_received_jobs (sender, job_id, action, request_digest, state, outcome, execution_generation, received_at, updated_at) VALUES ('front-door', ?, 'release_prepare', ?, 'confirmed', 'refused', 3, 1, 1)", id(), digest("z")],
      ["UPDATE frontdoor_sent_jobs SET recorded_at = recorded_at + 1 WHERE job_id = ?", sentId],
      ["DELETE FROM frontdoor_sent_jobs WHERE job_id = ?", sentId],
      ["INSERT OR REPLACE INTO frontdoor_sent_jobs (recipient, job_id, action, request_digest, recorded_at) VALUES ('front-door', ?, 'progress_update', ?, 1)", sentId, digest("w")],
      ["INSERT INTO frontdoor_sent_jobs (recipient, job_id, action, request_digest, recorded_at) VALUES ('front-door', ?, 'stop_prepare', ?, 1)", id(), digest("w")],
    ] as const;
    for (const [sql, ...params] of denied) expect(() => db.query(sql).run(...(params as string[])), sql).toThrow();
    expect(db.query("SELECT count(*) AS n FROM frontdoor_received_jobs").get()).toEqual({ n: 2 });
    expect(db.query("SELECT count(*) AS n FROM frontdoor_sent_jobs").get()).toEqual({ n: 1 });
  });
});

test("판 11 전의 판 목록으로 연 장부(표 없음)에서는 쓰기가 transition_denied이고 읽기는 기록 없음이다", () => {
  const ledger = ready(open(tempPath(), { migrations: loadMigrations().slice(0, 10) }));
  const j = job();
  expect(ledger.recordFrontDoorJob(j)).toEqual({ ok: false, reason: "transition_denied" });
  expect(settle(ledger, j, "prepared")).toEqual({ ok: false, reason: "transition_denied" });
  expect(ledger.frontDoorJob({ sender: "front-door", jobId: j.jobId })).toEqual({ known: true, value: null });
  expect(ledger.recordFrontDoorSentJob({ recipient: "front-door", jobId: j.jobId, action: "reply_candidate", requestDigest: j.requestDigest, now: NOW })).toEqual({ ok: false, reason: "transition_denied" });
  expect(ledger.frontDoorSentJob({ recipient: "front-door", jobId: j.jobId })).toEqual({ known: true, value: null });
});

// ---- 계약과의 대조 ----

const effectsFrom = (party: string) =>
  Object.entries(FRONTDOOR_CONTRACT.actions)
    .filter(([, spec]) => spec.class === "effect" && spec.from.includes(party as never))
    .map(([name]) => name)
    .sort();

test("대조: 장부의 받은·보낸 동작 목록은 계약에서 현관·감독이 내는 효과와 같고, 판 11의 CHECK 목록과도 같다", () => {
  expect(([...FRONTDOOR_RECEIVED_ACTIONS] as string[]).sort()).toEqual(effectsFrom("front-door"));
  expect(([...FRONTDOOR_SENT_ACTIONS] as string[]).sort()).toEqual(effectsFrom("supervisor"));
  const sql = readFileSync(join(MIGRATIONS_DIR, "0011-frontdoor-jobs.sql"), "utf8");
  const pairs = [...sql.matchAll(/'([a-z_]+:[a-z_]+)'/g)].map((m) => m[1]).sort();
  expect(pairs).toEqual(Object.entries(FRONTDOOR_RECEIVED_OUTCOMES).flatMap(([action, outcomes]) => outcomes.map((o) => `${action}:${o}`)).sort());
  const actionsIn = (table: string) => {
    const match = new RegExp(`CREATE TABLE ${table} \\([\\s\\S]*?action TEXT NOT NULL CHECK \\(action IN \\(([^)]*)\\)`).exec(sql);
    return [...(match?.[1] ?? "").matchAll(/'([a-z_]+)'/g)].map((m) => m[1]).sort();
  };
  expect(actionsIn("frontdoor_received_jobs")).toEqual(effectsFrom("front-door"));
  expect(actionsIn("frontdoor_sent_jobs")).toEqual(effectsFrom("supervisor"));
});

test("대조: 확정한 기록마다 감독이 내는 job_status를 계약이 받는다(결과 꼴이 계약의 확정 결과와 같다)", () => {
  const key = generateKeyPairSync("ed25519").privateKey;
  const ledger = open(tempPath());
  let sealed = 0;
  for (const [action, outcomes] of Object.entries(FRONTDOOR_RECEIVED_OUTCOMES)) {
    for (const outcome of outcomes) {
      const j = job({ action, requestDigest: digest(`${action} ${outcome}`) });
      must(ledger.recordFrontDoorJob(j));
      const stored = must(settle(ledger, j, outcome, action === "release_prepare" && outcome === "prepared" ? 2 : null)).job;
      const asked = { job_id: j.jobId, action, request_digest: j.requestDigest };
      const status = jobStatusFrom(stored, asked);
      expect(status.state).toBe("confirmed");
      const body = { in_reply_to: id(), ...asked, status };
      const envelope = FRONTDOOR_CONTRACT.seal({ sender: "supervisor", recipient: "front-door", action: "job_status", request_id: id(), issued_at: NOW, nonce: randomBytes(16).toString("hex"), body }, key);
      expect(envelope.body).toEqual(body);
      sealed += 1;
    }
  }
  // 결과의 수: 정지 넷이 1·1·2·2, 입력·취소가 2·2, 사실 넷이 1씩.
  expect(sealed).toBe(14);
});
