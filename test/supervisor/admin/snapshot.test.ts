// 감독 관리 통로의 사본 보류 확인(snapshot-hold)과 풀기(release-snapshot). 실제 장부 파일에서 사본을 떠 감독 조립(boot.ts)이 그 파일을 다시 연다.
// 요청은 관리 소켓이 부르는 것과 같은 answerLine으로 넣고, 적혔는지는 끝 차례가 장부를 닫은 뒤 파일을 열어 본다. ID·시각은 지어낸 값이다.
import { Database } from "bun:sqlite";
import { copyFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { parsePrincipal, type RunStatus } from "../../../src/contract/v1/index.ts";
import type { ClosedBecause, Ledger, OccupancyAnswer } from "../../../src/ledger/index.ts";
import { ask as askSocket, type ClientHandlers, exitFor, requestOf, USAGE } from "../../../src/supervisor/admin/client.ts";
import { type AdminHandlers, answerLine, createAdminHandlers } from "../../../src/supervisor/admin/commands.ts";
import { ADMIN_LIMITS, type AdminReply, encodeReply, encodeRequest, parseReply, SNAPSHOT_BLOCKERS, type SnapshotBlocker, type SnapshotHold } from "../../../src/supervisor/admin/protocol.ts";
import type { RunningSupervisor } from "../../../src/supervisor/runtime/boot.ts";
import { beginSession, digest, id, must, NOW, open, ready, ruleCheckInput, session, takeoverInput, tempDir, tempPath } from "../../ledger/helpers.ts";
import { executorKey, FILES, FRONT_ROWS, registryDoc, SESSION_TARGET, type World, world } from "../runtime/boot-world.ts";

const HOUR = 3_600_000;
// 등록표의 활성 세션 줄이 가리키는 실행기(registryDoc의 첫 줄).
const SESSION = "executor/session/0/store-a";
const WORKER = "executor/diagnosis/1/store-a";
const FAR = Number.MAX_SAFE_INTEGER;

interface Copy {
  readonly path: string;
  readonly snapshotId: string;
}

// 실제 장부에 prepare를 적고 닫기 전에 사본을 뜬다. 돌려주는 경로는 사본 파일이다.
function copyOf(prepare: (ledger: Ledger) => void = () => {}): Copy {
  const ledger = ready(open(tempPath()));
  prepare(ledger);
  const path = join(tempDir(), "supervisor.db");
  const made = must(ledger.createSnapshot({ path, maxBytes: 10_000_000 }));
  ledger.close();
  return { path, snapshotId: made.snapshotId };
}

type Links = Map<number, { who: string; runs: RunStatus[] }>;

// 그 장부 파일을 여는 감독. 연결 표는 links에 있는 실행기를 인사한 연결로 보인다(실제 표의 greetedRunIds는 connections.test.ts가 본다).
function supervisorOn(path: string, links: Links = new Map([[1, { who: SESSION, runs: [] }]])) {
  const registry = { environment: "home", targets: [{ target: "reader", namespace: "olive-reader", roles: ["diagnosis" as const] }, SESSION_TARGET] };
  const w = world({ settings: { registry } });
  w.settings = { ...w.settings, ledgerPath: path };
  w.wall = NOW + HOUR;
  w.files.set(FILES.registry, () => Promise.resolve(registryDoc([{ publicKeyRaw: executorKey().raw, slot: "session" }])));
  const server = w.fake.server as unknown as Record<string, unknown>;
  server.recognized = (who: string) => [...links].find(([, link]) => link.who === who)?.[0] ?? null;
  server.table = () => ({
    candidates: () =>
      [...links].flatMap(([connection, link]) => {
        const principal = parsePrincipal(link.who);
        return principal === null ? [] : [{ connection, target: "reader", keyId: "key-1", principal, hello: { profile_revision: "", policy_revision: "policy-1" } }];
      }),
    occupancy: (): OccupancyAnswer[] => [...links.values()].map((link) => ({ executorId: link.who, coverage: "full", runs: link.runs.map((run) => ({ ...run })) })),
    greetedCounts: () => new Map([...links.values()].map((link) => [link.who, 1])),
    greetedRunIds: () => [...links.values()].flatMap((link) => link.runs.map((run) => run.run_id)),
    get: () => undefined,
  });
  return { w, links };
}

const judged = (w: World) => w.events.find((e) => e.event === "restore_step" && e.fields.step === 5);

async function booted(w: World): Promise<RunningSupervisor> {
  const result = await w.boot();
  if (!result.ok) throw new Error(`기동하지 못했다: ${result.step} ${result.reason}`);
  return result.running;
}

async function restored(w: World): Promise<RunningSupervisor> {
  const running = await booted(w);
  for (let i = 0; i < 2_000 && judged(w) === undefined; i += 1) await w.time.advance(100);
  if (judged(w) === undefined) throw new Error(`복원 5단계에 이르지 않음: ${JSON.stringify(w.events.slice(-12))}`);
  return running;
}

const handlersOf = (running: RunningSupervisor): AdminHandlers => createAdminHandlers(running.admin, running.testJob, running.release, running.snapshot);
function ask(running: RunningSupervisor, request: Record<string, unknown>, limit = FAR): AdminReply | null {
  const line = answerLine(JSON.stringify(request), handlersOf(running), limit);
  expect(new TextEncoder().encode(line).length).toBeLessThanOrEqual(ADMIN_LIMITS.replyMaxBytes);
  return parseReply(line.slice(0, -1));
}
const releaseOf = (snapshotId: string, checkedBy = "stores_checked") => ({ command: "release-snapshot", snapshotId, checkedBy });
function holdOf(running: RunningSupervisor): SnapshotHold {
  const reply = ask(running, { command: "snapshot-hold" });
  if (reply?.kind !== "snapshot_hold") throw new Error(`보류 확인이 아님: ${JSON.stringify(reply)}`);
  return reply.snapshot;
}
const blocked = (blocker: SnapshotBlocker): AdminReply => ({ kind: "refused", reason: "not_reconciled", blocker });

// 닫힌 장부 파일의 모든 표.
function dump(path: string): Record<string, unknown[]> {
  const db = new Database(path);
  const tables = (db.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]).map((t) => t.name);
  const out = Object.fromEntries(tables.map((name) => [name, db.query(`SELECT * FROM "${name}"`).all()]));
  db.close();
  return out;
}
const reconciled = (path: string) => (dump(path).ledger_snapshots as { snapshot_id: string; reconciled_at: number | null }[]).map((row) => [row.snapshot_id, row.reconciled_at]);

