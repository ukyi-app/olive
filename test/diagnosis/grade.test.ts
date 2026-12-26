// 등급의 기대값은 grade.md의 표에서 손으로 정했다. 확실인 묶음 하나에서 한 가지씩만 어긋나게 해, 걸리는 줄이 그 하나인지 본다.
import { expect, test } from "bun:test";
import { createConnector } from "../../src/diagnosis/connector.ts";
import { CLAIM_LIMITS, CONTINUITY_GAP_MS, type GradeClaim, type GradeReason, gradeOf, readClaim, type Receipt, receiptsFrom, RULES } from "../../src/diagnosis/grade.ts";
import { LIMITS } from "../../src/diagnosis/limits.ts";
import { unseenFrom } from "../../src/diagnosis/memo.ts";
import type { QueryRecord } from "../../src/diagnosis/shared.ts";
import type { Success } from "../../src/observation/relay.ts";
import { readText } from "../files.ts";

const at = (minute: number, second = 0) => new Date(Date.UTC(2026, 0, 2, 3, minute, second)).toISOString();
const moment = (minute: number, second = 0) => ({ start: at(minute, second), end: at(minute, second) });

const pod: Receipt = { id: "Q1", kind: "object_state", origin: "kubernetes", span: moment(20), outcome: "seen", withheld: false };
const memory: Receipt = { id: "Q2", kind: "metric", origin: "metrics", span: { start: at(0), end: at(20) }, outcome: "seen", withheld: false };
const node: Receipt = { id: "Q3", kind: "object_state", origin: "kubernetes", span: moment(21), outcome: "seen", withheld: false };
const event: Receipt = { ...pod, id: "Q4", kind: "event" };
const errors: Receipt = { ...memory, id: "Q5", kind: "log", origin: "logs" };

const claim: GradeClaim = { evidence: ["Q1", "Q2"], excluded: [{ cause: "노드의 메모리 부족", refs: ["Q3"] }], alternatives: [] };
const receipts = [pod, memory, node];
const swap = (...changed: readonly Receipt[]) => receipts.map((receipt) => changed.find(({ id }) => id === receipt.id) ?? receipt);
const plausible = (...reasons: GradeReason[]) => ({ grade: "plausible" as const, reasons });
const unknown = (...reasons: GradeReason[]) => ({ grade: "unknown" as const, reasons });
const certain = { grade: "certain" as const, reasons: [] };

test("빠진 것이 없으면 확실이다", () => {
  expect(gradeOf(claim, receipts)).toEqual(certain);
});

const ROWS: readonly [GradeReason, ReturnType<typeof gradeOf>, GradeClaim | null, readonly Receipt[]][] = [
  ["claim_invalid", unknown("claim_invalid"), null, receipts],
  ["no_evidence", unknown("no_evidence"), { ...claim, evidence: [] }, receipts],
  ["ref_missing", unknown("ref_missing"), { ...claim, evidence: ["Q1", "Q2", "Q9"] }, receipts],
  ["evidence_unseen", unknown("evidence_unseen"), { ...claim, evidence: ["Q1"] }, swap({ ...pod, outcome: "nothing" })],
  ["single_source", plausible("single_source"), { ...claim, evidence: ["Q1"] }, receipts],
  ["time_gap", plausible("time_gap"), claim, swap({ ...memory, span: { start: at(0), end: at(5) } })],
  ["no_exclusion", plausible("no_exclusion"), { ...claim, excluded: [] }, receipts],
  ["exclusion_unseen", plausible("exclusion_unseen"), claim, swap({ ...node, outcome: "nothing" })],
  ["alternatives_left", plausible("alternatives_left"), { ...claim, alternatives: ["메모리 누수"] }, receipts],
  ["answer_cut", plausible("answer_cut"), claim, swap({ ...memory, outcome: "cut" })],
  ["text_withheld", plausible("text_withheld"), claim, swap({ ...pod, withheld: true })],
  ["query_failed", plausible("query_failed"), claim, [...receipts, { ...errors, outcome: "failed", span: null }]],
];

