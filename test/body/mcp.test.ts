// 본체 MCP 연결기(src/body/mcp.ts)가 감독의 답을 모델에게 싣는 꼴. 기대값의 근거: MCP 명세 2025-06-18 server/tools "Error Handling"
// (도구 실행 실패는 isError true), 감독의 거절 꼴(src/supervisor/dispatch/tool-calls.md "거절의 꼴", frontdoor/reply-tool.ts의 ReplyToolAnswer).
// 실제 도구 소켓을 거치는 한 바퀴는 test/session/tools.test.ts다.
import { expect, spyOn, test } from "bun:test";
import { generateKeyPairSync, getRandomValues } from "node:crypto";
import { closeSync, constants, existsSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMcpServer, MODEL_CALL_META, NUDGE, NUDGE_STARTED, TURN_END, TURN_START } from "../../src/body/mcp.ts";
import type { BodySwitches } from "../../src/body/config.ts";
import { podLog, switchesOn } from "../../src/main/body-mcp.ts";
import { STOP_FAILURE_ERRORS } from "../../src/contract/v1/index.ts";
import { sealSessionEnvelope, VALUE_MAX_BYTES, valueDigestOf, verifySessionEnvelope } from "../../src/contract/session-io/index.ts";
import { AUTHOR_TOOLS, PUBLISH_TOOLS, SUPERVISOR_FAILURES, type SupervisorFailure, type ToolReply, TOOLS, withErasing, withKnowledge, withLearning, withMemory, withPulls, withReading, withStarts } from "../../src/session/tool-wire.ts";
import { TOOL_WAIT_MS } from "../../src/session/tools.ts";
import { FAILURE_NOTICES, type TurnReport } from "../../src/session/turn-report.ts";
import { createToolCalls, type ToolCallNote, type ToolHandler } from "../../src/supervisor/dispatch/tool-calls.ts";
import { maskForPublic } from "../../src/supervisor/frontdoor/public-check.ts";
import { createRequestReply, type ReplyToolAnswer } from "../../src/supervisor/frontdoor/reply-tool.ts";
import { readText } from "../files.ts";
import { id, NOW, SESSION_EXECUTOR } from "../ledger/helpers.ts";

type McpResult = { content: { type: string; text: string }[]; isError: boolean };
const RUN = id();

// 감독이 text를 답한 tools/call 하나의 MCP 결과.
async function answerFor(reply: ToolReply, name = "request_reply"): Promise<McpResult> {
  const lines: string[] = [];
  const server = createMcpServer({ call: async () => reply, report: async () => said({}), write: (line) => lines.push(line), log: () => undefined });
  await server.handle(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } }));
  expect(lines).toHaveLength(1);
  return (JSON.parse(lines[0]!) as { result: McpResult }).result;
}
const supervisorSaid = (text: string) => answerFor({ kind: "result", value: new TextEncoder().encode(text) });

test("도구 목록은 본체 init이 켠 일을 따르고, 목록에 없는 게시 도구, publish가 아닌 본체의 자체 리뷰 부탁, 읽기를 끈 본체의 격리 읽기 부탁, 읽기만 켠 본체의 작성 부탁은 제어에 넘기지 않고 모르는 도구로 거절한다. 그 인자를 읽지 못하면 모두 꺼진 것이다", async () => {
  const kinds = [["publish", PUBLISH_TOOLS, true], ["author", AUTHOR_TOOLS, false], [undefined, TOOLS, false]] as const;
  for (const [changes, listed, publishes, reads] of kinds.flatMap(([...kind]) => [[...kind, false], [...kind, true]] as const)) {
    const expected = reads ? withReading(listed) : listed;
    const lines: string[] = [];
    const called: string[] = [];
    const server = createMcpServer({ ...(changes === undefined ? {} : { changes }), ...(reads ? { reading: true } : {}), call: async (name) => (called.push(name), said({})), report: async () => said({}), write: (line) => lines.push(line), log: () => undefined });
    await server.handle(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
    expect(lines).toEqual([JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: expected } })]);
    await server.handle(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "request_publication", arguments: {} } }));
    expect(called).toEqual(publishes ? ["request_publication"] : []);
    if (!publishes) expect(JSON.parse(lines[1]!)).toEqual({ jsonrpc: "2.0", id: 2, error: { code: -32602, message: "unknown tool" } });
    const start = (n: number, role: string) => server.handle(JSON.stringify({ jsonrpc: "2.0", id: n, method: "tools/call", params: { name: "start_worker", arguments: { role, ref: RUN } } }));
    called.length = 0;
    await start(3, "pr_review");
    expect([changes, called]).toEqual([changes, publishes ? ["start_worker"] : []]);
    if (!publishes) expect(JSON.parse(lines[2]!)).toEqual({ jsonrpc: "2.0", id: 3, error: { code: -32602, message: "unknown tool" } });
    called.length = 0;
    await start(4, "isolated_reader");
    expect([changes, reads, called]).toEqual([changes, reads, reads ? ["start_worker"] : []]);
    if (!reads) expect(JSON.parse(lines.at(-1)!)).toEqual({ jsonrpc: "2.0", id: 4, error: { code: -32602, message: "unknown tool" } });
    // 읽기를 켜면 작성의 부탁도 스키마에 맞는다. 작성을 켜지 않은 본체에서는 막고, 읽기를 끈 본체는 전처럼 넘긴다.
    const writes = !(reads && changes === undefined);
    called.length = 0;
    await start(5, "code_author");
    expect([changes, reads, called]).toEqual([changes, reads, writes ? ["start_worker"] : []]);
    if (!writes) expect(JSON.parse(lines.at(-1)!)).toEqual({ jsonrpc: "2.0", id: 5, error: { code: -32602, message: "unknown tool" } });
    // 진단의 부탁은 어느 본체든 그대로 넘긴다.
    called.length = 0;
    await start(6, "diagnosis");
    expect([changes, reads, called]).toEqual([changes, reads, ["start_worker"]]);
  }
  const dir = mkdtempSync(join(tmpdir(), "olive-cmdline-"));
  try {
    const path = join(dir, "cmdline");
    writeFileSync(path, ["/opt/olive/olive-body-init", "/r", "/b", "/c", "1", "publish", "reading", ""].join("\0"));
    expect([switchesOn(path), switchesOn(join(dir, "none"))]).toEqual([{ changes: "publish", reading: true }, {}]);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("시작 알림의 목적은 켠 본체의 목록에만 있고, 모델이 넣은 목적은 켠 본체에서만 인자 그대로 넘어간다", async () => {
  for (const [memory, starts] of [[false, false], [false, true], [true, false], [true, true]] as const) {
    const off = memory ? withMemory(TOOLS) : TOOLS;
    const [lines, called]: [string[], unknown[]] = [[], []];
    const server = createMcpServer({ ...(memory ? { memory } : {}), ...(starts ? { starts } : {}), call: async (_name, args) => (called.push(JSON.parse(new TextDecoder().decode(args))), said({})), report: async () => said({}), write: (line) => lines.push(line), log: () => undefined });
    await server.handle(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
    expect(lines).toEqual([JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: starts ? withStarts(off) : off } })]);
    // 위의 기대값은 연결기와 같은 함수로 만든다. 그 함수가 칸을 빠뜨린 것은 여기서만 보인다.
    const { tools } = (JSON.parse(lines[0]!) as { result: { tools: { name: string; inputSchema: { properties: Record<string, { enum?: unknown }> } }[] } }).result;
    expect([memory, starts, tools.find(({ name }) => name === "request_reply")!.inputSchema.properties.purpose?.enum]).toEqual([memory, starts, starts ? ["start", "answer"] : undefined]);
    const args = { text: "조사를 시작했어요", purpose: "start" };
    await server.handle(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "request_reply", arguments: args } }));
    expect([memory, starts, called]).toEqual([memory, starts, starts ? [args] : []]);
  }
});

