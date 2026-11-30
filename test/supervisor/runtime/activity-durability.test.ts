// 판 10(D-185)의 활동 보고가 main에 있던 증거를 잃게 하거나 main보다 먼저 작업 자리를 여는 순서가 없는지 사건 값으로 본다(2차 리뷰의
// 순서들). 실제 조립(boot.ts)을 같은 장부 파일로 다시 띄우고, 장부 쓰기 실패는 SQL 오류를 넣거나 SQLite의 페이지 상한으로 만든다.
// 사건마다 main과 같은 값(자리 false, 다른 작업 slot_busy 등)을 기대한다. 시각·ID·파드 이름은 이 시험이 지어낸 값이다. 운영값이 아니다.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type { Ledger } from "../../../src/ledger/index.ts";
import { RESTORE_KEY } from "../../../src/ledger/ledger.ts";
import type { AdminReply } from "../../../src/supervisor/admin/protocol.ts";
import { releaseHandler, type ReleasePorts } from "../../../src/supervisor/admin/release.ts";
import type { AdminSources } from "../../../src/supervisor/admin/status.ts";
import { digest, id, must, NOW, open, ready, startedWorker, tempPath, WORKER_EXECUTOR, worker } from "../../ledger/helpers.ts";
import { arrange, type Race } from "./restart-race.ts";

const timing = { beatEveryMs: 1000, beatWaitMs: 5000, restoreStepWaitMs: 30000, startupWaitMs: 10000, stopWaitMs: 10000 };
type Started = ReturnType<typeof startedWorker>;

function outcomeOf(reply: AdminReply): string {
  if (reply.kind === "release") return reply.release.outcome;
  if (reply.kind === "refused") return reply.refusal ?? reply.reason;
  if (reply.kind === "unknown") return reply.reason;
  return reply.kind;
}

function nextStart(ledger: Ledger, now: number): string {
  const next = must(ledger.admitRun(worker({ now }))).run;
  const begun = ledger.startRun({ runId: next.runId, requestId: id(), stopGeneration: 0, now });
  return begun.ok ? "started" : begun.reason;
}

function slotFree(ledger: Ledger): boolean {
  const read = ledger.slotFree("worker");
  if (!read.known) throw new Error("읽지 못함");
  return read.value;
}

// 장부가 query(문장 준비)나 run(SAVEPOINT 같은 바로 실행)으로 내는 문장 가운데 match가 참인 것에서 그 SQLite 오류를 던진다(문장을
// 돌리지 않는다). 끝나면 되돌린다.
function injecting<T>(match: (sql: string) => boolean, code: string, body: () => T, method: "query" | "run" = "query"): { value: T; hits: number } {
  const proto = Database.prototype as unknown as Record<"query" | "run", (this: Database, sql: string, ...rest: unknown[]) => unknown>;
  const original = proto[method];
  let hits = 0;
  proto[method] = function (this: Database, sql: string, ...rest: unknown[]) {
    if (match(sql)) {
      hits += 1;
      throw Object.assign(new Error(`시험이 넣은 ${code}`), { code });
    }
    return original.call(this, sql, ...rest);
  };
  try {
    const value = body();
    return { value, hits };
  } finally {
    proto[method] = original;
  }
}

// 장부 파일을 닫은 뒤 원 SQL로 센다.
function count(path: string, sql: string): unknown {
  const raw = new Database(path, { readonly: true });
  try {
    return raw.query(sql).get();
  } finally {
    raw.close();
  }
}

// 같은 장부 파일로 감독을 다시 띄우고 두 실행기의 빈 인사로 복원 5단계까지 간다.
async function reboot(t: Race, wall: number) {
  t.w.wall = wall;
  const made = await t.w.boot();
  if (!made.ok) throw new Error("기동 실패");
  await t.w.time.flush();
  await t.greet(0, []);
  await t.greet(1, []);
  t.open();
  await t.w.time.advance(7000);
  expect(t.judged(5)).toMatchObject({ intakeMayOpen: true });
  return { running: made.running, ledger: t.w.opened! };
}