describe("대상", () => {
  test("원본 장부에서는 확인도 풀기도 not_snapshot이고 접수는 열린 그대로다", async () => {
    const path = tempPath();
    ready(open(path)).close();
    const { w } = supervisorOn(path);
    const running = await restored(w);
    expect(judged(w)!.fields.intakeMayOpen).toBe(true);
    expect(ask(running, { command: "snapshot-hold" })).toEqual({ kind: "refused", reason: "not_snapshot" });
    expect(ask(running, releaseOf(id()))).toEqual({ kind: "refused", reason: "not_snapshot" });
    expect(ask(running, { command: "status" })).toMatchObject({ kind: "status", status: { alive: true, intakeOpen: true } });
    await running.stop();
    expect(reconciled(path)).toEqual([]);
  });

  test("식별이 다르면 snapshot_mismatch, 확인 낱말·식별의 꼴이 틀리거나 칸이 다르면 malformed이고 어느 것도 적지 않는다", async () => {
    const copy = copyOf();
    const { w } = supervisorOn(copy.path);
    const running = await restored(w);
    expect(ask(running, releaseOf(id()))).toEqual({ kind: "refused", reason: "snapshot_mismatch" });
    for (const bad of [releaseOf(copy.snapshotId, "yes"), releaseOf(copy.snapshotId.toUpperCase()), { command: "release-snapshot", snapshotId: copy.snapshotId }, { ...releaseOf(copy.snapshotId), force: "1" }, { command: "snapshot-hold", snapshotId: copy.snapshotId }]) {
      expect(ask(running, bad), JSON.stringify(bad)).toEqual({ kind: "refused", reason: "malformed" });
    }
    await running.stop();
    expect(reconciled(copy.path)).toEqual([[copy.snapshotId, null]]);
  });
});