test("지난 일 찾기를 켠 본체의 목록은 끈 목록의 끝에 도구 하나를 더한 것이고, 끈 본체는 그 도구를 제어에 넘기지 않는다", async () => {
  for (const [changes, listed] of [[undefined, TOOLS], ["author", AUTHOR_TOOLS], ["publish", PUBLISH_TOOLS]] as const) {
    for (const [reading, pulls] of [[false, false], [true, false], [false, true], [true, true]] as const) {
      const readable = reading ? withReading(listed) : listed;
      const off = pulls ? withPulls(readable) : readable;
      for (const memory of [false, true]) {
        const [lines, called]: [string[], string[]] = [[], []];
        const server = createMcpServer({ ...(changes === undefined ? {} : { changes }), ...(reading ? { reading } : {}), ...(pulls ? { pulls } : {}), ...(memory ? { memory } : {}), call: async (name) => (called.push(name), said({})), report: async () => said({}), write: (line) => lines.push(line), log: () => undefined });
        await server.handle(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
        await server.handle(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "search_memory", arguments: {} } }));
        expect(lines[0]).toBe(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: memory ? withMemory(off) : off } }));
        expect([changes, reading, pulls, memory, called]).toEqual([changes, reading, pulls, memory, memory ? ["search_memory"] : []]);
        if (!memory) expect(JSON.parse(lines[1]!)).toEqual({ jsonrpc: "2.0", id: 2, error: { code: -32602, message: "unknown tool" } });
      }
    }
  }
});

test("배우기를 켠 본체의 목록은 끈 목록의 끝에 도구 하나를 더한 것이고, 끈 본체는 그 도구를 제어에 넘기지 않는다", async () => {
  for (const starts of [false, true]) {
    for (const learn of [false, true]) {
      const knowing = withKnowledge(withMemory(PUBLISH_TOOLS));
      const off = starts ? withStarts(knowing) : knowing;
      const [lines, called]: [string[], string[]] = [[], []];
      const server = createMcpServer({ changes: "publish", memory: true, knowledge: true, ...(starts ? { starts } : {}), ...(learn ? { learn } : {}), call: async (name) => (called.push(name), said({})), report: async () => said({}), write: (line) => lines.push(line), log: () => undefined });
      await server.handle(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
      await server.handle(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "learn", arguments: { list: true } } }));
      expect(lines[0]).toBe(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: learn ? withLearning(off) : off } }));
      expect([starts, learn, called]).toEqual([starts, learn, learn ? ["learn"] : []]);
      if (!learn) expect(JSON.parse(lines[1]!)).toEqual({ jsonrpc: "2.0", id: 2, error: { code: -32602, message: "unknown tool" } });
    }
  }
});

test("지우기 확인을 켠 본체의 목록은 끈 목록의 끝에 도구 하나를 더한 것이고, 안내만 켠 본체와 끈 본체는 그 도구를 제어에 넘기지 않는다", async () => {
  for (const learn of [false, true]) {
    for (const forget of [undefined, true, "ask"] as const) {
      const knowing = withKnowledge(withMemory(PUBLISH_TOOLS));
      const off = learn ? withLearning(knowing) : knowing;
      const c = connector(async () => said({ outcome: "ok" }), { changes: "publish", memory: true, knowledge: true, ...(learn ? { learn } : {}), ...(forget === undefined ? {} : { forget }) });
      await c.send("tools/list", {});
      expect(c.lines[0]).toBe(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: forget === "ask" ? withErasing(off) : off } }));
      const { error } = await c.model("ask_forget");
      expect([learn, forget, c.calls, error]).toEqual([learn, forget, ...(forget === "ask" ? [[{ name: "ask_forget", args: {} }], undefined] : [[], { code: -32602, message: "unknown tool" }])] as never);
    }
  }
});

test("앞의 진단을 메모에서도 찾게 켜거나 지워 달라는 말의 안내, 고친 내용의 답을 켜도 도구 목록은 바이트까지 같다: 바뀌는 것은 지시뿐이다", async () => {
  const listOf = async (switches: BodySwitches) => {
    const lines: string[] = [];
    const server = createMcpServer({ ...switches, call: async () => said({}), report: async () => said({}), write: (line) => lines.push(line), log: () => undefined });
    await server.handle(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
    return lines[0]!;
  };
  for (const base of [{ memory: true }, { memory: true, starts: true }, { memory: true, knowledge: true, starts: true, remember: true }] as const) expect(await listOf({ ...base, memos: true })).toBe(await listOf(base));
  for (const base of [{}, { memory: true, knowledge: true, starts: true, remember: true }, { changes: "publish", reading: true, pulls: true }] as const) expect(await listOf({ ...base, forget: true })).toBe(await listOf(base));
  for (const base of [{ changes: "author" }, { changes: "publish", reading: true, pulls: true }] as const) expect(await listOf({ ...base, notes: true })).toBe(await listOf(base));
});

test("지식 글 찾기를 켜지 않은 본체의 목록에는 지식 글 이야기가 없고, 켜면 찾기 도구의 범위 하나와 설명만 달라진다", async () => {
  interface Listed { name: string; description: string; inputSchema: { properties: Record<string, { enum?: string[]; description?: string }> } }
  const listOf = async (more: object) => {
    const lines: string[] = [];
    const server = createMcpServer({ memory: true, ...more, call: async () => said({}), report: async () => said({}), write: (line) => lines.push(line), log: () => undefined });
    await server.handle(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
    return { text: lines[0]!, tools: (JSON.parse(lines[0]!) as { result: { tools: Listed[] } }).result.tools };
  };
  for (const base of [{}, { starts: true }, { changes: "publish", reading: true, pulls: true, starts: true }]) {
    const [off, on] = [await listOf(base), await listOf({ ...base, knowledge: true })];
    for (const word of ["knowledge", "지식"]) expect([base, word, off.text.includes(word), on.text.includes(word)]).toEqual([base, word, false, true]);
    const others = ({ tools }: { tools: Listed[] }) => tools.filter(({ name }) => name !== "search_memory");
    expect(others(on)).toEqual(others(off));
    const [narrow, wide] = [off, on].map(({ tools }) => tools.find(({ name }) => name === "search_memory")!) as [Listed, Listed];
    expect([narrow, wide].map((tool) => tool.inputSchema.properties.scope!.enum)).toEqual([["incidents", "memos"], ["incidents", "memos", "knowledge"]]);
    const described = ({ inputSchema: { properties } }: Listed) => [properties.scope!.description, ...["days", "from", "to"].map((name) => properties[name]!.description)];
    const [scope, ...periods] = described(narrow);
    expect(described(wide)).toEqual([`${scope} knowledge는 관리자가 병합한 절차와 배운 것의 글이고, words를 빼면 색인과 파일 목록이 나온다.`, ...periods.map((period) => `${period} knowledge에는 넣지 않는다.`)]);
    // 설명과 범위를 빼면 두 도구의 꼴은 같다.
    const shape = ({ inputSchema }: Listed) => ({ ...inputSchema, properties: Object.entries(inputSchema.properties).map(([key, { enum: _, description: __, ...rest }]) => [key, rest]) });
    expect(shape(wide)).toEqual(shape(narrow));
  }
});

test("같은 역할의 두 리뷰는 부탁의 칸으로 갈라 켠 것만 넘긴다. 켠 PR 리뷰는 목록에 칸을 더하고, 끈 본체의 목록과 자체 리뷰의 막이는 그대로다", async () => {
  const pull = { role: "pr_review", repository: "example-org/example-app", number: 12 };
  const asks: [object, "self" | "pull" | "both"][] = [
    [{ role: "pr_review", ref: RUN }, "self"], [{ role: "pr_review" }, "self"], [{ role: "pr_review", task: { purpose: "x", brief: "x" } }, "self"],
    [pull, "pull"], [{ role: "pr_review", repository: "example-org/example-app" }, "pull"], [{ role: "pr_review", number: 12 }, "pull"], [{ ...pull, ref: RUN }, "both"],
  ];
  for (const [changes, listed] of [[undefined, TOOLS], ["author", AUTHOR_TOOLS], ["publish", PUBLISH_TOOLS]] as const) {
    for (const pulls of [false, true]) {
      for (const reading of [false, true]) {
        const [lines, called]: [string[], string[]] = [[], []];
        const server = createMcpServer({ ...(changes === undefined ? {} : { changes }), ...(reading ? { reading } : {}), ...(pulls ? { pulls } : {}), call: async (name) => (called.push(name), said({})), report: async () => said({}), write: (line) => lines.push(line), log: () => undefined });
        await server.handle(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
        const readable = reading ? withReading(listed) : listed;
        expect(lines).toEqual([JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: pulls ? withPulls(readable) : readable } })]);
        for (const [args, kind] of asks) {
          called.length = 0;
          await server.handle(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "start_worker", arguments: args } }));
          const isOn = (kind === "pull" || changes === "publish") && (kind === "self" || pulls);
          expect([changes, pulls, args, called]).toEqual([changes, pulls, args, isOn ? ["start_worker"] : []]);
          if (!isOn) expect(JSON.parse(lines.at(-1)!)).toEqual({ jsonrpc: "2.0", id: 2, error: { code: -32602, message: "unknown tool" } });
        }
        called.length = 0;
        await server.handle(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "request_publication", arguments: { ref: RUN } } }));
        expect([changes, pulls, called]).toEqual([changes, pulls, changes === "publish" || pulls ? ["request_publication"] : []]);
      }
    }
  }
});

