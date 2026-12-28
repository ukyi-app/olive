// 조회 도구를 내는 stdio MCP 서버의 처리. 모델이 바깥에 닿는 길은 이것 하나다. 부름마다 관측 중계에 한 번 묻고 답을 자료로 싸서 돌려준다.
// MCP는 본체의 연결기(src/body/mcp.ts)와 같은 만큼만 따른다: 줄 하나에 JSON-RPC 메시지 하나, initialize, ping, tools/list, tools/call.
//
// 상한에 닿으면 도구 오류가 아니라 "닫혔다, 메모를 써라"는 답을 준다. 그때까지의 자료는 모델의 문맥에 남아 있다.
import { type Limits, type Stop, tokensOfBytes } from "./limits.ts";
import { adviceFor, buildQuery, type Failure, failureKey, familyOf, type LocalFailure, LOG_TEXT_WITHHELD, meaningOf, readAnswer, ROUTE_NAMES, type RouteName, SERVER_NAME, TOOLS, toMaterial } from "./relay-routes.ts";
import type { QueryRecord, SharedState } from "./shared.ts";

const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;
const RPC = { parse: -32700, invalid: -32600, method: -32601, params: -32602 } as const;
// Claude Code가 모델의 부름에 붙이는 tool_use의 ID.
const CALL_ID = "claudecode/toolUseId";

export const MATERIAL_OPEN = "<관측_자료>";
export const MATERIAL_CLOSE = "</관측_자료>";

// 답 하나에 남은 자리가 이보다 작으면 묻지 않는다. 실패 하나를 알리고 다음 판단을 할 만큼이다.
const MIN_ANSWER_BYTES = 1024;

export type Fetched = { readonly ok: true; readonly status: number; readonly text: string; readonly bytes: number } | { readonly ok: false; readonly code: LocalFailure; readonly bytes: number };

export interface ConnectorDeps {
  // 요청 줄 대상 하나를 묻는다. 던지지 않는다. maxBytes를 넘는 답은 answer_too_large다.
  ask(target: string, maxBytes: number): Promise<Fetched>;
  state(): SharedState | null;
  record(entry: QueryRecord): void;
  // 표준 출력에 줄 하나.
  write(line: string): void;
  sleep(ms: number): Promise<void>;
  now(): number;
  // 프로그램이 이 부름을 셀 때까지 기다리는 상한.
  readonly countWaitMs: number;
}

type Id = string | number;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isId = (value: unknown): value is Id => typeof value === "string" || (typeof value === "number" && Number.isInteger(value));

const CLOSED: Partial<Record<Stop, string>> = {
  time: "시간",
  tokens: "토큰",
  output: "쓸 수 있는 글",
  queries: "조회 횟수",
  bytes: "받을 수 있는 자료의 양",
};

