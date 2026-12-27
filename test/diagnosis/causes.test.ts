// 모델이 도구로 넘긴 원인이 메모의 끝에 붙는 규칙. 조회 기록이 받치지 않는 배제는 실리지 않고, 메모의 다른 줄은 넘기지 않은 메모와 글자까지 같다.
import { expect, test } from "bun:test";
import { parseResult } from "../../src/contract/v1/result.ts";
import { createConnector } from "../../src/diagnosis/connector.ts";
import type { GradeClaim } from "../../src/diagnosis/grade.ts";
import { LIMITS } from "../../src/diagnosis/limits.ts";
import { buildResult, finishedByModel, type MemoInput } from "../../src/diagnosis/memo.ts";
import type { QueryRecord } from "../../src/diagnosis/shared.ts";
import { RULES } from "../../src/supervisor/accounts/judge.ts";
import { releaseResult } from "../../src/supervisor/scheduler/result-release.ts";
import { resultBody } from "../../src/supervisor/scheduler/result-store.ts";
import * as plants from "../secret-scan/plants.ts";

const query = (id: string, over: Partial<QueryRecord> = {}): QueryRecord => ({ id, family: "kube", target: "/api/v1/pods", window: null, outcome: "ok", code: null, next: null, cursor: null, withheld: true, ...over });
const QUERIES = [
  query("Q1"),
  query("Q2", { target: "/api/v1/nodes/node-a" }),
  query("Q3", { family: "metrics", target: "up", outcome: "partial" }),
  query("Q4", { family: "logs", target: "error", empty: true }),
  query("Q5", { family: "logs", target: "panic", outcome: "failed", code: "no_answer" }),
  query("Q6", { family: "logs", target: "panic", outcome: "refused", code: "queries" }),
  query("Q7", { target: "/api/v1/namespaces/web/pods/none", outcome: "absent", code: "not_found" }),
];
const MEMO = "요약: 끝\n관찰: 재시작 7번\n추정: 메모리 상한이 낮다\n못 본 것: 앱의 로그\n다음: 상한을 본다";
const NOTICE = "못 본 것: 추정을 뒷받침하는 조회를 확인하지 못했다.";
const causes = (over: Partial<GradeClaim> = {}): GradeClaim => ({ evidence: ["Q1"], excluded: [], alternatives: [], ...over });
const build = (made: GradeClaim | null, over: Partial<MemoInput> = {}) => buildResult({ text: MEMO, causes: made, queries: QUERIES, stop: null, complete: true, forbidden: [], limits: LIMITS, ...over });
// 새 줄만. 나머지가 넘기지 않은 메모와 다르면 실패한다.
function added(made: Partial<GradeClaim>, over: Partial<MemoInput> = {}): string[] {
  const [plain, full] = [build(null, over), build(causes(made), over)];
  expect({ ...full, items: full.items.slice(0, plain.items.length) }).toEqual(plain);
  parseResult(full, "result");
  return full.items.slice(plain.items.length).map(({ text }) => text);
}

test("배제와 남은 원인은 한계 뒤에 붙고, 배제에는 확인한 자료의 종류가 붙는다", () => {
  const queries = [query("Q1"), query("Q2", { target: "/api/v1/nodes/node-a" }), query("Q3", { family: "metrics", target: "up" })];
  const result = build(causes({ evidence: ["Q1", "Q3"], excluded: [{ cause: "노드의 메모리 부족", refs: ["Q2"] }, { cause: "부하 증가", refs: ["Q3", "Q1"] }], alternatives: ["메모리 누수", "없음", "설정 변경"] }), { queries });
  expect(result).toEqual({
    role: "diagnosis",
    outcome: "completed",
    summary: "끝",
    items: [
      { kind: "finding", text: "관찰: 재시작 7번" },
      { kind: "question", text: "추정: 메모리 상한이 낮다" },
      { kind: "risk", text: "못 본 것: 앱의 로그" },
      { kind: "next_step", text: "다음: 상한을 본다" },
      { kind: "finding", text: "본 곳: Kubernetes 상태 /api/v1/pods; Kubernetes 상태 /api/v1/nodes/node-a; 지표 up" },
      { kind: "risk", text: "한계: 저장소 선언과는 대조하지 않았다. 로그와 메시지의 글은 보지 않았다. 로그: 조회하지 않았다." },
      { kind: "finding", text: "배제: 노드의 메모리 부족 (Kubernetes 상태로 확인)" },
      { kind: "finding", text: "배제: 부하 증가 (Kubernetes 상태, 지표로 확인)" },
      { kind: "question", text: "남은 원인: 메모리 누수" },
      { kind: "question", text: "남은 원인: 설정 변경" },
    ],
    refs: [],
  });
  expect(finishedByModel(result)).toBe(true);
  // 감독의 보관과 비밀 검사를 글자까지 그대로 지난다.
  expect(releaseResult(resultBody(parseResult(result, "result")))).toEqual({ status: "ok", result });
});