test("감독의 거절·모름 꼴은 감독이 낸 JSON 글 그대로 isError true로 싣는다", async () => {
  for (const text of [
    JSON.stringify({ outcome: "refused", tool: "worker_status", reason: "unknown_tool", field: null }),
    JSON.stringify({ outcome: "refused", tool: "request_reply", reason: "unknown_field", field: "x" }),
    JSON.stringify({ outcome: "unknown", tool: "request_reply" }),
  ]) {
    expect(await supervisorSaid(text), text).toEqual({ content: [{ type: "text", text }], isError: true });
  }
});

test("거절·모름이 아닌 outcome, outcome 칸이 없거나 문자열이 아닌 답, 객체가 아닌 JSON, JSON이 아닌 글은 성공으로 싣는다", async () => {
  for (const text of [
    JSON.stringify({ outcome: "ok", tool: "request_reply", job_id: id(), delivery: "confirmed" }),
    JSON.stringify({ outcome: "Refused" }),
    JSON.stringify({ outcome: ["refused"] }),
    JSON.stringify({ tool: "request_reply", reason: "unknown_tool" }),
    JSON.stringify(["refused"]),
    JSON.stringify("refused"),
    "null",
    "refused",
  ]) {
    expect(await supervisorSaid(text), text).toEqual({ content: [{ type: "text", text }], isError: false });
  }
});

test("실행기 쪽 실패는 그대로 {error} 글의 isError true다", async () => {
  expect(await answerFor({ kind: "error", code: "timeout" })).toEqual({ content: [{ type: "text", text: '{"error":"timeout"}' }], isError: true });
});

// 대조: 연결기가 실패로 읽는 이름은 감독 쪽 이름과 같아야 한다. 한쪽만 바뀌면 check(tsc)나 아래 시험이 실패한다.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const replyToolFailures: Same<Exclude<ReplyToolAnswer["outcome"], "ok">, SupervisorFailure> = true;

test("대조: 감독 tool-calls.ts가 실제로 낸 거절·모름의 outcome은 연결기의 SUPERVISOR_FAILURES에 있다", async () => {
  expect(replyToolFailures).toBe(true);
  const keys = generateKeyPairSync("ed25519");
  const nonce = () => Buffer.from(getRandomValues(new Uint8Array(16))).toString("hex");
  const notes: ToolCallNote[] = [];
  const throws: ToolHandler = async () => {
    throw new Error("처리기");
  };
  const calls = createToolCalls({
    ledger: { liveSession: () => ({ known: true, value: { sessionId: id(), generation: 1, runId: RUN } }) },
    gate: { stopGeneration: () => 0 },
    signer: { seal: (input) => sealSessionEnvelope(input, keys.privateKey) },
    wire: {
      recognized: () => 7,
      writeFrame: (_connection, _principal, _frame, options) => {
        options.settled("flushed");
        return { kind: "written" };
      },
    },
    clock: { now: () => NOW },
    random: { bytes: (n) => getRandomValues(new Uint8Array(n)) },
    handlers: { throws },
    watchReceipt: () => null,
    setTimer: () => () => {},
    observe: (note) => notes.push(note),
  });
  // 처리기 표에 없는 도구(refused:unknown_tool)와 던지는 처리기(unknown).
  for (const tool of ["absent", "throws"]) {
    const args = new TextEncoder().encode("{}");
    const callId = id();
    const envelope = sealSessionEnvelope(
      {
        sender: SESSION_EXECUTOR,
        recipient: "supervisor",
        action: "tool_call",
        request_id: id(),
        stop_generation: 0,
        run_generation: 1,
        issued_at: NOW,
        nonce: nonce(),
        body: { call_id: callId, run_id: RUN, input_job_id: id(), tool, value_digest: valueDigestOf(args), value_length: args.length },
      },
      keys.privateKey,
    );
    const verified = await verifySessionEnvelope(envelope, {
      now: NOW,
      expectedRecipient: "supervisor",
      publicKeyFor: () => keys.publicKey,
      stopGeneration: 0,
      stopSyncChallenge: null,
      runGeneration: () => 1,
      nonces: { consume: () => true },
    });
    if (!verified.ok) throw new Error(verified.reason);
    calls.onCall(7, verified);
    calls.onValue(7, { id: callId, digest: valueDigestOf(args), value: args });
  }
  await calls.stop();
  const labels = notes.flatMap((n) => (n.kind === "answer" ? [n.answer] : []));
  expect(labels).toEqual(["refused:unknown_tool", "unknown"]);
  for (const label of labels) expect(SUPERVISOR_FAILURES as readonly string[]).toContain(label.split(":")[0]!);
});

// ---- 턴 표시(관리 훅) ----

type HookSettings = { hooks: Record<string, { hooks: { tool: string; input: Record<string, string> }[] }[]> };
const { hooks } = JSON.parse(await readText("config/claude/managed-settings.json")) as HookSettings;
const said = (value: object): ToolReply => ({ kind: "result", value: new TextEncoder().encode(JSON.stringify(value)) });
const BLOCK = { decision: "block", reason: NUDGE };

