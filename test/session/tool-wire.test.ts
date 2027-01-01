// 도구 목록과 도구 소켓의 틀(src/session/tool-wire.ts), 도구 소켓의 상대 확인(tool-socket.ts), MCP 연결기 진입점의 기본 메시지.
// 기대값의 근거: 감독 처리기(src/supervisor/frontdoor/reply-tool.ts의 REQUEST_REPLY와 인자 검사, src/supervisor/scheduler/tools.ts의
// TOOL_NAMES와 parseStart·parseRef), 본체 관리 설정의 허용 목록(config/claude/managed-settings.json), 계약의 값 상한(VALUE_MAX_BYTES),
// MCP 명세 2025-06-18(initialize의 판 협상, ping, tools/list, JSON-RPC 오류 코드). 도구 목록은 본체 실행 파일에 감독 코드를 넣지 않으려고
// 따로 두므로, 감독 처리기와 이름·칸이 갈라지면 이 파일이 실패한다.
import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { VALUE_MAX_BYTES } from "../../src/contract/session-io/index.ts";
import { REPLY_PURPOSES } from "../../src/contract/v2/index.ts";
import { callTool } from "../../src/body/socket.ts";
import { AUTHOR, READING, RESEND_ERRORS, REVIEW } from "../../src/body/config.ts";
import { PROTOCOL_VERSIONS } from "../../src/body/mcp.ts";
import { ASK_FORGET, createEraseTool } from "../../src/supervisor/frontdoor/erase-tool.ts";
import { createPublicationTool, REQUEST_PUBLICATION } from "../../src/supervisor/frontdoor/publication-tool.ts";
import { createRequestReply, REQUEST_REPLY } from "../../src/supervisor/frontdoor/reply-tool.ts";
import { handleToolCall, TOOL_NAMES as SUPERVISOR_TOOLS } from "../../src/supervisor/scheduler/tools.ts";
import { createLearnTool, LEARN, type LearnAnswer } from "../../src/supervisor/learned/learn-tool.ts";
import { type LearnedPorts, LEARN_SENTENCE_CHARS } from "../../src/supervisor/learned/types.ts";
import { SEARCH_MEMORY } from "../../src/supervisor/memory/search-memory.ts";
import { serveTools } from "../../src/session/tool-socket.ts";
import { TARGET_NAMES } from "../../src/author/request.ts";
import { QUESTIONS, TARGET_KINDS } from "../../src/reader/request.ts";
import { READ_TARGET_NAMES } from "../../src/reader/targets.ts";
import {
  AUTHOR_TOOLS,
  decodeToolReply,
  decodeToolRequest,
  encodeToolReply,
  encodeToolRequest,
  NOT_POSTED,
  PUBLISH_TOOLS,
  TOOL_ERRORS,
  TOOL_NAMES,
  TOOL_REQUEST_MAX_BYTES,
  ToolFrameReader,
  TOOLS,
  withErasing,
  withKnowledge,
  withLearning,
  withMemory,
  withPulls,
  withReading,
  withStarts,
} from "../../src/session/tool-wire.ts";
import { readText } from "../files.ts";
import { scratch } from "../executor/support.ts";

const ME = process.getuid!();
const ROOT = join(import.meta.dir, "../..");
const cleanups: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const realTimer = (ms: number, fire: () => void) => {
  const handle = setTimeout(fire, ms);
  return () => clearTimeout(handle);
};

