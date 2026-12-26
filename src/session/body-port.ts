// 본체 포트(start.ts의 BodyPort)의 실제 구현 중 제어 컨테이너 쪽(설계 2.3의 4~8, J7, D-259). 차례:
//   실행 폴더 → hc core(hc serve) → core 소켓이 생김 → 중계 터미널(hc run, 프로그램은 relay-serve.ts) → 중계 소켓이 생김 → 자격 소켓으로 본체 init에게
//   자격 값 한 번 → hc get으로 그 터미널의 첫 idle을 봄 → started.
//
// - hc 명령의 계획은 설정 값(hc 실행 파일 경로, 폴더)과 이 파일의 고정 argv로만 만든다. 환경은 PATH·HOME·TMPDIR과 core 소켓 자리를
//   정하는 XDG_RUNTIME_DIR·HC_SESSION뿐이고 자격이 없다. core 소켓은 <XDG_RUNTIME_DIR>/herdr-core/<HC_SESSION>.sock이다(측정 차트 o10m의 lib.sh).
//   중계 터미널의 argv는 중계 소켓 경로와 본체 uid만 싣는다(hc가 terminals.json에 남긴다).
// - 자격 값은 자격 소켓으로만 나간다. 디스크·로그·argv·환경에 쓰지 않는다. 로그에는 결과 이름과 상대 pid·uid만 남긴다.
// - 중계는 자격보다 먼저 연다: 본체 init은 자격을 받은 뒤 중계 소켓을 상한(BODY_TIMING.relayWaitMs) 안에 찾는다.
// - started: 본체 uid가 값을 다 받았고, hc가 중계 터미널에서 본체가 낸 첫 idle을 봤고(firstIdle), core가 살아 있다.
//   이 포트에는 자체 상한이 없다. 부른 쪽(start.ts)이 bodyStartWaitMs로 signal을 끊는다.
// - 띄우지 못하면 core를 끝내고(아래 "core 끝내기") 서로 다른 이름(BodyFailure)으로 돌려준다. 부른 쪽은 모두 같은
//   report_session_broken(main_exited)로 잇고 이름은 로그에만 남긴다.
// - 실행 폴더는 실행 중에 지우지 않는다. 앞 세대의 폴더는 새 세대가 처음 뜰 때 조립이 sweep으로 지운다(sweep.ts, 설계 4.2).
// - 깨짐 감시(watch.ts): started 뒤 core의 끝과 중계 프로그램이 남긴 relay.end를 보고 그 근거를 started의 broken으로 돌려준다.
//   stop은 core를 끝내기 전에 감시를 먼저 거둔다(스스로 끝낸 core를 깨짐으로 보지 않는다).
//   options.listeners가 있으면 그 간격으로 파드 네트워크의 수신점도 본다(D-250, listeners.ts). 찾았거나 확인하지 못하면 core를 끝내
//   중계 터미널을 끊는다(넣기·도구 호출도 함께 닫힌다).
// - core 끝내기(endCore): core 소켓이 생긴 뒤 core가 살아 있으면 먼저 hc server stop을 띄우고 SERVER_STOP_WAIT_MS 안에 core가 끝나기를 기다린다. hc 0.1.23은
//   core(hc serve)가 SIGTERM으로 끝나도 터미널을 쥔 holder(herdr-core hold)와 그 프로그램(중계)을 남기고, server stop이면 core·holder·
//   프로그램이 함께 끝난다(실측, README "본체 포트(제어 쪽)"). server stop을 띄우지 못했거나 유예 안에 core가 끝나지 않으면 띄운 핸들로
//   SIGTERM, 유예 뒤 SIGKILL이고 이때는 중계 터미널이 남을 수 있다(로그로 가른다). 이미 끝난 core에는 hc 명령을 부르지 않는다.
// - 입력 넣기(insert, 설계 2.4)는 두 단계다. read: started 뒤 같은 core에서 hc get으로 본체 상태를 읽고(bodyReadiness), 받을 수 있는 상태면
//   그 core와 보내기 조건을 담은 ticket을 돌려준다. send: ticket의 core가 지금 core이고 살아 있는지 동기로 다시 본 뒤 곧바로 hc connect를
//   띄워 표준 입력으로 JSON-RPC 한 줄(terminal.send)을 쓴다. send는 connect를 띄우기 전에 await하지 않으므로 부른 쪽의 넣기 직전 검사와
//   같은 동기 구간에서 친다. idle을 읽었으면 if idle을 싣고, done을 읽었으면 if 없이 보낸다(아래 "읽기와
//   넣기 사이"). hc 0.1.23의 send 명령은 글을 argv로만 받아(hc send --help) 원문이 /proc의 cmdline에 남으므로 쓰지 않는다. connect의 argv는
//   고정이고 원문은 표준 입력에만 있다. 답 한 줄의 result면 inserted, hc가 넣지 않았다고 답한 오류는 refused, 그 밖(답 없음·읽지 못한 답·
//   끊김)은 넣었는지 모르는 unconfirmed다. 방법 이름·오류 종류는 hc schema(0.1.23)의 terminal.send에서 왔다.
//   넣지 않은 때는 로그에 상태 낱말(표에 있는 낱말만)을 남긴다. status.msg는 모델이 쓴 글이라 남기지 않는다.
// - 읽기와 넣기 사이: 부른 쪽이 read와 send 사이에 넣기 전 기록을 한 번 저장한다(input.ts). 제어가 본체를 working으로 만드는 길은 넣기뿐이고
//   넣기는 SessionInputs가 한 번에 하나만 부른다(input.ts의 work). 본체가 스스로 턴을 여는 기능(제안·자리 비움 요약·유휴 압축 등)은 관리 설정이
//   끈다(config/claude/managed-settings.json). 그 사이 core가 끝났거나 바뀌었으면 send가 보내지 않는다(unavailable).
//   idle을 읽었으면 if idle로 hc가 칠 때 다시 보게 해 그 사이 바뀐 상태를 status_mismatch(not_idle)로 거절받는다. done은 hc 0.1.23의 if가
//   받지 않아(idle·working만) 조건 없이 보낸다. 그 사이 막힘이 되면 hc가 force 없는 send를 blocked로 거절한다(schema의 send 설명).
//   남는 틈은 done을 읽은 뒤 본체가 스스로 working·error가 되는 경우이고, 그때 hc 답의 result.status를 로그에 남긴다.
// - 도구 소켓(설계 2.5): runtime.ts가 처리기를 걸었으면(attachTools) started 뒤 <중계 폴더>/<이름>/tool.sock을 듣고(tool-socket.ts) core가
//   끝나거나 멈출 때 닫고 지운다. 앞 실행 폴더의 tool.sock은 지운다(본체의 연결기는 하나만 있을 때 붙는다).
// - 함정: hc 명령은 core가 없으면 core를 새로 띄울 수 있다(O10 기록). 그래서 core 소켓이 생긴 뒤에만 hc run을 부르고, core가 끝나면
//   곧바로 child_exited로 멈추고 hc get을 더 부르지 않는다.
import { randomBytes } from "node:crypto";
import { chmodSync } from "node:fs";
import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type ChildExit, type SessionChild, spawnChild } from "./child.ts";
import { type HandOff, offerCredential, type PeerOf } from "./credential-socket.ts";
import { createListenerCheck } from "./listeners.ts";
import { quietLog } from "./quiet-log.ts";
import { CREDENTIAL_SOCKET, RELAY_END, RELAY_SOCKET, RUN_NAME, TOOL_SOCKET } from "./relay-layout.ts";
import type { BodyFailure, BodyLaunch, BodyPort, InsertOutcome, InsertReadiness, InsertTicket, ToolHandler } from "./start.ts";
import { type SweepResult, sweepRuns } from "./sweep.ts";
import { serveTools, type ToolSocket } from "./tool-socket.ts";
import { type BodyWatch, watchBody } from "./watch.ts";

