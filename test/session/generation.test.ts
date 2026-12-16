// 세대 판단(D-50·D-51)과 세션 저장소의 계약. 기대값의 근거: 보고·영수증 본문은 계약 파서(report.ts의 parseRuleCheck,
// receipt.ts의 parseReceiptSessionTakeover), 표식 digest는 표식 글자의 SHA-256(장부 시험의 digest와 같은 식), 허가는 계약의 uuid 꼴,
// "한 세대에 인수 하나"는 장부의 permit_used(다른 인수의 같은 허가 거절), 종료 코드는 다른 진입점의 표와 겹치지 않아야 한다.
import { expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseReceiptSessionTakeover } from "../../src/contract/v1/receipt.ts";
import { parseRuleCheck } from "../../src/contract/v1/report.ts";
import { UUID } from "../../src/contract/v1/schema.ts";
import { EXECUTOR_EXIT } from "../../src/executor/runtime.ts";
import { AGENT_INSTALL_EXIT } from "../../src/main/agent-install.ts";
import { markerDigest, settleGeneration, startPermitOf } from "../../src/session/generation.ts";
import { SESSION_EXIT } from "../../src/session/runtime.ts";
import { SessionStore } from "../../src/session/store.ts";
import { POD_UID, scratch } from "../executor/support.ts";

const marker = () => createHash("sha256").update(randomUUID()).digest("hex");
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const OTHER_POD = "0f0f0f0f-0000-4000-8000-000000000002";

async function settle(dir: string, m: string, podUid = POD_UID, now = 1_800_000_000_000) {
  const store = await SessionStore.open(dir);
  return { store, verdict: await settleGeneration(store, { marker: m, podUid, now }) };
}

test("세대: 새 파드의 첫 기동은 첫 표식을 적고 전체 재시작(94)을 부르고, 바뀐 표식의 다음 기동이 rule_present를 낸다", async () => {
  const dir = scratch("olive-session-gen-");
  const [m1, m2] = [marker(), marker()];
  const first = await settle(dir, m1);
  expect(first.verdict).toEqual({ kind: "restart", reason: "rule_probe" });
  expect(first.store.rule()).toEqual({ pod_uid: POD_UID, first_marker_digest: digest(m1), outcome: null, report_id: null });
  expect(first.store.outboxAll()).toEqual([]);

  const second = await settle(dir, m2, POD_UID, 1_800_000_000_500);
  expect(second.verdict).toEqual({ kind: "ready" });
  const [event] = second.store.outboxAll();
  expect(second.store.outboxAll()).toHaveLength(1);
  expect(event!.action).toBe("report_rule_check");
  expect(event!.run_id).toBeNull();
  expect(event!.run_generation).toBe(0);
  const body = parseRuleCheck(event!.body, "body");
  expect(body).toEqual({
    report_id: event!.id,
    outcome: "rule_present",
    first_marker_digest: digest(m1),
    restarted_marker_digest: digest(m2),
    start_permit_id: startPermitOf(m2),
    checked_at: 1_800_000_000_500,
  });

  // 제어만 다시 뜬 기동(같은 표식): 새 보고를 만들지 않는다.
  const third = await settle(dir, m2);
  expect(third.verdict).toEqual({ kind: "ready" });
  expect(third.store.outboxAll()).toHaveLength(1);
});

test("세대: 의도한 재시작 뒤에도 표식이 같으면 rule_missing(두 칸 null)을 내고, 다시 떠도 같은 보고 하나다", async () => {
  const dir = scratch("olive-session-gen-");
  const m1 = marker();
  expect((await settle(dir, m1)).verdict).toEqual({ kind: "restart", reason: "rule_probe" });
  const second = await settle(dir, m1);
  expect(second.verdict.kind).toBe("rule_missing");
  const [event] = second.store.outboxAll();
  expect(second.verdict).toEqual({ kind: "rule_missing", reportId: event!.id });
  expect(parseRuleCheck(event!.body, "body")).toMatchObject({ outcome: "rule_missing", first_marker_digest: digest(m1), restarted_marker_digest: null, start_permit_id: null });
  const third = await settle(dir, marker());
  expect(third.verdict).toEqual({ kind: "rule_missing", reportId: event!.id });
  expect(third.store.outboxAll()).toHaveLength(1);
});

test("세대: 저장소의 규칙 확인이 다른 파드의 것이면 새 파드로 보고 다시 첫 표식을 적는다", async () => {
  const dir = scratch("olive-session-gen-");
  await settle(dir, marker());
  await settle(dir, marker());
  const moved = await settle(dir, marker(), OTHER_POD);
  expect(moved.verdict).toEqual({ kind: "restart", reason: "rule_probe" });
  expect(moved.store.rule()?.pod_uid).toBe(OTHER_POD);
});