test("도구 목록: 이름은 감독에 처리기가 있는 것뿐이고, 게시 도구는 초안 PR이나 공개 PR 리뷰를 켠 목록에만, 지난 일을 찾는 도구, 배우는 도구, 지우기 확인을 부탁하는 도구는 저마다 그것을 켠 목록에만 있다. 관리 설정의 허용과 제어가 나르는 이름은 가장 넓은 목록과 같다", async () => {
  const base = [REQUEST_REPLY, ...SUPERVISOR_TOOLS].toSorted();
  const all = [...base, REQUEST_PUBLICATION].toSorted();
  const searching = [...all, SEARCH_MEMORY].toSorted();
  const learning = [...searching, LEARN].toSorted();
  const widest = [...learning, ASK_FORGET].toSorted();
  expect([TOOLS, AUTHOR_TOOLS, PUBLISH_TOOLS, withReading(TOOLS), withPulls(TOOLS), withPulls(PUBLISH_TOOLS), withMemory(TOOLS), withMemory(PUBLISH_TOOLS), withKnowledge(withMemory(PUBLISH_TOOLS)), withKnowledge(TOOLS), withLearning(withKnowledge(withMemory(PUBLISH_TOOLS))), withErasing(TOOLS), withErasing(withLearning(withKnowledge(withMemory(PUBLISH_TOOLS))))].map((tools) => tools.map((tool): string => tool.name).toSorted())).toEqual([base, base, all, base, all, all, [...base, SEARCH_MEMORY].toSorted(), searching, searching, base, learning, [...base, ASK_FORGET].toSorted(), widest]);
  const settings = JSON.parse(await readText("config/claude/managed-settings.json")) as { permissions: { allow: string[] } };
  expect(settings.permissions.allow.toSorted()).toEqual(widest.map((name) => `mcp__olive__${name}`).toSorted());
  expect(TOOL_NAMES.toSorted()).toEqual(widest);
});

// 감독 처리기가 인자를 거절한 이유와 칸. 문맥은 처리기가 인자를 보기 전의 확인을 모두 지나는 값이다.
const UUID = "00000000-0000-4000-8000-000000000001";
async function refusal(tool: string, args: Record<string, unknown>, more: { starts?: boolean } & Record<string, unknown> = {}): Promise<{ reason: string; field: string | null } | null> {
  if (tool === REQUEST_REPLY) {
    const reply = createRequestReply({
      session: {
        context: () => ({ known: true, value: { session: { id: "s1", generation: 1 }, inputJobId: UUID, callId: UUID } }),
        liveSession: () => ({ known: true, value: { id: "s1", generation: 1 } }),
        processingInput: () => ({ known: true, value: UUID }),
      },
      stop: () => ({ known: true, stopped: false }),
      ...(more.starts === undefined ? {} : { starts: more.starts }),
      replies: {} as never,
    });
    const answer = (await reply.call({}, args)).answer;
    return answer.outcome === "refused" ? { reason: answer.reason, field: answer.field } : null;
  }
  const answer = handleToolCall(
    tool,
    args,
    { session: { id: "s1", generation: 1 }, requestId: UUID, callId: UUID, now: Date.now(), stop: { known: true, stopped: false } },
    { ledger: {} as never, briefs: {} as never, policy: { judge: () => ({ known: false }) } as never, config: { purposeBriefMaxChars: 100 } as never, ...more },
  );
  return answer.outcome === "refused" ? { reason: answer.reason, field: answer.field } : null;
}

interface Schema {
  readonly properties: Record<string, Schema | { type: string }>;
  readonly required: readonly string[];
}
// 스키마의 칸을 모두 채운 인자(글 칸은 "x"). 감독의 세부 꼴 검사에서 거절되지만 칸 이름 검사는 지난다.
const filled = (schema: Schema): Record<string, unknown> =>
  Object.fromEntries(Object.entries(schema.properties).map(([key, inner]) => [key, "properties" in inner ? filled(inner) : "x"]));

test("지우기 확인을 켠 도구 목록: 끈 목록의 끝에 인자 없는 도구 하나를 더한 것이고, 감독도 칸이 하나라도 오면 거절한다", async () => {
  for (const off of [TOOLS, withLearning(withStarts(withKnowledge(withMemory(PUBLISH_TOOLS))))]) expect([withErasing(off).slice(0, -1), withErasing(off).at(-1)!.name]).toEqual([[...off], ASK_FORGET]);
  expect(withErasing(TOOLS).at(-1)!.inputSchema).toEqual({ type: "object", properties: {}, required: [], additionalProperties: false });
  const session = { id: "s1", generation: 1 };
  const tool = createEraseTool({
    session: { context: () => ({ known: true, value: { session, inputJobId: UUID, callId: UUID } }), liveSession: () => ({ known: true, value: session }), processingInput: () => ({ known: true, value: UUID }) },
    stop: () => ({ known: true, stopped: false }),
    outputs: {} as never,
    replyWaitMs: 1,
    monoNow: () => 0,
  });
  for (const field of ["text", "ref", "input_job_id", "target", "purpose"]) expect(await tool.call({}, { [field]: UUID })).toEqual({ outcome: "refused", tool: ASK_FORGET, reason: "unknown_field", field });
});