test("저장소 비움 닫기: 첫 닫기 거절 뒤의 늦은 시작 영수증보다 먼저 뜬 파드로는 닫지 않는다(main은 state_changed → slot_busy)", () => {
  let t = NOW;
  const ledger = ready(open(tempPath(), { clock: () => t }));
  const s = startedWorker(ledger);
  const sources: AdminSources = { progress: () => ({ alive: true, restored: true, granted: false }), view: (cap) => ledger.peekStatus(cap, null), now: () => ({ state: "ok", at: t }) };
  const ports: ReleasePorts = { ledger, gate: () => "open", note: () => {} };
  const ask = (name: "close-unconfirmed" | "close-store-reset", fromState: string, podName: string, podStartedAt: number) =>
    outcomeOf(releaseHandler(name, sources, ports)({ runId: s.runId, fromState, podName, podStartedAt: String(podStartedAt) }, Number.MAX_SAFE_INTEGER));
  t = NOW + 1;
  must(ledger.applyReceipt({ action: "receipt_accepted", instruction: "task_start", instructionRequestId: s.requestId, runId: s.runId, receiptId: id(), bodyDigest: digest("accepted"), now: t }, s.from));
  must(ledger.markLostFor({ executorId: WORKER_EXECUTOR, now: NOW + 2 }));
  t = NOW + 50_000;
  must(ledger.applyExecutorAnswer({ coverage: "partial", runs: [{ run_id: s.runId, run_generation: 1, state: "running", last_receipt_id: null }], answeredAt: t - 1, now: t }, { sender: WORKER_EXECUTOR }));
  t = NOW + 60_000;
  expect(ask("close-unconfirmed", "unknown_running", "pod-a", NOW + 45_000)).toBe("reported_after_pod");
  // 거절 뒤 늦은 시작 영수증(+65,101)과 실패 종료 영수증(+65,200). 실행은 failed_stopped가 된다.
  t = NOW + 65_101;
  must(ledger.applyReceipt({ action: "receipt_started", instructionRequestId: s.requestId, runId: s.runId, receiptId: id(), bodyDigest: digest("started"), now: t }, s.from));
  t = NOW + 65_200;
  must(ledger.applyReceipt({ action: "receipt_stopped", runId: s.runId, receiptId: id(), exit: "failed", bodyDigest: digest("stopped"), now: t }, s.from));
  t = NOW + 75_000;
  // 마지막 보고보다 101ms 이른 파드와 같은 밀리초의 파드는 저장소 비움으로도 닫지 않는다. 자리는 막힌 채다.
  for (const pod of [NOW + 65_000, NOW + 65_101]) {
    expect(ask("close-store-reset", "failed_stopped", "pod-b", pod), String(pod)).toBe("reported_after_pod");
    expect(slotFree(ledger)).toBe(false);
  }
  expect(nextStart(ledger, t)).toBe("slot_busy");
  // 그 보고 뒤에 뜬 파드면 닫는다(main은 같은 파드로 그 점유를 release-hold로 풀 수 있다, D-186 (a)).
  expect(ask("close-store-reset", "failed_stopped", "pod-c", NOW + 65_102)).toBe("closed");
  expect(nextStart(ledger, t)).toBe("started");
});