// core에 주는 PATH. 실행기 자신의 PATH를 물려주지 않는다.
const CORE_PATH = "/usr/local/bin:/usr/bin:/bin";
export { CREDENTIAL_SOCKET } from "./relay-layout.ts";
// 자격·도구 소켓 파일의 권한: 본체 uid는 제어와 그룹을 나누지 않아 기타 권한으로 붙는다. 누가 받는지는 상대 uid 확인이 가른다.
const CREDENTIAL_SOCKET_MODE = 0o606;
const TOOL_SOCKET_MODE = 0o606;

// hc의 고정 argv. 중계 터미널 이름은 하나다(설계 2.1). 중계 터미널의 꼴은 측정 차트 o10m이 쓴 "run --bg --name"이다.
export const HC_TERMINAL = "body";
export const HC_SESSION = "olive";
export const HC_SERVE = ["serve"] as const;
export const HC_GET = ["get", HC_TERMINAL, "--json"] as const;
export const HC_CONNECT = ["connect"] as const;
export const HC_SERVER_STOP = ["server", "stop"] as const;
const RELAY_PROGRAM = fileURLToPath(new URL("./relay-serve.ts", import.meta.url));
export const hcRelayArgv = (socket: string, bodyUid: number): readonly string[] => ["run", "--bg", "--name", HC_TERMINAL, "--", process.execPath, RELAY_PROGRAM, socket, String(bodyUid)];
// hc server stop 뒤 core가 끝나기를 기다리는 상한(graceMs가 더 짧으면 그 값). 실측 답은 수 ms다. 짧게 두는 이유: 멈춘 core는 그 뒤
// SIGTERM 유예(graceMs)까지 더 기다리므로, 둘을 더해도 세션 파드의 종료 유예(homelab session-deployment.yaml) 안에 끝나야 한다.
export const SERVER_STOP_WAIT_MS = 1_000;
// hc get 답의 상한. 넘으면 그 답은 idle이 아닌 것으로 본다.
export const HC_STATUS_MAX_BYTES = 65_536;