test("배우기를 켠 도구 목록: 끈 목록의 끝에 도구 하나를 더한 것이고, 칸과 상한과 종류의 이름이 감독의 처리기와 같다", async () => {
  for (const off of [TOOLS, withStarts(withKnowledge(withMemory(PUBLISH_TOOLS)))]) expect([withLearning(off).slice(0, -1), withLearning(off).at(-1)!.name]).toEqual([[...off], LEARN]);
  const { properties, required, additionalProperties } = withLearning(TOOLS).at(-1)!.inputSchema as unknown as { properties: Record<string, { maxLength?: number; maxItems?: number; enum?: unknown[]; items?: { maxLength: number }; description: string }>; required: string[]; additionalProperties: boolean };
  expect([Object.keys(properties), required, additionalProperties]).toEqual([["sentence", "kind", "basis", "replaces", "drop", "unmark", "list"], [], false]);
  // 부를 수 있는 턴까지만 있는 처리기. 인자를 지난 부탁은 그 뒤의 포트가 없어 모름으로 끝난다.
  const session = { id: UUID, generation: 1 };
  const turn = { stop: { stopped: false }, session: { sessionId: UUID, generation: 1 }, processing: UUID, input: { source: "admin", expiresAt: 2 } };
  const tool = createLearnTool({ ledger: { peekTurn: () => ({ known: true, value: turn }) }, clock: { peek: () => ({ state: "ok", at: 1 }) }, originOf: () => "admin", monoNow: () => 0, log: () => undefined } as unknown as LearnedPorts);
  const ask = async (args: object) => {
    const answer = (await tool.handlers[LEARN]!({ runId: UUID, session, inputJobId: UUID, callId: UUID, receivedAt: 1 }, args, 0, () => true)) as LearnAnswer;
    return answer.outcome === "refused" ? `${answer.reason} ${answer.field}` : answer.outcome;
  };
  const save = { sentence: "가".repeat(properties.sentence!.maxLength!), kind: "fact", basis: Array.from({ length: properties.basis!.maxItems! }, () => "나".repeat(properties.basis!.items!.maxLength)), replaces: "다".repeat(properties.replaces!.maxLength!) };
  for (const args of [save, ...properties.kind!.enum!.map((kind) => ({ ...save, kind })), { drop: UUID }, { unmark: UUID }, { list: properties.list!.enum![0] }]) expect([args, await ask(args)]).toEqual([args, "unknown"]);
  expect(properties.sentence!.maxLength).toBe(LEARN_SENTENCE_CHARS);
  expect(await ask({ ...save, sentence: `${save.sentence}가` })).toBe("sentence_not_allowed sentence");
  for (const [field, value] of [["kind", "other"], ["basis", [...save.basis, "나"]], ["basis", [`${save.basis[0]}나`]], ["basis", []], ["replaces", `${save.replaces}다`]] as const) expect([field, await ask({ ...save, [field]: value })]).toEqual([field, `malformed_argument ${field}`]);
  expect(await ask({ ...save, source: "x" })).toBe("unknown_field source");
  expect(properties.basis!.description).toContain("물은 문장은 빼고 옮긴다");
});

