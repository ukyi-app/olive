// 역할 컨테이너의 PID 1로 도는 대리의 핵심. 제어(실행기)의 지시를 링크로 받아 역할 프로그램 하나를 띄우고, 끝내고, 남은 수를 세고,
// 실행 사이에 작업 공간(역할 컨테이너의 /tmp 전체, D-154)을 비운다.
// 대리는 서명하지 않고 키를 보지 않는다. 대리가 내는 것은 서명 없는 사실이고, 영수증은 제어가 자기 키로 낸다.
//
// 차례: harden(non-dumpable, seccomp 필터) → PID 1인지 → 정리 코어 기록(PidSpace.record, 기준은 자기뿐) → attach(링크에 hello).
// 실행은 한 번에 하나다. 실행은 start로 열리고, 프로그램이 끝난(또는 띄우지 못한) 뒤 남은 수 0을 답한 때 닫힌다.
//
// 스스로 집행(실패 쪽 닫힘): 링크가 끊기거나, 링크가 계약 밖의 말을 하거나, 열린 실행의 임대·기한이 유예를 지나도 닫히지 않으면
// 링크를 닫고 정리를 한 번 돌린 뒤 대리가 끝난다. 대리는 그 공간의 PID 1이므로 끝나면 커널이 공간의 나머지를 SIGKILL로 끝낸다.
// 그래서 정리가 멈추거나 실패해도 상한(enforceWaitMs) 뒤에는 끝난다. 끝난 뒤의 남은 수는 제어가 알 수 없다(링크 끊김 = 모름).
//
// 역할 프로그램에게서 받는 것은 stdout 바이트와, start가 청했을 때의 결과 묶음 파일 하나뿐이고 해석하지 않는다. stdout은 상한까지 모아 output
// 조각으로, 묶음은 결과 조각 틀로 넘긴다(해석은 제어의 일이다).
// 시계·타이머·끝내기는 주입받는다. 신호와 /proc은 PidSpace.record가 만든 정리 코어로만, 띄우기는 Launcher로만, 파일은 RunWorkspace로만 한다.
import { limits } from "../contract/v1/index.ts";
import { PidSpace, type PidSpaceTiming, type ProcessCleanup } from "../executor/containment.ts";
import { bunLauncher, LaunchFailed, type Launcher, type LaunchOutcome } from "../executor/launcher.ts";
import { credentialText, type LaunchPlan } from "../executor/profile.ts";
import { AGENT_ENFORCE_GRACE_MS, REPLY_WAIT_MS } from "../executor/reply-wait.ts";
import { rootWorkspace, type RunWorkspace, WORKSPACE_ROOT } from "../executor/workspace.ts";
import { artifactFrames, sha256Hex } from "../transport/artifact.ts";
import { makeNonDumpable } from "./dumpable.ts";
import { seal } from "./seal.ts";
import {
  type AgentMessage,
  type BundleRefusal,
  ControlDecoder,
  discardStart,
  encodeAgent,
  type NotSpawnedReason,
  outputMessages,
  type ReceivedControl,
  type ReceivedStart,
  type StartMessage,
} from "./link.ts";

// 대리가 스스로 끝날 때의 종료 코드. 0으로는 끝나지 않는다.
export const AGENT_EXIT = {
  link_closed: 75,
  lease_expired: 76,
  protocol: 77,
  not_hardened: 78,
  not_init: 79,
  space_unavailable: 80,
} as const;
export type AgentExitReason = keyof typeof AGENT_EXIT;

// 링크 한 개의 쓰기와 닫기. 실제 소켓은 진입점이 이어 주고, 받은 바이트는 receive로, 끊김은 linkClosed로 넘긴다.
export interface AgentTransport {
  // 쓰기에 실패하면 던진다. 대리는 그것을 링크 끊김으로 다룬다. artifact는 결과 조각 틀이라는 표시다: 한 번에 많이 오므로 밀릴 수 있는 양이 다르다.
  write(bytes: Uint8Array, artifact?: boolean): void;
  close(): void;
}