describe("확인만 하는 실행", () => {
  test("보류와 사본 시각, 막지 않는 사실(대기 입력·일시 중지)을 보이고, 부르지 않은 감독과 같은 장부를 남긴다", async () => {
    const copy = copyOf((ledger) => {
      must(ledger.enqueueInput({ requestId: id(), source: "admin", sourceRef: { ref: `source-store/${id()}`, expiresAt: NOW + 24 * HOUR }, receivedAt: NOW }));
      must(ledger.enqueueInput({ requestId: id(), source: "admin", sourceRef: { ref: `source-store/${id()}`, expiresAt: NOW + 1 }, receivedAt: NOW }));
      must(ledger.setPause(NOW + 48 * HOUR));
    });
    const twin = join(tempDir(), "supervisor.db");
    copyFileSync(copy.path, twin);
    const left: Record<string, unknown[]>[] = [];
    for (const [path, asks] of [[copy.path, true], [twin, false]] as const) {
      const { w } = supervisorOn(path);
      const running = await restored(w);
      if (asks) {
        const logged = w.events.length;
        for (let i = 0; i < 3; i += 1) {
          expect(holdOf(running)).toEqual({
            snapshotId: copy.snapshotId,
            takenAt: NOW,
            held: true,
            reconciledAt: null,
            blockers: [],
            stop: "none",
            // 원문이 만료된 입력은 다시 전달되지 않으므로 세지 않는다.
            pendingInputs: 1,
            slotRuns: 0,
            sessionExecutor: null,
            pauseUntil: NOW + 48 * HOUR,
          });
        }
        expect(w.events.length).toBe(logged);
      }
      await running.stop();
      left.push(dump(path));
    }
    expect(left[0]).toEqual(left[1]!);
    expect(reconciled(copy.path)).toEqual([[copy.snapshotId, null]]);
  });

  test("status는 보류를 이름으로 말하지 않는다: 접수가 닫혀 있다는 것만 보인다", async () => {
    const { w } = supervisorOn(copyOf().path);
    const running = await restored(w);
    const reply = ask(running, { command: "status" });
    expect(reply).toMatchObject({ kind: "status", status: { alive: true, intakeOpen: false, stop: "none" } });
    expect(JSON.stringify(reply)).not.toContain("snapshot");
    await running.stop();
  });
});

