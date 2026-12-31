// 종단 시험의 가짜 모델: 실제 본체 init이 Claude 자리에 PTY로 띄우는 스크립트다. 시험 임시 폴더에 쓰고 이 bun을 shebang으로 쓴다.
// 실제 Claude가 하는 일 가운데 이 시험이 보는 것만 흉내 낸다.
// - 상태 바이트를 실제 Claude Code의 순서로 낸다: 뜨면 idle(FAKE_IDLE_OSC), 입력·계획을 받으면 working, 그 턴을 마치면 done이다(fake-body.ts).
// - 실제 Claude Code의 관리 훅처럼 턴의 앞뒤로 turn_start와 turn_end(Stop)를 부른다. 계획에 그 두 이름이 있으면 스스로 부르지 않는다: 순서와 오류를
//   시험이 정한다. 스스로 부른 훅은 results에 남기지 않고, 답 없는 계획을 되돌리지 않게 stop_hook_active를 true로 보낸다.
//   계획의 마지막 호출이 turn_end(StopFailure)면 done 대신 인증 오류는 blocked, 나머지는 error를 낸다.
// - 표준 입력(PTY)의 줄 하나가 세션 입력 한 건이다. B-F05 입력 자료(JSON)의 request의 첫 줄을 호출 계획 { calls: [[도구, 인자], ...] }으로 읽어
//   tools/call을 차례로 부른다. 인자의 글에 든 $ref는 앞 답의 ref로, $first는 그 계획에서 처음 받은 ref로, $said는 앞 작업자 도구가 준 결과의 글(결과가 없으면 거절 이름이나 단계)로
//   바꾼다. 호출의 셋째 칸(이름 배열)이 있으면 답의 거절 이름이나 단계가 그 안에 있는 동안 같은 호출을 되풀이한다.
// - 실제 Claude Code처럼 뜰 때 실제 MCP 연결기(src/main/body-mcp.ts)를 관리 설정의 이름(argv[0])으로 하나 띄워 턴마다 그것을 쓴다. 그 연결기가
//   죽으면 다시 띄우지 않고 그 뒤의 호출은 모두 "not connected" 오류다(2.1.348은 다시 띄우지만 다음 턴의 호출은 같은 오류다).
//   모델 왕복을 흉내 내는 쉼은 두지 않는다: 답 호출이 입력의 영수증보다 먼저 감독에 닿아도 답이 나가야 한다. 그 순서를 늘 만들지는 못하므로
//   순서를 정해 보는 시험은 test/supervisor/dispatch/tool-calls-loopback.test.ts에 있다.
// - 계획의 restart-connector는 도구 호출이 아니다. 턴 도중에 연결기가 사라져 Claude Code가 새로 띄운 때처럼 연결기를 끝내고 하나를 새로 띄운다.
// - plans 폴더의 no-connector 파일은 다음에 뜨는 모델 하나가 연결기를 띄우지 못하게 하고, kill-connector 파일은 다음 턴의 done 직후 연결기를
//   SIGKILL로 끝내게 한다. 둘 다 쓰면 이름을 바꿔 한 번만 듣는다.
// - plans 폴더에 시험이 넣은 *.json 계획도 같은 방법으로 부른다(입력 없이 부르는 호출, 예: session_stop 뒤).
// 관측은 results 파일(한 줄 JSON)에 남긴다: 뜰 때 받은 환경의 이름과 출구 프록시 값(source env, 자격 값은 남기지 않는다), 인자로 받은 지시(source instruction)와 받은 입력 줄의
// SHA-256, 그리고 MCP 답 그대로. 중계·hc 화면이 끊긴 뒤에도 시험이 읽을 수 있게 파일로 둔다.
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type BodySwitches, CONNECTOR_PATH } from "../../src/body/config.ts";
import { FAKE_BLOCKED_OSC, FAKE_DONE_OSC, FAKE_ERROR_OSC, FAKE_IDLE_OSC, FAKE_WORKING_OSC } from "../session/fake-body.ts";

export const MCP_ENTRY = join(import.meta.dir, "../../src/main/body-mcp.ts");