for (const [method, fault] of [
  ["d90", true],
  ["d90", false],
  ["operator", true],
] as const) {
  test(`닫힌 실행(${method})의 늦은 시작 영수증은 run_activity에 닿지 않고 점유·받은 기록을 남겨 재기동 뒤에도 자리를 막는다(활동 표 오류 넣음: ${fault})`, async () => {
    const w = arrange(2, timing);
    const l = open(w.w.ledgerPath);
    const s = startedWorker(l);
    must(l.markStartDispatch({ runId: s.runId, requestId: s.requestId, now: NOW }));
    if (method === "d90") {
      must(l.closeUnreceivedRun({ runId: s.runId, runs: [], answeredAt: NOW + 40_000, receivedAt: NOW + 40_001, now: NOW + 40_001 }, { sender: s.from.sender }));
    } else {
      must(l.markLostFor({ executorId: s.from.sender, now: NOW + 1 }));
      must(l.closeRunByOperator({ runId: s.runId, checkedBy: "pod_replaced", podName: "pod-a", podStartedAt: NOW + 40_000, now: NOW + 40_001 }));
    }
    expect(slotFree(l)).toBe(true);
    const { value: receipt, hits } = injecting(
      (sql) => fault && sql.includes("run_activity"),
      "SQLITE_IOERR",
      () => l.applyReceipt({ action: "receipt_started", instructionRequestId: s.requestId, receiptId: id(), runId: s.runId, bodyDigest: digest("started"), now: NOW + 50_000 }, s.from),
    );
    expect(hits).toBe(0);
    expect(receipt).toMatchObject({ ok: true, delivery: "new", alarm: "closed_run_started" });
    expect(l.health()).toEqual({ writable: true });
    l.close();
    expect(count(w.w.ledgerPath, "SELECT (SELECT count(*) FROM slot_holds WHERE holds_slot = 1) AS holds, (SELECT count(*) FROM deliveries WHERE action = 'receipt_started') AS starts, (SELECT count(*) FROM run_activity) AS activity")).toEqual({ holds: 1, starts: 1, activity: 0 });
    const again = await reboot(w, NOW + 70_000);
    const free = slotFree(again.ledger);
    const start = nextStart(again.ledger, NOW + 70_000);
    console.log("관측값", JSON.stringify({ method, fault, hits, free, start }));
    expect(await again.running.stop()).toBe(0);
    expect([free, start]).toEqual([false, "slot_busy"]);
  });
}

for (const [source, marked, full] of [
  ["answer", false, true],
  ["accepted", false, true],
  ["answer", true, true],
  ["answer", false, false],
] as const) {
  test(`첫 활동 쓰기가 가득 참이어도 같은 트랜잭션의 첫 ${source === "answer" ? "양성 관측" : "접수 영수증"}은 남고, 장부 실패(96)로 끝난 뒤 재기동한 D-90이 닫지 않는다(표식 ${marked}, 오류 넣음 ${full})`, async () => {
    const t = arrange(2, timing);
    const ledger = open(t.w.ledgerPath);
    const s = startedWorker(ledger);
    if (marked) must(ledger.markStartDispatch({ runId: s.runId, requestId: s.requestId, now: NOW }));
    const { value: write, hits } = injecting(
      (sql) => full && sql.startsWith("INSERT INTO run_activity "),
      "SQLITE_FULL",
      () =>
        source === "answer"
          ? ledger.applyExecutorAnswer({ coverage: "full", runs: [{ run_id: s.runId, run_generation: 1, state: "running", last_receipt_id: null }], answeredAt: NOW + 9_999, now: NOW + 10_000 }, { sender: s.from.sender })
          : ledger.applyReceipt({ action: "receipt_accepted", instruction: "task_start", instructionRequestId: s.requestId, runId: s.runId, receiptId: id(), bodyDigest: digest("accepted"), now: NOW + 10_000 }, s.from),
    );
    expect(hits).toBe(full ? 1 : 0);
    expect(write).toMatchObject({ ok: true });
    // 활동 시각 하나만 잃고 장부는 실패로 남는다(감독은 지금처럼 96으로 끝난다).
    expect(ledger.health()).toEqual(full ? { writable: false, reason: "full" } : { writable: true });
    ledger.close();
    expect(count(t.w.ledgerPath, "SELECT (SELECT count(*) FROM run_sightings) AS sightings, (SELECT count(*) FROM deliveries) AS deliveries, (SELECT count(*) FROM run_activity) AS activity")).toEqual({
      sightings: source === "answer" ? 1 : 0,
      deliveries: source === "accepted" ? 1 : 0,
      activity: full ? 0 : 1,
    });
    const again = await reboot(t, NOW + 60_000);
    const d90 = [...new Set(t.w.events.filter((e) => e.event === "beat").map((e) => e.fields.unreceivedOutcomes).filter(Boolean))];
    const read = again.ledger.getRun(s.runId);
    const state = read.known ? read.value?.state : null;
    const probe = again.ledger.closeUnreceivedRun({ runId: s.runId, runs: [], answeredAt: NOW + 60_000, receivedAt: NOW + 60_000, now: NOW + 60_000 }, { sender: s.from.sender });
    const free = slotFree(again.ledger);
    const start = nextStart(again.ledger, NOW + 60_000);
    console.log("관측값", JSON.stringify({ source, marked, full, hits, d90, state, probe: probe.ok ? "closed" : probe.reason, free, start }));
    expect(await again.running.stop()).toBe(0);
    expect([state, free, start]).toEqual(["unknown_running", false, "slot_busy"]);
    // D-90의 거절 차례는 관측(run_sighted)·받은 기록(receipt_seen)이 표식(sent_by_other_open)보다 앞이다.
    expect(probe).toEqual({ ok: false, reason: source === "answer" ? "run_sighted" : "receipt_seen" });
  });
}

