// 연결기의 문: 토큰을 세지 못한 부름은 묻지 않고, 상한은 나란히 온 부름에도 지켜진다.
import { expect, test } from "bun:test";
import { createConnector, type Fetched } from "../../src/diagnosis/connector.ts";
import { LIMITS } from "../../src/diagnosis/limits.ts";
import { buildResult } from "../../src/diagnosis/memo.ts";
import type { QueryRecord, SharedState } from "../../src/diagnosis/shared.ts";

const body = (items: number, note = 900) => JSON.stringify({ ok: true, complete: true, truncated: null, continue: null, object: { kind: "PodList", items: Array.from({ length: items }, (_, at) => ({ name: `web-${at}`, note: "x".repeat(note) })) } });

function setup(over: Partial<SharedState> = {}, answer: () => string = () => body(1), status = 200) {
  let clock = 0;
  const state: SharedState = { message: 1, calls: Array.from({ length: 100 }, (_, at) => `t${at}`), used: 1_000, context: 1_000, closed: null, closesAt: 225_000, limits: LIMITS, ...over };
  const records: QueryRecord[] = [];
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
    write: (line) => lines.push(JSON.parse(line)),
    sleep: async (ms) => void (clock += ms),
    now: () => clock,
    countWaitMs: 5_000,
  });
  const call = (id: number, callId: unknown = `t${id}`, name = "kube_get", args: object = { path: "/api/v1/pods" }) =>
    connector.handle(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args, _meta: { "claudecode/toolUseId": callId } } }));
  return { connector, call, records, asked, lines, text: (id: number) => lines.find((line) => line.id === id).result.content[0].text as string };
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

test("토큰: 답을 두 번 더 읽고 메모를 쓸 몫이 남는 크기까지만 준다", async () => {
  // 남은 몫 (200,000 - 3,000 - 137,000) / 2 - 20,000 = 10,000토큰 = 20,000바이트.
  const s = setup({ used: 137_000, context: 20_000 }, () => body(400, 100));
  await s.call(1);
  const bytes = Buffer.byteLength(s.text(1));
  expect([bytes > 15_000, bytes <= 20_000, s.records[0]!.outcome]).toEqual([true, true, "partial"]);
  // 같은 응답이 나란히 부른 다음 조회에는 앞 답의 몫이 이미 빠져 있다.
  await s.call(2);
  expect([s.asked.length, s.records[1]!.code]).toEqual([1, "tokens"]);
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

test("줄인 모드의 답은 pick으로 줄여도 뺀 수가 남고 기록에 그렇게 적힌다. 로그의 글을 넘기지 않는다는 답은 진짜 실패와 다른 글로 온다", async () => {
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
  expect([refused.records[0]!.code, refused.lines[0].result.isError]).toEqual(["log_text_withheld", false]);
  for (const part of ["로그의 글을 넘기지 않음(log_text_withheld)", "고장이 아니라", "다시 불러도 같다", "logs_hits로 조건에 맞는 줄의 수를 세라", "남은 조회"]) expect(refused.text(1), part).toContain(part);
  for (const part of ["조회하지 못했다", "보지 못한 것이다"]) expect([part, refused.text(1).includes(part)]).toEqual([part, false]);

  for (const [status, code] of [[504, "upstream_timeout"], [502, "upstream_failed"], [403, "forbidden"]] as const) {
    const failed = setup({}, () => JSON.stringify({ ok: false, error: { code } }), status);
    await failed.call(1, "t1", "logs_query", { query: "error" });
    expect([code, failed.records[0]!.code, failed.lines[0].result.isError, failed.text(1).startsWith("조회하지 못했다: "), failed.text(1).includes("이 자리는 보지 못한 것이다"), failed.text(1).includes("고장이 아니라")]).toEqual([code, code, true, true, true, false]);
  }
});
