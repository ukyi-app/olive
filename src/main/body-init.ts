// 본체 init의 진입점(세션 파드 본체 컨테이너의 PID 1). 인자 넷을 값으로 바꾸고 src/body/init.ts에 넘긴다.
// 인자 넷은 차트가 본체 컨테이너의 command로 준다(README "본체 init(본체 쪽)"). 환경을 읽지 않는다.
// PID 1일 때만 물려받은 고아를 거둔다(src/body/reap.ts). 시험·로컬처럼 PID 1이 아니면 켜지 않는다.
import { BODY_TIMING, bodySettingsFromArgv } from "../body/config.ts";
import { BODY_EXIT } from "../body/exit.ts";
import { runBodyInit } from "../body/init.ts";
import { startReaper } from "../body/reap.ts";

async function main(): Promise<never> {
  const parsed = bodySettingsFromArgv(process.argv.slice(2));
  if (!parsed.ok) {
    console.error(`olive body-init: 인자가 틀렸다(${parsed.problem})`);
    process.exit(BODY_EXIT.config);
  }
  // 신호 처리기는 기다리기 전에 건다. 함정: PID 1은 처리기가 없는 신호를 커널이 버린다(SIGKILL 제외).
  const stop = new AbortController();
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => stop.abort());
  const log = (line: string) => console.error(`olive body-init: ${line}`);
  const reaping = startReaper(process.pid, log);
  if (!reaping.ok && reaping.reason === "libc_unavailable") log("libc의 waitpid를 열지 못해 고아를 거두지 않는다");
  const code = await runBodyInit({
    ...parsed.settings,
    timing: BODY_TIMING,
    signal: stop.signal,
    setTimer: (ms, fire) => {
      const handle = setTimeout(fire, ms);
      return () => clearTimeout(handle);
    },
    log,
    onSpawned: reaping.ok ? (pid) => reaping.reaper.keep(pid) : undefined,
  });
  process.exit(code);
}

if (import.meta.main) await main();
