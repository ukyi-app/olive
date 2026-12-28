// 세션 한 바퀴의 종단 시험(시작 → 입력 → 답 도구 → 출력). 양쪽을 함께 돌려 서로 다르게 읽은 계약을 찾는다.
// 실제: 임시 장부, 감독 조립(bootSupervisor, 세션 정책과 실제 현관 켬), 루프백 상호 TLS, 세션 실행기 조립 프로세스(OLIVE_SESSION_BODY=on,
// session-entry.ts), 본체 init 진입점 프로세스(src/main/body-init.ts), MCP 연결기 진입점 프로세스(src/main/body-mcp.ts), 경로 유닉스 소켓 셋.
// 가짜와 그 이유:
// - hc: 실제 hc를 쓰지 않는다(작업 범위). test/session/fake-body.ts의 가짜 hc(deliver 모드: 넣은 글을 중계 터미널 표준 입력에 쓴다).
// - Claude: 가짜 모델(fake-model.ts). 입력 줄을 호출 계획으로 읽어 실제 MCP 연결기를 부른다. 뜰 때 받은 환경(이름, 출구 프록시 값)을 남긴다.
// - 현관: 루프백 TLS로 붙는 가짜 현관. 계약 v2의 공개 면(FRONTDOOR_CONTRACT.seal, 바이트 틀, assembleCandidate)만 쓴다.
// - 세션 실행기 진입점 파일: 세대 표식 경로·본체 uid·수신점 검사의 net 폴더가 고정이라 같은 조립을 그 세 값만 바꿔 띄운다
//   (session-entry.ts 머리 주석). net 폴더는 수신점이 없는 고정 표다. 호스트의 /proc/self/net에는 이 시험의 감독이 듣는 TCP가 보인다.
// - kubelet: 새 파드와 94 뒤의 전체 재시작은 sessionPod가 두 컨테이너 프로세스를 다시 띄워 흉내 낸다. 재시작 지연은 없다.
// - 시계: 실제 시계다. 세션 실행기는 별도 프로세스라 가짜 시계를 나눌 수 없다.
import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { CONNECTOR_WATCH } from "../../src/body/config.ts";
import { callTool } from "../../src/body/socket.ts";
import { assembleCandidate, type CandidateChunkReply } from "../../src/contract/v2/index.ts";
import { TOOL_SOCKET } from "../../src/session/relay-layout.ts";
import { encodeToolRequest } from "../../src/session/tool-wire.ts";
import { interruptedText } from "../../src/supervisor/frontdoor/blocked-notice.ts";
import { executorKey, loopbackTime } from "../supervisor/runtime/boot-world.ts";
import { fakeHcFiles, startOf } from "../session/fake-body.ts";
import { writeNetDir } from "../session/proc-net-fixture.ts";
import {
  answered, answeredSession, arrivals, beats, bodyInit, CHART_PROXY, cleanUp, count, ME, MODEL_ENV_KEYS, modelResults, proxy, replies, running, SECRET, sessionExecutor, sessionPod, sha256, SHORT_CONNECTOR_LIMIT,
  STOP_GENERATION, firstBoot, supervisor, textOf, until, world,
} from "./session-world.ts";

afterEach(cleanUp);

