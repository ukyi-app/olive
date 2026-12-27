// 확실인 기준과 줄마다의 예는 grade.md에서 읽어 그대로 돌린다. 여기에는 표 한 줄로 적을 수 없는 것만 둔다.
import { expect, test } from "bun:test";
import { createConnector } from "../../src/diagnosis/connector.ts";
import { CHECKS, type GradeClaim, type GradedQuery, type GradeReason, gradeOf, readClaim, type Receipt, receiptsFrom, RULES, type Span } from "../../src/diagnosis/grade.ts";
import { CONTINUITY_GAP_MS, LIMITS } from "../../src/diagnosis/limits.ts";
import { unseenFrom } from "../../src/diagnosis/memo.ts";
import type { QueryRecord } from "../../src/diagnosis/shared.ts";
import type { Success } from "../../src/observation/relay.ts";
import { buildSignalAnswer } from "../../src/observation/signals-answer.ts";
import { parseSignalRequest } from "../../src/observation/signals-request.ts";
import { redact } from "../../src/observation/redact.ts";
import { readText } from "../files.ts";

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
// 객체는 칸마다 덮고 나머지는 통째로 바꾼다.
const patched = (base: unknown, change: unknown): unknown =>
  isObject(base) && isObject(change) ? { ...base, ...Object.fromEntries(Object.entries(change).map(([key, value]) => [key, patched(base[key], value)])) } : change;

const doc = await readText("src/diagnosis/grade.md");
interface Input {
  readonly claim: unknown;
  readonly receipts: Readonly<Record<string, Json>>;
}
const BASE = JSON.parse(/^```json\n([\s\S]*?)\n```$/m.exec(doc)![1]!) as Input;
const run = ({ claim, receipts }: Input) => gradeOf(readClaim(claim), Object.entries(receipts).map(([id, receipt]) => ({ id, ...receipt }) as unknown as Receipt));
const changed = (change: Json) => run(patched(BASE, change) as Input);
const rowsOf = (from: string, to: string) =>
  doc
    .slice(doc.indexOf(from), doc.indexOf(to))
    .split("\n")
    .filter((line) => line.startsWith("| `"))
    .map((line) => line.split(" | ").map((cell) => cell.replace(/^\| |\s*\|$/g, "").replace(/^`(.*)`$/, "$1")));

const at = (minute: number, second = 0) => new Date(Date.UTC(2026, 0, 2, 3, minute, second)).toISOString();
const moment = (minute: number, second = 0): Span => ({ start: at(minute, second), end: at(minute, second) });
const claim = BASE.claim as GradeClaim;
const [pod, memory, node, log] = Object.entries(BASE.receipts).map(([id, receipt]) => ({ id, ...receipt }) as unknown as Receipt) as [Receipt, Receipt, Receipt, Receipt];
const receipts = [pod, memory, node, log];
const plausible = (...reasons: GradeReason[]) => ({ grade: "plausible" as const, reasons });
const unknown = (...reasons: GradeReason[]) => ({ grade: "unknown" as const, reasons });
const certain = { grade: "certain" as const, reasons: [] };

test("grade.md의 기준은 확실이다", () => {
  expect(run(BASE)).toEqual(certain);
});

test("grade.md의 규칙 표: 줄, 차례, 등급, 글이 코드와 같고, 줄마다의 예에서 그 줄 하나만 걸린다", () => {
  const names: Record<string, string> = { 모름: "unknown", 그럴듯: "plausible" };
  const table = rowsOf("## 규칙", "## 모델이 채우는 칸");
  expect(table.map(([reason, grade, when]) => [reason, names[grade!], when])).toEqual(RULES.map(({ reason, grade, when }) => [reason, grade, when]));
  expect(table.map(([reason, , , change]) => [reason, changed(JSON.parse(change!))] as unknown)).toEqual(table.map(([reason, grade]) => [reason, { grade: names[grade!], reasons: [reason] }]));
});

test("grade.md의 사실 표: 칸과 글이 코드와 같고, 근거나 배제에 댄 조회 어디에서든 예의 값이면 확실이 아니다", () => {
  const table = rowsOf("## 확인된 사실", "## 규칙");
  expect(table.map(([key, means]) => [key, means])).toEqual(Object.entries(CHECKS).map(([key, { means }]) => [key, means]));
  for (const [key, , bad] of table)
    for (const id of ["Q1", "Q2", "Q3"]) {
      const { grade, reasons } = run({ ...BASE, receipts: { ...BASE.receipts, [id]: { ...BASE.receipts[id], [key!]: JSON.parse(bad!) } } });
      expect([key, id, grade, reasons.includes("fact_missing")]).toEqual([key, id, "plausible", true]);
    }
});

