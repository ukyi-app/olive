// 본체의 MCP 연결기(stdio MCP 서버, 설계 2.1·2.5): Claude가 관리 설정(config/claude/managed-mcp.json)으로 인자·환경 없이 띄운다.
// 도구 목록(src/session/tool-wire.ts의 TOOLS)을 내고, 호출마다 중계 폴더의 도구 소켓에 붙어 제어에 넘기고 답을 돌려준다.
// 감독·자격·저장소를 모른다. 실행·세대·처리 중 입력은 제어가 붙인다(모델 인자에서 오지 않는다).
//
// 프로토콜은 MCP 명세(modelcontextprotocol.io, 판 2025-06-18의 basic/lifecycle·basic/utilities/ping·server/tools·basic/transports의 stdio)에서
// 이 연결기에 필요한 가장 작은 부분만 따른다: 줄 하나에 JSON-RPC 2.0 메시지 하나, initialize·ping·tools/list·tools/call. 알림(id 없음)은
// 모두 받고 무시한다. 묶음(배열)·resources·prompts·로그·진행 알림·목록 바뀜 알림은 두지 않는다. 저장소에 MCP 구현·시험이 없어 이 명세가 근거다.
// - initialize: 요청한 판이 PROTOCOL_VERSIONS에 있으면 그 판, 없으면 첫째(가장 새 판)로 답한다(명세의 판 협상).
// - tools/call: 모르는 도구·객체가 아닌 인자는 JSON-RPC 오류 -32602(명세 "Error Handling"의 protocol error). 그 밖의 실패는 도구 오류
//   결과(isError true, 글은 {"error":<TOOL_ERRORS 이름>})이고 감독의 답은 그 JSON 그대로 글 하나다. 감독의 답이 거절·모름 꼴
//   (SUPERVISOR_FAILURES)이면 같은 글을 isError true로 싣는다(명세 "Error Handling"의 tool execution error).
// - 함정: 표준 출력은 MCP 메시지만 싣는다. 기록은 부른 쪽이 보낼 곳을 정한다(src/main/body-mcp.ts). 인자·결과와 모델이 고른 글자(모르는
//   도구 이름)를 기록에 넣지 않는다.
//
// 턴 표시: 모델이 글로만 답하면 사람에게 아무것도 가지 않는다. 턴의 끝은 관리 훅(config/claude/managed-settings.json)이, 답 도구를
// 불렀는지는 이 연결기가 알므로 훅이 이 연결기의 숨은 도구 둘을 부른다.
// - TURN_START(UserPromptSubmit): prompt_id가 바뀌었으면 답 호출 수와 되돌림 표시를 지운다. 사람이 끊은 턴에는 Stop이 오지 않아 끝에서만
//   지우면 다음 턴으로 샌다. 이 훅이 실패하면 앞 턴의 호출이 남아 되돌리지 않는 쪽으로 틀린다.
//   함정: 끊긴 턴 뒤에 줄 서 있던 턴이 이 훅 없이 시작해 답하고, 끝나기 전에 입력이 또 들어오면 그때 처음 본 id를 새 턴으로 알고 방금 한 답
//   호출을 지워 두 번 답한다. 제어는 도는 턴이 없을 때만 넣고 턴을 끊지 않아(src/session/body-port.ts) 사람이 터미널에서 직접 할 때의
//   일이다. 제어가 도는 턴에 넣거나 끊게 하려면 이 규칙부터 고친다.
//   함정: 도는 턴에 들어온 입력도 이 훅을 부르고, 그때 prompt_id는 도는 턴의 것이다(2.1.348 실측). id를 보지 않고 지우면 이미 답한 턴을
//   되돌려 두 번 답한다.
//   함정: 도구의 답이 120초를 넘으면 Claude Code는 그 호출을 뒤로 돌리고 턴을 끝낸 뒤, 답이 오면 사람의 입력 없이 새 prompt_id의 턴을 연다.
//   그 턴은 되돌림 대상이 되므로 제어의 기다림 상한(TOOL_WAIT_MS)이 그보다 짧아야 한다.
// - TURN_END: 이미 끝난 턴이나 지금 턴이 아닌 턴의 끝은 도는 턴의 표시를 건드리지 않고, 다음 말을 여는 끝(opens)이면 버린다. 세션을 끝내게 하는
//   실패는 어느 턴의 것이든 알린다. 알리지 않고 놓아준 턴(unreported)의 늦은 끝도 알리기만 한다.
//   버린 탓에 끝을 알리지 못한 턴은 제어가 기다린 뒤 까닭 모름으로 다룬다(src/session/input.ts).
// - TURN_END(Stop): 이번 턴의 답 호출이 0번이고 아직 되돌리지 않았으면 block으로 한 번 되돌린다. 호출은 답을 받은 때가 아니라 온 때 센다:
//   실패했거나 기다리는 호출도 이미 게시됐을 수 있어 되돌리면 두 번 답한다. 게시 전 거절이 확실한 호출(notPosted)만 그 답을 받은 때 도로 뺀다.
//   지우기 확인의 부탁(ask_forget)도 답 호출로 센다: 확인 글이 답이다. 이 호출은 ok가 아니면 모두 도로 뺀다.
//   시작 알림(purpose가 start)은 답이 아니라 따로 센다. 그것만 보낸 턴은 결과를 받아 답하라는 글(NUDGE_STARTED)로 되돌린다.
//   함정: 취소된 말이나 답을 start로 잘못 적은 말도 시작 알림만 보낸 턴으로 보인다. 연결기는 가르지 못해 그때는 그대로 끝내라고 글에 적는다.
//   되돌린 뒤의 Stop은 stop_hook_active가 참이다(2.1.348 실측). 되돌렸는데 참이 아니면 되돌린 그 훅이 다시 온 것이라 턴의 끝으로 보지 않는다.
//   함정: 턴 도중에 연결기가 죽으면 Claude Code는 이 훅을 부르며 새로 띄우고(2.1.348 실측), 새 연결기는 앞 호출을 모른다. 그래서 뜬 뒤 턴의
//   시작도 끝도 보지 못했으면 되돌리지 않는다. 앞 연결기가 되돌린 그 훅이 다시 온 것일 수도 있어 성공으로 알리지도 않는다: 알리면 뒤이은
//   실패의 글이 나가지 않고 다음 말이 그 세션에 들어간다. 되돌린 뒤의 Stop과 실패는 그 뒤에 와도 알린다. 새 연결기가 그 턴에 또 들어온
//   입력의 TURN_START를 받으면 시작을 본 것으로 알아 되돌릴 수 있다.
// - TURN_END(StopFailure): Claude Code는 이 훅의 답을 무시하고 그 턴을 다시 하지 않는다. 모델이 답할 수 없으므로, 답 호출이 0번이면 연결기가
//   request_reply로 정한 글(FAILURE_NOTICES)과 그 오류 이름(noticeArgs)을 보낸다. TURN_START로 시작을 본 턴의 첫 StopFailure에만 보낸다: 시작을 보지 못한 턴은 앞의 답
//   호출을 모르거나 사람의 입력이 연 턴이 아닐 수 있어, 보내면 한 입력에 글이 둘 나갈 수 있다.
//   시작 알림을 보낸 턴에는 보내지 않는다: 맡긴 일이 남은 말의 실패 글은 제어가 낸다(src/session/word.ts). 연결기가 먼저 보내면 제어는 내지 않고,
//   다시 부탁하라거나 GitHub에서 확인하라는 말이 빠진다.
//   함정: 제어는 호출을 받은 때 마지막으로 넣은 입력에 답을 묶는다. 늦게 보내면 다음 입력의 답이 되므로 이 훅 안에서 바로 보낸다.
// - 턴이 시작할 때와 끝날 때(놓아준 Stop과 모든 StopFailure, 위의 알리지 않는 Stop은 빼고) 제어에 알린다(TURN_REPORT). 제어는 이것으로
//   본체에 다음 말을 넣을지, 세션을 새로 열지 정한다(src/session/input.ts, src/session/failed-turns.ts). 함정: 실패를 알리는 글의 답을 받은 뒤에 알린다. 먼저 알리면 제어가 세션을 끝내면서 그 글을 거절할 수 있다.
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { VALUE_MAX_BYTES } from "../contract/session-io/index.ts";
import { STOP_FAILURE_ERRORS } from "../contract/v1/index.ts";
import { RUN_NAME, TOOL_SOCKET } from "../session/relay-layout.ts";
import { encodeToolRequest, notPosted, supervisorFailure, ASK_FORGET_TOOL, AUTHOR_TOOLS, type ListedTool, PUBLISH_TOOLS, TOOLS, type ToolError, type ToolName, type ToolReply, withErasing, withKnowledge, withLearning, withMemory, withPulls, withReading, withStarts } from "../session/tool-wire.ts";
import { encodeTurnReport, FAILURE_KINDS, FAILURE_NOTICES, noticeArgs, opens, TURN_FAILURE_FIELD, TURN_REPORT, turnIdOf, type TurnReport } from "../session/turn-report.ts";
import { AUTHOR, type BodySwitches, READING, REVIEW } from "./config.ts";
import { callTool } from "./socket.ts";