test("세션 한 바퀴: session_start → 접수·자격 → 첫 idle 뒤 시작 → 현관 입력이 본체에 한 번 → request_reply → tool_result와 현관 출력 하나. 감독 거절·재전송·session_stop 뒤 호출", async () => {
  const w = world();
  // 첫 기동은 새 파드라 규칙 확인용 재시작(94)으로 끝나고 저장소 ID가 생긴다(README "세대 판단" 2). 감독에 붙지 않으므로 주소는 자리값이다.
  const probe = sessionExecutor(w, 9);
  expect(await probe.proc.exited).toBe(94);
  const storeId = readFileSync(join(w.dirs.store, "storage-id"), "utf8").trim();
  const sup = await supervisor(w, storeId);
  const relay = proxy();
  relay.target.port = sup.port;
  const body = bodyInit(w);
  const exec = sessionExecutor(w, await relay.listening);
  const supLog = () => sup.log.all();
  const execSaid = (text: string) => count(exec.log, (l) => l.includes(text));

  // 1. 시작: 감독의 세션 박자가 session_start를 내고, 실행기가 접수한 뒤 감독이 그 연결로 자격 값을 보내고, 본체 init이 그 값을 받아 모델을
  //    띄우고, hc가 본 첫 idle 뒤 receipt_started. 감독은 그 영수증으로 실행을 running으로 옮겨 입력 송신기가 대기 입력을 찾기 시작한다.
  await sup.log.next((e) => e.event === "session_input" && e.fields.reason === "no_pending_input", "running이 된 세션", 15_000);
  expect(count(supLog(), (e) => e.event === "session_beat" && e.fields.kind === "sent")).toBe(1);
  expect(execSaid("session_start를 접수했다")).toBe(1);
  // 자격 파일은 참조(지문)를 만들 때와 값을 보낼 때 읽는다. 읽는 자리는 고정 계정의 그 키와, 1분마다의 안내 줄이 보는 발급 기록이다. 이 세계는
  // 발급 기록의 자리에도 자격 값을 준다: 아래에서 어느 기록에도 그 값이 없는지 본다.
  expect(new Set(sup.credentialReads)).toEqual(new Set(["acct-a/TOKEN_ISSUE", "acct-a/CLAUDE_CODE_OAUTH_TOKEN"]));
  expect(exec.log).toContainEqual(expect.stringMatching(new RegExp(`자격 값을 본체에 넘겼다\\(상대 pid \\d+, uid ${ME}\\)`)));
  expect(body.log).toContain("olive body-init: 자격 값을 받았다");
  expect(execSaid("본체의 첫 idle을 봤다")).toBe(1);
  expect(execSaid("본체가 떴다")).toBe(1);
  const runDir = (await readdir(w.dirs.sessions))[0]!;
  const hc = fakeHcFiles(join(w.dirs.sessions, runDir, "home"));
  for (const where of [exec.log.join("\n"), body.log.join("\n"), hc.screen(), JSON.stringify(supLog())]) expect(where.includes(SECRET)).toBe(false);
  // 모델은 차트의 출구 프록시를 받았고, 본체 init 환경의 다른 프록시·자격 이름은 받지 않았다.
  const modelEnv = modelResults(w).filter((r) => r.source === "env");
  expect(modelEnv).toEqual([{ source: "env", keys: MODEL_ENV_KEYS, proxy: CHART_PROXY }]);

  // 2. 입력: 현관 입력 하나 → 감독이 현관에 원문을 묻고 session_input + 값 틀 → 실행기가 hc connect로 본체에 한 번 넣고 receipt_input(inserted)
  //    → 감독이 처리 위치를 적고 ack. 모델은 그 줄을 호출 계획으로 읽는다.
  const input = await sup.front.submit([["request_reply", { text: "안녕하세요" }], ["worker_status", { ref: randomUUID() }], ["no_such_tool", {}]]);
  expect(input.status).toEqual({ state: "confirmed", result: { outcome: "queued" } });
  await until(() => count(modelResults(w), (r) => r.source === "input" && r.name !== undefined) === 3, "모델의 호출 셋");
  const receipt = await sup.log.next((e) => e.event === "session_receipt" && e.fields.inputJobId === input.jobId, "receipt_input 반영");
  expect(receipt.fields).toMatchObject({ kind: "applied", processedSeq: 1, ack: "written" });
  expect(count(sup.front.received.all(), (e) => e.header.action === "source_fetch")).toBe(1);
  expect(hc.sends()).toEqual([{ method: "terminal.send", id: 1, terminal: "body", if: "idle", keys: ["if", "terminal", "text"], sha: sha256(input.bytes) }]);
  expect(modelResults(w).filter((r) => r.source === "input" && r.sha !== undefined).map((r) => r.sha)).toEqual([sha256(input.bytes)]);

  // 3. 답 도구: 모델 → MCP 연결기 → 도구 소켓 → tool_call + 값 틀 → 감독의 request_reply 처리기 → 현관에 출력 하나(posted) → tool_result + 값 틀
  //    → 모델에게 처리기의 답 JSON. 출력은 그 입력에 묶이고 내용은 모델이 넘긴 글이다.
  const results = modelResults(w).filter((r) => r.source === "input" && r.name !== undefined);
  const reply = results.find((r) => r.name === "request_reply");
  expect(reply!.answer!.result!.isError).toBe(false);
  const answer = textOf(reply);
  expect(answer).toEqual({ outcome: "ok", tool: "request_reply", job_id: expect.any(String), delivery: "confirmed" });
  const outputs = sup.front.received.all().filter((e) => e.header.action === "reply_candidate");
  expect(outputs).toHaveLength(1);
  const output = outputs[0]!.body as { job_id: string; input_job_id: string; candidate_digest: string; stop_generation: number };
  expect(output).toMatchObject({ job_id: answer.job_id, input_job_id: input.jobId, stop_generation: STOP_GENERATION });
  const ask = sup.front.put("candidate_fetch", { candidate_digest: output.candidate_digest, offset: 0 });
  const chunk = await sup.front.received.next((e) => e.header.action === "candidate_chunk" && (e.body as { in_reply_to?: unknown }).in_reply_to === ask.header.request_id, "후보 조각");
  const assembled = assembleCandidate(output.candidate_digest, [{ answered: true, reply: chunk.body as CandidateChunkReply }]);
  expect(assembled.kind).toBe("complete");
  if (assembled.kind === "complete") expect(JSON.parse(new TextDecoder().decode(assembled.bytes))).toEqual({ v: 1, text: "안녕하세요" });

  // 갈래 1. 거절: 감독 처리기가 없는 도구(worker_status)는 감독이 tool-calls.ts의 거절 꼴로 답하고, 모델에게는 그 JSON 그대로
  //    isError: true인 결과로 보인다(src/session/tool-wire.ts의 SUPERVISOR_FAILURES). MCP 연결기의 도구 목록에 없는 이름(no_such_tool)은 감독에
  //    닿지 않고 JSON-RPC -32602다.
  const refused = results.find((r) => r.name === "worker_status");
  expect(refused!.answer!.result!.isError).toBe(true);
  expect(textOf(refused)).toEqual({ outcome: "refused", tool: "worker_status", reason: "unknown_tool", field: null });
  expect(results.find((r) => r.name === "no_such_tool")!.answer).toMatchObject({ error: { code: -32602 } });
  expect(supLog().filter((e) => e.event === "tool_call" && e.fields.kind === "call").map((e) => e.fields.tool)).toEqual(["request_reply", "worker_status"]);

  // 갈래 2. 현관의 재전송(같은 job_id, 같은 본문): queued로 답하고 원문을 다시 묻지 않으며 본체에 다시 넣지 않는다.
  expect(await sup.front.resubmit(input.jobId)).toEqual({ state: "confirmed", result: { outcome: "queued" } });

  // 갈래 3. 넣는 중에 감독 연결이 끊김: hc가 글을 받은 뒤 답하기 전에 연결을 끊는다. 다시 붙은 연결로 감독이 같은 입력을 새 전달(새 input_id)로
  //    보내도 실행기는 저장소에 적힌 input_job_id라 넣지 않고 inserted로 답한다. 본체에 들어간 것은 한 번이다.
  //    첫 턴을 마친 모델은 done을 내고 그대로 둔다(실제 Claude Code의 순서, fake-model.ts). 둘째 입력은 그 상태에서 들어간다.
  await until(() => hc.state()?.status?.state === "done", "첫 턴 뒤 done");
  writeFileSync(join(hc.dir, "hold-connect"), "");
  const second = await sup.front.submit([]);
  await until(() => hc.sends().length === 2, "둘째 입력의 hc connect");
  relay.cut();
  const sentSecond = () => count(supLog(), (e) => e.event === "session_input" && e.fields.kind === "sent" && e.fields.inputJobId === second.jobId);
  await until(() => sentSecond() >= 2, "다시 붙은 연결의 새 전달");
  rmSync(join(hc.dir, "hold-connect"));
  await sup.log.next((e) => e.event === "session_receipt" && e.fields.inputJobId === second.jobId && e.fields.kind === "applied", "둘째 입력의 반영");
  await until(() => modelResults(w).filter((r) => r.sha === sha256(second.bytes)).length === 1, "둘째 입력의 모델 도착");
  expect(hc.sends().map((s) => s.sha)).toEqual([sha256(input.bytes), sha256(second.bytes)]);
  // 첫 입력은 idle을 읽어 if idle로, 둘째 입력은 done을 읽어 if 없이 넣었다(hc 0.1.23의 if는 idle·working만 받는다).
  expect(hc.sends().map((s) => s.keys)).toEqual([["if", "terminal", "text"], ["terminal", "text"]]);
  // 원문은 전달마다 현관에 다시 묻는다(sources.ts: 사본을 두지 않는다). 첫 입력 하나 + 둘째 입력의 전달 수.
  expect(count(sup.front.received.all(), (e) => e.header.action === "source_fetch")).toBe(1 + sentSecond());
  // 감독은 다시 붙은 연결로 한 번 더 보냈고(전달 둘), 실행기는 그 전달을 원래 넣기의 결과 뒤에 판단해 넣지 않았다.
  expect(sentSecond()).toBe(2);
  expect(execSaid(`이미 넣은 입력이다(input_job_id ${second.jobId}). 다시 넣지 않는다`)).toBe(1);

  // 갈래 4. session_stop 뒤 호출: 감독을 다시 띄우면 지금 복원 규칙(복원 3단계의 markLost)이 running 세션 실행을 unknown_running으로 옮기고
  //    세션 박자가 session_stop(session_broken)을 낸다. 함정: 이 규칙이 바뀌면 정지를 부르는 다른 길로 바꾼다.
  //    실행기는 정지를 적고 94로 끝나며 본체 포트가 도구 소켓을 지운다. 그 뒤 모델의 호출은 control_unavailable이고 감독에 닿지 않는다.
  await sup.stop();
  const sup2 = await supervisor(w, storeId);
  relay.target.port = sup2.port;
  expect(await exec.proc.exited).toBe(94);
  expect(execSaid("session_stop을 적었다(session_broken")).toBe(1);
  expect(sup2.log.all()).toContainEqual({ event: "session_beat", fields: { kind: "stopped", stops: "unknown_running:stop_sent", settles: "" } });
  writeFileSync(join(w.model.plans, "after-stop.json"), JSON.stringify({ calls: [["request_reply", { text: "정지 뒤" }]] }));
  await until(() => modelResults(w).some((r) => r.source === "plan"), "정지 뒤 호출의 답");
  const late = modelResults(w).find((r) => r.source === "plan");
  expect(late!.answer!.result).toEqual({ content: [{ type: "text", text: JSON.stringify({ error: "control_unavailable" }) }], isError: true });
  expect(sup2.log.all().filter((e) => e.event === "tool_call")).toEqual([]);
  expect(sup2.front.received.all().filter((e) => e.header.action === "reply_candidate")).toEqual([]);
  expect(hc.sends()).toHaveLength(2);
  for (const log of [supLog(), sup2.log.all()]) expect(log.filter((e) => e.event === "fatal")).toEqual([]);
  // 한 바퀴 내내 깨짐 감시(본체 끝남·중계 끊김·수신점)는 보고하지 않았다. 정지는 감독의 session_stop 하나로 왔다.
  expect(exec.log.filter((l) => l.includes("이 깨졌다(") || l.includes("의 깨짐("))).toEqual([]);
}, 60_000);