export interface AgentRuntime {
  now(): number;
  // ms 뒤에 한 번 부른다. 돌려준 함수로 취소한다.
  setTimer(ms: number, fire: () => void): () => void;
  // 대리 프로세스를 끝낸다.
  exit(code: number): void;
}

// 제품은 productionParts()를 쓴다. 시험이 가짜 정리·띄우기를 넣는 자리다.
export interface AgentParts {
  // 커널이 정한 자기 번호. 1이 아니면 끝나도 공간이 비지 않으므로 뜨지 않는다.
  readonly selfPid: number;
  // 자기를 non-dumpable로 만들고 필터를 걸고(seal.ts) 둘 다 확인까지 됐으면 true.
  harden(): boolean;
  record(): Promise<ProcessCleanup>;
  readonly launcher: Launcher;
  readonly workspace: RunWorkspace;
}

export interface AgentOptions {
  drainMs?: number;
  // 중단을 보낸 뒤 프로그램의 끝을 기다리는 상한(launcher의 exitWaitMs).
  exitWaitMs?: number;
  // 열린 실행의 min(기한, 임대 끝) 뒤로 제어에게 주는 여유. 제어는 이 사이에 끝내기와 세기를 마쳐 실행을 닫는다.
  // 기본값은 제어의 끝내기·세기 상한 둘(각각 REPLY_WAIT_MS)에 5초를 더한 AGENT_ENFORCE_GRACE_MS다(reply-wait.ts).
  enforceGraceMs?: number;
  // 스스로 집행에서 정리를 기다리는 상한. 넘으면 정리를 기다리지 않고 끝난다(PID 1의 끝이 나머지를 끝낸다).
  enforceWaitMs?: number;
}

// root는 실제 프로세스 시험(bwrap 안, 호스트의 /tmp가 보임)이 임시 폴더로 바꾸는 자리다.
export function productionParts(timing: PidSpaceTiming = {}, root: string = WORKSPACE_ROOT): AgentParts {
  return {
    selfPid: process.pid,
    harden: () => makeNonDumpable() && seal(),
    record: () => PidSpace.record({ dedicated: true, ...timing }),
    launcher: bunLauncher,
    workspace: rootWorkspace(root),
  };
}

interface Run {
  readonly runId: string;
  readonly controller: AbortController;
  readonly deadline: number;
  lease: number;
  ended: boolean;
  cancelTimer: () => void;
}

export class RoleAgent {
  private readonly decoder = new ControlDecoder();
  private transport: AgentTransport | null = null;
  private run: Run | null = null;
  private closing = false;
  // 작업 공간을 지우는 중. 그동안은 띄우지 않는다(지우는 파일과 새 실행의 파일이 섞인다).
  private clearing = false;
  // 끝내기·세기·비우기는 받은 차례대로 하나씩 답한다.
  private queue: Promise<void> = Promise.resolve();
  private readonly options: Required<AgentOptions>;

  private constructor(
    private readonly space: ProcessCleanup,
    private readonly runtime: AgentRuntime,
    private readonly launcher: Launcher,
    private readonly workspace: RunWorkspace,
    options: AgentOptions,
  ) {
    this.options = {
      drainMs: options.drainMs ?? 200,
      exitWaitMs: options.exitWaitMs ?? REPLY_WAIT_MS,
      enforceGraceMs: options.enforceGraceMs ?? AGENT_ENFORCE_GRACE_MS,
      enforceWaitMs: options.enforceWaitMs ?? limits.STOP_GRACE_MS + 5_000,
    };
  }