test("배제는 댄 번호가 모두 이 실행에서 답을 받았고 하나는 0건이 아닐 때만 실린다", () => {
  const cases: readonly (readonly [readonly string[], string | null])[] = [
    [["Q2"], "Kubernetes 상태"],
    [["Q2", "Q3"], "Kubernetes 상태, 지표"],
    // 0건인 조회는 확인한 자료로 세지 않는다.
    [["Q2", "Q4"], "Kubernetes 상태"],
    [[], null],
    [["Q9"], null],
    [["Q2", "Q9"], null],
    [["Q5"], null],
    [["Q2", "Q5"], null],
    [["Q6"], null],
    [["Q4"], null],
    [["Q7"], null],
  ];
  for (const [refs, seen] of cases) expect([refs, added({ excluded: [{ cause: "노드 과부하", refs }] })]).toEqual([refs, seen === null ? [] : [`배제: 노드 과부하 (${seen}로 확인)`]]);
  expect(added({ excluded: [{ cause: "없음", refs: ["Q2"] }] })).toEqual([]);
  // 번호가 겹치면 어느 조회인지 모른다.
  expect(added({ excluded: [{ cause: "노드 과부하", refs: ["Q2"] }] }, { queries: [...QUERIES, query("Q2", { outcome: "failed", code: "no_answer" })] })).toEqual([]);
});

test("추정을 뒷받침하는 조회가 없다는 알림: 근거가 비었거나, 댄 조회가 모두 없거나 실패했거나 0건일 때만 붙는다", () => {
  for (const [evidence, noticed] of [[[], true], [["Q9"], true], [["Q5", "Q6"], true], [["Q4"], true], [["Q1"], false], [["Q1", "Q9"], false], [["Q4", "Q3"], false]] as const)
    expect([evidence, added({ evidence })]).toEqual([evidence, noticed ? [NOTICE] : []]);
  // 배제의 번호만 틀렸다.
  expect(added({ excluded: [{ cause: "노드 과부하", refs: ["Q9"] }] })).toEqual([]);
  expect(added({ evidence: [] }, { text: "요약: 끝\n추정: 배포\n추정: 설정" })).toEqual(["못 본 것: 첫 추정을 뒷받침하는 조회를 확인하지 못했다."]);
  for (const text of ["요약: 모른다", "요약: 모른다\n추정: 없음", "이름표가 없는 글"]) expect([text, added({ evidence: [] }, { text })]).toEqual([text, []]);
});

// 중계의 답 하나를 실제 연결기에 넣어 남는 기록.
async function recorded(answer: object, args: object = { path: "/api/v1/namespaces/web/events" }, name = "kube_get"): Promise<QueryRecord> {
  const records: QueryRecord[] = [];
  const text = JSON.stringify({ ok: true, truncated: null, continue: null, withheld: { texts: 0, fields: 0 }, ...answer });
  const { handle } = createConnector({
    ask: async () => ({ ok: true, status: 200, text, bytes: Buffer.byteLength(text) }),
    state: () => ({ message: 1, calls: ["t1"], used: 0, context: 0, closed: null, closesAt: 1_000, limits: LIMITS }),
    record: (entry) => void records.push(entry),
    keep: () => {},
    write: () => {},
    sleep: async () => {},
    now: () => 0,
    countWaitMs: 0,
  });
  await handle(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args, _meta: { "claudecode/toolUseId": "t1" } } }));
  return records[0]!;
}

test("항목이 하나도 없는 쪽과 몇 줄인지 모르는 로그는 배제와 근거를 받치지 않고, 0건이라고 적지도 않는다", async () => {
  const list = (items: object[], more: object) => ({ object: { kind: "EventList", items }, ...more });
  const logs = (items: object[], more: object) => ({ source: { kind: "logs", view: "hits" }, window: null, masked: { fields: 0, findings: {} }, untrusted: { notice: "자료", items }, ...more });
  const more = { complete: false, continue: "c1" };
  const count = (total: number) => ({ fields: {}, total, timestamps: ["2026-01-02T03:20:00Z"], values: [total] });
  const cases: readonly (readonly [string, QueryRecord, boolean])[] = [
    ["빈 쪽", await recorded(list([], more)), false],
    ["건수가 모두 0인 쪽", await recorded(logs([count(0)], { complete: false, truncated: { reason: "bytes", shown: 0, received: 1 } }), { query: "error" }, "logs_hits"), false],
    ["항목이 있는 쪽", await recorded(list([{ reason: "BackOff" }], more)), true],
    // 건수라는 뜻이 없는 답은 본 것으로 친다.
    ["객체 하나", await recorded({ complete: true, object: { kind: "Pod" } }, { path: "/api/v1/namespaces/web/pods/web-0" }), true],
    ["센 줄 수", await recorded(logs([count(3)], { complete: true }), { query: "error" }, "logs_hits"), true],
    // 파이프가 있으면 항목이 줄이 아닐 수 있다.
    ["파이프가 있는 질의의 건수", await recorded(logs([count(1)], { complete: true }), { query: "error | stats count() n" }, "logs_hits"), false],
  ];
  for (const [name, record, backs] of cases) {
    const over = { queries: [record] };
    const lines = added({ excluded: [{ cause: "배포 실패", refs: ["Q1"] }] }, over);
    expect([name, lines.length, lines.includes(NOTICE), JSON.stringify(build(null, over)).includes("0건")]).toEqual([name, 1, !backs, false]);
  }
});