for (const [where, method, sql] of [
  ["실행 줄 읽기", "query", "SELECT state AS ledger_state FROM runs WHERE run_id = ?"],
  ["SAVEPOINT 문장", "run", "SAVEPOINT activity_write"],
] as const) {
  test(`복원 2단계 관측(recordRunSightings)의 활동용 ${where}에서 한 번 I/O 오류가 나도 관측 줄은 남고 장부는 실패로 표시되며, 재기동 뒤 D-90은 run_sighted로 닫지 않는다`, async () => {
    const t = arrange(2, timing);
    const ledger = open(t.w.ledgerPath);
    const s = startedWorker(ledger);
    let armed = true;
    const { value: written, hits } = injecting(
      (text) => {
        if (!armed || text !== sql) return false;
        armed = false;
        return true;
      },
      "SQLITE_IOERR",
      () => ledger.recordRunSightings(RESTORE_KEY, [{ executorId: s.from.sender, coverage: "full", status: { run_id: s.runId, state: "running", run_generation: 1, last_receipt_id: null }, receivedAt: NOW + 10_000 }]),
      method,
    );
    expect(hits).toBe(1);
    expect(written).toEqual({ ok: true });
    expect(ledger.health()).toEqual({ writable: false, reason: "io" });
    ledger.close();
    expect(count(t.w.ledgerPath, "SELECT (SELECT count(*) FROM run_sightings) AS sightings, (SELECT count(*) FROM run_activity) AS activity")).toEqual({ sightings: 1, activity: 0 });
    const again = await reboot(t, NOW + 60_000);
    const d90 = [...new Set(t.w.events.filter((e) => e.event === "beat").map((e) => e.fields.unreceivedOutcomes).filter(Boolean))];
    const read = again.ledger.getRun(s.runId);
    const state = read.known ? read.value?.state : null;
    const probe = again.ledger.closeUnreceivedRun({ runId: s.runId, runs: [], answeredAt: NOW + 60_000, receivedAt: NOW + 60_000, now: NOW + 60_000 }, { sender: s.from.sender });
    const free = slotFree(again.ledger);
    const start = nextStart(again.ledger, NOW + 60_000);
    console.log("관측값", JSON.stringify({ where, hits, d90, state, probe: probe.ok ? "closed" : probe.reason, free, start }));
    expect(await again.running.stop()).toBe(0);
    expect(d90).toContain("refused:run_sighted=1");
    expect(probe).toEqual({ ok: false, reason: "run_sighted" });
    expect([state, free, start]).toEqual(["unknown_running", false, "slot_busy"]);
  });
}