export const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;
export const SERVER_INFO = { name: "olive", version: "1" } as const;

// JSON-RPC 2.0의 오류 코드(명세 jsonrpc.org/specification).
export const RPC = { parse: -32700, invalid: -32600, method: -32601, params: -32602 } as const;

// 켠 일(BodySwitches)에 따라 도구 목록과, 모르는 도구로 거절하는 부탁이 달라진다.
export interface McpDeps extends BodySwitches {
  call(name: string, args: Uint8Array): Promise<ToolReply>;
  // 턴 하나의 시작이나 끝을 제어에 알린다.
  report(report: TurnReport): Promise<ToolReply>;
  // 표준 출력에 줄 하나(끝의 줄바꿈 없이).
  write(line: string): void;
  log(line: string): void;
}

type Id = string | number;
// 관리 훅만 부르는 도구. tools/list에 없어 모델에게 보이지 않는다. 모델의 호출에는 _meta의 MODEL_CALL_META가 있고 훅의 호출에는 없어
// (2.1.348 실측) 모델이 이름을 대고 부르면 모르는 도구로 거절한다. 훅의 서버·도구 이름이 갈라지면 test/config/claude-managed.test.ts가 실패한다.
export const TURN_START = "turn_start";
export const TURN_END = "turn_end";
export const MODEL_CALL_META = "claudecode/toolUseId";
const REPLY_TOOL = "request_reply" satisfies ToolName;
const START_TOOL = "start_worker" satisfies ToolName;
export const NUDGE = "방금 쓴 글은 사람에게 보이지 않는다. 그 답을 request_reply 도구로 보내라.";
export const NUDGE_STARTED =
  "시작 알림은 답이 아니다. 맡긴 일의 결과를 아직 받지 않았으면 worker_result로 받고, 그 답을 purpose 없이 request_reply 도구로 보내라. 그 알림에 이미 답을 담았거나, 이 말이 취소됐거나 기한이 지났으면 더 보내지 말고 끝내라.";

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isId = (value: unknown): value is Id => typeof value === "string" || (typeof value === "number" && Number.isInteger(value));

