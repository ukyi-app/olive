// 실행기 코드의 정적 확인: 지시 본문에서 명령·argv·환경을 읽는 길이 없고, 띄우는 곳은 한 곳이며, 그 계획은 프로필에서만 온다.
// 듣는 곳은 대리가 붙는 경로 유닉스 소켓 한 파일뿐이고, 실행기 자신의 환경을 쓰지 않는다.
import { expect, test } from "bun:test";
import { list, readText } from "../files.ts";

const files = await list("src/executor/**/*.ts");
const code = async (file: string) =>
  (await readText(file))
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("//"))
    .join("\n");

// 실행기가 읽는 본문 칸. 지시(task_start·task_cancel·run_renew·result_finalize·status_query·ack·session_start·session_stop)와 자기가 낸 영수증·보고의 칸뿐이다.
const READABLE = new Set([
  // 지시의 칸
  "run_id",
  "profile_revision",
  "policy_revision",
  "deadline_at",
  // 값 틀로 온 질문의 지문과 대조한다(질문 자체는 본문에 없다).
  "input_digest",
  // 결과 조각 틀로 온 변경 묶음의 지문·길이와 대조한다(묶음 자체는 본문에 없다).
  "bundle",
  // 묶음 없는 리뷰라는 표시. 닫힌 값 하나이고 묶음을 기다릴지와 프로필이 받는지만 가른다.
  "subject",
  "credential",
  "reason",
  "lease_until",
  "run_ids",
  "ids",
  "outcome",
  "result_digest",
  "generation_marker_digest",
  "rule_check_id",
  "takeover_receipt_id",
  // 세션 입력(세션 입출력 판 session_input·session_input_withdraw)의 칸. 원문은 본문이 아니라 값 틀로 온다.
  "input_id",
  "input_job_id",
  "expires_at",
  // 도구 답(세션 입출력 판 tool_result)의 칸. 결과 원문은 본문이 아니라 값 틀로 온다.
  "call_id",
  // 자기가 낸 영수증·보고의 칸(재전송 대조, 정리 사실, 성공 확정의 결과 대조, 종료 값 대조, 결과 본문의 나이)
  "instruction",
  "receipt_id",
  "report_id",
  "instruction_request_id",
  "cleaned_at",
  "result",
  "exit",
  "stopped_at",
  "restarted_marker_digest",
  "new_generation_marker_digest",
]);