for (const [reason, expected, given, seen] of ROWS) {
  test(`규칙 ${reason}: 이 줄 하나만 걸린다`, () => {
    expect(gradeOf(given, seen)).toEqual(expected);
  });
}

test("grade.md의 표와 코드의 규칙이 줄, 차례, 등급까지 같고 줄마다 사례가 있다", async () => {
  const names: Record<string, string> = { 모름: "unknown", 그럴듯: "plausible" };
  const table = [...(await readText("src/diagnosis/grade.md")).matchAll(/^\| `(\w+)` \| (모름|그럴듯) \|/gm)].map((row) => [row[1]!, names[row[2]!]!]);
  expect(table).toEqual(RULES.map(({ reason, grade }) => [reason, grade]));
  expect(ROWS.map(([reason]) => reason)).toEqual(RULES.map(({ reason }) => reason));
});

test("근거의 수: 같은 조회나 같은 원본을 두 번 대도 하나다", () => {
  const graded = (evidence: readonly string[], ...more: readonly Receipt[]) => gradeOf({ ...claim, evidence }, [...receipts, ...more]);
  expect(graded(["Q1", "Q1"])).toEqual(plausible("single_source"));
  // 다른 객체를 읽어도 종류가 같다.
  expect(graded(["Q1", "Q3"])).toEqual(plausible("single_source"));
  // 이벤트는 상태를 적은 쪽이 낸 것이다.
  expect(graded(["Q1", "Q4"], event)).toEqual(plausible("single_source"));
  // 객체의 상태를 옮긴 지표.
  expect(graded(["Q1", "Q6"], { ...memory, id: "Q6", origin: "kubernetes" })).toEqual(plausible("single_source"));
  expect(graded(["Q1", "Q6"], { ...memory, id: "Q6", origin: null })).toEqual(plausible("single_source"));
  // 원본이 달라도 둘 다 지표다.
  expect(graded(["Q2", "Q6"], { ...memory, id: "Q6", origin: "kubernetes" })).toEqual(plausible("single_source"));
  // 같은 사건을 옮긴 것일 수 있다.
  expect(graded(["Q4", "Q5"], event, errors)).toEqual(plausible("single_source"));
  expect(graded(["Q1", "Q5"], errors)).toEqual(certain);
  expect(graded(["Q4", "Q5", "Q2"], event, errors)).toEqual(certain);
});

test("본 근거가 하나라도 있으면 모름은 아니고, 못 본 근거는 수에 넣지 않는다", () => {
  expect(gradeOf(claim, swap({ ...memory, outcome: "nothing" }))).toEqual(plausible("single_source"));
  expect(gradeOf(claim, swap({ ...memory, outcome: "failed" }))).toEqual(plausible("single_source", "query_failed"));
});

test("대지 않은 조회가 잘렸거나 글을 뺀 것이어도 확실이 아니다", () => {
  expect(gradeOf(claim, [...receipts, { ...errors, outcome: "cut" }])).toEqual(plausible("answer_cut"));
  expect(gradeOf(claim, [...receipts, { ...errors, withheld: true }])).toEqual(plausible("text_withheld"));
});

test("배제에 댄 참조도 실제 영수증이어야 하고, 원인마다 본 조회가 있어야 한다", () => {
  const excluded = (...refs: readonly (readonly string[])[]) => ({ ...claim, excluded: refs.map((one, index) => ({ cause: `다른 원인 ${index}`, refs: one })) });
  expect(gradeOf(excluded(["Q3"], ["Q9"]), receipts)).toEqual(unknown("ref_missing"));
  expect(gradeOf(excluded(["Q3"], []), receipts)).toEqual(plausible("exclusion_unseen"));
});