// 칸의 이름을 적지 않는다. Checked에 칸이 늘면 CHECKS와 기준에 더해야 하고, 그 칸도 여기서 빠지고 비워진다.
test("뿌리: 확실인 영수증에서 어느 칸이든 빠지거나 모름이면 확실이 아니다", () => {
  const holes = (value: Json): Json[] =>
    Object.entries(value).flatMap(([key, inner]) => {
      const { [key]: _, ...without } = value;
      return [without, { ...value, [key]: null }, ...(isObject(inner) ? holes(inner).map((hole) => ({ ...value, [key]: hole })) : [])];
    });
  for (const [id, receipt] of Object.entries(BASE.receipts)) expect([id, Object.keys(receipt).sort()]).toEqual([id, ["answered", ...Object.keys(CHECKS)].sort()]);
  for (const id of ["Q1", "Q2", "Q3"]) {
    const broken = holes(BASE.receipts[id]!);
    expect(broken.length).toBeGreaterThanOrEqual(2 * Object.keys(BASE.receipts[id]!).length);
    expect(broken.filter((hole) => run({ ...BASE, receipts: { ...BASE.receipts, [id]: hole } }).grade === "certain")).toEqual([]);
  }
  // 대지 않은 조회도 답을 받았는지, 글을 뺐는지, 끝까지 봤는지는 알아야 한다.
  for (const key of ["answered", "fullText", "complete"]) for (const hole of [null, undefined, false]) expect([key, hole, changed({ receipts: { Q4: { [key]: hole } } }).grade]).toEqual([key, hole, "plausible"]);
});

test("근거의 수: 같은 조회나 같은 원본을 두 번 대도 하나다", () => {
  const graded = (evidence: readonly string[], ...more: readonly Receipt[]) => gradeOf({ ...claim, evidence }, [...receipts, ...more]);
  const event: Receipt = { ...pod, id: "Q5", source: { ...pod.source!, kind: "event" } };
  const copied: Receipt = { ...memory, id: "Q6", source: { ...memory.source!, origin: "kubernetes" } };
  expect(graded(["Q1", "Q1"])).toEqual(plausible("single_source"));
  // 다른 객체를 읽어도 종류가 같다.
  expect(graded(["Q1", "Q3"])).toEqual(plausible("single_source"));
  // 이벤트는 상태를 적은 쪽이 낸 것이다.
  expect(graded(["Q1", "Q5"], event)).toEqual(plausible("single_source"));
  // 객체의 상태를 옮긴 지표.
  expect(graded(["Q1", "Q6"], copied)).toEqual(plausible("single_source"));
  // 원본이 달라도 둘 다 지표다.
  expect(graded(["Q2", "Q6"], copied)).toEqual(plausible("single_source"));
  // 같은 사건을 옮긴 것일 수 있다.
  expect(graded(["Q5", "Q4"], event)).toEqual(plausible("single_source"));
  expect(graded(["Q1", "Q4"])).toEqual(certain);
  expect(graded(["Q5", "Q4", "Q2"], event)).toEqual(certain);
});

test("때: 정한 간격까지는 잇고, 넘거나 뒤집힌 것은 잇지 않는다", () => {
  const nodeAt = (span: Span) => gradeOf(claim, [pod, memory, { ...node, span }, log]);
  expect(CONTINUITY_GAP_MS).toBe(600_000);
  expect(nodeAt(moment(30))).toEqual(certain);
  expect(nodeAt(moment(30, 1))).toEqual(plausible("time_gap"));
  expect(nodeAt({ start: at(21), end: at(20) })).toEqual(plausible("fact_missing", "time_gap"));
  // 넓은 창 안에 든 조회 뒤에도 그 창의 끝에서 잇는다.
  expect(gradeOf(claim, [{ ...pod, span: moment(2) }, memory, node, log])).toEqual(certain);
});