// hc 상태 낱말(hc schema 0.1.23 Status.state)마다 본체가 입력을 받을 수 있는지. 첫 idle(firstIdle)과 넣기 직전 판정(bodyReadiness)이 이 표
// 하나를 쓴다. 표에 없는 낱말은 모름이다. done이 받는 쪽인 이유: Claude Code는 턴을 마치면 idle이 아니라 done을 내고 다음 입력까지 그대로
// 둔다(README "세션 입력"의 실측).
const STATE_VERDICT = { idle: "ready", done: "ready", working: "not_idle", blocked: "blocked", error: "error" } as const;
type StateWord = keyof typeof STATE_VERDICT;
type NotReady = "not_idle" | "blocked" | "error" | "status_unknown" | "status_unreadable";
// 최상위와 하위 기록이 서로 다를 때 거절 이유를 고르는 차례(앞이 먼저). error는 맨 끝이다: 부른 쪽은 이어지는 error를 끝난 턴으로 보고 세션을
// 끝내므로(input.ts), 다른 기록이 아직 일하거나 확인창을 기다리면 그 이유를 낸다.
const REFUSAL_ORDER = ["status_unreadable", "status_unknown", "blocked", "not_idle", "error"] as const satisfies readonly NotReady[];

// ready의 condition: hc에 실을 if 값(null이면 싣지 않는다). not_ready의 state: 로그에 남길 최상위 낱말(표에 없으면 "unknown", 보고가 없거나
// 읽지 못했으면 null).
export type BodyReadiness =
  | { readonly kind: "ready"; readonly condition: "idle" | null; readonly afterError: boolean }
  | { readonly kind: "not_ready"; readonly reason: NotReady; readonly state: StateWord | "unknown" | null };

const wordOf = (value: unknown): StateWord | null => (typeof value === "string" && Object.hasOwn(STATE_VERDICT, value) ? (value as StateWord) : null);
const verdictOf = (value: unknown): (typeof STATE_VERDICT)[StateWord] | "status_unknown" => {
  const word = wordOf(value);
  return word === null ? "status_unknown" : STATE_VERDICT[word];
};

// hc get --json 답에서 본체가 지금 입력을 받을 수 있는지 가른다. 그 터미널의 프로그램이 상태를 보고했고(reported true), 최상위와 하위 기록
// (records)이 모두 받을 수 있는 낱말이어야 한다. 상태는 본체가 스스로 낸 OSC 7501이라 "입력을 받을 수 있다"의 증거일 뿐 본체 동작의 증거가
// 아니다(spec §6-2).
// failedTurn이면 error도 받을 수 있는 낱말로 본다: Claude Code는 API 오류로 턴을 마치면 done이 아니라 error를 내고 다음 입력까지 그대로 두며, hc는
// 그 상태에 입력을 넣는다(2.1.358·hc 0.1.23 실측). 다른 기록에 working·blocked·모름이 있으면 그 이유로 거절한다.
export function bodyReadiness(output: Uint8Array | null, failedTurn = false): BodyReadiness {
  const unreadable = { kind: "not_ready", reason: "status_unreadable", state: null } as const;
  if (output === null) return unreadable;
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(output));
  } catch {
    return unreadable;
  }
  if (!isRecord(value)) return unreadable;
  if (value.reported !== true || !isRecord(value.status)) return { kind: "not_ready", reason: "status_unknown", state: null };
  const top = value.status.state;
  const state = wordOf(top) ?? "unknown";
  const records = value.records;
  const list = records === undefined || records === null ? [] : Array.isArray(records) ? records : isRecord(records) ? Object.values(records) : null;
  if (list === null) return { kind: "not_ready", reason: "status_unknown", state };
  const verdicts = new Set<string>([top, ...list.map((record) => (isRecord(record) ? record.state : undefined))].map(verdictOf));
  const afterError = failedTurn && verdicts.delete("error");
  const reason = REFUSAL_ORDER.find((name) => verdicts.has(name));
  if (reason !== undefined) return { kind: "not_ready", reason, state };
  return { kind: "ready", condition: top === "idle" ? "idle" : null, afterError };
}