test("세션 깨짐: 시작된 실행 동안 파드 네트워크에 수신점이 생기면 중계 터미널이 실제로 끝나고(hc server stop) 본체 쪽 중계가 닫히며 report_session_broken(relay_lost)을 낸다", async () => {
  const w = world();
  const probe = sessionExecutor(w, 9);
  expect(await probe.proc.exited).toBe(94);
  const storeId = readFileSync(join(w.dirs.store, "storage-id"), "utf8").trim();
  const sup = await supervisor(w, storeId);
  const body = bodyInit(w);
  const exec = sessionExecutor(w, sup.port);
  const execSaid = (text: string) => count(exec.log, (l) => l.includes(text));
  await sup.log.next((e) => e.event === "session_input" && e.fields.reason === "no_pending_input", "running이 된 세션", 15_000);
  expect(modelResults(w).filter((r) => r.source === "env")).toEqual([{ source: "env", keys: MODEL_ENV_KEYS, proxy: CHART_PROXY }]);
  const hc = fakeHcFiles(join(w.dirs.sessions, (await readdir(w.dirs.sessions))[0]!, "home"));
  const relayPid = hc.relayPid()!;
  const relayStart = startOf(relayPid);
  expect(relayStart).not.toBeNull();

  // 제어의 뿌리 밖 경로에 유닉스 수신점이 생긴다(본체가 수신점을 연 변형). 감시는 10초(SESSION_BODY.listenerScanMs)마다 본다.
  writeNetDir(w.procNet, [{ kind: "unix_listen", inode: "64540053", path: join(w.root, "late.sock") }]);
  await until(() => execSaid("근거 listener_found") === 1, "수신점 깨짐의 보고", 25_000);
  expect(execSaid("제어가 열지 않은 수신점 때문에 중계 터미널을 끊는다(listener_found, unix inode 64540053")).toBe(1);
  // 중계 터미널이 실제로 끝났다: 중계 프로그램이 없고, 본체 init은 중계가 닫힌 것을 보았다(Claude는 살려 둔다, 정리는 감독의 session_stop).
  await until(() => startOf(relayPid) !== relayStart, "중계 프로그램의 끝");
  expect(hc.calls().at(-1)).toEqual(["server", "stop"]);
  await until(() => body.log.includes("olive body-init: 중계가 닫혔다. Claude는 살려 둔다"), "본체 쪽 중계 닫힘");
  expect(execSaid("hc server stop으로 core가 끝나지 않아")).toBe(0);
  expect(body.proc.exitCode).toBeNull();
}, 60_000);

test("세션 파드만 교체: 감독은 그대로여도 새 세대가 앞 실행의 깨짐을 보고해 정지 하나로 새 세션이 열리고, 교체 중에 온 말은 새 세션에 한 번 가고 답도 한 번이다", async () => {
  const s = await answeredSession();
  expect(beats(s.sup, "sent")).toHaveLength(1);
  await s.removePod();
  const during = await s.sup.front.submit([["request_reply", { text: "교체 중" }]]);
  const pod = sessionPod({ ...s.w, podUid: randomUUID() }, s.port);
  await until(() => beats(s.sup, "sent").length === 2, "새 세션의 session_start");
  await answered(s.sup, during.jobId);
  // 입력은 하나씩 차례로 간다. 뒤에 낸 말의 답까지 왔으면 앞 말의 두 번째 전달도 이미 드러났다.
  const last = await s.sup.front.submit([["request_reply", { text: "교체 뒤" }]]);
  await answered(s.sup, last.jobId);

  expect(beats(s.sup, "sent")).toHaveLength(2);
  expect(beats(s.sup, "stopped").map((e) => e.fields.stops)).toEqual(["broken_report:stop_sent"]);
  expect(pod.said("session_stop을 적었다(session_broken")).toBe(1);
  for (const input of [s.first, during, last]) {
    expect(arrivals(s.w, input.bytes)).toBe(1);
    expect(replies(s.sup, input.jobId)).toBe(1);
  }
}, 60_000);

test("답 없이 인증 실패로 끝난 턴: 그 말에 실패를 알리는 글이 한 번 나가고, 세션이 바뀐 뒤에도 되풀이되지 않는다", async () => {
  const s = await answeredSession();
  // 가짜 모델의 호출에는 모델의 표식(_meta)이 없어 연결기는 관리 훅으로 본다.
  const failed = await s.sup.front.submit([
    ["turn_start", { prompt_id: "p1" }],
    ["turn_end", { event: "StopFailure", prompt_id: "p1", error: "authentication_failed" }],
  ]);
  await answered(s.sup, failed.jobId);
  const output = s.sup.front.received.all().find((e) => e.header.action === "reply_candidate" && (e.body as { input_job_id?: unknown }).input_job_id === failed.jobId)!;
  expect(await s.sup.front.textIn(output)).toBe("지금은 답하지 못했어요. 모델 로그인에 문제가 있어 관리자 확인이 필요해요.");

  await s.removePod();
  sessionPod({ ...s.w, podUid: randomUUID() }, s.port);
  await until(() => beats(s.sup, "sent").length === 2, "새 세션의 session_start");
  const last = await s.sup.front.submit([["request_reply", { text: "교체 뒤" }]]);
  await answered(s.sup, last.jobId);
  for (const input of [failed, last]) {
    expect(arrivals(s.w, input.bytes)).toBe(1);
    expect(replies(s.sup, input.jobId)).toBe(1);
  }
}, 60_000);