// 훅은 이미지에 실리는 관리 설정의 도구 이름과 인자 틀로 부른다: 설정과 연결기의 이름·칸이 갈라지면 아래 시험이 실패한다.
// Claude Code 2.1.348은 틀의 ${칸}을 글자로 바꿔 보낸다.
function connector(call: () => Promise<ToolReply> = async () => said({ outcome: "ok" }), switches: BodySwitches = {}) {
  const logs: string[] = [];
  const lines: string[] = [];
  // 제어에 넘긴 호출. 연결기가 스스로 보낸 글도 여기 있다.
  const calls: { name: string; args: unknown }[] = [];
  // 제어에 알린 턴의 끝.
  const reports: (string | null)[] = [];
  // 시작까지 든 보고 그대로.
  const reported: TurnReport[] = [];
  const record = (name: string, args: Uint8Array) => {
    calls.push({ name, args: JSON.parse(new TextDecoder().decode(args)) });
    return call();
  };
  const server = createMcpServer({
    ...switches,
    call: record,
    report: async (report) => {
      reported.push(report);
      if (report.event === "end") reports.push(report.error);
      return said({});
    },
    write: (line) => lines.push(line),
    log: (line) => logs.push(line),
  });
  let next = 0;
  const send = async (method: string, params: object) => {
    const rpc = ++next;
    await server.handle(JSON.stringify({ jsonrpc: "2.0", id: rpc, method, params }));
    return lines.map((line) => JSON.parse(line) as { id: number; result?: McpResult; error?: { code: number } }).find((message) => message.id === rpc)!;
  };
  const model = (name: string, args: unknown = {}) => send("tools/call", { name, arguments: args, _meta: { [MODEL_CALL_META]: "toolu_1", progressToken: 1 } });
  const hook = async (event: string, values: Record<string, unknown>) => {
    const { tool, input } = hooks[event]![0]!.hooks[0]!;
    const args = Object.fromEntries(Object.entries(input).map(([key, value]) => [key, value.replace(/\$\{(\w+)\}/g, (_, name: string) => String(values[name]))]));
    const { result } = await send("tools/call", { name: tool, arguments: args });
    expect(result!.isError).toBe(false);
    return JSON.parse(result!.content[0]!.text) as unknown;
  };
  const submit = (prompt_id: string) => hook("UserPromptSubmit", { prompt_id });
  const stop = (prompt_id: string, stop_hook_active = false) => hook("Stop", { prompt_id, stop_hook_active });
  const fail = (prompt_id: string, error = "authentication_failed") => hook("StopFailure", { prompt_id, error });
  return { logs, lines, calls, reports, reported, send, model, hook, submit, stop, fail };
}

test("턴 끝: 답 호출이 0번이면 한 번만 되돌리고, 다음 턴에는 다시 센다", async () => {
  const c = connector();
  expect(await c.submit("p1")).toEqual({});
  await c.model("worker_status", { ref: "r" });
  expect(await c.stop("p1")).toEqual(BLOCK);
  expect(await c.stop("p1", true)).toEqual({});
  await c.submit("p2");
  expect(await c.stop("p2")).toEqual(BLOCK);
  // stop_hook_active가 오지 않아도 같은 턴을 두 번 되돌리지 않는다.
  expect(await c.stop("p2")).toEqual({});
  await c.submit("p3");
  expect(await c.stop("p3", true)).toEqual({});
});

test("턴 끝: 답 호출이 있었으면 성공·까닭 모를 거절·모름·실패 모두 되돌리지 않는다", async () => {
  for (const reply of [said({ outcome: "ok" }), said({ outcome: "refused" }), said({ outcome: "unknown" }), { kind: "error", code: "timeout" }, { kind: "error", code: "control_unavailable" }] as const) {
    const c = connector(async () => reply);
    await c.submit("p1");
    await c.model("request_reply", { text: "답" });
    expect(await c.stop("p1"), JSON.stringify(reply)).toEqual({});
  }
});

test("턴 끝: 게시 전에 확실히 거절된 답 호출은 세지 않아, 그것뿐인 턴은 되돌리고 오류로 끝나면 실패를 알리는 글을 보낸다", async () => {
  type Case = [string, () => ToolReply, unknown];
  const cases: Case[] = [
    ...(["busy", "not_running", "too_large", "bad_arguments"] as const).map((code): Case => [code, () => ({ kind: "error", code }), { text: "답" }]),
    ...["too_many_calls", "value_missing", "value_mismatch", "too_large", "malformed_argument", "unknown_field"].map((reason): Case => [reason, () => said({ outcome: "refused", tool: "request_reply", reason, field: null }), { text: "답" }]),
    ["객체가 아닌 인자", () => said({ outcome: "ok" }), "글"],
    ["상한을 넘는 인자", () => said({ outcome: "ok" }), { text: "가".repeat(VALUE_MAX_BYTES) }],
  ];
  for (const [name, reply, args] of cases) {
    const c = connector(async () => reply());
    await c.submit("p1");
    await c.model("request_reply", args);
    expect(await c.stop("p1"), name).toEqual(BLOCK);
    await c.model("request_reply", args);
    const before = c.calls.length;
    await c.fail("p1");
    expect(c.calls.slice(before), name).toEqual([LOGIN_FAILED]);
  }
  // 감독의 다른 거절은 게시 여부를 말해 주지 않는다.
  const c = connector(async () => said({ outcome: "refused", tool: "request_reply", reason: "front_door_refused", field: null }));
  await c.submit("p1");
  await c.model("request_reply", { text: "답" });
  expect(await c.stop("p1")).toEqual({});
});

test("턴 끝: 끝난 턴이나 지금 턴이 아닌 턴의 끝 훅은 도는 턴의 표시를 지우지도, 글을 보내지도, 제어에 알리지도 않는다", async () => {
  const c = connector();
  for (const id of ["p1", "p2"]) {
    await c.submit(id);
    await c.fail(id, "server_error");
  }
  await c.submit("p3");
  await c.model("request_reply", { text: "답" });
  const calls = c.calls.length;
  const from = c.reported.length;
  for (const id of ["p1", "p2", "p9"]) {
    expect(await c.fail(id, "server_error")).toEqual({});
    expect(await c.stop(id)).toEqual({});
  }
  expect(c.reported.slice(from)).toEqual([]);
  // 답 호출을 센 것이 남아 있어 글을 더 보내지 않는다.
  await c.fail("p3", "rate_limit");
  expect(c.calls).toHaveLength(calls);
  expect(c.reported.slice(from)).toEqual([{ event: "end", turn: "p3", error: "rate_limit" }]);
  // 다음 턴이 시작하기 전에 온 앞 턴들의 끝도 같다.
  for (const id of ["p1", "p3"]) await c.stop(id);
  expect(c.reported.slice(from)).toHaveLength(1);
});

test("턴 끝: 세션을 끝내게 하는 실패는 어느 턴의 것이든 알리고, 도는 턴의 표시는 지우지 않으며 글도 보내지 않는다", async () => {
  const c = connector();
  await c.submit("p1");
  await c.model("request_reply", { text: "답" });
  const from = c.reported.length;
  for (const id of ["p9", ""]) await c.fail(id, "rate_limit");
  expect(c.reported.slice(from)).toEqual([
    { event: "end", turn: "p9", error: "rate_limit" },
    { event: "end", turn: null, error: "rate_limit" },
  ]);
  expect(c.calls).toHaveLength(1);
  expect(await c.stop("p1")).toEqual({});
});

test("턴 끝: 되돌린 뒤의 끝은 stop_hook_active로 온다. 그 표시 없이 다시 온 훅은 끝으로 알리지 않는다", async () => {
  const c = connector();
  await c.submit("p1");
  expect(await c.stop("p1")).toEqual(BLOCK);
  expect(await c.stop("p1")).toEqual({});
  expect(c.reports).toEqual([]);
  await c.stop("p1", true);
  expect(c.reports).toEqual([null]);
});