test("때: 정한 간격까지는 잇고, 넘거나 모르거나 뒤집힌 것은 잇지 않는다", () => {
  const nodeAt = (span: Receipt["span"]) => gradeOf(claim, swap({ ...node, span }));
  expect(CONTINUITY_GAP_MS).toBe(600_000);
  expect(nodeAt(moment(30))).toEqual(certain);
  expect(nodeAt(moment(30, 1))).toEqual(plausible("time_gap"));
  expect(nodeAt(null)).toEqual(plausible("time_gap"));
  expect(nodeAt({ start: "", end: "" })).toEqual(plausible("time_gap"));
  expect(nodeAt({ start: at(21), end: at(20) })).toEqual(plausible("time_gap"));
  // 넓은 창 안에 든 조회 뒤에도 그 창의 끝에서 잇는다.
  expect(gradeOf(claim, [{ ...pod, span: moment(2) }, memory, node])).toEqual(certain);
});

test("칸 읽기: 상한까지 받고, 넘거나 빠지거나 모르는 칸이 있으면 통째로 거절한다", () => {
  const { evidence, excluded, excludedRefs, alternatives, refChars, textChars } = CLAIM_LIMITS;
  const ref = "Q".repeat(refChars);
  // 글자는 코드 포인트로 센다.
  const cause = "😀".repeat(textChars);
  const full = { evidence: Array(evidence).fill(ref), excluded: Array(excluded).fill({ cause, refs: Array(excludedRefs).fill(ref) }), alternatives: Array(alternatives).fill(cause) };
  expect(readClaim(full)).toEqual(full);
  expect(readClaim({ evidence: [], excluded: [], alternatives: [] })).toEqual({ evidence: [], excluded: [], alternatives: [] });
  for (const wrong of [
    { ...full, evidence: Array(evidence + 1).fill("Q1") },
    { ...full, evidence: [`${ref}Q`] },
    { ...full, evidence: [1] },
    { ...full, excluded: Array(excluded + 1).fill({ cause: "가", refs: [] }) },
    { ...full, excluded: [{ cause: "가", refs: Array(excludedRefs + 1).fill("Q1") }] },
    { ...full, excluded: [{ cause: `${cause}가`, refs: [] }] },
    { ...full, excluded: [{ cause: " ", refs: ["Q1"] }] },
    { ...full, excluded: [{ cause: "가" }] },
    { ...full, alternatives: Array(alternatives + 1).fill("가") },
    { ...full, alternatives: [`${cause}가`] },
    { ...full, grade: "certain" },
    { evidence: [], excluded: [] },
    [],
    null,
    "확실",
  ])
    expect([JSON.stringify(wrong).slice(0, 80), readClaim(wrong)]).toEqual([JSON.stringify(wrong).slice(0, 80), null]);
});

const record = (id: string, over: Partial<QueryRecord> = {}) => ({ id, family: "kube" as const, target: "/api/v1/pods", window: null, outcome: "ok" as const, code: null, next: null, cursor: null, ...over });

test("조회 기록에서 종류를 자리로 가른다", () => {
  const kindOf = (target: string) => receiptsFrom([record("Q1", { target })])[0]!.kind;
  expect(
    [
      "/api/v1/events",
      "/api/v1/namespaces/web/events [involvedObject.name=web-0]",
      "/apis/events.k8s.io/v1/namespaces/web/events/web-0.1",
      "/api/v1/namespaces/events/pods",
      "/api/v1/namespaces/events",
      "/apis/apps/v1/namespaces/web/deployments/events",
    ].map(kindOf),
  ).toEqual(["event", "event", "event", "object_state", "object_state", "object_state"]);
});