  // 링크보다 먼저 부른다. 어느 단계든 실패하면 runtime.exit으로 끝내고 null을 돌려준다.
  // harden이 맨 앞이다: 그 앞에 띄운 것이 없어야 /proc/1의 환경·루트·메모리를 읽을 틈이 없고, 필터를 물려받지 않은 자식이 없다.
  static async prepare(runtime: AgentRuntime, parts: AgentParts, options: AgentOptions = {}): Promise<RoleAgent | null> {
    if (!parts.harden()) return exitWith(runtime, "not_hardened");
    if (parts.selfPid !== 1) return exitWith(runtime, "not_init");
    let space: ProcessCleanup;
    try {
      space = await parts.record();
    } catch {
      return exitWith(runtime, "space_unavailable");
    }
    return new RoleAgent(space, runtime, parts.launcher, parts.workspace, options);
  }

  // 링크가 이어졌다. hello를 보낸다. 링크는 하나뿐이다(두 번째 attach는 계약 밖이다).
  // 두 번째 포트의 닫기가 던져도 첫 실행은 집행한다. 그 예외가 호출자에게 나가면 첫 링크와 실행이 그대로 남는다.
  attach(transport: AgentTransport): void {
    if (this.transport !== null) {
      try {
        transport.close();
      } catch {
        // 닫기 실패는 집행을 막지 않는다.
      }
      return this.enforce("protocol");
    }
    this.transport = transport;
    this.tell({ type: "hello" });
  }

  receive(chunk: Uint8Array): void {
    if (this.closing) return;
    // hello 전의 바이트는 디코딩하지 않는다(값 틀을 꺼내거나 띄우기를 시작하기 전에 거절).
    if (this.transport === null) return this.enforce("protocol");
    let messages: ReceivedControl[];
    try {
      messages = this.decoder.push(chunk);
    } catch {
      return this.enforce("protocol");
    }
    for (const message of messages) this.handle(message);
  }

  linkClosed(): void {
    this.enforce("link_closed");
  }

  private handle(message: ReceivedControl): void {
    if (this.closing) {
      if (message.type === "start") discardStart(message);
      return;
    }
    switch (message.type) {
      case "start":
        if (this.run !== null) {
          discardStart(message);
          return this.enforce("protocol");
        }
        return this.open(message);
      case "renew": {
        // 프로그램이 끝난 뒤에도 실행이 닫히기 전에는 받는다(제어가 exited를 받기 전에 보낸 갱신이 엇갈려 올 수 있다).
        const run = this.run;
        if (run === null || run.runId !== message.run_id) return this.enforce("protocol");
        // 기존 집행 시각이 지났으면 만료 콜백이 아직 돌지 않았어도 갱신으로 되살리지 않는다.
        if (this.pastCutoff(run)) return this.enforce("lease_expired");
        run.lease = message.lease_until;
        return this.arm(run);
      }
      case "terminate":
        this.run?.controller.abort();
        return this.serially(async () => {
          await this.space.terminate().catch(() => {});
          this.tell({ type: "terminated", seq: message.seq });
        });
      case "count":
        return this.serially(async () => {
          const survivors = await this.space.survivors().catch(() => null);
          // 프로그램이 끝난 실행은 0을 답한 때 닫는다. 0이 아니거나 모름이면 열린 채로 두어 임대 감시가 이어진다.
          // 세는 동안 집행 시각이 지났으면 0으로 닫지 않고 집행한다(만료 콜백보다 계수 완료가 먼저 처리될 수 있다).
          const run = this.run;
          if (survivors === 0 && run !== null && run.ended && this.pastCutoff(run)) return this.enforce("lease_expired");
          if (survivors === 0 && run !== null && run.ended) this.close(run);
          this.tell({ type: "counted", seq: message.seq, survivors });
        });
      case "clean":
        return this.serially(async () => {
          const left = await this.sweep();
          this.tell({ type: "cleaned", seq: message.seq, left });
        });
    }
  }