// 턴 하나의 호출 계획: 답 없이 오류로 끝난 턴과, 모델이 답하고 마친 턴. 훅의 호출까지 싣는다.
let turns = 0;
const failedTurn = (error: string) => {
  const prompt_id = `f${++turns}`;
  return [["turn_start", { prompt_id }], ["turn_end", { event: "StopFailure", prompt_id, error }]];
};
const goodTurn = (text: string) => {
  const prompt_id = `g${++turns}`;
  return [["turn_start", { prompt_id }], ["request_reply", { text }], ["turn_end", { event: "Stop", prompt_id, stop_hook_active: "false" }]];
};
async function podSession(over: Parameters<typeof supervisor>[5] = {}, diagnosis?: Parameters<typeof supervisor>[2], accounts?: Parameters<typeof supervisor>[6], disk?: Parameters<typeof supervisor>[3], time?: Parameters<typeof supervisor>[4]) {
  const w = world();
  const probe = sessionExecutor(w, 9);
  expect(await probe.proc.exited).toBe(94);
  const sup = await supervisor(w, readFileSync(join(w.dirs.store, "storage-id"), "utf8").trim(), diagnosis, disk, time, over, accounts);
  const pod = sessionPod(w, sup.port);
  await running(sup);
  // 낸 말 하나와 그 말에 나간 글.
  const say = async (calls: unknown[][]) => {
    const input = await sup.front.submit(calls);
    await answered(sup, input.jobId);
    const output = sup.front.received.all().find((e) => e.header.action === "reply_candidate" && (e.body as { input_job_id?: unknown }).input_job_id === input.jobId)!;
    return { ...input, text: await sup.front.textIn(output) };
  };
  return { w, sup, pod, say, sessions: () => beats(sup, "sent").length };
}

test("인증 실패가 이어짐: 바로 한 번만 새 세션을 열고, 그 세션도 실패하면 다음 간격까지 온 말은 본체에 넣지 않고 답할 수 없다는 글로 한 번씩 답한다", async () => {
  const s = await podSession();
  const first = await s.say(failedTurn("authentication_failed"));
  expect(first.text).toStartWith("지금은 답하지 못했어요.");
  await until(() => s.sessions() === 2, "새 세션의 session_start", 20_000);

  const second = await s.say(failedTurn("authentication_failed"));
  expect(second.text).toStartWith("지금은 답하지 못했어요.");
  await until(() => s.pod.said("실패한 턴 뒤 새 세션을 열기까지") === 1, "간격의 기다림");
  const waiting = [await s.say(goodTurn("하나")), await s.say(goodTurn("둘"))];
  for (const input of waiting) {
    expect(input.text).toStartWith("지금은 답할 수 없어요.");
    expect(arrivals(s.w, input.bytes)).toBe(0);
  }
  for (const input of [first, second]) expect(arrivals(s.w, input.bytes)).toBe(1);
  for (const input of [first, second, ...waiting]) expect(replies(s.sup, input.jobId)).toBe(1);
  expect(s.sessions()).toBe(2);
  expect(s.pod.controlExits).toEqual([94]);
  expect(beats(s.sup, "stopped").map((e) => e.fields.stops)).toEqual(["broken_report:stop_sent"]);
}, 60_000);

test("일시 오류: 같은 세션이 다음 말에 답하고, 이어서 세 번 실패하면 새 세션이 다음 말에 답한다. 실패한 말은 다시 들어가지 않는다", async () => {
  const s = await podSession();
  const inputs = [await s.say(failedTurn("server_error")), await s.say(failedTurn("overloaded"))];
  const recovered = await s.say(goodTurn("회복"));
  expect(recovered.text).toBe("회복");
  for (const error of ["overloaded", "server_error"]) inputs.push(await s.say(failedTurn(error)));
  const again = await s.say(goodTurn("또 회복"));
  expect(again.text).toBe("또 회복");
  expect(s.sessions()).toBe(1);

  for (const error of ["server_error", "server_error", "server_error"]) inputs.push(await s.say(failedTurn(error)));
  await until(() => s.sessions() === 2, "새 세션의 session_start", 20_000);
  const last = await s.say(goodTurn("새 세션"));
  expect(last.text).toBe("새 세션");
  for (const input of [...inputs, recovered, again, last]) {
    expect(arrivals(s.w, input.bytes)).toBe(1);
    expect(replies(s.sup, input.jobId)).toBe(1);
  }
  expect(s.sessions()).toBe(2);
}, 90_000);

test("사용 한도: 그 세션에 더 넣지 않고 새 세션도 바로 열지 않으며, 온 말마다 한도라는 글로 한 번씩 답한다", async () => {
  const s = await podSession();
  const failed = await s.say(failedTurn("rate_limit"));
  expect(failed.text).toBe("지금은 답하지 못했어요. 모델 사용이 제한돼 있어요.");
  const waiting = [await s.say(goodTurn("하나")), await s.say(goodTurn("둘"))];
  for (const input of waiting) {
    expect(input.text).toStartWith("지금은 답할 수 없어요. 모델 사용이 제한돼 있어요.");
    expect(arrivals(s.w, input.bytes)).toBe(0);
  }
  expect(arrivals(s.w, failed.bytes)).toBe(1);
  for (const input of [failed, ...waiting]) expect(replies(s.sup, input.jobId)).toBe(1);
  expect(s.sessions()).toBe(1);
}, 60_000);