test("턴 보고: 시작의 답을 받은 뒤에 끝을 알린다. 두 보고는 연결이 달라 함께 보내면 차례가 바뀔 수 있다", async () => {
  const got: TurnReport[] = [];
  const first = Promise.withResolvers<ToolReply>();
  const server = createMcpServer({ call: async () => said({ outcome: "ok" }), report: (report) => (got.push(report), report.event === "start" ? first.promise : Promise.resolve(said({}))), write: () => undefined, log: () => undefined });
  const call = (id: number, name: string, args: object) => server.handle(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }));
  const starting = call(1, TURN_START, { prompt_id: "p1" });
  const ending = call(2, TURN_END, { event: "Stop", prompt_id: "p1", stop_hook_active: "true" });
  await Bun.sleep(20);
  expect(got).toEqual([{ event: "start", turn: "p1" }]);
  first.resolve(said({}));
  await Promise.all([starting, ending]);
  expect(got).toEqual([{ event: "start", turn: "p1" }, { event: "end", turn: "p1", error: null }]);
});

test("턴 끝: 아직 답을 기다리는 답 호출이 있으면 되돌리지 않는다", async () => {
  const pending = Promise.withResolvers<ToolReply>();
  const c = connector(() => pending.promise);
  await c.submit("p1");
  const waiting = c.model("request_reply", { text: "답" });
  expect(await c.stop("p1")).toEqual({});
  pending.resolve({ kind: "error", code: "timeout" });
  await waiting;
});

const ERASING = { forget: "ask" } as const;
const ERASE_NO: readonly ToolReply[] = [
  ...["front_door_refused", "input_closed", "unknown_field", "stopped"].map((reason) => said({ outcome: "refused", tool: "ask_forget", reason, field: null })),
  said({ outcome: "unknown", tool: "ask_forget" }),
  said({}),
  { kind: "error", code: "timeout" },
  { kind: "error", code: "supervisor_unavailable" },
];
// 연결기는 답의 바이트를 읽은 뒤 0으로 채운다.
const copyOf = (reply: ToolReply): ToolReply => (reply.kind === "result" ? { ...reply, value: reply.value.slice() } : reply);

test("지우기 확인의 부탁: ok면 답한 것이라 되돌리지도 실패 글을 보내지도 않는다. ok가 아니면 한 번 되돌리고, 오류로 끝나면 실패 글을 보낸다", async () => {
  const ok = connector(undefined, ERASING);
  await ok.submit("p1");
  await ok.model("ask_forget");
  expect(await ok.stop("p1")).toEqual({});
  await ok.submit("p2");
  await ok.model("ask_forget");
  await ok.fail("p2");
  expect(ok.calls.map(({ name }) => name)).toEqual(["ask_forget", "ask_forget"]);

  for (const reply of ERASE_NO) {
    const label = reply.kind === "error" ? reply.code : new TextDecoder().decode(reply.value);
    const c = connector(async () => copyOf(reply), ERASING);
    await c.submit("p1");
    await c.model("ask_forget");
    expect(await c.stop("p1"), label).toEqual(BLOCK);
    expect(await c.stop("p1", true), label).toEqual({});
    await c.submit("p2");
    await c.model("ask_forget");
    await c.fail("p2");
    expect(c.calls.at(-1), label).toEqual(LOGIN_FAILED);
  }
});

test("지우기 확인의 부탁을 답 글과 함께 부르거나 두 번 부르면: 하나라도 답이 됐으면 되돌리지 않고, 모두 빠졌으면 되돌린다. 시작 알림만 함께 나갔으면 그 알림의 글로 되돌린다", async () => {
  const yes = said({ outcome: "ok" });
  const no = said({ outcome: "refused", tool: "ask_forget", reason: "front_door_refused", field: null });
  const reply = ["request_reply", { text: "답" }] as const;
  const start = ["request_reply", { text: "조사를 시작했어요.", purpose: "start" }] as const;
  const erase = ["ask_forget", {}] as const;
  for (const [label, steps, expected] of [
    ["거절된 부탁 뒤의 답", [[erase, no], [reply, yes]], {}],
    ["답 뒤의 거절된 부탁", [[reply, yes], [erase, no]], {}],
    ["받은 부탁과 거절된 부탁", [[erase, yes], [erase, no]], {}],
    ["거절된 부탁과 받은 부탁", [[erase, no], [erase, yes]], {}],
    ["거절된 부탁 둘", [[erase, no], [erase, no]], BLOCK],
    ["시작 알림과 거절된 부탁", [[start, yes], [erase, no]], { decision: "block", reason: NUDGE_STARTED }],
    ["시작 알림과 받은 부탁", [[start, yes], [erase, yes]], {}],
  ] as const) {
    const answers = steps.map(([, answer]) => copyOf(answer));
    const c = connector(async () => answers.shift()!, { ...ERASING, starts: true });
    await c.submit("p1");
    for (const [[name, args]] of steps) await c.model(name, args);
    expect(await c.stop("p1"), label).toEqual(expected);
  }
});

test("지우기 확인의 답이 오기 전에 턴이 끝나면 되돌리지 않고, 뒤에 온 거절은 다음 턴의 수를 바꾸지 않는다", async () => {
  // 모델이 지어낸 칸(purpose)을 시작 알림으로 세면 기다리는 동안의 턴이 되돌려진다.
  for (const args of [{}, { purpose: "start" }]) {
    const pending = Promise.withResolvers<ToolReply>();
    const replies: (() => Promise<ToolReply>)[] = [() => pending.promise];
    const c = connector(() => replies.shift()?.() ?? Promise.resolve(said({ outcome: "ok" })), { ...ERASING, starts: true });
    await c.submit("p1");
    const waiting = c.model("ask_forget", args);
    expect(await c.stop("p1"), JSON.stringify(args)).toEqual({});
    await c.submit("p2");
    await c.model("request_reply", { text: "답" });
    pending.resolve(said({ outcome: "refused", tool: "ask_forget", reason: "front_door_refused", field: null }));
    await waiting;
    expect(await c.stop("p2"), JSON.stringify(args)).toEqual({});
  }
});

test("턴 표시: 제어의 도구 기다림 상한은 Claude Code가 호출을 뒤로 돌리는 120초(2.1.348 실측)보다 짧다", () => {
  expect(TOOL_WAIT_MS).toBeLessThan(120_000);
});

test("턴 표시: 끊긴 턴(Stop 없음)의 답 호출과 되돌림은 새 prompt_id로 지워진다", async () => {
  const c = connector();
  await c.submit("p1");
  await c.model("request_reply", { text: "답" });
  await c.submit("p2");
  expect(await c.stop("p2")).toEqual(BLOCK);
  await c.submit("p3");
  expect(await c.stop("p3")).toEqual(BLOCK);
});

test("턴 표시: 도는 턴에 들어온 입력(같은 prompt_id)은 답 호출과 되돌림을 지우지 않는다", async () => {
  const c = connector();
  await c.submit("p1");
  await c.model("request_reply", { text: "답" });
  await c.submit("p1");
  expect(await c.stop("p1")).toEqual({});
  // 줄 서 있던 입력의 턴은 TURN_START 없이 새 prompt_id로 끝난다. 앞 턴의 호출을 물려받지 않는다.
  expect(await c.stop("p2")).toEqual(BLOCK);
  await c.submit("p2");
  expect(await c.stop("p2")).toEqual({});
});