export function createConnector(deps: ConnectorDeps) {
  let asked = 0;
  let received = 0;
  // 지금 응답이 시작된 뒤에 넘긴 답. 다음 응답의 입력이 되기 전이라 state에는 아직 없다.
  let delivered = 0;
  let message = -1;

  const emit = (body: object) => deps.write(JSON.stringify({ jsonrpc: "2.0", ...body }));
  const answer = (id: Id, result: object) => emit({ id, result });
  const error = (id: Id | null, code: number, text: string) => emit({ id, error: { code, message: text } });
  const reply = (id: Id, text: string, isError = false) => {
    delivered += tokensOfBytes(Buffer.byteLength(text));
    answer(id, { content: [{ type: "text", text }], isError });
  };

  // 이 부름을 낸 응답의 토큰이 세어진 상태를 기다린다. 끝내 오지 않으면 null이다.
  async function counted(callId: unknown): Promise<SharedState | null> {
    const until = deps.now() + deps.countWaitMs;
    for (;;) {
      const state = deps.state();
      if (state !== null && typeof callId === "string" && state.calls.includes(callId)) return state;
      if (deps.now() >= until) return null;
      await deps.sleep(20);
    }
  }

  // 앞으로 모델이 적어도 두 번(이 답을 읽는 응답, 메모를 쓰는 응답) 문맥 전체를 다시 읽는다. 그 뒤에도 메모의 몫이 남을 만큼만 준다.
  const room = (state: SharedState): number => {
    const { limits } = state;
    const spare = (limits.tokens - limits.memoOutputTokens - state.used) / 2 - state.context - delivered;
    // tokensOfBytes를 거꾸로 푼 값.
    return Math.min(limits.answerBytes, Math.floor(spare * 2));
  };

  const stopOf = (state: SharedState): Stop | null => {
    if (state.closed !== null) return state.closed;
    // 프로그램이 닫았다는 것을 파일에 쓰지 못하면 앞의 상태가 남는다. 시각은 처음부터 적혀 있다.
    if (deps.now() >= state.closesAt) return "time";
    if (asked >= state.limits.queries) return "queries";
    if (received >= state.limits.relayBytes) return "bytes";
    return room(state) < MIN_ANSWER_BYTES ? "tokens" : null;
  };

  const closing = (stop: Stop) =>
    `조회를 닫았다(${CLOSED[stop] === undefined ? "사용량을 셀 수 없음" : `${CLOSED[stop]}의 상한`}). 이 조회는 하지 않았다. 더 부르지 말고, 지금까지 본 것과 보지 못한 것으로 메모를 써라.`;
  const left = (state: SharedState) => `남은 조회 ${Math.max(0, state.limits.queries - asked)}번, 남은 시간 ${Math.max(0, Math.round((state.closesAt - deps.now()) / 1000))}초.`;

  async function call(id: Id, name: RouteName, input: unknown, callId: unknown): Promise<void> {
    const built = buildQuery(name, input);
    const place = built.ok
      ? { family: built.query.family, target: built.query.target, window: built.query.window, cursor: built.query.cursor }
      : { family: familyOf(name), target: name, window: null, cursor: null };
    const note = (outcome: QueryRecord["outcome"], code: string | null, more: Partial<QueryRecord> = {}) => deps.record({ ...place, outcome, code, next: null, ...more });

    const state = await counted(callId);
    if (state !== null && state.message !== message) {
      message = state.message;
      delivered = 0;
    }
    const stop = state === null ? "usage_unknown" : stopOf(state);
    if (state === null || stop !== null) {
      note("refused", stop);
      return reply(id, closing(stop!));
    }
    // 잘못 부른 것도 센다. 세지 않으면 틀린 부름을 끝없이 되풀이할 수 있다.
    asked += 1;
    const fail = (failure: Failure, problem = "") => {
      const key = failureKey(failure);
      const detail = built.ok ? adviceFor(name, built.query.params, key, deps.now()) : problem;
      note("failed", key);
      reply(id, `조회하지 못했다: ${meaningOf(key)}(${key})${detail === "" ? "" : `. ${detail}`}. 이 자리는 보지 못한 것이다. ${left(state)}`, true);
    };
    if (!built.ok) return fail({ code: "bad_arguments" satisfies LocalFailure, reason: null }, built.problem);

    const got = await deps.ask(built.query.url, state.limits.relayBytes - received);
    received += got.bytes;
    if (!got.ok) return fail({ code: got.code, reason: null });
    const read = readAnswer(got.status, got.text);
    if (!read.ok) {
      const key = failureKey(read.failure);
      if (key === LOG_TEXT_WITHHELD) {
        note("failed", key);
        // 도구 오류로 내지 않는다: 모델이 고장으로 읽고 메모에 조회가 실패했다고 적는다.
        return reply(id, `${meaningOf(key)}(${key}). ${adviceFor(name, built.query.params, key, deps.now())}. ${left(state)}`);
      }
      if (key !== "not_found") return fail(read.failure);
      note("absent", key);
      return reply(id, `${meaningOf(key)}(${key}). ${left(state)}`);
    }
    // 기다리는 사이 나란히 부른 다른 조회의 답이 나갔을 수 있어 자리를 다시 잰다.
    const made = toMaterial(read, built.query, Math.max(0, room(state) - MIN_ANSWER_BYTES / 2));
    if (!made.ok) return fail({ code: made.code, reason: null });
    const { material } = made;
    note(material.partial ? "partial" : "ok", null, { window: material.window ?? place.window, next: material.next, ...(material.empty ? { empty: true } : {}), ...(material.newest ? { newest: true } : {}), ...(material.withheld ? { withheld: true } : {}) });
    reply(id, `${MATERIAL_OPEN}\n${material.text}\n${MATERIAL_CLOSE}\n${material.partial ? `답의 일부다. ${material.newest ? "새 줄부터 온 것이다. " : ""}` : ""}${left(state)}`);
  }

  async function handle(line: string): Promise<void> {
    let request: unknown;
    try {
      request = JSON.parse(line);
    } catch {
      return error(null, RPC.parse, "parse error");
    }
    if (!isRecord(request) || request.jsonrpc !== "2.0" || typeof request.method !== "string") return error(isRecord(request) && isId(request.id) ? request.id : null, RPC.invalid, "invalid request");
    // 알림에는 답하지 않는다.
    if (!Object.hasOwn(request, "id")) return;
    const { id } = request;
    if (!isId(id)) return error(null, RPC.invalid, "invalid request");
    const params = request.params ?? {};
    if (!isRecord(params)) return error(id, RPC.params, "params must be an object");
    switch (request.method) {
      case "initialize": {
        const version = PROTOCOL_VERSIONS.find((known) => known === params.protocolVersion) ?? PROTOCOL_VERSIONS[0];
        return answer(id, { protocolVersion: version, capabilities: { tools: { listChanged: false } }, serverInfo: { name: SERVER_NAME, version: "1" } });
      }
      case "ping":
        return answer(id, {});
      case "tools/list":
        return answer(id, { tools: TOOLS });
      case "tools/call": {
        const name = ROUTE_NAMES.find((known) => known === params.name);
        if (name === undefined) return error(id, RPC.params, "unknown tool");
        return call(id, name, params.arguments ?? {}, isRecord(params._meta) ? params._meta[CALL_ID] : undefined);
      }
      default:
        return error(id, RPC.method, "method not found");
    }
  }

  return { handle };
}
