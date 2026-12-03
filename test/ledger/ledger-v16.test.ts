// 판 16(0016-input-source-digest, 입력 원문 digest) 이관과 쓰기·읽기: 빈 장부, 입력이 있는 앞 판 장부 올리기, 올린 장부를 앞 판 코드로
// 열기, 현관 입력의 지문 쓰기(새 입력·일반 접수 뒤 처음 적용·이미 있는 지문 대조), 원문 조회 근거 한 건 읽기(frontDoorInputSource)의
// 조건마다. 앞 판 코드는 판 목록을 그 앞에서 끊어 연 장부로 대신한다. ID·digest·시각은 이 시험이 지어낸 값이다.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { type FrontDoorInputSubmitInput, LedgerInputError, loadMigrations, openLedger } from "../../src/ledger/index.ts";
import { clock, digest, id, must, NOW, open, ready, tempPath } from "./helpers.ts";

const FILE = "0016-input-source-digest.sql";
const VERSION = loadMigrations().findIndex((m) => m.name === FILE) + 1;
const PREVIOUS = loadMigrations()[VERSION - 2]?.name;
const BEFORE = () => loadMigrations().slice(0, VERSION - 1);
const THROUGH = () => loadMigrations().slice(0, VERSION);
const HOUR = 3_600_000;

function rows(path: string, sql: string, ...params: (string | number)[]): unknown[] {
  const raw = new Database(path, { readonly: true });
  try {
    return raw.query(sql).all(...params);
  } finally {
    raw.close();
  }
}

const submit = (over: Partial<FrontDoorInputSubmitInput> = {}): FrontDoorInputSubmitInput => {
  const jobId = id();
  return {
    sender: "front-door",
    jobId,
    requestDigest: digest(`input_submit ${jobId}`),
    stopGeneration: 0,
    source: "admin",
    sourceRef: { ref: `source-store/${id()}`, digest: digest(`source ${jobId}`), expiresAt: NOW + HOUR },
    now: NOW,
    ...over,
  };
};
const sourceOf = (ledger: ReturnType<typeof open>, inputJobId: string, sender = "front-door") => ledger.frontDoorInputSource({ sender, inputJobId });

test("이관: 빈 장부는 이 판까지 적용하고 입력 표에 원문 digest 칸과 잊음 표식 칸이 더해진다. 판은 바로 앞 판 다음이다", () => {
  expect(VERSION).toBe(Number.parseInt(FILE, 10));
  const path = tempPath();
  open(path, { migrations: THROUGH() }).close();
  expect(rows(path, "SELECT version, name FROM ledger_migrations WHERE version >= ? ORDER BY version", VERSION - 1)).toEqual([
    { version: VERSION - 1, name: PREVIOUS },
    { version: VERSION, name: FILE },
  ]);
  expect((rows(path, "SELECT name FROM pragma_table_info('inputs')") as { name: string }[]).map((r) => r.name).slice(-2)).toEqual(["source_digest", "source_forgotten"]);
});

test("이관: 입력이 있는 앞 판 장부를 올리면 기존 줄은 그대로이고 지문은 NULL(근거 없음)이며 일괄로 채우지 않는다. 기존 줄은 잊음 표식 1이다. 올린 장부는 앞 판 코드로 열지 않는다(too_new)", () => {
  const path = tempPath();
  const old = ready(open(path, { migrations: BEFORE() }));
  const front = submit();
  must(old.applyFrontDoorInput(front));
  must(old.enqueueInput({ requestId: id(), source: "admin", sourceRef: { ref: `source-store/${id()}`, expiresAt: NOW + HOUR }, receivedAt: NOW }));
  // 앞 판 장부는 지문을 적지 않고, 원문 조회 근거를 내지 않는다(칸을 읽는 SQL을 보내지 않아 장부가 고장 나지 않는다).
  expect(sourceOf(old, front.jobId)).toEqual({ known: true, value: null });
  expect(old.health()).toEqual({ writable: true });
  old.close();
  const before = rows(path, "SELECT * FROM inputs ORDER BY seq");

  const upgraded = open(path);
  expect(sourceOf(upgraded, front.jobId)).toEqual({ known: true, value: null });
  // 같은 본문의 재전달은 기존 확정 답이고 지문을 지어 넣지 않는다.
  expect(must(upgraded.applyFrontDoorInput(front))).toMatchObject({ outcome: "existing", job: { outcome: "queued" } });
  upgraded.close();
  const after = rows(path, "SELECT * FROM inputs ORDER BY seq") as Record<string, unknown>[];
  expect(after.map(({ source_digest: _d, source_forgotten: _f, ...rest }) => rest)).toEqual(before as Record<string, unknown>[]);
  expect(after.map((r) => [r.source_digest, r.source_forgotten])).toEqual([
    [null, 1],
    [null, 1],
  ]);

  const back = openLedger(path, { clock, mode: "reopen", migrations: BEFORE() });
  expect(back.ok ? "opened" : back.reason).toBe("too_new");
});

