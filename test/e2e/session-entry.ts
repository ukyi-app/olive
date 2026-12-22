// 종단 시험의 세션 실행기 프로세스. src/main/session-executor.ts와 같은 조립을 같은 값으로 띄운다: 환경 → sessionSettingsFromEnv →
// startSessionExecutor, 실제 파일·시계·타이머·TLS 클라이언트·저장소, OLIVE_SESSION_BODY=on이면 createBodyProcessPort.
// 진입점과 다른 값은 셋이다. 셋 다 진입점에 고정돼 있어 시험 호스트에서 진입점 파일 그대로는 돌 수 없다.
// - 세대 표식 경로: 진입점은 GENERATION_TARGET(/opt/olive-generation/marker)이다. 여기서는 OLIVE_E2E_MARKER의 경로를 쓴다.
// - 본체 uid: 진입점은 SESSION_BODY.uid(10002)다. 본체 init이 이 시험과 같은 uid로 돌아서 이 프로세스의 uid를 쓴다.
// - 수신점 검사(D-250)의 net 폴더: 진입점은 PROC_NET이다. 여기서는 OLIVE_E2E_PROC_NET의 고정 폴더(시험이 proc-net-fixture.ts로 쓴 표)를
//   쓰고 간격은 진입점과 같은 SESSION_BODY.listenerScanMs다. 함정: 이 시험의 감독·가짜 현관·TCP 중계는 다른 프로세스지만 같은 호스트
//   네트워크 namespace에서 TCP를 듣고, 호스트의 다른 수신점도 보인다. watchBody는 started 직후 한 번 바로 검사하므로 /proc/self/net을
//   읽으면 첫 검사가 found(relay_lost)이고 한 바퀴가 시작 직후 깨진다. 검사를 끄면(listeners 없음) 진입점과 다른 조립이 된다.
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
  monoNow: () => performance.now(),
  setTimer: (ms, fire) => {
    const handle = setTimeout(fire, ms);
    return () => clearTimeout(handle);
  },
  random: Math.random,
  log: (line) => console.error(`olive session-executor: ${line}`),
};

const parsed = sessionSettingsFromEnv(process.env);
const marker = process.env.OLIVE_E2E_MARKER ?? "";
const procNet = process.env.OLIVE_E2E_PROC_NET ?? "";
if (!parsed.ok || marker === "" || procNet === "") {
  console.error(`olive session-executor(e2e): 환경 ${parsed.ok ? (marker === "" ? "OLIVE_E2E_MARKER" : "OLIVE_E2E_PROC_NET") : parsed.name}`);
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
          listeners: { procNet, everyMs: SESSION_BODY.listenerScanMs },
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
