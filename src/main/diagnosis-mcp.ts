// 진단 모델의 조회 도구를 내는 연결기의 진입점(역할 이미지의 /opt/olive/olive-diagnosis-mcp). Claude Code가 띄운다.
// 인자는 둘이다: 프로그램과 주고받는 폴더, 관측 중계의 주소. 환경을 읽지 않는다. 표준 입력이 끝나면 0, 인자가 틀리면 2다.
import { isAbsolute } from "node:path";
import { createConnector } from "../diagnosis/connector.ts";
import { fetchRelay } from "../diagnosis/relay-client.ts";
import { relayUrlFrom } from "../diagnosis/settings.ts";
import { appendQuery, readState, writeCauses } from "../diagnosis/shared.ts";

// 중계가 API 서버를 기다리는 상한보다 길어야 중계가 낸 실패의 이름을 받는다.
const RELAY_TIMEOUT_MS = 20_000;
const COUNT_WAIT_MS = 5_000;

async function main(): Promise<void> {
  const [dir, url, ...rest] = process.argv.slice(2);
  const relayUrl = relayUrlFrom(url);
  if (dir === undefined || !isAbsolute(dir) || relayUrl === null || rest.length > 0) {
    console.error("olive diagnosis-mcp: 인자가 틀렸다");
    process.exit(2);
  }
  const connector = createConnector({
    ask: (target, maxBytes) => fetchRelay(relayUrl, target, maxBytes, RELAY_TIMEOUT_MS),
    state: () => readState(dir),
    record: (entry) => appendQuery(dir, entry),
    keep: (causes) => writeCauses(dir, causes),
    write: (line) => void process.stdout.write(`${line}\n`),
    sleep: (ms) => Bun.sleep(ms),
    now: Date.now,
    countWaitMs: COUNT_WAIT_MS,
  });
  // 부름은 나란히 돈다. 답을 기다리는 동안 다음 줄을 막지 않는다.
  for await (const line of console) if (line.trim() !== "") void connector.handle(line).catch(() => process.exit(1));
  process.exit(0);
}

if (import.meta.main) await main();
