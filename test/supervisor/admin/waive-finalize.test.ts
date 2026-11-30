// 감독 관리 통로의 판 10 몫: 명령 waive-finalize(닫힌 실행의 확정 멈춤, D-173 출구), 장부 거절 reported_after_pod·확정 멈춤의 거절 이름,
// holds v3의 lastReportedAt. 처리기는 실제 임시 장부에 붙인다. 파드 이름·ID·시각은 이 시험이 지어낸 값이다. 운영값이 아니다.
import { describe, expect, test } from "bun:test";
import type { Ledger, ReceiptInput } from "../../../src/ledger/index.ts";
import { exitFor, requestOf } from "../../../src/supervisor/admin/client.ts";
import { answerLine, createAdminHandlers } from "../../../src/supervisor/admin/commands.ts";
import { type AdminReply, encodeReply, encodeRequest, LEDGER_REFUSALS, parseReply, RELEASE_EXPECTED, RELEASE_SCHEMA } from "../../../src/supervisor/admin/protocol.ts";
import type { ReleaseNote, ReleasePorts } from "../../../src/supervisor/admin/release.ts";
import type { AdminSources } from "../../../src/supervisor/admin/status.ts";
import { digest, id, must, NOW, open, ready, startedWorker, tempPath, WORKER_EXECUTOR } from "../../ledger/helpers.ts";

const POD = "worker-diagnosis-2b3c-d4ef";
type Started = ReturnType<typeof startedWorker>;

function sourcesOf(ledger: Ledger, at: () => number): AdminSources {
  return {
    progress: () => ({ restored: true, alive: true, granted: false }),
    view: (cap) => ledger.peekStatus(cap, null),
    now: () => ({ state: "ok", at: at() }),
  };
}

function portsOf(ledger: Ledger) {
  const notes: ReleaseNote[] = [];
  const ports: ReleasePorts = {
    ledger: {
      closeRunByOperator: (input) => ledger.closeRunByOperator(input),
      abandonResult: (input) => ledger.abandonResult(input),
      releaseSlotHold: (input) => ledger.releaseSlotHold(input),
      waiveFinalize: (input) => ledger.waiveFinalize(input),
      peekHolds: (cap) => ledger.peekHolds(cap),
      peekRunState: (runId) => ledger.peekRunState(runId),
    },
    gate: () => "open",
    note: (fields) => notes.push(fields),
  };
  return { ports, notes };
}

function ask(sources: AdminSources, ports: ReleasePorts, request: Record<string, unknown>): AdminReply | null {
  const line = answerLine(JSON.stringify(request), createAdminHandlers(sources, null, ports), Number.MAX_SAFE_INTEGER);
  return parseReply(line.slice(0, -1));
}

const accepted = (s: Started, now: number): ReceiptInput => ({ action: "receipt_accepted", receiptId: id(), runId: s.runId, instructionRequestId: s.requestId, instruction: "task_start", bodyDigest: digest(`accepted:${s.runId}`), now });
const waiveCall = (runId: string, podStartedAt: number, checkedBy = "store_reset", executorId: string = WORKER_EXECUTOR) => ({ command: "waive-finalize", executorId, runId, checkedBy, podName: POD, podStartedAt: String(podStartedAt) });
const closeCall = (runId: string, podStartedAt: number) => ({ command: "close-unconfirmed", runId, fromState: "unknown_running", podName: POD, podStartedAt: String(podStartedAt) });

function lostRun(ledger: Ledger): Started {
  const s = startedWorker(ledger);
  must(ledger.applyReceipt(accepted(s, NOW), s.from));
  must(ledger.markLostFor({ executorId: WORKER_EXECUTOR, now: NOW + 1 }));
  return s;
}