test("쓰기: 현관 입력은 지문을 같은 줄에 적고, 같은 ID 다른 본문(다른 지문)은 conflict로 예전 지문과 결과를 지킨다. 지문 없는 현관 입력은 받지 않는다", () => {
  const path = tempPath();
  const ledger = ready(open(path));
  const s = submit();
  expect(must(ledger.applyFrontDoorInput(s)).job.outcome).toBe("queued");
  expect(sourceOf(ledger, s.jobId)).toMatchObject({ known: true, value: { digest: s.sourceRef.digest } });
  const changed = { ...s, requestDigest: digest("other body"), sourceRef: { ...s.sourceRef, digest: digest("other source") } };
  expect(must(ledger.applyFrontDoorInput(changed)).outcome).toBe("conflict");
  expect(sourceOf(ledger, s.jobId)).toMatchObject({ known: true, value: { digest: s.sourceRef.digest } });
  for (const bad of [{ ref: s.sourceRef.ref, expiresAt: s.sourceRef.expiresAt }, { ...s.sourceRef, digest: "A".repeat(64) }, { ...s.sourceRef, digest: null }]) {
    expect(() => ledger.applyFrontDoorInput({ ...submit(), sourceRef: bad as never })).toThrow(LedgerInputError);
  }
  // 일반 접수는 두 칸 그대로다(지문 칸을 받지 않는다).
  expect(() => ledger.enqueueInput({ requestId: id(), source: "admin", sourceRef: { ...s.sourceRef } as never, receivedAt: NOW })).toThrow(LedgerInputError);
  // CHECK: 꼴이 틀린 지문은 원 SQL로도 넣지 못한다. 소문자 16진 64자 뒤에 NUL과 바이트를 붙인 값도 거른다(length·GLOB은 NUL에서 멈춘다).
  ledger.close();
  expect(rows(path, "SELECT source_digest FROM inputs WHERE request_id = ?", s.jobId)).toEqual([{ source_digest: s.sourceRef.digest }]);
  const raw = new Database(path);
  try {
    expect(() => raw.run("UPDATE inputs SET source_digest = 'XYZ' WHERE request_id = ?", [s.jobId])).toThrow();
    expect(() => raw.run(`UPDATE inputs SET source_digest = '${"A".repeat(64)}' WHERE request_id = ?`, [s.jobId])).toThrow();
    const nul = raw.query("SELECT length(? || char(0) || 'ff') AS chars, length(CAST(? || char(0) || 'ff' AS BLOB)) AS bytes").get(s.sourceRef.digest, s.sourceRef.digest);
    expect(nul).toEqual({ chars: 64, bytes: 67 });
    expect(() => raw.run("UPDATE inputs SET source_digest = ? || char(0) || 'ff' WHERE request_id = ?", [s.sourceRef.digest, s.jobId])).toThrow();
    raw.run("UPDATE inputs SET source_digest = NULL WHERE request_id = ?", [s.jobId]);
    raw.run("UPDATE inputs SET source_digest = ? WHERE request_id = ?", [digest("valid"), s.jobId]);
    expect(raw.query("SELECT source_digest FROM inputs WHERE request_id = ?").get(s.jobId)).toEqual({ source_digest: digest("valid") });
    // 잊음 표식은 0·1뿐이고, 표식이 선 줄에는 지문이 없다.
    expect(() => raw.run("UPDATE inputs SET source_forgotten = 1 WHERE request_id = ?", [s.jobId])).toThrow();
    expect(() => raw.run("UPDATE inputs SET source_digest = NULL, source_forgotten = 2 WHERE request_id = ?", [s.jobId])).toThrow();
  } finally {
    raw.close();
  }
});