test("고치는 일을 켠 도구 목록: start_worker에 고를 수 있는 저장소 이름과 진단의 ref, 선택 칸 둘만 더 있고 감독이 받는 칸이다. 꺼진 목록에는 두 칸이 없다", async () => {
  for (const name of ["target", "diagnosis_ref"]) expect(JSON.stringify(TOOLS)).not.toContain(name);
  const same = AUTHOR_TOOLS.map((tool) => {
    if (tool.name !== "start_worker") return tool;
    const { target, diagnosis_ref, ...properties } = tool.inputSchema.properties as Record<string, unknown>;
    expect(diagnosis_ref).toEqual({ type: "string", description: expect.stringContaining(`role이 ${AUTHOR.role}이고`) });
    expect(target).toEqual({ type: "string", enum: [...TARGET_NAMES], description: expect.stringContaining(`role이 ${AUTHOR.role}일 때만`) });
    return { ...tool, inputSchema: { ...tool.inputSchema, properties } };
  });
  expect(JSON.stringify(same)).toBe(JSON.stringify(TOOLS));
  const full = { ...filled(AUTHOR_TOOLS.find(({ name }) => name === "start_worker")!.inputSchema as never), role: AUTHOR.role, target: TARGET_NAMES[0], task: { purpose: AUTHOR.purpose, brief: "x" } };
  const { diagnosis_ref: _, ...without } = full as Record<string, unknown>;
  // 뒤의 포트가 없어 모름으로 끝난다: 인자의 검사는 지났다.
  for (const args of [full, without]) expect(await refusal("start_worker", args, { author: {} })).toBeNull();
  // 작성을 켜지 않은 감독은 이 칸을 모르는 칸으로 거절한다.
  expect(await refusal("start_worker", { diagnosis_ref: UUID, role: "diagnosis", task: { purpose: "x", brief: "x" } })).toEqual({ reason: "unknown_field", field: "diagnosis_ref" });
});

test("초안 PR까지 켠 도구 목록: start_worker에 ref 칸이 더 있고 task가 선택이며, 게시 도구의 인자는 ref 하나다. 리뷰의 두 칸과 게시의 인자는 감독이 받는 꼴이다", async () => {
  const rest = (tools: readonly { name: string }[]) => tools.filter(({ name }) => name !== "start_worker" && name !== REQUEST_PUBLICATION);
  expect(rest(PUBLISH_TOOLS)).toEqual(rest(AUTHOR_TOOLS));
  const start = (tools: readonly { name: string; inputSchema: object }[]) => tools.find(({ name }) => name === "start_worker")!.inputSchema as { properties: Record<string, unknown>; required: string[] };
  const { ref, ...properties } = start(PUBLISH_TOOLS).properties;
  expect(ref).toEqual({ type: "string", description: expect.stringContaining(`role이 ${REVIEW.role}일 때만`) });
  expect({ ...start(PUBLISH_TOOLS), properties, required: ["role", "task"] }).toEqual(start(AUTHOR_TOOLS) as never);
  expect(start(PUBLISH_TOOLS).required).toEqual(["role"]);

  const known = <T>(value: T) => ({ known: true, value }) as const;
  const tool = createPublicationTool({
    session: { context: () => known({ session: { id: "s1", generation: 1 }, inputJobId: UUID, callId: UUID }), liveSession: () => known({ id: "s1", generation: 1 }), processingInput: () => known(UUID) },
    stop: () => ({ known: true, stopped: false }),
    work: () => ({ known: false }),
    artifacts: { read: () => ({ status: "unknown" }) },
    asked: async () => "unknown",
    outputs: { ledger: {}, gate: {} } as never,
    replyWaitMs: 1,
    monoNow: () => 0,
  });
  const schema = PUBLISH_TOOLS.find(({ name }) => name === REQUEST_PUBLICATION)!.inputSchema;
  expect(schema as object).toEqual({ type: "object", properties: { ref: { type: "string" } }, required: ["ref"], additionalProperties: false });
  expect(await tool.call({}, { ref: UUID })).toMatchObject({ outcome: "unknown" });
  expect(await tool.call({}, {})).toMatchObject({ reason: "malformed_argument", field: "ref" });
  for (const field of ["approval", "approved", "receipt", "repository"]) expect(await tool.call({}, { ref: UUID, [field]: "x" })).toMatchObject({ reason: "unknown_field", field });
});