describe("말의 꼴", () => {
  test("요청: argv 차례(executorId·runId·checkedBy·podName·podStartedAt)의 문자열 칸. 성공 답은 waived·released false이고, 진입점이 요청과 대조한다", () => {
    const runId = id();
    const call = requestOf(["waive-finalize", WORKER_EXECUTOR, runId, "store_reset", POD, "1800000070000"]);
    expect(call).toEqual({ command: "waive-finalize", fields: { executorId: WORKER_EXECUTOR, runId, checkedBy: "store_reset", podName: POD, podStartedAt: "1800000070000" } });
    expect(encodeRequest(call!)).toBe(`${JSON.stringify({ command: "waive-finalize", executorId: WORKER_EXECUTOR, runId, checkedBy: "store_reset", podName: POD, podStartedAt: "1800000070000" })}\n`);
    // 실행기 칸이 없는 옛 argv(넷)는 사용법이다(다른 칸으로 읽지 않는다).
    expect(requestOf(["waive-finalize", runId, "store_reset", POD, "1800000070000"])).toBeNull();
    expect(RELEASE_EXPECTED["waive-finalize"]).toEqual({ outcome: "waived", released: false });
    for (const slotFree of [true, false, null]) {
      const release = { outcome: "waived", runId, released: false, slotFree } as const;
      expect(parseReply(encodeReply({ kind: "release", release }).slice(0, -1))).toEqual({ kind: "release", release });
      expect(exitFor({ kind: "reply", reply: { kind: "release", release } }, call!)).toEqual({ code: 0, stdout: `${JSON.stringify({ schema: RELEASE_SCHEMA, ...release })}\n`, stderr: "" });
    }
    // 다른 실행·다른 outcome·released true면 적혔는지 모른다.
    for (const release of [
      { outcome: "waived", runId: id(), released: false, slotFree: true },
      { outcome: "closed", runId, released: true, slotFree: true },
      { outcome: "waived", runId, released: true, slotFree: true },
    ] as const) {
      expect(exitFor({ kind: "reply", reply: { kind: "release", release } }, call!), JSON.stringify(release)).toMatchObject({ code: 1, stdout: "", stderr: expect.stringContaining("write_unknown:mismatched") });
    }
    // 새 거절 이름은 장부의 이름 그대로 실린다.
    for (const refusal of ["reported_after_pod", "not_operator_closed", "waiver_exists", "finalize_not_due"] as const) {
      expect(LEDGER_REFUSALS).toContain(refusal);
      const line = encodeReply({ kind: "refused", reason: "ledger_refused", refusal });
      expect(parseReply(line.slice(0, -1))).toEqual({ kind: "refused", reason: "ledger_refused", refusal });
      expect(exitFor({ kind: "reply", reply: { kind: "refused", reason: "ledger_refused", refusal } }, call!)).toEqual({ code: 1, stdout: "", stderr: `olive admin: 감독이 요청을 거절했다(ledger_refused:${refusal})\n` });
    }
  });
});