test("때: 배제에 댄 조회는 두 근거 사이의 틈을 메우지 못하고, 근거끼리 이어지는 한 쌍이 있으면 된다", () => {
  const early = [{ ...pod, span: moment(0) }, { ...memory, span: moment(59) }, { ...node, span: moment(0) }] as const;
  const bridge: Receipt = { ...log, span: { start: at(0), end: at(59) } };
  const excluded = (...refs: string[]) => ({ ...claim, excluded: [{ cause: "노드의 메모리 부족", refs }] });
  expect(gradeOf(excluded("Q3"), [...early, bridge])).toEqual(plausible("time_gap"));
  expect(gradeOf(excluded("Q3", "Q4"), [...early, bridge])).toEqual(plausible("time_gap"));
  // 같은 조회를 근거로 대면 Q1과 Q4가 이어지는 쌍이다.
  expect(gradeOf({ ...excluded("Q3"), evidence: ["Q1", "Q2", "Q4"] }, [...early, bridge])).toEqual(certain);
});

test("칸 읽기: 정한 수까지 받고, 넘거나 빠지거나 모르는 칸이 있으면 통째로 거절한다", () => {
  // 글자는 코드 포인트로 센다.
  const [ref, cause] = ["Q".repeat(16), `가${"😀".repeat(199)}`];
  const full = { evidence: [ref, ref, ref], excluded: Array(3).fill({ cause, refs: [ref, ref, ref] }), alternatives: [cause, cause, cause] };
  expect(readClaim(full)).toEqual(full);
  expect(readClaim({ evidence: [], excluded: [], alternatives: [] })).toEqual({ evidence: [], excluded: [], alternatives: [] });
  for (const wrong of [
    { ...full, evidence: Array(4).fill("Q1") },
    { ...full, evidence: [`${ref}Q`] },
    { ...full, evidence: [1] },
    { ...full, excluded: Array(4).fill({ cause: "가", refs: [] }) },
    { ...full, excluded: [{ cause: "가", refs: Array(4).fill("Q1") }] },
    { ...full, excluded: [{ cause: `${cause}가`, refs: [] }] },
    { ...full, excluded: [{ cause: "가" }] },
    { ...full, alternatives: Array(4).fill("가") },
    { ...full, alternatives: [`${cause}가`] },
    { ...full, grade: "certain" },
    { evidence: [], excluded: [] },
    [],
    null,
    "확실",
  ])
    expect([JSON.stringify(wrong).slice(0, 80), readClaim(wrong)]).toEqual([JSON.stringify(wrong).slice(0, 80), null]);
});

test("칸 읽기: 글자나 숫자가 없는 원인은 배제로도 대안으로도 받지 않는다", () => {
  const blanks = [
    // 폭 없는 공백, 방향 제어, 이형 선택자, 줄 구분자, 색을 입히는 이스케이프.
    ...["", " ", "\u200b", "\u202e", "\ufe0f", "\u2028", " \u200b\n", "\u001b[31m"],
    // 유니코드에서 글자인데 보이지 않는 것: 한글 채움 넷과 이집트 상형문자의 빈칸 둘.
    ...["\u3164", "\u115f", "\u1160", "\uffa0", "\u{13441}", "\u{13442}"],
    // 빈칸으로 보이는 기호와 결합 글자: 점자 빈칸, 머리 없는 음표, 거란 문자의 채움.
    ...["\u2800", " \u2800\u3164 ", "\u{1d159}", "\u{16fe4}"],
    ...["?!", "…", "😀"],
  ];
  for (const blank of blanks) {
    const code = [blank, escape(blank)];
    expect([code, readClaim({ ...claim, excluded: [{ cause: blank, refs: ["Q3"] }] })]).toEqual([code, null]);
    expect([code, readClaim({ ...claim, alternatives: [blank] })]).toEqual([code, null]);
  }
  for (const cause of ["가", "137", "\u2800OOM"]) expect([cause, readClaim({ ...claim, alternatives: [cause] })]).toEqual([cause, { ...claim, alternatives: [cause] }]);
});

const record = (id: string, over: Partial<GradedQuery> = {}): GradedQuery => ({ id, family: "kube", target: "/api/v1/pods", window: null, outcome: "ok", code: null, next: null, cursor: null, ...over });
const FULL = { items: 1, span: moment(20), fullText: true } as const;
const LOG = { kind: "log", origin: "logs", object: "web/web-0" } as const;

