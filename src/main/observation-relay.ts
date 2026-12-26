// 관측 중계 진입점. homelab 차트가 전용 네임스페이스의 파드에서 `bun src/main/observation-relay.ts`로 부른다. 클러스터를 읽는 토큰은 이 파드에만 붙는다.
// 환경은 이 파일만 읽고(이름과 꼴은 src/observation/settings.ts), 토큰과 CA는 경로만 받는다. 조회 기록은 stdout에 JSON 한 줄씩이다.
import pkg from "../../package.json" with { type: "json" };
import { type Relay, startRelay } from "../observation/relay.ts";
import { RELAY_EXIT, relaySettingsFromEnv } from "../observation/settings.ts";

async function main(): Promise<void> {
  let relay: Relay | undefined;
  // PID 1이면 커널이 처리기 없는 신호를 버리므로 듣기 전에 건다.
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => {
      void Promise.resolve(relay?.close()).then(() => process.exit(RELAY_EXIT.ok));
    });
  }
  const env = relaySettingsFromEnv(process.env);
  if (!env.ok) {
    await Bun.write(Bun.stderr, `olive observation-relay ${pkg.version}: 환경 ${env.name}이(가) ${env.problem === "missing" ? "없다" : "틀렸다"}\n`);
    process.exit(RELAY_EXIT.settings);
  }
  try {
    relay = await startRelay(env.settings, {
      readText: (path) => Bun.file(path).text(),
      audit: (line) => console.log(JSON.stringify(line)),
    });
  } catch {
    console.error(`olive observation-relay ${pkg.version}: 포트 ${env.settings.port}을(를) 열지 못했다`);
    process.exit(RELAY_EXIT.listen);
  }
  console.error(`olive observation-relay: listening port=${relay.port}`);
  console.error(`olive observation-relay: mode=${env.settings.freeText === true ? "free_text" : "facts_only"}`);
}

if (import.meta.main) await main();
