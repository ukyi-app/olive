// 정적: 시작 봉투(task_start)가 내보내기 포트에 닿는 자리는 send-gate.ts의 sendInstruction 하나다. 소스를 읽어 센다(send-gate.md "정적 시험").
// 장부의 D-90 자동 닫기는 "송신 표식이 없는 실행은 실린 적이 없다"에 기대므로, 표식을 지나지 않는 송신 자리가 생기면 이 시험이 먼저 잡는다.
// 보는 것: src/의 모든 .ts에서 송신처럼 보이는 자리(메서드 호출 .send(, 꺼낸 함수의 호출, Reflect.apply, .send.call/apply/bind,
// 이름을 문자열로 쓴 접근, send 꺼내기, Reflect.apply를 부르지 않고 읽거나 꺼내 다른 이름에 담는 자리와 그 이름의 호출)와
// 시작 봉투를 만들 수 있는 자리(startDraft 호출, task_start 문자열, 서명 포트·계약의 봉하기 호출).
// 보지 못하는 것: 실행 중에 만든 이름("se" + "nd"), 중괄호가 겹친 구조 분해·함수 매개변수의 구조 분해, await 낱말 없이 .then(으로 미룬 포트 호출,
// 다른 이름으로 감싼 포트를 넘겨받아 부르는 함수, Reflect.apply 별칭을 다시 다른 이름에 담아 부르는 것, eval·new Function, src/ 밖의 코드.
import { expect, test } from "bun:test";
import { list, readText } from "../../files.ts";

const GATE = "src/supervisor/dispatch/send-gate.ts";

// 줄 전체가 주석인 줄은 뺀다. 줄 끝 주석에 걸린 모양은 자리로 세어 실패한다(닫는 쪽).
const code = async (file: string) =>
  (await readText(file))
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("//"))
    .join("\n");