// 첫 idle: 기동 뒤 본체가 처음 입력을 받을 수 있는 상태를 냈다. 판정은 넣기와 같은 bodyReadiness다.
export function firstIdle(output: Uint8Array | null): boolean {
  return bodyReadiness(output).kind === "ready";
}

// 넣지 않은 때 로그에 남기는 상태 이름. 표에 없는 낱말은 그대로 쓰지 않는다(본체가 고른 바이트다).
function stateLabel(readiness: Extract<BodyReadiness, { kind: "not_ready" }>): string {
  if (readiness.reason === "status_unreadable") return "읽지 못함";
  if (readiness.state === null) return "보고 없음";
  return readiness.state === "unknown" ? "모름" : readiness.state;
}

// Claude Code의 입력란과 터미널이 글자 그대로 모델에 넘기지 않는 글자(2.1.348 실측). @ 뒤의 경로는 파일로 읽고, 양방향 제어 글자가 있으면
// 그 글자와 앞뒤 문맥에 따라 Enter가 글을 보내지 않아 다음 입력과 붙을 수 있고(상태는 idle이라 hc의 답으로는 알 수 없다), DEL·C1은 지우고
// 줄 구분 글자는 줄바꿈으로 바꾼다. 여기 없는 숨은 글자(U+200B 등)는 입력란이 지울 수 있고 NFD는 NFC로 바뀐다. 글은 가므로 그대로 둔다.
const NOT_TYPED_AS_IS = /[@\u007f-\u009f\u2028\u2029\p{Bidi_Control}]/gu;

