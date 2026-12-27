// 연결기의 문: 토큰을 세지 못한 부름은 묻지 않고, 상한은 나란히 온 부름에도 지켜진다.
import { expect, test } from "bun:test";
import { createConnector, type Fetched } from "../../src/diagnosis/connector.ts";
import type { GradeClaim } from "../../src/diagnosis/grade.ts";
import { CAUSE_CALLS_MAX, LIMITS } from "../../src/diagnosis/limits.ts";
import { buildResult } from "../../src/diagnosis/memo.ts";
import { ModelStream } from "../../src/diagnosis/model-stream.ts";
import { MODEL_TOOLS } from "../../src/diagnosis/relay-routes.ts";
import type { QueryRecord, SharedState } from "../../src/diagnosis/shared.ts";

const body = (items: number, note = 900) => JSON.stringify({ ok: true, complete: true, truncated: null, continue: null, object: { kind: "PodList", items: Array.from({ length: items }, (_, at) => ({ name: `web-${at}`, note: "x".repeat(note) })) } });

function setup(over: Partial<SharedState> = {}, answer: () => string = () => body(1), status = 200) {
  let clock = 0;
  const state: SharedState = { message: 1, calls: Array.from({ length: 100 }, (_, at) => `t${at}`), used: 1_000, context: 1_000, closed: null, closesAt: 225_000, limits: LIMITS, ...over };
  const records: QueryRecord[] = [];
  const kept: GradeClaim[] = [];
  const asked: string[] = [];
  const lines: any[] = [];
  const connector = createConnector({
    ask: async (target): Promise<Fetched> => {
      asked.push(target);
      await Promise.resolve();
      const text = answer();
      return { ok: true, status, text, bytes: Buffer.byteLength(text) };
    },
    state: () => state,
    record: (entry) => records.push(entry),
    keep: (causes) => void kept.push(causes),
    write: (line) => lines.push(JSON.parse(line)),
    sleep: async (ms) => void (clock += ms),
    now: () => clock,
    countWaitMs: 5_000,
  });
  const call = (id: number, callId: unknown = `t${id}`, name = "kube_get", args: object = { path: "/api/v1/pods" }) =>
    connector.handle(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args, _meta: { "claudecode/toolUseId": callId } } }));
  return { connector, call, state, records, kept, asked, lines, text: (id: number) => lines.find((line) => line.id === id).result.content[0].text as string };
}

test("프로그램이 세지 못한 부름과 ID가 없는 부름은 중계에 묻지 않는다", async () => {
  const s = setup();
  await s.call(1, "모르는 부름");
  await s.connector.handle(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "kube_get", arguments: { path: "/api/v1/pods" } } }));
  expect([s.asked, s.records.map(({ outcome, code }) => [outcome, code])]).toEqual([[], [["refused", "usage_unknown"], ["refused", "usage_unknown"]]]);
});

test("닫는 시각부터는 상태에 닫혔다고 적히지 않았어도 묻지 않고, 그 직전까지는 묻는다", async () => {
  // 시계는 0에서 시작하고 세어진 부름은 시계를 움직이지 않는다.
  for (const [closesAt, closed, asked, code] of [[1, null, 1, null], [0, null, 0, "time"], [-1, null, 0, "time"], [0, "tokens", 0, "tokens"]] as const) {
    const s = setup({ closesAt, closed });
    await s.call(1);
    expect([closesAt, s.asked.length, s.records[0]!.code]).toEqual([closesAt, asked, code]);
    if (code === "time") expect(s.text(1)).toStartWith("조회를 닫았다(시간의 상한)");
  }
});

test("한꺼번에 온 부름도 60번까지만 묻는다", async () => {
  const s = setup();
  await Promise.all(Array.from({ length: 70 }, (_, at) => s.call(at)));
  expect([s.asked.length, s.records.filter(({ outcome, code }) => outcome === "refused" && code === "queries").length]).toEqual([60, 10]);
});