// 송신처럼 보이는 자리. 메서드 선언(send(envelope: Envelope): ...)은 빼고 센다.
const SEND_SHAPES: readonly [string, RegExp][] = [
  ["method_call", /\.send\s*\(/g],
  ["read", /\.send\b(?!\s*\()/g],
  ["bare_call", /(?<![\w$.])send\s*\((?![^)\n]*\)\s*:)/g],
  ["reflect", /\bReflect\s*\.\s*apply\s*\(/g],
  ["computed", /\[\s*["'`]send["'`]\s*\]/g],
  // 중괄호 안에 다른 중괄호가 없는 구조 분해. 여러 줄과 별칭({ send: forward })도 잡는다.
  ["destructure", /\{[^{}]*\bsend\b[^{}]*\}\s*=[^=>]/g],
  // Reflect.apply를 부르지 않고 읽는 자리(다른 이름에 담기, 인자로 넘기기)와 Reflect에서 꺼내는 구조 분해.
  ["reflect_read", /\bReflect\s*\.\s*apply\b(?!\s*\()/g],
  ["reflect_destructure", /\{[^{}]*\bapply\b[^{}]*\}\s*=\s*Reflect\b/g],
];

// Reflect.apply를 담은 이름. 그 이름의 호출은 Reflect.apply의 호출과 같아 따로 센다(reflect_alias_call).
const reflectAliases = (source: string): string[] => [
  ...[...source.matchAll(/\b(?:const|let|var)\s+([\w$]+)\s*=\s*Reflect\s*\.\s*apply\b(?!\s*\()/g)].map((match) => match[1] as string),
  ...[...source.matchAll(/\{[^{}]*\bapply\b(?:\s*:\s*([\w$]+))?[^{}]*\}\s*=\s*Reflect\b/g)].map((match) => match[1] ?? "apply"),
];

function sendSites(source: string): string[] {
  const found: string[] = [];
  for (const [name, shape] of SEND_SHAPES) for (const _ of source.matchAll(shape)) found.push(name);
  for (const alias of reflectAliases(source)) {
    for (const _ of source.matchAll(new RegExp(`(?<![\\w$.])${alias.replaceAll("$", "\\$")}\\s*\\(`, "g"))) found.push("reflect_alias_call");
  }
  return found.sort();
}

// 시작 봉투를 만들 수 있는 자리. 정의(function startDraft)는 빼고 호출만 센다.
const startDraftCalls = (source: string) => [...source.matchAll(/(?<!function\s)\bstartDraft\s*\(/g)].length;
const startLiterals = (source: string) => [...source.matchAll(/["'`]task_start["'`]/g)].length;
const sealCalls = (source: string) => [...source.matchAll(/\.seal\s*\(|\bsealEnvelope\s*\(/g)].length;

const files = await list("src/**/*.ts");
const sources = new Map(await Promise.all(files.map(async (file) => [file, await code(file)] as const)));
const src = (file: string) => sources.get(file) as string;

test("정적: src/의 송신 자리는 이 목록뿐이다. 새 송신 자리를 더하면 이 목록과 시작 봉투가 닿는 길을 함께 다시 본다", () => {
  const inventory = Object.fromEntries(files.map((file) => [file, sendSites(src(file))]).filter(([, sites]) => sites.length > 0));
  expect(inventory).toEqual({
    // 시작 봉투가 포트에 닿는 한 자리(표식 → 마지막 확인 → 호출). read는 표식 전에 수신 객체의 send를 얻는 자리다.
    // reflect 셋: 포트 호출 한 자리, 쥔 장부·표식 메서드를 박자 유효 문 뒤에 부르는 callAfterGate 한 자리(아래 "callAfterGate" 시험이
    // 그 본문과 부르는 줄을 글자 그대로 본다), 박자 유효 문·마지막 확인·거절 판별을 쥔 수신자로 부르는 callHeld 한 자리(아래 "callHeld"
    // 시험이 본문과 부르는 세 줄을 글자 그대로 본다).
    [GATE]: ["read", "reflect", "reflect", "reflect"],
    // 취소를 내는 도구 어댑터. 시작 봉투를 만들 수 없음을 아래 시험이 본다. 수명 박자(갱신·취소·조회)와 재전송·배정은 공유 함수로만
    // 싣으므로 이 목록에 없다: 수명 박자에 직접 송신이 다시 생기면 이 목록이 달라진다.
    "src/supervisor/dispatch/cancel.ts": ["method_call"],
    // 현관 연결(olive-control/v2). v2 봉투만 봉해 싣는다. 모듈을 읽는 줄·봉하는 줄을 글자 그대로 고정하고 v1 서명에 닿는 경로 글자를
    // 금지함을 아래 "현관 연결" 시험이 본다.
    [FRONT_DOOR_LINK]: ["method_call"],
    // 현관 소켓 어댑터. 링크가 이미 봉한 v2 봉투를 그 현관 소켓에 틀로 싣는 한 자리(링크에 넘기는 send 포트)다. 봉하지 않고 시작 봉투·
    // 송신 포트·v1 서명에 닿지 않음을 아래 "현관 소켓 어댑터" 시험이 본다.
    [FRONT_DOOR_SOCKET]: ["bare_call"],
    // 장부 사본 내주기(D-266). 요청 줄을 받은 뒤 사본 바이트를 그 소켓에 흘리는 한 자리(자기 안의 send 함수)다. 봉투를 봉하지 않고 시작 봉투·
    // 송신 포트·계약에 닿지 않음을 아래 "장부 사본 내주기" 시험이 본다.
    [LEDGER_COPY_SOCKET]: ["bare_call"],
    // 실행기 → 감독 연결. 감독 모듈을 import하지 않음을 아래 시험이 본다.
    "src/executor/link.ts": ["method_call", "method_call"],
    "src/executor/worker.ts": ["method_call", "method_call"],
    // 세션 실행기 → 감독 연결(영수증·보고를 싣는 한 자리). 감독 모듈을 import하지 않음을 아래 시험이 본다.
    "src/session/peer.ts": ["method_call"],
    // 세션 시작 처리가 영수증·보고를 넘기는 콜백(peer.ts의 송신 한 자리로 간다). 봉하지 않고 감독 모듈을 import하지 않는다.
    "src/session/start.ts": ["method_call", "method_call", "method_call"],
    // 세션 입력 처리가 receipt_input을 넘기는 콜백(peer.ts의 deliver를 거쳐 송신 한 자리로 간다) 셋과, 본체 포트의 insert.send(hc connect로
    // 본체 터미널에 글을 넣는 자리, 감독 쪽 송신이 아니다) 하나. 봉하지 않고 감독 모듈을 import하지 않는다.
    "src/session/input.ts": ["method_call", "method_call", "method_call", "method_call"],
    // 송신 자리가 아니다: hc connect에 쓰는 JSON-RPC 방법 이름 글자 "terminal.send"(본체에 입력을 넣는 hc 요청)다.
    "src/session/body-port.ts": ["read"],
    // 박자 순서기가 만들 때 쥔 박자 함수를 그 수신자로 부르는 한 자리(함수의 name·length를 읽지 않으려고 bind 대신 쓴다).
    // 송신 포트를 받거나 시작 봉투를 만들 수 없음을 아래 시험이 본다.
    "src/supervisor/runtime/cycle.ts": ["reflect"],
    // D-90 닫기 박자가 Reflect.apply를 apply에 담고(reflect_read), 박자 처음에 꺼내 쥔 포트·장부 함수를 그 수신자로 부르는 일곱 자리
    // (포트가 준 함수 객체의 call 속성을 읽지 않으려고 쓴다). 일곱 줄이 무엇을 부르는지와 시작 봉투에 닿을 수 없음은 아래 "D-90 닫기 박자" 시험이 본다.
    [UNRECEIVED]: [
      "reflect_alias_call",
      "reflect_alias_call",
      "reflect_alias_call",
      "reflect_alias_call",
      "reflect_alias_call",
      "reflect_alias_call",
      "reflect_alias_call",
      "reflect_read",
    ],
  });
});

// 박자 함수만 부르는 모듈이 시작 봉투를 만들거나(초안·task_start·봉하기) 송신 포트를 받거나 부를(공유 함수·내보내기 포트) 수 있는 글자.
const CANNOT_SEND: readonly [string, RegExp][] = [
  ["startDraft", /\bstartDraft\b/],
  ["task_start", /task_start/],
  ["seal", /\.seal\s*\(|\bsealEnvelope\b/],
  ["sendInstruction", /\bsendInstruction\b/],
  ["sink", /sink/i],
  ["send-gate", /send-gate/],
];
const sendCapable = (source: string) => [
  ...CANNOT_SEND.filter(([, shape]) => shape.test(source)).map(([name]) => name),
  ...source
    .split("\n")
    .filter((line) => /\bReflect\s*\.\s*apply\b/.test(line))
    .map((line) => line.trim())
    .filter((line) => line !== "return ((...args: unknown[]) => Reflect.apply(fn, beats, args)) as CycleBeats[K];"),
];
const CYCLE = "src/supervisor/runtime/cycle.ts";
const FRONT_DOOR_SOCKET = "src/supervisor/transport/frontdoor-socket.ts";
const LEDGER_COPY_SOCKET = "src/supervisor/transport/ledger-copy-socket.ts";

test("정적: 장부 사본 내주기는 봉하지 않고, 시작 봉투·송신 포트·계약(src/contract/)에 닿는 글자가 없다", () => {
  expect(sendCapable(src(LEDGER_COPY_SOCKET))).toEqual([]);
  expect(/contract\//.test(src(LEDGER_COPY_SOCKET))).toBe(false);
});

test("정적: 현관 소켓 어댑터는 봉하지 않고, 시작 봉투·송신 포트·v1 계약에 닿는 글자가 없다", () => {
  expect(sendCapable(src(FRONT_DOOR_SOCKET))).toEqual([]);
  expect(/contract\/v1/.test(src(FRONT_DOOR_SOCKET))).toBe(false);
});

test("정적: 박자 순서기의 Reflect.apply는 쥔 박자 함수를 부르는 한 줄이고, 그 파일은 시작 봉투를 만들거나 송신 포트를 받지 않는다", () => {
  expect(sendCapable(src(CYCLE))).toEqual([]);
});

test("대조군: 박자 순서기에 시작 봉투·송신 포트의 글자나 다른 Reflect.apply를 넣으면 위 단언이 잡는다", () => {
  for (const [snippet, expected] of [
    ["const d = startDraft({ run });", ["startDraft"]],
    ['if (kind === "task_start") return;', ["task_start"]],
    ["const e = ports.signer.seal(d);", ["seal"]],
    ["await sendInstruction(ports, e);", ["sendInstruction"]],
    ["readonly sink: InstructionSink;", ["sink"]],
    ['import { x } from "../dispatch/send-gate.ts";', ["send-gate"]],
    ["Reflect.apply(send, target, [envelope]);", ["Reflect.apply(send, target, [envelope]);"]],
  ] as const) {
    expect([snippet, sendCapable(`${src(CYCLE)}\n${snippet}`)]).toEqual([snippet, [...expected]]);
  }
});

test("정적: 시작 봉투를 만드는 모듈은 배정·시작 박자와 재전송 박자뿐이고, 둘 다 포트를 직접 부르지 않고 sendInstruction을 한 번 부른다", () => {
  // 자격 값 보내기는 task_start·session_start 글자를 쓰지만 시작 봉투를 만들거나 봉하거나 싣거나 송신 표식을 적는 자리가 될 수 없다.
  const credentialSend = src("src/supervisor/dispatch/credential-send.ts");
  expect([
    startDraftCalls(credentialSend),
    sealCalls(credentialSend),
    sendSites(credentialSend),
    [...credentialSend.matchAll(/\bmarkStartDispatch\b/g)].length,
  ]).toEqual([0, 0, [], 0]);
  // task_start 글자는 받은 영수증의 instruction 칸을 실행 종류와 짝짓는 표 한 줄에만 있다. 초안을 펼쳐 action·recipient를 손으로 꾸미는 함수는
  // 이 글자를 더 써야 하므로 여기서 걸린다. session_start 글자도 같은 한 줄에만 있다(세션 시작 봉투를 손으로 꾸미는 자리를 같은 식으로 막는다).
  expect([
    startLiterals(credentialSend),
    credentialSend
      .split("\n")
      .filter((line) => /["'`]task_start["'`]/.test(line))
      .map((line) => line.trim()),
  ]).toEqual([1, ['const startRunKind = (instruction: unknown): Run["kind"] | null => (instruction === "task_start" ? "worker" : instruction === "session_start" ? "session" : null);']]);
  expect(
    credentialSend
      .split("\n")
      .filter((line) => /["'`]session_start["'`]/.test(line))
      .map((line) => line.trim()),
  ).toEqual(['const startRunKind = (instruction: unknown): Run["kind"] | null => (instruction === "task_start" ? "worker" : instruction === "session_start" ? "session" : null);']);
  const drafting = files.filter((file) => startDraftCalls(src(file)) > 0);
  expect(drafting).toEqual(["src/supervisor/dispatch/assign-loop.ts", "src/supervisor/dispatch/resend.ts"]);
  for (const file of drafting) {
    expect([file, sendSites(src(file))]).toEqual([file, []]);
    expect([file, [...src(file).matchAll(/\bsendInstruction\s*\(/g)].length]).toEqual([file, 1]);
  }
  // task_start를 문자열로 쓰는 모듈(초안을 손으로 꾸밀 수 있는 자리)도 정한 다섯뿐이다. 초안 모듈 자체는 포트를 부르지 않는다.
  // credential-send.ts는 받은 영수증의 instruction 칸을 견주기만 하고 초안을 꾸미지 않는다(이 시험 첫머리의 단언).
  expect(files.filter((file) => startLiterals(src(file)) > 0 && !file.startsWith("src/contract/") && !file.startsWith("src/ledger/") && !file.startsWith("src/executor/"))).toEqual([
    "src/supervisor/dispatch/credential-send.ts",
    "src/supervisor/dispatch/envelopes.ts",
    "src/supervisor/dispatch/resend.ts",
    GATE,
    // D-90 닫기 박자. 장부 읽기 항목의 action 칸을 견주어 시작 지시만 후보로 고를 뿐 초안을 꾸미거나 싣지 않는다(아래 "D-90 닫기 박자" 시험).
    UNRECEIVED,
  ]);
  expect(sendSites(src("src/supervisor/dispatch/envelopes.ts"))).toEqual([]);
  // 감독 안에서 봉투에 서명하는 자리는 봉투 모듈과 정지 동기화의 답(stop_sync_reply만 받는 포트)뿐이다.
  // 감독 조립의 서명기(signer.ts)는 Signer·ReplyTools 포트의 구현이다: 받은 입력을 감독 키로 sealEnvelope에 그대로 넘기는 두 줄뿐이고
  // 봉투를 만들거나 싣지 않는다(아래 SIGNER 단언). 봉투가 만들어지는 자리는 그대로 봉투 모듈과 정지 동기화의 답이다.
  const sealing = files.filter((file) => file.startsWith("src/supervisor/") && sealCalls(src(file)) > 0);
  // 세션 입력 보내기는 세션 입출력 판의 session_input 하나를 그 판의 서명 포트로 봉한다(시작 봉투가 아니다: 위의 task_start·startDraft 단언에 걸리지 않는다).
  // 도구 호출 모듈도 같은 판의 tool_result 하나를 같은 서명 포트로 봉한다(dispatch/tool-calls.md).
  expect(sealing).toEqual(["src/supervisor/dispatch/envelopes.ts", "src/supervisor/dispatch/session-input.ts", "src/supervisor/dispatch/tool-calls.ts", FRONT_DOOR_KEYS, FRONT_DOOR_LINK, SIGNER, "src/supervisor/transport/connections.ts"]);
  expect(src("src/supervisor/transport/connections.ts")).toContain('seal(input: SealInput<"stop_sync_reply">): Envelope;');
  expect(signerReach(src(SIGNER))).toEqual([]);
});

const SIGNER = "src/supervisor/runtime/signer.ts";
// 현관 연결. 감독의 v2 키 포트로 v2 봉투(인사의 답, 정지 기록·작업 조회)를 봉해 그 연결에 싣는다. v1 시작 봉투는 v2 표에 없어 봉할 수 없다.
// 그 보호는 이 파일이 v1 서명(계약 v1, 감독 서명기, 연결 모듈의 서명 포트)에 닿지 않을 때만 참이므로 아래 셋을 함께 본다.
const FRONT_DOOR_LINK = "src/supervisor/frontdoor/link.ts";
// 모듈을 읽는 줄(여러 줄 import는 from이 있는 끝 줄)은 이것뿐이다. 배정 모듈에서는 Random 타입 한 줄만 읽는다.
// 다른 import·re-export·동적 import()·require를 더하거나 이 줄의 이름을 바꾸면 그 줄이 그대로 드러난다.
const FRONT_DOOR_LINK_IMPORTS = [
  'import type { KeyObject } from "node:crypto";',
  '} from "../../contract/v2/index.ts";',
  'import type { PeerContractAnswer } from "../../ledger/index.ts";',
  'import type { Random } from "../dispatch/ports.ts";',
  'import type { FrontPeers } from "../runtime/peers.ts";',
  'import type { FrontDoorRecoveryQueries, PublicationReply, StopLedgerReply } from "./recovery.ts";',
];
// 봉하는 줄은 v2 키 포트를 부르는 이 한 줄이고 한 번만 나온다(같은 줄을 되풀이해도 seal_count로 드러난다).
const FRONT_DOOR_LINK_SEALS = [
  'const envelope = deps.seal({ sender: "supervisor", recipient: "front-door", action, request_id: requestId, issued_at: issuedAt, nonce: nonceFrom(deps.random), body });',
];
// 줄 목록과 따로 파일 어디에서든 금지하는 글자: v1 서명에 닿는 모듈의 경로, ports.ts 밖의 배정 모듈, 동적 import·require,
// 시작 봉투·송신 포트·표식의 이름.
const FRONT_DOOR_LINK_BANNED: readonly [string, RegExp][] = [
  ["contract/v1", /contract\/v1/],
  ["runtime/signer", /runtime\/signer/],
  ["transport/connections", /transport\/connections/],
  ["dispatch", /dispatch\/(?!ports\.ts["'])/],
  ["dynamic_import", /\bimport\s*\(/],
  ["require", /\brequire\s*\(/],
  ...CANNOT_SEND.filter(([name]) => name !== "seal"),
  ["sealEnvelope", /\bsealEnvelope\b/],
  ["markStartDispatch", /\bmarkStartDispatch\b/],
];
const MODULE_LINE = /\bfrom\s+["']|\bimport\s*["'(]|\brequire\s*\(/;
const linkReach = (source: string): string[] => [
  ...FRONT_DOOR_LINK_BANNED.filter(([, shape]) => shape.test(source)).map(([name]) => name),
  ...source
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => (MODULE_LINE.test(line) && !FRONT_DOOR_LINK_IMPORTS.includes(line)) || (sealCalls(line) > 0 && !FRONT_DOOR_LINK_SEALS.includes(line))),
  ...(sealCalls(source) === FRONT_DOOR_LINK_SEALS.length ? [] : ["seal_count"]),
];

// 실제 현관의 키 포트. 받은 입력을 감독 v2 키로 계약 v2의 seal에 그대로 넘기는 한 줄뿐이다(링크의 seal 포트 구현). 봉투를 만들거나 싣지 않고,
// v1 서명·시작 봉투·송신 포트에 닿는 글자가 없다.
const FRONT_DOOR_KEYS = "src/supervisor/frontdoor/keys.ts";

test("정적: 현관 키 포트는 입력을 v2 키로 그대로 봉하는 한 줄뿐이고 v1 서명·시작 봉투·송신에 닿지 않는다", () => {
  const source = src(FRONT_DOOR_KEYS);
  const lines = source.split("\n").map((line) => line.trim());
  expect(lines.filter((line) => sealCalls(line) > 0)).toEqual(["seal: (input) => FRONTDOOR_CONTRACT.seal(input, sealKey),"]);
  expect(CANNOT_SEND.filter(([name, shape]) => name !== "seal" && shape.test(source)).map(([name]) => name)).toEqual([]);
  expect(sendSites(source)).toEqual([]);
  expect([/contract\/v1/.test(source), /runtime\/signer/.test(source), /\bsealEnvelope\b/.test(source)]).toEqual([false, false, false]);
});

// 실제 현관의 조립. 감독의 v2 봉하기 포트와 현관 공개 키 포트를 부르지 않고 링크에 그대로 넘긴다(봉하는 자리는 위 목록의 링크 하나).
const BOOT = "src/supervisor/runtime/boot.ts";

test("정적: 조립은 v2 봉하기 포트를 부르지 않고 현관 링크에 그대로 넘긴다", () => {
  expect(sealCalls(src(BOOT))).toBe(0);
  expect(src(BOOT).match(/\bseal: liveFront\.seal,/g)?.length).toBe(1);
  expect(src(BOOT).match(/\bfrontDoorKey: liveFront\.frontDoorKey,/g)?.length).toBe(1);
  expect(/\bliveFront\.seal\s*\(/.test(src(BOOT))).toBe(false);
});

test("정적: 현관 연결은 고정한 여섯 줄로만 모듈을 읽고 v2 키 포트로 한 번 봉하며, v1 서명·배정·시작 봉투의 글자가 없다", () => {
  expect(linkReach(src(FRONT_DOOR_LINK))).toEqual([]);
  const lines = src(FRONT_DOOR_LINK).split("\n").map((line) => line.trim());
  expect(lines.filter((line) => MODULE_LINE.test(line))).toEqual(FRONT_DOOR_LINK_IMPORTS);
  expect(lines.filter((line) => sealCalls(line) > 0)).toEqual(FRONT_DOOR_LINK_SEALS);
});

test("대조군: 현관 연결에 v1 서명·배정 모듈에 닿는 줄이나 다른 봉하기를 더하면 위 단언이 잡는다", () => {
  const sealLine = FRONT_DOOR_LINK_SEALS[0] as string;
  for (const [snippet, expected] of [
    ['import { createSigning } from "../runtime/signer.ts";', ["runtime/signer", 'import { createSigning } from "../runtime/signer.ts";']],
    ['import type { Signer, InstructionSink, StartMarker } from "../dispatch/ports.ts";', ["sink", 'import type { Signer, InstructionSink, StartMarker } from "../dispatch/ports.ts";']],
    ['import type { Random, Signer } from "../dispatch/ports.ts";', ['import type { Random, Signer } from "../dispatch/ports.ts";']],
    ['import { createConnections } from "../transport/connections.ts";', ["transport/connections", 'import { createConnections } from "../transport/connections.ts";']],
    ['const v1 = await import("../../contract/v1/index.ts");', ["contract/v1", "dynamic_import", 'const v1 = await import("../../contract/v1/index.ts");']],
    ['import { sealDraft } from "../dispatch/envelopes.ts";', ["dispatch", 'import { sealDraft } from "../dispatch/envelopes.ts";']],
    ['import { sealEnvelope } from "../../contract/v1/index.ts";', ["contract/v1", "sealEnvelope", 'import { sealEnvelope } from "../../contract/v1/index.ts";']],
    ["const e = signer.seal({ ...input, action });", ["const e = signer.seal({ ...input, action });", "seal_count"]],
    [sealLine, ["seal_count"]],
  ] as const) {
    expect([snippet, linkReach(`${src(FRONT_DOOR_LINK)}\n${snippet}`)]).toEqual([snippet, [...expected]]);
  }
});
// 서명기에서 봉하는 줄은 입력을 그대로 넘기는 이 둘뿐이어야 한다. 초안·시작 글자·송신 포트·표식에 닿는 글자가 있으면 그 이름이 드러난다.
const SIGNER_SEALS = ["const signer: Signer = { seal: (input) => sealEnvelope(input, key) };", "seal: (input) => sealEnvelope(input, key),"];
const signerReach = (source: string): string[] => [
  ...CANNOT_SEND.filter(([name, shape]) => name !== "seal" && shape.test(source)).map(([name]) => name),
  ...(/\bmarkStartDispatch\b/.test(source) ? ["markStartDispatch"] : []),
  ...source
    .split("\n")
    .filter((line) => sealCalls(line) > 0)
    .map((line) => line.trim())
    .filter((line) => !SIGNER_SEALS.includes(line)),
];

test("대조군: 서명기에 초안·시작 글자·송신 포트나 다른 봉하기를 넣으면 위 단언이 잡는다", () => {
  expect(sealCalls(src(SIGNER))).toBe(2);
  for (const [snippet, expected] of [
    ["const d = startDraft({ run });", ["startDraft"]],
    ['const a = "task_start";', ["task_start"]],
    ["readonly sink: InstructionSink;", ["sink"]],
    ["ledger.markStartDispatch(x);", ["markStartDispatch"]],
    ["const e = sealEnvelope({ ...input, action: other }, key);", ["const e = sealEnvelope({ ...input, action: other }, key);"]],
  ] as const) {
    expect([snippet, signerReach(`${src(SIGNER)}\n${snippet}`)]).toEqual([snippet, [...expected]]);
  }
});

const UNRECEIVED = "src/supervisor/dispatch/unreceived.ts";
// D-90 닫기 박자가 시작 봉투에 닿을 수 있는 글자. task_start 글자는 항목을 고르는 한 줄에만 있어야 한다: 초안을 손으로 꾸미려면
// action·recipient를 적는 줄에 그 글자를 더 써야 하므로 여기서 걸린다.
// Reflect.apply를 담는 한 줄과 그 이름으로 꺼내 쥔 포트·장부 함수를 부르는 일곱 줄(증거·전역 포트, 장부 읽기, 마지막 확인, 장부 닫기,
// 새 인사 갈래의 장부 읽기 둘(실행 목록·지시 시각)과 서버의 연결 닫기). 뒤의 셋은 연결 번호·실행 ID만 넘기고 봉투를 받지 않는다.
// 다른 줄에서 apply를 쓰거나 부르는 대상을 바꾸면 그 줄이 그대로 드러난다.
const UNRECEIVED_APPLY = [
  "const apply = Reflect.apply;",
  "return { value: apply(bound.fn, bound.receiver, args) };",
  "const answer: unknown = apply(held.unanswered, held.ledger, []);",
  "answer = apply(port.fn, port.receiver, [executorId, connection, version, generation]);",
  "answer = apply(close, receiver, closing);",
  "const read: unknown = apply(port.runs, ledger, []);",
  "const read: unknown = apply(port.times, ledger, [runId]);",
  "answer = apply(shut, shutReceiver, [connection]);",
];
const unreceivedReach = (source: string): string[] => [
  ...(startDraftCalls(source) > 0 ? ["startDraft"] : []),
  ...(sealCalls(source) > 0 || /\bsealDraft\b/.test(source) ? ["seal"] : []),
  ...sendSites(source).filter((site) => site !== "reflect_read" && site !== "reflect_alias_call"),
  ...source
    .split("\n")
    .filter((line) => /\bapply\b/.test(line))
    .map((line) => line.trim())
    .filter((line) => !UNRECEIVED_APPLY.includes(line)),
  ...(/\bmarkStartDispatch\b/.test(source) ? ["markStartDispatch"] : []),
  ...(/\bsendInstruction\b|send-gate|envelopes|sink/i.test(source) ? ["send_import"] : []),
  ...source
    .split("\n")
    .filter((line) => /["'`]task_start["'`]/.test(line))
    .map((line) => line.trim())
    .filter((line) => line !== 'if (action !== "task_start") return null;'),
];

test("정적: D-90 닫기 박자는 task_start를 항목 고르기 한 줄에만 쓰고, 시작 봉투를 만들거나 봉하거나 싣거나 표식을 적을 수 없다", () => {
  expect(unreceivedReach(src(UNRECEIVED))).toEqual([]);
  expect(startLiterals(src(UNRECEIVED))).toBe(1);
});

test("대조군: D-90 닫기 박자에 시작 봉투·송신·표식의 글자나 다른 task_start 줄을 넣으면 위 단언이 잡는다", () => {
  for (const [snippet, expected] of [
    ["const d = startDraft({ run });", ["startDraft"]],
    ["const e = sealDraft(d, signer);", ["seal"]],
    ["await ports.sink.send(e);", ["method_call", "send_import"]],
    ["ledger.markStartDispatch({ runId, requestId, now });", ["markStartDispatch"]],
    ['import { sendInstruction } from "./send-gate.ts";', ["send_import"]],
    ['const body = { action: "task_start", recipient };', ['const body = { action: "task_start", recipient };']],
    ["return apply(send, target, [envelope]);", ["return apply(send, target, [envelope]);"]],
    ["const forward = Reflect.apply;", ["const forward = Reflect.apply;"]],
  ] as const) {
    expect([snippet, unreceivedReach(`${src(UNRECEIVED)}\n${snippet}`)]).toEqual([snippet, [...expected]]);
  }
});

test("대조군: D-90 닫기 박자에 Reflect.apply 별칭의 여덟째 호출을 더하면 송신 자리 목록이 달라진다", () => {
  const base = sendSites(src(UNRECEIVED));
  expect(base.filter((site) => site === "reflect_alias_call").length).toBe(7);
  const eighth = sendSites(`${src(UNRECEIVED)}\nanswer = apply(close, receiver, closing);`);
  expect([eighth.filter((site) => site === "reflect_alias_call").length, eighth.length]).toEqual([8, base.length + 1]);
  // 허용한 줄과 글자가 같은 여덟째 호출도 목록의 수가 잡는다(같은 줄의 반복은 위 줄 목록만으로는 드러나지 않는다).
  expect(unreceivedReach(`${src(UNRECEIVED)}\nanswer = apply(close, receiver, closing);`)).toEqual([]);
});

test("정적: 공유 함수 밖의 송신 자리는 시작 봉투를 만들 수 없는 모듈에 있다", () => {
  for (const file of files) {
    if (file === GATE || sendSites(src(file)).length === 0) continue;
    const source = src(file);
    const executor = file.startsWith("src/executor/") || file.startsWith("src/session/");
    expect([file, startDraftCalls(source), sealCalls(source)]).toEqual([file, 0, executor || file === FRONT_DOOR_LINK ? sealCalls(source) : 0]);
    if (file === FRONT_DOOR_LINK) {
      // v2 공개 면과 고정한 타입 import만 읽고 v1 서명·배정 모듈(초안·표식·서명 포트)에 닿지 않는다("현관 연결" 시험과 같은 판별).
      expect([file, linkReach(source)]).toEqual([file, []]);
    } else if (executor) {
      // 실행기는 자기 키로 봉하고 감독의 초안·서명 포트를 import하지 않는다.
      expect([file, /from\s+["'][^"']*\/supervisor\//.test(source)]).toEqual([file, false]);
    } else {
      // D-90 닫기 박자의 task_start 글자는 항목 고르기 한 줄뿐이고, 그 밖의 줄에 쓰거나 송신 자리를 더하면 "D-90 닫기 박자" 시험이 잡는다.
      expect([file, startLiterals(source)]).toEqual([file, file === UNRECEIVED ? 1 : 0]);
    }
  }
});

// 표식 메서드에 닿는 자리가 있는 파일. 두 판별을 함께 둔다: 점 속성 읽기(쥔 메서드로 부르는 callAfterGate의 꼴, 다른 파일이 메서드를
// 쥐어 부르는 꼴)와 원래 이름의 호출(구조 분해해 같은 이름으로 부르는 꼴. 점이 없어 앞 판별이 보지 못한다). 타입의 Pick 글자는
// 둘 다 아니다.
const MARK_READ = /\.markStartDispatch\b/;
const MARK_CALL = /\bmarkStartDispatch\s*\(/;
const markingFiles = (sources: ReadonlyMap<string, string>) =>
  [...sources].filter(([file, source]) => !file.startsWith("src/ledger/") && (MARK_READ.test(source) || MARK_CALL.test(source))).map(([file]) => file);

test("정적: 표식은 공유 함수에서만 적고, 그 함수 안의 차례는 입력의 칸 쥐기 → 표식 → 마지막 확인 → 포트 호출이다", () => {
  expect(markingFiles(sources)).toEqual([GATE]);
  const gate = src(GATE);
  const body = gate.slice(gate.indexOf("export async function sendInstruction"));
  const at = (needle: string) => body.indexOf(needle);
  const order = [
    "send = (target as InstructionSink).send",
    "const gate = holdBeatValid(holder)",
    "holdStart(start, view.ids)",
    "const marking = callAfterGate(",
    "if (!gate()) return",
    "const verdict = verdictOf(check, stops)",
    "await Reflect.apply(",
  ];
  expect(order.map((needle) => [needle, at(needle) >= 0])).toEqual(order.map((needle) => [needle, true]));
  for (let index = 1; index < order.length; index++) expect([order[index], at(order[index - 1] as string) < at(order[index] as string)]).toEqual([order[index], true]);
  // 입력 객체(holder·포트·start·봉투)의 칸은 진입 때 한 번만 읽는다. 첫 유효 문(표식의 callAfterGate) 뒤 본문에는 그 칸 읽기가 없다:
  // 접근자가 유효 문 뒤에 돌면 그 안에서 흐른 시간을 유효 문도 마지막 확인도 보지 못한다. start의 칸은 holdStart, 유효 문은 holdBeatValid가 읽는다.
  expect(body.slice(at("const marking = callAfterGate(")).match(/\b(?:holder|start|target|envelope|marker)\s*(?:\?\.|\.)\s*[\w$]+/g) ?? []).toEqual([]);
  expect(body.match(/\bstart\s*(?:\?\.|\.)\s*[\w$]+/g) ?? []).toEqual([]);
  expect(body.match(/\bholder\s*(?:\?\.|\.)\s*[\w$]+/g) ?? []).toEqual(["holder.sink"]);
  const helpers = gate.slice(gate.indexOf("function holdBeatValid("), gate.indexOf("export async function sendInstruction"));
  for (const read of ["const fn: unknown = holder.beatValid;", "at = start.at;", "lastCheck = start.lastCheck;", "stops = start.stops;", "const marker = start.marker;", "mark = { receiver: marker, fn: marker.markStartDispatch };"]) {
    expect([read, helpers.includes(read)]).toEqual([read, true]);
  }
  // 표식과 포트 호출 사이에 기다림이 없다(첫 await가 포트 호출이다). 뒤에 줄바꿈이 오는 await도 낱말로 찾는다.
  // .then( 콜백으로 포트 호출을 미루는 것처럼 await 낱말이 없는 양보는 보지 못한다(send-gate.md "정적 시험").
  expect(body.search(/\bawait\b/)).toBe(at("await Reflect.apply("));
  // 공유 함수는 시계·난수를 직접 부르지 않는다.
  for (const banned of ["Date.now", "new Date", "performance.now", "Math.random", "randomUUID", "getRandomValues", "setTimeout", "setInterval", "node:", "bun:", "Bun.", "process."]) {
    expect([banned, gate.includes(banned)]).toEqual([banned, false]);
  }
});

// 쥔 함수를 박자 유효 문 뒤에 부르는 공유 함수(send-gate.ts의 callAfterGate). 본문은 얻기(get) → 유효 문(open) → Reflect.apply 한 번이고,
// 이 이름이 나오는 줄은 import 넷과 장부 쓰기 열둘·송신 표식 하나의 부르는 줄뿐이다. 이 함수로 송신 포트를 부르거나(다른 줄),
// 다른 이름에 담아 부르는 자리가 생기면 줄 목록이 달라진다. 부르는 줄은 쥘 메서드 이름까지 글자 그대로 견준다.
const squash = (text: string) => text.replace(/\s+/g, " ").trim();
const LIFE = "src/supervisor/dispatch/life-loop.ts";
// 인자 원소는 유효 문 전에 함수 안의 배열로 옮긴다: 받은 배열을 그대로 넘기면 Reflect.apply가 유효 문 뒤에 원소(접근자일 수 있다)를 읽는다.
const CALL_AFTER_GATE = "export function callAfterGate(get: () => { readonly receiver: unknown; readonly fn: unknown; readonly args: readonly unknown[] }, open: () => boolean): GatedCall { let held: { readonly receiver: unknown; readonly fn: unknown; readonly args: readonly unknown[] }; try { held = get(); } catch { return { kind: \"threw\" }; } const { receiver, fn, args } = held; if (typeof fn !== \"function\") return { kind: \"threw\" }; const copied: unknown[] = []; try { const length = args.length; for (let index = 0; index < length; index += 1) copied[index] = args[index]; } catch { return { kind: \"threw\" }; } if (!open()) return { kind: \"closed\" }; try { return { kind: \"called\", value: Reflect.apply(fn, receiver, copied) }; } catch { return { kind: \"threw\" }; } }";
const GATED_LINES = [
  "src/supervisor/dispatch/assign-loop.ts: const call = callAfterGate(() => { const ledger = (held = ports.ledger); return { receiver: ledger, fn: ledger.startRun, args: [startInput] }; }, () => beatValid(ports));",
  "src/supervisor/dispatch/assign-loop.ts: const call = callAfterGate(() => { const ledger = ports.ledger; return { receiver: ledger, fn: ledger.assignToolRequest, args: [assignInput] }; }, () => beatValid(ports));",
  "src/supervisor/dispatch/assign-loop.ts: const call = callAfterGate(() => { const ledger = ports.ledger; return { receiver: ledger, fn: ledger.recordStopInstruction, args: [stopInput] }; }, () => beatValid(ports));",
  "src/supervisor/dispatch/assign-loop.ts: import { callAfterGate, holdBeatValid, type MarkFailure, sendInstruction } from \"./send-gate.ts\";",
  "src/supervisor/dispatch/brief-send.ts: const call = callAfterGate(() => { const ledger = ports.ledger; return { receiver: ledger, fn: ledger.recordStopInstruction, args: [stopInput] }; }, beatValid);",
  "src/supervisor/dispatch/brief-send.ts: import { callAfterGate } from \"./send-gate.ts\";",
  "src/supervisor/dispatch/life-loop.ts: const call = callAfterGate(() => { const ledger = ctx.ports.ledger; return { receiver: ledger, fn: ledger.recordFinalizeInstruction, args: [finalizeInput] }; }, () => beatValid(ctx.ports));",
  "src/supervisor/dispatch/life-loop.ts: const call = callAfterGate(() => { const ledger = ctx.ports.ledger; return { receiver: ledger, fn: ledger.recordRenewInstruction, args: [renewInput] }; }, () => beatValid(ctx.ports));",
  "src/supervisor/dispatch/life-loop.ts: const call = callAfterGate(() => { const ledger = ctx.ports.ledger; return { receiver: ledger, fn: ledger.recordStopInstruction, args: [stopInput] }; }, () => beatValid(ctx.ports));",
  "src/supervisor/dispatch/life-loop.ts: import { callAfterGate, holdBeatValid } from \"./send-gate.ts\";",
  "src/supervisor/dispatch/link-loss.ts: const call = callAfterGate(() => { const ledger = ports.ledger; return { receiver: ledger, fn: ledger.markLostFor, args: [lostInput] }; }, () => beatValid(ports));",
  "src/supervisor/dispatch/link-loss.ts: import { callAfterGate, holdBeatValid } from \"./send-gate.ts\";",
  "src/supervisor/dispatch/result-check.ts: const call = callAfterGate(() => { const ledger = ports.ledger; return { receiver: ledger, fn: ledger.markResult, args: [markInput] }; }, () => gateOpen(ports, shut));",
  "src/supervisor/dispatch/result-check.ts: import { callAfterGate, holdBeatValid } from \"./send-gate.ts\";",
  "src/supervisor/dispatch/send-gate.ts: const marking = callAfterGate(() => ({ receiver: mark?.receiver, fn: mark?.fn, args: [input] }), gate);",
  "src/supervisor/dispatch/session-loop.ts: callAfterGate(() => { const ledger = ports.ledger; return { receiver: ledger, fn: ledger.settleHookReports, args: [{ reportIds, now }] }; }, () => beatValid(ports));",
  "src/supervisor/dispatch/session-loop.ts: const admitted = answerOf(callAfterGate(() => { const ledger = ports.ledger; return { receiver: ledger, fn: ledger.admitRun, args: [admitInput] }; }, () => beatValid(ports)));",
  "src/supervisor/dispatch/session-loop.ts: const answer = answerOf(callAfterGate(() => { const ledger = ports.ledger; return { receiver: ledger, fn: ledger.settleReport, args: [input] }; }, () => beatValid(ports)));",
  "src/supervisor/dispatch/session-loop.ts: const call = callAfterGate(() => { const ledger = ports.ledger; return { receiver: ledger, fn: ledger.recordStopInstruction, args: [stopInput] }; }, () => beatValid(ports));",
  "src/supervisor/dispatch/session-loop.ts: const call = callAfterGate(() => { const ledger = ports.ledger; return { receiver: ledger, fn: ledger.startSession, args: [startInput] }; }, () => beatValid(ports));",
  "src/supervisor/dispatch/session-loop.ts: import { callAfterGate, holdBeatValid, sendInstruction } from \"./send-gate.ts\";"
];
const gatedLines = (sources: ReadonlyMap<string, string>) =>
  [...sources]
    .flatMap(([file, source]) =>
      source
        .split("\n")
        .filter((line) => /\bcallAfterGate\b/.test(line) && !line.includes("export function callAfterGate("))
        .map((line) => `${file}: ${line.trim()}`),
    )
    .sort();
const gatedBody = (source: string) => {
  const start = source.indexOf("export function callAfterGate(");
  return start < 0 ? null : squash(source.slice(start, source.indexOf("\n}\n", start) + 2));
};

test("정적: callAfterGate는 얻기 → 박자 유효 문 → Reflect.apply 한 번이고, 그 이름은 장부 쓰기 열둘·송신 표식 하나를 부르는 줄과 import에만 있다", () => {
  expect(gatedBody(src(GATE))).toBe(CALL_AFTER_GATE);
  expect(gatedLines(sources)).toEqual(GATED_LINES);
});

// 쥔 함수를 쥔 수신자로 부르는 send-gate.ts의 callHeld. 본문은 Reflect.apply 한 번이고, 부르는 줄은 박자 유효 문(holdBeatValid)·마지막
// 확인·거절 판별(verdictOf)의 세 줄뿐이다. 송신 포트는 이 함수로 부르지 않는다(포트 호출은 sendInstruction의 마지막 줄 하나다).
const CALL_HELD = "function callHeld(held: Held, args: readonly unknown[]): unknown { return Reflect.apply(held.fn, held.receiver, args); }";
const HELD_LINES = [
  "return callHeld(valid, []) === true;",
  "const answer: unknown = callHeld(check, []);",
  'return stops !== null && callHeld(stops, [answer]) === true ? { kind: "stopped", value: answer as S } : { kind: "check_malformed" };',
];
const heldBody = (source: string) => {
  const start = source.indexOf("function callHeld(");
  return start < 0 ? null : squash(source.slice(start, source.indexOf("\n}\n", start) + 2));
};
const heldLines = (source: string) =>
  source
    .split("\n")
    .filter((line) => /\bcallHeld\b/.test(line) && !line.includes("function callHeld("))
    .map((line) => line.trim());

test("정적: callHeld는 Reflect.apply 한 번이고, 박자 유효 문·마지막 확인·거절 판별의 세 줄에서만 부른다(send-gate.ts 밖에는 없다)", () => {
  expect(heldBody(src(GATE))).toBe(CALL_HELD);
  expect(heldLines(src(GATE))).toEqual(HELD_LINES);
  expect([...sources].filter(([file, source]) => file !== GATE && /\bcallHeld\b/.test(source)).map(([file]) => file)).toEqual([]);
});

test("대조군: callHeld로 송신 포트를 부르거나 본문에 다른 호출을 더하면 위 단언이 잡는다", () => {
  const gate = src(GATE);
  const injected = gate.replace("  if (!gate()) return { kind: \"beat_closed\" };", "  if (!gate()) return { kind: \"beat_closed\" };\n  callHeld({ receiver: target, fn: send as never }, [envelope]);");
  expect(heldLines(injected)).not.toEqual(HELD_LINES);
  const body = gate.replace("return Reflect.apply(held.fn, held.receiver, args);", "void held.receiver; return Reflect.apply(held.fn, held.receiver, args);");
  expect(heldBody(body)).not.toBe(CALL_HELD);
});

test("대조군: callAfterGate로 송신 포트를 부르거나 다른 이름에 담거나, 본문에서 얻기를 유효 문 뒤로 옮기면 위 단언이 잡는다", () => {
  for (const injected of [
    "const sent = callAfterGate(() => ({ receiver: sink, fn: sink.send, args: [envelope] }), () => true);",
    "const relay = callAfterGate;",
  ]) {
    const changed = new Map(sources);
    changed.set(LIFE, `${src(LIFE)}\n${injected}`);
    expect([injected, gatedLines(changed).length]).toEqual([injected, GATED_LINES.length + 1]);
  }
  const moved = src(GATE).replace("if (!open()) return { kind: \"closed\" };", "").replace("held = get();", "if (!open()) return { kind: \"closed\" };\n    held = get();");
  expect([moved !== src(GATE), gatedBody(moved) === CALL_AFTER_GATE]).toEqual([true, false]);
});

test("대조군: 다른 파일에서 표식 메서드를 점 속성으로 쥐어 부르거나, 구조 분해해 원래 이름으로 부르면 위 판별이 잡는다", () => {
  const ASSIGN = "src/supervisor/dispatch/assign-loop.ts";
  for (const [snippet, read, call] of [
    ["const held = port.markStartDispatch; return held(input);", true, false],
    ["const { markStartDispatch } = port; return markStartDispatch(input);", false, true],
  ] as const) {
    const changed = new Map(sources);
    changed.set(ASSIGN, `${src(ASSIGN)}\nfunction staticOnly(port: never, input: never) { ${snippet} }\n`);
    expect([snippet, MARK_READ.test(snippet), MARK_CALL.test(snippet), markingFiles(changed)]).toEqual([snippet, read, call, [ASSIGN, GATE].sort()]);
  }
});

test("대조군: 송신 자리의 모양을 실제로 잡는다", () => {
  expect(
    sendSites(
      [
        "await ports.sink.send(envelope);",
        "const f = ports.sink.send;",
        "await send(envelope);",
        "Reflect.apply(fn, sink, [envelope]);",
        'ports.sink["send"](envelope);',
        "const { send } = ports.sink;",
        "const {\n  send: forward,\n} = sink;",
        "ports.sink.send.call(ports.sink, envelope);",
        "  send(envelope: Envelope): Promise<SendOutcome>;",
        "const call = Reflect.apply;",
        "call(fn, sink, [envelope]);",
        "const { apply: relay } = Reflect;",
        "relay(fn, sink, [envelope]);",
      ].join("\n"),
    ),
  ).toEqual([
    "bare_call",
    "computed",
    "destructure",
    "destructure",
    "method_call",
    "read",
    "read",
    "reflect",
    "reflect_alias_call",
    "reflect_alias_call",
    "reflect_destructure",
    "reflect_read",
  ]);
  expect(startDraftCalls("export function startDraft(input) {}\nconst d = startDraft({ run });")).toBe(1);
});
