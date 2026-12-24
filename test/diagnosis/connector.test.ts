// 연결기의 문: 토큰을 세지 못한 부름은 묻지 않고, 상한은 나란히 온 부름에도 지켜진다.
import { expect, test } from "bun:test";
import { createConnector, type Fetched } from "../../src/diagnosis/connector.ts";
import { LIMITS } from "../../src/diagnosis/limits.ts";
import type { QueryRecord, SharedState } from "../../src/diagnosis/shared.ts";

const body = (items: number, note = 900) => JSON.stringify({ ok: true, complete: true, truncated: null, continue: null, object: { kind: "PodList", items: Array.from({ length: items }, (_, at) => ({ name: `web-${at}`, note: "x".repeat(note) })) } });

function setup(over: Partial<SharedState> = {}, answer: () => string = () => body(1)) {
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
      return { ok: true, status: 200, text, bytes: Buffer.byteLength(text) };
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
