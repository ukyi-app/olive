// 시험용 가짜 Claude Code. 받은 --mcp-config대로 연결기를 실제로 띄우고, 정해 둔 대본대로 stream-json을 낸다.
// 줄의 꼴과 차례(message_start의 입력 토큰, 자리만 채운 assistant의 출력, message_delta의 실제 출력, 부름의 _meta)는 Claude Code 2.1.358의 실행에서 옮겼다.
// 인자: <대본 JSON 파일> <기록 파일> <Claude Code의 인자…>
import { appendFileSync, mkdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MODEL } from "../../src/diagnosis/limits.ts";

export type Step =
  // 도구를 부르는 응답 하나. first는 같은 응답에서 부름보다 먼저 쓴 글이다. times번 되풀이하고, untilClosed면 연결기가 닫았다고 할 때까지 되풀이한다.
  | { readonly ask: readonly { readonly tool: string; readonly args: object }[]; readonly first?: string; readonly input?: number; readonly output?: number; readonly times?: number; readonly untilClosed?: true; readonly pauseMs?: number }
  // 글을 쓰는 응답 하나. open이면 응답을 끝내지 않는다. stop은 응답이 끝난 까닭이다(비우면 end_turn).
  | { readonly say: string; readonly input?: number; readonly output?: number; readonly open?: true; readonly stop?: string }
  // 스트림에 시작이 없는 응답(진행 중에 토큰을 셀 수 없는 꼴).
  | { readonly unseen: true }
  // status는 API가 준 상태 코드다. 비우면 코드를 모르는 오류다. assistant와 result는 그 줄에 더할 칸이고, before는 그 앞에 낼 줄이다.
  | { readonly apiError: string; readonly status?: number; readonly assistant?: object; readonly result?: object; readonly before?: readonly object[] }
  // 이 줄들을 그대로 낸다.
  | { readonly emit: readonly object[] }
  // 프로그램이 상태 파일을 쓰지 못하게 하거나(true) 되돌린다.
  | { readonly blockState: boolean }
  // 프로그램과 연결기가 주고받는 폴더의 파일을 이 글로 바꾼다. null이면 폴더를 두어 읽지도 쓰지도 못하게 한다.
  | { readonly put: string; readonly text: string | null }
  | { readonly hang: "polite" | "stubborn" }
  // 표준 출력을 쥔 자식을 남긴다.
  | { readonly orphanMs: number }
  | { readonly die: number | "SIGKILL" };

export interface Script {
  readonly steps: readonly Step[];
  // 광고된 도구에 더할 이름.
  readonly extraTools?: readonly string[];
  // 응답에 적을 모델. 비우면 부탁받은 이름이다.
  readonly model?: string;
  // 마지막 result 줄 대신 그대로 쓸 글. 줄바꿈을 더하지 않는다.
  readonly ending?: string;
}

export type Note =
  | { readonly kind: "start"; readonly argv: readonly string[]; readonly env: Readonly<Record<string, string>>; readonly stdin: string; readonly cwd: string }
  | { readonly kind: "tools"; readonly names: readonly string[] }
  | { readonly kind: "connector"; readonly environ: string; readonly cmdline: string }
  | { readonly kind: "answer"; readonly text: string; readonly isError: boolean };