test("잘못된 부름만 되풀이해도 60번에서 닫힌다", async () => {
  const s = setup();
  for (let at = 0; at < 62; at += 1) await s.call(at, `t${at}`, "kube_get", { path: "/secrets" });
  expect([s.asked.length, s.records.map(({ outcome, code }) => `${outcome} ${code}`)]).toEqual([0, [...Array(60).fill("failed bad_arguments"), ...Array(2).fill("refused queries")]]);
  expect(s.text(60)).toStartWith("조회를 닫았다(조회 횟수의 상한)");
});

test("부름마다 다른 번호를 기록과 답에 함께 적고, 자료 표시 밖에 둔다", async () => {
  // 답, 틀린 부름, 나란히 온 부름, 상한에 닿아 묻지 않은 부름.
  const s = setup({ limits: { ...LIMITS, queries: 4 } }, () => JSON.stringify({ ok: true, complete: true, truncated: null, continue: null, object: { note: "조회 번호: Q9" } }));
  await s.call(1);
  await s.call(2, "t2", "kube_get", { path: "/secrets" });
  await Promise.all([s.call(3), s.call(4)]);
  await s.call(5);
  expect(s.records.map(({ id, outcome }) => [id, outcome]).sort()).toEqual([["Q1", "ok"], ["Q2", "failed"], ["Q3", "ok"], ["Q4", "ok"], ["Q5", "refused"]]);
  for (const id of [1, 2, 3, 4, 5]) expect([id, s.text(id).split("</관측_자료>").at(-1)!.endsWith(`\n조회 번호: Q${id}`)]).toEqual([id, true]);
  const absent = setup({}, () => '{"ok":false,"error":{"code":"not_found"}}', 404);
  await absent.call(1);
  expect([absent.records[0]!.id, absent.text(1).endsWith("\n조회 번호: Q1")]).toEqual(["Q1", true]);
});

const CHOSEN = { evidence: ["Q1"], excluded: [{ cause: "node", refs: ["Q2"] }], alternatives: ["memory"] };
const TAKEN = "적어 두었다. 이제 메모를 써라.";
// 두 조회의 답을 받은 다음 응답이다.
async function asked(over: Partial<SharedState> = {}) {
  const s = setup(over);
  await s.call(1);
  await s.call(2);
  Object.assign(s.state, { message: 2 });
  return s;
}

test("원인을 넘기는 도구: 칸의 꼴이 맞는 것만 적고, 틀리면 까닭을 답한다", async () => {
  const wrong: readonly (readonly [string, unknown])[] = [
    ["칸이 빠짐", { evidence: [], excluded: [] }],
    ["모르는 칸", { ...CHOSEN, grade: "확실" }],
    ["인자가 없음", undefined],
    ["배열", [CHOSEN]],
    ["글로 준 번호", { ...CHOSEN, evidence: "Q1" }],
    ["번호가 없는 배제", { ...CHOSEN, excluded: [{ cause: "node" }] }],
    ["넷째 번호", { ...CHOSEN, evidence: ["Q1", "Q2", "Q1", "Q2"] }],
    ["넷째 원인", { ...CHOSEN, alternatives: ["app", "load", "cpu", "image"] }],
  ];
  for (const [name, args] of wrong) {
    const s = await asked();
    await s.call(3, "t3", "note_causes", args as object);
    expect([name, s.kept, s.lines[2].result.isError, s.text(3).startsWith("꼴이 틀려 받지 않았다. ")]).toEqual([name, [], true, true]);
  }
  const s = await asked();
  await s.call(3, "t3", "note_causes", CHOSEN);
  expect([s.kept, s.lines[2].result.isError, s.text(3)]).toEqual([[CHOSEN], false, TAKEN]);
  // 조회가 아니다: 중계에 묻지 않고, 조회의 수와 번호와 기록에 들지 않는다.
  await s.call(4);
  expect([s.asked.length, s.records.map(({ id }) => id), s.text(4).includes("남은 조회 57번")]).toEqual([3, ["Q1", "Q2", "Q3"], true]);
});