describe("막는 까닭: 하나라도 거짓이거나 모르면 적지 않는다", () => {
  const GHOST: RunStatus = { run_id: "cba41caf-f9a6-4d38-b1e7-5953b22896a0", state: "running", run_generation: 1, last_receipt_id: null };
  const front = (rows: typeof FRONT_ROWS) => (s: ReturnType<typeof supervisorOn>) => void (s.w.front.peers = async () => rows);
  // before는 기동 전, after는 복원이 끝난 뒤에 세계를 바꾼다. blockers는 그 사건에서 나와야 하는 까닭 전부다.
  const cases: { name: string; blockers: SnapshotBlocker[]; before?: (s: ReturnType<typeof supervisorOn>) => void; after?: (s: ReturnType<typeof supervisorOn>) => void; prepare?: (ledger: Ledger) => void }[] = [
    { name: "현관의 계약 판이 다르다", blockers: ["contract_mismatch"], before: front([{ ...FRONT_ROWS[0]!, contract: "olive-control/v1" }, FRONT_ROWS[1]!]) },
    { name: "현관의 정책이 다르다", blockers: ["policy_mismatch"], before: front([{ ...FRONT_ROWS[0]!, policy: "mismatch" }, FRONT_ROWS[1]!]) },
    { name: "현관의 정책을 모른다", blockers: ["policy_mismatch"], before: front([{ peer: "front-door", contract: "olive-control/v2" }, FRONT_ROWS[1]!]) },
    { name: "관측 중계가 답하지 않았다", blockers: ["peer_unconfirmed"], before: front([FRONT_ROWS[0]!]) },
    { name: "필수 세션 실행기가 붙지 않았다", blockers: ["peer_unconfirmed", "occupancy_unconfirmed", "executor_missing"], before: (s) => s.links.clear() },
    { name: "대조 뒤에 세션 실행기가 끊겼다", blockers: ["executor_missing"], after: (s) => s.links.clear() },
    { name: "복원 때 붙은 작업자가 장부에 없는 실행을 쥐었다", blockers: ["run_outside_ledger"], before: (s) => void s.links.set(2, { who: WORKER, runs: [GHOST] }), after: (s) => void s.links.delete(2) },
    { name: "복원 뒤에 붙은 작업자가 장부에 없는 실행을 쥐었다", blockers: ["run_outside_ledger"], after: (s) => void s.links.set(2, { who: WORKER, runs: [GHOST] }) },
    { name: "사본 때 돌던 세션의 실행기가 지금 실행기가 아니다", blockers: ["session_slot_stuck"], prepare: (ledger) => void beginSession(ledger) },
  ];
  for (const { name, blockers, before, after, prepare } of cases) {
    test(`${name}: ${blockers.join(", ")}`, async () => {
      const copy = copyOf(prepare);
      const s = supervisorOn(copy.path);
      before?.(s);
      const running = await restored(s.w);
      after?.(s);
      expect(holdOf(running).blockers).toEqual(blockers);
      expect(ask(running, releaseOf(copy.snapshotId))).toEqual(blocked(blockers[0]!));
      expect(s.w.events.filter((e) => e.event === "admin_snapshot").map((e) => e.fields)).toEqual([{ snapshotId: copy.snapshotId, checkedBy: "stores_checked", result: "refused", reason: blockers[0]! }]);
      await running.stop();
      expect(reconciled(copy.path)).toEqual([[copy.snapshotId, null]]);
    });
  }

  test("복원이 적은 장부 밖 점유 관측은 실행기를 비워 다시 붙여도 남아 막고, 자리 풀기(release-hold)로 푼 뒤에 풀린다", async () => {
    const copy = copyOf();
    const s = supervisorOn(copy.path);
    s.links.set(2, { who: WORKER, runs: [GHOST] });
    const running = await restored(s.w);
    s.links.set(2, { who: WORKER, runs: [] });
    s.w.wall += HOUR;
    expect(ask(running, releaseOf(copy.snapshotId))).toEqual(blocked("run_outside_ledger"));
    const holds = ask(running, { command: "holds" });
    if (holds?.kind !== "holds") throw new Error("자리 목록이 아님");
    const [hold] = holds.holds.slotHolds;
    expect(hold).toMatchObject({ executorId: WORKER, runId: GHOST.run_id, next: "release_hold" });
    const freed = ask(running, { command: "release-hold", executorId: WORKER, runId: GHOST.run_id, runGeneration: String(hold!.runGeneration), observation: String(hold!.observation), podName: "worker-1", podStartedAt: String(s.w.wall) });
    expect(freed).toMatchObject({ kind: "release", release: { outcome: "hold_released" } });
    expect(ask(running, releaseOf(copy.snapshotId))).toMatchObject({ kind: "snapshot_release", snapshot: { outcome: "released" } });
    await running.stop();
  });

  test("현관이 정지 기록을 답하지 않으면 복원이 1단계를 넘지 못해 확인도 풀기도 restore_not_done이다", async () => {
    const copy = copyOf();
    const { w } = supervisorOn(copy.path);
    w.front.stop = () => Promise.reject(new Error("현관 없음"));
    const running = await booted(w);
    await w.time.advance(60_000);
    expect(judged(w)).toBeUndefined();
    expect(ask(running, { command: "snapshot-hold" })).toEqual({ kind: "unknown", reason: "restore_not_done" });
    expect(ask(running, releaseOf(copy.snapshotId))).toEqual({ kind: "unknown", reason: "restore_not_done" });
    await running.stop();
    expect(reconciled(copy.path)).toEqual([[copy.snapshotId, null]]);
  });

  test("장부·연결 표·복원 판정을 읽지 못하거나 모르는 까닭이 섞이면 모름이고, 기한이 지났으면 late, 끝 차례면 not_alive다", async () => {
    const copy = copyOf();
    const { w } = supervisorOn(copy.path);
    const running = await restored(w);
    const calls: unknown[] = [];
    const real = running.snapshot;
    const askWith = (over: Partial<typeof real>, request: Record<string, unknown>, limit = FAR) => {
      const ports = { ...real, ledger: { ...real.ledger, confirmSnapshotReconciled: (input: never) => (calls.push(input), real.ledger.confirmSnapshotReconciled(input)) }, ...over };
      return parseReply(answerLine(JSON.stringify(request), createAdminHandlers(running.admin, null, null, ports), limit).slice(0, -1));
    };
    for (const request of [{ command: "snapshot-hold" }, releaseOf(copy.snapshotId)]) {
      expect(askWith({ ledger: { ...real.ledger, peekSnapshot: () => ({ known: false, reason: "io" as never }) } }, request)).toEqual({ kind: "unknown", reason: "ledger_unreadable" });
      expect(askWith({ peers: () => { throw new Error("표 없음"); } }, request)).toEqual({ kind: "unknown", reason: "read_threw" });
      expect(askWith({ closedBecause: () => null }, request)).toEqual({ kind: "unknown", reason: "restore_not_done" });
      expect(askWith({ closedBecause: () => ["snapshot_hold", "new_reason"] }, request)).toEqual({ kind: "unknown", reason: "out_of_range" });
    }
    expect(askWith({ peers: () => ({ ...real.peers(), missing: null }) }, releaseOf(copy.snapshotId))).toEqual(blocked("executor_missing"));
    // 위 묶음의 사건으로 만들지 못한 5단계의 까닭도 하나만 있으면 막는다.
    for (const reason of ["stop_unknown", "stop_changed", "occupancy_unresolved", "ledger_unwritable"] as const) {
      expect(askWith({ closedBecause: () => ["snapshot_hold", reason] }, releaseOf(copy.snapshotId))).toEqual(blocked(reason));
    }
    expect(askWith({}, releaseOf(copy.snapshotId), 0)).toEqual({ kind: "refused", reason: "late" });
    expect(calls).toEqual([]);
    await running.stop();
    expect(askWith({}, releaseOf(copy.snapshotId))?.kind).not.toBe("snapshot_release");
    expect(calls).toEqual([]);
    expect(reconciled(copy.path)).toEqual([[copy.snapshotId, null]]);
  });

  test("5단계의 닫힘 까닭은 모두 갈래가 있다: 보류·정지·정지 준비만 보이기만 하고 나머지는 같은 글자로 막는다", () => {
    // 5단계가 까닭을 더하면 이 표가 타입 검사에서 틀린다.
    const kinds: Record<ClosedBecause, "shown" | "blocks"> = {
      snapshot_hold: "shown",
      stopped: "shown",
      stop_preparing: "shown",
      stop_unknown: "blocks",
      stop_changed: "blocks",
      contract_mismatch: "blocks",
      policy_mismatch: "blocks",
      peer_unconfirmed: "blocks",
      occupancy_unresolved: "blocks",
      occupancy_unconfirmed: "blocks",
      ledger_unwritable: "blocks",
    };
    const blocks = Object.entries(kinds).filter(([, kind]) => kind === "blocks").map(([name]) => name);
    expect(new Set<string>(SNAPSHOT_BLOCKERS)).toEqual(new Set([...blocks, "executor_missing", "run_outside_ledger", "session_slot_stuck"]));
  });
});