test("세대: 정지를 받은 실행이 둘이어도 한 세대에는 인수 하나만 내고, 다음 세대가 남은 실행을 인수한다(허가는 세대마다 하나)", async () => {
  const dir = scratch("olive-session-gen-");
  const [m1, m2, m3, m4] = [marker(), marker(), marker(), marker()];
  await settle(dir, m1);
  const { store } = await settle(dir, m2);
  const [r1, r2] = [randomUUID(), randomUUID()];
  const stop = (runId: string, generation: number) => ({
    run_id: runId,
    run_generation: generation,
    stops: [{ request_id: randomUUID(), digest: digest(runId), reason: "session_broken" as const, receipt_id: randomUUID(), marker_digest: digest(m2) }],
    takeover_receipt_id: null,
    start: null,
  });
  expect(await store.commit((doc) => ({ doc: { ...doc, runs: [stop(r1, 2), stop(r2, 5)] } }))).toBe(true);
  // 정지를 받은 세대 그대로면 재시작이 아직 없었다.
  expect((await settle(dir, m2)).verdict).toEqual({ kind: "restart", reason: "stop_unrestarted" });

  const g3 = await settle(dir, m3, POD_UID, 1_800_000_001_000);
  expect(g3.verdict).toEqual({ kind: "ready" });
  const takeovers3 = g3.store.outboxAll().filter((e) => e.action === "receipt_session_takeover");
  expect(takeovers3).toHaveLength(1);
  expect(takeovers3[0]!.run_generation).toBe(2);
  expect(parseReceiptSessionTakeover(takeovers3[0]!.body, "body")).toEqual({
    receipt_id: takeovers3[0]!.id,
    previous_run_id: r1,
    new_generation_marker_digest: digest(m3),
    start_permit_id: startPermitOf(m3),
    taken_over_at: 1_800_000_001_000,
  });
  // 같은 세대의 다른 기동(제어만 다시 뜸)은 두 번째 인수를 내지 않는다.
  const again = await settle(dir, m3);
  expect(again.store.outboxAll().filter((e) => e.action === "receipt_session_takeover")).toHaveLength(1);

  const g4 = await settle(dir, m4);
  const takeovers4 = g4.store.outboxAll().filter((e) => e.action === "receipt_session_takeover");
  expect(takeovers4).toHaveLength(2);
  expect(parseReceiptSessionTakeover(takeovers4[1]!.body, "body")).toMatchObject({ previous_run_id: r2, start_permit_id: startPermitOf(m4) });
  expect(takeovers4[1]!.run_generation).toBe(5);
  expect(new Set(takeovers4.map((e) => (e.body as { start_permit_id: string }).start_permit_id)).size).toBe(2);
  // 모두 인수한 뒤의 세대는 인수를 더 내지 않는다.
  expect((await settle(dir, marker())).store.outboxAll().filter((e) => e.action === "receipt_session_takeover")).toHaveLength(2);
});

test("세대: 시작 허가는 계약의 uuid 꼴이고 표식마다 다르며 같은 표식이면 같다. 표식 digest는 표식 글자의 SHA-256이다", () => {
  const m = marker();
  expect(UUID.test(startPermitOf(m))).toBe(true);
  expect(startPermitOf(m)).toBe(startPermitOf(m));
  expect(startPermitOf(marker())).not.toBe(startPermitOf(m));
  expect(markerDigest(m)).toBe(digest(m));
});

test("세션 저장소: 계약 파서를 지나지 못하는 사건은 적지 않고, 읽을 때 틀린 기록은 store_corrupt다", async () => {
  const dir = scratch("olive-session-gen-");
  const store = await SessionStore.open(dir);
  const id = randomUUID();
  const bad = { id, action: "report_rule_check" as const, run_id: null, run_generation: 0, body: { report_id: id, outcome: "rule_present", first_marker_digest: digest("a"), restarted_marker_digest: digest("a"), start_permit_id: randomUUID(), checked_at: 1 } };
  expect(await store.commit((doc) => ({ doc, events: [bad] }))).toBe(false);
  expect(store.outboxAll()).toEqual([]);
  writeFileSync(join(dir, "session.json"), JSON.stringify({ rule: null, runs: [], takeovers: [], outbox: [{ ...bad, seq: 1, acked: false }] }));
  await expect(SessionStore.open(dir)).rejects.toMatchObject({ code: "store_corrupt" });
});