test("글을 준 답이 하나라도 있는 실행에서는 배제와 남은 원인을 싣지 않고, 정한 문장인 알림만 남긴다", async () => {
  const copied = "reconcile failed for synthetic batch violet";
  const made = { evidence: ["Q9"], excluded: [{ cause: copied, refs: ["Q1"] }], alternatives: [copied] };
  const all = [NOTICE, `배제: ${copied} (Kubernetes 상태로 확인)`, `남은 원인: ${copied}`];
  const text = await recorded({ complete: true, withheld: undefined, untrusted: { notice: "자료", items: [{ fields: { [copied]: "1" } }] } }, { query: "error" }, "logs_query");
  const cases: readonly (readonly [string, QueryRecord, readonly string[]])[] = [
    ["로그의 칸 이름", { ...text, id: "Q2" }, [NOTICE]],
    ["글을 준 객체", query("Q2", { withheld: undefined }), [NOTICE]],
    ["일부만 온 글", query("Q2", { withheld: undefined, outcome: "partial" }), [NOTICE]],
    // 답을 받지 않은 조회와 "대상 없음"에는 글이 없다.
    ["거절", query("Q2", { withheld: undefined, outcome: "failed", code: "log_text_withheld" }), all],
    ["대상 없음", query("Q2", { withheld: undefined, outcome: "absent", code: "not_found" }), all],
  ];
  for (const [name, record, expected] of cases) expect([name, ...added(made, { queries: [query("Q1"), record] })]).toEqual([name, ...expected]);
});

test("비밀: 원인 하나라도 걸리거나, 이어야 드러나거나, 메모와 이어져 드러나면 새 줄을 모두 뺀다", () => {
  const OWN = "OWN-not-a-real-credential-mQ7x2Vb9Lk4Tz8Rm";
  const [front, back] = [OWN.slice(-16, -8), OWN.slice(-8)];
  const [first, ...rest] = plants.GITHUB_TOKEN.match(/.{1,20}/g)!;
  const cases: readonly (readonly [string, readonly string[], readonly string[], string?])[] = [
    ["이메일", [`${plants.EMAIL} 의 요청`], []],
    ["이름과 값", [], ["password=hunterabc 탓"]],
    ["자격", [OWN], []],
    ["여러 원인에 나눈 비밀번호", ["password: |"], ["correct horse battery"]],
    ["남은 원인끼리 나눈 비밀번호", [], ["password: |", "correct horse battery"]],
    ["배제끼리 나눈 토큰", [first!, ...rest], []],
    ["자격: 배제와 남은 원인", [front], [back]],
    ["자격: 메모와 배제", [back], [], `요약: 끝\n다음: ${front}`],
    ["자격: 남은 원인과 메모", [], [front], `${back}`],
    ["메모의 끝에 이어진 비밀번호", ["correct horse battery"], [], "요약: 끝\n관찰: 하나\npassword: |"],
  ];
  for (const [name, excluded, alternatives, text = MEMO] of cases) {
    const over = { forbidden: [OWN], text };
    expect([name, added({ evidence: [], excluded: excluded.map((cause) => ({ cause, refs: ["Q2"] })), alternatives }, over)]).toEqual([name, []]);
  }
  // 멀쩡한 원인은 메모의 다른 줄에 가린 값이 있어도 실린다.
  expect(added({ alternatives: ["설정 변경"] }, { text: "요약: 끝\n관찰: 앱이 token=abcd1234efgh 로 붙는다" })).toEqual(["남은 원인: 설정 변경"]);
  // 메모의 글이 막히면 새 줄도 없다.
  expect(added({ evidence: [], alternatives: ["설정 변경"] }, { text: "요약: 끝\n추정: password: |\n  correct horse battery" })).toEqual([]);
});