test("턴 표시: TURN_START 없이 시작한 턴이 답한 뒤 또 입력이 들어와도 그 답 호출을 지우지 않는다", async () => {
  const c = connector();
  await c.submit("p1");
  await c.model("request_reply", { text: "1" });
  expect(await c.stop("p1")).toEqual({});
  // Stop 훅이 답한 직후, 턴이 닫히기 전에 들어온 입력은 아직 끝난 턴의 id로 온다.
  await c.submit("p1");
  await c.model("request_reply", { text: "2" });
  await c.submit("p2");
  expect(await c.stop("p2")).toEqual({});
  await c.submit("p3");
  expect(await c.stop("p3")).toEqual(BLOCK);
});

test("턴 표시: TURN_START 없이 시작한 턴이 되돌려진 뒤 끊겨도 그 되돌림은 다음 턴으로 새지 않는다", async () => {
  const c = connector();
  await c.submit("p1");
  await c.model("request_reply", { text: "답" });
  expect(await c.stop("p1")).toEqual({});
  expect(await c.stop("p2")).toEqual(BLOCK);
  await c.submit("p3");
  expect(await c.stop("p3")).toEqual(BLOCK);
});

test("턴 표시: 답한 뒤 StopFailure로 끝난 턴의 답 호출은 이어서 시작한 턴으로 새지 않는다", async () => {
  const c = connector();
  await c.submit("p1");
  await c.model("request_reply", { text: "답" });
  await c.hook("StopFailure", { prompt_id: "p1", error: "rate_limit" });
  expect(await c.stop("p2")).toEqual(BLOCK);
});

test("턴 표시: 턴 도중에 다시 뜬 연결기는 그 턴을 되돌리지 않고 답 호출 0번과 다른 기록을 남기며, 다음 턴부터 되돌린다", async () => {
  const known = connector();
  await known.submit("p0");
  await known.stop("p0", true);
  // 앞 연결기가 받은 답 호출을 모르는 새 연결기. 다음 턴은 새 입력으로도, 줄 서 있던 입력(TURN_START 없음)으로도 시작한다.
  for (const queued of [false, true]) {
    const c = connector();
    expect(await c.stop("p1")).toEqual({});
    expect(c.logs).toHaveLength(1);
    expect(c.logs[0]).toContain("모름");
    expect(known.logs[0]).not.toContain("모름");
    expect(c.reports).toEqual([]);
    if (!queued) await c.submit("p2");
    expect(await c.stop("p2")).toEqual(BLOCK);
  }
  const failed = connector();
  await failed.hook("StopFailure", { prompt_id: "p1", error: "rate_limit" });
  expect(failed.logs[0]).toContain("모름");
  expect(await failed.stop("p2")).toEqual(BLOCK);
});

test("턴 끝: 턴 도중에 다시 뜬 연결기는 되돌린 뒤가 아닌 Stop을 성공으로 알리지 않고, 그 턴의 실패와 되돌린 뒤의 Stop은 알린다", async () => {
  for (const [end, error] of [
    [(c: ReturnType<typeof connector>) => c.fail("p1", "rate_limit"), "rate_limit"],
    [(c: ReturnType<typeof connector>) => c.fail("p1", "server_error"), "server_error"],
    [(c: ReturnType<typeof connector>) => c.stop("p1", true), null],
  ] as const) {
    for (const stops of [0, 1, 2]) {
      const c = connector();
      for (let n = 0; n < stops; n++) expect(await c.stop("p1")).toEqual({});
      expect(c.reported).toEqual([]);
      expect(await end(c)).toEqual({});
      // 앞의 답 호출을 모르므로 글은 보내지 않는다. 답이 없었는지는 제어가 안다.
      expect(c.calls).toEqual([]);
      expect(c.reported, `${error} ${stops}`).toEqual([{ event: "end", turn: "p1", error }]);
    }
  }
});

test("턴 끝: 다시 뜬 연결기에 앞 턴의 끝이 늦게 와도 한 번만 알리고, 그사이 센 지금 턴의 답 호출은 지우지 않는다", async () => {
  type Connector = ReturnType<typeof connector>;
  for (const [late, error] of [
    [(c: Connector) => c.stop("p1", true), null],
    [(c: Connector) => c.fail("p1", "server_error"), "server_error"],
  ] as const) {
    for (const start of ["없음", "늦은 끝 뒤", "답 앞"]) {
      for (const end of [null, "rate_limit"] as const) {
        const name = `${error} ${start} ${end}`;
        const c = connector();
        await c.stop("p1");
        if (start === "답 앞") await c.submit("p2");
        await c.model("request_reply", { text: "답" });
        for (let n = 0; n < 2; n++) expect(await late(c), name).toEqual({});
        if (start === "늦은 끝 뒤") await c.submit("p2");
        expect(await (end === null ? c.stop("p2") : c.fail("p2", end)), name).toEqual({});
        expect(c.calls, name).toEqual([{ name: "request_reply", args: { text: "답" } }]);
        expect(c.reported.filter((report) => report.event === "end"), name).toEqual([
          { event: "end", turn: "p1", error },
          { event: "end", turn: "p2", error: end },
        ]);
      }
    }
    // 놓아준 턴에 입력이 또 들어왔으면 그 뒤의 답 호출은 그 턴의 것이다. 다음 턴이 물려받지 않는다.
    const c = connector();
    await c.stop("p1");
    await c.submit("p1");
    await c.model("request_reply", { text: "답" });
    await late(c);
    await c.submit("p2");
    expect(await c.stop("p2"), `${error}`).toEqual(BLOCK);
  }
});

test("턴 표시: 모델은 훅 도구를 보지 못하고, 이름을 대고 불러도 거절되며 표시가 바뀌지 않는다", async () => {
  const c = connector();
  const listed = (await c.send("tools/list", {})).result as unknown as { tools: { name: string }[] };
  for (const name of [TURN_START, TURN_END]) expect(listed.tools.map((tool) => tool.name)).not.toContain(name);
  await c.submit("p1");
  await c.model("request_reply", { text: "답" });
  expect((await c.model(TURN_START, { prompt_id: "p2" })).error).toMatchObject({ code: -32602 });
  expect((await c.model(TURN_END, { event: "Stop", prompt_id: "p1" })).error).toMatchObject({ code: -32602 });
  expect(await c.stop("p1")).toEqual({});
});

test("턴 끝: StopFailure는 되돌리지 않고 정한 오류 이름만 남긴다", async () => {
  const c = connector();
  await c.submit("p1");
  expect(await c.hook("StopFailure", { prompt_id: "p1", error: "rate_limit" })).toEqual({});
  expect(await c.hook("StopFailure", { prompt_id: "p2", error: "새 이름 비밀" })).toEqual({});
  expect(c.logs.filter((line) => line.includes("StopFailure"))).toHaveLength(2);
  expect(c.logs[0]).toContain("rate_limit");
  expect(c.logs.join()).not.toContain("비밀");
});

const LOGIN_FAILED = { name: "request_reply", args: { text: "지금은 답하지 못했어요. 모델 로그인에 문제가 있어 관리자 확인이 필요해요.", turn_failure: "authentication_failed" } };

test("실패 알림: 답 없이 인증 실패로 끝난 턴마다 글 하나를 보내고, 같은 턴의 훅이 다시 와도 더 보내지 않는다", async () => {
  const c = connector();
  await c.submit("p1");
  expect(await c.fail("p1")).toEqual({});
  await c.fail("p1");
  expect(c.calls).toEqual([LOGIN_FAILED]);
  // 되돌려진 뒤 실패한 턴도 답이 없다.
  await c.submit("p2");
  expect(await c.stop("p2")).toEqual(BLOCK);
  await c.fail("p2");
  expect(c.calls).toEqual([LOGIN_FAILED, LOGIN_FAILED]);
});

