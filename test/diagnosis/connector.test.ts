// 연결기의 문: 토큰을 세지 못한 부름은 묻지 않고, 상한은 나란히 온 부름에도 지켜진다.
import { expect, test } from "bun:test";
import { createConnector, type Fetched } from "../../src/diagnosis/connector.ts";
import { LIMITS } from "../../src/diagnosis/limits.ts";
import { phrasesOf } from "../../src/diagnosis/log-phrases.ts";
import { buildResult } from "../../src/diagnosis/memo.ts";
import type { QueryRecord, SharedState } from "../../src/diagnosis/shared.ts";
import { redact } from "../../src/observation/redact.ts";
import { buildSignalAnswer } from "../../src/observation/signals-answer.ts";
import { parseSignalRequest } from "../../src/observation/signals-request.ts";

const body = (items: number, note = 900) => JSON.stringify({ ok: true, complete: true, truncated: null, continue: null, object: { kind: "PodList", items: Array.from({ length: items }, (_, at) => ({ name: `web-${at}`, note: "x".repeat(note) })) } });

function setup(over: Partial<SharedState> = {}, answer: (target: string) => string | Promise<string> = () => body(1), status = 200) {
  let clock = 0;
  const state: SharedState = { message: 1, calls: Array.from({ length: 100 }, (_, at) => `t${at}`), used: 1_000, context: 1_000, closed: null, closesAt: 225_000, limits: LIMITS, ...over };
  const records: QueryRecord[] = [];
  const asked: string[] = [];
  const lines: any[] = [];
  const connector = createConnector({
    ask: async (target): Promise<Fetched> => {
      asked.push(target);
      await Promise.resolve();
      const text = await answer(target);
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
  return { connector, call, records, asked, lines, wait: (ms: number) => void (clock += ms), text: (id: number) => lines.find((line) => line.id === id).result.content[0].text as string };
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

const count = (total: number, more: object = {}) => JSON.stringify({ ok: true, source: { kind: "logs", view: "hits" }, window: { start: "2026-01-02T03:00:00.000Z", end: "2026-01-02T04:00:00.000Z", stepSeconds: 60 }, complete: true, truncated: null, untrusted: { notice: "자료", items: total === 0 ? [] : [{ fields: {}, total, timestamps: ["2026-01-02T03:04:00Z"], values: [total] }] }, ...more });
const PHRASES = phrasesOf("homelab-bot-migrate").length;

test("정한 구절: 중계에 보낸 요청마다 조회 하나로 세고, 상한에 닿으면 남은 구절을 묻지 않고 세지 못함으로 남긴다", async () => {
  const s = setup({ limits: { ...LIMITS, queries: 5 + PHRASES } }, () => count(2));
  await s.call(1, "t1", "log_phrases", { app: "homelab-bot-migrate" });
  expect([s.asked.length, s.records[0]!.outcome, s.records[0]!.asks, s.records[0]!.phrases]).toEqual([1 + PHRASES, "ok", 1 + PHRASES, { app: "homelab-bot-migrate", found: PHRASES, zero: 0, unseen: [] }]);
  expect(s.text(1)).toEndWith(`남은 조회 4번, 남은 시간 225초.`);
  await s.call(2, "t2", "log_phrases", { app: "homelab-bot-migrate" });
  expect([s.asked.length, s.records[1]!.outcome, s.records[1]!.asks]).toEqual([5 + PHRASES, "partial", 4]);
  expect(s.records[1]!.phrases!.unseen).toEqual([{ name: "migrations_failed_auth", code: "not_asked" }]);
  expect(s.text(2)).toContain("세지 못함 migrations_failed_auth(");
  await s.call(3, "t3", "log_phrases", { app: "homelab-bot-migrate" });
  expect([s.asked.length, s.records[2]!.outcome, s.records[2]!.code]).toEqual([5 + PHRASES, "refused", "queries"]);
});

test("정한 구절: 저장소가 느리면 정한 시간까지만 묻고, 센 구절의 수는 남긴다", async () => {
  let s: ReturnType<typeof setup>;
  s = setup({}, () => (s.wait(7_000), count(1)));
  await s.call(1, "t1", "log_phrases", { app: "homelab-bot-migrate" });
  expect([s.asked.length, s.records[0]!.phrases]).toEqual([3, { app: "homelab-bot-migrate", found: 2, zero: 0, unseen: ["migrations_failed_lock", "migrations_failed_auth"].map((name) => ({ name, code: "not_asked" })) }]);
});

test("정한 구절: 끝까지 세지 않은 답과 앞뒤가 어긋난 답의 0은 0건이 되지 않는다", async () => {
  const bad: readonly (readonly [string, string])[] = [
    [count(0, { complete: false, truncated: { reason: "series" } }), "count_partial"],
    [count(0, { untrusted: { notice: "자료", items: [{ fields: {}, total: 0, timestamps: ["2026-01-02T03:04:00Z"], values: [2] }] } }), "counts_disagree"],
    [count(0, { untrusted: { notice: "자료", items: [{ fields: {} }] } }), "answer_unreadable"],
    [count(0, { untrusted: null }), "answer_unreadable"],
    [count(0, { window: null }), "answer_unreadable"],
    ["", "answer_unreadable"],
    // 다른 길의 답도 빈 배열이면 0으로 읽힌다.
    [count(0, { source: { kind: "logs", view: "query" } }), "answer_unreadable"],
    [count(0, { source: { kind: "metrics", view: "hits" } }), "answer_unreadable"],
    [count(0, { source: null }), "answer_unreadable"],
    [count(0, { truncated: { reason: "series", shown: 0, received: 1 } }), "count_partial"],
  ];
  for (const [text, code] of bad) {
    let at = 0;
    const s = setup({}, () => (at++ === 0 ? count(5) : text));
    await s.call(1, "t1", "log_phrases", { app: "homelab-bot-migrate" });
    expect([text, s.records[0]!.phrases!.zero, [...new Set(s.records[0]!.phrases!.unseen.map((one) => one.code))]]).toEqual([text, 0, [code]]);
  }
  let at = 0;
  const empty = setup({}, () => count(at++ === 0 ? 5 : 0));
  await empty.call(1, "t1", "log_phrases", { app: "homelab-bot-migrate" });
  expect(empty.records[0]!.phrases).toEqual({ app: "homelab-bot-migrate", found: 0, zero: PHRASES, unseen: [] });
});

test("정한 구절: 앱마다의 라벨과 _msg로만 묻는다", async () => {
  // 표에서 가져오지 않고 따로 적은 값이다: 표가 틀리면 여기서 갈린다.
  const labels = { "homelab-bot": '{namespace="app-homelab-bot",container="app"}', "homelab-bot-migrate": '{namespace="app-homelab-bot",container="migrate"}', "olive-supervisor": '{namespace="olive-control",container="supervisor"}' } as const;
  for (const app of ["homelab-bot", "homelab-bot-migrate", "olive-supervisor"] as const) {
    const s = setup({}, () => count(1));
    await s.call(1, "t1", "log_phrases", { app });
    const [whole, ...rest] = s.asked.map((target) => new URLSearchParams(target.split("?")[1]).get("query")!);
    expect([app, whole, rest.length]).toEqual([app, labels[app], phrasesOf(app).length]);
    for (const query of rest) expect([query, query.startsWith(`${labels[app]} _msg:~\`^`), query.indexOf("`", labels[app].length + 8)]).toEqual([query, true, query.length - 1]);
  }
});

// 진짜 중계의 검사와 답 짓기. 시계는 요청마다 100ms씩 가고, 저장소에는 at의 한 줄만 있다.
function movingRelay(start: number, at: number, line: string) {
  const authority = "127.0.0.1:8080";
  let now = start - 100;
  return (target: string): string => {
    now += 100;
    const parsed = parseSignalRequest({ method: "GET", target, rawHeaders: ["Host", authority, "Accept", "application/json"] }, authority, true, false, now);
    if (!parsed?.ok) throw new Error(JSON.stringify(parsed));
    const { request } = parsed;
    const pattern = /_msg:~`(.*)`$/.exec(new URLSearchParams(request.upstreamPath.split("?")[1]).get("query")!)?.[1] ?? "";
    const found = at >= Date.parse(request.window.start) && at < Date.parse(request.window.end) && new RegExp(pattern).test(line);
    const built = buildSignalAnswer(redact, request, { format: "json", value: { hits: found ? [{ fields: {}, timestamps: [new Date(at).toISOString()], values: [1], total: 1 }] : [] } });
    if ("code" in built) throw new Error(built.code);
    return JSON.stringify({ ok: true, source: request.source, observedAt: new Date(now).toISOString(), window: request.window, ...built });
  };
}

test("정한 구절: 중계가 창을 옮겨 첫 조회와 다른 창을 셌으면 0줄이든 한 줄이든 세지 못함이고, 안쪽 창은 그대로 센다", async () => {
  const now = Date.parse("2026-01-04T00:00:00Z");
  const ask = async (window: { start: string; end: string }, at: string) => {
    const time = Date.parse(at);
    const s = setup({ closesAt: now + 225_000 }, movingRelay(now, time, JSON.stringify({ time: at, event: "config_invalid", problems: [] })));
    s.wait(now);
    await s.call(1, "t1", "log_phrases", { app: "homelab-bot-migrate", ...window });
    const { items } = buildResult({ text: "요약: 끝", queries: s.records, stop: null, complete: true, forbidden: [], limits: LIMITS });
    return { answer: s.text(1), tally: s.records[0]!.phrases!, memo: items.map(({ text }) => text).join("\n") };
  };
  // 48시간 하한에 닿은 창. 첫 줄은 첫 조회의 창에만 있고, 둘째 줄은 옮겨 간 창에도 있다.
  for (const at of ["2026-01-02T00:00:00.050Z", "2026-01-02T00:00:30.000Z"]) {
    const { answer, tally, memo } = await ask({ start: "2026-01-02T00:00:00Z", end: "2026-01-02T00:01:00Z" }, at);
    expect([at, tally.found, tally.zero, tally.unseen.map(({ code }) => code)]).toEqual([at, 0, 0, Array(PHRASES).fill("window_moved")]);
    expect([answer.includes("모두 1줄이다"), /^(0건|있음) /m.test(answer), answer.includes("센 창이 첫 조회의 창과 어긋남(window_moved)")]).toEqual([true, false, true]);
    expect(answer).toContain("start가 2026-01-02T00:05:00Z 이후가 되게 창을 옮겨 다시 물어라. 이 창과는 겹치지 않으니");
    expect(memo).toContain("못 본 것: homelab-bot-migrate의 오류 구절 4개 가운데 4개는 0건이 아니라 세지 못했다(센 창이 첫 조회의 창과 어긋남 4개).");
    expect(memo).toContain("(있음 0개, 0건 0개, 세지 못함 4개)");
    expect(memo).not.toContain("오류 구절의 0건은");
  }
  // 분의 배수가 아닌 창은 중계가 앞으로 늘린다. 견주는 것은 늘린 뒤의 창이다.
  for (const end of ["2026-01-02T01:01:00Z", "2026-01-02T01:00:30Z"]) {
    const { answer, tally, memo } = await ask({ start: "2026-01-02T01:00:00Z", end }, "2026-01-02T01:00:00.050Z");
    expect([end, tally]).toEqual([end, { app: "homelab-bot-migrate", found: 1, zero: PHRASES - 1, unseen: [] }]);
    expect([answer.includes("있음 config_invalid 1줄"), answer.includes("세지 못함"), answer.includes("다시 물어라")]).toEqual([true, false, false]);
    expect([memo.includes("(있음 1개, 0건 3개, 세지 못함 0개)"), memo.includes("못 본 것:")]).toEqual([true, false]);
  }
});

test("정한 구절: 나란히 부른 조회와 답할 자리를 나눠 쓰고, 다 세면 쓰지 않은 자리를 돌려준다", async () => {
  // 남은 자리 4,096바이트. 누가 먼저 묻고 누가 먼저 답하든 둘을 합쳐 이 안이다.
  for (const [started, first] of [["kube_get", "kube_get"], ["kube_get", "log_phrases"], ["log_phrases", "log_phrases"]] as const) {
    let open = () => {};
    const gate = new Promise<void>((resolve) => (open = resolve));
    const s = setup({ used: 152_904, context: 20_000 }, async (target) => {
      const kube = target.startsWith("/api/");
      if (kube !== (first === "kube_get")) await gate;
      return kube ? body(1, 3_300) : count(target.includes("_msg") ? 0 : 1);
    });
    const askKube = () => s.call(2, "t2");
    const early = started === "kube_get" ? askKube() : null;
    const phrases = s.call(1, "t1", "log_phrases", { app: "homelab-bot-migrate" });
    const kube = early ?? askKube();
    // 먼저 물은 조회는 중계까지 나가 있고, 구절보다 늦은 조회는 맡은 자리에 막혀 나가지 않는다.
    await Promise.resolve();
    expect([started, s.asked.some((target) => target.startsWith("/api/"))]).toEqual([started, started === "kube_get"]);
    await (first === "kube_get" ? kube : phrases);
    open();
    await Promise.all([phrases, kube]);
    expect([first, s.records.length, s.records.find((record) => record.phrases !== undefined)!.outcome]).toEqual([first, 2, "ok"]);
    expect([first, Buffer.byteLength(s.text(1)) + Buffer.byteLength(s.text(2)) <= 4_096]).toEqual([first, true]);
    await s.call(3, "t3", "logs_hits", { query: "*" });
    expect([first, s.records[2]!.outcome]).toEqual([first, "ok"]);
  }
});

test("정한 구절: 답을 실을 자리가 모자라면 세기 전에 닫는다", async () => {
  // 남은 자리 2,000바이트. 다른 조회 하나는 아직 할 수 있다.
  const s = setup({ context: 97_000 }, () => count(1));
  await s.call(1, "t1", "log_phrases", { app: "homelab-bot-migrate" });
  expect([s.asked.length, s.records[0]!.outcome, s.records[0]!.code]).toEqual([0, "refused", "tokens"]);
  await s.call(2, "t2", "logs_hits", { query: "*" });
  expect([s.asked.length, s.records[1]!.outcome]).toEqual([1, "ok"]);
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