for (const accountRecord of [false, true]) test(`턴의 까닭(계정에 적기 ${accountRecord ? "켬" : "끔"}): 까닭 칸이 든 답 글이 오면 감독의 기록에 실행 ID와 이름 한 줄이 남고 글은 그대로 한 번 나간다`, async () => {
  const s = await podSession(accountRecord ? { accountRecord } : {});
  // 턴을 끝내지 않고 까닭만 보내려고 도구 소켓에 직접 넣는다. 턴의 시작만 알려 그 말에 아직 답이 없게 둔다.
  const input = await s.sup.front.submit([["turn_start", { prompt_id: "direct" }]]);
  await s.sup.log.next((e) => e.event === "session_receipt" && e.fields.inputJobId === input.jobId && e.fields.kind === "applied", "입력의 반영");
  const [run] = await readdir(s.w.dirs.relay);
  const args = new TextEncoder().encode(JSON.stringify({ text: "지금은 답하지 못했어요.", turn_failure: "rate_limit" }));
  const reply = await callTool(join(s.w.dirs.relay, run!, TOOL_SOCKET), encodeToolRequest("request_reply", args));
  expect(reply.kind === "error" ? reply : JSON.parse(new TextDecoder().decode(reply.value))).toMatchObject({ outcome: "ok", delivery: "confirmed" });

  const fields = (event: string) => s.sup.log.all().filter((e) => e.event === event).map((e) => e.fields);
  await until(() => fields("turn_failure").length > 0, "까닭의 기록");
  const { runId } = fields("session_input").find((f) => f.kind === "sent" && f.inputJobId === input.jobId)!;
  expect(fields("turn_failure")).toEqual([{ runId: runId!, error: "rate_limit" }]);
  expect(replies(s.sup, input.jobId)).toBe(1);
  const output = s.sup.front.received.all().find((e) => e.header.action === "reply_candidate")!;
  expect(await s.sup.front.textIn(output)).toBe("지금은 답하지 못했어요.");
  if (accountRecord) await until(() => fields("account_record").length > 0, "계정에 적은 기록");
  expect(fields("account_record")).toEqual(accountRecord ? [{ runId: runId!, source: "turn", outcome: "recorded", cause: "rate_limit", reason: null }] : []);
  const accounts = s.sup.ledger.peekAccounts();
  expect(accounts.known && accounts.value.states.map((row) => [row.method, row.block?.state, row.cause])).toEqual(accountRecord ? [["subscription", "limited", "rate_limit"]] : []);
  // 끈 감독의 장부에도 앞서 적힌 한도가 있을 수 있다.
  if (!accountRecord) {
    const now = Date.now();
    expect(s.sup.ledger.recordAccountFailure({ runId: runId as string, cause: "rate_limit", block: { state: "limited", recheckAt: now + 30 * 60_000 }, failedAt: now, now })).toMatchObject({ ok: true });
  }
  const before = s.sup.ledger.peekAccounts();
  // 막힌 것으로 적힌 계정으로도 대화가 이어진다.
  expect((await s.say(goodTurn("이어서"))).text).toBe("이어서");
  // 도구 없이 글로만 답한 턴도 한도를 지운다. 끈 감독은 계정 표를 그대로 둔다.
  const beats = fields("beat").length;
  await until(() => fields("beat").length > beats + 5, "답 뒤의 박자");
  const after = s.sup.ledger.peekAccounts();
  if (accountRecord) expect(after.known && after.value.states.map((row) => row.block)).toEqual([null]);
  else expect(after).toEqual(before);
  expect(fields("account_record").map((f) => f.outcome)).toEqual(accountRecord ? ["recorded", "cleared"] : []);
}, 60_000);

for (const [who, turn] of [
  ["연결기", failedTurn("rate_limit")],
  // 답을 다 한 뒤 실패해 그 말에는 실패 글이 없다. 까닭은 제어가 다음 말의 글에 싣는다.
  ["제어", [["turn_start", { prompt_id: "told" }], ["request_reply", { text: "답" }], ["turn_end", { event: "StopFailure", prompt_id: "told", error: "rate_limit" }]]],
] as const) test(`턴의 까닭: ${who}의 글이 실은 한도가 계정에 한 번 적히고, 그 뒤에 온 말의 글은 그 한도를 다시 적지 않는다`, async () => {
  const s = await podSession({ accountRecord: true });
  const fields = (event: string) => s.sup.log.all().filter((e) => e.event === event).map((e) => e.fields);
  await s.say(turn as unknown[][]);
  const limited = () => {
    const accounts = s.sup.ledger.peekAccounts();
    return accounts.known ? accounts.value.states.map((row) => [row.block?.state, row.cause, row.failedAt]) : null;
  };
  const waiting = [await s.say(goodTurn("하나"))];
  await until(() => fields("account_record").some((f) => f.outcome === "recorded"), "계정에 적은 기록");
  const first = limited();
  expect(first).toEqual([["limited", "rate_limit", expect.any(Number)]]);
  waiting.push(await s.say(goodTurn("둘")));
  for (const input of waiting) expect(input.text).toStartWith("지금은 답할 수 없어요. 모델 사용이 제한돼 있어요.");
  const expected = who === "연결기" ? ["rate_limit", "unknown", "unknown"] : ["rate_limit", "unknown"];
  await until(() => fields("account_record").length === expected.length, "나머지 글의 기록");
  expect(fields("turn_failure").map((f) => f.error)).toEqual(expected);
  expect(fields("account_record").map((f) => f.outcome)).toEqual(expected.map((error) => (error === "unknown" ? "no_state" : "recorded")));
  expect(limited()).toEqual(first);
}, 60_000);

const registryOf = (names: string[]) => ({
  schema: "olive-account-registry/v1",
  creditsEnabled: false,
  accounts: names.map((name) => ({ name, enabled: true, methods: ["subscription"] })),
  orders: { orchestrator: { subscriptions: names }, diagnosis: { credits: [], subscriptions: names }, isolated_reader: { subscriptions: names.slice(0, 1) } },
});

test("계정을 고르는 감독: 한도에 걸린 세션을 감독이 바로 끝내 다음 계정의 새 세션이 다음 말에 답하고, 그 계정도 걸리면 세션을 끝낸 뒤 감독이 직접 안내한다", async () => {
  const [first, second] = ["acct-a", "acct-b"];
  const s = await podSession({ accountRecord: true, accountSwitching: true }, undefined, registryOf([first, second]));
  const stops = () => beats(s.sup, "stopped").map((e) => e.fields.stops);
  const used = () => {
    const runs = s.sup.ledger.listRuns();
    return runs.known ? runs.value.filter((run) => run.kind === "session").sort((a, b) => a.queueSeq - b.queueSeq).map((run) => run.credential.account) : null;
  };
  const failed = await s.say(failedTurn("rate_limit"));
  expect(failed.text).toBe("지금은 답하지 못했어요. 모델 사용이 제한돼 있어요.");
  await until(() => stops().length === 1, "막힌 세션의 정지");
  // 파드가 다시 뜨는 동안 온 말은 새 세션이 받는다.
  const good = await s.say(goodTurn("다음 계정의 답"));
  expect(good.text).toBe("다음 계정의 답");
  expect(used()).toEqual([first, second]);

  const again = await s.say(failedTurn("rate_limit"));
  expect(again.text).toBe("지금은 답하지 못했어요. 모델 사용이 제한돼 있어요.");
  await until(() => stops().length === 2, "둘째 세션의 정지");
  const last = await s.sup.front.submit(goodTurn("닿지 않는다"));
  const notice = await s.sup.front.received.next((e) => e.header.action === "reply_candidate" && (e.body as { input_job_id?: unknown }).input_job_id === last.jobId, "감독의 안내", 20_000);
  expect(await s.sup.front.textIn(notice)).toBe("지금은 답할 수 없어요. 모델 사용이 제한돼 있어요. 이 말은 처리하지 않았으니 나중에 다시 보내 주세요.");

  for (const input of [failed, good, again]) expect(arrivals(s.w, input.bytes)).toBe(1);
  expect(arrivals(s.w, last.bytes)).toBe(0);
  for (const input of [failed, good, again, last]) expect(replies(s.sup, input.jobId)).toBe(1);
  expect(stops()).toEqual(["account_blocked:stop_sent", "account_blocked:stop_sent"]);
  expect([used(), s.sessions()]).toEqual([[first, second], 2]);
}, 90_000);