test("격리 읽기를 켠 도구 목록: start_worker에만 읽기의 칸이 더해지고 그 밖의 도구와 role의 칸은 그대로다. 읽기의 칸은 닫힌 이름과 번호뿐이고 감독이 받는 다섯 칸이다", async () => {
  type Start = { properties: Record<string, { type: string; enum?: readonly string[]; description?: string }>; required: readonly string[]; additionalProperties: boolean };
  const start = (tools: readonly { name: string; inputSchema: object }[]) => tools.find(({ name }) => name === "start_worker")!.inputSchema as Start;
  for (const [off, more] of [[TOOLS, []], [AUTHOR_TOOLS, ["diagnosis_ref"]], [PUBLISH_TOOLS, ["diagnosis_ref", "ref"]]] as const) {
    const before = JSON.stringify(off);
    const on = withReading(off);
    expect(JSON.stringify(off)).toBe(before);
    const rest = (tools: readonly { name: string }[]) => tools.filter(({ name }) => name !== "start_worker");
    expect(JSON.stringify(rest(on))).toBe(JSON.stringify(rest(off)));
    const { properties, required, additionalProperties } = start(on);
    expect([Object.keys(properties).toSorted(), required, additionalProperties]).toEqual([["kind", "number", "question", "role", "target", "task", ...more].toSorted(), ["role"], false]);
    expect(properties.role as object).toEqual(start(off).properties.role!);
    // 진단과 변경의 부탁에 드는 칸은 설명만 바뀐다.
    const { description, ...task } = properties.task!;
    expect(task as object).toEqual(start(off).properties.task!);
    expect(description).toContain(READING.role);
    expect(description!.includes(REVIEW.role)).toBe((more as readonly string[]).includes("ref"));
    expect(properties.target).toEqual({ type: "string", enum: expect.any(Array), description: expect.stringContaining(READING.role) });
    expect(new Set(properties.target!.enum)).toEqual(new Set([...(off === TOOLS ? [] : TARGET_NAMES), ...READ_TARGET_NAMES]));
    expect(properties.number as object).toEqual({ type: "integer", minimum: 1, description: expect.stringContaining(`role이 ${READING.role}일 때만`) });
    // 넣지 않은 부탁은 PR이다. 이 말이 빠지면 모델이 이슈의 번호만 넣고 PR을 읽힌다.
    expect(properties.kind as object).toEqual({ type: "string", enum: [...TARGET_KINDS], description: expect.stringContaining("넣지 않으면 PR이다") });
    expect(properties.kind!.description).toContain(`role이 ${READING.role}일 때만`);
    expect(properties.question as object).toEqual({ type: "string", enum: [...QUESTIONS], description: expect.stringContaining(`role이 ${READING.role}일 때만`) });
    // 읽기의 부탁에는 task가 없다. 다른 role에 늘 있어야 한다는 말이 남으면 모델이 읽기에도 task를 붙여 거절당한다.
    if (properties.ref !== undefined) expect(properties.ref.description).not.toContain("task");
  }
  // 켠 감독이 받는 칸과 견준다. 장부가 없어 인자를 지난 부탁은 거절이 아니라 모름으로 끝난다.
  const ports = { reader: { admit: () => ({ known: false }) } };
  const args: Record<string, unknown> = { role: READING.role, target: READ_TARGET_NAMES[0], number: 7, question: QUESTIONS[0] };
  expect(await refusal("start_worker", args, ports)).toBeNull();
  for (const field of ["target", "number", "question"]) {
    const { [field]: _, ...rest } = args;
    expect(await refusal("start_worker", rest, ports), field).toEqual({ reason: "malformed_argument", field });
  }
  for (const kind of TARGET_KINDS) expect(await refusal("start_worker", { ...args, kind }, ports), kind).toBeNull();
  for (const field of ["task", "ref"]) expect(await refusal("start_worker", { ...args, [field]: "x" }, ports), field).toEqual({ reason: "unknown_field", field });
});