test("종료 코드: 작업자와 같은 뜻의 코드는 EXECUTOR_EXIT의 값이고, 세션 전용 70·71은 다른 진입점의 코드와 겹치지 않는다", () => {
  for (const name of ["config", "material", "store", "startup_audit", "supervisor_setup", "fatal", "restart_all"] as const) expect(SESSION_EXIT[name]).toBe(EXECUTOR_EXIT[name]);
  expect(SESSION_EXIT.generation).toBe(70);
  expect(SESSION_EXIT.rule_missing).toBe(71);
  const values = Object.values(SESSION_EXIT);
  expect(new Set(values).size).toBe(values.length);
  // 다른 진입점의 코드: init(agent-install.ts), 대리 75~80, 다른 이미지 진입점 64·69, 감독 97·99·100, result-dir-init 98.
  const taken = new Set<number>([...Object.values(AGENT_INSTALL_EXIT), 64, 69, 75, 76, 77, 78, 79, 80, 97, 98, 99, 100]);
  for (const code of [SESSION_EXIT.generation, SESSION_EXIT.rule_missing]) expect(taken.has(code)).toBe(false);
  for (const code of Object.values(EXECUTOR_EXIT)) expect([SESSION_EXIT.generation, SESSION_EXIT.rule_missing]).not.toContain(code);
});

// 규칙 확인을 마친 파드(m1 → m2 rule_present)에 세대 m2에서 정지를 받은 실행 하나를 둔 저장소.
async function stoppedInPod(m1: string, m2: string, now = 1_800_000_000_000) {
  const dir = scratch("olive-session-gen-");
  await settle(dir, m1, POD_UID, now);
  const { store } = await settle(dir, m2, POD_UID, now);
  const runId = randomUUID();
  const run = {
    run_id: runId,
    run_generation: 4,
    stops: [{ request_id: randomUUID(), digest: digest(runId), reason: "daily_rotation" as const, receipt_id: randomUUID(), marker_digest: digest(m2) }],
    takeover_receipt_id: null,
    start: null,
  };
  expect(await store.commit((doc) => ({ doc: { ...doc, runs: [run] } }))).toBe(true);
  return { dir, runId };
}

const checksOf = (store: SessionStore) => store.outboxAll().filter((e) => e.action === "report_rule_check").map((e) => parseRuleCheck(e.body, "body"));

test("세대: 같은 파드 안의 교체 세대는 인수와 함께 그 세대의 표식을 실은 rule_present 하나를 같은 commit에 내고, 다시 떠도 더 내지 않는다", async () => {
  const [m1, m2, m3] = [marker(), marker(), marker()];
  const { dir, runId } = await stoppedInPod(m1, m2);
  const g3 = await settle(dir, m3, POD_UID, 1_800_000_009_000);
  expect(g3.verdict).toEqual({ kind: "ready" });
  const added = g3.store.outboxAll().slice(1);
  expect(added.map((e) => e.action)).toEqual(["report_rule_check", "receipt_session_takeover"]);
  const check = parseRuleCheck(added[0]!.body, "body");
  const takeover = parseReceiptSessionTakeover(added[1]!.body, "body");
  expect(check).toEqual({
    report_id: added[0]!.id,
    outcome: "rule_present",
    first_marker_digest: digest(m2),
    restarted_marker_digest: digest(m3),
    start_permit_id: startPermitOf(m3),
    checked_at: 1_800_000_009_000,
  });
  // 감독의 교체 고르기(인수의 새 표식 == 확인의 재시작 표식)에 맞는 확인이 정확히 하나다.
  expect(takeover).toMatchObject({ previous_run_id: runId, new_generation_marker_digest: digest(m3), start_permit_id: startPermitOf(m3) });
  expect(checksOf(g3.store).filter((c) => c.restarted_marker_digest === takeover.new_generation_marker_digest)).toHaveLength(1);
  const again = await settle(dir, m3, POD_UID, 1_800_000_010_000);
  expect(again.store.outboxAll()).toHaveLength(3);
});

test("세대: 새 파드의 첫 교체 세대는 규칙 확인 재시작 뒤의 rule_present 하나만 내고 인수에 확인을 더 붙이지 않는다", async () => {
  const [m1, m2] = [marker(), marker()];
  const { dir, runId } = await stoppedInPod(m1, m2);
  const [n1, n2] = [marker(), marker()];
  const probe = await settle(dir, n1, OTHER_POD);
  expect(probe.verdict).toEqual({ kind: "restart", reason: "rule_probe" });
  expect(probe.store.outboxAll()).toHaveLength(1);
  const g = await settle(dir, n2, OTHER_POD, 1_800_000_020_000);
  expect(g.verdict).toEqual({ kind: "ready" });
  const added = g.store.outboxAll().slice(1);
  expect(added.map((e) => e.action)).toEqual(["report_rule_check", "receipt_session_takeover"]);
  expect(parseRuleCheck(added[0]!.body, "body")).toMatchObject({ outcome: "rule_present", first_marker_digest: digest(n1), restarted_marker_digest: digest(n2) });
  expect(parseReceiptSessionTakeover(added[1]!.body, "body")).toMatchObject({ previous_run_id: runId, new_generation_marker_digest: digest(n2) });
  expect(checksOf(g.store).filter((c) => c.restarted_marker_digest === digest(n2))).toHaveLength(1);
});

