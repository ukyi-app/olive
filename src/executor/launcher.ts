// 역할 프로그램 하나를 띄우고 끝날 때까지 본다. 계획(LaunchPlan)은 프로필에서만 만든다(profile.ts).
// 끝내는 일은 여기서 하지 않는다. 중단되면 부르는 쪽이 준 terminate(전용 PID 공간 전체 정리)를 부르고, 남은 수는 부르는 쪽이 센다.
// Bun.spawn은 env를 주면 그 객체만 넘긴다(부모 환경과 섞지 않는다). 시험이 띄운 프로그램이 받은 환경을 그대로 대조한다.
import type { FileSink } from "bun";
import type { LaunchPlan } from "./profile.ts";

// exitWaitMs를 주지 않았을 때의 상한. 실행기는 언제나 값을 넘긴다(정지 유예 + 여유).
// 이 파일은 계약을 import하지 않아(test/executor/static.test.ts) reply-wait.ts의 REPLY_WAIT_MS를 글자로 다시 둔다.
// 둘이 갈리면 test/executor/runtime.test.ts의 "launcher의 기본 끝 기다림은 제품 설정의 응답 상한과 같다"가 걸린다.
export const DEFAULT_EXIT_WAIT_MS = 10_000;

// 프로세스가 생기기 전에 끝났다(이미 중단됨, 정리 중, 실행 파일·작업 폴더 없음).
export class LaunchFailed extends Error {
  constructor(readonly code: "aborted" | "cleanup_busy" | "spawn_failed") {
    super(code);
  }
}

// 중단을 보낸 뒤 상한(exitWaitMs) 안에 프로그램이 끝나지 않았다. 프로세스가 남았는지 모르므로 부르는 쪽이 남은 수를 센다.
export class ExitUnconfirmed extends Error {
  constructor() {
    super("exit_unconfirmed");
  }
}

export interface LaunchOutcome {
  exit: { code: number | null; signal: string | null };
  stdout: Uint8Array;
  overflow: boolean;
  // 역할이 낸 결과 묶음의 바이트. 없으면 묶음이 없는 결과다. 프로필의 artifact가 켜진 역할에서만 받는다.
  // refused는 묶음이 없다고 말할 수 없는데 받지 못한 까닭이다(대리 링크의 BUNDLE_REFUSALS). 없음과 섞으면 잃은 묶음이 성공으로 보인다.
  artifact?: Uint8Array | { readonly refused: string };
}

// 띄운 자식 하나. 신호는 이 핸들로만 보낸다. 끝난 자식에는 보내지 않아, 회수된 번호를 받은 다른 프로세스가 맞지 않는다.
export interface SpawnedChild {
  readonly pid: number;
  // 그 자식이 끝나면 풀린다.
  readonly exited: Promise<void>;
  signal(signal: "SIGTERM" | "SIGKILL"): void;
}

export interface LaunchHooks {
  // 정리가 도는 중이면 true. 그동안에는 띄우지 않는다.
  busy(): boolean;
  // 중단·상한 초과 때 부른다.
  terminate(): Promise<void>;
  // 프로세스가 생긴 직후(첫 await 전) 한 번 부른다.
  spawned(child: SpawnedChild): void;
  // 프로그램이 끝난 것을 안 순간(stdout을 다 읽기 전) 한 번 부른다. 종료를 기한·임대와 대조하는 시각이다.
  exited?(): void;
  outputBytes: number;
  // 주면 이 바이트를 그대로 stdin에 넣고 닫는다. 주지 않으면 stdin을 열지 않는다. 계획(LaunchPlan)에 넣지 않는 까닭: 계획의 글은
  // 인자·환경으로 나가고 다른 프로세스가 /proc에서 읽을 수 있다. 받는 쪽은 run이 처음 돌아오기 전(첫 await 전)에 사본을 뜬다.
  stdin?: Uint8Array;
  // 주면 띄우기 전에 역할 컨테이너의 정한 파일로 써 둘 변경 묶음이다. 파일은 대리가 쓰므로 원격 구현(remote-agent.ts)만 받는다.
  inputFile?: Uint8Array;
  // 프로그램이 끝난 뒤 stdout이 닫히기를 기다리는 시간. 후손이 stdout을 쥐고 있으면 닫히지 않는다.
  drainMs?: number;
  // 중단을 보낸 뒤 프로그램의 끝을 기다리는 상한. 넘으면 ExitUnconfirmed로 끝내고 부르는 쪽이 남은 수를 센다.
  exitWaitMs?: number;
}

