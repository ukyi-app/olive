// 본체 MCP 연결기(src/body/mcp.ts)가 감독의 답을 모델에게 싣는 꼴. 기대값의 근거: MCP 명세 2025-06-18 server/tools "Error Handling"
// (도구 실행 실패는 isError true), 감독의 거절 꼴(src/supervisor/dispatch/tool-calls.md "거절의 꼴", frontdoor/reply-tool.ts의 ReplyToolAnswer).
// 실제 도구 소켓을 거치는 한 바퀴는 test/session/tools.test.ts다.
import { expect, test } from "bun:test";
import { generateKeyPairSync, getRandomValues } from "node:crypto";
import { createMcpServer, SUPERVISOR_FAILURES, type SupervisorFailure } from "../../src/body/mcp.ts";
import { sealSessionEnvelope, valueDigestOf, verifySessionEnvelope } from "../../src/contract/session-io/index.ts";
import type { ToolReply } from "../../src/session/tool-wire.ts";
import { createToolCalls, type ToolCallNote, type ToolHandler } from "../../src/supervisor/dispatch/tool-calls.ts";
import type { ReplyToolAnswer } from "../../src/supervisor/frontdoor/reply-tool.ts";
import { id, NOW, SESSION_EXECUTOR } from "../ledger/helpers.ts";

type McpResult = { content: { type: string; text: string }[]; isError: boolean };
const RUN = id();

// 감독이 text를 답한 tools/call 하나의 MCP 결과.
async function answerFor(reply: ToolReply, name = "request_reply"): Promise<McpResult> {
  const lines: string[] = [];
  const server = createMcpServer({ call: async () => reply, write: (line) => lines.push(line), log: () => undefined });
  await server.handle(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } }));
  expect(lines).toHaveLength(1);
  return (JSON.parse(lines[0]!) as { result: McpResult }).result;
}
const supervisorSaid = (text: string) => answerFor({ kind: "result", value: new TextEncoder().encode(text) });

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
