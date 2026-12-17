// 종단 시험의 세션 실행기 프로세스. src/main/session-executor.ts와 같은 조립을 같은 값으로 띄운다: 환경 → sessionSettingsFromEnv →
// startSessionExecutor, 실제 파일·시계·타이머·TLS 클라이언트·저장소, OLIVE_SESSION_BODY=on이면 createBodyProcessPort.
// 진입점과 다른 값은 둘이다. 둘 다 진입점에 고정돼 있어 시험 호스트에서 진입점 파일 그대로는 돌 수 없다.
// - 세대 표식 경로: 진입점은 GENERATION_TARGET(/opt/olive-generation/marker)이다. 여기서는 OLIVE_E2E_MARKER의 경로를 쓴다.
// - 본체 uid: 진입점은 SESSION_BODY.uid(10002)다. 본체 init이 이 시험과 같은 uid로 돌아서 이 프로세스의 uid를 쓴다.
// 함정: 진입점의 조립(신호 처리, 종료 코드, 본체 포트 옵션)을 바꾸면 이 파일도 같이 본다. 다른 차이가 생기면 종단 시험이 진입점을 대신하지 못한다.
import { readFile } from "node:fs/promises";
import { createBodyProcessPort } from "../../src/session/body-port.ts";
import { SESSION_BODY, sessionSettingsFromEnv } from "../../src/session/config.ts";
import { type RunningSession, SESSION_EXIT, type SessionDeps, startSessionExecutor } from "../../src/session/runtime.ts";
import { SessionStore } from "../../src/session/store.ts";
import { createTlsClient } from "../../src/transport/tls-client.ts";

const deps: SessionDeps = {
  readText: (path) => readFile(path, "utf8"),
  openStore: (dir, now) => SessionStore.open(dir, { now }),
  createTlsClient,
  wallNow: Date.now,
  setTimer: (ms, fire) => {
    const handle = setTimeout(fire, ms);
    return () => clearTimeout(handle);
  },
  random: Math.random,
  log: (line) => console.error(`olive session-executor: ${line}`),
};

const parsed = sessionSettingsFromEnv(process.env);
const marker = process.env.OLIVE_E2E_MARKER ?? "";
if (!parsed.ok || marker === "") {
  console.error(`olive session-executor(e2e): 환경 ${parsed.ok ? "OLIVE_E2E_MARKER" : parsed.name}`);
  process.exit(SESSION_EXIT.config);
}
const stop = new AbortController();
let running: RunningSession | undefined;
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    if (running === undefined) stop.abort();
    else void running.stop();
  });
}
const body = parsed.settings.body;
const started = await startSessionExecutor(
  { ...parsed.settings, generationMarker: marker },
  body === null
    ? deps
    : {
        ...deps,
        bodyPort: createBodyProcessPort({
          ...body,
          bodyUid: process.getuid!(),
          pollMs: SESSION_BODY.pollMs,
          graceMs: SESSION_BODY.graceMs,
          setTimer: deps.setTimer,
          log: deps.log,
        }),
      },
  stop.signal,
);
if (!started.ok) {
  console.error(`olive session-executor(e2e): 기동 단계 ${started.step}에서 멈췄다(${started.reason})`);
  process.exit(started.code);
}
running = started.running;
process.exit(await running.done);