describe("풀기", () => {
  test("풀어도 접수는 닫힌 채이고, 감독이 다시 떠 1단계부터 다시 돌아야 열린다. 두 번째 호출은 푼 시각이 같은 already_released다", async () => {
    const copy = copyOf();
    const { w: first, links } = supervisorOn(copy.path);
    const running = await restored(first);
    expect(judged(first)!.fields).toMatchObject({ intakeMayOpen: false, closedBecause: "snapshot_hold" });
    const at = first.wall;
    expect(ask(running, releaseOf(copy.snapshotId))).toEqual({ kind: "snapshot_release", snapshot: { outcome: "released", snapshotId: copy.snapshotId, reconciledAt: at } });
    first.wall += HOUR;
    await first.time.advance(60_000);
    expect(ask(running, { command: "status" })).toMatchObject({ kind: "status", status: { intakeOpen: false } });
    expect(first.events.filter((e) => e.event === "restore_step").map((e) => e.fields.step)).toEqual([1, 2, 3, 4, 5]);
    const again: AdminReply = { kind: "snapshot_release", snapshot: { outcome: "already_released", snapshotId: copy.snapshotId, reconciledAt: at } };
    // 풀린 뒤 실행기가 끊겨도 같은 답이다.
    links.clear();
    expect(ask(running, releaseOf(copy.snapshotId))).toEqual(again);
    expect(holdOf(running)).toMatchObject({ held: false, reconciledAt: at, blockers: [] });
    expect(ask(running, releaseOf(id()))).toEqual({ kind: "refused", reason: "snapshot_mismatch" });
    expect(first.events.filter((e) => e.event === "admin_snapshot").map((e) => [e.fields.result, e.fields.reason])).toEqual([["released", null], ["already_released", null], ["refused", "snapshot_mismatch"]]);
    await running.stop();
    expect(reconciled(copy.path)).toEqual([[copy.snapshotId, at]]);

    const second = supervisorOn(copy.path).w;
    const next = await restored(second);
    expect(second.events.filter((e) => e.event === "restore_step").map((e) => e.fields.step)).toEqual([1, 2, 3, 4, 5]);
    expect(judged(second)!.fields.intakeMayOpen).toBe(true);
    expect(ask(next, releaseOf(copy.snapshotId))).toEqual(again);
    expect(ask(next, { command: "status" })).toMatchObject({ kind: "status", status: { intakeOpen: true } });
    await next.stop();
  });

  test("사본 뒤에 건 정지는 풀기 전에 장부에 합쳐지고, 정지 중에도 풀 수 있으며, 풀어도 정지로 닫힌 채다", async () => {
    const copy = copyOf();
    const authority = async () => ({ generation: 7, stopped: true });
    const first = supervisorOn(copy.path).w;
    first.front.stop = authority;
    const running = await restored(first);
    expect(judged(first)!.fields.closedBecause).toBe("snapshot_hold,stopped");
    expect(holdOf(running)).toMatchObject({ held: true, blockers: [], stop: "stopping" });
    expect(ask(running, releaseOf(copy.snapshotId))).toMatchObject({ kind: "snapshot_release", snapshot: { outcome: "released" } });
    await running.stop();
    expect(dump(copy.path).stop_state).toMatchObject([{ generation: 7, stopped: 1 }]);
    const second = supervisorOn(copy.path).w;
    second.front.stop = authority;
    const next = await restored(second);
    expect(judged(second)!.fields).toMatchObject({ intakeMayOpen: false, closedBecause: "stopped" });
    await next.stop();
  });

  test("사본의 사본: 앞 사본을 풀었어도 새 식별로 다시 보류되고, 앞 식별로는 풀리지 않는다", async () => {
    const first = copyOf();
    const w = supervisorOn(first.path).w;
    const running = await restored(w);
    const path = join(tempDir(), "supervisor.db");
    expect(w.opened!.createSnapshot({ path, maxBytes: 10_000_000 })).toMatchObject({ ok: false, reason: "snapshot_hold" });
    expect(ask(running, releaseOf(first.snapshotId))).toMatchObject({ kind: "snapshot_release" });
    const again = must(w.opened!.createSnapshot({ path, maxBytes: 10_000_000 }));
    await running.stop();
    expect(again.snapshotId).not.toBe(first.snapshotId);

    const next = await restored(supervisorOn(path).w);
    expect(holdOf(next)).toMatchObject({ snapshotId: again.snapshotId, held: true });
    expect(ask(next, releaseOf(first.snapshotId))).toEqual({ kind: "refused", reason: "snapshot_mismatch" });
    expect(ask(next, releaseOf(again.snapshotId))).toMatchObject({ kind: "snapshot_release", snapshot: { outcome: "released", snapshotId: again.snapshotId } });
    await next.stop();
  });

  test("답이 오기 전에 연결이 끊기면 결과 모름(1)이고, 같은 명령을 다시 부르면 이미 풀림(0)이다", async () => {
    const copy = copyOf();
    const { w } = supervisorOn(copy.path);
    const running = await restored(w);
    const call = requestOf(["release-snapshot", copy.snapshotId, "stores_checked"])!;
    // 감독은 요청을 처리하고, 답 바이트는 answered일 때만 붙은 쪽에 닿는다.
    const entry = async (answered: boolean) => {
      const outcome = await askSocket(call, {
        connect: async (_path: string, handlers: ClientHandlers) => ({
          write: (bytes: Uint8Array) => {
            const line = answerLine(new TextDecoder().decode(bytes).slice(0, -1), handlersOf(running), FAR);
            queueMicrotask(() => (answered ? handlers.data(new TextEncoder().encode(line)) : handlers.close()));
            return bytes.length;
          },
          end: () => {},
        }),
        monoNow: () => 0,
        setTimer: () => () => {},
      });
      return exitFor(outcome, call);
    };
    expect(await entry(false)).toEqual({ code: 1, stdout: "", stderr: "olive admin: 사본 보류 모름: 장부에 적혔는지 모른다(write_unknown:closed)\n" });
    expect(await entry(true)).toEqual({
      code: 0,
      stdout: `${JSON.stringify({ schema: "olive-snapshot-release/v1", outcome: "already_released", snapshotId: copy.snapshotId, reconciledAt: w.wall })}\n`,
      stderr: "",
    });
    await running.stop();
  });
});