  // 작업 공간을 비우고 남은 수(루트 바로 아래 항목, 비지 않은 종료 메시지 파일)를 센다(D-153의 둘째). 0만 확인이고, 지우지 않고 null을 답하는 때:
  // - 열린 실행이 있다(프로그램이 끝났지만 0으로 닫히지 않은 실행 포함). 그 실행의 끝을 제어가 아직 맺지 않았다.
  // - 남은 프로세스가 0이 아니거나 모른다(D-153의 첫째를 정리 때 다시 센다). 살아 있을 수 있는 프로세스가 쓰는 파일은 지우지 않는다.
  // - 파일을 읽지 못했다.
  // 세거나 지우는 사이 실행이 열렸으면 그 실행의 파일이 섞였을 수 있어 null이다(제어는 정리를 기다리는 동안 띄우지 않지만 대리는 그것을 믿지 않는다).
  private async sweep(): Promise<number | null> {
    if (this.run !== null) return null;
    const survivors = await this.space.survivors().catch(() => null);
    if (survivors !== 0 || this.run !== null) return null;
    this.clearing = true;
    try {
      const left = await this.workspace.clear().catch(() => null);
      return this.run === null ? left : null;
    } finally {
      this.clearing = false;
    }
  }

  private open(start: ReceivedStart): void {
    const run: Run = {
      runId: start.run_id,
      controller: new AbortController(),
      deadline: start.deadline_at,
      lease: start.lease_until,
      ended: false,
      cancelTimer: () => {},
    };
    this.run = run;
    this.arm(run);
    // 지우는 중에 온 start는 받은 때 거절한다. 사전 계수를 기다리는 사이 정리가 끝나도 띄우지 않게 결정을 미루지 않고,
    // 자격 값은 꺼내지 않고 0으로 채워 버린다. 실행은 열린 채로 두어 다른 거절처럼 count의 0으로 닫힌다.
    if (this.clearing) {
      discardStart(start);
      return this.ended(run, { type: "not_spawned", run_id: run.runId, reason: "cleanup_busy" });
    }
    const value = start.credential.take();
    let plan: LaunchPlan | null = null;
    try {
      const credential = value === null ? null : credentialText(value);
      plan = credential === null ? null : planFor(start, credential);
    } finally {
      value?.fill(0);
    }
    const input = start.stdin?.take() ?? null;
    const inputFile = start.inputFile?.take() ?? null;
    // 띄우기가 끝나거나 띄우지 않기로 하면 지운다. launcher는 자기 사본을 쓴다.
    void this.launch(run, start, plan, input, inputFile).finally(() => {
      input?.fill(0);
      inputFile?.fill(0);
    });
  }

