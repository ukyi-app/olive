// 본체의 MCP 연결기 진입점(이미지의 /opt/olive/olive-body-mcp, config/claude/managed-mcp.json). Claude가 인자·환경 없이 띄운다.
// 표준 입력의 줄마다 MCP 메시지 하나를 src/body/mcp.ts에 넘기고 답을 표준 출력에 한 줄씩 쓴다. 기록은 podLog가 쓴다.
// 환경을 읽지 않는다. 인자는 없거나(중계 폴더 BODY_RELAY_DIR) 시험이 넘기는 중계 폴더 하나(절대 경로)다. 표준 입력이 끝나면 하던 호출을
// 마치고 0으로 끝난다. 인자가 틀리면 2다.
import { closeSync, constants, openSync, readFileSync, writeSync } from "node:fs";
import { isAbsolute } from "node:path";
import { type BodyChanges, changesFromCmdline } from "../body/config.ts";
import { callRelayTool, createMcpServer, reportRelayTurn } from "../body/mcp.ts";
import { VALUE_MAX_BYTES } from "../contract/session-io/index.ts";
import { BODY_RELAY_DIR } from "../session/relay-layout.ts";

// 줄 하나의 상한. 인자 상한(VALUE_MAX_BYTES)을 JSON 글로 감싼 메시지가 들어갈 만큼이다. 넘는 줄은 버리고 parse error로 답한다.
const LINE_MAX_CHARS = 8 * VALUE_MAX_BYTES;

// 연결기의 표준 오류는 Claude Code가 받아 파드 로그에 남지 않는다. 본체 컨테이너의 PID 1(본체 init)이 쥔 표준 오류가 파드 로그다.
export const POD_STDERR = "/proc/1/fd/2";

// 기록 한 줄을 path에 덧붙인다. 쓰지 못하면(다른 uid의 PID 1, 가득 찬 파이프 등) 자기 표준 오류에 쓴다. 파일을 새로 만들지 않고, 터미널이면
// 제어 터미널로 삼지 않는다.
// - O_NONBLOCK: 아무도 읽지 않는 파이프가 가득 차면 쓰기가 EAGAIN으로 곧바로 실패한다. 없으면 그 쓰기에서 멈춰 뒤의 훅과 도구 호출을 처리하지
//   못한다. 새로 연 자리에만 걸려 PID 1이 쥔 표준 오류의 방식은 바뀌지 않는다.
// - 파이프에 줄의 일부만 써지는 일은 없다: 줄은 고정 글과 정한 이름뿐이라 PIPE_BUF(4096바이트)보다 짧고, 그런 쓰기는 통째로 되거나 실패한다(pipe(7)).
export function podLog(line: string, path: string = POD_STDERR): void {
  const text = `olive body-mcp: ${line}`;
  try {
    const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_NOCTTY | constants.O_NONBLOCK);
    try {
      writeSync(fd, `${text}\n`);
    } finally {
      closeSync(fd);
    }
  } catch {
    console.error(text);
  }
}

// 본체 init(PID 1)이 켠 고치는 일. 읽지 못하면 꺼진 것으로 둔다.
export function changesOn(path = "/proc/1/cmdline"): BodyChanges | undefined {
  try {
    return changesFromCmdline(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

export async function main(changes: BodyChanges | undefined): Promise<never> {
  const argv = process.argv.slice(2);
  if (argv.length > 1 || (argv.length === 1 && !isAbsolute(argv[0]!))) {
    console.error("olive body-mcp: 인자가 틀렸다");
    process.exit(2);
  }
  const relayDir = argv[0] ?? BODY_RELAY_DIR;
  const server = createMcpServer({
    ...(changes === undefined ? {} : { changes }),
    call: (name, args) => callRelayTool(relayDir, name, args),
    report: (report) => reportRelayTurn(relayDir, report),
    write: (line) => process.stdout.write(`${line}\n`),
    log: (line) => podLog(line),
  });
  const running = new Set<Promise<void>>();
  const dispatch = (line: string) => {
    if (line.trim() === "") return;
    const work = server.handle(line).catch(() => podLog("메시지 처리가 던졌다"));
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

if (import.meta.main) await main(changesOn());