export interface Launcher {
  run(plan: LaunchPlan, signal: AbortSignal, hooks: LaunchHooks): Promise<LaunchOutcome>;
}

// 입력을 다 넣고 닫는다. 읽지 않고 끝나는 프로그램에서는 파이프가 먼저 닫혀 쓰기가 늦게 거절된다. 그 실행의 성패는 종료 코드가 정하므로
// 그 거절은 삼킨다. 동기로 던지면 입력이 들어갔는지 모르므로 프로그램을 끝낸다.
function feed(sink: FileSink, input: Uint8Array, stop: () => void): void {
  try {
    sink.write(input);
    void Promise.resolve(sink.end())
      .catch(() => {})
      .finally(() => input.fill(0));
  } catch {
    input.fill(0);
    stop();
  }
}

// 확인과 spawn 사이에 await가 없다. 부르는 쪽의 "띄우기 직전 확인"도 이 함수를 부르기 바로 앞에서 await 없이 한다.
export const bunLauncher: Launcher = {
  async run(plan, signal, hooks) {
    if (signal.aborted) throw new LaunchFailed("aborted");
    if (hooks.busy()) throw new LaunchFailed("cleanup_busy");
    // 여기는 파일을 쓰지 않는다. 무시하면 역할이 묶음 없이 뜬다.
    if (hooks.inputFile !== undefined) throw new LaunchFailed("spawn_failed");
    const input = hooks.stdin === undefined ? null : new Uint8Array(hooks.stdin);
    let child: ReturnType<typeof Bun.spawn<"ignore" | "pipe", "pipe", "ignore">>;
    try {
      child = Bun.spawn([plan.program, ...plan.argv], {
        cwd: plan.cwd,
        env: { ...plan.env },
        stdin: input === null ? "ignore" : "pipe",
        stdout: "pipe",
        stderr: "ignore",
      });
    } catch {
      input?.fill(0);
      throw new LaunchFailed("spawn_failed");
    }
    let ended = false;
    const exited = child.exited.then(() => {
      ended = true;
    });
    hooks.spawned({
      pid: child.pid,
      exited,
      signal: (name) => {
        // 끝났다고 안 자식에는 보내지 않는다(exited가 풀렸거나 Bun이 종료 상태를 이미 알았다).
        if (ended || child.exitCode !== null || child.signalCode !== null) return;
        child.kill(name);
      },
    });
    let overflow: boolean = false as boolean;
    let giveUp: ReturnType<typeof setTimeout> | undefined;
    let unconfirmed!: () => void;
    const gaveUp = new Promise<"timeout">((resolve) => (unconfirmed = () => resolve("timeout")));
    const stop = () => {
      void hooks.terminate().catch(() => {});
      giveUp ??= setTimeout(unconfirmed, hooks.exitWaitMs ?? DEFAULT_EXIT_WAIT_MS);
    };
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
    if (input !== null) feed(child.stdin as FileSink, input, stop);
    const chunks: Uint8Array[] = [];
    let total = 0;
    const reader = child.stdout.getReader();
    const reading = (async () => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        if (overflow) continue;
        total += value.byteLength;
        if (total > hooks.outputBytes) {
          overflow = true;
          chunks.length = 0;
          stop();
        } else chunks.push(value);
      }
    })().catch(() => {});
    try {
      if ((await Promise.race([exited.then(() => "exited" as const), gaveUp])) === "timeout") throw new ExitUnconfirmed();
      hooks.exited?.();
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([reading, new Promise<void>((resolve) => (timer = setTimeout(resolve, hooks.drainMs ?? 200)))]);
      clearTimeout(timer);
      const stdout = new Uint8Array(overflow ? 0 : total);
      let offset = 0;
      if (!overflow) for (const chunk of chunks) stdout.set(chunk, (offset += chunk.byteLength) - chunk.byteLength);
      const killedBy = child.signalCode;
      return { exit: { code: child.exitCode, signal: killedBy === null ? null : String(killedBy) }, stdout, overflow };
    } finally {
      clearTimeout(giveUp);
      signal.removeEventListener("abort", stop);
      await reader.cancel().catch(() => {});
    }
  },
};
