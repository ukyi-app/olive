import { expect, test } from "bun:test";
import { roleUsageOf, withoutRoleUsage, withRoleUsage } from "../../../src/claude/role-usage.ts";
import { canonicalJson, limits, type Result } from "../../../src/contract/v1/index.ts";
import { parseResult } from "../../../src/contract/v1/result.ts";
import { logLine } from "../../../src/main/supervisor.ts";
import { scanText } from "../../../src/secret-scan/scan.ts";
import { roleUsage } from "../../../src/supervisor/runtime/role-usage.ts";
import { releaseResult } from "../../../src/supervisor/scheduler/result-release.ts";

const RUN = "0b7e6c1e-1f0a-4d53-9a53-7f1f5b8f0a11";
const NEW = { outcome: "applied_without_ack", action: "report_result", id: RUN, delivery: "new", reason: "stop_generation_unknown" } as const;
type Forward = Parameters<typeof roleUsage>[0];
type Outcome = Parameters<typeof roleUsage>[1];
const sent = (role: string, action: string, body: object) => ({
  connection: 1, verified: { ok: true, action, header: { sender: `executor/${role}/0/store-a`, action }, body: { run_id: RUN, ...body } },
}) as unknown as Forward;
const line = (forward: Forward, outcome: Outcome = NEW) => {
  const note = roleUsage(forward, outcome);
  return note === null ? null : logLine("role_usage", note);
};
const plain: Result = { role: "code_author", outcome: "failed", summary: "부탁과 저장소", items: [{ kind: "risk", text: "model: 역할 사용량: 1 2 3" }], refs: [] };
const counts = { used: 184230, responses: 9, output: 4120 };
const unknown = "used=unknown responses=unknown output=unknown";

test("작성과 리뷰의 실패에도 실행 ID와 역할과 수만 적고, 결과가 없거나 옛 판이면 모름이다", () => {
  for (const role of ["code_author", "pr_review"] as const) {
    const head = `olive supervisor: role_usage runId=${RUN} role=${role} `;
    const base = { ...plain, role };
    const report = (result: Result) => sent(role, "report_result", { result });
    const carried = withRoleUsage(base, counts);
    expect(parseResult(carried, "result")).toEqual(carried);
    expect(releaseResult(Buffer.from(canonicalJson(carried)))).toEqual({ status: "ok", result: carried });
    expect(withoutRoleUsage(carried)).toEqual(base);
    expect(line(report(carried))).toBe(head + "used=184230 responses=9 output=4120");
    expect(scanText(line(report(carried))!).verdict).toBe("clean");
    expect(line(report(withRoleUsage(base, { used: null, responses: 1, output: 0 })))).toBe(head + "used=unknown responses=1 output=0");
    expect(line(report(base))).toBe(head + unknown);
    for (const exit of ["cancelled", "deadline", "failed"]) expect(line(sent(role, "receipt_stopped", { exit }))).toBe(head + unknown);
    expect(line(sent(role, "receipt_stopped", { exit: "completed" }))).toBeNull();
    expect(line(report(carried), { ...NEW, delivery: "duplicate" })).toBeNull();
    expect(line(report(carried), { outcome: "result_refused", id: RUN, runId: RUN, reason: "conflict" })).toBeNull();
    expect(line(sent(role, "receipt_started", {}))).toBeNull();
  }
  for (const role of ["diagnosis", "isolated_reader", "session", "memory_curator"]) {
    expect(line(sent(role, "report_result", { result: withRoleUsage(plain, counts) }))).toBeNull();
    expect(line(sent(role, "receipt_stopped", { exit: "cancelled" }))).toBeNull();
  }
});

