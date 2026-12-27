// 본체 init(본체 컨테이너의 PID 1, 설계 2.1·2.3의 6·7): 제어가 연 자격 소켓에서 값을 한 번 받고, 중계 소켓에 붙고,
// Claude를 PTY에서 그 값의 환경으로 띄워 PTY와 중계의 바이트를 잇는다. SIGTERM이면 Claude를 끝내고 5초 안에 끝난다(J3).
//
// - 실행 이름: 중계 폴더에서 자격 소켓이 있는 실행 폴더(RUN_NAME) 하나를 찾는다. 둘 이상이면 고르지 않고 끝난다.
// - Claude의 환경은 고정 값과 자격(CREDENTIAL_ENV), 진입점이 검사한 출구 프록시(PROXY_ENV, config.ts)뿐이다. 이 프로세스의 다른 환경은 넘기지 않는다.
// - 자격 값은 메모리·소켓·Claude의 환경(CREDENTIAL_ENV)에만 있다. 디스크·로그·이 프로세스의 argv·환경에 두지 않고, 띄운 뒤 받은 배열을
//   0으로 채운다. 로그에는 단계와 결과 이름만 남긴다.
// - 중계가 끊겨도 Claude를 끝내지 않고 다시 붙지도 않는다. 끊김은 제어 쪽이 보고한다(relay_lost, SE4). Claude가 스스로 끝나면
//   main_exited로 끝난다: 컨테이너가 혼자 다시 뜨면 자격 소켓이 없어 새 값을 받지 못한다.
// - Claude의 MCP 연결기가 사라지거나 끝내 뜨지 않으면 Claude를 끝내고 connector_lost로 끝난다(connector.ts). 알리는 길은 스스로 끝난 때와 같다.
// - 모델 토큰이 끊겼는지는 Claude가 남기는 확인 기록에서 읽어 로그로만 알린다(auth-watch.ts). 그 결과로 Claude를 끝내지 않는다.
// - 실패마다 다른 종료 코드다(BODY_EXIT, J6). 다시 띄우기는 kubelet에 맡긴다.
// - 자격을 받으면 본체 폴더에서 지금 실행이 아닌 실행 폴더를 지운다(sweep.ts, D-264). 지우지 못해도 로그만 남기고 이어 간다: 남은 폴더는
//   다음 실행이 다시 지운다.
import { mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PeerOf } from "../session/credential-socket.ts";
import { CREDENTIAL_SOCKET, RELAY_SOCKET, RUN_NAME } from "../session/relay-layout.ts";
import { BODY_EXIT, type BodyExitCode } from "./exit.ts";
import { type AUTH_WATCH, watchAuth } from "./auth-watch.ts";
import { AUTH_LOG_FILE, AUTHOR_CLAUDE_ARGV, CLAUDE_ARGV, CLAUDE_PATH, CLAUDE_STATE_FILE, CREDENTIAL_ENV, PROXY_ENV, PTY_SIZE, claudeFirstRunState, type BodySettings } from "./config.ts";
import { type ConnectorWatchOptions, findConnector, lookAtConnector, watchConnector } from "./connector.ts";
import { type BodyProgram, spawnProgram } from "./program.ts";
import { attachRelay, receiveCredential, type Relay } from "./socket.ts";
import { sweepEarlierRuns } from "./sweep.ts";

export interface BodyInitOptions extends BodySettings {
  readonly timing: { readonly pollMs: number; readonly relayWaitMs: number; readonly stopGraceMs: number; readonly flushMs: number };
  // 진입점은 config.ts의 CONNECTOR_WATCH를 넘긴다.
  readonly connector: ConnectorWatchOptions["timing"];
  // 진입점은 auth-watch.ts의 AUTH_WATCH를 넘긴다.
  readonly auth: { readonly [K in keyof typeof AUTH_WATCH]: number };
  // SIGTERM·SIGINT.
  readonly signal: AbortSignal;
  readonly setTimer: (ms: number, fire: () => void) => () => void;
  readonly log: (line: string) => void;
  readonly peerOf?: PeerOf;
  // Claude에 PROXY_ENV로 넘길 출구 프록시. bodyProxyFromEnv가 검사한 값(set의 url)만 넣는다. 없으면 넘기지 않는다.
  readonly proxy?: string;
  // Claude를 띄운 직후 같은 차례에서 그 pid로 부른다(PID 1의 고아 거두기가 Claude를 지킬 pid로 더한다, reap.ts).
  readonly onSpawned?: (pid: number) => void;
}

// 자격 값으로 쓸 수 있는 바이트: 공백·제어 문자가 없는 ASCII(환경 값에 실린다).
const usable = (value: Uint8Array) => value.length > 0 && value.every((byte) => byte >= 0x21 && byte <= 0x7e);

