// 본체 init의 진입점(세션 파드 본체 컨테이너의 PID 1). 인자 넷을 값으로 바꾸고 src/body/init.ts에 넘긴다.
// 환경을 읽지 않는다. 이 진입점을 띄우는 차트·이미지는 없다(IMG1·HC1이 더한다).
import { BODY_TIMING, bodySettingsFromArgv } from "../body/config.ts";
import { BODY_EXIT } from "../body/exit.ts";
import { runBodyInit } from "../body/init.ts";

async function main(): Promise<never> {
  const parsed = bodySettingsFromArgv(process.argv.slice(2));
  if (!parsed.ok) {
    console.error(`olive body-init: 인자가 틀렸다(${parsed.problem})`);
    process.exit(BODY_EXIT.config);
  }
  // 신호 처리기는 기다리기 전에 건다. 함정: PID 1은 처리기가 없는 신호를 커널이 버린다(SIGKILL 제외).
  const stop = new AbortController();
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => stop.abort());
  const code = await runBodyInit({
    ...parsed.settings,
    timing: BODY_TIMING,
    signal: stop.signal,
    setTimer: (ms, fire) => {
      const handle = setTimeout(fire, ms);
      return () => clearTimeout(handle);
    },
    log: (line) => console.error(`olive body-init: ${line}`),
  });
  process.exit(code);
}

if (import.meta.main) await main();