if (import.meta.main) {
  const [scriptFile, noteFile, ...argv] = process.argv.slice(2) as [string, string, ...string[]];
  const script = JSON.parse(readFileSync(scriptFile, "utf8")) as Script;
  const note = (entry: Note) => appendFileSync(noteFile, `${JSON.stringify(entry)}\n`);
  const out = (event: object) => process.stdout.write(`${JSON.stringify(event)}\n`);
  const value = (flag: string) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);

  note({ kind: "start", argv, env: process.env as Record<string, string>, stdin: await Bun.stdin.text(), cwd: process.cwd() });

  const [[server, launch]] = Object.entries((JSON.parse(value("--mcp-config")!) as { mcpServers: Record<string, { command: string; args: string[]; env: Record<string, string> }> }).mcpServers) as [[string, { command: string; args: string[]; env: Record<string, string> }]];
  // CLAUDE_CODE_MCP_ALLOWLIST_ENV가 켜져 있으면 바탕 이름만 물려준다.
  const inherited = process.env.CLAUDE_CODE_MCP_ALLOWLIST_ENV === "1" ? { HOME: process.env.HOME!, PATH: process.env.PATH! } : process.env;
  const connector = Bun.spawn([launch.command, ...launch.args], { env: { ...inherited, ...launch.env } as Record<string, string>, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  const waiting = new Map<number, (message: { result: any }) => void>();
  void (async () => {
    let buffer = "";
    const decoder = new TextDecoder();
    for await (const chunk of connector.stdout) {
      buffer += decoder.decode(chunk, { stream: true });
      for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
        const message = JSON.parse(buffer.slice(0, at)) as { id: number; result: any };
        buffer = buffer.slice(at + 1);
        waiting.get(message.id)?.(message);
      }
    }
  })();
  let next = 0;
  const rpc = (method: string, params: object): Promise<{ result: any }> => {
    const id = ++next;
    return new Promise((resolve) => {
      waiting.set(id, resolve);
      connector.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      connector.stdin.flush();
    });
  };
  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "claude-code", version: "2.1.358" } });
  connector.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  const listed = ((await rpc("tools/list", {})).result.tools as { name: string }[]).map(({ name }) => `mcp__${server}__${name}`);
  // --tools에 빈 글을 주지 않으면 내장 도구가 모두 켜진다.
  const tools = [...(value("--tools") === "" ? [] : ["Bash", "Read", "WebFetch"]), ...listed, ...(script.extraTools ?? [])];
  note({ kind: "tools", names: tools });
  const proc = (name: string) => readFileSync(join("/proc", String(connector.pid), name), "utf8").replaceAll("\0", "\n");
  note({ kind: "connector", environ: proc("environ"), cmdline: proc("cmdline") });
  out({ type: "system", subtype: "init", tools, mcp_servers: [{ name: server, status: "connected" }] });

  const stream = (event: object) => out({ type: "stream_event", event, parent_tool_use_id: null });
  const model = script.model ?? MODEL.name;
  let messages = 0;
  const begin = (input: number) => {
    const id = `msg_${++messages}`;
    // 입력을 세 칸에 나눠 싣는다. 한 칸만 세면 상한 시험이 깨진다.
    const cached = Math.floor(input / 3);
    stream({ type: "message_start", message: { id, model, usage: { input_tokens: input - 2 * cached, cache_creation_input_tokens: cached, cache_read_input_tokens: cached, output_tokens: 1 } } });
    return id;
  };
  const finish = (reason: string, output: number) => {
    stream({ type: "message_delta", delta: { stop_reason: reason }, usage: { output_tokens: output } });
    stream({ type: "message_stop" });
  };
  let calls = 0;
  for (const step of script.steps) {
    if ("ask" in step) {
      for (let round = 0, closed = false; round < (step.untilClosed ? 1_000 : (step.times ?? 1)) && !(step.untilClosed && closed); round += 1) {
        const id = begin(step.input ?? 100);
        if (step.first !== undefined) {
          stream({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
          stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: step.first } });
          stream({ type: "content_block_stop", index: 0 });
        }
        const asked = step.ask.map(({ tool, args }, index) => {
          const callId = `toolu_${++calls}`;
          stream({ type: "content_block_start", index, content_block: { type: "tool_use", id: callId, name: `mcp__${server}__${tool}`, input: {} } });
          stream({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(args) } });
          stream({ type: "content_block_stop", index });
          return rpc("tools/call", { name: tool, arguments: args, _meta: { "claudecode/toolUseId": callId } });
        });
        out({ type: "assistant", message: { id, model, usage: { output_tokens: 1 } } });
        finish("tool_use", step.output ?? 10);
        for (const { result } of await Promise.all(asked)) {
          note({ kind: "answer", text: result.content[0].text, isError: result.isError });
          closed ||= (result.content[0].text as string).includes("조회를 닫았다");
        }
        if (step.pauseMs !== undefined) await Bun.sleep(step.pauseMs);
      }
    } else if ("say" in step) {
      const id = begin(step.input ?? 100);
      stream({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
      for (const piece of step.say.match(/[\s\S]{1,40}/gu) ?? []) stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: piece } });
      if (step.open) continue;
      stream({ type: "content_block_stop", index: 0 });
      out({ type: "assistant", message: { id, model, usage: { output_tokens: 1 } } });
      finish(step.stop ?? "end_turn", step.output ?? 50);
    } else if ("unseen" in step) {
      out({ type: "assistant", message: { id: "msg_unseen", model, usage: { output_tokens: 1 } } });
    } else if ("apiError" in step) {
      for (const line of step.before ?? []) out(line);
      out({ type: "assistant", message: { id: "synthetic", model: "<synthetic>", content: [{ type: "text", text: step.apiError }] }, ...step.assistant });
      out({ type: "result", subtype: "success", is_error: true, api_error_status: step.status ?? null, result: step.apiError, ...step.result });
      process.exit(1);
    } else if ("emit" in step) {
      for (const line of step.emit) out(line);
    } else if ("orphanMs" in step) {
      Bun.spawn(["/bin/sleep", String(step.orphanMs / 1_000)], { stdin: "ignore", stdout: "inherit", stderr: "ignore" }).unref();
    } else if ("blockState" in step) {
      // 앞의 줄을 프로그램이 다 쓴 뒤에 막는다.
      await Bun.sleep(200);
      const next = join(launch.args[0]!, "state.json.next");
      if (step.blockState) mkdirSync(next);
      else rmdirSync(next);
    } else if ("put" in step) {
      const path = join(launch.args[0]!, step.put);
      rmSync(path, { recursive: true, force: true });
      if (step.text === null) mkdirSync(path);
      else writeFileSync(path, step.text);
    } else if ("hang" in step) {
      if (step.hang === "stubborn") process.on("SIGTERM", () => {});
      await new Promise(() => setInterval(() => {}, 1_000));
    } else {
      if (step.die === "SIGKILL") process.kill(process.pid, "SIGKILL");
      else process.exit(step.die);
      await new Promise(() => {});
    }
  }
  if (script.ending === undefined) out({ type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", terminal_reason: "completed" });
  else process.stdout.write(script.ending);
  process.exit(0);
}
