// 진단이 끝날 때마다 감독의 로그에 남는 한 줄(diagnosis_usage). 줄의 꼴은 운영에서 사람이 글자로 찾으므로 전체를 고정한다.
import { expect, test } from "bun:test";
import type { Result } from "../../../src/contract/v1/index.ts";
import { failureItem, type Usage, withUsage } from "../../../src/diagnosis/failure.ts";
import { logLine } from "../../../src/main/supervisor.ts";
import { scanText } from "../../../src/secret-scan/scan.ts";
import { diagnosisUsage } from "../../../src/supervisor/runtime/diagnosis-usage.ts";

const RUN = "0b7e6c1e-1f0a-4d53-9a53-7f1f5b8f0a11";
const DIAGNOSIS = "executor/diagnosis/0/store-a";
type Forward = Parameters<typeof diagnosisUsage>[0];
type Outcome = Parameters<typeof diagnosisUsage>[1];
const NEW = { outcome: "applied_without_ack", action: "report_result", id: RUN, delivery: "new", reason: "stop_generation_unknown" } as const satisfies Outcome;
const sent = (action: string, body: object, sender = DIAGNOSIS) => ({ kind: "forward", connection: 1, verified: { ok: true, action, header: { sender, action }, body: { run_id: RUN, ...body } } }) as unknown as Forward;
const line = (forward: Forward, outcome: Outcome = NEW): string | null => {
  const note = diagnosisUsage(forward, outcome);
  return note === null ? null : logLine("diagnosis_usage", note);
};
const PRIVATE = ["web-0이 왜 죽는지", "acct-a", "someone@example.com", "https://relay.example", "fake-diagnosis-token-Zq81"];
const MEMO: Result = { role: "diagnosis", outcome: "completed", summary: PRIVATE.join(" "), items: [{ kind: "finding", text: `관찰: ${PRIVATE.join(" ")}` }], refs: [] };
const USED: Usage = { used: 184_230, responses: 9, output: 4_120, queries: 12, stop: null };
const report = (result: Result, sender?: string) => sent("report_result", { result }, sender);
const stopped = (exit: string, sender?: string) => sent("receipt_stopped", { exit }, sender);
const HEAD = `olive supervisor: diagnosis_usage runId=${RUN}`;
const NOTHING = "used=unknown responses=unknown output=unknown queries=unknown";

test("줄에는 실행 ID와 수와 닫힌 이름만 있고, 결과의 글은 하나도 실리지 않는다", () => {
  const cases: readonly (readonly [string, Forward, string])[] = [
    ["센 진단", report(withUsage(MEMO, USED)), "used=184230 responses=9 output=4120 queries=12 stop=none"],
    ["상한에 멈춘 진단", report(withUsage(MEMO, { ...USED, stop: "tokens" })), "used=184230 responses=9 output=4120 queries=12 stop=tokens"],
    ["셀 수 없었던 진단", report(withUsage(MEMO, { used: null, responses: null, output: null, queries: 3, stop: "usage_unknown" })), "used=unknown responses=unknown output=unknown queries=3 stop=usage_unknown"],
    ["사용량을 싣지 않는 판의 진단", report(MEMO), `${NOTHING} stop=unknown`],
    ["모르는 꼴의 사용량", report({ ...MEMO, items: [...MEMO.items, { kind: "finding", text: `모델 실패: 사용량 ${PRIVATE[0]}` }] }), `${NOTHING} stop=unknown`],
    ["모델의 실패", report({ ...MEMO, items: [failureItem({ cause: "usage_limit_reached", opensAt: 1_900_000_000_000 })!] }), `${NOTHING} stop=usage_limit_reached`],
    ["실행기가 버린 결과", report({ ...MEMO, outcome: "failed", items: [] }), `${NOTHING} stop=unknown`],
    ["취소로 끊긴 실행", stopped("cancelled"), `${NOTHING} stop=cancelled`],
    ["기한으로 끊긴 실행", stopped("deadline"), `${NOTHING} stop=deadline`],
    ["결과 없이 실패한 실행", stopped("failed"), `${NOTHING} stop=failed`],
  ];
  for (const [name, forward, rest] of cases) {
    const written = line(forward);
    expect([name, written]).toEqual([name, `${HEAD} ${rest}`]);
    // 가려지면 관측 중계로 이 줄을 읽을 수 없다.
    expect([name, scanText(written!).verdict]).toEqual([name, "clean"]);
    for (const word of PRIVATE) expect([name, written!.includes(word)]).toEqual([name, false]);
  }
});

test("실행마다 한 줄이다: 다시 온 보고, 장부가 받지 않은 보고, 결과가 뒤따르는 종료 영수증, 다른 역할은 줄을 남기지 않는다", () => {
  const counted = report(withUsage(MEMO, USED));
  expect(line(counted, { ...NEW, delivery: "duplicate" })).toBeNull();
  expect(line(counted, { outcome: "ledger_refused", action: "report_result", id: RUN, reason: "ledger_unwritable" })).toBeNull();
  expect(line(counted, { outcome: "result_refused", id: RUN, runId: RUN, reason: "conflict" })).toBeNull();
  expect(line(stopped("completed"))).toBeNull();
  expect(line(sent("receipt_started", { started_at: 1 }))).toBeNull();
  for (const sender of ["executor/code_author/0/store-a", "executor/pr_review/0/store-a", "executor/isolated_reader/0/store-a", "executor/session/0/store-a"])
    for (const forward of [report(withUsage(MEMO, USED), sender), stopped("failed", sender)]) expect([sender, line(forward)]).toEqual([sender, null]);
});