test("실패 알림: 답 호출이 있었던 턴에는 그 결과가 무엇이든, 아직 기다리는 중이어도 보내지 않는다", async () => {
  for (const reply of [said({ outcome: "ok" }), said({ outcome: "unknown" }), { kind: "error", code: "timeout" }] as const) {
    const c = connector(async () => reply);
    await c.submit("p1");
    await c.model("request_reply", { text: "답" });
    await c.fail("p1");
    expect(c.calls, JSON.stringify(reply)).toEqual([{ name: "request_reply", args: { text: "답" } }]);
  }
  const pending = Promise.withResolvers<ToolReply>();
  const c = connector(() => pending.promise);
  await c.submit("p1");
  const waiting = c.model("request_reply", { text: "답" });
  await c.fail("p1");
  expect(c.calls).toHaveLength(1);
  pending.resolve({ kind: "error", code: "timeout" });
  await waiting;
});

test("실패 알림: 시작을 보지 못한 턴(턴 도중에 다시 뜬 연결기, 입력 없이 이어진 턴)에는 보내지 않는다", async () => {
  const restarted = connector();
  await restarted.fail("p1");
  expect(restarted.calls).toEqual([]);
  const c = connector();
  await c.submit("p1");
  await c.model("request_reply", { text: "답" });
  await c.stop("p1");
  await c.fail("p2");
  expect(c.calls).toHaveLength(1);
});

test("실패 알림: 오류 종류마다 봇의 공개 검사를 지나는 글이고 글에 오류 이름을 싣지 않으며, 계정과 로그인 문제만 관리자를 부른다. 까닭 칸에는 정한 이름만 싣는다", async () => {
  const texts = new Set<string>();
  const needsAdmin = new Set(["authentication_failed", "oauth_org_not_allowed", "cloud_credential_error", "account_on_hold", "billing_error"]);
  for (const error of [...STOP_FAILURE_ERRORS, "new_error_name"]) {
    const c = connector();
    await c.submit("p1");
    await c.fail("p1", error);
    expect(c.calls, error).toHaveLength(1);
    const { text, ...rest } = c.calls[0]!.args as { text: string };
    expect(rest, error).toEqual({ turn_failure: error === "new_error_name" ? "unknown" : error });
    texts.add(text);
    expect(text, error).not.toMatch(/[a-z_]/i);
    expect(maskForPublic(text), error).toBe(text);
    expect(text.includes("관리자"), error).toBe(needsAdmin.has(error));
  }
  expect([...texts].sort()).toEqual(Object.values(FAILURE_NOTICES).sort());
});

test("실패 알림: 계정 확인 요구(verification_required)는 계정 문제로 알리고 보고한다", async () => {
  const c = connector();
  await c.submit("p1");
  await c.fail("p1", "verification_required");
  expect(c.calls).toEqual([{ name: "request_reply", args: { text: "지금은 답하지 못했어요. 모델 계정에 문제가 있어 관리자 확인이 필요해요.", turn_failure: "account_on_hold" } }]);
  expect(c.reports).toEqual(["account_on_hold"]);
});

test("실패 알림: 모델이 까닭 칸을 쓴 답은 제어에 넘기지 않고 거절하며 답 호출로 세지 않는다. 그 칸은 도구 스키마에 없다", async () => {
  for (const turn_failure of ["rate_limit", "", null]) {
    const c = connector();
    await c.submit("p1");
    expect((await c.model("request_reply", { text: "답", turn_failure })).result).toEqual({ content: [{ type: "text", text: '{"error":"bad_arguments"}' }], isError: true });
    expect(c.calls).toEqual([]);
    expect(await c.stop("p1")).toEqual(BLOCK);
    await c.fail("p1");
    expect(c.calls).toEqual([LOGIN_FAILED]);
  }
  expect(JSON.stringify([TOOLS, AUTHOR_TOOLS, PUBLISH_TOOLS, withReading(PUBLISH_TOOLS)])).not.toContain("turn_failure");
});

test("시작 알림의 목적을 끈 본체: 목적이 든 답은 제어에 넘기지 않고 감독이 모르는 칸에 내는 거절을 글자까지 같게 돌려주며 답 호출로 세지 않는다", async () => {
  const refusedFor = (field: string) => `{"outcome":"refused","tool":"request_reply","reason":"unknown_field","field":"${field}"}`;
  const cases: [Record<string, unknown>, string][] = [
    [{ text: "조사를 시작했어요", purpose: "start" }, "purpose"], [{ text: "답", purpose: "answer" }, "purpose"], [{ text: "답", purpose: null }, "purpose"], [{ purpose: "start" }, "purpose"],
    // 모르는 칸이 여럿이면 감독은 먼저 온 칸을 댄다.
    [{ purpose: "start", x: 1, text: "답" }, "purpose"], [{ text: "답", x: 1, purpose: "start" }, "x"],
  ];
  for (const [args, field] of cases) {
    const c = connector();
    await c.submit("p1");
    expect((await c.model("request_reply", args)).result, JSON.stringify(args)).toEqual({ content: [{ type: "text", text: refusedFor(field) }], isError: true });
    expect(c.calls).toEqual([]);
    expect(await c.stop("p1")).toEqual(BLOCK);
    await c.fail("p1");
    expect(c.calls).toEqual([LOGIN_FAILED]);
  }
  // 대조: 위의 글은 실제 처리기가 모르는 칸에 내는 답이다.
  const session = { id: "s1", generation: 1 };
  const supervisor = createRequestReply({
    session: { context: () => ({ known: true, value: { session, inputJobId: RUN, callId: RUN } }), liveSession: () => ({ known: true, value: session }), processingInput: () => ({ known: true, value: RUN }) },
    stop: () => ({ known: true, stopped: false }),
    replies: {} as never,
  });
  expect(JSON.stringify((await supervisor.call({}, { text: "답", x: 1, purpose: "start" })).answer)).toBe(refusedFor("x"));
});

const START_NOTE = { text: "조사를 시작했어요", purpose: "start" };
const BLOCK_STARTED = { decision: "block", reason: NUDGE_STARTED };

test("시작 알림만 보낸 턴: 게시됐는지 몰라도 결과를 받아 답하라고 한 번만 되돌리고, 답 없이 다시 끝나면 놓아준다. 다음 턴에는 남지 않는다", async () => {
  expect(NUDGE_STARTED).toContain("worker_result로 받고, 그 답을 purpose 없이 request_reply 도구로 보내라.");
  expect(NUDGE_STARTED).toContain("그 알림에 이미 답을 담았거나, 이 말이 취소됐거나 기한이 지났으면 더 보내지 말고 끝내라.");
  for (const reply of [said({ outcome: "ok" }), said({ outcome: "unknown" }), { kind: "error", code: "timeout" }] as const) {
    const name = JSON.stringify(reply);
    const c = connector(async () => structuredClone(reply), { starts: true });
    await c.submit("p1");
    await c.model("request_reply", START_NOTE);
    expect(await c.stop("p1"), name).toEqual(BLOCK_STARTED);
    expect(await c.stop("p1"), name).toEqual({});
    expect(c.reports, name).toEqual([]);
    await c.model("request_reply", START_NOTE);
    expect(await c.stop("p1", true), name).toEqual({});
    expect(c.reports, name).toEqual([null]);
    expect(c.logs.at(-1), name).toBe("턴을 놓아준다(답 호출 0번, 되돌린 뒤)");
    await c.submit("p2");
    expect(await c.stop("p2"), name).toEqual(BLOCK);
  }
});

