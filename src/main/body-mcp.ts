// 본체의 MCP 연결기 진입점(이미지의 /opt/olive/olive-body-mcp, config/claude/managed-mcp.json). Claude가 인자·환경 없이 띄운다.
// 표준 입력의 줄마다 MCP 메시지 하나를 src/body/mcp.ts에 넘기고 답을 표준 출력에 한 줄씩 쓴다. 기록은 표준 오류에만 쓴다.
// 환경을 읽지 않는다. 인자는 없거나(중계 폴더 BODY_RELAY_DIR) 시험이 넘기는 중계 폴더 하나(절대 경로)다. 표준 입력이 끝나면 하던 호출을
// 마치고 0으로 끝난다. 인자가 틀리면 2다.
import { isAbsolute } from "node:path";
import { callRelayTool, createMcpServer } from "../body/mcp.ts";
import { VALUE_MAX_BYTES } from "../contract/session-io/index.ts";
import { BODY_RELAY_DIR } from "../session/relay-layout.ts";

// 줄 하나의 상한. 인자 상한(VALUE_MAX_BYTES)을 JSON 글로 감싼 메시지가 들어갈 만큼이다. 넘는 줄은 버리고 parse error로 답한다.
const LINE_MAX_CHARS = 8 * VALUE_MAX_BYTES;

async function main(): Promise<never> {
  const argv = process.argv.slice(2);
  if (argv.length > 1 || (argv.length === 1 && !isAbsolute(argv[0]!))) {
    console.error("olive body-mcp: 인자가 틀렸다");
    process.exit(2);
  }
  const relayDir = argv[0] ?? BODY_RELAY_DIR;
  const server = createMcpServer({
    call: (name, args) => callRelayTool(relayDir, name, args),
    write: (line) => process.stdout.write(`${line}\n`),
    log: (line) => console.error(`olive body-mcp: ${line}`),
  });
  const running = new Set<Promise<void>>();
  const dispatch = (line: string) => {
    if (line.trim() === "") return;
    const work = server.handle(line).catch(() => console.error("olive body-mcp: 메시지 처리가 던졌다"));
    running.add(work);
    void work.finally(() => running.delete(work));
  };
  let buffer = "";
  const decoder = new TextDecoder();
  for await (const chunk of Bun.stdin.stream()) {
    buffer += decoder.decode(chunk, { stream: true });
    let at: number;
    while ((at = buffer.indexOf("\n")) >= 0) {
      dispatch(buffer.slice(0, at));
      buffer = buffer.slice(at + 1);
    }
    if (buffer.length > LINE_MAX_CHARS) {
      buffer = "";
      dispatch("{");
    }
  }
  dispatch(buffer + decoder.decode());
  await Promise.all(running);
  process.exit(0);
}

if (import.meta.main) await main();