test("원인을 넘기는 도구: 목록에 없는 원인은 그 항목만 빼고 한 번 알린다. 모델이 쓴 글은 어디에도 남지 않는다", async () => {
  // 가려야 했던 글들: 굵게 쓴 비밀번호, 이름과 값을 나눈 비밀번호, 로그의 문장.
  for (const text of ["**password:** hunterabc", "**password**: hunterabc", "password: |", "correct horse battery", "synthetic batch violet failed", "노드 문제", "Node", "constructor", "", "가".repeat(300), 7, null]) {
    const s = await asked();
    await s.call(3, "t3", "note_causes", { evidence: ["Q1"], excluded: [{ cause: text, refs: ["Q2"] }, ...CHOSEN.excluded], alternatives: [text, "memory"] });
    expect([text, s.kept, s.lines[2].result.isError]).toEqual([text, [CHOSEN], false]);
    expect(s.text(3)).toBe("적어 두었다. 2개는 뺐다: 목록에 없는 원인이거나, 이 부름 전에 답을 받은 조회의 번호가 아니다. 목록에 없는 원인은 메모의 추정이나 다음에 쓴다. 이제 메모를 써라.");
  }
});

test("원인을 넘기는 도구: 부르기 전에 답을 받은 조회의 번호만 인정한다", async () => {
  // 조회 0건에서 먼저 부르고 나서 조회한다.
  const early = setup();
  await early.call(1, "t1", "note_causes", { evidence: ["Q1"], excluded: [{ cause: "node", refs: ["Q1"] }], alternatives: ["app"] });
  await early.call(2);
  expect([early.records.map(({ id, outcome }) => [id, outcome]), early.kept]).toEqual([[["Q1", "ok"]], [{ evidence: [], excluded: [], alternatives: ["app"] }]]);
  expect(early.text(1)).toContain("2개는 뺐다");

  const s = await asked();
  // Q3은 아직 답을 받지 않은 조회다. 섞인 배제는 통째로 빠지고, 근거에서는 그 번호만 빠진다.
  await s.call(3, "t3", "note_causes", { evidence: ["Q1", "Q3", "1"], excluded: [{ cause: "node", refs: ["Q1", "Q3"] }, { cause: "cpu", refs: ["Q2"] }], alternatives: [] });
  // 같은 응답에서 나란히 부른 조회는 답이 먼저 나갔어도 모델이 보지 못했다.
  await s.call(4);
  await s.call(5, "t5", "note_causes", { ...CHOSEN, evidence: ["Q3"] });
  // 다음 응답에서는 본 것이다.
  Object.assign(s.state, { message: 3 });
  await s.call(6, "t6", "note_causes", { ...CHOSEN, evidence: ["Q3"] });
  expect(s.kept).toEqual([{ evidence: ["Q1"], excluded: [{ cause: "cpu", refs: ["Q2"] }], alternatives: [] }, { ...CHOSEN, evidence: [] }, { ...CHOSEN, evidence: ["Q3"] }]);
});

test("원인을 넘기는 도구: 조회를 더 할 자리가 있을 때만 고쳐 부르라고 하고, 정한 횟수 뒤에는 받지 않는다", async () => {
  const again = "고쳐서 다시 부르거나 그냥 메모를 써라.";
  const told = async (over: Partial<SharedState>, callId = "t1") => {
    const s = setup(over);
    await s.call(1, callId, "note_causes", {});
    return s.text(1).endsWith(again);
  };
  // 남은 몫: (200,000 - 3,000 - 4,000 - 133,000) / 3 - 20,000 = 0토큰.
  expect([await told({}), await told({ used: 133_000, context: 20_000 }), await told({ closed: "output" }), await told({ closesAt: 0 }), await told({}, "모르는 부름")]).toEqual([true, false, false, false, false]);

  const s = setup();
  for (let at = 1; at <= CAUSE_CALLS_MAX; at += 1) await s.call(at, `t${at}`, "note_causes", {});
  for (let at = 1; at <= 20; at += 1) await s.call(100 + at, "t1", "note_causes", CHOSEN);
  expect(s.lines.map(({ result }) => (result.content[0].text as string).endsWith(again))).toEqual([...Array(CAUSE_CALLS_MAX - 1).fill(true), ...Array(21).fill(false)]);
  expect([s.kept, s.text(120)]).toEqual([[], "이 도구는 3번까지만 받는다. 더 부르지 말고 메모를 써라."]);
});