// 중단되면 false. 그 밖은 ms 뒤 true.
function pause(ms: number, signal: AbortSignal, setTimer: BodyInitOptions["setTimer"]): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(false);
    const onAbort = () => {
      cancel();
      resolve(false);
    };
    const cancel = setTimer(ms, () => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    });
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

// 자격 소켓이 있는 실행 이름들. 폴더를 읽지 못하면(아직 붙지 않음) 빈 목록이다.
async function offeredRuns(relayDir: string): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(relayDir);
  } catch {
    return [];
  }
  const runs: string[] = [];
  for (const name of names) {
    if (!RUN_NAME.test(name)) continue;
    // 함정: Bun.file().exists()는 소켓 파일을 없는 것으로 본다.
    const found = await stat(join(relayDir, name, CREDENTIAL_SOCKET)).catch(() => null);
    if (found?.isSocket() === true) runs.push(name);
  }
  return runs;
}

type Received = { readonly kind: "value"; readonly run: string; readonly value: Uint8Array } | { readonly kind: "exit"; readonly code: BodyExitCode };

async function takeCredential(options: BodyInitOptions): Promise<Received> {
  const { relayDir, controlUid, signal, timing, setTimer, log } = options;
  for (;;) {
    if (signal.aborted) return { kind: "exit", code: BODY_EXIT.stopped };
    const runs = await offeredRuns(relayDir);
    if (runs.length > 1) {
      log(`자격 소켓이 ${runs.length}개다`);
      return { kind: "exit", code: BODY_EXIT.credential_ambiguous };
    }
    if (runs.length === 1) {
      const run = runs[0]!;
      const got = await receiveCredential(join(relayDir, run, CREDENTIAL_SOCKET), controlUid, options.peerOf);
      switch (got.kind) {
        case "received":
          if (signal.aborted) {
            got.value.fill(0);
            return { kind: "exit", code: BODY_EXIT.stopped };
          }
          if (usable(got.value)) return { kind: "value", run, value: got.value };
          got.value.fill(0);
          log("자격 값을 쓸 수 없다(unusable)");
          return { kind: "exit", code: BODY_EXIT.credential_refused };
        case "peer_mismatch":
          log(`자격 소켓의 상대가 제어가 아니다(uid ${got.peer.uid})`);
          return { kind: "exit", code: BODY_EXIT.credential_peer };
        case "peer_unverified":
          log("자격 소켓의 상대를 확인하지 못했다");
          return { kind: "exit", code: BODY_EXIT.credential_peer };
        case "empty":
        case "too_large":
        case "broken":
          log(`자격 값을 받지 못했다(${got.kind})`);
          return { kind: "exit", code: BODY_EXIT.credential_refused };
        case "reset":
          log("자격 소켓에 붙는 중에 제어가 연결을 끊었다(ECONNRESET)");
          return { kind: "exit", code: BODY_EXIT.credential_reset };
        case "absent":
          break;
      }
    }
    if (!(await pause(timing.pollMs, signal, setTimer))) return { kind: "exit", code: BODY_EXIT.stopped };
  }
}

type Attached = { readonly kind: "relay"; readonly relay: Relay } | { readonly kind: "exit"; readonly code: BodyExitCode };

async function attach(options: BodyInitOptions, run: string, sink: { onData(bytes: Uint8Array): void; onClose(): void }): Promise<Attached> {
  const { relayDir, controlUid, signal, timing, setTimer, log } = options;
  let lapsed = false;
  const cancel = setTimer(timing.relayWaitMs, () => (lapsed = true));
  try {
    for (;;) {
      if (signal.aborted) return { kind: "exit", code: BODY_EXIT.stopped };
      const got = await attachRelay(join(relayDir, run, RELAY_SOCKET), controlUid, sink, options.peerOf);
      if (got.kind === "connected") return { kind: "relay", relay: got.relay };
      if (got.kind !== "absent") {
        log(`중계 소켓의 상대가 제어가 아니다(${got.kind})`);
        return { kind: "exit", code: BODY_EXIT.relay_peer };
      }
      if (lapsed) {
        log("중계 소켓에 붙지 못했다");
        return { kind: "exit", code: BODY_EXIT.relay_missing };
      }
      if (!(await pause(timing.pollMs, signal, setTimer))) return { kind: "exit", code: BODY_EXIT.stopped };
    }
  } finally {
    cancel();
  }
}