// 본체의 입력란에 칠 한 줄. 줄이 늘 {나 "로 시작해 셸(!)·명령(/)·끝내기(exit)로 읽히지 않는다.
// 함정: 풀면 원문과 같은 것은 감독이 먼저 꼴을 검사한 입력(src/contract/v2/sources.ts의 isInputContent)일 때다. 여기서는 그 검사를 하지 않아
// 중복 키나 큰 정수가 든 다른 JSON 객체는 값이 달라진다.
// 감독이 보내는 입력 자료(JSON 객체)는 위 글자가 없으면 바이트 그대로다. JSON 객체가 아닌 글은 JSON 문자열로 싼다.
function inputLine(text: string): string {
  let value: unknown = text;
  try {
    const parsed: unknown = JSON.parse(text);
    if (isRecord(parsed)) value = parsed;
  } catch {
    // JSON이 아닌 글이다.
  }
  return JSON.stringify(value).replace(NOT_TYPED_AS_IS, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

// hc connect에 쓰는 요청 한 줄. 받은 쪽(부른 쪽)이 쓴 뒤 0으로 채운다. condition이 null이면 if를 싣지 않는다.
export function sendRequest(input: string, condition: "idle" | null): Uint8Array {
  const text = inputLine(input);
  const params = condition === null ? { terminal: HC_TERMINAL, text } : { terminal: HC_TERMINAL, text, if: condition };
  return new TextEncoder().encode(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "terminal.send", params })}\n`);
}

// hc가 글을 넣지 않고 돌려준 오류 종류(hc schema 0.1.23의 terminal.send errors). cancelled와 모르는 종류는 넣었는지 모르는 쪽이다.
// status_mismatch는 if 조건과 칠 때의 상태가 다르다는 뜻이라, 읽은 뒤 idle에서 done 등으로 바뀐 경우도 not_idle이다.
const NOT_SENT: Readonly<Record<string, "not_idle" | "blocked" | "unavailable">> = {
  status_mismatch: "not_idle",
  blocked: "blocked",
  not_found: "unavailable",
  machine_unknown: "unavailable",
  finished: "unavailable",
  unavailable: "unavailable",
  invalid_params: "unavailable",
  config: "unavailable",
};

// hc connect 답의 첫 줄을 가른다.
export function sendOutcome(output: Uint8Array | null): InsertOutcome {
  return readSendAnswer(output).outcome;
}

// sentState: result에 실린 status(hc가 넣을 때 본 상태)가 표의 낱말이면 그 낱말.
function readSendAnswer(output: Uint8Array | null): { readonly outcome: InsertOutcome; readonly sentState?: StateWord | null } {
  if (output === null) return { outcome: { kind: "unconfirmed", reason: "no_answer" } };
  let answer: unknown;
  try {
    answer = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(output).split("\n")[0]!);
  } catch {
    return { outcome: { kind: "unconfirmed", reason: "bad_answer" } };
  }
  if (!isRecord(answer) || answer.id !== 1) return { outcome: { kind: "unconfirmed", reason: "bad_answer" } };
  if (isRecord(answer.result)) return { outcome: { kind: "inserted" }, sentState: wordOf(answer.result.status) };
  const kind = isRecord(answer.error) && isRecord(answer.error.data) ? answer.error.data.kind : undefined;
  if (typeof kind === "string" && Object.hasOwn(NOT_SENT, kind)) return { outcome: { kind: "refused", reason: NOT_SENT[kind]! } };
  return { outcome: { kind: "unconfirmed", reason: typeof kind === "string" ? "hc_error" : "bad_answer" } };
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export interface BodyProcessOptions {
  readonly hcBin: string;
  // 제어 전용 실행 폴더의 뿌리(core의 HOME·TMPDIR이 그 아래에 실행마다 생긴다).
  readonly sessionDir: string;
  // 본체에 읽기 전용으로 붙는 중계 폴더의 뿌리(자격 소켓이 그 아래에 실행마다 생긴다).
  readonly relayDir: string;
  readonly bodyUid: number;
  // 중계 소켓이 생겼는지, hc get의 상태를 다시 보는 간격.
  readonly pollMs: number;
  // core를 끝낼 때 SIGTERM 뒤 SIGKILL까지의 유예. hc server stop 뒤 기다림은 이 값과 SERVER_STOP_WAIT_MS 중 짧은 쪽이다.
  readonly graceMs: number;
  readonly setTimer: (ms: number, fire: () => void) => () => void;
  readonly log: (line: string) => void;
  readonly peerOf?: PeerOf;
  // 시험이 띄운 core의 pid를 보는 자리.
  readonly onSpawned?: (pid: number) => void;
  // 수신점 검사(D-250): 읽을 net 폴더와 간격. 진입점은 늘 넘긴다(/proc/self/net, 10초). 없으면 보지 않는다(호스트 네트워크에서 도는 시험).
  readonly listeners?: { readonly procNet: string; readonly everyMs: number };
}

export interface BodyProcessPort extends BodyPort {
  // 띄운 core를 끝낸다(유예 뒤 강제). 실행기가 멈출 때 부른다.
  stop(): Promise<void>;
  sweep(): Promise<SweepResult>;
}

const failed = (reason: BodyFailure): BodyLaunch => ({ kind: "failed", reason });

// core를 끝낸 길. server_stopped만 중계 터미널까지 끝났다고 본다(머리 주석 "core 끝내기"). signalled_unready는 core 소켓이 생기기 전이라
// 중계 터미널이 아직 없다(hc run은 그 뒤에만 부른다).
type CoreEnd = "already_exited" | "server_stopped" | "signalled" | "signalled_unready";

// serverStop이 null이면(core 소켓이 아직 없다) hc 명령을 부르지 않고 신호로 끝낸다.
async function endCore(core: SessionChild, serverStop: (() => ReturnType<typeof spawnChild>) | null, graceMs: number, setTimer: BodyProcessOptions["setTimer"]): Promise<CoreEnd> {
  if (!core.running()) {
    await core.exited;
    return "already_exited";
  }
  if (serverStop === null) {
    await core.stop();
    return "signalled_unready";
  }
  const stopping = serverStop();
  if (stopping.ok) {
    let cancel: () => void = () => {};
    const lapsed = new Promise<"lapsed">((resolve) => (cancel = setTimer(Math.min(graceMs, SERVER_STOP_WAIT_MS), () => resolve("lapsed"))));
    const first = await Promise.race([core.exited.then(() => "exited" as const), lapsed]);
    cancel();
    await stopping.child.stop();
    if (first === "exited") return "server_stopped";
  }
  await core.stop();
  return "signalled";
}

// 기다림을 끊는 것: 부른 쪽의 중단, core의 끝남.
type Halt = { readonly halt: "aborted" | "child_exited" };

// 값을 다 넘기지 못한 끝. 부른 쪽의 close(중단)는 aborted다.
function handOffFailure(outcome: Exclude<HandOff, { kind: "delivered" }>): BodyFailure {
  return outcome.kind === "closed" ? "aborted" : outcome.kind;
}

// started인 core에 붙는 hc 명령(입력 넣기).
interface Attached {
  readonly core: SessionChild;
  readonly status: () => ReturnType<typeof spawnChild>;
  readonly connect: (request: Uint8Array) => ReturnType<typeof spawnChild>;
}

export function createBodyProcessPort(options: BodyProcessOptions): BodyProcessPort {
  let current: SessionChild | null = null;
  // 지금 core를 끝내는 함수(그 core의 폴더로 hc server stop을 띄운다). current와 함께 바뀐다.
  let endCurrent: (() => Promise<CoreEnd>) | null = null;
  const logEnd = (end: CoreEnd) => {
    if (end === "signalled") options.log("hc server stop으로 core가 끝나지 않아 신호로 끝냈다(중계 터미널이 남았을 수 있다)");
  };
  let launching = false;
  // started인 core에 붙는 hc 명령 하나(입력 넣기). 그 core가 끝나거나 멈추면 쓰지 않는다.
  let attached: Attached | null = null;
  // 도구 호출 처리기(runtime.ts가 건다)와 started인 core 동안 연 도구 소켓.
  let toolHandler: ToolHandler | null = null;
  let tools: { readonly socket: ToolSocket; readonly path: string } | null = null;
  // started인 core의 깨짐 감시.
  let watching: BodyWatch | null = null;
  const closeTools = async () => {
    const open = tools;
    tools = null;
    if (open === null) return;
    open.socket.close();
    await rm(open.path, { force: true }).catch(() => {});
  };
  // 도구 소켓은 지금 실행 폴더에 하나만 둔다: 앞 실행(제어가 지우지 못하고 끝난 세대)의 소켓 파일을 지운다. 연결기는 하나만 있을 때 붙는다.
  const openTools = async (core: SessionChild, relayDir: string, id: string) => {
    if (toolHandler === null) return;
    const names = await readdir(options.relayDir).catch(() => [] as string[]);
    for (const name of names) if (RUN_NAME.test(name) && name !== id) await rm(join(options.relayDir, name, TOOL_SOCKET), { force: true }).catch(() => {});
    const path = join(relayDir, TOOL_SOCKET);
    const socket = serveTools({
      path,
      mode: TOOL_SOCKET_MODE,
      uid: options.bodyUid,
      chmod: chmodSync,
      onCall: toolHandler,
      onRefused: (reason) => options.log(`도구 소켓의 연결을 받지 않았다(${reason})`),
      setTimer: options.setTimer,
      ...(options.peerOf === undefined ? {} : { peerOf: options.peerOf }),
    });
    tools = { socket, path };
    void core.exited.then(() => (tools?.socket === socket ? closeTools() : undefined));
  };

  const launch = async (credential: Uint8Array, signal: AbortSignal): Promise<BodyLaunch> => {
    const id = randomBytes(16).toString("hex");
    const home = join(options.sessionDir, id, "home");
    const tmp = join(options.sessionDir, id, "tmp");
    const rt = join(options.sessionDir, id, "rt");
    const relay = join(options.relayDir, id);
    try {
      await mkdir(home, { recursive: true, mode: 0o700 });
      await mkdir(tmp, { recursive: true, mode: 0o700 });
      await mkdir(rt, { recursive: true, mode: 0o700 });
      await mkdir(relay, { recursive: true, mode: 0o755 });
    } catch {
      return failed("prepare_failed");
    }
    // 폴더 준비의 await 뒤 띄우기 직전에 중단을 다시 본다.
    if (signal.aborted) return failed("aborted");
    const env = { PATH: CORE_PATH, HOME: home, TMPDIR: tmp, XDG_RUNTIME_DIR: rt, HC_SESSION };
    const hc = (argv: readonly string[], captureBytes?: number, stdin?: Uint8Array) =>
      spawnChild({ program: options.hcBin, argv, cwd: home, env }, {
        graceMs: options.graceMs,
        setTimer: options.setTimer,
        ...(captureBytes === undefined ? {} : { captureBytes }),
        ...(stdin === undefined ? {} : { stdin }),
      });
    const spawned = hc(HC_SERVE);
    if (!spawned.ok) return failed("spawn_failed");
    const core = spawned.child;
    // core 소켓이 생긴 뒤에만 hc server stop을 부른다(머리 주석의 함정: hc 명령은 core가 없으면 core를 새로 띄울 수 있다).
    let coreListening = false;
    let ending: Promise<CoreEnd> | undefined;
    const end = () => (ending ??= endCore(core, coreListening ? () => hc(HC_SERVER_STOP) : null, options.graceMs, options.setTimer).then((how) => (logEnd(how), how)));
    current = core;
    endCurrent = end;
    options.onSpawned?.(core.pid);

    let onAbort: () => void = () => {};
    const halted = new Promise<Halt>((resolve) => {
      onAbort = () => resolve({ halt: "aborted" });
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
      void core.exited.then(() => resolve({ halt: "child_exited" }));
    });
    const within = <T>(work: Promise<T>): Promise<{ readonly value: T } | Halt> => Promise.race([work.then((value) => ({ value })), halted]);
    const pause = (ms: number) => {
      let cancel: () => void = () => {};
      return within(new Promise<void>((resolve) => (cancel = options.setTimer(ms, resolve)))).finally(() => cancel());
    };
    // hc 명령 하나를 띄워 끝을 기다린다. 끊기면 그 명령을 끝낸다.
    const command = async (argv: readonly string[], captureBytes?: number): Promise<{ readonly value: { readonly exit: ChildExit | null; readonly output: Uint8Array | null } } | Halt> => {
      const started = hc(argv, captureBytes);
      if (!started.ok) return { value: { exit: null, output: null } };
      const got = await within(Promise.all([started.child.exited, started.child.output]));
      if ("halt" in got) {
        await started.child.stop();
        return got;
      }
      return { value: { exit: got.value[0], output: got.value[1] } };
    };

    // 경로에 소켓 파일이 생길 때까지 pollMs마다 본다.
    const socketAt = async (path: string): Promise<Halt | null> => {
      for (;;) {
        const found = await within(stat(path).then((s) => s.isSocket(), () => false));
        if ("halt" in found) return found;
        if (found.value) return null;
        const waited = await pause(options.pollMs);
        if ("halt" in waited) return waited;
      }
    };

    const stages = async (): Promise<BodyLaunch> => {
      const coreReady = await socketAt(join(rt, "herdr-core", `${HC_SESSION}.sock`));
      if (coreReady !== null) return failed(coreReady.halt);
      coreListening = true;
      const relaySocket = join(relay, RELAY_SOCKET);
      const run = await command(hcRelayArgv(relaySocket, options.bodyUid));
      if ("halt" in run) return failed(run.halt);
      if (run.value.exit?.code !== 0) {
        options.log(`hc 중계 터미널을 띄우지 못했다(code ${run.value.exit?.code ?? "spawn_failed"})`);
        return failed("relay_failed");
      }
      const relayReady = await socketAt(relaySocket);
      if (relayReady !== null) return failed(relayReady.halt);
      const path = join(relay, CREDENTIAL_SOCKET);
      const offer = offerCredential({ path, mode: CREDENTIAL_SOCKET_MODE, uid: options.bodyUid, value: credential, chmod: chmodSync, ...(options.peerOf === undefined ? {} : { peerOf: options.peerOf }) });
      let handed: { readonly value: HandOff } | Halt;
      try {
        handed = await within(offer.done);
      } finally {
        offer.close();
        await rm(path, { force: true }).catch(() => {});
      }
      if ("halt" in handed) return failed(handed.halt);
      if (handed.value.kind !== "delivered") {
        if (handed.value.kind === "peer_mismatch") options.log(`자격 소켓의 상대가 본체가 아니다(pid ${handed.value.peer.pid}, uid ${handed.value.peer.uid})`);
        return failed(handOffFailure(handed.value));
      }
      options.log(`자격 값을 본체에 넘겼다(상대 pid ${handed.value.peer.pid}, uid ${handed.value.peer.uid})`);
      for (;;) {
        const status = await command(HC_GET, HC_STATUS_MAX_BYTES);
        if ("halt" in status) return failed(status.halt);
        if (status.value.exit?.code === 0 && firstIdle(status.value.output)) break;
        const waited = await pause(options.pollMs);
        if ("halt" in waited) return failed(waited.halt);
      }
      options.log("본체의 첫 idle을 봤다");
      return { kind: "started" };
    };

    let result: BodyLaunch;
    try {
      result = await stages();
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
    if (result.kind === "started" && !signal.aborted && core.running()) {
      attached = { core, status: () => hc(HC_GET, HC_STATUS_MAX_BYTES), connect: (request) => hc(HC_CONNECT, HC_STATUS_MAX_BYTES, request) };
      await openTools(core, relay, id);
      const scan = options.listeners;
      const watch = watchBody({
        coreExited: core.exited,
        endFile: join(relay, RELAY_END),
        pollMs: options.pollMs,
        setTimer: options.setTimer,
        ...(scan === undefined
          ? {}
          : { listeners: { check: createListenerCheck({ procNet: scan.procNet, allowedRoots: [options.sessionDir, options.relayDir] }), everyMs: scan.everyMs } }),
      });
      watching = watch;
      void watch.broken.then((found) => {
        if (found === null || (found.reason !== "listener_found" && found.reason !== "listener_unverified") || current !== core) return;
        options.log(`제어가 열지 않은 수신점 때문에 중계 터미널을 끊는다(${found.reason}${found.detail === undefined ? "" : `, ${found.detail}`})`);
        void end();
      });
      return { kind: "started", broken: watch.broken };
    }
    await end();
    if (current === core) {
      current = null;
      endCurrent = null;
    }
    return result.kind === "started" ? failed(signal.aborted ? "aborted" : "child_exited") : result;
  };

  // 넣기의 진단 로그. 넣기의 판정(거절·넣음)은 hc의 답에서 이미 정해졌으므로 로그가 던져도 그 판정을 그대로 돌려준다.
  const insertLog = quietLog(options.log);
  // 넣기의 hc 명령이 붙는 core가 지금 started인 그 core이고 살아 있으며 부른 쪽이 끊지 않았다.
  const usable = (at: Attached, signal: AbortSignal) => current === at.core && at.core.running() && !signal.aborted;
  // read가 낸 ticket마다 읽은 core와 보내기 조건. send가 한 번 쓰고 지운다.
  const tickets = new WeakMap<InsertTicket, { readonly at: Attached; readonly condition: "idle" | null; readonly afterError: boolean }>();
  // 띄운 hc 명령 하나의 답을 중단과 겨룬다. 중단되면 그 명령을 끝내고 null이다.
  const answer = async (spawned: ReturnType<typeof spawnChild>, signal: AbortSignal): Promise<{ readonly exit: ChildExit; readonly output: Uint8Array | null } | null> => {
    if (!spawned.ok) return { exit: { code: null, signal: null }, output: null };
    const child = spawned.child;
    let onAbort: () => void = () => {};
    const aborted = new Promise<"aborted">((resolve) => {
      onAbort = () => resolve("aborted");
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      const got = await Promise.race([Promise.all([child.exited, child.output]), aborted]);
      if (got === "aborted") {
        await child.stop();
        return null;
      }
      return { exit: got[0], output: got[1] };
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  };

  return {
    launch: async ({ credential, signal }) => {
      if (signal.aborted) return failed("aborted");
      if (launching || current?.running() === true) return failed("busy");
      launching = true;
      try {
        return await launch(credential, signal);
      } finally {
        launching = false;
      }
    },
    insert: {
      read: async ({ signal, failedTurn, probe }): Promise<InsertReadiness> => {
        const at = attached;
        if (at === null || !usable(at, signal)) return { kind: "refused", reason: "unavailable" };
        const status = await answer(at.status(), signal);
        if (status === null || !usable(at, signal)) return { kind: "refused", reason: "unavailable" };
        const readiness = bodyReadiness(status.exit.code === 0 ? status.output : null, failedTurn);
        if (readiness.kind === "not_ready") {
          if (probe !== true) insertLog(`넣기 전 본체 상태가 ${stateLabel(readiness)}라 넣지 않는다(${readiness.reason})`);
          return { kind: "refused", reason: readiness.reason };
        }
        const ticket = Object.freeze({}) as InsertTicket;
        tickets.set(ticket, { at, condition: readiness.condition, afterError: readiness.afterError });
        return { kind: "ready", ticket, afterError: readiness.afterError };
      },
      // async지만 connect를 띄우기 전에는 await가 없다: 부른 쪽의 동기 구간 안에서 친다.
      send: async ({ ticket, text, signal }): Promise<InsertOutcome> => {
        const held = tickets.get(ticket);
        tickets.delete(ticket);
        // 읽은 core가 지금도 started인 그 core인지 본다(그 사이 교체·종료·멈춤). 아직 아무것도 치지 않았으므로 넣지 않은 것이 확실하다.
        if (held === undefined || !usable(held.at, signal)) return { kind: "refused", reason: "unavailable" };
        const request = sendRequest(text, held.condition);
        let spawned: ReturnType<typeof spawnChild>;
        try {
          spawned = held.at.connect(request);
        } finally {
          request.fill(0);
        }
        if (!spawned.ok) return { kind: "refused", reason: "unavailable" };
        const sent = await answer(spawned, signal);
        if (sent === null) return { kind: "unconfirmed", reason: "aborted" };
        const read = readSendAnswer(sent.output);
        const before = held.condition ?? (held.afterError ? "error" : "done");
        if (read.outcome.kind === "refused") insertLog(`hc가 넣지 않았다(${read.outcome.reason}, 넣기 전 본체 상태 ${before})`);
        if (read.outcome.kind === "inserted" && read.sentState !== undefined && read.sentState !== null && read.sentState !== before && STATE_VERDICT[read.sentState] !== "ready") {
          insertLog(`넣을 때 본체 상태가 ${read.sentState}였다(넣기 전 ${before})`);
        }
        return read.outcome;
      },
    },
    attachTools: (handler) => {
      toolHandler = handler;
    },
    sweep: () => sweepRuns([options.sessionDir, options.relayDir]),
    stop: async () => {
      const ending = endCurrent;
      current = null;
      endCurrent = null;
      attached = null;
      watching?.cancel();
      watching = null;
      await closeTools();
      if (ending !== null) await ending();
    },
  };
}