function bodyReads(source: string): string[] {
  const found: string[] = [];
  for (const match of source.matchAll(/\bbody\??\.([A-Za-z_$][\w$]*)/g)) if (!READABLE.has(match[1]!)) found.push(`body.${match[1]}`);
  // 이름을 계산해 읽거나, 통째로 펼치거나 풀어 읽는 길도 없다.
  if (/\bbody\??\.?\[/.test(source)) found.push("body[...]");
  if (/\}\s*=\s*[\w.]*\bbody\b/.test(source)) found.push("본문 구조 분해");
  if (/\.\.\.\s*[\w.]*\bbody\b/.test(source)) found.push("본문 펼치기");
  if (/Object\.(entries|keys|values|assign)\([\w.]*\bbody\b/.test(source)) found.push("본문 열거");
  return found;
}

test("정적: 실행기 코드에 지시 본문에서 명령·argv·환경을 읽는 길이 없다(본문은 정한 칸만 이름으로 읽는다)", async () => {
  expect(files.length).toBeGreaterThanOrEqual(6);
  for (const file of files) expect(bodyReads(await code(file)), file).toEqual([]);
  // 대조군: 확인이 실제로 잡는다.
  expect(bodyReads("const a = verified.body.argv; const { env } = verified.body; spawn(...body.command); x = body['image'];")).toEqual([
    "body.argv",
    "body.command",
    "body[...]",
    "본문 구조 분해",
    "본문 펼치기",
  ]);
});

const SPAWNS = /\bBun\.spawn(Sync)?\b|child_process|\bexecFile\b|\bBun\.\$/;

test("정적: 띄우는 곳은 launcher.ts 하나이고, 그 계획은 프로필에서만 만든다. 실행기 자신의 환경을 읽지 않는다", async () => {
  for (const file of files) {
    const source = await code(file);
    const spawns = SPAWNS.test(source);
    expect(spawns, file).toBe(file === "src/executor/launcher.ts");
    expect(/\bprocess\.env\b|\bBun\.env\b|import\.meta\.env/.test(source), file).toBe(false);
  }
  // launcher와 profile은 계약의 지시 타입을 모른다(profile은 역할 이름의 타입만 쓴다).
  // scanImports는 타입만 쓰는 import를 빼므로 소스의 import 줄을 직접 본다.
  for (const file of ["src/executor/launcher.ts", "src/executor/profile.ts"]) {
    const imports = (await code(file)).split("\n").filter((line) => /^import\b/.test(line) && line.includes("contract"));
    expect(imports, file).toEqual(file.endsWith("profile.ts") ? ['import type { Role } from "../contract/v1/index.ts";'] : []);
  }
  // 핵심은 계획을 고정 프로필로만 만든다.
  const worker = await code("src/executor/worker.ts");
  const calls = [...worker.matchAll(/\blaunchPlan\(([^,]+),/g)].map((m) => m[1]!.trim());
  expect(calls).toEqual(["this.profile"]);
});

test("정적: 실제 전체 신호는 containment.ts의 한 자리에서만 만들고, 신호를 주입하는 알고리즘은 제품 코드가 부를 수 없다", async () => {
  const sources = await list("src/**/*.ts");
  expect(sources).toContain("src/executor/containment-core.ts");
  const signalling: string[] = [];
  const importers: string[] = [];
  for (const file of sources) {
    const source = await code(file);
    signalling.push(...[...source.matchAll(/\bprocess\.kill\b/g)].map(() => file));
    if (/containment-core\.ts/.test(source) && file !== "src/executor/containment-core.ts") importers.push(file);
    expect(/\brecordWith\b/.test(source), file).toBe(false);
  }
  expect(signalling).toEqual(["src/executor/containment.ts"]);
  expect(importers).toEqual(["src/executor/containment.ts"]);
  // 코어는 신호를 스스로 만들지 않는다.
  expect(/\bprocess\./.test(await code("src/executor/containment-core.ts"))).toBe(false);
});

test("정적: 새 종료 확인 영수증을 만드는 곳은 남은 수 0을 본 뒤의 한 곳이고, 실행 기록과 사건은 전이 한 자리로만 남긴다", async () => {
  const worker = await code("src/executor/worker.ts");
  expect([...worker.matchAll(/this\.event\("receipt_stopped"/g)]).toHaveLength(1);
  const count = worker.indexOf("const survivors = await bounded(cleanup.survivors()");
  const issue = worker.indexOf('this.event("receipt_stopped"');
  expect(count).toBeGreaterThan(0);
  expect(worker.slice(count, issue)).toContain("if (survivors !== 0)");
  // worker는 저장소의 낮은 쓰기 함수를 직접 부르지 않는다.
  expect(/\bstore\.(noteRun|addOutbox)\(/.test(worker)).toBe(false);
  // 사건을 판단에 쓰는 자리는 validEvents 하나다. 걸러 낸 사건을 다시 읽는 원본 조회를 쓰지 않는다.
  expect(/\bstore\.(outboxFor|outbox)\(/.test(worker)).toBe(false);
  expect(worker).toContain("store.validEvents(");
});

// 실행기가 듣는 곳은 agent-listener.ts의 경로 유닉스 소켓 하나다(D-102: 역할 컨테이너의 대리가 붙는다). 그 밖의 소켓·듣는 API는 실행기 코드에 없다.
const LISTENER = "src/executor/agent-listener.ts";
const SOCKET_APIS = /\bBun\.(serve|listen|connect|udpSocket)\b|\bcreateServer\b|\.listen\(|node:(net|tls|http|https|http2|dgram)\b|\bfetch\(/;

// 듣는 한 파일이 할 수 없는 것: Bun.listen 말고 다른 소켓 API, 두 번 이상 듣기, unix 밖의 주소(TCP의 hostname·port), abstract 이름을 거르지 않기.
function listenerProblems(source: string): string[] {
  const problems: string[] = [];
  const listens = [...source.matchAll(/\bBun\.listen\b/g)].length;
  if (listens !== 1) problems.push(`Bun.listen ${listens}곳`);
  if (SOCKET_APIS.test(source.replaceAll(/\bBun\.listen\b/g, ""))) problems.push("다른 소켓 API");
  const call = /\bBun\.listen\s*(?:<[^>]*>)?\s*\(\s*\{([\s\S]*?)\bsocket\s*:/.exec(source)?.[1] ?? "";
  if (!/^\s*unix\s*:\s*path\s*,\s*$/.test(call)) problems.push("unix 경로 하나만 넘기지 않는다");
  if (/\b(hostname|port|tls)\s*:/.test(source)) problems.push("TCP·TLS 주소 칸");
  if (!source.includes('if (!path.startsWith("/") || path.includes("\\0"))')) problems.push("abstract·상대 경로를 거르지 않는다");
  return problems;
}

test("정적: 실행기 코드는 agent-listener.ts의 경로 유닉스 소켓 하나만 듣고, 그 밖의 소켓·듣는 API를 쓰지 않는다(TCP·abstract 금지)", async () => {
  expect(files).toContain(LISTENER);
  for (const file of files) if (file !== LISTENER) expect(SOCKET_APIS.test(await code(file)), file).toBe(false);
  expect(listenerProblems(await code(LISTENER))).toEqual([]);
  // 대조군: 확인이 실제로 잡는다(TCP로 듣기, 두 번 듣기, 붙기, 경로 검사 빠짐).
  expect(listenerProblems('Bun.listen({ hostname: "0.0.0.0", port: 9, socket: {} }); Bun.listen({ unix: path, socket: {} }); Bun.connect({ unix: path });')).toEqual([
    "Bun.listen 2곳",
    "다른 소켓 API",
    "unix 경로 하나만 넘기지 않는다",
    "TCP·TLS 주소 칸",
    "abstract·상대 경로를 거르지 않는다",
  ]);
  expect(SOCKET_APIS.test('Bun.listen({ unix: "\\0olive" })')).toBe(true);
});

// 세션 실행기(src/session/)와 그 진입점도 같은 규칙을 따른다: 감독에 먼저 붙고(D-55), 지시 본문은 정한 칸만 읽고,
// 환경은 진입점의 sessionSettingsFromEnv(process.env) 한 곳에서만 읽는다.
// 예외(J7·D-259): 띄우는 곳은 child.ts 한 파일이고 그 계획을 만드는 곳은 body-port.ts 한 자리다. 듣는 곳은 경로 유닉스 소켓 셋이고 각각 한 파일이다:
// credential-socket.ts(본체 init에게 자격을 한 번 넘긴다), relay-socket.ts(hc 중계 터미널 안에서 본체 init의 중계 연결 하나를 받는다),
// tool-socket.ts(본체의 MCP 연결기가 도구 호출과 턴 끝 보고마다 붙는다). 셋 다 실행기 쪽 듣기와 같은 규칙(listenerProblems)을 지키고 상대의 uid를
// 본체 uid와 대조한다(자격·중계는 첫 상대, 도구는 연결마다). 상대 uid를 읽는 bun:ffi는 credential-socket.ts 한 파일에서만 쓰고
// 나머지 둘은 그 peerOfSocket을 가져다 쓴다.
const SESSION_ENTRY = "src/main/session-executor.ts";
const SESSION_SPAWN = "src/session/child.ts";
const SESSION_LISTENER = "src/session/credential-socket.ts";
const SESSION_RELAY_LISTENER = "src/session/relay-socket.ts";
const SESSION_TOOL_LISTENER = "src/session/tool-socket.ts";
const SESSION_PORT = "src/session/body-port.ts";
const FFI = /\bbun:ffi\b|\bdlopen\b/;

test("정적: 세션 실행기 코드와 진입점은 child.ts 한 곳에서만 띄우고 credential-socket.ts·relay-socket.ts·tool-socket.ts의 경로 유닉스 소켓만 들으며, 환경은 진입점 한 곳에서만 읽는다", async () => {
  const sessionFiles = await list("src/session/**/*.ts");
  expect(sessionFiles).toEqual([
    "src/session/body-port.ts",
    "src/session/child.ts",
    "src/session/config.ts",
    "src/session/credential-socket.ts",
    "src/session/failed-turns.ts",
    "src/session/generation.ts",
    "src/session/input.ts",
    "src/session/listeners.ts",
    "src/session/peer.ts",
    "src/session/quiet-log.ts",
    "src/session/relay-layout.ts",
    "src/session/relay-serve.ts",
    "src/session/relay-socket.ts",
    "src/session/runtime.ts",
    "src/session/start.ts",
    "src/session/store.ts",
    "src/session/sweep.ts",
    "src/session/tool-socket.ts",
    "src/session/tool-wire.ts",
    "src/session/tools.ts",
    "src/session/turn-report.ts",
    "src/session/watch.ts",
    "src/session/word.ts",
  ]);
  for (const file of [...sessionFiles, SESSION_ENTRY]) {
    const source = await code(file);
    expect(SPAWNS.test(source), file).toBe(file === SESSION_SPAWN);
    if (file === SESSION_LISTENER || file === SESSION_RELAY_LISTENER || file === SESSION_TOOL_LISTENER) expect(listenerProblems(source), file).toEqual([]);
    else expect(SOCKET_APIS.test(source), file).toBe(false);
    expect(FFI.test(source), file).toBe(file === SESSION_LISTENER);
    // 띄우기·듣기 함수를 부르는 곳은 본체 포트 한 파일이다.
    expect(/\bspawnChild\(/.test(source), file).toBe(file === SESSION_PORT || file === SESSION_SPAWN);
    expect(/\bofferCredential\(/.test(source), file).toBe(file === SESSION_PORT || file === SESSION_LISTENER);
    expect(/\bserveRelay\(/.test(source), file).toBe(file === "src/session/relay-serve.ts" || file === SESSION_RELAY_LISTENER);
    expect(/\bserveTools\(/.test(source), file).toBe(file === SESSION_PORT || file === SESSION_TOOL_LISTENER);
    expect(bodyReads(source), file).toEqual([]);
    const envReads = [...source.matchAll(/\bprocess\.env\b|\bBun\.env\b|import\.meta\.env/g)].map((m) => m[0]);
    expect(envReads, file).toEqual(file === SESSION_ENTRY ? ["process.env"] : []);
  }
  expect(await code(SESSION_ENTRY)).toContain("sessionSettingsFromEnv(process.env)");
  // 띄우는 한 파일: Bun.spawn 한 번, 프로그램·argv는 넘긴 계획에서만 온다. 본체 포트는 그 계획을 한 자리에서 설정 값과 고정 argv로 만든다.
  const spawner = await code(SESSION_SPAWN);
  expect([...spawner.matchAll(/\bBun\.spawn\(/g)]).toHaveLength(1);
  expect(spawner).toContain("Bun.spawn([plan.program, ...plan.argv],");
  const port = await code(SESSION_PORT);
  expect([...port.matchAll(/\bspawnChild\(/g)]).toHaveLength(1);
  expect(port).toContain("spawnChild({ program: options.hcBin, argv, cwd: home, env }, {");
  expect(port).toContain("const env = { PATH: CORE_PATH, HOME: home, TMPDIR: tmp, XDG_RUNTIME_DIR: rt, HC_SESSION };");
  // hc에 넘기는 argv는 고정 다섯(serve, 중계 터미널, get, connect, server stop)뿐이다: hc(는 serve와 command 안의 한 자리와 입력 넣기의
  // get(넣기 직전 상태 읽기)·connect, core 끝내기의 server stop,
  // command(는 중계 터미널과 get. 중계 터미널의 argv는 중계 소켓 경로와 본체 uid만 싣는다. 입력 원문은 connect의 표준 입력에만 싣고
  // argv로 글을 받는 hc send는 쓰지 않는다(원문이 /proc의 cmdline에 남는다).
  expect([...port.matchAll(/\bhc\(/g)]).toHaveLength(5);
  expect(port).toContain('export const HC_SERVER_STOP = ["server", "stop"] as const;');
  expect(port).toContain("coreListening ? () => hc(HC_SERVER_STOP) : null");
  expect(port).toContain("const started = hc(argv, captureBytes);");
  expect(port).toContain("connect: (request) => hc(HC_CONNECT, HC_STATUS_MAX_BYTES, request)");
  expect(port).toContain("status: () => hc(HC_GET, HC_STATUS_MAX_BYTES)");
  expect(port).toContain('export const HC_CONNECT = ["connect"] as const;');
  expect(port).not.toMatch(/["']send["']/);
  expect([...port.matchAll(/\bcommand\(/g)]).toHaveLength(2);
  expect(port).toContain("hc(HC_SERVE)");
  expect(port).toContain("command(hcRelayArgv(relaySocket, options.bodyUid))");
  expect(port).toContain("command(HC_GET, HC_STATUS_MAX_BYTES)");
  expect([...port.matchAll(/\bofferCredential\(/g)]).toHaveLength(1);
  expect([...port.matchAll(/\bserveTools\(/g)]).toHaveLength(1);
  // 수신점 검사(D-250)는 진입점이 늘 켠다(시험 밖에서 꺼진 채 넘어가지 않는다).
  expect(await code(SESSION_ENTRY)).toContain("listeners: { procNet: PROC_NET, everyMs: SESSION_BODY.listenerScanMs },");
  // 도구 소켓은 연결마다 상대 uid를 본체 uid와 대조한다(첫 연결 뒤에도 듣는다).
  const tool = await code(SESSION_TOOL_LISTENER);
  expect(tool).toContain("if (peer === null || peer.uid !== options.uid) {");
});

// 본체 init(src/body/)과 MCP 연결기(src/body/mcp.ts), 그 진입점 둘: 띄우는 곳은 program.ts 한 파일(Claude를 PTY에서), 그 계획은 init.ts 한 자리에서
// 고정 argv(CLAUDE_ARGV)와 설정 값으로만 만든다. 소켓은 socket.ts 한 파일에서 경로 유닉스 소켓에 붙기만 하고(Bun.connect 셋: 자격·중계·도구,
// unix 경로만) 듣지 않는다(D-250).
// 환경은 진입점이 출구 프록시 이름 하나만 bodyProxyFromEnv(process.env)로 읽는다. 상대 uid는 세션 쪽 credential-socket.ts의 peerOfSocket을 가져다 쓴다. bun:ffi는 PID 1의 고아 거두기(waitpid)를 위해
// reap.ts 한 파일만 연다. 세션 쪽의 띄우기·듣기 함수(spawnChild·offerCredential)는 부르지 않는다.
const BODY_ENTRY = "src/main/body-init.ts";
const BODY_MCP_ENTRY = "src/main/body-mcp.ts";
const BODY_SPAWN = "src/body/program.ts";
const BODY_SOCKET = "src/body/socket.ts";
const BODY_INIT = "src/body/init.ts";
const BODY_REAP = "src/body/reap.ts";
const LISTENS = /\bBun\.(serve|listen|udpSocket)\b|\bcreateServer\b|\.listen\(/;

test("정적: 본체 init은 program.ts 한 곳에서만 띄우고 socket.ts의 경로 유닉스 소켓 붙기만 쓰며 듣지 않고 환경은 진입점 한 곳에서 출구 프록시만 읽는다", async () => {
  const bodyFiles = await list("src/body/**/*.ts");
  expect(bodyFiles).toEqual(["src/body/auth-watch.ts", "src/body/config.ts", "src/body/connector.ts", "src/body/exit.ts", "src/body/init.ts", "src/body/marks.ts", "src/body/mcp.ts", "src/body/program.ts", "src/body/reap.ts", "src/body/socket.ts", "src/body/sweep.ts"]);
  for (const file of [...bodyFiles, BODY_ENTRY, BODY_MCP_ENTRY]) {
    const source = await code(file);
    expect(SPAWNS.test(source), file).toBe(file === BODY_SPAWN);
    expect(SOCKET_APIS.test(source), file).toBe(file === BODY_SOCKET);
    expect(LISTENS.test(source), file).toBe(false);
    expect(FFI.test(source), file).toBe(file === BODY_REAP);
    expect(/\b(spawnChild|offerCredential|serveTools)\(/.test(source), file).toBe(false);
    expect(/\bspawnProgram\(/.test(source), file).toBe(file === BODY_INIT || file === BODY_SPAWN);
    const envReads = [...source.matchAll(/\bprocess\.env\b|\bBun\.env\b|import\.meta\.env/g)].map((m) => m[0]);
    expect(envReads, file).toEqual(file === BODY_ENTRY ? ["process.env"] : []);
  }
  expect(await code(BODY_ENTRY)).toContain("bodyProxyFromEnv(process.env)");
  // 붙는 한 파일: Bun.connect 둘, 둘 다 넘긴 경로의 unix 칸만 쓴다(TCP 주소 칸 없음).
  const socket = await code(BODY_SOCKET);
  expect([...socket.matchAll(/\bBun\.connect\b/g)]).toHaveLength(3);
  expect([...socket.matchAll(/\bBun\.connect<undefined>\(\{\n\s*unix: path,\n\s*socket: \{/g)]).toHaveLength(3);
  expect(/\b(hostname|port|tls)\s*:/.test(socket)).toBe(false);
  // 띄우는 한 파일: Bun.spawn 한 번, 프로그램·argv는 넘긴 계획에서만 온다. 계획은 init.ts 한 자리에서 고정 argv로 만든다.
  const spawner = await code(BODY_SPAWN);
  expect([...spawner.matchAll(/\bBun\.spawn\(/g)]).toHaveLength(1);
  expect(spawner).toContain("Bun.spawn([plan.program, ...plan.argv], {");
  const init = await code(BODY_INIT);
  expect([...init.matchAll(/\bspawnProgram\(/g)]).toHaveLength(1);
  expect(init).toContain("{ program: options.claudeBin, argv: claudeArgvFor(options), cwd: work, env, ...PTY_SIZE }");
});