// session_slot_stuck가 풀기를 막는 까닭: 장부의 세션 시작 규칙에서 다른 실행기는 앞 세션을 끝낼 수 없다.
test("사본 때 돌던 세션은 같은 이름의 실행기가 낸 인수로만 끝나고, 새 저장소의 실행기로는 다음 세션이 열리지 않는다", () => {
  for (const same of [true, false]) {
    let previous: ReturnType<typeof beginSession> | null = null;
    const copy = copyOf((ledger) => void (previous = beginSession(ledger)));
    const { runId, runGeneration } = previous!;
    const ledger = open(copy.path);
    const old = (ledger.getRun(runId) as { value: { executorId: string } }).value.executorId;
    must(ledger.markLost(NOW));
    must(ledger.confirmSnapshotReconciled({ snapshotId: copy.snapshotId, now: NOW }));
    ready(ledger);
    const executorId = same ? old : "executor/session/0/store-new";
    must(ledger.recordStopInstruction({ runId, requestId: id(), action: "session_stop", stopGeneration: 0, now: NOW, reason: "session_broken" }));
    const next = must(ledger.admitRun(session({ executorId }))).run;
    const marker = digest("next marker");
    const permit = id();
    const takeover = takeoverInput(runId, marker, permit);
    must(ledger.applyReceipt(takeover, { sender: executorId, runGeneration }));
    const check = ruleCheckInput(marker, permit);
    must(ledger.applyRuleCheck(check, { sender: executorId }));
    const start = { runId: next.runId, requestId: id(), stopGeneration: 0, now: NOW, sessionId: id(), generationMarkerDigest: marker, takeoverReceiptId: takeover.receiptId, ruleCheckId: check.reportId, handoffRef: null, handoffDigest: null };
    if (same) must(ledger.startSession(start));
    else expect(ledger.startSession(start)).toEqual({ ok: false, reason: "takeover_other_executor" });
    ledger.close();
  }
});