test("세대: 표식이 바뀌지 않았으면 rule_present도 인수도 내지 않는다(정지 뒤 재시작 없음, 규칙 없는 파드)", async () => {
  const [m1, m2] = [marker(), marker()];
  const { dir } = await stoppedInPod(m1, m2);
  const same = await settle(dir, m2);
  expect(same.verdict).toEqual({ kind: "restart", reason: "stop_unrestarted" });
  expect(same.store.outboxAll()).toHaveLength(1);

  // 규칙 없는 파드(rule_missing)에 정지를 받은 실행이 남아 있어도 확인·인수를 더하지 않는다.
  const n1 = marker();
  const missingDir = scratch("olive-session-gen-");
  await settle(missingDir, n1);
  const { store } = await settle(missingDir, n1);
  const runId = randomUUID();
  const stop = { request_id: randomUUID(), digest: digest(runId), reason: "session_broken" as const, receipt_id: randomUUID(), marker_digest: digest(marker()) };
  expect(await store.commit((doc) => ({ doc: { ...doc, runs: [{ run_id: runId, run_generation: 1, stops: [stop], takeover_receipt_id: null, start: null }] } }))).toBe(true);
  const later = await settle(missingDir, marker());
  expect(later.verdict.kind).toBe("rule_missing");
  expect(later.store.outboxAll().map((e) => e.action)).toEqual(["report_rule_check"]);
  expect(checksOf(later.store).map((c) => c.outcome)).toEqual(["rule_missing"]);
});

test("세대: 규칙 확인의 시각은 앞서 낸 확인보다 늘 늦다(뒤로 간 시계)", async () => {
  const [m1, m2, m3] = [marker(), marker(), marker()];
  const T = 1_800_000_000_000;
  const { dir } = await stoppedInPod(m1, m2, T);
  // 앞 확인보다 이른 시계(뒤로 간 시계)로 다음 교체 세대가 뜬다. 같은 밀리초도 같은 식으로 T + 1이 된다.
  const g3 = await settle(dir, m3, POD_UID, T - 5_000);
  const times3 = checksOf(g3.store).map((c) => c.checked_at);
  expect(times3).toEqual([T, T + 1]);
  const takeover = g3.store.outboxAll().find((e) => e.action === "receipt_session_takeover")!;
  expect(parseReceiptSessionTakeover(takeover.body, "body").taken_over_at).toBe(T + 1);
  const max = Math.max(...times3);
  expect(times3.filter((t) => t === max)).toHaveLength(1);
});

test("세대: 접수만 하고 정지를 받지 않은 실행은 다음 세대가 인수하지 않는다. 그 실행이 정지를 받은 뒤의 세대가 인수한다", async () => {
  const dir = scratch("olive-session-gen-");
  const [m1, m2, m3, m4] = [marker(), marker(), marker(), marker()];
  await settle(dir, m1);
  const { store } = await settle(dir, m2);
  const runId = randomUUID();
  const start = {
    request_id: randomUUID(),
    digest: digest("start"),
    marker_digest: digest(m2),
    credential_digest: digest("credential"),
    receipt_id: randomUUID(),
    started_receipt_id: null,
    broken_report_id: null,
  };
  expect(await store.commit((doc) => ({ doc: { ...doc, runs: [{ run_id: runId, run_generation: 4, stops: [], takeover_receipt_id: null, start }] } }))).toBe(true);
  // 파드가 다시 떴다(새 표식): 정지가 없는 실행이라 인수 영수증이 없다(장부는 session_stop 없는 앞 실행의 인수로 시작하지 않는다).
  const next = await settle(dir, m3);
  expect(next.verdict).toEqual({ kind: "ready" });
  expect(next.store.outboxAll().filter((e) => e.action === "receipt_session_takeover")).toHaveLength(0);
  // 감독이 그 실행에 정지를 적어 보냈다(I7과 같은 길). 정지를 받은 세대(m3) 다음 세대가 인수한다.
  const stop = { request_id: randomUUID(), digest: digest("stop"), reason: "session_broken" as const, receipt_id: randomUUID(), marker_digest: digest(m3) };
  expect(await next.store.commit((doc) => ({ doc: { ...doc, runs: doc.runs.map((run) => ({ ...run, stops: [stop] })) } }))).toBe(true);
  const after = await settle(dir, m4);
  const takeovers = after.store.outboxAll().filter((e) => e.action === "receipt_session_takeover");
  expect(takeovers.map((e) => parseReceiptSessionTakeover(e.body, "body").previous_run_id)).toEqual([runId]);
});