for (const [when, texts] of [
  ["보관소가 돌아오면 그 글이 나간 뒤에", ["지금은 답하지 못했어요. 모델 사용이 제한돼 있어요."]],
  ["그 말이 취소돼 글을 낼 수 없게 되면 그때", []],
] as const) {
  test(`계정을 고르는 감독: 실패 글을 보관하지 못해 다시 내는 동안에는 막힌 세션을 끝내지 않고, ${when} 끝낸다`, async () => {
    const disk = { locked: false, probeEveryMs: 60_000 };
    const s = await podSession({ accountRecord: true, accountSwitching: true }, undefined, registryOf(["acct-a"]), disk);
    const logged = (event: string) => s.sup.log.all().filter((e) => e.event === event).map((e) => e.fields);
    const stops = () => beats(s.sup, "stopped").map((e) => e.fields.stops);
    disk.locked = true;
    const failed = await s.sup.front.submit(failedTurn("rate_limit"));
    await until(() => logged("account_record").length === 1, "계정 실패의 기록");
    await Bun.sleep(1_200);
    expect({ recorded: logged("account_record").map((f) => f.outcome), stops: stops(), ended: logged("reply_follow") }).toEqual({ recorded: ["recorded"], stops: [], ended: [] });
    if (texts.length > 0) disk.locked = false;
    else await s.sup.front.statusOf({ job_id: randomUUID(), input_job_id: failed.jobId }, "input_cancel");
    await until(() => stops().length === 1, "막힌 세션의 정지");
    const mine = s.sup.front.received.all().filter((e) => e.header.action === "reply_candidate" && (e.body as { input_job_id?: unknown }).input_job_id === failed.jobId);
    expect(mine).toHaveLength(texts.length);
    disk.locked = false;
    expect(await Promise.all(mine.map((output) => s.sup.front.textIn(output)))).toEqual([...texts]);
    expect(stops()).toEqual(["account_blocked:stop_sent"]);
  }, 60_000);
}

test("계정을 고르는 감독: 실패 글을 끝내 보관하지 못하고 그 턴의 끝 보고도 오지 않으면, 계정이 막혔다고 적은 때부터 10분에 막힌 세션을 끝내고 다음 계정이 다음 말에 답하며, 글을 받지 못한 말에는 끝내지 못했다는 안내가 나간다", async () => {
  // 쓰기 시험은 이 시험 동안 돌지 않는다: 답 글만 보관하지 못하는 고장에서는 그 시험이 통과한다.
  const disk = { locked: false, probeEveryMs: 3_600_000 };
  const real = loopbackTime();
  let ahead = 0;
  const s = await podSession({ accountRecord: true, accountSwitching: true }, undefined, registryOf(["acct-a", "acct-b"]), disk, { ...real, mono: () => real.mono() + ahead });
  const logged = (event: string) => s.sup.log.all().filter((e) => e.event === event).map((e) => e.fields);
  const stops = () => beats(s.sup, "stopped").map((e) => e.fields.stops);
  // 감독의 단조 시계만 민다. 박자의 기한도 이 시계로 재므로 박자가 끝나고 쉬는 사이에 민다. 그 뒤 박자 다섯을 기다린다.
  const pass = async (ms: number) => {
    const from = real.mono() + ahead;
    await s.sup.log.next((e) => e.event === "beat_time" && (e.fields.startedMs as number) > from, "다음 박자");
    ahead += ms;
    const count = logged("beat_time").length;
    await until(() => logged("beat_time").length >= count + 5, "민 뒤의 박자");
  };

  disk.locked = true;
  // 도구 소켓에 실패 글만 직접 넣는다. 끝 보고(turn_end)는 제어에 닿지 않은 것이 된다.
  const failed = await s.sup.front.submit([["turn_start", { prompt_id: "lost-end" }]]);
  await s.sup.log.next((e) => e.event === "session_receipt" && e.fields.inputJobId === failed.jobId && e.fields.kind === "applied", "입력의 반영");
  const [run] = await readdir(s.w.dirs.relay);
  const text = "지금은 답하지 못했어요. 모델 사용이 제한돼 있어요.";
  const reply = await callTool(join(s.w.dirs.relay, run!, TOOL_SOCKET), encodeToolRequest("request_reply", new TextEncoder().encode(JSON.stringify({ text, turn_failure: "rate_limit" }))));
  expect(reply.kind === "error" ? reply : JSON.parse(new TextDecoder().decode(reply.value))).toMatchObject({ outcome: "unknown" });
  await until(() => logged("account_record").length === 1, "계정 실패의 기록");

  await pass(10 * 60_000 - 60_000);
  expect({ recorded: logged("account_record").map((f) => f.outcome), stops: stops(), ended: logged("reply_follow") }).toEqual({ recorded: ["recorded"], stops: [], ended: [] });
  await pass(60_000);
  expect(stops()).toEqual(["account_blocked:stop_sent"]);
  expect(logged("replies_overdue")).toEqual([{ runId: logged("turn_failure")[0]!.runId!, waitedMs: expect.any(Number) }]);

  disk.locked = false;
  expect((await s.say(goodTurn("다음 계정의 답"))).text).toBe("다음 계정의 답");
  await until(() => replies(s.sup, failed.jobId) > 0, "앞 말의 안내");
  const notices = s.sup.front.received.all().filter((e) => e.header.action === "reply_candidate" && (e.body as { input_job_id?: unknown }).input_job_id === failed.jobId);
  expect(await Promise.all(notices.map((e) => s.sup.front.textIn(e)))).toEqual([interruptedText(false)]);
  expect([stops(), s.sessions()]).toEqual([["account_blocked:stop_sent"], 2]);
}, 60_000);

test("맡긴 뒤 실패한 턴: 시작을 알린 말에 결과를 전하지 못한다는 글이 하나 더 나가고, 맡긴 일을 거두고 답까지 한 말에는 더 나가지 않는다", async () => {
  // 등록만 되고 붙지 않은 진단 실행기다. 감독은 부탁을 실제로 접수하고 작업자를 기다린다.
  const settings = { programLimitMs: 300_000, assignDeadlineMs: 420_000, runTokens: 200_000, outputTokens: 12_000, queryLimit: 60, requestTokens: 200_000, briefProfile: "profile-1" };
  const s = await podSession({}, { settings, worker: { storeId: randomUUID(), publicKeyRaw: executorKey().raw } });
  const start = ["start_worker", { role: "diagnosis", task: { purpose: "diagnose", brief: "파드가 왜 재시작했나" } }];
  const texts = async (jobId: string) => {
    const mine = s.sup.front.received.all().filter((e) => e.header.action === "reply_candidate" && (e.body as { input_job_id?: unknown }).input_job_id === jobId);
    return Promise.all(mine.map((output) => s.sup.front.textIn(output)));
  };
  const [begin, end] = failedTurn("server_error");
  const told = await s.sup.front.submit([begin!, start, ["request_reply", { text: "조사를 시작했어요." }], ["cancel_worker", { ref: "$ref" }], ["request_reply", { text: "결과를 받지 못했어요." }], end!]);
  await until(() => replies(s.sup, told.jobId) === 2, "거둔 뒤의 답");
  const [again, failed] = failedTurn("rate_limit");
  const left = await s.sup.front.submit([again!, start, ["request_reply", { text: "조사를 시작했어요." }], failed!]);
  await until(() => replies(s.sup, left.jobId) === 2, "남은 일을 알리는 글");
  expect(modelResults(s.w).filter((r) => r.name === "start_worker").map(textOf)).toEqual([0, 1].map(() => expect.objectContaining({ outcome: "ok", phase: "waiting_assignment" })));
  expect(await texts(told.jobId)).toEqual(["조사를 시작했어요.", "결과를 받지 못했어요."]);
  expect(await texts(left.jobId)).toEqual([
    "조사를 시작했어요.",
    "지금은 답하지 못했어요. 모델 사용이 제한돼 있어요. 맡긴 일의 결과는 전해 드리지 못하니, 필요하면 다시 부탁해 주세요.",
  ]);
}, 60_000);