test("메모의 글에 쓴 배제와 번호는 읽지 않는다: 어떤 꼴이든 넘기지 않은 메모와 같다", () => {
  for (const line of ["배제: 노드 과부하 [Q2]", "- **배제:** 노드 과부하 [Q4]", "- __배제__: 노드 과부하 [Q4]", "+ 배제: 노드 과부하 [Q4Q1, Q2]", "남은 원인: 누수", "근거: Q9"])
    expect([line, added({ alternatives: ["설정 변경"] }, { text: MEMO.replace("\n못 본 것", `\n${line}\n못 본 것`) })]).toEqual([line, ["남은 원인: 설정 변경"]]);
});

const LIMITED = { cause: "usage_limit_reached", ...RULES.usage_limit_reached, opensAt: null } as const;

test("새 줄은 남는 자리에만 알림, 배제, 남은 원인의 차례로 실린다", () => {
  const down = (["kube", "logs", "metrics"] as const).map((family, at) => query(`Q${at + 4}`, { family, target: "x", outcome: "failed", code: "no_answer" }));
  const queries = [query("Q1", { outcome: "partial", next: "c1" }), query("Q2"), query("Q3", { family: "logs", target: "error", empty: true }), ...down];
  const text = ["요약: 끝", ...[1, 2, 3, 4, 5].map((at) => `관찰: 관찰${at}`), "추정: 하나", "추정: 둘", "추정: 셋", "못 본 것: 하나", "못 본 것: 둘", "다음: 하나", "다음: 둘"].join("\n");
  const made = { evidence: [], excluded: [{ cause: "재시작 누락", refs: ["Q2"] }], alternatives: ["설정 변경"] };
  expect(added(made, { queries, text })).toEqual(["못 본 것: 첫 추정을 뒷받침하는 조회를 확인하지 못했다.", "배제: 재시작 누락 (Kubernetes 상태로 확인)"]);
  expect(added(made, { queries, text, stop: "time", failure: LIMITED, complete: false })).toEqual([]);
});

test("새 줄을 뺀 결과는 넘기지 않은 결과와 늘 같다(무작위)", () => {
  let seed = 20_261_228;
  // mulberry32. 실패한 입력을 다시 만들 수 있게 씨를 고정한다.
  const random = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  const upTo = (max: number) => Math.floor(random() * (max + 1));
  const pick = <T>(from: readonly T[]): T => from[upTo(from.length - 1)]!;
  const words = ["파드가", "다시", "시작했다.", "web-0", "상한", "OOMKilled", "03:20:00Z", "메모리", "7번", "[Q2]", "삭제하지", "않는다."];
  const text = (sizes = [1, 3, 8, 90]) => Array.from({ length: pick(sizes) }, () => pick(words)).join(" ");
  const label = (name: string) => pick([`${name}: `, `${name}: `, `${name}: `, `${name}\uFF1A `, `- **${name}:** `, `1. ${name}: `, `+ ${name}: `, `- __${name}__: `]);
  const block = () => [`${label(pick(["요약", "관찰", "추정", "못 본 것", "다음", "관찰", "추정", "다음", "배제", "남은 원인", "근거"]))}${text()}`, ...Array.from({ length: pick([0, 0, 1, 3]) }, () => pick(["", "- ", "  "]) + text())];
  const refs = () => Array.from({ length: upTo(3) }, () => `Q${1 + upTo(9)}`);
  const count = { carried: 0, crowded: 0, cut: 0 };
  for (let at = 0; at < 500; at += 1) {
    const queries = Array.from({ length: upTo(9) }, (_, id) =>
      query(`Q${id + 1}`, { family: pick(["kube", "logs", "metrics"] as const), target: `/api/v1/${"x".repeat(upTo(150))}`, ...pick([{}, {}, {}, { outcome: "partial" }, { empty: true }, { counted: true }, { outcome: "failed", code: "no_answer" }] as const) }),
    );
    const complete = random() < 0.7;
    const over = { text: Array.from({ length: pick([0, 3, 14, 30, 30]) }, block).flat().join("\n"), queries, complete, stop: pick([null, "time"] as const), failure: complete ? null : pick([null, LIMITED]) };
    const short = [1, 3, 6];
    const lines = added({ evidence: refs(), excluded: Array.from({ length: upTo(3) }, () => ({ cause: text(short), refs: refs() })), alternatives: Array.from({ length: upTo(3) }, () => text(short)) }, over);
    const plain = build(null, over);
    if (lines.length > 0) count.carried += 1;
    if (plain.items.length + lines.length === 20) count.crowded += 1;
    if (JSON.stringify(plain).includes("…(줄임)")) count.cut += 1;
  }
  // 새 줄이 실린 것, 자리가 모두 찬 것, 길이 때문에 잘린 것이 모두 있어야 견준 것이다.
  for (const [name, seen] of Object.entries(count)) expect([name, seen >= 30]).toEqual([name, true]);
}, 60_000);