  private async launch(run: Run, start: StartMessage, plan: LaunchPlan | null, input: Uint8Array | null, inputFile: Uint8Array | null): Promise<void> {
    const runId = run.runId;
    const notSpawned = (reason: NotSpawnedReason) => this.ended(run, { type: "not_spawned", run_id: runId, reason });
    if (plan === null) return notSpawned("refused");
    if (this.expired(run)) return notSpawned("expired");
    // 앞 실행의 후손이 남은 공간에서는 띄우지 않는다(그 수가 이 실행의 것으로 섞인다).
    const before = await this.space.survivors().catch(() => null);
    if (before !== 0) return notSpawned("space_not_clean");
    // 앞 실행이 남긴 파일(다른 계정의 자격 파일일 수 있다)을 이 실행이 읽지 않게, 작업 공간이 비었을 때만 띄운다(D-154).
    const entries = await this.workspace.entries().catch(() => null);
    if (entries !== 0) return notSpawned("space_not_clean");
    // 폴더 만들기도 효과다. 세는 사이 닫힘·취소·기한·정리가 왔으면 띄우지 않을 실행의 폴더를 빈 공간에 남기지 않는다.
    const beforeEnter = this.stale(run);
    if (beforeEnter !== null) return notSpawned(beforeEnter);
    // 프로필 cwd가 루트 아래 하위 폴더면 비운 뒤라 없다. 빈 것을 본 뒤에 만든다.
    if (!(await this.workspace.enter(plan.cwd).then(() => true, () => false))) return notSpawned("spawn_failed");
    // 만드는 사이에도 바뀌었을 수 있다. 여기서 launcher의 spawn까지 await가 없다.
    const beforeSpawn = this.stale(run);
    if (beforeSpawn !== null) return notSpawned(beforeSpawn);
    if (inputFile !== null) {
      // 디코더가 지문까지 맞춘 온전한 묶음이다. 쓰는 사이에도 시간은 흐르므로 띄우기 전에 한 번 더 본다.
      if (!this.placeInput(inputFile)) return notSpawned("spawn_failed");
      const afterWrite = this.stale(run);
      if (afterWrite !== null) {
        this.dropInput();
        return notSpawned(afterWrite);
      }
    }
    let spawned = false;
    try {
      const outcome = await this.launcher.run(plan, run.controller.signal, {
        busy: () => this.space.busy(),
        terminate: () => this.space.terminate(),
        spawned: () => {
          spawned = true;
          this.tell({ type: "spawned", run_id: runId });
        },
        outputBytes: start.output_bytes,
        ...(input === null ? {} : { stdin: input }),
        drainMs: this.options.drainMs,
        exitWaitMs: this.options.exitWaitMs,
      });
      // 실행이 열린 동안 온 비우기는 거절하므로(sweep) exited 앞에서 읽으면 작업 공간을 비우기 전이다. 끝내기는 취소 때 이보다 먼저 올 수 있다.
      const bundle = start.artifact ? await this.collect(run, outcome) : undefined;
      for (const message of outputMessages(runId, outcome.stdout)) this.tell(message);
      outcome.stdout.fill(0);
      if (bundle instanceof Uint8Array) for (const frame of artifactFrames(runId, sha256Hex(bundle), bundle)) this.put(() => frame, true);
      this.ended(run, {
        type: "exited",
        run_id: runId,
        code: outcome.exit.code,
        signal: outcome.exit.signal,
        overflow: outcome.overflow,
        stdout_bytes: outcome.overflow ? 0 : outcome.stdout.length,
        ...(bundle === undefined ? {} : { artifact: bundle instanceof Uint8Array ? "sent" : bundle }),
      });
    } catch (error) {
      if (!spawned) {
        if (inputFile !== null) this.dropInput();
        return notSpawned(error instanceof LaunchFailed ? error.code : "spawn_failed");
      }
      // 끝을 확인하지 못했다(ExitUnconfirmed 등). 남은 수는 제어가 묻는다.
      this.ended(run, { type: "unconfirmed", run_id: runId });
    }
  }

  private placeInput(bytes: Uint8Array): boolean {
    try {
      this.workspace.placeInput(bytes);
      return true;
    } catch {
      return false;
    }
  }

  // 띄우지 않을 실행의 묶음을 남기지 않는다. 지우지 못한 파일은 다음 start가 비지 않은 공간(space_not_clean)으로 본다.
  private dropInput(): void {
    try {
      this.workspace.dropInput();
    } catch {
      // 위와 같다.
    }
  }

  // 역할이 남긴 결과 묶음을 읽는다. 남은 프로세스가 있으면 읽는 동안 파일이 바뀔 수 있어, 0을 확인하지 못하면 파일이 있는지도 보지 않는다.
  private async collect(run: Run, outcome: LaunchOutcome): Promise<Uint8Array | "none" | BundleRefusal> {
    if (outcome.exit.code !== 0 || outcome.overflow) return "not_finished";
    if ((await this.space.survivors().catch(() => null)) !== 0) return "leftover";
    // 세는 사이 취소나 기한이 왔을 수 있다. 여기서 읽기까지 await가 없다.
    if (run.controller.signal.aborted || this.expired(run)) return "stopped";
    return this.workspace.bundle();
  }