test("공개 PR 리뷰를 켠 도구 목록: start_worker에만 저장소와 번호의 칸이 더해지고, 끈 목록은 바이트까지 그대로다. 더한 칸은 켠 감독이 받는 두 칸이고 글이나 커밋의 칸은 없다", async () => {
  type Start = { properties: Record<string, { type: string; minimum?: number; description?: string }>; required: readonly string[]; additionalProperties: boolean };
  const start = (tools: readonly { name: string; inputSchema: object }[]) => tools.find(({ name }) => name === "start_worker")!.inputSchema as Start;
  for (const off of [TOOLS, AUTHOR_TOOLS, PUBLISH_TOOLS, withReading(TOOLS), withReading(PUBLISH_TOOLS)]) {
    const before = JSON.stringify(off);
    const on = withPulls(off);
    expect(JSON.stringify(off)).toBe(before);
    const rest = (tools: readonly { name: string }[]) => tools.filter(({ name }) => name !== "start_worker" && name !== REQUEST_PUBLICATION);
    expect(JSON.stringify(rest(on))).toBe(JSON.stringify(rest(off)));
    // 끝난 리뷰를 달아 달라는 부탁도 인자는 작업의 ref 하나다. 초안 PR을 켠 목록에서는 같은 도구의 설명이 둘을 말한다.
    const publishing = on.filter(({ name }) => name === REQUEST_PUBLICATION);
    expect<unknown>(publishing.map(({ inputSchema }) => inputSchema)).toEqual([{ type: "object", properties: { ref: { type: "string" } }, required: ["ref"], additionalProperties: false }]);
    expect(["초안 PR", "공개 PR 리뷰"].map((word) => publishing[0]!.description.includes(word))).toEqual([off.some(({ name }) => name === REQUEST_PUBLICATION), true]);
    const [{ properties, required, additionalProperties }, old] = [start(on), start(off).properties];
    expect([Object.keys(properties).toSorted(), required, additionalProperties]).toEqual([[...new Set([...Object.keys(old), "repository", "number"])].toSorted(), ["role"], false]);
    for (const [name, field] of Object.entries(old)) if (!["task", "ref", "number"].includes(name)) expect([name, properties[name]]).toEqual([name, field]);
    // 다른 부탁에 드는 칸은 설명만 바뀐다. 번호는 읽기와 함께 쓰는 한 칸이다.
    const plain = ({ description: _, ...field }: { description?: string }) => field;
    for (const name of ["task", "ref", "number"]) if (old[name] !== undefined) expect([name, plain(properties[name]!)]).toEqual([name, plain(old[name]!)]);
    expect(properties.task!.description).toContain(`${REVIEW.role}이면 넣지 않는다`);
    expect(properties.task!.description!.includes(READING.role)).toBe(old.number !== undefined);
    expect(properties.number!.description!.includes(READING.role)).toBe(old.number !== undefined);
    expect(properties.repository as object).toEqual({ type: "string", description: expect.stringContaining(`role이 ${REVIEW.role}이고 공개 PR을 리뷰할 때만`) });
    if (old.ref !== undefined) expect(properties.ref!.description).toContain("맡긴 변경을 리뷰할 때만");
  }
  const ports = { pull: { admit: () => ({ known: false }) } };
  const args: Record<string, unknown> = { role: REVIEW.role, repository: "example-org/example-app", number: 12 };
  expect(await refusal("start_worker", args, ports)).toBeNull();
  for (const field of ["repository", "number"]) {
    const { [field]: _, ...rest } = args;
    expect(await refusal("start_worker", rest, ports), field).toEqual({ reason: "malformed_argument", field });
  }
  for (const field of ["ref", "task", "target", "question"]) expect(await refusal("start_worker", { ...args, [field]: "x" }, ports), field).toEqual({ reason: "unknown_field", field });
});