test("시작 알림을 보낸 턴: 답을 하나라도 보냈으면 차례와 상관없이 되돌리지 않는다", async () => {
  const answers = [{ text: "답" }, { text: "답", purpose: "answer" }];
  for (const order of answers.flatMap((answer) => [[START_NOTE, answer], [answer, START_NOTE]])) {
    const c = connector(undefined, { starts: true });
    await c.submit("p1");
    for (const args of order) await c.model("request_reply", args);
    expect(await c.stop("p1"), JSON.stringify(order)).toEqual({});
    expect(c.reports).toEqual([null]);
  }
});

test("게시 전에 거절된 시작 알림은 보낸 것으로 세지 않는다: 아무것도 보내지 않은 턴처럼 되돌리고, 오류로 끝나면 연결기가 실패 글을 하나 보낸다", async () => {
  const c = connector(async () => said({ outcome: "refused", tool: "request_reply", reason: "malformed_argument", field: null }), { starts: true });
  await c.submit("p1");
  await c.model("request_reply", START_NOTE);
  expect(await c.stop("p1")).toEqual(BLOCK);
  await c.fail("p1");
  expect(c.calls).toEqual([{ name: "request_reply", args: START_NOTE }, LOGIN_FAILED]);
});

test("시작 알림의 답을 기다리는 동안 턴이 끝나도 한 번 되돌리고, 오류로 끝나면 실패 글은 제어에 맡긴다", async () => {
  const pending = Promise.withResolvers<ToolReply>();
  const c = connector(() => pending.promise, { starts: true });
  await c.submit("p1");
  const waiting = c.model("request_reply", START_NOTE);
  expect(await c.stop("p1")).toEqual(BLOCK_STARTED);
  const ending = c.fail("p1");
  pending.resolve({ kind: "error", code: "timeout" });
  await Promise.all([waiting, ending]);
  expect(c.calls).toEqual([{ name: "request_reply", args: START_NOTE }]);
  expect(c.reports).toEqual(["authentication_failed"]);
});

test("실패 알림: 감독의 답이 늦어도 훅에는 바로 답한다", async () => {
  const pending = Promise.withResolvers<ToolReply>();
  const c = connector(() => pending.promise);
  await c.submit("p1");
  const failing = c.fail("p1");
  expect(c.calls).toEqual([LOGIN_FAILED]);
  expect(c.lines).toHaveLength(2);
  pending.resolve({ kind: "error", code: "timeout" });
  expect(await failing).toEqual({});
});

test("턴 끝 보고: 놓아준 턴은 null, 오류로 끝난 턴은 답 호출이 있었어도 정한 이름으로 알리고, 되돌린 턴은 끝날 때까지 알리지 않는다", async () => {
  const c = connector();
  await c.submit("p1");
  expect(await c.stop("p1")).toEqual(BLOCK);
  expect(c.reports).toEqual([]);
  await c.stop("p1", true);
  expect(c.reports).toEqual([null]);
  await c.submit("p2");
  await c.model("request_reply", { text: "답" });
  await c.fail("p2", "rate_limit");
  await c.submit("p3");
  await c.fail("p3", "새 이름 비밀");
  expect(c.reports).toEqual([null, "rate_limit", "unknown"]);
});

// 제어는 이 보고로 세션을 끝낼 수 있다. 글보다 먼저 알리면 그 글이 거절된다.
test("턴 끝 보고: 실패를 알리는 글의 답을 받은 뒤에 알린다", async () => {
  const pending = Promise.withResolvers<ToolReply>();
  const c = connector(() => pending.promise);
  await c.submit("p1");
  const failing = c.fail("p1");
  await Bun.sleep(20);
  expect(c.calls).toEqual([LOGIN_FAILED]);
  expect(c.reports).toEqual([]);
  pending.resolve({ kind: "error", code: "timeout" });
  await failing;
  expect(c.reports).toEqual(["authentication_failed"]);
});

test("기록: 도구마다 결과 이름 한 줄이고 인자·결과·모델이 고른 이름은 싣지 않는다", async () => {
  const replies: ToolReply[] = [
    { kind: "result", value: new TextEncoder().encode('{"outcome":"ok","note":"비밀"}') },
    { kind: "result", value: new TextEncoder().encode('{"outcome":"refused","note":"비밀"}') },
    { kind: "error", code: "control_unavailable" },
  ];
  const c = connector(async () => replies.shift()!);
  for (let n = 0; n < 3; n += 1) await c.model("request_reply", { text: "비밀" });
  await c.model("비밀");
  await c.model("request_reply", "비밀");
  expect(c.logs).toEqual([
    "도구 request_reply: 답을 받았다",
    "도구 request_reply: 감독의 답이 refused다",
    "도구 request_reply: control_unavailable",
    "모르는 도구 호출을 거절했다",
    "도구 request_reply: 인자가 객체가 아니다",
  ]);
});

test("기록: podLog는 준 자리에 덧붙이고, 쓰지 못하면 파일을 만들지 않고 자기 표준 오류에 쓴다", () => {
  const dir = mkdtempSync(join(tmpdir(), "olive-pod-log-"));
  const stderr = spyOn(console, "error").mockImplementation(() => undefined);
  try {
    const path = join(dir, "stderr");
    writeFileSync(path, "앞 줄\n");
    podLog("하나", path);
    podLog("둘", path);
    expect(readFileSync(path, "utf8")).toBe("앞 줄\nolive body-mcp: 하나\nolive body-mcp: 둘\n");
    expect(stderr).not.toHaveBeenCalled();
    const absent = join(dir, "absent");
    podLog("셋", absent);
    expect(existsSync(absent)).toBe(false);
    expect(stderr.mock.calls).toEqual([["olive body-mcp: 셋"]]);
  } finally {
    stderr.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  }
});

// 멈추는 결함은 동기 쓰기라 이 프로세스에서 부르면 시험의 제한 시간도 듣지 않는다. 그래서 자식에서 부르고 자식의 제한 시간으로 가른다.
test("기록: podLog는 아무도 읽지 않아 가득 찬 파이프에서 멈추지 않고 자기 표준 오류에 쓰며, 자리가 나면 다시 파이프에 쓴다", () => {
  const dir = mkdtempSync(join(tmpdir(), "olive-pod-log-pipe-"));
  const path = join(dir, "pipe");
  expect(Bun.spawnSync(["mkfifo", path]).exitCode).toBe(0);
  const pipe = openSync(path, constants.O_RDWR | constants.O_NONBLOCK);
  const log = (line: string) => {
    const script = `import { podLog } from ${JSON.stringify(join(import.meta.dir, "../../src/main/body-mcp.ts"))}; podLog(${JSON.stringify(line)}, ${JSON.stringify(path)});`;
    const child = Bun.spawnSync([process.execPath, "-e", script], { env: { PATH: process.env.PATH ?? "" }, timeout: 10_000 });
    return { exitCode: child.exitCode, stderr: child.stderr.toString() };
  };
  const chunk = new Uint8Array(4096);
  try {
    let filled = 0;
    const fill = () => {
      for (;;) filled += writeSync(pipe, chunk);
    };
    expect(fill).toThrow(expect.objectContaining({ code: "EAGAIN" }));
    expect(filled).toBeGreaterThan(0);
    expect(log("하나")).toEqual({ exitCode: 0, stderr: "olive body-mcp: 하나\n" });
    for (let left = filled; left > 0; ) left -= readSync(pipe, chunk);
    expect(log("둘")).toEqual({ exitCode: 0, stderr: "" });
    expect(new TextDecoder().decode(chunk.subarray(0, readSync(pipe, chunk)))).toBe("olive body-mcp: 둘\n");
  } finally {
    closeSync(pipe);
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
