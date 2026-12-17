// 세션 실행기가 프로세스를 띄우는 단 한 자리(test/executor/static.test.ts). 띄우는 계획은 설정에서 온 고정 값으로만 만든다(body-port.ts):
// 지시 본문에서 명령·argv·환경을 읽지 않는다.
//
// - 환경은 넘긴 표만 준다. Bun.spawn은 env를 주면 그 객체만 넘기고 부모 환경과 섞지 않는다. 자격 값은 환경·argv에 넣지 않는다.
// - 표준 입출력은 버린다. 자식의 출력이 실행기 로그로 흘러 들지 않는다. 예외로 부른 쪽이 captureBytes를 주면 표준 출력을 그 상한까지만
//   모아 output으로 돌려준다(hc get·hc connect의 JSON 답). 넘으면 null이다. stdin을 주면 그 바이트를 표준 입력에 쓰고 닫는다(hc connect의
//   요청 한 줄). 바이트 배열의 소유는 부른 쪽에 남는다: 돌아온 뒤 부른 쪽이 0으로 채운다. 표준 입력은 argv·환경과 달리 /proc에 남지 않는다.
// - 끝내기(J3): SIGTERM을 보내고 유예(STOP_GRACE_MS) 안에 끝나지 않으면 SIGKILL을 보낸 뒤 끝을 기다린다. 신호는 띄운 핸들로만 보내고
//   끝났다고 안 자식에는 보내지 않는다(회수된 번호를 받은 다른 프로세스가 맞지 않는다).
// - 함정: 신호는 그 자식 하나에만 간다. 자식이 따로 띄운 후손은 이 파일이 정리하지 않는다(컨테이너가 끝날 때 함께 끝난다).

// SIGTERM 뒤 SIGKILL까지의 유예(J3: 끝내기는 종료 요청, 5초 뒤 강제).
export const STOP_GRACE_MS = 5_000;

export interface ChildPlan {
  readonly program: string;
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}

export interface ChildExit {
  readonly code: number | null;
  readonly signal: string | null;
}

export interface SessionChild {
  readonly pid: number;
  // captureBytes를 준 자식의 표준 출력. 출력이 끝나면 풀린다. 상한을 넘었거나 읽지 못하면 null, captureBytes가 없으면 null이다.
  readonly output: Promise<Uint8Array | null>;
  // 그 자식이 끝나면 풀린다.
  readonly exited: Promise<ChildExit>;
  running(): boolean;
  // SIGTERM → 유예 → SIGKILL → 끝. 이미 끝났으면 그 끝을 돌려준다. 여러 번 불러도 같은 약속이다.
  stop(): Promise<ChildExit>;
}

export interface ChildOptions {
  readonly graceMs: number;
  readonly captureBytes?: number;
  readonly stdin?: Uint8Array;
  readonly setTimer: (ms: number, fire: () => void) => () => void;
}

export type SpawnResult = { readonly ok: true; readonly child: SessionChild } | { readonly ok: false };

// 표준 출력을 상한까지만 모은다. 넘으면 읽기를 멈추고 null이다.
async function collect(stream: ReadableStream<Uint8Array>, max: number): Promise<Uint8Array | null> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > max) {
        await stream.cancel().catch(() => {});
        return null;
      }
      chunks.push(chunk);
    }
  } catch {
    return null;
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

export function spawnChild(plan: ChildPlan, options: ChildOptions): SpawnResult {
  let proc: ReturnType<typeof Bun.spawn<"ignore" | "pipe", "pipe" | "ignore", "ignore">>;
  const capture = options.captureBytes;
  const input = options.stdin;
  try {
    proc = Bun.spawn([plan.program, ...plan.argv], {
      cwd: plan.cwd,
      env: { ...plan.env },
      stdin: input === undefined ? "ignore" : "pipe",
      stdout: capture === undefined ? "ignore" : "pipe",
      stderr: "ignore",
    });
  } catch {
    return { ok: false };
  }
  if (input !== undefined) {
    const sink = proc.stdin;
    try {
      if (sink === null || sink === undefined || typeof sink === "number") throw new Error("stdin_unavailable");
      sink.write(input);
      void Promise.resolve(sink.end()).catch(() => {});
    } catch {
      // 다 쓰지 못한 요청은 hc가 읽지 못하고 끝난다. 부른 쪽은 답이 없는 것으로 본다.
      try {
        proc.kill("SIGKILL");
      } catch {
        // 그 사이 끝난 자식
      }
    }
  }
  const output = capture === undefined || !(proc.stdout instanceof ReadableStream) ? Promise.resolve(null) : collect(proc.stdout, capture);
  let ended = false;
  const exited = proc.exited.then(
    (): ChildExit => {
      ended = true;
      return { code: proc.exitCode, signal: proc.signalCode === null ? null : String(proc.signalCode) };
    },
    (): ChildExit => {
      ended = true;
      return { code: null, signal: null };
    },
  );
  const alive = () => !ended && proc.exitCode === null && proc.signalCode === null;
  const signalChild = (signal: "SIGTERM" | "SIGKILL") => {
    if (!alive()) return;
    try {
      proc.kill(signal);
    } catch {
      // 그 사이 끝난 자식
    }
  };
  let stopping: Promise<ChildExit> | undefined;
  const stop = () =>
    (stopping ??= (async () => {
      if (!alive()) return exited;
      signalChild("SIGTERM");
      let cancel: () => void = () => {};
      const lapsed = new Promise<"lapsed">((resolve) => (cancel = options.setTimer(options.graceMs, () => resolve("lapsed"))));
      const first = await Promise.race([exited, lapsed]);
      cancel();
      if (first === "lapsed") signalChild("SIGKILL");
      return exited;
    })());
  return { ok: true, child: { pid: proc.pid, output, exited, running: alive, stop } };
}