test("쓰기: 일반 접수로 먼저 들어온 입력은 현관이 처음 적용할 때 지문을 한 번 붙인다. 이미 지문이 있으면 넷(출처·참조·만료·지문)을 모두 대조하고 다르면 reference_mismatch로 되돌린다", () => {
  const path = tempPath();
  const ledger = ready(open(path));
  const s = submit();
  must(ledger.enqueueInput({ requestId: s.jobId, source: s.source, sourceRef: { ref: s.sourceRef.ref, expiresAt: s.sourceRef.expiresAt }, receivedAt: NOW - 5 }));
  // 받은 효과 줄 없이 지문만 있는 줄(원 SQL로 만든 상태)에 다른 지문의 제출이 오면 되돌린다.
  const t = submit();
  must(ledger.enqueueInput({ requestId: t.jobId, source: t.source, sourceRef: { ref: t.sourceRef.ref, expiresAt: t.sourceRef.expiresAt }, receivedAt: NOW - 5 }));
  ledger.close();
  expect(rows(path, "SELECT source_digest FROM inputs ORDER BY seq")).toEqual([{ source_digest: null }, { source_digest: null }]);
  const raw = new Database(path);
  try {
    raw.run("UPDATE inputs SET source_digest = ? WHERE request_id = ?", [digest("earlier"), t.jobId]);
  } finally {
    raw.close();
  }

  const reopened = ready(open(path));
  expect(must(reopened.applyFrontDoorInput(s)).job.outcome).toBe("queued");
  expect(sourceOf(reopened, s.jobId)).toMatchObject({ known: true, value: { digest: s.sourceRef.digest } });
  expect(reopened.applyFrontDoorInput(t)).toEqual({ ok: false, reason: "reference_mismatch" });
  expect(reopened.frontDoorJob({ sender: "front-door", jobId: t.jobId })).toEqual({ known: true, value: null });
  reopened.close();
  expect(rows(path, "SELECT seq, source_digest FROM inputs ORDER BY seq")).toEqual([
    { seq: 1, source_digest: s.sourceRef.digest },
    { seq: 2, source_digest: digest("earlier") },
  ]);
  const again = ready(open(path));
  expect(must(again.applyFrontDoorInput({ ...t, sourceRef: { ...t.sourceRef, digest: digest("earlier") } })).job.outcome).toBe("queued");
});

test("읽기: 원문 조회 근거는 그 현관이 queued로 확정했고 지문이 있고 잊지 않았고 취소되지 않았고 만료 전인 입력 한 건뿐이다. 만료는 부를 때마다 장부 시계로 다시 보고(1ms 전 있음, 정각 없음), 잊기는 시계를 되돌려도(다시 연 장부 포함) 근거를 되살리지 않는다", () => {
  let now = NOW;
  const path = tempPath();
  const ledger = ready(open(path, { clock: () => now }));
  const s = submit({ sourceRef: { ref: `source-store/${id()}`, digest: digest("bytes"), expiresAt: NOW + HOUR } });
  must(ledger.applyFrontDoorInput(s));
  const value = (checkedAt: number) => ({ inputJobId: s.jobId, ref: s.sourceRef.ref, digest: digest("bytes"), expiresAt: NOW + HOUR, checkedAt });
  expect(sourceOf(ledger, s.jobId)).toEqual({ known: true, value: value(NOW) });
  // 보낸 쪽은 현관 하나뿐이다(감독 이름은 받는 값이 아니다).
  expect(() => sourceOf(ledger, s.jobId, "supervisor")).toThrow(LedgerInputError);
  expect(sourceOf(ledger, id())).toEqual({ known: true, value: null });
  now = NOW + HOUR - 1;
  expect(sourceOf(ledger, s.jobId)).toEqual({ known: true, value: value(NOW + HOUR - 1) });
  now = NOW + HOUR;
  expect(sourceOf(ledger, s.jobId)).toEqual({ known: true, value: null });
  now = NOW;

  const refused = submit({ stopGeneration: 9 });
  expect(must(ledger.applyFrontDoorInput(refused)).job.outcome).toBe("refused");
  expect(sourceOf(ledger, refused.jobId)).toEqual({ known: true, value: null });

  const cancelled = submit();
  must(ledger.applyFrontDoorInput(cancelled));
  must(ledger.applyFrontDoorCancel({ sender: "front-door", jobId: id(), requestDigest: digest("cancel"), inputJobId: cancelled.jobId, now: NOW + 1 }));
  expect(sourceOf(ledger, cancelled.jobId)).toEqual({ known: true, value: null });

  const forgotten = submit();
  must(ledger.applyFrontDoorInput(forgotten));
  expect(sourceOf(ledger, forgotten.jobId).known).toBe(true);
  // 잊기는 만료를 당기는 것과 따로 근거를 영구히 지운다(지문을 비우고 표식을 세운다). 장부 시계를 받은 시각에 맞춰 둔 뒤 되돌린다.
  now = NOW + 2;
  must(ledger.applyFrontDoorForget({ sender: "front-door", jobId: id(), requestDigest: digest("forget"), sourceRef: forgotten.sourceRef.ref, now: NOW + 2 }));
  now = NOW + 1;
  expect(sourceOf(ledger, forgotten.jobId)).toEqual({ known: true, value: null });
  now = NOW + 2;
  expect(sourceOf(ledger, forgotten.jobId)).toEqual({ known: true, value: null });
  expect(ledger.frontDoorJob({ sender: "front-door", jobId: forgotten.jobId })).toMatchObject({ known: true, value: { outcome: "queued" } });

  // 일반 접수만 있는 입력(현관 작업 아님)은 근거가 아니다.
  const plain = id();
  must(ledger.enqueueInput({ requestId: plain, source: "admin", sourceRef: { ref: `source-store/${id()}`, expiresAt: NOW + HOUR }, receivedAt: NOW }));
  expect(sourceOf(ledger, plain)).toEqual({ known: true, value: null });
  expect(() => ledger.frontDoorInputSource({ sender: "front-door", inputJobId: "x" })).toThrow(LedgerInputError);
  ledger.close();
  expect(sourceOf(ledger, s.jobId)).toEqual({ known: false, reason: "closed" });

  // 같은 SQLite를 더 이른 시계로 다시 열어도(감독 재시작으로 공유 시계의 하한을 잃음) 잊은 입력은 근거가 아니고 작업 결과는 queued다.
  expect(rows(path, "SELECT source_digest, source_forgotten, source_expires_at FROM inputs WHERE request_id = ?", forgotten.jobId)).toEqual([
    { source_digest: null, source_forgotten: 1, source_expires_at: NOW + 2 },
  ]);
  const earlier = ready(open(path, { clock: () => NOW }));
  expect(sourceOf(earlier, forgotten.jobId)).toEqual({ known: true, value: null });
  expect(earlier.frontDoorJob({ sender: "front-door", jobId: forgotten.jobId })).toMatchObject({ known: true, value: { outcome: "queued" } });
  expect(sourceOf(earlier, s.jobId)).toEqual({ known: true, value: value(NOW) });
});