test("조회 기록에서 종류를 자리로 가르고, 읽어 주는 리소스가 아니면 원본을 모른다", () => {
  const sourceOf = (target: string) => receiptsFrom([record("Q1", { target })])[0]!.source;
  expect(
    [
      "/api/v1/events",
      "/api/v1/namespaces/web/events [involvedObject.name=web-0]",
      "/apis/events.k8s.io/v1/namespaces/web/events/web-0.1",
      "/api/v1/namespaces/events/pods",
      "/api/v1/namespaces/events",
      "/apis/apps/v1/namespaces/web/deployments/events",
    ].map((target) => sourceOf(target)?.kind),
  ).toEqual(["event", "event", "event", "object_state", "object_state", "object_state"]);
  expect(sourceOf("/api/v1/namespaces/web/events [involvedObject.name=web-0]")).toEqual({ kind: "event", origin: "kubernetes", object: "/api/v1/namespaces/web/events" });
  // 잘못 부른 조회의 자리에는 도구의 이름이 남는다.
  for (const target of ["kube_get", "/api/v1/secrets", "/apis/x/v1/pods", ""]) expect([target, sourceOf(target)]).toEqual([target, null]);
});

test("빈 쪽은 끝까지 이어 읽어도 본 것이 아니다", () => {
  const queries = (items: number | undefined) => [
    record("Q1", { outcome: "partial", next: "c1", checked: { ...FULL, items } }),
    record("Q2", { cursor: "c1", empty: true, checked: { ...FULL, items: 0 } }),
    record("Q3", { family: "logs", target: "error", checked: { ...FULL, source: LOG } }),
    record("Q4", { target: "/api/v1/nodes/node-a", checked: FULL }),
  ];
  const pages: GradeClaim = { evidence: ["Q1", "Q3"], excluded: [{ cause: "노드의 메모리 부족", refs: ["Q4"] }], alternatives: [] };
  expect(gradeOf(pages, receiptsFrom(queries(1)))).toEqual(certain);
  expect(gradeOf(pages, receiptsFrom(queries(0)))).toEqual(plausible("fact_missing", "single_source"));
  expect(gradeOf(pages, receiptsFrom(queries(undefined)))).toEqual(plausible("fact_missing"));
  expect(gradeOf({ ...pages, evidence: ["Q1", "Q2"] }, receiptsFrom(queries(0)))).toEqual(unknown("evidence_unseen"));
});

test("이어 읽기가 온전한 답으로 끝나지 않으면 앞쪽은 모두 잘린 채이고, 메모도 같은 수를 센다", () => {
  const first = record("P1", { outcome: "partial", next: "c1", checked: FULL });
  const middle = record("P2", { outcome: "partial", cursor: "c1", next: "c2", checked: FULL });
  const cases: readonly (readonly [string, readonly GradedQuery[], number, readonly GradeReason[]])[] = [
    ["끝까지", [first, middle, record("P3", { cursor: "c2", checked: FULL })], 0, []],
    ["실패한 뒤 다시 물어 끝까지", [first, record("P2", { outcome: "failed", code: "no_answer", cursor: "c1" }), record("P3", { cursor: "c1", checked: FULL })], 0, ["query_failed"]],
    ["대상 없음", [first, record("P2", { outcome: "absent", code: "not_found", cursor: "c1", checked: FULL })], 1, ["answer_cut"]],
    ["실패", [first, record("P2", { outcome: "failed", code: "cursor_expired", cursor: "c1" })], 1, ["answer_cut", "query_failed"]],
    ["거절", [first, record("P2", { outcome: "refused", code: "queries", cursor: "c1" })], 1, ["answer_cut", "query_failed"]],
    ["둘째 쪽에서 멈춤", [first, middle], 2, ["answer_cut"]],
    ["둘째 쪽 다음이 대상 없음", [first, middle, record("P3", { outcome: "absent", code: "not_found", cursor: "c2", checked: FULL })], 2, ["answer_cut"]],
    ["커서가 없음", [record("P1", { outcome: "partial", checked: FULL })], 1, ["answer_cut"]],
  ];
  for (const [name, pages, cut, reasons] of cases) {
    const read = receiptsFrom(pages);
    expect([name, read.filter(({ answered, complete }) => answered && !complete).length]).toEqual([name, cut]);
    expect([name, unseenFrom(pages, false).filter((line) => line.includes("일부만"))]).toEqual([name, cut === 0 ? [] : [`조회 ${cut}번은 답의 일부만 봤다.`]]);
    expect([name, gradeOf(claim, [...receipts, ...read]).reasons]).toEqual([name, reasons]);
  }
});