const toolError = (code: ToolError) => ({ content: [{ type: "text", text: JSON.stringify({ error: code }) }], isError: true });

export function createMcpServer(deps: McpDeps) {
  const listed: readonly ListedTool[] = deps.changes === undefined ? TOOLS : { author: AUTHOR_TOOLS, publish: PUBLISH_TOOLS }[deps.changes];
  const readable = deps.reading === true ? withReading(listed) : listed;
  const working = deps.pulls === true ? withPulls(readable) : readable;
  const searchable = deps.memory === true ? withMemory(working) : working;
  const knowing = deps.knowledge === true ? withKnowledge(searchable) : searchable;
  const starting = deps.starts === true ? withStarts(knowing) : knowing;
  const learning = deps.learn === true ? withLearning(starting) : starting;
  const tools = deps.forget === "ask" ? withErasing(learning) : learning;
  // 끈 역할의 부탁. start_worker는 모든 목록에 있어 이름만 보면 끈 본체의 부탁도 감독까지 간다.
  // 함정: 읽기를 켜면 start_worker에 저장소의 칸이 생겨 작성의 부탁도 스키마에 맞는다. 감독이 작성을 받고 있으면 접수되므로, 작성을 끈 본체는 여기서 막는다.
  const offRoles: readonly unknown[] = [
    ...(deps.reading === true ? [] : [READING.role]),
    ...(deps.reading === true && deps.changes === undefined ? [AUTHOR.role] : []),
  ];
  // 자체 리뷰와 공개 PR 리뷰는 역할이 같아 칸으로 가른다. 자체 리뷰는 게시 도구와 함께 켠다. 두 꼴이 섞였으면 둘 다 켰을 때만 감독에 보내 거절을 받는다.
  const reviewOff = (args: Record<string, unknown>) => {
    const isPull = Object.hasOwn(args, "repository") || Object.hasOwn(args, "number");
    const isSelf = !isPull || Object.hasOwn(args, "ref");
    return (isPull && deps.pulls !== true) || (isSelf && deps.changes !== "publish");
  };
  const roleOff = (name: string, args: unknown) => name === START_TOOL && isRecord(args) && (args.role === REVIEW.role ? reviewOff(args) : offRoles.includes(args.role));
  const answer = (id: Id | null, result: unknown) => deps.write(JSON.stringify({ jsonrpc: "2.0", id, result }));
  const error = (id: Id | null, code: number, message: string) => deps.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }));

  // 이번 턴의 prompt_id(훅이 아직 알리지 않았으면 null), 끝난 턴의 prompt_id, 이번 턴에 온 답 호출 수와 시작 알림 수(게시 전에 거절된 것은 뺀다), 되돌렸는지.
  let turn: string | null = null;
  const ended = new Set<string>();
  // 시작을 보지 못한 채 놓아주고 끝을 알리지 않은 턴. 끝난 턴에 들어 있어도 실패나 되돌린 뒤의 Stop이 오면 그때 알린다.
  let unreported: string | null = null;
  const unmarked = () => ({ replies: 0, starts: 0, nudged: false });
  let marks = unmarked();
  const clearTurn = () => {
    marks = unmarked();
  };
  // 줄 서 있던 입력의 턴은 TURN_START 없이 이어서 시작한다. 그래서 끝날 때 지우고, 다음 턴의 id는 처음 온 훅에서 안다.
  const endTurn = (prompt: string) => {
    clearTurn();
    ended.add(prompt);
    turn = null;
    unreported = null;
  };

  // 이번 턴의 앞부분을 이 연결기가 보지 못했다(턴 도중에 떴거나 첫 TURN_START가 닿지 않았다). 앞의 답 호출이 있었는지 모른다.
  const blind = () => turn === null && ended.size === 0;
  // 함정: 턴 끝의 줄은 homelab의 Vector(platform/observability/stack/vector/vector.yaml의 olive_turns)가 글자 그대로 읽어 경보로 바꾼다.
  // 시작 알림 수를 더하면 그 턴의 실패와 복구가 조용히 버려지므로 되돌리는 줄에만 적는다.
  const counted = (unseen: boolean) => (unseen ? `턴의 시작을 보지 못해 앞의 답 호출은 모름, 본 답 호출 ${marks.replies}번` : `답 호출 ${marks.replies}번`);

  // 훅의 답은 글 하나의 JSON이다. 빈 객체는 "그대로 간다"이다.
  const hookAnswer = (id: Id, value: object) => answer(id, { content: [{ type: "text", text: JSON.stringify(value) }], isError: false });

  async function turnStart(id: Id, args: Record<string, unknown>): Promise<void> {
    const prompt = turnIdOf(args.prompt_id);
    // 놓아준 턴에 입력이 또 들어왔으면 그 턴이 아직 돈다. 뒤에 세는 답 호출은 그 턴의 것이라 늦은 끝에서 지운다.
    if (turn === null && prompt === unreported) turn = prompt;
    if (prompt === null || ended.has(prompt)) return hookAnswer(id, {});
    if (turn !== null && prompt !== turn) clearTurn();
    turn = prompt;
    hookAnswer(id, {});
    return report({ event: "start", turn: prompt });
  }

  async function turnEnd(id: Id, args: Record<string, unknown>): Promise<void> {
    const prompt = turnIdOf(args.prompt_id);
    // Claude Code가 계약의 목록에 없는 이름으로 알리는 계정 확인 요구다. 모르는 이름으로 두면 관리자를 부르지 않는 글이 나간다.
    // 함정: 로그와 보고에도 account_on_hold로 남아 두 까닭을 가를 수 없다.
    const reason = args.error === "verification_required" ? "account_on_hold" : args.error;
    const known = STOP_FAILURE_ERRORS.find((name) => name === reason);
    const error = args.event === "StopFailure" ? (known ?? "unknown") : null;
    // 함정: 훅 설정의 ${stop_hook_active}는 글자 "true"로 올 수 있다.
    const active = String(args.stop_hook_active) === "true";
    const late = prompt !== null && prompt === unreported && (error !== null || active);
    // 함정: 늦은 끝이 왔을 때 turn이 null이면 그사이 센 답 호출은 다음 턴의 것일 수 있다. 지우면 이미 답한 턴에 글이 한 번 더 나간다.
    const mine = prompt !== null && (!ended.has(prompt) || (late && turn === prompt)) && (turn === null || turn === prompt);
    const unseen = late || blind();
    if (!mine && !late && opens(error)) {
      deps.log("지금 턴이 아닌 턴의 끝이라 버린다");
      return hookAnswer(id, {});
    }
    if (late) unreported = null;
    if (error !== null) {
      deps.log(`턴이 오류로 끝났다(StopFailure ${known ?? "모르는 이름"}, ${counted(unseen)})`);
      const unanswered = mine && !late && turn === prompt && marks.replies === 0 && marks.starts === 0;
      if (mine) endTurn(prompt);
      if (unanswered) deps.log("답 없이 끝난 턴이라 실패를 알리는 글을 보낸다");
      const sent = unanswered ? forward(REPLY_TOOL, noticeArgs(FAILURE_NOTICES[FAILURE_KINDS[error]], error)) : null;
      // 감독의 답은 훅의 시한보다 늦을 수 있다. Claude Code를 붙잡지 않는다.
      hookAnswer(id, {});
      await sent;
      return report({ event: "end", turn: prompt, error });
    }
    if (marks.nudged && !active) {
      deps.log("되돌린 훅이 다시 와서 턴의 끝으로 보지 않는다");
      return hookAnswer(id, {});
    }
    if (marks.replies === 0 && !active && !blind()) {
      marks.nudged = true;
      turn = prompt;
      const started = marks.starts > 0;
      deps.log(`${started ? "시작 알림만 보내고 " : ""}답 호출 없이 턴이 끝나 한 번 되돌린다`);
      return hookAnswer(id, { decision: "block", reason: started ? NUDGE_STARTED : NUDGE });
    }
    deps.log(`턴을 놓아준다(${counted(unseen)}${active ? ", 되돌린 뒤" : ""}${unseen && !active ? ", 끝은 알리지 않는다" : ""})`);
    if (mine) endTurn(prompt);
    hookAnswer(id, {});
    if (unseen && !active) return void (unreported = prompt);
    return report({ event: "end", turn: prompt, error: null });
  }

  // 보고마다 연결이 달라 함께 보내면 차례가 바뀔 수 있다. 앞 보고의 답을 받은 뒤에 보낸다.
  let reporting: Promise<void> = Promise.resolve();
  function report(value: TurnReport): Promise<void> {
    const send = async () => {
      const reply = await deps.report(value);
      if (reply.kind === "error") deps.log(`턴의 ${value.event === "start" ? "시작을" : "끝을"} 제어에 알리지 못했다(${reply.code})`);
    };
    return (reporting = reporting.then(send, send));
  }

  // 호출 하나를 제어에 넘기고 결과 이름을 남긴다. 돌려주는 것은 모델에게 줄 MCP 결과다. uncount는 게시 전 거절이 확실할 때 부른다.
  async function forward(name: string, bytes: Uint8Array, uncount: () => void = () => {}) {
    const reply = await deps.call(name, bytes);
    if (notPosted(name, reply)) uncount();
    if (reply.kind === "error") {
      deps.log(`도구 ${name}: ${reply.code}`);
      return toolError(reply.code);
    }
    const text = new TextDecoder().decode(reply.value);
    reply.value.fill(0);
    const failure = supervisorFailure(text);
    deps.log(`도구 ${name}: ${failure === null ? "답을 받았다" : `감독의 답이 ${failure}다`}`);
    return { content: [{ type: "text", text }], isError: failure !== null };
  }

  async function callTool(id: Id, params: Record<string, unknown>): Promise<void> {
    const name = params.name;
    const args = params.arguments ?? {};
    if ((name === TURN_START || name === TURN_END) && isRecord(args) && !(isRecord(params._meta) && MODEL_CALL_META in params._meta)) {
      return name === TURN_START ? turnStart(id, args) : turnEnd(id, args);
    }
    if (typeof name !== "string" || !tools.some((tool) => tool.name === name) || roleOff(name, args)) {
      deps.log("모르는 도구 호출을 거절했다");
      return error(id, RPC.params, "unknown tool");
    }
    // 답이 온 때는 다른 턴일 수 있어, 센 턴의 표시를 쥐고 그것만 고친다.
    const asked = name === REPLY_TOOL || name === ASK_FORGET_TOOL.name ? marks : unmarked();
    // 끈 본체가 목적을 적은 호출은 아래에서 거절하며 도로 뺀다.
    const kind = name === REPLY_TOOL && isRecord(args) && args.purpose === "start" ? "starts" : "replies";
    asked[kind] += 1;
    const uncount = () => void (asked[kind] -= 1);
    if (!isRecord(args)) {
      uncount();
      deps.log(`도구 ${name}: 인자가 객체가 아니다`);
      return error(id, RPC.params, "arguments must be an object");
    }
    // 감독은 이 칸을 실패한 턴의 까닭으로 읽는다. 모델이 쓴 것을 넘기면 지어낸 까닭이 남는다.
    if (name === REPLY_TOOL && Object.hasOwn(args, TURN_FAILURE_FIELD)) {
      uncount();
      deps.log(`도구 ${name}: bad_arguments`);
      return answer(id, toolError("bad_arguments"));
    }
    const bytes = new TextEncoder().encode(JSON.stringify(args));
    if (bytes.length > VALUE_MAX_BYTES) {
      bytes.fill(0);
      uncount();
      deps.log(`도구 ${name}: too_large`);
      return answer(id, toolError("too_large"));
    }
    // 끈 본체의 스키마에는 이 칸이 없지만 감독은 받는다. 넘기면 끈 본체의 글이 시작 알림으로 나갈 수 있어, 감독이 모르는 칸에 내는 거절을 여기서 낸다.
    // 함정: 칸만 빼고 넘기면 거절돼야 할 글이 게시된다. 감독처럼 먼저 온 모르는 칸을 댄다.
    if (name === REPLY_TOOL && deps.starts !== true && Object.hasOwn(args, "purpose")) {
      bytes.fill(0);
      uncount();
      deps.log(`도구 ${name}: unknown_field`);
      const field = Object.keys(args).find((key) => key !== "text");
      return answer(id, { content: [{ type: "text", text: JSON.stringify({ outcome: "refused", tool: name, reason: "unknown_field", field }) }], isError: true });
    }
    answer(id, await forward(name, bytes, uncount));
  }

  // 받은 줄 하나. tools/call은 답을 기다리는 동안 다음 줄을 막지 않도록 부른 쪽이 기다리지 않아도 된다.
  async function handle(line: string): Promise<void> {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return error(null, RPC.parse, "parse error");
    }
    if (!isRecord(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
      return error(isRecord(message) && isId(message.id) ? message.id : null, RPC.invalid, "invalid request");
    }
    // 알림(id 없음): notifications/initialized·cancelled 등. 답하지 않는다.
    if (!Object.hasOwn(message, "id")) return;
    const id = message.id;
    if (!isId(id)) return error(null, RPC.invalid, "invalid request");
    const params = message.params ?? {};
    if (!isRecord(params)) return error(id, RPC.params, "params must be an object");
    switch (message.method) {
      case "initialize": {
        const asked = params.protocolVersion;
        const version = (PROTOCOL_VERSIONS as readonly unknown[]).includes(asked) ? asked : PROTOCOL_VERSIONS[0];
        return answer(id, { protocolVersion: version, capabilities: { tools: { listChanged: false } }, serverInfo: SERVER_INFO });
      }
      case "ping":
        return answer(id, {});
      case "tools/list":
        return answer(id, { tools });
      case "tools/call":
        return callTool(id, params);
      default:
        return error(id, RPC.method, "method not found");
    }
  }

  return { handle };
}

export const reportRelayTurn = (relayDir: string, report: TurnReport): Promise<ToolReply> => callRelayTool(relayDir, TURN_REPORT, encodeTurnReport(report));

// 중계 폴더에서 도구 소켓 하나를 찾아 호출 하나를 넘긴다. 없거나 둘 이상이면 붙지 않는다(control_unavailable).
export async function callRelayTool(relayDir: string, name: string, args: Uint8Array): Promise<ToolReply> {
  const names = await readdir(relayDir).catch(() => [] as string[]);
  const found: string[] = [];
  for (const run of names) {
    if (!RUN_NAME.test(run)) continue;
    // 함정: Bun.file().exists()는 소켓 파일을 없는 것으로 본다.
    const path = join(relayDir, run, TOOL_SOCKET);
    if ((await stat(path).catch(() => null))?.isSocket() === true) found.push(path);
  }
  if (found.length !== 1) {
    args.fill(0);
    return { kind: "error", code: "control_unavailable" };
  }
  const request = encodeToolRequest(name, args);
  args.fill(0);
  return callTool(found[0]!, request);
}