test("잊음 표식: 일반 접수로만 있던 입력을 잊은 뒤에는 같은 ID의 현관 첫 적용이 queued여도 지문을 붙이지 않아, 시계를 되돌려도 근거가 없다", () => {
  let now = NOW + 10;
  const path = tempPath();
  const ledger = ready(open(path, { clock: () => now }));
  // 만료가 잊는 시각보다 이르면 잊기가 만료를 당기지 않아 현관 제출의 만료와 같게 남는다(표식만이 지문 붙이기를 막는다).
  const s = submit({ sourceRef: { ref: `source-store/${id()}`, digest: digest("plain"), expiresAt: NOW + 5 } });
  must(ledger.enqueueInput({ requestId: s.jobId, source: s.source, sourceRef: { ref: s.sourceRef.ref, expiresAt: s.sourceRef.expiresAt }, receivedAt: NOW }));
  must(ledger.applyFrontDoorForget({ sender: "front-door", jobId: id(), requestDigest: digest("forget plain"), sourceRef: s.sourceRef.ref, now: NOW + 10 }));
  now = NOW;
  expect(must(ledger.applyFrontDoorInput(s)).job.outcome).toBe("queued");
  expect(sourceOf(ledger, s.jobId)).toEqual({ known: true, value: null });
  ledger.close();
  expect(rows(path, "SELECT source_digest, source_forgotten FROM inputs WHERE request_id = ?", s.jobId)).toEqual([{ source_digest: null, source_forgotten: 1 }]);
});