test("조회 기록의 끝을 옮기고, 끝까지 이어 읽은 쪽은 메모와 똑같이 잘린 것으로 세지 않는다", () => {
  const queries = [
    record("Q1", { outcome: "partial", next: "c1" }),
    record("Q2", { cursor: "c1" }),
    record("Q3", { outcome: "partial", next: "c2" }),
    record("Q4", { outcome: "failed", code: "cursor_expired", cursor: "c2" }),
    record("Q5", { family: "logs", target: "error", outcome: "partial" }),
    record("Q6", { family: "logs", target: "panic", empty: true }),
    record("Q7", { outcome: "absent", code: "not_found" }),
    record("Q8", { family: "metrics", target: "up", outcome: "refused", code: "queries" }),
  ];
  const outcomes = receiptsFrom(queries).map(({ outcome }) => outcome);
  expect(outcomes).toEqual(["seen", "seen", "cut", "failed", "cut", "nothing", "nothing", "failed"]);
  expect(unseenFrom(queries, false)).toContain(`조회 ${outcomes.filter((outcome) => outcome === "cut").length}번은 답의 일부만 봤다.`);
});

// 중계의 답을 연결기에 지나게 해 얻은 기록으로 본다. 손으로 적은 기록은 실제로 빠지는 칸을 숨긴다.
test("줄인 모드의 영수증만으로 그럴듯까지 가고 확실은 되지 않는다", async () => {
  const withheld = { texts: 0, fields: 0 };
  const observedAt = at(20);
  const state = {
    ok: true,
    source: { kind: "kubernetes", apiVersion: "v1", resource: "pods", namespace: "web", name: "web-0" },
    observedAt,
    complete: true,
    truncated: null,
    continue: null,
    masked: { fields: 0, findings: {} },
    withheld,
    object: { kind: "Pod", status: { containerStatuses: [{ lastState: { terminated: { reason: "OOMKilled", exitCode: 137 } } }] } },
  } satisfies Success;
  const signals = (items: object[]) => ({ ok: true, observedAt, window: { start: at(0), end: at(20) }, withheld, complete: true, truncated: null, untrusted: { notice: "자료", items } });
  const answers = [state, signals([{ fields: {}, total: 3, timestamps: [at(0)], values: [3] }]), signals([{ labels: { pod: "web-0" }, values: [[1, "2"]] }])];
  const records: QueryRecord[] = [];
  const connector = createConnector({
    ask: async () => {
      const text = JSON.stringify(answers[records.length]);
      return { ok: true, status: 200, text, bytes: Buffer.byteLength(text) };
    },
    state: () => ({ message: 1, calls: ["t"], used: 1_000, context: 1_000, closed: null, closesAt: 0, limits: LIMITS }),
    record: (entry) => void records.push(entry),
    write: () => {},
    sleep: async () => {},
    now: () => 0,
    countWaitMs: 0,
  });
  for (const [name, args] of [
    ["kube_get", { path: "/api/v1/namespaces/web/pods/web-0" }],
    ["logs_hits", { query: "error" }],
    ["metrics_query_range", { query: "container_memory_working_set_bytes" }],
  ] as const)
    await connector.handle(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args, _meta: { "claudecode/toolUseId": "t" } } }));
  const real = receiptsFrom(records.map((entry, index) => ({ ...entry, id: `Q${index + 1}` })));
  expect(real.map(({ kind, outcome, withheld: hidden }) => [kind, outcome, hidden])).toEqual([["object_state", "seen", true], ["log", "seen", true], ["metric", "seen", true]]);

  for (const id of ["Q1", "Q2", "Q3"]) expect([id, gradeOf({ evidence: [id], excluded: [], alternatives: [] }, real).grade]).toEqual([id, "plausible"]);
  // 객체의 때가 기록에 없어 time_gap도 걸린다.
  const best: GradeClaim = { evidence: ["Q1", "Q2"], excluded: [{ cause: "노드의 메모리 부족", refs: ["Q3"] }], alternatives: [] };
  expect(gradeOf(best, real)).toEqual(plausible("time_gap", "text_withheld"));
  // 때를 채워도 글을 뺀 답이라는 것이 남는다.
  expect(gradeOf(best, real.map((receipt) => ({ ...receipt, span: receipt.span ?? moment(20) })))).toEqual(plausible("text_withheld"));
});