test("원본과 읽은 구간을 확인하지 못한 지표는 지지에도 배제에도 확실을 만들지 못한다", () => {
  // 상수, 과거를 읽는 식, 하위 질의. 기록의 window는 계산한 시각이라 이 식들이 읽은 때가 아니다.
  for (const target of ["vector(1)", "m offset 1h30m", "m @ 1767320000", "max_over_time(m[1h:1m])", "up"]) {
    const asked = receiptsFrom([record("Q5", { family: "metrics", target, window: moment(20) })]);
    expect([target, asked]).toEqual([target, [{ id: "Q5", answered: true, items: null, span: null, source: null, fullText: null, complete: true }]]);
    const all = [...receipts, ...asked];
    expect([target, gradeOf({ ...claim, excluded: [{ cause: "노드의 메모리 부족", refs: ["Q5"] }] }, all)]).toEqual([target, plausible("fact_missing", "time_gap", "text_withheld")]);
    expect([target, gradeOf({ ...claim, evidence: ["Q1", "Q5"] }, all)]).toEqual([target, plausible("fact_missing", "single_source", "time_gap", "text_withheld")]);
  }
});

test("0건인 조회를 다른 근거와 함께 대도 확실이 아니다", () => {
  const nothing: Receipt = { ...pod, id: "Q0", items: 0, span: null };
  expect(gradeOf({ ...claim, evidence: ["Q1", "Q2", "Q0"] }, [...receipts, nothing])).toEqual(plausible("fact_missing"));
  expect(gradeOf({ ...claim, excluded: [{ cause: "노드의 메모리 부족", refs: ["Q3", "Q0"] }] }, [...receipts, nothing])).toEqual(plausible("fact_missing"));
});

// 중계의 답을 연결기에 지나게 해 얻은 기록으로 본다. 손으로 적은 기록은 실제로 빠지는 칸을 숨긴다.
async function recorded(calls: readonly (readonly [name: string, args: Json])[], answer: (target: string, index: number) => object): Promise<QueryRecord[]> {
  const records: QueryRecord[] = [];
  const connector = createConnector({
    ask: async (target) => {
      const text = JSON.stringify(answer(target, records.length));
      return { ok: true, status: 200, text, bytes: Buffer.byteLength(text) };
    },
    state: () => ({ message: 1, calls: ["t"], used: 1_000, context: 1_000, closed: null, closesAt: 0, limits: LIMITS }),
    record: (entry) => void records.push(entry),
    write: () => {},
    sleep: async () => {},
    now: () => 0,
    countWaitMs: 0,
  });
  for (const [name, args] of calls) await connector.handle(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args, _meta: { "claudecode/toolUseId": "t" } } }));
  return records;
}

async function connected(mode: Pick<Success, "withheld">): Promise<Receipt[]> {
  const observedAt = at(20);
  const state = {
    ok: true,
    source: { kind: "kubernetes", apiVersion: "v1", resource: "pods", namespace: "web", name: "web-0" },
    observedAt,
    complete: true,
    truncated: null,
    continue: null,
    masked: { fields: 0, findings: {} },
    ...mode,
    object: { kind: "Pod", status: { containerStatuses: [{ lastState: { terminated: { reason: "OOMKilled", exitCode: 137 } } }] } },
  } satisfies Success;
  const signals = (items: object[]) => ({ ok: true, observedAt, window: { start: at(0), end: at(20) }, ...mode, complete: true, truncated: null, untrusted: { notice: "자료", items } });
  const answers = [state, signals([{ fields: {}, total: 3, timestamps: [at(0)], values: [3] }]), signals([{ labels: { pod: "web-0" }, values: [[1, "2"]] }])];
  const records = await recorded(
    [
      ["kube_get", { path: "/api/v1/namespaces/web/pods/web-0" }],
      ["logs_hits", { query: "error" }],
      ["metrics_query_range", { query: "container_memory_working_set_bytes" }],
    ],
    (_, index) => answers[index]!,
  );
  return receiptsFrom(records.map((entry, index) => ({ ...entry, id: `Q${index + 1}` })));
}
const BEST: GradeClaim = { evidence: ["Q1", "Q2"], excluded: [{ cause: "노드의 메모리 부족", refs: ["Q3"] }], alternatives: [] };

