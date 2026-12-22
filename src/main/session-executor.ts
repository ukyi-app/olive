// 세션 실행기(세션 파드의 제어 컨테이너)의 진입점. 환경을 값으로 바꾸고 실제 파일·시계·타이머·소켓을 src/session/runtime.ts의 조립에 넘긴다.
// 환경을 읽는 곳은 이 파일의 sessionSettingsFromEnv(process.env) 호출 하나다. 환경이 하나라도 없거나 틀리면 감독에 붙기 전에 81로 끝난다(작업자 실행기와 같은 뜻).
// 실행기는 감독에 먼저 붙는 쪽이고 듣는 곳이 없다. 처리하는 세션 지시는 session_stop과 ack이고 나머지는 기록만 한다(src/session/peer.ts).
// 본체 포트(SessionDeps.bodyPort)는 환경 OLIVE_SESSION_BODY=on일 때만 넘긴다(기본 꺼짐). 꺼져 있으면 session_start는 기록만 하고
// 자격 값은 받는 즉시 0으로 채워 버린다.
import { readFile } from "node:fs/promises";
import pkg from "../../package.json" with { type: "json" };
import { createBodyProcessPort } from "../session/body-port.ts";
import { SESSION_BODY, sessionSettingsFromEnv } from "../session/config.ts";
import { PROC_NET } from "../session/listeners.ts";
import { type RunningSession, SESSION_EXIT, type SessionDeps, startSessionExecutor } from "../session/runtime.ts";
import { SessionStore } from "../session/store.ts";
import { createTlsClient } from "../transport/tls-client.ts";

const productionDeps: SessionDeps = {
  readText: (path) => readFile(path, "utf8"),
  openStore: (dir, now) => SessionStore.open(dir, { now }),
  createTlsClient,
  wallNow: Date.now,
  monoNow: () => performance.now(),
  setTimer: (ms, fire) => {
    const handle = setTimeout(fire, ms);
    return () => clearTimeout(handle);
  },
  random: Math.random,
  log: (line) => console.error(`olive session-executor: ${line}`),
};

async function main(): Promise<never> {
  const parsed = sessionSettingsFromEnv(process.env);
  if (!parsed.ok) {
    console.error(`olive session-executor ${pkg.version}: 환경 ${parsed.name}이(가) ${parsed.problem === "missing" ? "없다" : "틀렸다"}`);
    process.exit(SESSION_EXIT.config);
  }
  // 신호 처리기는 기동 전에 건다. 함정: 이 프로세스가 컨테이너의 PID 1이면 커널은 처리기가 없는 신호를 버린다(SIGKILL 제외).
  const stop = new AbortController();
  let running: RunningSession | undefined;
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => {
      if (running === undefined) stop.abort();
      else void running.stop();
    });
  }
  const bodyPaths = parsed.settings.body;
  const deps: SessionDeps =
    bodyPaths === null
      ? productionDeps
      : {
          ...productionDeps,
          bodyPort: createBodyProcessPort({
            ...bodyPaths,
            bodyUid: SESSION_BODY.uid,
            pollMs: SESSION_BODY.pollMs,
            graceMs: SESSION_BODY.graceMs,
            listeners: { procNet: PROC_NET, everyMs: SESSION_BODY.listenerScanMs },
            setTimer: productionDeps.setTimer,
            log: productionDeps.log,
          }),
        };
  const started = await startSessionExecutor(parsed.settings, deps, stop.signal);
  if (!started.ok) {
    console.error(`olive session-executor ${pkg.version}: 기동 단계 ${started.step}에서 멈췄다(${started.reason})`);
    process.exit(started.code);
  }
  running = started.running;
  process.exit(await running.done);
}

if (import.meta.main) await main();