describe("말의 꼴과 종료 코드", () => {
  const snapshotId = "0f0f0f0f-0000-4000-8000-000000000001";
  const hold: SnapshotHold = { snapshotId, takenAt: NOW, held: true, reconciledAt: null, blockers: ["session_slot_stuck"], stop: "none", pendingInputs: 2, slotRuns: 1, sessionExecutor: SESSION, pauseUntil: null };
  const call = requestOf(["release-snapshot", snapshotId, "stores_checked"])!;

  test("요청은 argv 차례의 두 값이고, 수가 다르거나 빈 값이면 사용법이다", () => {
    expect(encodeRequest(call)).toBe(`{"command":"release-snapshot","snapshotId":"${snapshotId}","checkedBy":"stores_checked"}\n`);
    expect(encodeRequest(requestOf(["snapshot-hold"])!)).toBe('{"command":"snapshot-hold"}\n');
    for (const bad of [["release-snapshot"], ["release-snapshot", snapshotId], ["release-snapshot", snapshotId, ""], ["release-snapshot", snapshotId, "stores_checked", "x"], ["snapshot-hold", snapshotId]]) expect(requestOf(bad)).toBeNull();
    expect(USAGE.stderr).toContain("snapshot-hold | release-snapshot <snapshotId> <checkedBy>");
  });

  test("답은 칸 하나라도 다르면 받지 않는다", () => {
    const line = encodeReply({ kind: "snapshot_hold", snapshot: hold }).slice(0, -1);
    expect(parseReply(line)).toEqual({ kind: "snapshot_hold", snapshot: hold });
    const released = encodeReply({ kind: "snapshot_release", snapshot: { outcome: "released", snapshotId, reconciledAt: NOW } }).slice(0, -1);
    const refused = encodeReply({ kind: "refused", reason: "not_reconciled", blocker: "executor_missing" }).slice(0, -1);
    expect(refused).toBe('{"reply":"refused","reason":"not_reconciled","blocker":"executor_missing"}');
    expect(parseReply(refused)).toEqual({ kind: "refused", reason: "not_reconciled", blocker: "executor_missing" });
    for (const bad of [
      line.replace("olive-snapshot-hold/v1", "olive-snapshot-hold/v2"),
      line.replace('"session_slot_stuck"', '"made_up"'),
      // 보류인데 푼 시각이 있다, 풀렸는데 막는 까닭이 있다.
      line.replace('"reconciledAt":null', `"reconciledAt":${NOW}`),
      line.replace('"held":true', '"held":false').replace('"reconciledAt":null', `"reconciledAt":${NOW}`),
      line.replace('"pendingInputs":2', '"pendingInputs":-1'),
      line.replace('"slotRuns":1,', ""),
      released.replace('"released"', '"opened"'),
      released.replace(String(NOW), "0"),
      '{"reply":"refused","reason":"not_reconciled"}',
      '{"reply":"refused","reason":"not_reconciled","blocker":"made_up"}',
      '{"reply":"refused","reason":"busy","blocker":"executor_missing"}',
    ]) {
      expect(parseReply(bad), bad).toBeNull();
    }
  });

  test("확인은 막는 까닭이 있어도 0, 풀기의 거절은 1과 까닭, 복원 전은 3, 다른 식별·다른 명령의 답은 적혔는지 모름이다", () => {
    const exit = (reply: AdminReply, request: Parameters<typeof exitFor>[1]) => exitFor({ kind: "reply", reply }, request);
    expect(exit({ kind: "snapshot_hold", snapshot: hold }, "snapshot-hold")).toMatchObject({ code: 0, stderr: "" });
    expect(exit(blocked("session_slot_stuck"), call)).toEqual({ code: 1, stdout: "", stderr: "olive admin: 감독이 요청을 거절했다(not_reconciled:session_slot_stuck)\n" });
    expect(exit({ kind: "refused", reason: "ledger_refused", refusal: "ledger_unwritable" }, call).stderr).toContain("(ledger_refused:ledger_unwritable)");
    for (const request of ["snapshot-hold", call] as const) expect(exit({ kind: "unknown", reason: "restore_not_done" }, request).code).toBe(3);
    const other: AdminReply = { kind: "snapshot_release", snapshot: { outcome: "released", snapshotId: id(), reconciledAt: NOW } };
    for (const reply of [other, { kind: "snapshot_hold", snapshot: hold } as const, { kind: "refused", reason: "ledger_refused" } as const]) {
      expect(exit(reply, call)).toMatchObject({ code: 1, stdout: "", stderr: expect.stringContaining("write_unknown:mismatched") });
    }
    expect(exit(other, "snapshot-hold")).toMatchObject({ code: 1, stdout: "" });
  });
});