export async function runBodyInit(options: BodyInitOptions): Promise<BodyExitCode> {
  const { signal, log } = options;
  const received = await takeCredential(options);
  if (received.kind === "exit") return received.code;
  let value: Uint8Array | null = received.value;
  let relay: Relay | null = null;
  let program: BodyProgram | null = null;
  try {
    log("자격 값을 받았다");
    const swept = await sweepEarlierRuns(options.bodyDir, received.run);
    if (!swept.ok) log(`앞 실행의 폴더를 지우지 못했다(${swept.reason})`);
    else if (swept.removed > 0) log(`앞 실행의 폴더 ${swept.removed}개를 지웠다`);
    const home = join(options.bodyDir, received.run, "home");
    const work = join(options.bodyDir, received.run, "work");
    const tmp = join(options.bodyDir, received.run, "tmp");
    try {
      for (const dir of [home, work, tmp]) await mkdir(dir, { recursive: true, mode: 0o700 });
    } catch {
      log("실행 폴더를 만들지 못했다");
      return BODY_EXIT.prepare_failed;
    }
    // 자격은 실행마다 한 번 오므로 이 파일은 늘 새로 만든다. 이미 있으면(링크 포함, wx는 따라가지 않는다) 쓰지 않고 멈춘다.
    try {
      await writeFile(join(home, CLAUDE_STATE_FILE), JSON.stringify(claudeFirstRunState(work)), { flag: "wx", mode: 0o600 });
    } catch {
      log("Claude 첫 실행 상태 파일을 쓰지 못했다");
      return BODY_EXIT.prepare_failed;
    }
    // Claude가 뜨기 전에 온 키 입력은 버린다. 화면은 중계가 붙은 뒤에만 나간다.
    const attached = await attach(options, received.run, {
      onData: (bytes) => program?.write(bytes),
      onClose: () => log("중계가 닫혔다. Claude는 살려 둔다"),
    });
    if (attached.kind === "exit") return attached.code;
    relay = attached.relay;
    // 붙기의 await 뒤 띄우기 직전에 중단을 다시 본다.
    if (signal.aborted) return BODY_EXIT.stopped;
    const sink = relay;
    const env: Record<string, string> = {
      PATH: CLAUDE_PATH,
      HOME: home,
      TMPDIR: tmp,
      TERM: "xterm-256color",
      LINES: String(PTY_SIZE.rows),
      COLUMNS: String(PTY_SIZE.cols),
      DISABLE_AUTOUPDATER: "1",
      ...(options.proxy === undefined ? {} : { [PROXY_ENV]: options.proxy }),
      [CREDENTIAL_ENV]: new TextDecoder().decode(value),
    };
    const spawned = spawnProgram(
      { program: options.claudeBin, argv: options.author === true ? AUTHOR_CLAUDE_ARGV : CLAUDE_ARGV, cwd: work, env, ...PTY_SIZE },
      { graceMs: options.timing.stopGraceMs, setTimer: options.setTimer, onOutput: (bytes) => sink.write(bytes) },
    );
    delete env[CREDENTIAL_ENV];
    value.fill(0);
    value = null;
    if (!spawned.ok) {
      log("Claude를 띄우지 못했다");
      return BODY_EXIT.spawn_failed;
    }
    const started = spawned.program;
    options.onSpawned?.(started.pid);
    program = started;
    log(`Claude를 띄웠다(pid ${started.pid})`);
    let onAbort: () => void = () => {};
    const stopped = new Promise<"stopped">((resolve) => {
      onAbort = () => resolve("stopped");
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    });
    const connector = watchConnector({
      find: () => findConnector(started.pid),
      look: lookAtConnector,
      timing: options.connector,
      setTimer: options.setTimer,
      log,
    });
    const auth = watchAuth({ path: join(options.bodyDir, received.run, AUTH_LOG_FILE), timing: options.auth, setTimer: options.setTimer, log });
    const first = await Promise.race([started.exited, stopped, connector.lost]);
    connector.cancel();
    auth.cancel();
    signal.removeEventListener("abort", onAbort);
    if (first === "stopped") {
      const end = await started.stop();
      log(`Claude를 끝냈다(code ${end.code}, signal ${end.signal})`);
      return BODY_EXIT.stopped;
    }
    if ("kind" in first) {
      const why = first.kind === "gone" ? `MCP 연결기가 사라졌다(pid ${first.pid})` : `MCP 연결기가 ${options.connector.findLimitMs}ms 안에 한 번도 보이지 않았다`;
      log(`${why}. Claude를 끝낸다`);
      const end = await started.stop();
      log(`Claude를 끝냈다(code ${end.code}, signal ${end.signal})`);
      return BODY_EXIT.connector_lost;
    }
    log(`Claude가 스스로 끝났다(code ${first.code}, signal ${first.signal})`);
    return BODY_EXIT.main_exited;
  } finally {
    value?.fill(0);
    if (program?.running() === true) await program.stop();
    // Claude가 끝나는 순간 중계가 막혀 있으면 마지막 화면(끝난 이유)이 줄에 남아 있다.
    if (relay !== null && (await relay.finish(options.timing.flushMs, options.setTimer)) === "lapsed") log("중계가 읽지 않아 남은 화면을 버리고 닫았다");
  }
}
