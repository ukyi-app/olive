// 조립(boot.ts)에 이은 계정 실패 적기. 실제 장부와 실제 박자로, 끈 감독이 앞과 같은지와 적기가 실패해도 감독이 도는지를 본다.
// 본체의 신호가 닿는 길은 test/e2e/session-roundtrip.test.ts, 진단이 끝까지 가는 길은 test/e2e/diagnosis-roundtrip.test.ts가 본다.
import { expect, test } from "bun:test";
import { type Result, resultDigest } from "../../../src/contract/v1/index.ts";
import { failureItem } from "../../../src/diagnosis/failure.ts";
import { type ResultBackend, resultBody, storeResult } from "../../../src/supervisor/scheduler/result-store.ts";
import { digest, from, id, must, worker } from "../../ledger/helpers.ts";
import { WALL, world } from "../runtime/boot-world.ts";

const RESULT: Result = { role: "diagnosis", outcome: "failed", summary: "모델이 답하지 못했다", items: [failureItem({ cause: "subscription_auth_failed", opensAt: null })!], refs: [] };

// 뜬 감독의 장부에 실패를 실은 진단의 결과를 보고하고, 판정한 뒤까지 박자를 돌린다. fail은 그 지점의 장부 연산을 실패시킨다. lost면 보고를 받은 뒤
// 결과 파일을 읽지 못한다.
async function judged(accountRecord: boolean | undefined, fail: string | null = null, lost = false) {
  const w = world({ settings: accountRecord === undefined ? {} : { accountRecord } });
  let armed = false;
  let backend: ResultBackend | null = null;
  const { openLedger, createResultBackend } = w.deps;
  w.deps = {
    ...w.deps,
    openLedger: (path, options) => openLedger(path, { ...options, faults: { at: (point: string) => { if (armed && point === fail) throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" }); } } }),
    createResultBackend: (options) => {
      const made = createResultBackend(options);
      if (made.status !== "ok") return made;
      const kept = made.backend;
      backend = new Proxy(kept, { get: (target, name) => (name === "read" ? (key: string) => (armed && lost && key.startsWith("result/") ? { status: "absent" } : kept.read(key)) : Reflect.get(target, name)) });
      return { status: "ok", backend: backend as typeof kept };
    },
  };
  const booted = await w.boot();
  if (!booted.ok) throw new Error(`기동하지 못했다: ${booted.step} ${booted.reason}`);
  const beat = () => w.time.advance(w.settings.timing.beatEveryMs);
  for (let i = 0; i < 20 && !w.events.some((e) => e.event === "restore_step" && e.fields.step === 5); i += 1) await beat();
  const ledger = w.opened!;
  const owner = id();
  must(ledger.enqueueInput({ requestId: owner, source: "admin-dm", sourceRef: { ref: `inbox/${owner}`, expiresAt: WALL + 3_600_000 }, receivedAt: WALL }));
  const { run } = must(ledger.admitRun(worker({ inputRequestId: owner, now: WALL, deadlineAt: WALL + 600_000 })));
  const { runId } = run;
  const requestId = id();
  must(ledger.startRun({ runId, requestId, stopGeneration: 0, now: WALL }));
  must(ledger.applyReceipt({ action: "receipt_accepted", instruction: "task_start", receiptId: id(), runId, instructionRequestId: requestId, bodyDigest: digest("accepted"), now: WALL }, from(run)));
  must(ledger.applyReceipt({ action: "receipt_stopped", receiptId: id(), runId, exit: "completed", bodyDigest: digest("stopped"), now: WALL }, from(run)));
  const stored = storeResult(backend!, { runId, owner, digest: resultDigest(RESULT), body: resultBody(RESULT), now: WALL });
  if (stored.status !== "stored") throw new Error(stored.status);
  must(ledger.recordReport({ reportId: id(), action: "report_result", runId, bodyDigest: digest("report"), storedRef: stored.ref, resultDigest: resultDigest(RESULT), signal: null, now: WALL }, from(run)));
  // 보고 처리기가 보관한 뒤 부르는 자리다.
  w.captured.lines!.ports.results.onStored?.(runId, resultDigest(RESULT), RESULT);
  const at = w.events.length;
  armed = true;
  for (let i = 0; i < 3; i += 1) await beat();
  armed = false;
  const accounts = ledger.peekAccounts();
  const state = ledger.getRun(runId);
  const got = {
    names: w.events.slice(at).map((e) => e.event),
    notes: w.events.filter((e) => e.event === "account_record").map((e): Record<string, unknown> => ({ ...e.fields, runId: e.fields.runId === runId })),
    beats: w.events.slice(at).filter((e) => e.event === "beat").map((e) => e.fields),
    states: accounts.known ? accounts.value.states.map((row) => [row.account, row.block, row.failedAt]) : accounts,
    run: state.known && state.value !== null ? state.value.state : null,
    floor: w.captured.shared!.floor(),
    health: ledger.health(),
    alive: booted.running.admin.progress().alive,
    booting: w.trace.slice(0, w.trace.indexOf("log:beat")),
  };
  expect(await booted.running.stop()).toBe(0);
  return got;
}

test("끈 감독과 켠 감독은 기동의 차례, 박자, 실행의 확정, 시계의 하한이 같고, 다른 것은 계정 줄 하나와 기록 한 줄뿐이다", async () => {
  const [none, off, on] = [await judged(undefined), await judged(false), await judged(true)];
  expect(off).toEqual(none);
  expect([none.notes, none.states]).toEqual([[], []]);
  expect(none.run).toBe("ready_result");
  expect(on).toEqual({
    ...none,
    names: on.names,
    notes: [{ runId: true, source: "result", outcome: "recorded", cause: "subscription_auth_failed", reason: null }],
    states: [["acct-a", { state: "locked" }, WALL]],
  });
  expect(on.names.filter((name) => name !== "account_record")).toEqual(none.names);
});

test("계정 줄을 적다가 장부가 실패해도 결과는 확정되고 감독은 끝나지 않는다. 기록 한 줄만 남는다", async () => {
  const [plain, broken] = [await judged(undefined), await judged(true, "account_failure:before_commit")];
  expect(broken).toEqual({
    ...plain,
    names: broken.names,
    notes: [{ runId: true, source: "result", outcome: "failed", cause: "subscription_auth_failed", reason: "ledger_unwritable" }],
  });
  expect(broken.names.filter((name) => name !== "account_record")).toEqual(plain.names);
  expect([broken.health, broken.alive]).toEqual([{ writable: true }, true]);
});

test("보고를 받은 뒤 결과 파일이 사라져도 받을 때 쥔 판정으로 적힌다", async () => {
  const [kept, lost] = [await judged(true), await judged(true, null, true)];
  expect(kept.notes).toHaveLength(1);
  expect(lost).toEqual(kept);
});
