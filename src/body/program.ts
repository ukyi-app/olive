// 본체 init이 프로세스를 띄우는 단 한 자리: Claude를 PTY 하나에서 띄운다(설계 2.1·2.3의 7). 계획은 init.ts 한 자리에서 고정 값과
// 받은 자격으로만 만든다. 중계에서 명령·argv·환경을 받지 않는다.
//
// - 환경은 넘긴 표만 준다(Bun.spawn은 env를 주면 부모 환경과 섞지 않는다).
// - 끝내기(J3): SIGTERM, 유예 안에 끝나지 않으면 SIGKILL, 그 뒤 끝을 기다린다. 신호는 띄운 핸들로만 보내고 끝났다고 안 자식에는 보내지 않는다.
// - 함정: 신호는 Claude 하나에만 간다. 끝난 뒤 PTY를 닫으면 같은 세션에 남은 후손이 SIGHUP을 받는다. 그래도 남는 후손은
//   본체 컨테이너가 끝날 때 함께 끝난다.

export interface ProgramPlan {
  readonly program: string;
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly cols: number;
  readonly rows: number;
}

export interface ProgramExit {
  readonly code: number | null;
  readonly signal: string | null;
}

export interface BodyProgram {
  readonly pid: number;
  readonly exited: Promise<ProgramExit>;
  // PTY에 바이트를 넣는다(중계에서 온 키 입력).
  write(bytes: Uint8Array): void;
  running(): boolean;
  // SIGTERM → 유예 → SIGKILL → 끝. 여러 번 불러도 같은 약속이다.
  stop(): Promise<ProgramExit>;
}

export interface ProgramOptions {
  readonly graceMs: number;
  readonly setTimer: (ms: number, fire: () => void) => () => void;
  // PTY에서 나온 바이트(화면).
  readonly onOutput: (bytes: Uint8Array) => void;
}

export function spawnProgram(plan: ProgramPlan, options: ProgramOptions): { readonly ok: true; readonly program: BodyProgram } | { readonly ok: false } {
  let proc: Bun.Subprocess;
  try {
    proc = Bun.spawn([plan.program, ...plan.argv], {
      cwd: plan.cwd,
      env: { ...plan.env },
      terminal: { cols: plan.cols, rows: plan.rows, data: (_terminal, data) => options.onOutput(data) },
    });
  } catch {
    return { ok: false };
  }
  let ended = false;
  const exited = proc.exited.then(
    (): ProgramExit => {
      ended = true;
      return { code: proc.exitCode, signal: proc.signalCode === null ? null : String(proc.signalCode) };
    },
    (): ProgramExit => {
      ended = true;
      return { code: null, signal: null };
    },
  );
  void exited.then(() => {
    try {
      proc.terminal?.close();
    } catch {
      // 이미 닫힌 PTY
    }
  });
  const alive = () => !ended && proc.exitCode === null && proc.signalCode === null;
  const signal = (name: "SIGTERM" | "SIGKILL") => {
    if (!alive()) return;
    try {
      proc.kill(name);
    } catch {
      // 그 사이 끝난 자식
    }
  };
  let stopping: Promise<ProgramExit> | undefined;
  const stop = () =>
    (stopping ??= (async () => {
      if (!alive()) return exited;
      signal("SIGTERM");
      let cancel: () => void = () => {};
      const lapsed = new Promise<"lapsed">((resolve) => (cancel = options.setTimer(options.graceMs, () => resolve("lapsed"))));
      const first = await Promise.race([exited, lapsed]);
      cancel();
      if (first === "lapsed") signal("SIGKILL");
      return exited;
    })());
  const write = (bytes: Uint8Array) => {
    if (!alive()) return;
    try {
      proc.terminal?.write(bytes);
    } catch {
      // 닫히는 중인 PTY
    }
  };
  return { ok: true, program: { pid: proc.pid, exited, write, running: alive, stop } };
}