test("사용 한도: 앞 턴의 끝 훅이 그 턴 도중에 다시 와도 그 뒤의 말은 모델에 닿지 않는다", async () => {
  const s = await podSession();
  const [start, end] = failedTurn("server_error");
  const first = await s.say([start!, end!]);
  const [begin, limited] = failedTurn("rate_limit");
  const second = await s.say([begin!, end!, limited!]);
  const third = await s.say(goodTurn("닿으면 안 된다"));
  expect(second.text).toBe("지금은 답하지 못했어요. 모델 사용이 제한돼 있어요.");
  expect(third.text).toStartWith("지금은 답할 수 없어요. 모델 사용이 제한돼 있어요.");
  expect([first, second, third].map((input) => arrivals(s.w, input.bytes))).toEqual([1, 1, 0]);
  expect([first, second, third].map((input) => replies(s.sup, input.jobId))).toEqual([1, 1, 1]);
  expect(s.sessions()).toBe(1);
}, 60_000);

test("사용 한도: 첫 끝을 되돌린 직후 연결기가 바뀌고 같은 끝 훅이 다시 와도, 그 말에 실패 글이 나가고 다음 말은 모델에 닿지 않는다", async () => {
  const s = await podSession();
  const [start, limited] = failedTurn("rate_limit");
  const stop = ["turn_end", { event: "Stop", prompt_id: (start![1] as { prompt_id: string }).prompt_id, stop_hook_active: "false" }];
  const first = await s.sup.front.submit([start!, stop, ["restart-connector", {}], stop, limited!]);
  await until(() => modelResults(s.w).filter((r) => r.name === "turn_end").length === 3, "마지막 훅");
  const second = await s.say(goodTurn("닿으면 안 된다"));
  // 답 없는 말이 실패 글을 받을 때까지 기다리면 고장이 시간 초과로만 보인다. 둘째 말의 글은 첫 말의 글보다 뒤에 나간다.
  expect([first, second].map((input) => arrivals(s.w, input.bytes))).toEqual([1, 0]);
  expect([first, second].map((input) => replies(s.sup, input.jobId))).toEqual([1, 1]);
  expect(second.text).toStartWith("지금은 답할 수 없어요. 모델 사용이 제한돼 있어요.");
  expect(modelResults(s.w).filter((r) => r.name === "turn_end").map((r) => (textOf(r) as { decision?: string }).decision ?? "pass")).toEqual(["block", "pass", "pass"]);
}, 60_000);

test("사용 한도: 연결기가 바뀐 턴이 답한 뒤 앞 턴의 끝이 늦게 다시 와도, 이미 답한 말에 실패 글이 더 나가지 않는다", async () => {
  const s = await podSession();
  const stop = (active: boolean) => ["turn_end", { event: "Stop", prompt_id: "late", stop_hook_active: String(active) }];
  const first = await s.say([["turn_start", { prompt_id: "late" }], stop(false), ["request_reply", { text: "하나" }], stop(true)]);
  const [start, limited] = failedTurn("rate_limit");
  const second = await s.say([start!, ["restart-connector", {}], stop(false), ["request_reply", { text: "둘" }], stop(true), start!, limited!]);
  await until(() => modelResults(s.w).filter((r) => r.name === "turn_end").length === 5, "마지막 훅");
  // 셋째 말의 글은 둘째 말에 더 나갈 글보다 뒤에 나간다.
  const third = await s.say(goodTurn("닿으면 안 된다"));
  expect([first, second].map((input) => input.text)).toEqual(["하나", "둘"]);
  expect([first, second, third].map((input) => replies(s.sup, input.jobId))).toEqual([1, 1, 1]);
  expect([first, second, third].map((input) => arrivals(s.w, input.bytes))).toEqual([1, 1, 0]);
}, 60_000);

test("게시 전에 거절된 답만 있고 오류로 끝난 턴: 그 말에 실패를 알리는 글이 한 번 나간다", async () => {
  const s = await podSession();
  const [start, end] = failedTurn("rate_limit");
  const input = await s.say([start!, ["request_reply", { text: "" }], end!]);
  expect(textOf(modelResults(s.w).find((r) => r.name === "request_reply"))).toMatchObject({ outcome: "refused", reason: "malformed_argument" });
  expect(input.text).toBe("지금은 답하지 못했어요. 모델 사용이 제한돼 있어요.");
  expect(replies(s.sup, input.jobId)).toBe(1);
}, 60_000);

for (const fault of ["value_missing", "value_mismatch"] as const) {
  test(`감독이 답의 값을 받지 못함(${fault}): 같은 답을 다시 보내면 게시는 하나이고, 두 번째도 거절되면 게시 없이 한 번만 되돌린 뒤 턴이 끝나 다음 말에 답한다`, async () => {
    const s = await podSession();
    const refused = { outcome: "refused", tool: "request_reply", reason: fault, field: null };
    const answers = () => modelResults(s.w).filter((r) => r.name === "request_reply").map(textOf);
    const ends = () => modelResults(s.w).filter((r) => r.name === "turn_end").map((r) => (textOf(r) as { decision?: string }).decision ?? "pass");

    s.w.valueFaults.push(fault);
    const [start, reply, end] = goodTurn("하나");
    const first = await s.say([start!, reply!, reply!, end!]);
    await until(() => ends().length === 1, "첫 턴의 끝");
    expect(answers()).toEqual([refused, expect.objectContaining({ outcome: "ok" })]);
    expect(first.text).toBe("하나");
    expect(ends()).toEqual(["pass"]);

    s.w.valueFaults.push(fault, fault);
    const [begin, lost, stop] = goodTurn("닿지 않는다");
    const again = [stop![0], { ...(stop![1] as object), stop_hook_active: "true" }];
    const second = await s.sup.front.submit([begin!, lost!, lost!, stop!, again]);
    await until(() => ends().length === 3, "둘째 턴의 끝");
    expect(answers().slice(2)).toEqual([refused, refused]);
    expect(ends().slice(1)).toEqual(["block", "pass"]);

    // 셋째 말의 글은 앞의 두 말에 더 나갈 글보다 뒤에 나간다.
    const third = await s.say(goodTurn("셋"));
    expect(third.text).toBe("셋");
    expect([first, second, third].map((input) => replies(s.sup, input.jobId))).toEqual([1, 0, 1]);
    expect([first, second, third].map((input) => arrivals(s.w, input.bytes))).toEqual([1, 1, 1]);
  }, 60_000);
}