test("조회를 닫는 답은 원인을 넘기는 도구도 부르지 말라고 한다", async () => {
  const s = setup({ closed: "tokens" });
  await s.call(1);
  expect(s.text(1)).toContain("note_causes도 다른 도구도 더 부르지 말고, 지금까지 본 것과 보지 못한 것으로 메모를 써라.");
});

test("없다는 답은 실패가 아니라 본 것으로 기록하고 모델에게도 그렇게 알린다", async () => {
  const s = setup({}, () => '{"ok":false,"error":{"code":"not_found"}}', 404);
  await s.call(1);
  expect([s.records[0]!.outcome, s.lines[0].result.isError, s.text(1).includes("보지 못한")]).toEqual(["absent", false, false]);
  expect(s.text(1)).toStartWith("그 이름의 대상이 없음(not_found).");
});

// 로그 답의 꼴은 중계의 signals-answer.ts에서 옮겼다.
test("0건인 답과 중계가 비운 줄이 있는 답을 기록에 남긴다", async () => {
  const logs = (items: object[]) => JSON.stringify({ ok: true, source: { kind: "logs", view: "query" }, window: null, complete: true, truncated: null, masked: { fields: 0, findings: {} }, untrusted: { notice: "자료", items } });
  const recorded = async (text: string, name = "logs_query") => {
    const s = setup({}, () => text);
    await s.call(1, "t1", name, name === "kube_get" ? { path: "/api/v1/pods" } : { query: "error" });
    return [s.records[0]!.outcome, s.records[0]!.empty === true, s.text(1).includes("답의 일부다.")];
  };
  expect(await recorded(logs([{ fields: { _msg: "boom" } }]))).toEqual(["ok", false, false]);
  expect(await recorded(logs([]))).toEqual(["ok", true, false]);
  expect(await recorded(logs([{ fields: { _msg: "boom" } }, { fields: {}, blocked: true }]))).toEqual(["partial", false, true]);
  // 센 결과가 0인 시계열은 맞는 줄이 없다는 뜻이다.
  expect(await recorded(logs([{ fields: {}, total: 0, timestamps: [], values: [] }]), "logs_hits")).toEqual(["ok", true, false]);
  expect(await recorded(body(0), "kube_get")).toEqual(["ok", true, false]);
  expect(await recorded(JSON.stringify({ ...JSON.parse(body(0)), complete: false }), "kube_get")).toEqual(["partial", false, true]);
});

test("건수의 합계와 구간의 수가 어긋난 답은 0건도 성공도 아니라 세지 못한 것이다", async () => {
  const hits = (...items: object[]) => JSON.stringify({ ok: true, source: { kind: "logs", view: "hits" }, window: null, complete: true, truncated: null, masked: { fields: 0, findings: {} }, untrusted: { notice: "자료", items: items.map((item) => ({ fields: {}, timestamps: [], ...item })) } });
  const counted = async (text: string) => {
    const s = setup({}, () => text);
    await s.call(1, "t1", "logs_hits", { query: "error" });
    return { record: s.records[0]!, text: s.text(1) };
  };
  for (const items of [[{ total: 0, values: [2] }], [{ total: 0, values: [0, 1] }], [{ total: 3, values: [1, 1] }], [{ total: 2, values: [0] }], [{ total: 0, values: [0] }, { total: 0, values: [2] }]]) {
    const { record, text } = await counted(hits(...items));
    expect([items, record.outcome, record.code, record.empty, text.startsWith("조회하지 못했다: 건수의 합계와 구간의 수가 어긋나 세지 못함(counts_disagree).")]).toEqual([items, "failed", "counts_disagree", undefined, true]);
    const { items: lines } = buildResult({ text: "요약: 끝", queries: [record], stop: null, complete: true, forbidden: [], limits: LIMITS });
    expect([JSON.stringify(lines).includes("0건"), lines.some((line) => line.text.includes("건수의 합계와 구간의 수가 어긋나 세지 못함 1번"))]).toEqual([false, true]);
  }
  for (const [items, empty] of [[[{ total: 0, values: [0, 0] }], true], [[{ total: 2, values: [0, 2] }], undefined], [[{ total: 0, values: [0] }, { total: 1, values: [1] }], undefined]] as const) {
    const { record } = await counted(hits(...items));
    expect([items, record.outcome, record.empty]).toEqual([items, "ok", empty]);
  }
});