test("이름표가 겹치거나 수가 틀리면 한 칸도 로그에 옮기지 않고, 읽지 못한 항목도 숨긴다", () => {
  for (const fields of [["1 2 3", "1 2 3"], ["-1 2 3"], ["1 2 3 계정"], ["1 02 3"], ["1 2"], ["1.5 2 3"], ["1 2 9007199254740992"], ["경로"]]) {
    const result = { ...plain, items: [...plain.items, ...fields.map((text) => ({ kind: "finding" as const, text: "역할 사용량: " + text }))] };
    expect(line(sent("code_author", "report_result", { result }))).toBe(`olive supervisor: role_usage runId=${RUN} role=code_author ` + unknown);
    expect(withoutRoleUsage(result)).toEqual(plain);
  }
});

test("흐름에서 센 입력은 있을 때만 줄의 끝에 붙고, 모르면 모름이고, 본체에 주기 전에 함께 빠진다", () => {
  const head = `olive supervisor: role_usage runId=${RUN} role=code_author `;
  const seen = (usage: Parameters<typeof withRoleUsage>[1]) => {
    const carried = withRoleUsage(plain, usage);
    expect([parseResult(carried, "result"), withoutRoleUsage(carried), roleUsageOf(carried)]).toEqual([carried, plain, usage]);
    expect(releaseResult(Buffer.from(canonicalJson(carried)))).toEqual({ status: "ok", result: carried });
    return line(sent("code_author", "report_result", { result: carried }));
  };
  expect(seen({ used: 120, responses: 2, output: null, counted: 120 })).toBe(head + "used=120 responses=2 output=unknown counted=120");
  expect(seen({ ...counts, counted: null })).toBe(head + "used=184230 responses=9 output=4120 counted=unknown");
  const usage = { kind: "finding" as const, text: "역할 사용량: 1 2 3" };
  for (const texts of [["역할 입력 셈: 01"], ["역할 입력 셈: 1 2"], ["역할 입력 셈: 1", "역할 입력 셈: 1"], ["역할 입력 셈: 경로"]]) {
    const result = { ...plain, items: [...plain.items, usage, ...texts.map((text) => ({ kind: "finding" as const, text }))] };
    expect(line(sent("code_author", "report_result", { result }))).toBe(head + unknown);
    expect(withoutRoleUsage(result)).toEqual(plain);
  }
  // 앞의 세 수를 실은 항목은 센 수의 자리가 없어도 남는다.
  const full = { ...plain, items: Array(limits.RESULT_MAX_ITEMS - 1).fill(plain.items[0]) };
  expect(roleUsageOf(withRoleUsage(full, { ...counts, counted: 1 }))).toEqual(counts);
});

test("앞 글의 끝과 이어져 비밀로 읽히면 수를 버리고, 감독이 내주는 결과는 사용량이 없을 때와 같다", () => {
  for (const role of ["code_author", "pr_review"] as const) for (const end of ["--token", "--password", "DB_PASSWORD="]) {
    const base = { ...plain, role, items: [{ kind: "finding" as const, text: "도움말에 빠진 것: " + end }] };
    const carried = withRoleUsage(base, counts);
    expect([end, roleUsageOf(carried)]).toEqual([end, null]);
    expect(releaseResult(Buffer.from(canonicalJson(carried)))).toEqual({ status: "ok", result: base });
  }
});

test("사용량 때문에 결과 항목이나 바이트가 넘치면 본문을 그대로 둔다", () => {
  const item = { kind: "finding" as const, text: "가".repeat(350) };
  const full = { ...plain, role: "pr_review" as const, items: Array(limits.RESULT_MAX_ITEMS).fill(plain.items[0]) };
  expect(withRoleUsage(full, counts)).toBe(full);
  const large = { ...full, items: Array(15).fill(item) };
  const room = limits.RESULT_MAX_BYTES - Buffer.byteLength(canonicalJson(withRoleUsage(large, counts)));
  const exact = { ...large, summary: large.summary + "x".repeat(room) };
  const over = { ...exact, summary: exact.summary + "x" };
  expect(roleUsageOf(parseResult(withRoleUsage(exact, counts), "result"))).toEqual(counts);
  expect(withRoleUsage(over, counts)).toBe(over);
});