test("SQLite 페이지 상한: 첫 활동 줄에 쪽이 더 들어 가득 차도 같은 트랜잭션의 첫 양성 관측은 남고 재기동 뒤 D-90이 닫지 않는다", async () => {
  const w = arrange(2, timing);
  const l = ready(open(w.w.ledgerPath));
  // 장부가 쥔 연결을 잡아 그 연결의 페이지 상한을 정한다(상한은 연결마다라 다시 연 장부에는 없다).
  const proto = Database.prototype as unknown as { query: (this: Database, sql: string) => unknown };
  const original = proto.query;
  let db: Database | null = null;
  proto.query = function (this: Database, sql: string) {
    db ??= this;
    return original.call(this, sql);
  };
  try {
    l.getRun(id());
  } finally {
    proto.query = original;
  }
  const handle = db as Database | null;
  if (handle === null) throw new Error("장부 연결을 잡지 못함");
  const pages = () => (handle.query("PRAGMA page_count").get() as { page_count: number }).page_count;
  let target: Started | null = null;
  let cap = 0;
  let needed = 0;
  // 끝난 실행을 쌓다가, 다음 실행의 첫 활동 줄이 쪽을 더 써야 하는 때를 찾는다(SAVEPOINT 안에서 넣어 보고 되돌린다).
  for (let n = 1; n <= 200 && target === null; n += 1) {
    const s = startedWorker(l);
    const before = pages();
    handle.run("SAVEPOINT capacity_probe");
    handle.query("INSERT INTO run_activity VALUES (?, ?, ?, ?)").run(s.runId, WORKER_EXECUTOR, 1, NOW + 100);
    const after = pages();
    handle.run("ROLLBACK TO capacity_probe");
    handle.run("RELEASE capacity_probe");
    if (after > before) {
      target = s;
      cap = before;
      needed = after;
      break;
    }
    must(l.applyReceipt({ action: "receipt_accepted", runId: s.runId, instructionRequestId: s.requestId, instruction: "task_start", receiptId: id(), bodyDigest: digest(`accept:${n}`), now: NOW + 1 }, s.from));
    must(l.applyReceipt({ action: "receipt_stopped", runId: s.runId, receiptId: id(), exit: "failed", bodyDigest: digest(`stop:${n}`), now: NOW + 2 }, s.from));
    const finalize = id();
    must(l.recordFinalizeInstruction({ runId: s.runId, requestId: finalize, stopGeneration: 0, outcome: "failed", resultDigest: null, storedAt: NOW + 2, now: NOW + 3 }));
    must(l.applyReceipt({ action: "receipt_cleaned", runId: s.runId, receiptId: id(), instructionRequestId: finalize, bodyDigest: digest(`clean:${n}`), now: NOW + 4 }, s.from));
  }
  if (target === null) throw new Error("쪽이 더 드는 때를 찾지 못함");
  const job: Started = target;
  expect((handle.query(`PRAGMA max_page_count = ${cap}`).get() as { max_page_count: number }).max_page_count).toBe(cap);
  const positive = l.applyExecutorAnswer({ coverage: "full", runs: [{ run_id: job.runId, run_generation: 1, state: "running", last_receipt_id: null }], answeredAt: NOW + 9_999, now: NOW + 10_000 }, { sender: WORKER_EXECUTOR });
  const health = l.health();
  l.close();
  const saved = count(w.w.ledgerPath, `SELECT (SELECT count(*) FROM run_sightings WHERE run_id = '${job.runId}') AS sightings, (SELECT count(*) FROM run_activity WHERE run_id = '${job.runId}') AS activity`);
  const again = await reboot(w, NOW + 60_000);
  const read = again.ledger.getRun(job.runId);
  const state = read.known ? read.value?.state : null;
  const free = slotFree(again.ledger);
  const start = nextStart(again.ledger, NOW + 60_000);
  console.log("관측값", JSON.stringify({ cap, needed, positive: positive.ok ? "ok" : positive.reason, health, saved, state, free, start }));
  expect(await again.running.stop()).toBe(0);
  expect(positive).toMatchObject({ ok: true });
  expect(health).toEqual({ writable: false, reason: "full" });
  expect(saved).toEqual({ sightings: 1, activity: 0 });
  expect([state, free, start]).toEqual(["unknown_running", false, "slot_busy"]);
});