test("거절과 큰 답의 글에 고칠 방법이 있고, 중계가 준 다른 글은 싣지 않는다", async () => {
  const refused = async (error: object, name: string, args: object) => {
    const s = setup({}, () => JSON.stringify({ ok: false, error }), 403);
    await s.call(1, "t1", name, args);
    return [s.records[0]!.code, s.text(1)] as const;
  };
  const [code, text] = await refused({ code: "forbidden", reason: "query_value", detail: "password=hunter2" }, "logs_query", { query: "x", limit: 200 });
  expect([code, text.startsWith("조회하지 못했다: 값의 꼴이나 범위가 틀린 조회(query_value). 받는 꼴은 "), text.includes("limit: 줄 수. 1~100"), text.includes("hunter2")]).toEqual(["query_value", true, true, false]);
  expect((await refused({ code: "forbidden", reason: "range_exceeded" }, "metrics_query_range", { query: "up" }))[1]).toContain("지금 받는 시각은 1969-12-30T00:00:00Z부터 1970-01-01T00:00:00Z까지다");
  const large = { code: "too_large", reason: "upstream_bytes" };
  expect((await refused(large, "logs_query", { query: "x" }))[1]).toContain("| fields _time, _msg");
  expect((await refused(large, "metrics_query", { query: "up" }))[1]).toContain("시계열을 줄여라");
  // pick은 중계의 답을 받은 뒤에 고르므로 중계의 상한에는 듣지 않는다.
  const kube = (await refused(large, "kube_get", { path: "/api/v1/pods" }))[1];
  expect([kube.includes("limit을 줄이"), kube.includes("pick으로 칸을 고르")]).toEqual([true, false]);
});

test("기록의 창은 모델이 물은 창이 아니라 중계가 실제로 조회한 창이다", async () => {
  const window = { start: "2026-01-02T02:00:00.000Z", end: "2026-01-02T03:00:00.000Z", stepSeconds: null };
  const row = { fields: { _time: "2026-01-02T02:59:00Z", _msg: "boom" } };
  const s = setup({}, () => JSON.stringify({ ok: true, source: { kind: "logs", view: "query" }, window, complete: false, truncated: { reason: "rows", shown: 1, received: 2 }, masked: { fields: 0, findings: {} }, untrusted: { notice: "자료", items: [row] } }));
  await s.call(1, "t1", "logs_query", { query: "error", start: "2026-01-02T01:59:59Z", end: "2026-01-02T03:00:03Z" });
  expect(s.records[0]).toMatchObject({ outcome: "partial", newest: true, window: { start: window.start, end: window.end } });
});

test("토큰: 답을 세 번 더 읽고 메모를 쓸 몫이 남는 크기까지만 준다", async () => {
  // 남은 몫 (200,000 - 3,000 - 4,000 - 103,000) / 3 - 20,000 = 10,000토큰 = 20,000바이트.
  const s = setup({ used: 103_000, context: 20_000 }, () => body(400, 100));
  await s.call(1);
  const bytes = Buffer.byteLength(s.text(1));
  expect([bytes > 15_000, bytes <= 20_000, s.records[0]!.outcome]).toEqual([true, true, "partial"]);
  // 같은 응답이 나란히 부른 다음 조회에는 앞 답의 몫이 이미 빠져 있다.
  await s.call(2);
  expect([s.asked.length, s.records[1]!.code]).toEqual([1, "tokens"]);
});