describe("실제 장부", () => {
  test("waive-finalize: 관리자가 파드 교체로 닫은 실행의 확정을 멈추고(waived, released false), 같은 요청을 다시 부르면 waiver_exists다. 칸이 틀리면 장부를 부르지 않는다", () => {
    const ledger = ready(open(tempPath()));
    const s = lostRun(ledger);
    must(ledger.closeRunByOperator({ runId: s.runId, checkedBy: "pod_replaced", podName: POD, podStartedAt: NOW + 60_000, now: NOW + 60_000 }));
    const at = { t: NOW + 70_000 };
    const sources = sourcesOf(ledger, () => at.t);
    const { ports, notes } = portsOf(ledger);
    // 칸이 틀리면 malformed(장부를 부르지 않는다), 파드가 지금보다 늦으면 pod_started_later다.
    expect(ask(sources, ports, waiveCall(s.runId, NOW + 65_000, "pod_replaced"))).toEqual({ kind: "refused", reason: "malformed" });
    expect(ask(sources, ports, { ...waiveCall(s.runId, NOW + 65_000), extra: "x" })).toEqual({ kind: "refused", reason: "malformed" });
    expect(ask(sources, ports, waiveCall(s.runId, NOW + 80_000))).toEqual({ kind: "refused", reason: "pod_started_later" });
    // 닫은 시각 전의 파드는 장부가 거절한다.
    expect(ask(sources, ports, waiveCall(s.runId, NOW + 59_000))).toEqual({ kind: "refused", reason: "ledger_refused", refusal: "pod_started_too_early" });
    // 다른 실행기(꼴은 맞음)면 장부가 reference_mismatch로 거절하고 근거 줄은 없다. 꼴 밖의 실행기 이름은 장부를 부르지 않는다.
    expect(ask(sources, ports, waiveCall(s.runId, NOW + 65_000, "store_reset", "executor/reader/0/store-a"))).toEqual({ kind: "refused", reason: "ledger_refused", refusal: "reference_mismatch" });
    expect(ask(sources, ports, waiveCall(s.runId, NOW + 65_000, "store_reset", "not a ref"))).toEqual({ kind: "refused", reason: "malformed" });
    expect(ledger.finalizeWaiver(s.runId)).toEqual({ known: true, value: null });
    expect(ask(sources, ports, waiveCall(s.runId, NOW + 65_000))).toEqual({ kind: "release", release: { outcome: "waived", runId: s.runId, released: false, slotFree: true } });
    expect(ledger.finalizeWaiver(s.runId)).toMatchObject({ known: true, value: { executorId: WORKER_EXECUTOR, checkedBy: "store_reset", podStartedAt: NOW + 65_000, waivedAt: NOW + 70_000 } });
    expect(ask(sources, ports, waiveCall(s.runId, NOW + 65_000))).toEqual({ kind: "refused", reason: "ledger_refused", refusal: "waiver_exists" });
    expect(notes.map((n) => [n.command, n.result, n.reason])).toEqual([
      ["waive-finalize", "refused", "malformed"],
      ["waive-finalize", "refused", "malformed"],
      ["waive-finalize", "refused", "pod_started_later"],
      ["waive-finalize", "refused", "pod_started_too_early"],
      ["waive-finalize", "refused", "reference_mismatch"],
      ["waive-finalize", "refused", "malformed"],
      ["waive-finalize", "waived", null],
      ["waive-finalize", "refused", "waiver_exists"],
    ]);
    // 기록에는 파드 이름이 없다.
    expect(JSON.stringify(notes)).not.toContain(POD);
  });

  test("holds v3: 실행 줄에 마지막 활동 보고 시각을 싣고, 그 시각 전이나 같은 밀리초의 파드로 부른 close-unconfirmed는 ledger_refused:reported_after_pod다", () => {
    const ledger = ready(open(tempPath()));
    const s = lostRun(ledger);
    must(ledger.applyExecutorAnswer({ coverage: "full", runs: [{ run_id: s.runId, state: "unknown_running", run_generation: 1, last_receipt_id: null }] as never, answeredAt: NOW + 49_999, now: NOW + 50_000 }, { sender: WORKER_EXECUTOR }));
    const sources = sourcesOf(ledger, () => NOW + 60_000);
    const { ports, notes } = portsOf(ledger);
    const line = answerLine(JSON.stringify({ command: "holds" }), createAdminHandlers(sources, null, ports), Number.MAX_SAFE_INTEGER);
    expect(JSON.parse(line).holds).toMatchObject({ schema: "olive-holds/v3", runs: [{ runId: s.runId, state: "unknown_running", lastReportedAt: NOW + 50_000, next: "close_unconfirmed" }] });
    for (const pod of [NOW + 45_000, NOW + 50_000]) expect(ask(sources, ports, closeCall(s.runId, pod)), String(pod)).toEqual({ kind: "refused", reason: "ledger_refused", refusal: "reported_after_pod" });
    expect(ask(sources, ports, closeCall(s.runId, NOW + 50_001))).toEqual({ kind: "release", release: { outcome: "closed", runId: s.runId, released: true, slotFree: true } });
    expect(notes.map((n) => [n.result, n.reason])).toEqual([
      ["refused", "reported_after_pod"],
      ["refused", "reported_after_pod"],
      ["closed", null],
    ]);
  });
});