test("이관 잊음 표식: 판 15에서 잊은 일반 입력은 올린 뒤 시계를 되돌려 현관이 처음 적용해도(queued) 지문을 붙이지 않아 근거가 없다. 판 15에서 잊지 않은 일반 입력도 같다", () => {
  let now = NOW;
  const path = tempPath();
  const old = ready(open(path, { migrations: BEFORE(), clock: () => now }));
  // 원래 만료가 잊는 시각보다 이르면 판 15의 잊기는 아무 칸도 바꾸지 않는다: 잊었는지 올린 뒤에는 알 수 없다.
  const forgotten = submit({ sourceRef: { ref: `source-store/${id()}`, digest: digest("forgotten"), expiresAt: NOW + 5 } });
  const kept = submit();
  for (const s of [forgotten, kept]) must(old.enqueueInput({ requestId: s.jobId, source: s.source, sourceRef: { ref: s.sourceRef.ref, expiresAt: s.sourceRef.expiresAt }, receivedAt: NOW }));
  now = NOW + 10;
  must(old.applyFrontDoorForget({ sender: "front-door", jobId: id(), requestDigest: digest("forget legacy"), sourceRef: forgotten.sourceRef.ref, now: NOW + 10 }));
  old.close();
  now = NOW;
  const upgraded = ready(open(path, { clock: () => now }));
  for (const s of [forgotten, kept]) {
    expect(must(upgraded.applyFrontDoorInput(s)).job.outcome).toBe("queued");
    expect(sourceOf(upgraded, s.jobId)).toEqual({ known: true, value: null });
  }
  upgraded.close();
  expect(rows(path, "SELECT source_digest, source_forgotten FROM inputs ORDER BY seq")).toEqual([
    { source_digest: null, source_forgotten: 1 },
    { source_digest: null, source_forgotten: 1 },
  ]);
});

test("조회 뒤 시각: 유효성과 checkedAt은 조회가 끝난 뒤의 장부 시계로 정한다. 조회 안에서 만료가 지나면 근거가 없고, 지나지 않으면 늦은 시각을 낸다. 조회 뒤 시계가 무효면 모름이다", () => {
  const queue: unknown[] = [];
  const ledger = ready(open(tempPath(), { clock: () => (queue.length > 0 ? queue.shift() : NOW) as number }));
  const s = submit({ sourceRef: { ref: `source-store/${id()}`, digest: digest("timed"), expiresAt: NOW + 5 } });
  must(ledger.applyFrontDoorInput(s));
  queue.push(NOW, NOW + 3);
  expect(sourceOf(ledger, s.jobId)).toMatchObject({ known: true, value: { expiresAt: NOW + 5, checkedAt: NOW + 3 } });
  queue.push(NOW, NOW + 5);
  expect(sourceOf(ledger, s.jobId)).toEqual({ known: true, value: null });
  // 시계가 뒤로 가도 앞서 읽은 시각보다 이르게 판정하지 않는다.
  queue.push(NOW + 4, NOW + 1);
  expect(sourceOf(ledger, s.jobId)).toMatchObject({ known: true, value: { checkedAt: NOW + 4 } });
  queue.push(NOW, Number.NaN);
  expect(sourceOf(ledger, s.jobId)).toEqual({ known: false, reason: "clock_unavailable" });
  expect(ledger.health()).toEqual({ writable: true });
});

test("시각: 이 조회가 믿을 장부 시각을 얻지 못하면(무효 값·던짐) 근거 없음이 아니라 모름(clock_unavailable)이고 장부를 고장으로 표시하지 않는다. 시계가 돌아오면 같은 근거다", () => {
  let now: number = NOW;
  let throws = false;
  const ledger = ready(
    open(tempPath(), {
      clock: () => {
        if (throws) throw new Error("시계 없음");
        return now;
      },
    }),
  );
  const s = submit();
  must(ledger.applyFrontDoorInput(s));
  for (const bad of [Number.NaN, 0, -1, 1.5]) {
    now = bad;
    expect(sourceOf(ledger, s.jobId), String(bad)).toEqual({ known: false, reason: "clock_unavailable" });
  }
  now = NOW;
  throws = true;
  expect(sourceOf(ledger, s.jobId)).toEqual({ known: false, reason: "clock_unavailable" });
  throws = false;
  expect(ledger.health()).toEqual({ writable: true });
  expect(sourceOf(ledger, s.jobId)).toMatchObject({ known: true, value: { inputJobId: s.jobId, checkedAt: NOW } });
});

test("고장 주입: 입력 적용이 커밋 전에 실패하면 입력 줄도 지문도 없고, 다시 연 장부에서 같은 재전달이 지문과 함께 처음처럼 적힌다", () => {
  const path = tempPath();
  const failing = ready(open(path, { faults: { at: (point: string) => { if (point === "frontdoor_input:before_commit") throw new Error("주입한 실패"); } } }));
  const s = submit();
  expect(failing.applyFrontDoorInput(s)).toMatchObject({ ok: false });
  failing.close();
  expect(rows(path, "SELECT COUNT(*) AS n FROM inputs")).toEqual([{ n: 0 }]);
  const reopened = ready(open(path));
  expect(must(reopened.applyFrontDoorInput(s)).job.outcome).toBe("queued");
  expect(sourceOf(reopened, s.jobId)).toMatchObject({ known: true, value: { digest: s.sourceRef.digest } });
});