// 스위치를 끈 감독은 꺼진 채 뜬 감독이다: 켠 채 낸 글의 목적을 그 스위치로 짐작하면 내용을 주지 못한다.
test("시작 알림의 목적: 켠 본체와 감독에서 한 말의 시작 알림은 start, 결과는 answer로 나간다. 감독만 끄고 다시 띄워도 이미 낸 start의 내용을 주고, 그 뒤 본체가 적은 목적은 거절 없이 answer로 나간다", async () => {
  const w = world(undefined, { starts: true });
  const storeId = await firstBoot(w);
  const sup = await supervisor(w, storeId, undefined, undefined, undefined, { replyStart: true });
  const relay = proxy();
  relay.target.port = sup.port;
  sessionPod(w, await relay.listening);
  await running(sup);
  const outputs = (from: typeof sup, jobId: string) => from.front.received.all().filter((e) => e.header.action === "reply_candidate" && (e.body as { input_job_id?: unknown }).input_job_id === jobId);
  const purposes = (from: typeof sup, jobId: string) => outputs(from, jobId).map((e) => (e.body as { purpose: string }).purpose);
  const input = await sup.front.submit([["request_reply", { text: "조사를 시작했어요", purpose: "start" }], ["request_reply", { text: "조사 결과예요" }]]);
  await until(() => replies(sup, input.jobId) === 2, "시작 알림과 결과");
  expect(purposes(sup, input.jobId)).toEqual(["start", "answer"]);
  const [start, answer] = outputs(sup, input.jobId);
  expect([await sup.front.textIn(start!), await sup.front.textIn(answer!)]).toEqual(["조사를 시작했어요", "조사 결과예요"]);

  await sup.stop();
  const off = await supervisor(w, storeId);
  relay.target.port = off.port;
  await running(off);
  expect(await off.front.textIn(start!)).toBe("조사를 시작했어요");
  const next = await off.front.submit([["request_reply", { text: "다시 시작했어요", purpose: "start" }]]);
  await answered(off, next.jobId);
  expect(purposes(off, next.jobId)).toEqual(["answer"]);
}, 60_000);

test("세션 파드 교체와 감독 재시작이 겹침: 새 세대의 깨짐 보고와 복원의 unknown_running이 함께 있어도 정지는 하나이고 새 세션도 하나다", async () => {
  const s = await answeredSession();
  await s.removePod();
  await s.sup.stop();
  const pod = sessionPod({ ...s.w, podUid: randomUUID() }, s.port);
  await until(() => pod.said("깨짐(main_exited)으로 보고한다") === 1, "새 세대가 적은 깨짐 보고");
  const sup2 = await supervisor(s.w, s.storeId);
  s.relay.target.port = sup2.port;
  await running(sup2);
  const input = await sup2.front.submit([["request_reply", { text: "겹친 뒤" }]]);
  await answered(sup2, input.jobId);

  const stops = sup2.log.all().filter((e) => e.event === "session_beat" && e.fields.kind === "stopped").map((e) => e.fields.stops);
  expect(stops).toHaveLength(1);
  expect(stops[0]).toMatch(/^(unknown_running|broken_report):stop_(sent|recorded_not_sent)/);
  expect(beats(sup2, "sent")).toHaveLength(1);
  expect(pod.said("session_stop을 적었다(session_broken")).toBe(1);
  expect(arrivals(s.w, s.first.bytes)).toBe(1);
  expect(arrivals(s.w, input.bytes)).toBe(1);
  expect(replies(sup2, input.jobId)).toBe(1);
}, 60_000);

// 연결기를 잃는 시점 셋. 앞의 둘은 첫 답을 받은 뒤 연결기만 죽는다: 세션이 뜨자마자 온 첫 말에 답한 직후와 한참 지켜본 뒤다.
// 마지막은 연결기가 끝내 뜨지 못한 세션이라 첫 말을 넣지 않고 새 세션을 기다린다.
for (const [when, plan] of [
  ["뜨자마자 답하고 죽음", { settleMs: 0, file: "kill-connector" }],
  ["지켜보던 중에 죽음", { settleMs: 2_500, file: "kill-connector" }],
  ["한 번도 뜨지 않음", { settleMs: 0, file: "no-connector" }],
] as const) {
  test(`연결기를 잃은 세션(${when}): 본체 init이 117로 끝나고 새 세션이 한 번 열려 다음 말에 한 번 답하며, 앞 말은 다시 들어가지 않는다`, async () => {
    const w = world();
    const probe = sessionExecutor(w, 9);
    expect(await probe.proc.exited).toBe(94);
    const storeId = readFileSync(join(w.dirs.store, "storage-id"), "utf8").trim();
    const sup = await supervisor(w, storeId);
    const kills = plan.file === "kill-connector";
    writeFileSync(join(w.model.plans, plan.file), "");
    const pod = sessionPod(w, sup.port, kills ? undefined : SHORT_CONNECTOR_LIMIT);
    const answers = () => modelResults(w).filter((r) => r.name === "request_reply");
    const outputs = () => sup.front.received.all().filter((e) => e.header.action === "reply_candidate").map((e) => (e.body as { input_job_id: string }).input_job_id);
    await running(sup);
    await Bun.sleep(plan.settleMs);
    const first = kills ? await sup.front.submit([["request_reply", { text: "하나" }]]) : null;
    if (first !== null) await until(() => answers().length === 1, "첫 답");

    await until(() => beats(sup, "sent").length === 2, "새 세션", 20_000);
    expect(pod.bodyExits).toEqual([117]);
    expect(beats(sup, "stopped").map((e) => e.fields.stops)).toEqual(["broken_report:stop_sent"]);

    const second = await sup.front.submit([["request_reply", { text: "둘" }]]);
    const expected = first === null ? [second.jobId] : [first.jobId, second.jobId];
    await until(() => answers().length === expected.length, "다음 말의 답", 20_000);
    // 새 세션이 열린 뒤에도 감시 간격과 유예보다 오래 두어, 되풀이해 끝내거나 앞 말을 다시 넣지 않는지 본다.
    await Bun.sleep(CONNECTOR_WATCH.watchEveryMs + CONNECTOR_WATCH.settleMs + 1_000);
    expect(answers().map(textOf)).toEqual(expected.map(() => expect.objectContaining({ outcome: "ok" })));
    expect(outputs()).toEqual(expected);
    if (first !== null) expect(arrivals(w, first.bytes)).toBe(1);
    expect(arrivals(w, second.bytes)).toBe(1);
    expect(beats(sup, "sent")).toHaveLength(2);
    expect(pod.bodyExits).toEqual([117]);
    expect(pod.controlExits).toEqual([94]);
    expect(pod.said("이 깨졌다(main_exited")).toBe(1);
  }, 90_000);
}