test("시작 알림의 목적을 켠 도구 목록: request_reply에만 선택 칸 하나가 더해지고 끈 목록은 바이트까지 그대로다. 고를 수 있는 값은 계약의 목적과 같고 켠 감독이 받는 값이다", async () => {
  for (const off of [TOOLS, AUTHOR_TOOLS, PUBLISH_TOOLS, withPulls(withReading(PUBLISH_TOOLS))]) {
    const before = JSON.stringify(off);
    const on = withStarts(off);
    expect(JSON.stringify(off)).toBe(before);
    const pick = (tools: readonly { name: string }[], own: boolean) => tools.filter(({ name }) => (name === REQUEST_REPLY) === own);
    expect(JSON.stringify(pick(on, false))).toBe(JSON.stringify(pick(off, false)));
    const [now, old] = [on, off].map((tools) => tools.find(({ name }) => name === REQUEST_REPLY)!.inputSchema as { properties: Record<string, unknown>; required: string[] });
    const { purpose, ...properties } = now!.properties;
    expect({ ...now, properties }).toEqual(old as never);
    expect(purpose).toEqual({ type: "string", enum: [...REPLY_PURPOSES], description: expect.stringMatching(/결과를 담은 글, 되묻는 글.*answer/) });
  }
  // 글이 비어 거절된다: 목적의 검사는 지났다.
  for (const purpose of REPLY_PURPOSES) expect(await refusal(REQUEST_REPLY, { text: "", purpose }, { starts: true })).toEqual({ reason: "malformed_argument", field: "text" });
  expect(await refusal(REQUEST_REPLY, { text: "", purpose: "Start" }, { starts: true })).toEqual({ reason: "malformed_argument", field: "purpose" });
});

test("도구 목록: 각 도구의 필수 칸·닫힌 객체가 감독 처리기의 인자 검사와 같다", async () => {
  for (const tool of TOOLS) {
    const schema = tool.inputSchema as unknown as Schema;
    const objects: { path: string; schema: Schema }[] = [{ path: "", schema }];
    for (const [key, inner] of Object.entries(schema.properties)) if ("properties" in inner) objects.push({ path: key, schema: inner });
    for (const { path, schema: object } of objects) {
      const at = (key: string) => (path === "" ? key : `${path}.${key}`);
      const place = (args: Record<string, unknown>, value: Record<string, unknown>) => (path === "" ? value : { ...args, [path]: value });
      const base = filled(schema);
      const inner = (path === "" ? base : base[path]) as Record<string, unknown>;
      // 스키마의 필수 칸을 빼면 감독도 그 칸으로 거절한다.
      for (const key of object.required) {
        const { [key]: _, ...rest } = inner;
        expect(await refusal(tool.name, place(base, rest)), `${tool.name} ${at(key)}`).toEqual({ reason: "malformed_argument", field: at(key) });
      }
      // 스키마 밖의 칸은 감독도 모르는 칸으로 거절한다(additionalProperties false).
      expect(await refusal(tool.name, place(base, { ...inner, zz_extra: "x" })), `${tool.name} ${at("zz_extra")}`).toEqual({ reason: "unknown_field", field: at("zz_extra") });
      expect((object as unknown as { additionalProperties: unknown }).additionalProperties).toBe(false);
      // 스키마의 칸은 모두 감독이 아는 칸이다(채운 인자는 모르는 칸으로 거절되지 않는다).
      expect((await refusal(tool.name, base))?.reason, tool.name).not.toBe("unknown_field");
    }
  }
});

test("도구 소켓 틀: 요청·답이 왕복하고, 상한·꼴이 틀린 틀은 받지 않는다", () => {
  const args = new TextEncoder().encode('{"ref":"x"}');
  const request = encodeToolRequest("worker_status", args);
  const reader = new ToolFrameReader(TOOL_REQUEST_MAX_BYTES);
  expect(reader.push(request.subarray(0, 3))).toBeNull();
  const body = reader.push(request.subarray(3));
  expect(body).toBeInstanceOf(Uint8Array);
  const decoded = decodeToolRequest(body as Uint8Array)!;
  expect(decoded.name).toBe("worker_status");
  expect(new TextDecoder().decode(decoded.args)).toBe('{"ref":"x"}');
  // 이름 꼴(계약 TOOL_NAME)이 아니면 null.
  expect(decodeToolRequest(encodeToolRequest("Bad-Name", args).subarray(4))).toBeNull();
  // 길이 칸이 상한을 넘으면 too_large, 틀 뒤에 바이트가 더 오면 invalid.
  const big = new Uint8Array(4);
  new DataView(big.buffer).setUint32(0, TOOL_REQUEST_MAX_BYTES + 1, false);
  expect(new ToolFrameReader(TOOL_REQUEST_MAX_BYTES).push(big)).toBe("too_large");
  expect(new ToolFrameReader(TOOL_REQUEST_MAX_BYTES).push(Uint8Array.of(...request, 0))).toBe("invalid");
  expect(TOOL_REQUEST_MAX_BYTES).toBe(1 + 64 + VALUE_MAX_BYTES);
  for (const code of TOOL_ERRORS) expect(decodeToolReply(encodeToolReply({ kind: "error", code }).subarray(4))).toEqual({ kind: "error", code });
  expect(decodeToolReply(Uint8Array.of(1, ...new TextEncoder().encode("nope")))).toBeNull();
  expect(new Set(TOOL_ERRORS).size).toBe(TOOL_ERRORS.length);
});