test("지금 연결기의 기록만으로 그럴듯까지 가고, 글을 다 보여 주는 모드에서도 확실은 되지 않는다", async () => {
  for (const [mode, fullText] of [[{ withheld: { texts: 0, fields: 0 } }, false], [{}, null]] as const) {
    const real = await connected(mode);
    expect(real.map(({ answered, items, span, complete, ...rest }) => [answered, items, span, complete, rest.fullText])).toEqual(Array(3).fill([true, null, null, true, fullText]));
    expect(real.map(({ source }) => source?.kind)).toEqual(["object_state", undefined, undefined]);
    for (const id of ["Q1", "Q2", "Q3"]) expect([id, gradeOf({ evidence: [id], excluded: [], alternatives: [] }, real).grade]).toEqual([id, "plausible"]);
    expect(gradeOf(BEST, real)).toEqual(plausible("fact_missing", "single_source", "time_gap", "text_withheld"));
  }
});

test("창의 앞쪽에서 받은 로그 한 줄은 창이 지금까지 이어져도 지금 상태와 같은 때의 근거가 아니다", async () => {
  // 바깥 창은 02:20~03:20이고, 질의가 그 안을 02:25~02:30으로 좁힌다.
  const window = { start: at(-40), end: at(20) };
  const line = at(-33);
  const asked = async (lines: string) => {
    let times: string[] = [];
    const [query] = await recorded([["logs_query", { query: "_time:5m offset 50m error", ...window }]], (target) => {
      const parsed = parseSignalRequest({ method: "GET", target, rawHeaders: ["Host", "relay.test:8080"] }, "relay.test:8080", true, true, Date.parse(at(20)));
      if (parsed?.ok !== true) throw new Error("중계가 질의를 거절했다");
      const built = buildSignalAnswer(redact, parsed.request, { format: "lines", text: lines });
      if ("code" in built) throw new Error("중계가 답을 만들지 못했다");
      times = (built.untrusted.items as { fields: { _time: string } }[]).map(({ fields }) => fields._time).sort();
      return { ok: true, source: parsed.request.source, observedAt: at(20), window: parsed.request.window, ...built };
    });
    const span = times.length === 0 ? null : { start: times[0]!, end: times.at(-1)! };
    return { ...query!, id: "Q4", checked: { items: times.length, span, source: LOG, fullText: true } } satisfies GradedQuery;
  };
  const graded = (query: GradedQuery, over: Partial<GradeClaim>) => gradeOf({ ...claim, ...over }, [pod, memory, node, ...receiptsFrom([query])]);
  const found = await asked(`${JSON.stringify({ _time: line, _msg: "error", _stream: '{namespace="web",pod="web-0"}' })}\n`);
  expect([found.outcome, found.window, found.checked]).toEqual(["ok", window, { items: 1, span: { start: line, end: line }, source: LOG, fullText: true }]);
  expect(graded(found, { evidence: ["Q1", "Q4"] })).toEqual(plausible("time_gap"));
  // 연결기가 때를 주지 않아도 기록의 창을 대신 쓰지 않는다.
  expect(graded({ ...found, checked: { ...found.checked, span: undefined } }, { evidence: ["Q1", "Q4"] })).toEqual(plausible("fact_missing", "time_gap"));
  // 창으로 채우면 확실이 되어 버린다. 이 입력에서 등급을 가르는 것은 때 하나다.
  expect(graded({ ...found, checked: { ...found.checked, span: window } }, { evidence: ["Q1", "Q4"] })).toEqual(certain);
  // "그 창에 없었다"는 배제가 되지 못한다.
  const nothing = await asked("");
  expect([nothing.outcome, nothing.checked.items]).toEqual(["ok", 0]);
  expect(graded(nothing, { excluded: [{ cause: "앱의 오류", refs: ["Q4"] }] })).toEqual(plausible("fact_missing", "exclusion_unseen"));
});

test("줄인 모드의 답은 다른 칸을 모두 채워도 확실이 되지 않는다", async () => {
  const filled = (await connected({ withheld: { texts: 0, fields: 0 } })).map((receipt) => ({ ...receipt, items: 1, span: moment(20), source: receipt.source ?? LOG }));
  expect(gradeOf(BEST, filled)).toEqual(plausible("fact_missing", "text_withheld"));
});