for (const reported of ["checking", "ready_result", "failed_stopped", "cleanup_pending"] as const) {
  test(`재기동 인사의 ${reported}도 활동 보고다: 첫 닫기 거절 뒤 그 인사보다 먼저 뜬 파드의 둘째 닫기를 거절해 main처럼 자리를 막는다`, async () => {
    const a = arrange(2, timing);
    const b = arrange(2, timing);
    b.w.settings = { ...b.w.settings, ledgerPath: a.w.ledgerPath };
    const seed = open(a.w.ledgerPath);
    const s = startedWorker(seed);
    must(seed.applyReceipt({ action: "receipt_accepted", runId: s.runId, instructionRequestId: s.requestId, instruction: "task_start", receiptId: id(), bodyDigest: digest("accepted"), now: NOW + 1 }, s.from));
    seed.close();
    const boot = async (h: Race, at: number, state: string) => {
      h.w.wall = at;
      const made = await h.w.boot();
      if (!made.ok) throw new Error("기동 실패");
      await h.w.time.flush();
      await h.greet(0, [{ run_id: s.runId, run_generation: 1, state: state as never, last_receipt_id: null }]);
      await h.greet(1, []);
      h.open();
      await h.w.time.advance(7000);
      expect(h.judged(5)).toMatchObject({ intakeMayOpen: true });
      return made.running;
    };
    type Running = Awaited<ReturnType<typeof boot>>;
    const ask = (h: Race, r: Running, name: "close-unconfirmed" | "release-hold", args: Record<string, string>) => outcomeOf(releaseHandler(name, r.admin, r.release)(args, h.w.time.monoNow() + 1000));
    const one = await boot(a, NOW + 50_000, "running");
    a.w.wall = NOW + 60_000;
    expect(ask(a, one, "close-unconfirmed", { runId: s.runId, fromState: "unknown_running", podName: "pod-a", podStartedAt: String(NOW + 45_000) })).toBe("reported_after_pod");
    expect(await one.stop()).toBe(0);
    const two = await boot(b, NOW + 65_000, reported);
    const ledger = b.w.opened!;
    const holds = ledger.peekHolds(5);
    const last = holds.known ? holds.value.runs.find((run) => run.runId === s.runId)?.lastReportedAt : undefined;
    b.w.wall = NOW + 75_000;
    const second = ask(b, two, "close-unconfirmed", { runId: s.runId, fromState: "unknown_running", podName: "pod-b", podStartedAt: String(NOW + 62_000) });
    const free = slotFree(ledger);
    const release = ask(b, two, "release-hold", { executorId: WORKER_EXECUTOR, runId: s.runId, runGeneration: "1", observation: "1", podName: "pod-b", podStartedAt: String(NOW + 62_000) });
    const start = nextStart(ledger, NOW + 75_000);
    console.log("관측값", JSON.stringify({ reported, last: last === undefined || last === null ? last : last - NOW, second, free, release, start }));
    expect(await two.stop()).toBe(0);
    expect(last).toBe(NOW + 65_000);
    expect([second, free, start]).toEqual(["reported_after_pod", false, "slot_busy"]);
  });
}

test("복원을 기다린 옛 연결의 인사는 감독이 받은 시각으로 활동을 적는다: 그 뒤에 뜬 새 파드로는 닫는다(main과 같이 closed → started)", async () => {
  const t = arrange(2, timing);
  const seed = open(t.w.ledgerPath);
  const s = startedWorker(seed);
  seed.close();
  t.w.wall = NOW + 50_000;
  const made = await t.w.boot();
  if (!made.ok) throw new Error("기동 실패");
  await t.w.time.flush();
  // 옛 연결의 running 인사를 +50,000에 받고 +53,000에 그 연결을 잃는다. 새 연결은 +55,000에 빈 인사를 보낸다. 복원은 +60,000에 풀린다.
  const old = await t.greet(0, [{ run_id: s.runId, run_generation: 1, state: "running", last_receipt_id: null }]);
  await t.greet(1, []);
  t.w.wall = NOW + 53_000;
  t.disconnect(old);
  t.w.wall = NOW + 55_000;
  await t.greet(0, []);
  t.w.wall = NOW + 60_000;
  t.open();
  await t.w.time.advance(7000);
  expect(t.judged(5)).toMatchObject({ intakeMayOpen: true });
  const ledger = t.w.opened!;
  const holds = ledger.peekHolds(8);
  const last = holds.known ? holds.value.runs.find((run) => run.runId === s.runId)?.lastReportedAt : undefined;
  t.w.wall = NOW + 70_000;
  const close = outcomeOf(
    releaseHandler("close-unconfirmed", made.running.admin, made.running.release)({ runId: s.runId, fromState: "unknown_running", podName: "replacement", podStartedAt: String(NOW + 55_000) }, t.w.time.monoNow() + 1000),
  );
  const free = slotFree(ledger);
  const start = nextStart(ledger, NOW + 70_000);
  console.log("관측값", JSON.stringify({ last: typeof last === "number" ? last - NOW : last, close, free, start }));
  expect(await made.running.stop()).toBe(0);
  expect(last).toBe(NOW + 50_000);
  expect([close, free, start]).toEqual(["closed", true, "started"]);
});