const script = (o: { readonly entry: string; readonly relayDir: string; readonly results: string; readonly plans: string }) => `#!${process.execPath}
import { createHash } from "node:crypto";
import { appendFileSync, readdirSync, readFileSync, renameSync } from "node:fs";
const IDLE = ${JSON.stringify(FAKE_IDLE_OSC)};
const WORKING = ${JSON.stringify(FAKE_WORKING_OSC)};
const DONE = ${JSON.stringify(FAKE_DONE_OSC)};
const endOf = (calls) => {
  const [name, args] = calls.at(-1) ?? [];
  if (name !== "turn_end" || args.event !== "StopFailure") return DONE;
  return args.error === "authentication_failed" ? ${JSON.stringify(FAKE_BLOCKED_OSC)} : ${JSON.stringify(FAKE_ERROR_OSC)};
};
const RESULTS = ${JSON.stringify(o.results)};
const PLANS = ${JSON.stringify(o.plans)};
const note = (value) => appendFileSync(RESULTS, JSON.stringify(value) + "\\n");
const once = (name) => {
  try {
    renameSync(PLANS + "/" + name, PLANS + "/" + name + ".taken");
    return true;
  } catch {
    return false;
  }
};
function connect() {
  const proc = Bun.spawn({ cmd: [${JSON.stringify(process.execPath)}, ${JSON.stringify(o.entry)}, ${JSON.stringify(o.relayDir)}], argv0: ${JSON.stringify(CONNECTOR_PATH)}, stdin: "pipe", stdout: "pipe", stderr: "ignore", env: { PATH: "/usr/bin:/bin" } });
  const waiting = new Map();
  (async () => {
    let buffer = "";
    const decoder = new TextDecoder();
    for await (const chunk of proc.stdout) {
      buffer += decoder.decode(chunk, { stream: true });
      for (let at = buffer.indexOf("\\n"); at >= 0; at = buffer.indexOf("\\n")) {
        const message = JSON.parse(buffer.slice(0, at));
        buffer = buffer.slice(at + 1);
        waiting.get(message.id)?.(message);
      }
    }
  })();
  const ask = (id, method, params) => new Promise((resolve) => {
    waiting.set(id, resolve);
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\\n");
    proc.stdin.flush();
  });
  const ready = ask(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-model", version: "1" } }).then(() => {
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\\n");
  });
  let id = 2;
  return { proc, call: (name, args) => ready.then(() => ask(id++, "tools/call", { name, arguments: args })) };
}
let connector = once("no-connector") ? null : connect();
let ref = "";
let first = "";
let said = "";
const fill = (value) => (typeof value === "string" ? value.replaceAll("$first", () => first).replaceAll("$ref", () => ref).replaceAll("$said", () => said) : value);
let turns = 0;
async function mcp(calls, source) {
  if (connector === null || calls.some(([name]) => name === "turn_start" || name === "turn_end")) return plan(calls, source);
  const prompt_id = "auto" + ++turns;
  await connector.call("turn_start", { prompt_id });
  await plan(calls, source);
  await connector.call("turn_end", { event: "Stop", prompt_id, stop_hook_active: "true" });
}
async function plan(calls, source) {
  first = "";
  for (const [name, args, again] of calls) {
    if (name === "restart-connector") {
      connector.proc.stdin.end();
      await connector.proc.exited;
      connector = connect();
      continue;
    }
    for (;;) {
      const filled = Object.fromEntries(Object.entries(args).map(([key, value]) => [key, fill(value)]));
      const answer = connector === null ? { error: { code: -32000, message: "not connected" } } : await connector.call(name, filled);
      note({ source, name, answer });
      let body = {};
      try {
        body = JSON.parse(answer.result.content[0].text);
      } catch {}
      if (typeof body.ref === "string") {
        ref = body.ref;
        first ||= ref;
      }
      if (name !== "request_reply") said = body.result === undefined ? String(body.reason ?? body.phase ?? body.outcome ?? body.error) : [body.result.summary, ...body.result.items.map((item) => item.text)].join("\\n");
      if (again === undefined || !again.includes(body.reason ?? body.phase)) break;
      await Bun.sleep(50);
    }
  }
}
const killOnce = () => {
  if (connector === null || !once("kill-connector")) return;
  connector.proc.kill("SIGKILL");
  connector = null;
};
let turn = Promise.resolve();
const run = (calls, source) => (turn = turn.then(() => (process.stdout.write(WORKING), mcp(calls, source))).catch((error) => note({ source, error: String(error) })).then(() => (process.stdout.write(endOf(calls)), killOnce())));
note({ source: "env", keys: Object.keys(process.env).sort(), proxy: process.env.HTTPS_PROXY ?? null });
note({ source: "instruction", sha: createHash("sha256").update(process.argv[process.argv.indexOf("--append-system-prompt") + 1]).digest("hex") });
process.stdout.write("model ready\\n" + IDLE);
setInterval(() => {
  for (const name of readdirSync(PLANS).filter((n) => n.endsWith(".json"))) {
    renameSync(PLANS + "/" + name, PLANS + "/" + name + ".taken");
    run(JSON.parse(readFileSync(PLANS + "/" + name + ".taken", "utf8")).calls, "plan");
  }
}, 20);
for await (const line of console) {
  note({ source: "input", sha: createHash("sha256").update(line).digest("hex") });
  let calls = [];
  try {
    calls = JSON.parse(JSON.parse(line).request.split("\\n")[0]).calls;
  } catch {}
  run(calls, "input");
}
`;

// 연결기는 PID 1의 인자로 켠 일을 안다. 시험에서는 PID 1이 본체 init이 아니므로, 켠 본체의 연결기는 같은 진입점의 main에 그 값을 바로 준다.
export function installFakeModel(root: string, relayDir: string, switches: BodySwitches = {}) {
  const off = Object.keys(switches).length === 0;
  const entry = off ? MCP_ENTRY : join(root, "body-mcp.ts");
  if (!off) writeFileSync(entry, `import { main } from ${JSON.stringify(MCP_ENTRY)};\nawait main(${JSON.stringify(switches)});\n`);
  const path = join(root, "fake-model");
  const results = join(root, "model-results.jsonl");
  const plans = join(root, "model-plans");
  mkdirSync(plans, { recursive: true });
  writeFileSync(results, "");
  writeFileSync(path, script({ entry, relayDir, results, plans }));
  chmodSync(path, 0o755);
  return { path, results, plans };
}