test("도구 소켓: 상대 uid가 본체 uid가 아니면 요청을 읽지 않고 아무 바이트도 쓰지 않고 닫는다", async () => {
  const dir = scratch("olive-tool-socket-");
  const path = join(dir, "tool.sock");
  const calls: string[] = [];
  const refused: string[] = [];
  const socket = serveTools({
    path,
    mode: 0o600,
    uid: ME + 1,
    chmod: chmodSync,
    setTimer: realTimer,
    onCall: async (name) => {
      calls.push(name);
      return { kind: "error", code: "busy" };
    },
    onRefused: (reason) => refused.push(reason),
  });
  cleanups.push(() => socket.close());
  expect(await callTool(path, encodeToolRequest("worker_status", new TextEncoder().encode("{}")))).toEqual({ kind: "error", code: "control_unavailable" });
  expect(calls).toEqual([]);
  expect(refused).toEqual(["peer_mismatch"]);
});

test("MCP 연결기: 판 협상·ping·도구 목록·알림 무답·모르는 메서드·깨진 줄, 도구 소켓이 없으면 control_unavailable", async () => {
  const relay = scratch("olive-body-mcp-");
  mkdirSync(join(relay, "0".repeat(32)));
  const proc = Bun.spawn([process.execPath, join(ROOT, "src/main/body-mcp.ts"), relay], { stdin: "pipe", stdout: "pipe", stderr: "pipe", env: {} });
  const lines = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "0" } } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "ping" },
    { jsonrpc: "2.0", id: 3, method: "tools/list" },
    { jsonrpc: "2.0", id: 4, method: "resources/list" },
    { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "worker_status", arguments: { ref: randomUUID() } } },
    { jsonrpc: "2.0", id: 6, method: "initialize", params: { protocolVersion: "1999-01-01" } },
  ].map((line) => JSON.stringify(line));
  proc.stdin.write(`${lines.join("\n")}\n{broken\n`);
  proc.stdin.end();
  expect(await proc.exited).toBe(0);
  const out = (await new Response(proc.stdout).text())
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  const byId = new Map(out.map((message) => [message.id, message]));
  // 알림 하나에는 답이 없다: 요청 여섯 + 깨진 줄 하나.
  expect(out).toHaveLength(7);
  expect(byId.get(1)!.result).toEqual({ protocolVersion: "2024-11-05", capabilities: { tools: { listChanged: false } }, serverInfo: { name: "olive", version: "1" } });
  expect(byId.get(2)!.result).toEqual({});
  expect(JSON.parse(JSON.stringify((byId.get(3)!.result as { tools: unknown }).tools))).toEqual(JSON.parse(JSON.stringify(TOOLS)));
  expect(byId.get(4)!.error).toMatchObject({ code: -32601 });
  expect(byId.get(5)!.result).toEqual({ content: [{ type: "text", text: '{"error":"control_unavailable"}' }], isError: true });
  expect((byId.get(6)!.result as { protocolVersion: string }).protocolVersion).toBe(PROTOCOL_VERSIONS[0]);
  expect(byId.get(null)!.error).toMatchObject({ code: -32700 });
});

test("대조: 답한 것으로 세지 않는 이름은 지시가 모델에게 다시 보내라고 알리는 이름과 같다", () => {
  expect([...NOT_POSTED].sort()).toEqual(Object.values(RESEND_ERRORS).flat().sort());
});