  // await 뒤에 효과(폴더 만들기, 띄우기)를 내기 전의 다시 보기. 띄우면 안 되는 사유, 없으면 null.
  private stale(run: Run): NotSpawnedReason | null {
    if (this.clearing) return "cleanup_busy";
    if (this.closing || this.run !== run || run.controller.signal.aborted) return "aborted";
    if (this.expired(run)) return "expired";
    return null;
  }

  private ended(run: Run, message: AgentMessage): void {
    run.ended = true;
    this.tell(message);
  }

  private expired(run: Run): boolean {
    return this.runtime.now() >= Math.min(run.deadline, run.lease);
  }

  // 열린 실행의 지금 집행 시각: min(기한, 임대 끝) + 여유.
  private cutoff(run: Run): number {
    return Math.min(run.deadline, run.lease) + this.options.enforceGraceMs;
  }

  // 함정: 집행 시각이 지난 뒤에도 만료 콜백보다 다른 입력(갱신, 계수 완료)이 먼저 처리될 수 있다.
  // 실행을 바꾸거나 닫는 자리는 타이머를 믿지 않고 이것으로 다시 본다.
  private pastCutoff(run: Run): boolean {
    return this.runtime.now() >= this.cutoff(run);
  }

  // 열린 실행의 감시. min(기한, 임대 끝) + 여유가 지나도 닫히지 않으면 스스로 집행한다.
  private arm(run: Run): void {
    run.cancelTimer();
    run.cancelTimer = this.runtime.setTimer(Math.max(0, this.cutoff(run) - this.runtime.now()), () => {
      if (this.run !== run) return;
      // 타이머가 이르게 울렸으면 다시 건다. 시각은 주입한 시계로만 판단한다.
      if (!this.pastCutoff(run)) return this.arm(run);
      this.enforce("lease_expired");
    });
  }

  private close(run: Run): void {
    run.cancelTimer();
    if (this.run === run) this.run = null;
  }

  private serially(job: () => Promise<void>): void {
    this.queue = this.queue.then(job).catch(() => {});
  }

  // 메서드 이름이 send가 아닌 까닭: src/의 송신 자리 목록(start-send.test.ts)은 감독 쪽 내보내기 포트의 자리다. 링크 쓰기는 그 목록 밖이다.
  private tell(message: AgentMessage): void {
    this.put(() => encodeAgent(message));
  }

  private put(frame: () => Uint8Array, artifact = false): void {
    if (this.closing || this.transport === null) return;
    try {
      this.transport.write(frame(), artifact);
    } catch {
      this.enforce("link_closed");
    }
  }

  // 한 번만 돈다. 먼저 링크를 닫아 더 말하지 않고, 실행을 멈추고, 정리를 상한까지 기다린 뒤 끝난다.
  private enforce(reason: AgentExitReason): void {
    if (this.closing) return;
    this.closing = true;
    const run = this.run;
    run?.cancelTimer();
    run?.controller.abort();
    try {
      this.transport?.close();
    } catch {
      // 닫기 실패는 끝내기를 막지 않는다.
    }
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      cancel();
      this.runtime.exit(AGENT_EXIT[reason]);
    };
    const cancel = this.runtime.setTimer(this.options.enforceWaitMs, finish);
    void this.space
      .terminate()
      .catch(() => {})
      .then(finish);
  }
}

function exitWith(runtime: AgentRuntime, reason: AgentExitReason): null {
  runtime.exit(AGENT_EXIT[reason]);
  return null;
}

// 띄울 계획은 받은 start와 자격 값으로만 만든다. 자격 값은 credential_env 하나에만 있고 다른 칸에 들어 있으면 띄우지 않는다
// (실행기의 assertLaunchSafe와 같은 규칙).
function planFor(start: StartMessage, credential: string): LaunchPlan | null {
  if ([start.program, start.cwd, ...start.argv].some((part) => part.includes(credential))) return null;
  if (Object.values(start.env).some((value) => value.includes(credential))) return null;
  return { program: start.program, argv: [...start.argv], cwd: start.cwd, env: { ...start.env, [start.credential_env]: credential } };
}