test("토큰: 답이 문맥에 쌓이는 실행에서 닫힌 뒤에 원인을 넘기고 메모를 써도 상한 안이다", async () => {
  // 답의 크기와 처음 문맥을 바꿔 가며, 닫히는 자리가 상한에 바짝 붙는 실행까지 본다.
  const runs = [1, 6, 20, 60].flatMap((items) => Array.from({ length: 12 }, (_, at) => [items, 6_000 + at * 500] as const));
  for (const [items, start] of runs) {
    const stream = new ModelStream(LIMITS);
    stream.push({ type: "system", subtype: "init", tools: MODEL_TOOLS });
    // 연결기는 스트림이 센 값을 그때마다 읽는다.
    const live = { get message() { return stream.message; }, get used() { return stream.used; }, get context() { return stream.context; }, get closed() { return stream.close; } };
    const s = setup({}, () => body(items));
    Object.defineProperties(s.state, Object.getOwnPropertyDescriptors(live));
    // 지시문과 질문. 뒤로는 모델의 출력과 도구의 답이 모두 다음 입력이 된다.
    let context = start;
    const respond = (output: number) => {
      stream.push({ type: "stream_event", event: { type: "message_start", message: { id: `m${stream.message}`, usage: { input_tokens: context } } } });
      return () => {
        stream.push({ type: "stream_event", event: { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: output } } });
        context += output;
      };
    };
    let id = 0;
    const tool = async (output: number, name?: string, args?: object) => {
      const end = respond(output);
      await s.call((id += 1), `t${id}`, name, args);
      end();
      context += Math.ceil(Buffer.byteLength(s.text(id)) / 2);
    };
    do await tool(400);
    while (!s.text(id).startsWith("조회를 닫았다"));
    expect([items, start, s.text(id).startsWith("조회를 닫았다(토큰의 상한)")]).toEqual([items, start, true]);
    await tool(600, "note_causes", CHOSEN);
    respond(1_200)();
    expect([items, start, s.kept.length, stream.halt, stream.used < LIMITS.tokens]).toEqual([items, start, 1, null, true]);
  }
});

test("프로그램이 닫았으면 까닭을 알리고 묻지 않는다. 도구 오류로는 내지 않는다", async () => {
  const s = setup({ closed: "time" });
  await s.call(1);
  expect([s.asked.length, s.lines[0].result.isError, s.text(1).startsWith("조회를 닫았다(시간의 상한)")]).toEqual([0, false, true]);
});

test("MCP: 모르는 도구와 메서드, 읽을 수 없는 줄은 규격의 오류로 답하고 알림에는 답하지 않는다", async () => {
  const s = setup();
  for (const line of ["{", '{"jsonrpc":"2.0","method":"notifications/initialized"}', '{"jsonrpc":"2.0","id":1,"method":"server/discover"}', '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"Bash","arguments":{}}}']) await s.connector.handle(line);
  expect(s.lines.map(({ id, error }) => [id, error.code])).toEqual([[null, -32700], [1, -32601], [2, -32602]]);
});

test("줄인 모드의 답은 pick으로 줄여도 뺀 수가 남고 기록에 그렇게 적힌다. 로그 원문의 거절은 건수로 세라고 알린다", async () => {
  const withheld = { texts: 1, fields: 4 };
  const object = { kind: "PodList", items: [{ metadata: { name: "web-0" }, status: { message: "[withheld]" } }] };
  const s = setup({}, () => JSON.stringify({ ok: true, complete: true, truncated: null, continue: null, withheld, object }));
  await s.call(1);
  await s.call(2, "t2", "kube_get", { path: "/api/v1/pods", pick: "metadata.name,status.message,status.unknown" });
  for (const id of [1, 2]) expect([id, s.text(id).includes(JSON.stringify({ withheld }).slice(1, -1)), s.text(id).includes("[withheld]"), s.records[id - 1]!.withheld]).toEqual([id, true, true, true]);
  const plain = setup();
  await plain.call(1);
  expect("withheld" in plain.records[0]!).toBe(false);

  const refused = setup({}, () => '{"ok":false,"error":{"code":"forbidden","reason":"log_text_withheld"}}', 403);
  await refused.call(1, "t1", "logs_query", { query: "error" });
  expect([refused.records[0]!.code, refused.text(1).startsWith("조회하지 못했다: 로그의 글은 보여 주지 않는 중계(log_text_withheld)."), refused.text(1).includes("logs_hits로 조건에 맞는 줄의 수를 세라")]).toEqual(["log_text_withheld", true, true]);
});
